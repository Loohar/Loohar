// Connects the pure policy engine to real requests: who the actor is, which approvals exist, whether the
// business day is closed, and what the restaurant's policy says. Approvals are stored sign-offs bound to
// the exact request (kind, payment, amount) so an approver cannot be shown one amount and sign another.
import { prisma } from "../config/prisma.js";
import { assertPosPermission, canUsePinSignIn, httpError, NEW_POS_PIN_PATTERN, POS_PERMISSION, signInUser, verifyStaffPin } from "./posService.js";
import { pinSignInEnabled } from "./posPinSessionScope.js";
import { verifyMfaForUser } from "./mfaService.js";
import { businessDateFor, correctionRequestHash, dayCloseFor, loadPolicy, resolveTimeZone } from "./correctionLedgerService.js";
import { DECISIONS, evaluateCorrectionPolicy } from "./financialCorrectionPolicy.js";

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

export const approvalRequestHash = ({ restaurantId, kind, orderPaymentId, orderId, amountCents }) =>
  correctionRequestHash({ restaurantId, kind, target: orderPaymentId || orderId || null, amountCents });

// An approver signs off a specific request. The approver is a different person from the requester,
// holds POS refund permission, and for an owner a step-up (fresh MFA session or a code) is recorded.
export async function createApproval({ restaurantId, approver, request, requestedByUserId, mfaCode = null, deviceId = null, note = null, now = new Date(), client = prisma }) {
  const role = policyRoleFor(approver?.role);
  if (role === "NONE" || role === "STAFF") throw httpError("Your role cannot approve corrections.", 403, { code: "CORRECTION_APPROVER_ROLE_DENIED" });
  await assertPosPermission(approver, restaurantId, POS_PERMISSION.REFUND_CASH);
  if (approver.id === requestedByUserId) throw httpError("You cannot approve your own correction.", 403, { code: "CORRECTION_SELF_APPROVAL_DENIED" });
  let stepUpVerified = stepUpFresh(approver, now.getTime());
  if (mfaCode) {
    await verifyMfaForUser({ userId: approver.id, code: String(mfaCode) });
    stepUpVerified = true;
  }
  const requestHash = approvalRequestHash({ restaurantId, ...request });
  const existing = await client.financialCorrectionApproval.findUnique({ where: { requestHash_approverUserId: { requestHash, approverUserId: approver.id } } });
  if (existing && !existing.consumedByEntryId && existing.expiresAt > now) return { approval: existing, requestHash, replayed: true };
  if (existing) throw httpError("You already signed off this request.", 409, { code: "CORRECTION_APPROVAL_EXISTS" });
  const approval = await client.financialCorrectionApproval.create({
    data: {
      restaurantId, requestHash, kind: request.kind, orderPaymentId: request.orderPaymentId || null, orderId: request.orderId || null,
      amountCents: request.amountCents, requestedByUserId, approverUserId: approver.id, approverRole: role, stepUpVerified,
      deviceId, note: note ? String(note).slice(0, 300) : null, expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS)
    }
  });
  await client.auditLog.create({
    data: { restaurantId, actorUserId: approver.id, action: "finance.correction.approved", entityType: "FinancialCorrectionApproval", entityId: approval.id, metadataJson: { kind: request.kind, amountCents: request.amountCents, orderPaymentId: request.orderPaymentId || null, requestedByUserId, approverRole: role, stepUpVerified, deviceId } }
  });
  return { approval, requestHash, replayed: false };
}

// Runs inside the caller's transaction. Returns what the writer needs, or throws a 403 with the reason.
export async function authorizeCorrection({ tx, restaurantId, locationId, user, kind, amountCents, orderPaymentId, orderId, original, approvalIds = [], now = new Date(), shiftClosedAt = null, reasonCode = null, reasonCodeErrorCode = "CORRECTION_REASON_CODE_INVALID" }) {
  const policy = await loadPolicy(tx, restaurantId, now);
  if (reasonCode !== null && !policy.reasonCodes.includes(reasonCode)) {
    throw httpError("That reason code is not on this restaurant's list.", 400, { code: reasonCodeErrorCode, publicDetails: { reasonCodes: policy.reasonCodes } });
  }
  const timeZone = await resolveTimeZone(tx, restaurantId, locationId);
  const businessDate = businessDateFor(original.capturedAt ? new Date(original.capturedAt) : now, timeZone);
  const dayClose = await dayCloseFor(tx, { restaurantId, locationId, businessDate });
  const requestHash = approvalRequestHash({ restaurantId, kind, orderPaymentId, orderId, amountCents });
  const rows = approvalIds.length
    ? await tx.financialCorrectionApproval.findMany({ where: { id: { in: approvalIds }, restaurantId, requestHash, consumedByEntryId: null, expiresAt: { gt: now } } })
    : [];
  const decision = evaluateCorrectionPolicy({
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
  await verifyStaffPin({ staff, user: requester, pin, pattern: NEW_POS_PIN_PATTERN, restaurantId, deviceId: device?.id || null, ipAddress, userAgent, action: "pos.manager_pin.failed" });
  const approver = { id: staff.user.id, role: staff.user.role, restaurantId };
  return approveCorrectionRequest({ restaurantId, user: approver, orderId, kind, amountCents, requestedByUserId: requester.id, deviceId: device?.id || null, note });
}
