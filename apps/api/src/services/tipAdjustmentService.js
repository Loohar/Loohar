// A customer changing the tip on their own unpaid order through the tracking link.
//
// The order total is a working figure until payment, so it may change, but never silently: the change,
// the audit record and an append-only TIP_ADJUSTMENT ledger row (before and after, reason code,
// actor type) are written in one transaction under a lock on the order. After payment the tip is part
// of what was captured and can only change through the staff correction flow.
import crypto from "node:crypto";
import { prisma } from "../config/prisma.js";
import { appendCorrection, businessDateFor, dayCloseFor, loadPolicy, resolveTimeZone, correctionKeyHash, correctionRequestHash } from "./correctionLedgerService.js";
import { normalizeTipInput } from "./orderWorkflowService.js";
import { httpError } from "./posService.js";

const FINAL_ORDER_STATUSES = ["DELIVERED", "CANCELLED", "REJECTED"];
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{15,127}$/;

function tipSnapshot(order, payment) {
  return {
    tipCents: order.tipCents || 0,
    restaurantTipCents: order.restaurantTipCents || 0,
    driverTipCents: order.driverTipCents || 0,
    tipType: order.tipType,
    totalCents: order.totalCents,
    paymentAmountCents: payment?.amountCents ?? null
  };
}

export async function setTipBeforePayment({ orderId, body, idempotencyKey = null, now = new Date() }) {
  if (idempotencyKey != null && !KEY_PATTERN.test(String(idempotencyKey))) {
    throw httpError("Idempotency-Key must be 16 to 128 letters, numbers, colon, underscore or hyphen.", 400, { code: "CORRECTION_IDEMPOTENCY_KEY_INVALID" });
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { payment: true, restaurantOrderPayment: { select: { id: true } } } });
    if (!order) throw httpError("Order not found.", 404, { code: "ORDER_NOT_FOUND" });
    if (FINAL_ORDER_STATUSES.includes(order.status) || ["PAID", "REFUNDED"].includes(order.payment?.status)) {
      throw httpError("Tips cannot be changed after final payment settlement in this workflow", 409, { code: "ORDER_TIP_LOCKED_AFTER_PAYMENT" });
    }
    // Card orders charge the tip chosen at checkout; changing it would disagree with the amount charged.
    if (order.restaurantOrderPayment) {
      throw httpError("Tips for card orders are set at checkout and cannot be changed here.", 409, { code: "ORDER_TIP_LOCKED" });
    }
    const timeZone = await resolveTimeZone(tx, order.restaurantId, order.locationId);
    const orderDay = businessDateFor(order.createdAt, timeZone);
    if (await dayCloseFor(tx, { restaurantId: order.restaurantId, locationId: order.locationId, businessDate: orderDay })) {
      throw httpError("This order belongs to a closed business day.", 409, { code: "ORDER_TIP_PERIOD_CLOSED" });
    }
    const next = normalizeTipInput({ body, orderType: order.type, subtotalCents: order.subtotalCents });
    if (next.restaurantTipCents === (order.restaurantTipCents || 0) && next.driverTipCents === (order.driverTipCents || 0)) {
      return { order, changed: false, replayed: false, correction: null };
    }
    const nextTotal = Math.max(0, order.subtotalCents - (order.discountCents || 0)) + (order.deliveryFeeCents || 0) + (order.taxCents || 0) + next.tipCents;
    const before = tipSnapshot(order, order.payment);
    const deltaCents = next.tipCents - (order.tipCents || 0);
    const key = idempotencyKey || `tip:${order.id}:${order.tipUpdatedAt ? order.tipUpdatedAt.toISOString() : "none"}:${next.restaurantTipCents}:${next.driverTipCents}`;
    const request = { orderId: order.id, restaurantTipCents: next.restaurantTipCents, driverTipCents: next.driverTipCents };
    // Check the key before changing anything: a late retry of an older request must not undo a newer tip.
    const prior = await tx.financialCorrectionEntry.findUnique({ where: { idempotencyKeyHash: correctionKeyHash(order.restaurantId, key) } });
    if (prior) {
      if (prior.requestHash !== correctionRequestHash(request)) throw httpError("This Idempotency-Key was already used for a different correction.", 409, { code: "CORRECTION_IDEMPOTENCY_KEY_REUSED" });
      return { order, changed: false, replayed: true, correction: prior };
    }
    const policy = await loadPolicy(tx, order.restaurantId, now);
    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        ...next,
        tipUpdatedAt: now,
        totalCents: nextTotal,
        payment: order.payment ? {
          update: {
            amountCents: nextTotal,
            driverTipCents: next.driverTipCents,
            restaurantNetCents: nextTotal - (order.payment.technologyFeeCents || 0) - next.driverTipCents
          }
        } : undefined
      },
      include: { payment: true }
    });
    const after = tipSnapshot(updated, updated.payment);
    const appended = await appendCorrection(tx, {
      restaurantId: order.restaurantId,
      locationId: order.locationId,
      kind: "TIP_ADJUSTMENT",
      orderId: order.id,
      legacyPaymentId: order.payment?.id || null,
      idempotencyKey: key,
      request,
      reasonCode: "CUSTOMER_TIP_CHOICE",
      reasonNote: "Customer changed the tip from the tracking link before payment.",
      amountCents: deltaCents,
      tipDeltaCents: deltaCents,
      before,
      after,
      policyVersion: policy.version,
      businessDate: orderDay,
      postedBusinessDate: businessDateFor(now, timeZone),
      actorType: "CUSTOMER_TOKEN",
      now
    });
    await tx.auditLog.create({
      data: { restaurantId: order.restaurantId, action: "order.tip.updated", entityType: "Order", entityId: order.id, metadataJson: { source: "tracking_link", correctionId: appended.entry.id, beforeTipCents: before.tipCents, afterTipCents: after.tipCents } }
    });
    return { order: updated, changed: true, replayed: appended.replayed, correction: appended.entry };
  });
}

export const tipKeyFingerprint = (key) => crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 12);
