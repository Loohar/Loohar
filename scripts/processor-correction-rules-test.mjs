import test from "node:test";
import assert from "node:assert/strict";
import { providerActionFor, documentedRefundWindowMs } from "../apps/api/src/services/processorCorrectionRules.js";

const base = { capturedCents: 5000, alreadyReducedCents: 0 };
test("Stripe: uncaptured payment is canceled, captured payment is refunded", () => {
  assert.equal(providerActionFor({ provider: "STRIPE_CONNECT", kind: "VOID", amountCents: 5000, state: { ...base, stripeStatus: "requires_capture" } }).action, "STRIPE_CANCEL_PAYMENT_INTENT");
  assert.equal(providerActionFor({ provider: "STRIPE_CONNECT", kind: "REFUND_FULL", amountCents: 5000, state: { ...base, stripeStatus: "succeeded" } }).action, "STRIPE_CREATE_REFUND");
  assert.equal(providerActionFor({ provider: "STRIPE_CONNECT", kind: "REFUND_PARTIAL", amountCents: 100, state: { ...base, stripeStatus: "requires_capture" } }).supported, false);
  assert.equal(providerActionFor({ provider: "STRIPE_CONNECT", kind: "VOID", amountCents: 5000, state: { ...base, stripeStatus: "canceled" } }).supported, false);
});
test("Authorize.net: void before settlement, refund after, unknown state refused", () => {
  assert.equal(providerActionFor({ provider: "AUTHORIZE_NET", kind: "VOID", amountCents: 5000, state: { ...base, settled: false } }).action, "ANET_VOID");
  assert.equal(providerActionFor({ provider: "AUTHORIZE_NET", kind: "REFUND_PARTIAL", amountCents: 100, state: { ...base, settled: true } }).action, "ANET_REFUND");
  assert.equal(providerActionFor({ provider: "AUTHORIZE_NET", kind: "REFUND_FULL", amountCents: 5000, state: base }).supported, false);
  assert.equal(providerActionFor({ provider: "AUTHORIZE_NET", kind: "REFUND_PARTIAL", amountCents: 100, state: { ...base, settled: false } }).supported, false);
  assert.equal(documentedRefundWindowMs("AUTHORIZE_NET"), 180 * 24 * 3600_000);
  assert.equal(documentedRefundWindowMs("STRIPE_CONNECT"), null);
});
test("card tip raises are refused for both processors (unverified or not wired)", () => {
  for (const provider of ["STRIPE_CONNECT", "AUTHORIZE_NET"]) assert.equal(providerActionFor({ provider, kind: "TIP_ADJUSTMENT", amountCents: 100, state: base }).supported, false);
});
test("never more than what remains; cash is ledger and drawer only", () => {
  assert.equal(providerActionFor({ provider: "STRIPE_CONNECT", kind: "REFUND_PARTIAL", amountCents: 600, state: { capturedCents: 1000, alreadyReducedCents: 500, stripeStatus: "succeeded" } }).supported, false);
  assert.equal(providerActionFor({ provider: "MANUAL", kind: "REFUND_PARTIAL", amountCents: 100, state: base }).action, "CASH_REFUND");
});
