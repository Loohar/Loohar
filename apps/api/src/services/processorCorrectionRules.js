// Which provider operation a correction needs, limited to rules confirmed in the providers' own
// documentation (cited in docs/pos/FINANCIAL_CORRECTIONS_DESIGN.md, section 4). Anything not confirmed
// returns { supported: false } so callers refuse it rather than guess. This module only decides; it makes
// no provider call, and no route performs the Authorize.net operations yet.
//
// Stripe: docs.stripe.com/refunds, /payments/place-a-hold-on-a-payment-method, /payments/overcapture,
//         /terminal/features/collecting-tips/on-receipt.
// Authorize.net: developer.authorize.net/api/reference/features/payment-transactions.html

const unsupported = (reason) => ({ supported: false, reason });

// state: { stripeStatus?: PaymentIntent status, settled?: boolean (Authorize.net), alreadyReducedCents, capturedCents }
export function providerActionFor({ provider, kind, state = {}, amountCents }) {
  const remaining = (state.capturedCents ?? 0) - (state.alreadyReducedCents ?? 0);
  if (["REFUND_FULL", "REFUND_PARTIAL", "VOID"].includes(kind) && amountCents > remaining) {
    return unsupported("The amount is more than what remains of the captured payment.");
  }
  if (provider === "STRIPE_CONNECT") {
    if (kind === "VOID" || kind === "REFUND_FULL") {
      if (state.stripeStatus === "requires_capture") return { supported: true, action: "STRIPE_CANCEL_PAYMENT_INTENT", note: "An uncaptured charge cannot be refunded; the PaymentIntent is canceled." };
      if (state.stripeStatus === "succeeded") return { supported: true, action: "STRIPE_CREATE_REFUND", note: "Stripe may process an early refund as a reversal; processing fees are not returned." };
      return unsupported(`Stripe PaymentIntent status ${state.stripeStatus || "unknown"} cannot be voided or refunded.`);
    }
    if (kind === "REFUND_PARTIAL") {
      if (state.stripeStatus === "succeeded") return { supported: true, action: "STRIPE_CREATE_REFUND", note: "Several partial refunds are allowed up to the charge amount." };
      return unsupported("A partial refund of an uncaptured Stripe payment is not supported; capture a smaller amount at capture time instead.");
    }
    if (kind === "TIP_ADJUSTMENT") {
      return unsupported("Raising a card tip with Stripe (overcapture) is not implemented: the ceiling is reported per payment and the capture call is not wired.");
    }
  }
  if (provider === "AUTHORIZE_NET") {
    if (kind === "VOID" || kind === "REFUND_FULL") {
      if (state.settled === false) return { supported: true, action: "ANET_VOID", note: "A transaction can be voided only before settlement." };
      if (state.settled === true) return { supported: true, action: "ANET_REFUND", note: "Refund only after settlement, up to the original amount; default window 180 days after settlement." };
      return unsupported("Settlement state is unknown.");
    }
    if (kind === "REFUND_PARTIAL") {
      if (state.settled === true) return { supported: true, action: "ANET_REFUND", note: "Credits against a settled transaction up to the original capture amount." };
      return unsupported("Partial reversal of an unsettled Authorize.net transaction is not documented; void and re-run the sale, or wait for settlement.");
    }
    if (kind === "TIP_ADJUSTMENT") {
      return unsupported("Authorize.net documents one prior-authorization capture of at most the authorized amount; a tip above that is not documented and is refused.");
    }
  }
  if (provider === "MANUAL") {
    if (["VOID", "REFUND_FULL", "REFUND_PARTIAL"].includes(kind)) return { supported: true, action: "CASH_REFUND", note: "Cash back from the open drawer; recorded in the cash ledger." };
    if (kind === "TIP_ADJUSTMENT" || kind === "CASH_CORRECTION") return { supported: true, action: "LEDGER_ONLY" };
  }
  return unsupported(`No verified ${provider || "provider"} rule for ${kind}.`);
}

// Refund age limits that are documented. Stripe's refund page states no fixed window.
export function documentedRefundWindowMs(provider) {
  return provider === "AUTHORIZE_NET" ? 180 * 24 * 3600_000 : null;
}
