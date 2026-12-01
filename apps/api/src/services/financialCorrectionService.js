// Explanations attached to completed sales and closed drawers. These never change money: the sale,
// refunds and cash ledger stay as they were. Money-moving corrections (void, duplicate payment) go
// through cashRefundService so cash, payment status and reports move together.
import crypto from "crypto";
import { prisma } from "../config/prisma.js";
import { normalizeRefundIdempotencyKey } from "../modules/orderPayments/checkoutIdempotency.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError } from "./posService.js";

const NOTE_KINDS = ["NOTE", "DRAWER_DISCREPANCY_EXPLANATION"];

function keyHash(restaurantId, key) {
  return crypto.createHash("sha256").update(`loohar:correction-note:v1|${restaurantId}|${key}`).digest("hex");
}

function shape(row) {
  return { id: row.id, kind: row.kind, orderId: row.orderId, orderPaymentId: row.orderPaymentId, refundId: row.refundId, cashDrawerSessionId: row.cashDrawerSessionId, amountCents: row.amountCents, reason: row.reason, createdByUserId: row.createdByUserId, createdAt: row.createdAt };
}

export async function addCorrectionNote({ restaurantId, user, kind, orderId, cashDrawerSessionId, reason, idempotencyKey }) {
  await assertPosFeature(restaurantId, "POST");
  await assertPosPermission(user, restaurantId, POS_PERMISSION.REFUND_CASH);
  const key = normalizeRefundIdempotencyKey(idempotencyKey);
  if (!NOTE_KINDS.includes(kind)) throw httpError("Choose NOTE or DRAWER_DISCREPANCY_EXPLANATION.", 400, { code: "POS_CORRECTION_KIND_INVALID" });
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3 || cleanReason.length > 1000) throw httpError("Enter the note (3 to 1000 characters).", 400, { code: "POS_CORRECTION_REASON_REQUIRED" });
  if (kind === "NOTE" && !orderId) throw httpError("A note must name an order.", 400, { code: "POS_CORRECTION_TARGET_REQUIRED" });
  if (kind === "DRAWER_DISCREPANCY_EXPLANATION" && !cashDrawerSessionId) throw httpError("A drawer explanation must name a drawer session.", 400, { code: "POS_CORRECTION_TARGET_REQUIRED" });

  let order = null;
  let session = null;
  if (orderId) {
    order = await prisma.order.findFirst({ where: { id: orderId, restaurantId }, include: { restaurantOrderPayment: { select: { id: true } } } });
    if (!order) throw httpError("Order not found.", 404, { code: "POS_CASH_ORDER_NOT_FOUND" });
  }
  if (cashDrawerSessionId) {
    session = await prisma.cashDrawerSession.findFirst({ where: { id: cashDrawerSessionId, restaurantId } });
    if (!session) throw httpError("Drawer session not found.", 404, { code: "POS_CORRECTION_SESSION_NOT_FOUND" });
    if (!session.closedAt) throw httpError("Explain a discrepancy after the drawer is closed.", 409, { code: "POS_CORRECTION_SESSION_OPEN" });
  }
  const hash = keyHash(restaurantId, key);
  const existing = await prisma.financialCorrection.findUnique({ where: { idempotencyKey: hash } });
  if (existing) {
    if (existing.reason !== cleanReason || existing.kind !== kind) throw httpError("This Idempotency-Key was already used for a different note.", 409, { code: "REFUND_IDEMPOTENCY_KEY_REUSED" });
    return { correction: shape(existing), replayed: true };
  }
  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.financialCorrection.create({
      data: {
        restaurantId,
        locationId: order?.locationId || session?.locationId || null,
        kind,
        orderId: order?.id || null,
        orderPaymentId: order?.restaurantOrderPayment?.id || null,
        cashDrawerSessionId: session?.id || null,
        amountCents: 0,
        reason: cleanReason,
        createdByUserId: user.id,
        idempotencyKey: hash,
        metadataJson: session ? { discrepancyCents: session.discrepancyCents, expectedCashCents: session.expectedCashCents, closingCashCents: session.closingCashCents } : null
      }
    });
    await tx.auditLog.create({
      data: { actorUserId: user.id, restaurantId, action: "pos.correction.noted", entityType: "FinancialCorrection", entityId: row.id, metadataJson: { kind, orderId: order?.id || null, cashDrawerSessionId: session?.id || null } }
    });
    return row;
  });
  return { correction: shape(created), replayed: false };
}

export async function listCorrections({ restaurantId, user, orderId, cashDrawerSessionId }) {
  await assertPosFeature(restaurantId, "POST");
  await assertPosPermission(user, restaurantId, POS_PERMISSION.REFUND_CASH);
  if (!orderId && !cashDrawerSessionId) throw httpError("Give an orderId or cashDrawerSessionId.", 400, { code: "POS_CORRECTION_TARGET_REQUIRED" });
  const rows = await prisma.financialCorrection.findMany({
    where: { restaurantId, ...(orderId ? { orderId: String(orderId) } : {}), ...(cashDrawerSessionId ? { cashDrawerSessionId: String(cashDrawerSessionId) } : {}) },
    orderBy: { createdAt: "asc" },
    take: 200
  });
  return { corrections: rows.map(shape) };
}
