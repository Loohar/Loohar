// Connects the pure policy engine to real requests: who the actor is, which approvals exist, whether the
// business day is closed, and what the restaurant's policy says. Approvals are stored sign-offs bound to
// the exact request (kind, payment, amount) so an approver cannot be shown one amount and sign another.
import { prisma } from "../config/prisma.js";
import { assertPosPermission, canUsePinSignIn, httpError, NEW_POS_PIN_PATTERN, POS_PERMISSION, signInUser, verifyStaffPin } from "./posService.js";
import { pinSignInEnabled } from "./posPinSessionScope.js";
import { verifyMfaForUser } from "./mfaService.js";
import { businessDateFor, correctionRequestHash, dayCloseFor, loadPolicy, resolveTimeZone } from "./correctionLedgerService.js";
import { CASHIER_KINDS, DECISIONS, DEFAULT_POLICY, cashierLimitFor, evaluateCashierCorrection, evaluateCorrectionPolicy, managerLimitFor } from "./financialCorrectionPolicy.js";
import { isSettledPayment } from "./unpaidOrderState.js";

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

// An owner confirming an action above the manager limit enters their authenticator code with the request.
// The code is single-use. A wrong code is a 403: the sign-in itself is fine, so it must not end the session.
export async function stepUpOwner(user, mfaCode) {
  if (!mfaCode || policyRoleFor(user?.role) !== "OWNER") return user;
  try {
    await verifyMfaForUser({ userId: user.id, code: String(mfaCode) });
  } catch (error) {
    if (error.status === 401) error.status = 403;
    throw error;
  }
  return { ...user, sessionMfaVerifiedAt: new Date() };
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
    try {
      await verifyMfaForUser({ userId: approver.id, code: String(mfaCode) });
    } catch (error) {
      if (error.status === 401) error.status = 403;
      throw error;
    }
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
  // The time limits count from when money was taken. An unpaid order never had any, so only its business
  // day matters (a closed day still needs an owner).
  const paidAt = original.unpaid ? null : original.capturedAt;
  // A sign-off belongs to the employee who asked; a cashier's also belongs to the register it was given on.
  const rows = approvalIds.length
    ? await tx.financialCorrectionApproval.findMany({ where: { id: { in: approvalIds }, restaurantId, requestHash, requestedByUserId: user.id, consumedByEntryId: null, expiresAt: { gt: now }, ...(cashier ? { deviceId } : {}) } })
    : [];
  const decision = cashier ? evaluateCashierCorrection({
    policy, kind, amountCents, priorReducedCents, actorId: user.id, now,
    approvals: rows.map((r) => ({ userId: r.approverUserId, role: r.approverRole })),
    capturedAt: paidAt, dayClosedAt: dayClose?.closedAt || null
  }) : evaluateCorrectionPolicy({
    policy,
    ctx: {
      kind, amountCents, priorReducedCents, now,
      actor: { id: user.id, role: policyRoleFor(user.role), stepUp: stepUpFresh(user, now.getTime()) },
      approvals: rows.map((r) => ({ userId: r.approverUserId, role: r.approverRole, stepUp: r.stepUpVerified })),
      original: { capturedAt: paidAt },
      dayClosedAt: dayClose?.closedAt || null,
      shiftClosedAt
    }
  });
  if (decision.decision === DECISIONS.DENY) throw httpError(`This correction is not allowed: ${decision.reasons.join(" ")}`, 403, { code: "CORRECTION_DENIED", publicDetails: { reasons: decision.reasons } });
  if (decision.decision === DECISIONS.NEEDS_APPROVAL) {
    const aboveManagerLimit = CASHIER_KINDS.includes(kind) && priorReducedCents + amountCents > managerLimitFor(policy);
    const message = !aboveManagerLimit ? "This correction needs approval first."
      : decision.approval?.needsActorStepUp ? "This is above the manager limit. Confirm with your authenticator code."
        : "This is above the manager limit. A restaurant owner must carry it out or authorize it.";
    throw httpError(message, 403, { code: "CORRECTION_APPROVAL_REQUIRED", publicDetails: { approval: decision.approval, reasons: decision.reasons, requestHash, kind, amountCents, orderPaymentId: orderPaymentId || null, aboveManagerLimit } });
  }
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

// Route-level helper: an approver signs off a refund or void request for an order, from their own sign-in.
// This is how an owner authorizes something above the manager limit without carrying it out themselves.
export async function approveCorrectionRequest({ restaurantId, user, orderId, kind, amountCents, requestedByUserId, mfaCode, deviceId, note }) {
  if (!["VOID", "REFUND_FULL", "REFUND_PARTIAL"].includes(kind)) throw httpError("Choose the correction kind from the approval request.", 400, { code: "CORRECTION_KIND_INVALID" });
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw httpError("Enter the amount in whole cents.", 400, { code: "CORRECTION_AMOUNT_INVALID" });
  if (!requestedByUserId) throw httpError("Name the employee who asked for this correction.", 400, { code: "CORRECTION_REQUESTER_REQUIRED" });
  const order = await prisma.order.findFirst({ where: { id: String(orderId || ""), restaurantId }, include: { restaurantOrderPayment: true } });
  const payment = order?.restaurantOrderPayment;
  const unpaidVoid = kind === "VOID" && order && (!payment || !isSettledPayment(payment));
  if (!unpaidVoid && !payment) throw httpError("Order payment not found.", 404, { code: "CORRECTION_PAYMENT_NOT_FOUND" });
  if (unpaidVoid) assertWholeOrderVoid(order, amountCents);
  const asker = await prisma.user.findFirst({ where: { id: String(requestedByUserId), OR: [{ restaurantId }, { staffProfile: { is: { restaurantId, active: true } } }] }, select: { id: true } });
  if (!asker) throw httpError("Name an employee of this restaurant.", 400, { code: "CORRECTION_REQUESTER_REQUIRED" });
  return createApproval({ restaurantId, approver: user, requestedByUserId, mfaCode, deviceId, note, request: { kind, orderPaymentId: unpaidVoid ? null : payment.id, orderId: order.id, amountCents } });
}

function assertWholeOrderVoid(order, amountCents) {
  if (!UNPAID_VOIDABLE_STATUSES.includes(order.status)) throw httpError("This order can no longer be voided.", 409, { code: "ORDER_VOID_NOT_ALLOWED" });
  if (amountCents !== order.totalCents) throw httpError("A void covers the whole order.", 409, { code: "CORRECTION_AMOUNT_INVALID" });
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
  if (!payment || !isSettledPayment(payment)) {
    // A submitted order nobody has paid: only a void, for the whole order, binds to the order itself.
    // An unfinished card attempt does not make it paid; the void itself checks that attempt with the provider.
    if (kind !== "VOID") throw httpError("This order has no payment to refund.", 409, { code: "CORRECTION_PAYMENT_NOT_FOUND" });
    assertWholeOrderVoid(order, amountCents);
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
  const policy = await loadPolicy(prisma, restaurantId);
  if (requester.role === "CASHIER" && prior + amountCents > cashierLimitFor(policy)) {
    throw httpError("This is above the cashier limit for this order. A manager must carry it out.", 403, { code: "CORRECTION_ABOVE_CASHIER_LIMIT" });
  }
  // A PIN is not a step-up check, so it can never cover anything above the manager limit.
  if (prior + amountCents > managerLimitFor(policy)) {
    throw httpError("This is above the manager limit. A restaurant owner must carry it out or authorize it.", 403, { code: "CORRECTION_ABOVE_MANAGER_LIMIT" });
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
  return { cashierWithManagerLimitCents: cashierLimitFor(await loadPolicy(client, restaurantId)) };
}

export async function correctionLimits({ restaurantId, client = prisma }) {
  const policy = await loadPolicy(client, restaurantId);
  return { cashierWithManagerLimitCents: cashierLimitFor(policy), managerLimitCents: managerLimitFor(policy) };
}

// The settings page reads the limits with a full sign-in, not a register session. Managers may look.
export async function correctionLimitsForSettings({ restaurantId, user, client = prisma }) {
  const role = policyRoleFor(user?.role);
  if ((role !== "MANAGER" && role !== "OWNER") || user.restaurantId !== restaurantId) {
    throw httpError("Only a manager or owner can view this setting.", 403, { code: "CORRECTION_POLICY_ROLE_DENIED" });
  }
  return { ...(await correctionLimits({ restaurantId, client })), canChange: POLICY_ADMINS.includes(user.role), defaults: { cashierWithManagerLimitCents: DEFAULT_POLICY.cashierWithManagerLimitCents, managerLimitCents: DEFAULT_POLICY.managerLimitCents } };
}

const MAX_LIMIT_CENTS = 2_000_000_000;

// Changing either limit needs a full sign-in with a fresh MFA check, by an owner or restaurant
// administrator. Only an owner may raise a limit above its default. The new pair is checked and stored as
// one policy version under a per-restaurant lock, so two changes at once cannot leave the cashier limit
// above the manager limit (the database refuses that too).
export async function setCorrectionLimits({ restaurantId, user, cashierLimitCents, managerLimitCents, mfaCode = null, now = new Date() }) {
  if (!POLICY_ADMINS.includes(user?.role) || user.restaurantId !== restaurantId) throw httpError("Only a restaurant owner or administrator can change these limits.", 403, { code: "CORRECTION_POLICY_ROLE_DENIED" });
  const changes = {};
  if (cashierLimitCents !== undefined && cashierLimitCents !== null) changes.cashierWithManagerLimitCents = cashierLimitCents;
  if (managerLimitCents !== undefined && managerLimitCents !== null) changes.managerLimitCents = managerLimitCents;
  const keys = Object.keys(changes);
  if (!keys.length || keys.some((key) => !Number.isSafeInteger(changes[key]) || changes[key] < 0 || changes[key] > MAX_LIMIT_CENTS)) {
    throw httpError("Enter the limit in whole cents.", 400, { code: "CORRECTION_AMOUNT_INVALID" });
  }
  if (policyRoleFor(user.role) !== "OWNER" && keys.some((key) => changes[key] > DEFAULT_POLICY[key])) throw httpError("Only an owner can raise a limit above its default.", 403, { code: "CORRECTION_POLICY_OWNER_REQUIRED" });
  // A wrong code is a 403. A 401 would make the app renew the sign-in and send the same code a second time,
  // using up two attempts and losing the message.
  if (mfaCode) {
    await verifyMfaForUser({ userId: user.id, code: String(mfaCode) }).catch((error) => {
      if (error.status === 401) error.status = 403;
      throw error;
    });
  } else if (!stepUpFresh(user, now.getTime())) throw httpError("Confirm with your authenticator code.", 403, { code: "CORRECTION_STEP_UP_REQUIRED" });
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`correction-limits:${restaurantId}`}))`;
    const last = await tx.financialCorrectionPolicy.findFirst({ where: { restaurantId }, orderBy: { version: "desc" } });
    const current = await loadPolicy(tx, restaurantId, new Date());
    const before = { cashierWithManagerLimitCents: current.cashierWithManagerLimitCents, managerLimitCents: current.managerLimitCents };
    const after = { ...before, ...changes };
    if (after.cashierWithManagerLimitCents > after.managerLimitCents) {
      throw httpError("The cashier limit cannot be higher than the manager limit.", 409, { code: "CORRECTION_LIMIT_ORDER_INVALID", publicDetails: after });
    }
    const row = await tx.financialCorrectionPolicy.create({ data: { restaurantId, version: (last?.version || 0) + 1, policyJson: { ...(last?.policyJson || {}), ...after }, effectiveFrom: new Date(), createdByUserId: user.id } });
    for (const [key, action] of [["cashierWithManagerLimitCents", "finance.correction.cashier_limit_changed"], ["managerLimitCents", "finance.correction.manager_limit_changed"]]) {
      if (!(key in changes)) continue;
      await tx.auditLog.create({ data: { restaurantId, actorUserId: user.id, action, entityType: "FinancialCorrectionPolicy", entityId: row.id, metadataJson: { beforeCents: before[key], afterCents: after[key], version: row.version, actorRole: user.role, before, after } } });
    }
    return { ...after, version: row.version };
  });
}

export const setCashierLimit = ({ restaurantId, user, limitCents, mfaCode = null }) =>
  setCorrectionLimits({ restaurantId, user, cashierLimitCents: limitCents ?? Number.NaN, mfaCode });

// Managers and owners who can authorize on this register: names only.
export async function registerApprovers({ restaurantId, userId, locationId = null }) {
  const staff = await prisma.restaurantStaff.findMany({ where: { restaurantId, active: true, posPinHash: { not: null }, userId: { not: userId } }, include: { user: { select: signInUser } } });
  return {
    approvers: staff.filter((entry) => ["MANAGER", "OWNER"].includes(policyRoleFor(entry.user.role)) && canUsePinSignIn(entry, restaurantId, locationId))
      .map((entry) => ({ staffId: entry.id, name: entry.user.name })).sort((a, b) => a.name.localeCompare(b.name))
  };
}
