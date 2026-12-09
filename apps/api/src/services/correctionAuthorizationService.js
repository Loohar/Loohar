// Connects the pure policy engine to real requests: who the actor is, which approvals exist, whether the
// business day is closed, and what the restaurant's policy says. Approvals are stored sign-offs bound to
// the exact request (kind, payment, amount) so an approver cannot be shown one amount and sign another.
import { prisma } from "../config/prisma.js";
import { assertPosPermission, canUsePinSignIn, httpError, NEW_POS_PIN_PATTERN, POS_PERMISSION, signInUser, verifyStaffPin } from "./posService.js";
import { pinSignInEnabled } from "./posPinSessionScope.js";
import { verifyMfaForUser } from "./mfaService.js";
import { businessDateFor, correctionRequestHash, dayCloseFor, loadPolicy, resolveTimeZone } from "./correctionLedgerService.js";
import { CASHIER_KINDS, DECISIONS, DEFAULT_POLICY, evaluateCashierCorrection, evaluateCorrectionPolicy } from "./financialCorrectionPolicy.js";

export const APPROVAL_TTL_MS = Number(process.env.FINANCE_APPROVAL_MINUTES || 15) * 60_000;
export const FINANCE_STEP_UP_WINDOW_MS = Number(process.env.FINANCE_STEP_UP_MINUTES || 10) * 60_000;

// Platform administrators do not sign off a restaurant's money movements; RESTAURANT_ADMIN is treated as a manager.
export function policyRoleFor(userRole) {
  if (userRole === "TENANT_OWNER" || userRole === "RESTAURANT_OWNER") return "OWNER";
  if (userRole === "RESTAURANT_MANAGER" || userRole === "RESTAURANT_ADMIN") return "MANAGER";
  if (["CASHIER", "SERVER"].includes(userRole)) return "STAFF";
  return "NONE";
}

export function stepUpFresh(user, now = Date.now()) {
  const at = user?.sessionMfaVerifiedAt ? new Date(user.sessionMfaVerifiedAt).getTime() : 0;
  return at > 0 && now - at <= FINANCE_STEP_UP_WINDOW_MS;
}

// The amount already returned is part of the request, so a sign-off dies when the payment changes and a
// later identical partial refund is a new request.
export const approvalRequestHash = ({ restaurantId, kind, orderPaymentId, orderId, amountCents, priorReducedCents = 0 }) =>
  correctionRequestHash({ restaurantId, kind, target: `${orderPaymentId || orderId || null}${priorReducedCents ? `@${priorReducedCents}` : ""}`, amountCents });

async function refundedCents(client, orderPaymentId) {
  if (!orderPaymentId) return 0;
  const sum = await client.restaurantRefund.aggregate({ where: { orderPaymentId, status: { in: ["PENDING", "SUCCEEDED"] } }, _sum: { amountCents: true } });
  return sum._sum.amountCents || 0;
}

// An approver signs off a specific request. The approver is a different person from the requester,
// holds POS refund permission, and for an owner a step-up (fresh MFA session or a code) is recorded.
export async function createApproval({ restaurantId, approver, request, requestedByUserId, mfaCode = null, deviceId = null, note = null, ttlMs = APPROVAL_TTL_MS, now = new Date(), client = prisma }) {
  const role = policyRoleFor(approver?.role);
  if (role === "NONE" || role === "STAFF") throw httpError("Your role cannot approve corrections.", 403, { code: "CORRECTION_APPROVER_ROLE_DENIED" });
  await assertPosPermission(approver, restaurantId, POS_PERMISSION.REFUND_CASH);
  if (approver.id === requestedByUserId) throw httpError("You cannot approve your own correction.", 403, { code: "CORRECTION_SELF_APPROVAL_DENIED" });
  let stepUpVerified = stepUpFresh(approver, now.getTime());
  if (mfaCode) {
    await verifyMfaForUser({ userId: approver.id, code: String(mfaCode) });
    stepUpVerified = true;
  }
  const requestHash = approvalRequestHash({ restaurantId, ...request, priorReducedCents: await refundedCents(client, request.orderPaymentId) });
  const existing = await client.financialCorrectionApproval.findUnique({ where: { requestHash_approverUserId: { requestHash, approverUserId: approver.id } } });
  const sameAsker = existing && existing.requestedByUserId === requestedByUserId && existing.deviceId === deviceId;
  if (existing && !existing.consumedByEntryId && existing.expiresAt > now && sameAsker) return { approval: existing, requestHash, replayed: true };
  // An unused sign-off that expired, or was given to another person or register, is replaced by this one.
  if (existing && !existing.consumedByEntryId) await client.financialCorrectionApproval.delete({ where: { id: existing.id } });
  else if (existing) throw httpError("You already signed off this request.", 409, { code: "CORRECTION_APPROVAL_EXISTS" });
  const approval = await client.financialCorrectionApproval.create({
    data: {
      restaurantId, requestHash, kind: request.kind, orderPaymentId: request.orderPaymentId || null, orderId: request.orderId || null,
      amountCents: request.amountCents, requestedByUserId, approverUserId: approver.id, approverRole: role, stepUpVerified,
      deviceId, note: note ? String(note).slice(0, 300) : null, expiresAt: new Date(now.getTime() + ttlMs)
    }
  });
  await client.auditLog.create({
    data: { restaurantId, actorUserId: approver.id, action: "finance.correction.approved", entityType: "FinancialCorrectionApproval", entityId: approval.id, metadataJson: { kind: request.kind, amountCents: request.amountCents, orderPaymentId: request.orderPaymentId || null, requestedByUserId, approverRole: role, stepUpVerified, deviceId } }
  });
  return { approval, requestHash, replayed: false };
}

// Runs inside the caller's transaction. Returns what the writer needs, or throws a 403 with the reason.
export async function authorizeCorrection({ tx, restaurantId, locationId, user, kind, amountCents, orderPaymentId, orderId, original, approvalIds = [], now = new Date(), shiftClosedAt = null, deviceId = null, reasonCode = null, reasonCodeErrorCode = "CORRECTION_REASON_CODE_INVALID" }) {
  const policy = await loadPolicy(tx, restaurantId, now);
  if (reasonCode !== null && !policy.reasonCodes.includes(reasonCode)) {
    throw httpError("That reason code is not on this restaurant's list.", 400, { code: reasonCodeErrorCode, publicDetails: { reasonCodes: policy.reasonCodes } });
  }
  const timeZone = await resolveTimeZone(tx, restaurantId, locationId);
  const businessDate = businessDateFor(original.capturedAt ? new Date(original.capturedAt) : now, timeZone);
  const dayClose = await dayCloseFor(tx, { restaurantId, locationId, businessDate });
  const priorReducedCents = await refundedCents(tx, orderPaymentId);
  const requestHash = approvalRequestHash({ restaurantId, kind, orderPaymentId, orderId, amountCents, priorReducedCents });
  const cashier = user.role === "CASHIER";
  // A sign-off belongs to the employee who asked; a cashier's also belongs to the register it was given on.
  const rows = approvalIds.length
    ? await tx.financialCorrectionApproval.findMany({ where: { id: { in: approvalIds }, restaurantId, requestHash, requestedByUserId: user.id, consumedByEntryId: null, expiresAt: { gt: now }, ...(cashier ? { deviceId } : {}) } })
    : [];
  const decision = cashier ? evaluateCashierCorrection({
    policy, kind, amountCents, priorReducedCents, actorId: user.id, now,
    approvals: rows.map((r) => ({ userId: r.approverUserId, role: r.approverRole })),
    capturedAt: original.capturedAt, dayClosedAt: dayClose?.closedAt || null
  }) : evaluateCorrectionPolicy({
    policy,
    ctx: {
      kind, amountCents, now,
      actor: { id: user.id, role: policyRoleFor(user.role), stepUp: stepUpFresh(user, now.getTime()) },
      approvals: rows.map((r) => ({ userId: r.approverUserId, role: r.approverRole, stepUp: r.stepUpVerified })),
      original: { capturedAt: original.capturedAt },
      dayClosedAt: dayClose?.closedAt || null,
      shiftClosedAt
    }
  });
  if (decision.decision === DECISIONS.DENY) throw httpError(`This correction is not allowed: ${decision.reasons.join(" ")}`, 403, { code: "CORRECTION_DENIED", publicDetails: { reasons: decision.reasons } });
  if (decision.decision === DECISIONS.NEEDS_APPROVAL) throw httpError("This correction needs approval first.", 403, { code: "CORRECTION_APPROVAL_REQUIRED", publicDetails: { approval: decision.approval, reasons: decision.reasons, requestHash, kind, amountCents, orderPaymentId: orderPaymentId || null } });
  return {
    policy, decision, requestHash, businessDate, postedBusinessDate: businessDateFor(now, timeZone), periodClosedAtCreate: Boolean(dayClose),
    approvalRows: rows, timeZone, notify: decision.notify
  };
}

export async function consumeApprovals(tx, approvalRows, entryId) {
  for (const row of approvalRows) {
    const taken = await tx.financialCorrectionApproval.updateMany({ where: { id: row.id, consumedByEntryId: null }, data: { consumedByEntryId: entryId } });
    if (taken.count !== 1) throw httpError("An approval was already used.", 409, { code: "CORRECTION_APPROVAL_ALREADY_USED" });
  }
}

// Route-level helper: an approver signs off a refund or void request for an order.
export async function approveCorrectionRequest({ restaurantId, user, orderId, kind, amountCents, requestedByUserId, mfaCode, deviceId, note }) {
  if (!["VOID", "REFUND_FULL", "REFUND_PARTIAL"].includes(kind)) throw httpError("Choose the correction kind from the approval request.", 400, { code: "CORRECTION_KIND_INVALID" });
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw httpError("Enter the amount in whole cents.", 400, { code: "CORRECTION_AMOUNT_INVALID" });
  if (!requestedByUserId) throw httpError("Name the employee who asked for this correction.", 400, { code: "CORRECTION_REQUESTER_REQUIRED" });
  const payment = await prisma.restaurantOrderPayment.findFirst({ where: { orderId, restaurantId }, select: { id: true } });
  if (!payment) throw httpError("Order payment not found.", 404, { code: "CORRECTION_PAYMENT_NOT_FOUND" });
  return createApproval({ restaurantId, approver: user, requestedByUserId, mfaCode, deviceId, note, request: { kind, orderPaymentId: payment.id, orderId, amountCents } });
}

// A manager authorizes one exact correction from the employee's own register session by entering their
// PIN. It records a single-use sign-off and nothing else: no session or token is issued for the manager,
// a PIN is never a step-up check, and who may carry out the correction is still decided by policy.
export async function approveCorrectionWithManagerPin({ restaurantId, requester, staffId, pin, orderId, kind, amountCents, device, note = null, ipAddress = null, userAgent = null }) {
  if (!pinSignInEnabled()) throw httpError("Register PIN sign-in is turned off.", 503, { code: "POS_PIN_SIGN_IN_DISABLED" });
  const staff = await prisma.restaurantStaff.findFirst({ where: { id: String(staffId || ""), restaurantId, active: true }, include: { user: { select: signInUser } } });
  const role = policyRoleFor(staff?.user?.role);
  if (!staff || !canUsePinSignIn(staff, restaurantId, device?.locationId || null) || (role !== "MANAGER" && role !== "OWNER")) {
    throw httpError("This person cannot authorize on this register.", 403, { code: "CORRECTION_APPROVER_ROLE_DENIED" });
  }
  if (staff.userId === requester.id) throw httpError("You cannot approve your own correction.", 403, { code: "CORRECTION_SELF_APPROVAL_DENIED" });
  if (!CASHIER_KINDS.includes(kind) || !Number.isSafeInteger(amountCents) || amountCents <= 0) throw httpError("Choose a void or refund and an amount in whole cents.", 400, { code: "CORRECTION_AMOUNT_INVALID" });
  const order = await prisma.order.findFirst({ where: { id: String(orderId || ""), restaurantId, locationId: device?.locationId || null }, include: { restaurantOrderPayment: true } });
  if (!order) throw httpError("Order not found for this register location.", 404, { code: "CORRECTION_PAYMENT_NOT_FOUND" });
  const payment = order.restaurantOrderPayment;
  let request;
  let prior = 0;
  if (!payment) {
    // A submitted order nobody has paid: only a void, for the whole order, binds to the order itself.
    if (kind !== "VOID") throw httpError("This order has no payment to refund.", 409, { code: "CORRECTION_PAYMENT_NOT_FOUND" });
    if (!UNPAID_VOIDABLE_STATUSES.includes(order.status)) throw httpError("This order can no longer be voided.", 409, { code: "ORDER_VOID_NOT_ALLOWED" });
    if (amountCents !== order.totalCents) throw httpError("A void covers the whole order.", 409, { code: "CORRECTION_AMOUNT_INVALID" });
    request = { kind, orderPaymentId: null, orderId: order.id, amountCents };
  } else {
    const cashSale = payment.provider === "MANUAL" && payment.quoteJson?.source === "POS_CASH";
    const cardSale = payment.provider === "STRIPE_CONNECT" && Boolean(payment.providerPaymentIntentId);
    if (!cashSale && !cardSale) throw httpError("Only a cash or card sale can be returned here.", 409, { code: "POS_CASH_REFUND_NOT_CASH_SALE" });
    // A card sale is returned to the card as a refund; there is no separate card void.
    if (cardSale && kind === "VOID") throw httpError("Refund a card sale instead of voiding it.", 409, { code: "CORRECTION_KIND_INVALID" });
    if (!["PAID", "PARTIALLY_REFUNDED"].includes(payment.status)) throw httpError("This sale has nothing left to refund.", 409, { code: "POS_CASH_REFUND_NOT_REFUNDABLE" });
    prior = await refundedCents(prisma, payment.id);
    if (prior + amountCents > payment.totalCents) throw httpError("That is more than is left on this sale.", 409, { code: "POS_CASH_REFUND_EXCEEDS_BALANCE" });
    request = { kind, orderPaymentId: payment.id, orderId: order.id, amountCents };
  }
  if (requester.role === "CASHIER" && prior + amountCents > (await loadPolicy(prisma, restaurantId)).cashierWithManagerLimitCents) {
    throw httpError("This is above the cashier limit for this payment. A manager must carry it out.", 403, { code: "CORRECTION_ABOVE_CASHIER_LIMIT" });
  }
  try {
    await verifyStaffPin({ staff, user: requester, pin, pattern: NEW_POS_PIN_PATTERN, restaurantId, deviceId: device?.id || null, ipAddress, userAgent, action: "pos.manager_pin.failed" });
  } catch (error) {
    // The cashier's own sign-in is fine; a 401 would make the app treat it as expired and send the PIN again.
    if (error.status === 401) error.status = 403;
    throw error;
  }
  const approver = { id: staff.user.id, role: staff.user.role, restaurantId };
  return createApproval({ restaurantId, approver, requestedByUserId: requester.id, deviceId: device?.id || null, note, ttlMs: PIN_APPROVAL_TTL_MS, request });
}

export const PIN_APPROVAL_TTL_MS = 5 * 60_000;
// A submitted order can be voided before it is ready for pickup or handed over; later states are final or in the customer's hands.
export const UNPAID_VOIDABLE_STATUSES = Object.freeze(["PENDING", "ACCEPTED", "PREPARING", "READY"]);
const POLICY_ADMINS = ["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_ADMIN"];

export async function cashierLimit({ restaurantId, client = prisma }) {
  return { cashierWithManagerLimitCents: (await loadPolicy(client, restaurantId)).cashierWithManagerLimitCents };
}

// The settings page reads the limit with a full sign-in, not a register session. A cashier does not need it there.
export async function cashierLimitForSettings({ restaurantId, user, client = prisma }) {
  const role = policyRoleFor(user?.role);
  if ((role !== "MANAGER" && role !== "OWNER") || user.restaurantId !== restaurantId) {
    throw httpError("Only a manager or owner can view this setting.", 403, { code: "CORRECTION_POLICY_ROLE_DENIED" });
  }
  return cashierLimit({ restaurantId, client });
}

// Needs a full sign-in with a fresh MFA check. A limit above the default lets a manager's PIN cover what a
// manager cannot do alone, so only an owner may set that.
export async function setCashierLimit({ restaurantId, user, limitCents, mfaCode = null, now = new Date() }) {
  if (!POLICY_ADMINS.includes(user?.role) || user.restaurantId !== restaurantId) throw httpError("Only a restaurant owner or administrator can change this limit.", 403, { code: "CORRECTION_POLICY_ROLE_DENIED" });
  if (!Number.isSafeInteger(limitCents) || limitCents < 0 || limitCents > 2_000_000_000) throw httpError("Enter the limit in whole cents.", 400, { code: "CORRECTION_AMOUNT_INVALID" });
  if (limitCents > DEFAULT_POLICY.cashierWithManagerLimitCents && policyRoleFor(user.role) !== "OWNER") throw httpError("Only an owner can raise the limit above the default.", 403, { code: "CORRECTION_POLICY_OWNER_REQUIRED" });
  if (mfaCode) await verifyMfaForUser({ userId: user.id, code: String(mfaCode) });
  else if (!stepUpFresh(user, now.getTime())) throw httpError("Confirm with your authenticator code.", 403, { code: "CORRECTION_STEP_UP_REQUIRED" });
  return prisma.$transaction(async (tx) => {
    const last = await tx.financialCorrectionPolicy.findFirst({ where: { restaurantId }, orderBy: { version: "desc" } });
    const before = (await loadPolicy(tx, restaurantId, now)).cashierWithManagerLimitCents;
    const row = await tx.financialCorrectionPolicy.create({ data: { restaurantId, version: (last?.version || 0) + 1, policyJson: { ...(last?.policyJson || {}), cashierWithManagerLimitCents: limitCents }, effectiveFrom: now, createdByUserId: user.id } });
    await tx.auditLog.create({ data: { restaurantId, actorUserId: user.id, action: "finance.correction.cashier_limit_changed", entityType: "FinancialCorrectionPolicy", entityId: row.id, metadataJson: { beforeCents: before, afterCents: limitCents, version: row.version } } });
    return { cashierWithManagerLimitCents: limitCents, version: row.version };
  });
}

// Managers and owners who can authorize on this register: names only.
export async function registerApprovers({ restaurantId, userId, locationId = null }) {
  const staff = await prisma.restaurantStaff.findMany({ where: { restaurantId, active: true, posPinHash: { not: null }, userId: { not: userId } }, include: { user: { select: signInUser } } });
  return {
    approvers: staff.filter((entry) => ["MANAGER", "OWNER"].includes(policyRoleFor(entry.user.role)) && canUsePinSignIn(entry, restaurantId, locationId))
      .map((entry) => ({ staffId: entry.id, name: entry.user.name })).sort((a, b) => a.name.localeCompare(b.name))
  };
}
