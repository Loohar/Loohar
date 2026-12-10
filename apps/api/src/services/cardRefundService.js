// Card refunds at the register. The money goes back to the original card through the same code that
// serves the restaurant dashboard (reservation under a payment lock, cumulative cap, provider
// idempotency key, correction ledger row); this wrapper only adds what a register needs: the sale must be
// on this register's location, the amount and reason must be stated, and a cashier's request is decided
// by the cashier rules (manager PIN approval for this exact refund, up to the cashier limit).
// The provider may take time: a refund the provider has not confirmed is returned as PENDING.
import { prisma } from "../config/prisma.js";
import { refundOrderPayment } from "../modules/orderPayments/orderPaymentService.js";
import { stepUpOwner } from "./correctionAuthorizationService.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError } from "./posService.js";

export async function refundCardPaymentAtRegister({ restaurantId, user, orderId, amountCents, reason, reasonCode, approvalIds = [], idempotencyKey, sessionDevice, mfaCode = null }) {
  await assertPosFeature(restaurantId, "POST");
  await assertPosPermission(user, restaurantId, user.role === "CASHIER" ? POS_PERMISSION.ACCESS : POS_PERMISSION.REFUND_CASH);
  if (!sessionDevice?.id) throw httpError("Unlock this register first.", 401, { code: "POS_SESSION_REQUIRED" });
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw httpError("Enter a refund amount greater than zero, in whole cents.", 400, { code: "POS_CARD_REFUND_AMOUNT_INVALID" });
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3 || cleanReason.length > 500) throw httpError("Enter the reason for this refund (3 to 500 characters).", 400, { code: "POS_CARD_REFUND_REASON_REQUIRED" });
  if (!reasonCode) throw httpError("Choose a reason code for this refund.", 400, { code: "POS_CORRECTION_REASON_CODE_REQUIRED" });
  if (!orderId) throw httpError("orderId is required.", 400, { code: "POS_CARD_ORDER_REQUIRED" });
  const order = await prisma.order.findFirst({
    where: { id: String(orderId), restaurantId, locationId: sessionDevice.locationId || null },
    include: { restaurantOrderPayment: { select: { provider: true, status: true, providerPaymentIntentId: true } } }
  });
  if (!order) throw httpError("Order not found for this register location.", 404, { code: "POS_CARD_ORDER_NOT_FOUND" });
  const payment = order.restaurantOrderPayment;
  if (!payment || payment.provider !== "STRIPE_CONNECT" || !payment.providerPaymentIntentId) {
    throw httpError("Only a sale paid by card can be refunded to a card.", 409, { code: "POS_CARD_REFUND_NOT_CARD_SALE" });
  }
  const refund = await refundOrderPayment({ orderId: order.id, amountCents, reason: cleanReason, reasonCode, approvalIds, user: await stepUpOwner(user, mfaCode), idempotencyKey, deviceId: sessionDevice.id });
  return {
    refund: { id: refund.id, status: refund.status, provider: refund.provider, amountCents: refund.amountCents, reason: refund.reason, createdAt: refund.createdAt },
    // Only the provider's confirmation makes a refund final.
    pending: refund.status === "PENDING"
  };
}
