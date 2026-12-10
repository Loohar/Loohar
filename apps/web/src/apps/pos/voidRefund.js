// Pure rules the register uses to decide which return actions to offer for an order. The server decides
// everything that matters (approval, limit, closed day); this only avoids offering what can never work and
// words each outcome honestly, in particular that a card refund the provider has not confirmed is pending.
import { isUnpaid } from "./openChecks.js";

export const VOIDABLE_UNPAID_STATUSES = Object.freeze(["PENDING", "ACCEPTED", "PREPARING", "READY"]);
const RETURNABLE_PAYMENT_STATUSES = ["PAID", "PARTIALLY_REFUNDED"];

export function saleTender(order) {
  const payment = order?.restaurantOrderPayment;
  if (!payment) return null;
  if (payment.provider === "MANUAL" && payment.quoteJson?.source === "POS_CASH") return "CASH";
  if (payment.provider === "STRIPE_CONNECT") return "CARD";
  return null;
}

// Refunds that count against the sale: pending ones are held, failed and cancelled ones are not.
export function returnedCents(order) {
  return (order?.restaurantOrderPayment?.refunds || []).filter((refund) => ["PENDING", "SUCCEEDED"].includes(refund.status)).reduce((sum, refund) => sum + refund.amountCents, 0);
}

export function refundableCents(order) {
  const payment = order?.restaurantOrderPayment;
  if (!saleTender(order) || !RETURNABLE_PAYMENT_STATUSES.includes(payment.status)) return 0;
  return Math.max(0, payment.totalCents - returnedCents(order));
}

export const hasPendingRefund = (order) => (order?.restaurantOrderPayment?.refunds || []).some((refund) => refund.status === "PENDING");

// An order that was sent to the kitchen and has nothing paid on it. A card attempt that did not collect money
// does not hide the button; the server asks the card provider what really happened before allowing the void.
export function isVoidableUnpaid(order) {
  if (!order || !isUnpaid(order) || order.restaurantOrderPayment?.checkoutIdempotencyKeyHash) return false;
  return VOIDABLE_UNPAID_STATUSES.includes(order.status);
}

// The operation name the server classifies the request as; it must match for the manager's sign-off to apply.
export function approvalOperation({ order, amountCents, kind = null }) {
  if (kind === "VOID_ENTERED_IN_ERROR" || !order?.restaurantOrderPayment || isUnpaid(order)) return "VOID";
  return returnedCents(order) === 0 && amountCents === order.restaurantOrderPayment.totalCents ? "REFUND_FULL" : "REFUND_PARTIAL";
}

export function operationLabel({ order, kind = null }) {
  if (!order?.restaurantOrderPayment || isUnpaid(order)) return "Void unpaid order";
  if (kind === "VOID_ENTERED_IN_ERROR") return "Void completed cash sale";
  return saleTender(order) === "CARD" ? "Card refund" : "Cash refund";
}

export function reasonCodeFor(kind = null) {
  return kind === "VOID_ENTERED_IN_ERROR" ? "ENTERED_IN_ERROR" : kind === "DUPLICATE_PAYMENT" ? "DUPLICATE_PAYMENT" : "OTHER_WITH_NOTE";
}

export function refundDoneMessage({ order, amountCents, pending = false, money }) {
  if (saleTender(order) === "CARD") {
    return pending
      ? `${money(amountCents)} card refund requested for ${order.orderNumber}. It is PENDING until the card company confirms it; do not tell the customer it is done.`
      : `${money(amountCents)} refunded to the customer's original card for ${order.orderNumber}.`;
  }
  return `${money(amountCents)} refund recorded for ${order.orderNumber}. Hand the customer ${money(amountCents)}.`;
}
