// Whether money has been, or could still be, collected for an order.
//
// An unpaid order may be voided only when the card company confirms that no card attempt on it can ever
// succeed. A decline or a cancelled reader prompt must not hold an order open forever, but nothing the
// register says is taken as proof: the provider is asked, and anything pending, authorized, captured or
// unreadable keeps the order from being voided.
import { prisma } from "../config/prisma.js";
import { stripeRequest } from "../modules/paymentProviders/stripeRest.js";

export const SETTLED_PAYMENT_STATUSES = Object.freeze(["AUTHORIZED", "PAID", "PARTIALLY_REFUNDED", "REFUNDED"]);
const SETTLED_LEGACY_STATUSES = ["AUTHORIZED", "PAID", "REFUNDED"];
// A PaymentIntent created but not yet written to the order is visible to the provider's search only
// after a short delay, so an attempt with no stored reference is not judged before this.
export const UNSAVED_ATTEMPT_GRACE_MS = 2 * 60_000;

export const isSettledPayment = (payment) => Boolean(payment) && SETTLED_PAYMENT_STATUSES.includes(payment.status);
export const hasCollectedMoney = (order) => isSettledPayment(order?.restaurantOrderPayment) || SETTLED_LEGACY_STATUSES.includes(order?.payment?.status);

// What the register shows as the payment status of an order, separate from the order and kitchen status.
export function paymentStatusFor(order) {
  const payment = order?.restaurantOrderPayment;
  if (payment?.status === "PAID" || order?.payment?.status === "PAID") return "PAID";
  if (payment?.status === "PARTIALLY_REFUNDED") return "PARTIALLY_REFUNDED";
  if (payment?.status === "REFUNDED" || order?.payment?.status === "REFUNDED") return "REFUNDED";
  if (payment?.status === "AUTHORIZED" || order?.payment?.status === "AUTHORIZED") return "AUTHORIZED";
  if (payment?.status === "PROCESSING") return "PROCESSING";
  if (payment?.status === "FAILED") return "FAILED";
  if (payment?.providerPaymentIntentId && payment.status !== "CANCELED") return "CARD_PENDING";
  return "UNPAID";
}

export function classifyIntent(intent, localStatus) {
  if (intent?.status === "canceled") return "CANCELED";
  if (["succeeded", "requires_capture"].includes(intent?.status)) return "COLLECTED";
  if (intent?.status === "requires_payment_method" && (intent.last_payment_error || localStatus === "FAILED")) return "FAILED";
  return "PENDING";
}

function stateError(message, code, status = 409) {
  return Object.assign(new Error(message), { status, code });
}

const hasPayment = () => stateError("This order has a payment on it. Refund the payment instead of voiding the order.", "ORDER_VOID_HAS_PAYMENT");
const pending = () => stateError("A card payment for this order is still in progress. Cancel it on the card reader, or wait for it to finish, before voiding.", "ORDER_VOID_CARD_ATTEMPT_PENDING");
const unknown = () => stateError("The card company could not confirm that the card attempt on this order is over, so it cannot be voided yet. Try again shortly.", "ORDER_VOID_CARD_ATTEMPT_UNRESOLVED");

// Makes one intent final, or throws. Returns the provider's confirmed status.
async function closeIntent({ secretKey, stripeAccount, intentId, localStatus }) {
  const path = `/payment_intents/${encodeURIComponent(intentId)}`;
  let intent;
  try {
    intent = await stripeRequest({ secretKey, stripeAccount, path, method: "GET" });
  } catch {
    // A provider error is never passed through: its 401 or 403 would read as the employee's own.
    throw unknown();
  }
  const state = classifyIntent(intent, localStatus);
  if (state === "COLLECTED") throw hasPayment();
  if (state === "PENDING") throw pending();
  if (state === "FAILED") {
    // A declined PaymentIntent can still be paid with another card, so it is cancelled first.
    const cancelled = await stripeRequest({ secretKey, stripeAccount, path: `${path}/cancel`, body: new URLSearchParams({ cancellation_reason: "abandoned" }) }).catch(() => null);
    if (cancelled?.status !== "canceled") throw unknown();
  }
  return { intentId, providerStatus: "canceled", declined: state === "FAILED" };
}

async function connectAccount(restaurantId) {
  const merchant = await prisma.restaurantMerchantAccount.findUnique({ where: { restaurantId_provider: { restaurantId, provider: "STRIPE_CONNECT" } } });
  return merchant?.stripeAccountId || null;
}

// Runs outside any database transaction (it talks to the provider). Resolves to what was confirmed; the
// caller re-reads the payment row under the order lock and refuses if it changed in between.
export async function reconcileCardAttempt({ order, now = new Date() }) {
  if (hasCollectedMoney(order)) throw hasPayment();
  const confirmed = [];
  const payment = order.restaurantOrderPayment;
  if (payment && payment.provider !== "MANUAL") {
    if (payment.provider !== "STRIPE_CONNECT") throw unknown();
    const secretKey = process.env.STRIPE_CONNECT_SECRET_KEY;
    const stripeAccount = await connectAccount(order.restaurantId);
    if (payment.providerPaymentIntentId) {
      if (!secretKey || !stripeAccount) throw unknown();
      confirmed.push(await closeIntent({ secretKey, stripeAccount, intentId: payment.providerPaymentIntentId, localStatus: payment.status }));
    } else if (payment.status === "PROCESSING") {
      throw unknown();
    } else if (stripeAccount) {
      // No reference was stored. Without a connected account no attempt could have reached the provider.
      // A row already marked cancelled had its reference stored and then cleared, so the search has had it.
      const maybeUnindexed = payment.status !== "CANCELED" && now.getTime() - new Date(payment.updatedAt).getTime() < UNSAVED_ATTEMPT_GRACE_MS;
      if (!secretKey || maybeUnindexed) throw unknown();
      const query = new URLSearchParams({ query: `metadata['orderPaymentId']:'${payment.id}'` });
      let found;
      try {
        found = await stripeRequest({ secretKey, stripeAccount, path: `/payment_intents/search?${query}`, method: "GET" });
      } catch {
        throw unknown();
      }
      if (!Array.isArray(found?.data) || found.has_more) throw unknown();
      for (const intent of found.data) confirmed.push(await closeIntent({ secretKey, stripeAccount, intentId: intent.id, localStatus: payment.status }));
    }
  }
  // The older online checkout records its card attempt on the legacy payment row.
  const legacy = order.payment;
  if (legacy && legacy.status !== "FAILED") {
    const intentId = legacy.stripePaymentIntentId;
    if (intentId && intentId !== payment?.providerPaymentIntentId) {
      if (!process.env.STRIPE_SECRET_KEY) throw unknown();
      confirmed.push(await closeIntent({ secretKey: process.env.STRIPE_SECRET_KEY, intentId, localStatus: legacy.status }));
    } else if (!intentId && String(legacy.providerPaymentId || "").startsWith("cs_")) {
      throw unknown();
    }
  }
  return {
    orderPaymentId: payment?.id || null,
    intentId: payment?.providerPaymentIntentId || null,
    updatedAt: payment?.updatedAt ? new Date(payment.updatedAt).getTime() : null,
    confirmed
  };
}

// Inside the locked transaction: the attempt being voided must be the one that was just confirmed.
export function assertAttemptUnchanged(order, checked) {
  if (hasCollectedMoney(order)) throw hasPayment();
  const payment = order.restaurantOrderPayment;
  if ((payment?.id || null) !== checked.orderPaymentId) throw unknown();
  if (!payment) return;
  if ((payment.providerPaymentIntentId || null) !== checked.intentId || new Date(payment.updatedAt).getTime() !== checked.updatedAt) throw unknown();
}
