// Voiding a submitted order nobody has paid for.
//
// The order is never deleted: it moves to CANCELLED, its history gets a line, the kitchen ticket is
// withdrawn, and a VOID row goes into the correction ledger with who asked, who authorized and why. No
// money moved, so the ledger row carries zero cents and the business-day totals do not change; the
// order's value is kept in its before/after record. The ledger refuses a zero-cent VOID row, so it is
// stored as a NOTE entry (the kind for entries that move no money); the policy decision still treats it as a VOID. A cashier needs a manager's single-use PIN approval
// for this exact order, and only up to the restaurant's cashier limit; everyone else is decided by the
// ordinary correction policy. A paid order is refunded, not voided.
import { prisma } from "../config/prisma.js";
import { normalizeRefundIdempotencyKey } from "../modules/orderPayments/checkoutIdempotency.js";
import { appendCorrection, businessDateFor, correctionKeyHash, correctionRequestHash, resolveTimeZone } from "./correctionLedgerService.js";
import { UNPAID_VOIDABLE_STATUSES, authorizeCorrection, consumeApprovals } from "./correctionAuthorizationService.js";
import { notifyCorrectionEvents } from "./correctionNotificationService.js";
import { emitKitchenUpdate } from "./realtimeService.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError } from "./posService.js";

export async function voidUnpaidOrder({ restaurantId, user, orderId, reason, reasonCode, approvalIds = [], idempotencyKey, sessionDevice }) {
  await assertPosFeature(restaurantId, "POST");
  await assertPosPermission(user, restaurantId, user.role === "CASHIER" ? POS_PERMISSION.ACCESS : POS_PERMISSION.REFUND_CASH);
  const key = normalizeRefundIdempotencyKey(idempotencyKey);
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3 || cleanReason.length > 500) throw httpError("Enter the reason for this void (3 to 500 characters).", 400, { code: "ORDER_VOID_REASON_REQUIRED" });
  if (!reasonCode) throw httpError("Choose a reason code for this void.", 400, { code: "POS_CORRECTION_REASON_CODE_REQUIRED" });
  if (!orderId) throw httpError("orderId is required.", 400, { code: "ORDER_VOID_ORDER_REQUIRED" });
  if (!sessionDevice?.id) throw httpError("Unlock this register first.", 401, { code: "POS_SESSION_REQUIRED" });
  const locationId = sessionDevice.locationId || null;
  const keyHash = correctionKeyHash(restaurantId, `void:${key}`);
  let pendingNotify = null;
  let cancelled = null;
  const outcome = await prisma.$transaction(async (tx) => {
    // The same lock order as the payment paths: per-order advisory lock, then the order row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order-payment:${orderId}`}))`;
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${String(orderId)} FOR UPDATE`;
    const order = await tx.order.findFirst({
      where: { id: String(orderId), restaurantId, locationId },
      include: { restaurantOrderPayment: { select: { id: true } }, payment: { select: { status: true } }, customer: true, location: true, items: true, statusHistory: { orderBy: { createdAt: "asc" } } }
    });
    if (!order) throw httpError("Order not found for this register location.", 404, { code: "ORDER_VOID_ORDER_NOT_FOUND" });
    const requestHash = correctionRequestHash({ orderId: order.id, kind: "VOID", amountCents: order.totalCents });
    const replay = await tx.financialCorrectionEntry.findUnique({ where: { idempotencyKeyHash: keyHash } });
    if (replay) {
      if (replay.requestHash !== requestHash) throw httpError("This Idempotency-Key was already used for a different void.", 409, { code: "CORRECTION_IDEMPOTENCY_KEY_REUSED" });
      return { replayed: true, correctionId: replay.id, orderId: order.id, status: order.status, voidedCents: order.totalCents };
    }
    if (order.restaurantOrderPayment || ["PAID", "AUTHORIZED", "REFUNDED"].includes(order.payment?.status)) {
      throw httpError("This order has a payment on it. Refund the payment instead of voiding the order.", 409, { code: "ORDER_VOID_HAS_PAYMENT" });
    }
    if (!UNPAID_VOIDABLE_STATUSES.includes(order.status)) throw httpError("This order can no longer be voided.", 409, { code: "ORDER_VOID_NOT_ALLOWED" });
    const now = new Date();
    const authz = await authorizeCorrection({
      tx, restaurantId, locationId, user, kind: "VOID", amountCents: order.totalCents, orderId: order.id,
      original: { capturedAt: order.createdAt }, approvalIds, now, deviceId: sessionDevice.id, reasonCode, reasonCodeErrorCode: "POS_CORRECTION_REASON_CODE_INVALID"
    });
    cancelled = await tx.order.update({
      where: { id: order.id },
      data: { status: "CANCELLED", statusHistory: { create: { status: "CANCELLED", note: `Voided at register: ${cleanReason}`.slice(0, 500), changedBy: user.id } } },
      include: { customer: true, location: true, items: true, statusHistory: { orderBy: { createdAt: "asc" } } }
    });
    const timeZone = await resolveTimeZone(tx, restaurantId, locationId);
    const appended = await appendCorrection(tx, {
      restaurantId, locationId, kind: "NOTE", orderId: order.id, deviceId: sessionDevice.id, idempotencyKey: `void:${key}`,
      request: { orderId: order.id, kind: "VOID", amountCents: order.totalCents }, reasonCode, reasonNote: cleanReason,
      amountCents: 0, before: { orderStatus: order.status, totalCents: order.totalCents, paid: false },
      after: { orderStatus: "CANCELLED", voidedCents: order.totalCents, action: "ORDER_VOID" }, policyVersion: authz.policy.version,
      policySnapshot: { tiers: authz.decision.approval?.tier ?? null, notify: authz.notify }, approvalIds: authz.approvalRows.map((r) => r.id),
      businessDate: businessDateFor(order.createdAt, timeZone), postedBusinessDate: authz.postedBusinessDate, periodClosedAtCreate: authz.periodClosedAtCreate,
      actorRole: user.role, createdByUserId: user.id, now
    });
    await consumeApprovals(tx, authz.approvalRows, appended.entry.id);
    await tx.auditLog.create({
      data: {
        restaurantId, actorUserId: user.id, action: "pos.order.voided", entityType: "Order", entityId: order.id,
        metadataJson: {
          orderNumber: order.orderNumber, voidedCents: order.totalCents, statusBefore: order.status, reasonCode, reason: cleanReason,
          correctionId: appended.entry.id, requestedByUserId: user.id, approverUserIds: authz.approvalRows.map((r) => r.approverUserId),
          approvalIds: authz.approvalRows.map((r) => r.id), deviceId: sessionDevice.id
        }
      }
    });
    pendingNotify = { restaurantId, kind: "VOID", amountCents: order.totalCents, actorUserId: user.id, orderNumber: order.orderNumber, events: authz.notify, correctionId: appended.entry.id, reasonCode, approverIds: authz.approvalRows.map((r) => r.approverUserId) };
    return { replayed: false, correctionId: appended.entry.id, orderId: order.id, status: "CANCELLED", voidedCents: order.totalCents };
  });
  if (cancelled) emitKitchenUpdate(cancelled);
  if (pendingNotify) await notifyCorrectionEvents(pendingNotify);
  return outcome;
}
