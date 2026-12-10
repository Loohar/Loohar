// Voiding a submitted order nobody has paid for.
//
// The order is never deleted: it moves to CANCELLED (or REJECTED), its history gets a line, the kitchen
// is told, and a VOID row goes into the correction ledger with who asked, who authorized and why. No
// money moved, so the VOID row carries zero cents and says so (financialImpactCents 0); the order's value
// is kept beside it. It is never a refund and never reduces collected revenue. A cashier needs a
// manager's single-use PIN approval for this exact order, up to the restaurant's cashier limit; a manager
// may act alone up to the manager limit; above it an owner acts or authorizes. A paid order is refunded,
// not voided, and an order with a card attempt the provider has not confirmed as dead cannot be voided.
import crypto from "node:crypto";
import { prisma } from "../config/prisma.js";
import { normalizeRefundIdempotencyKey } from "../modules/orderPayments/checkoutIdempotency.js";
import { appendCorrection, businessDateFor, correctionKeyHash, correctionRequestHash, resolveTimeZone } from "./correctionLedgerService.js";
import { UNPAID_VOIDABLE_STATUSES, authorizeCorrection, consumeApprovals, stepUpOwner } from "./correctionAuthorizationService.js";
import { notifyCorrectionEvents } from "./correctionNotificationService.js";
import { CANCELLATION_REVISION, goesToKitchen, kitchenTicket, menuCategories } from "./kitchenTicketService.js";
import { emitKitchenUpdate, emitOrderUpdate } from "./realtimeService.js";
import { assertAttemptUnchanged, hasCollectedMoney, reconcileCardAttempt } from "./unpaidOrderState.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError } from "./posService.js";

const orderInclude = { restaurantOrderPayment: true, payment: true, customer: true, location: true, items: true, statusHistory: { orderBy: { createdAt: "asc" } } };

export async function voidUnpaidOrder({ restaurantId, user, orderId, reason, reasonCode, approvalIds = [], idempotencyKey, sessionDevice, mfaCode = null }) {
  await assertPosFeature(restaurantId, "POST");
  await assertPosPermission(user, restaurantId, user.role === "CASHIER" ? POS_PERMISSION.ACCESS : POS_PERMISSION.REFUND_CASH);
  if (!sessionDevice?.id) throw httpError("Unlock this register first.", 401, { code: "POS_SESSION_REQUIRED" });
  return cancelUnpaidOrder({
    restaurantId, user, orderId, reason, reasonCode, approvalIds, idempotencyKey, mfaCode,
    device: sessionDevice, locationWhere: { locationId: sessionDevice.locationId || null }
  });
}

// The one way a submitted unpaid order is cancelled, from the register or the restaurant dashboard. The
// caller has already checked that this person may reach this restaurant and location.
export async function cancelUnpaidOrder({ restaurantId, user, orderId, reason, reasonCode, approvalIds = [], idempotencyKey, mfaCode = null, device = null, locationWhere = {}, newStatus = "CANCELLED", voidableStatuses = UNPAID_VOIDABLE_STATUSES }) {
  const key = normalizeRefundIdempotencyKey(idempotencyKey);
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3 || cleanReason.length > 500) throw httpError("Enter the reason for this void (3 to 500 characters).", 400, { code: "ORDER_VOID_REASON_REQUIRED" });
  if (!reasonCode) throw httpError("Choose a reason code for this void.", 400, { code: "POS_CORRECTION_REASON_CODE_REQUIRED" });
  if (!orderId) throw httpError("orderId is required.", 400, { code: "ORDER_VOID_ORDER_REQUIRED" });
  const keyHash = correctionKeyHash(restaurantId, `void:${key}`);
  const where = { id: String(orderId), restaurantId, ...locationWhere };

  const replayOf = async (client, order) => {
    const replay = await client.financialCorrectionEntry.findUnique({ where: { idempotencyKeyHash: keyHash } });
    if (!replay) return null;
    if (replay.requestHash !== correctionRequestHash({ orderId: order.id, kind: "VOID", amountCents: order.totalCents })) {
      throw httpError("This Idempotency-Key was already used for a different void.", 409, { code: "CORRECTION_IDEMPOTENCY_KEY_REUSED" });
    }
    return { replayed: true, correctionId: replay.id, orderId: order.id, status: order.status, voidedCents: order.totalCents, financialImpactCents: 0 };
  };
  const assertVoidable = (order) => {
    if (!voidableStatuses.includes(order.status)) throw httpError("This order can no longer be voided.", 409, { code: "ORDER_VOID_NOT_ALLOWED" });
  };
  const authorize = (client, order, actor, now) => authorizeCorrection({
    tx: client, restaurantId, locationId: order.locationId, user: actor, kind: "VOID", amountCents: order.totalCents, orderId: order.id,
    original: { capturedAt: order.createdAt, unpaid: true }, approvalIds, now, deviceId: device?.id || null, reasonCode, reasonCodeErrorCode: "POS_CORRECTION_REASON_CODE_INVALID"
  });

  const before = await prisma.order.findFirst({ where, include: orderInclude });
  if (!before) throw httpError("Order not found for this register location.", 404, { code: "ORDER_VOID_ORDER_NOT_FOUND" });
  const earlier = await replayOf(prisma, before);
  if (earlier) return earlier;
  if (hasCollectedMoney(before)) throw httpError("This order has a payment on it. Refund the payment instead of voiding the order.", 409, { code: "ORDER_VOID_HAS_PAYMENT" });
  assertVoidable(before);
  const actor = await stepUpOwner(user, mfaCode);
  // Authority is checked before the payment provider is asked to close anything.
  await authorize(prisma, before, actor, new Date());
  const checked = await reconcileCardAttempt({ order: before });

  let pendingNotify = null;
  let cancelled = null;
  const outcome = await prisma.$transaction(async (tx) => {
    // The same lock order as the payment paths: per-order advisory lock, then the order row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order-payment:${orderId}`}))`;
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${String(orderId)} FOR UPDATE`;
    const order = await tx.order.findFirst({ where, include: orderInclude });
    if (!order) throw httpError("Order not found for this register location.", 404, { code: "ORDER_VOID_ORDER_NOT_FOUND" });
    const replay = await replayOf(tx, order);
    if (replay) return replay;
    assertVoidable(order);
    assertAttemptUnchanged(order, checked);
    const now = new Date();
    const authz = await authorize(tx, order, actor, now);
    const correctionId = crypto.randomUUID();
    const auditEventId = crypto.randomUUID();
    const approvedByUserIds = authz.approvalRows.map((r) => r.approverUserId);
    cancelled = await tx.order.update({
      where: { id: order.id },
      data: { status: newStatus, statusHistory: { create: { status: newStatus, note: `Voided: ${cleanReason}`.slice(0, 500), changedBy: user.id } } },
      include: { customer: true, location: true, items: true, statusHistory: { orderBy: { createdAt: "asc" } } }
    });
    if (order.restaurantOrderPayment && order.restaurantOrderPayment.provider !== "MANUAL") {
      await tx.restaurantOrderPayment.update({ where: { id: order.restaurantOrderPayment.id }, data: { status: "CANCELED", providerClientSecret: null } });
    }

    // Tell the kitchen about anything it was given to make.
    const kitchenItems = order.items.filter(goesToKitchen);
    let ticket = null;
    if (kitchenItems.length) {
      const session = await tx.posOrderSession.findFirst({ where: { restaurantId, orderId: order.id }, orderBy: { createdAt: "asc" }, select: { id: true, customerJson: true } });
      ticket = await tx.posReceipt.create({
        data: {
          restaurantId, locationId: order.locationId, deviceId: device?.id || null, sessionId: session?.id || null, orderId: order.id,
          receiptNumber: `CANCEL-${order.id}`, kind: "KITCHEN_TICKET", createdByUserId: user.id,
          payloadJson: kitchenTicket({ type: "CANCELLATION", order, items: kitchenItems, revision: CANCELLATION_REVISION, tableNumber: session?.customerJson?.tableNumber, note: `Reason: ${cleanReason}`, categories: await menuCategories(tx, restaurantId, kitchenItems), createdAt: now })
        }
      });
    }
    const printer = await tx.restaurantPrinterSettings.findUnique({ where: { restaurantId }, select: { kitchenPrinterEnabled: true } });
    const kitchenCancellation = ticket
      ? { required: true, kitchenDisplay: "NOTICE_SENT", ticketId: ticket.id, printer: printer?.kitchenPrinterEnabled ? "TICKET_ISSUED_TO_REGISTER" : "NOT_CONFIGURED" }
      : { required: false, kitchenDisplay: "NOT_REQUIRED", ticketId: null, printer: "NOT_REQUIRED" };

    const timeZone = await resolveTimeZone(tx, restaurantId, order.locationId);
    const record = {
      action: "UNPAID_ORDER_VOID",
      orderStatus: newStatus,
      originalOrderValueCents: order.totalCents,
      voidedCents: order.totalCents,
      financialImpactCents: 0,
      restaurantId,
      locationId: order.locationId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      registerDeviceId: device?.id || null,
      requestedByUserId: user.id,
      approvedByUserIds,
      reason: cleanReason,
      voidedAt: now.toISOString(),
      kitchenCancellation,
      closedCardAttempts: checked.confirmed,
      auditEventId
    };
    const appended = await appendCorrection(tx, {
      id: correctionId, restaurantId, locationId: order.locationId, kind: "VOID", orderId: order.id, deviceId: device?.id || null, idempotencyKey: `void:${key}`,
      request: { orderId: order.id, kind: "VOID", amountCents: order.totalCents }, reasonCode, reasonNote: cleanReason,
      amountCents: 0, before: { orderStatus: order.status, originalOrderValueCents: order.totalCents, paid: false },
      after: record, policyVersion: authz.policy.version,
      policySnapshot: { tiers: authz.decision.approval?.tier ?? null, notify: authz.notify }, approvalIds: authz.approvalRows.map((r) => r.id),
      businessDate: businessDateFor(order.createdAt, timeZone), postedBusinessDate: authz.postedBusinessDate, periodClosedAtCreate: authz.periodClosedAtCreate,
      actorRole: user.role, createdByUserId: user.id, now
    });
    await consumeApprovals(tx, authz.approvalRows, appended.entry.id);
    await tx.auditLog.create({
      data: {
        id: auditEventId, restaurantId, actorUserId: user.id, action: "pos.order.voided", entityType: "Order", entityId: order.id,
        metadataJson: { ...record, correctionId: appended.entry.id, statusBefore: order.status, reasonCode, approverUserIds: approvedByUserIds, approvalIds: authz.approvalRows.map((r) => r.id), deviceId: device?.id || null }
      }
    });
    pendingNotify = { restaurantId, kind: "VOID", amountCents: order.totalCents, actorUserId: user.id, orderNumber: order.orderNumber, events: authz.notify, correctionId: appended.entry.id, reasonCode, approverIds: approvedByUserIds, unpaid: true };
    return {
      replayed: false, correctionId: appended.entry.id, orderId: order.id, status: newStatus, voidedCents: order.totalCents,
      financialImpactCents: 0, auditEventId, kitchenCancellation,
      kitchenTicket: ticket ? { id: ticket.id, ...ticket.payloadJson } : null
    };
  });
  if (cancelled) {
    emitKitchenUpdate(cancelled);
    emitOrderUpdate(cancelled);
  }
  if (pendingNotify) await notifyCorrectionEvents(pendingNotify);
  return outcome;
}
