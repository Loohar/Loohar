// Tests for the financial correction policy engine and its owner-approved default tiers. Pure: no database or network.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY as P,
  checkCorrectionInvariants,
  evaluateCorrectionPolicy,
  evaluateCorrection,
  evaluateCashierCorrection,
  cashierLimitFor
} from "../apps/api/src/services/financialCorrectionPolicy.js";

const T0 = new Date("2026-03-01T12:00:00Z");
const mins = (m) => new Date(T0.getTime() + m * 60000);
const original = { capturedCents: 5000, tipCents: 500, capturedAt: T0, tender: "CARD", settled: false, authorizedCents: 5000 };
const corr = (o = {}) => ({ kind: "REFUND_PARTIAL", amountCents: 1000, reasonCode: "CUSTOMER_COMPLAINT", idempotencyKey: "k1", ...o });
const staff = { id: "u1", role: "STAFF" };
const mgr = { id: "u2", role: "MANAGER" };
const owner = { id: "u3", role: "OWNER" };

test("invariants: partial refunds may not total more than captured", () => {
  const prior = [{ kind: "REFUND_PARTIAL", amountCents: 4500 }];
  const r = checkCorrectionInvariants({ original, prior, correction: corr({ amountCents: 501 }) });
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.code === "EXCEEDS_CAPTURED"));
  assert.equal(checkCorrectionInvariants({ original, prior, correction: corr({ amountCents: 500 }) }).ok, true);
});

test("invariants: void and full refund must equal captured and follow nothing", () => {
  assert.equal(checkCorrectionInvariants({ original, correction: corr({ kind: "VOID", amountCents: 5000 }) }).ok, true);
  const bad = checkCorrectionInvariants({ original, correction: corr({ kind: "VOID", amountCents: 4000 }) });
  assert.ok(bad.violations.some((v) => v.code === "FULL_AMOUNT_MISMATCH"));
  const after = checkCorrectionInvariants({ original, prior: [{ kind: "REFUND_PARTIAL", amountCents: 100 }], correction: corr({ kind: "REFUND_FULL", amountCents: 5000 }) });
  assert.ok(after.violations.some((v) => v.code === "FULL_AFTER_PARTIAL"));
});

test("invariants: amounts must be whole cents, idempotency key and reason code required", () => {
  assert.ok(checkCorrectionInvariants({ original, correction: corr({ amountCents: 10.5 }) }).violations.some((v) => v.code === "AMOUNT_NOT_INTEGER_CENTS"));
  assert.ok(checkCorrectionInvariants({ original, correction: corr({ idempotencyKey: "" }) }).violations.some((v) => v.code === "IDEMPOTENCY_KEY_REQUIRED"));
  assert.ok(checkCorrectionInvariants({ original, correction: corr({ reasonCode: "because" }) }).violations.some((v) => v.code === "REASON_CODE_INVALID"));
});

test("invariants: refund must go to the original tender", () => {
  const r = checkCorrectionInvariants({ original, correction: corr({ refundTender: "CASH" }) });
  assert.ok(r.violations.some((v) => v.code === "TENDER_MISMATCH"));
});

test("invariants: card tip cannot be raised after capture; ceiling must come from the processor", () => {
  const card = { ...original, cardProcessed: true };
  const tip = (newTipCents, o = {}) => checkCorrectionInvariants({ original: { ...card, ...o }, correction: corr({ kind: "TIP_ADJUSTMENT", newTipCents, amountCents: Math.abs(newTipCents - 500) }) });
  assert.equal(tip(500 - 100).ok, true, "lowering before capture is fine");
  assert.ok(tip(700).violations.some((v) => v.code === "TIP_ABOVE_PROCESSOR_LIMIT"), "no confirmed headroom above the authorization");
  assert.equal(tip(700, { processorCeilingCents: 5500 }).ok, true);
  assert.ok(tip(1100, { processorCeilingCents: 5500 }).violations.some((v) => v.code === "TIP_ABOVE_PROCESSOR_LIMIT"));
  assert.ok(tip(700, { captured: true, processorCeilingCents: 9000 }).violations.some((v) => v.code === "TIP_INCREASE_AFTER_CAPTURE"));
  assert.ok(tip(700, { settled: true }).violations.some((v) => v.code === "TIP_INCREASE_AFTER_CAPTURE"));
  // Cash or manual payments have no processor ceiling.
  assert.equal(checkCorrectionInvariants({ original, correction: corr({ kind: "TIP_ADJUSTMENT", newTipCents: 900, amountCents: 400 }) }).ok, true);
  const mismatch = checkCorrectionInvariants({ original, correction: corr({ kind: "TIP_ADJUSTMENT", newTipCents: 700, amountCents: 100 }) });
  assert.ok(mismatch.violations.some((v) => v.code === "TIP_DELTA_MISMATCH"));
});

const own = { ...owner, stepUp: true };
const ownA = (id) => ({ userId: id, role: "OWNER", stepUp: true });

test("approved limits: a manager acts alone up to and including $250", () => {
  for (const kind of ["VOID", "REFUND_FULL", "REFUND_PARTIAL"]) {
    assert.equal(evaluateCorrectionPolicy({ ctx: { kind, amountCents: 5001, actor: mgr, now: mins(10), original } }).decision, "allow", kind);
    assert.equal(evaluateCorrectionPolicy({ ctx: { kind, amountCents: 25000, actor: mgr, now: mins(10), original } }).decision, "allow", kind);
    assert.equal(evaluateCorrectionPolicy({ ctx: { kind, amountCents: 25001, actor: mgr, now: mins(10), original } }).decision, "needs_approval", kind);
  }
});

test("approved limits: above the manager limit an owner with step-up acts or authorizes", () => {
  const ctx = { kind: "REFUND_PARTIAL", amountCents: 25001, actor: mgr, now: mins(10), original };
  const r = evaluateCorrectionPolicy({ ctx });
  assert.equal(r.approval.minRole, "OWNER");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [{ userId: "o1", role: "OWNER", stepUp: false }] } }).decision, "needs_approval", "no step-up");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [{ userId: "m8", role: "MANAGER", stepUp: true }, { userId: "m9", role: "MANAGER", stepUp: true }] } }).decision, "needs_approval", "managers are not enough, however many");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [ownA("o1")] } }).decision, "allow");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, actor: owner } }).decision, "needs_approval", "an owner needs their own fresh step-up");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, actor: own } }).decision, "allow");
});

test("approved limits: the limit is tested against everything returned on the order", () => {
  const ctx = { kind: "REFUND_PARTIAL", actor: mgr, now: mins(10), original };
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, amountCents: 5000, priorReducedCents: 20000 } }).decision, "allow");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, amountCents: 1, priorReducedCents: 25000 } }).decision, "needs_approval");
});

test("approved limits: a restaurant's own manager limit applies, and the cashier limit never exceeds it", () => {
  const ctx = { kind: "REFUND_PARTIAL", amountCents: 10001, actor: mgr, now: mins(10), original };
  assert.equal(evaluateCorrectionPolicy({ policy: { ...P, managerLimitCents: 10000 }, ctx }).decision, "needs_approval");
  assert.equal(evaluateCorrectionPolicy({ policy: { ...P, managerLimitCents: 10001 }, ctx }).decision, "allow");
  assert.equal(evaluateCorrectionPolicy({ policy: { ...P, managerLimitCents: undefined }, ctx }).decision, "needs_approval", "an unreadable limit fails closed");
  const crossed = { ...P, cashierWithManagerLimitCents: 9000, managerLimitCents: 4000 };
  assert.equal(cashierLimitFor(crossed), 4000);
  const ask = (amountCents, priorReducedCents = 0, approvals = [{ userId: "m9", role: "MANAGER" }]) => evaluateCashierCorrection({ policy: crossed, kind: "REFUND_PARTIAL", amountCents, priorReducedCents, approvals, actorId: "u1", now: mins(1) }).decision;
  assert.deepEqual([ask(4000), ask(4001), ask(1, 4000)], ["allow", "deny", "deny"]);
});

test("cashier limit: up to and including $50 with a manager, never alone, and no approver unlocks more", () => {
  const ask = (amountCents, approvals) => evaluateCashierCorrection({ kind: "VOID", amountCents, approvals, actorId: "u1", now: mins(1) }).decision;
  const byManager = [{ userId: "m9", role: "MANAGER" }];
  assert.equal(ask(1, []), "needs_approval");
  assert.equal(ask(5000, byManager), "allow");
  assert.equal(ask(5001, byManager), "deny");
  assert.equal(ask(5001, [ownA("o1")]), "deny", "not even an owner sign-off");
  assert.equal(ask(100, [{ userId: "u1", role: "MANAGER" }]), "needs_approval", "never self");
});

test("policy: self-approval is ignored", () => {
  const ctx = { kind: "REFUND_PARTIAL", amountCents: 30000, actor: mgr, now: mins(10), original };
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [{ userId: mgr.id, role: "OWNER", stepUp: true }] } }).decision, "needs_approval");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, actor: { ...own, stepUp: false }, approvals: [ownA(own.id)] } }).decision, "needs_approval");
});

test("policy: insufficient role is denied", () => {
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 100, actor: staff, now: mins(1), original } }).decision, "deny");
});

test("policy: time limits (void window) deny; staff cannot void", () => {
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "VOID", amountCents: 1000, actor: mgr, now: mins(25 * 60), original } }).decision, "deny");
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "VOID", amountCents: 1000, actor: mgr, now: mins(60), original } }).decision, "allow");
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "VOID", amountCents: 1000, actor: staff, now: mins(60), original } }).decision, "deny");
});

test("policy: closed day needs an owner (with step-up) even for small amounts, and the window is configurable", () => {
  const base = { kind: "REFUND_PARTIAL", amountCents: 1000, actor: mgr, now: mins(60), original, dayClosedAt: mins(30) };
  const r = evaluateCorrectionPolicy({ ctx: base });
  assert.equal(r.decision, "needs_approval");
  assert.equal(r.approval.minRole, "OWNER");
  assert.ok(r.notify.includes("CLOSED_DAY_CORRECTION"));
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...base, approvals: [ownA("o1")] } }).decision, "allow");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...base, actor: own } }).decision, "allow", "owner acting with step-up");
  const late = { ...base, now: new Date(base.dayClosedAt.getTime() + 31 * 24 * 3600_000) };
  assert.equal(evaluateCorrectionPolicy({ ctx: late }).decision, "deny");
  const longer = { ...P, closedPeriod: { ...P.closedPeriod, maxAgeAfterDayCloseMs: 60 * 24 * 3600_000 } };
  assert.equal(evaluateCorrectionPolicy({ policy: longer, ctx: { ...late, approvals: [ownA("o1")] } }).decision, "allow");
});

test("policy: a restaurant can load its own policy", () => {
  const strict = { ...P, closedPeriod: { ...P.closedPeriod, afterDayClose: "deny" } };
  const r = evaluateCorrectionPolicy({ policy: strict, ctx: { kind: "REFUND_PARTIAL", amountCents: 100, actor: own, now: mins(60), original, dayClosedAt: mins(30) } });
  assert.equal(r.decision, "deny");
});

test("policy: notifications for high-value refunds and chargeback adjustments", () => {
  const hv = evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 10001, actor: mgr, now: mins(1), original } });
  assert.ok(hv.notify.includes("HIGH_VALUE_REFUND"));
  const cb = evaluateCorrectionPolicy({ ctx: { kind: "CHARGEBACK_ADJUSTMENT", amountCents: 100, actor: own, now: mins(1), original } });
  assert.equal(cb.approval.count, 2);
  assert.ok(cb.notify.includes("CHARGEBACK_ADJUSTMENT"));
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "NOPE", amountCents: 1, actor: owner, now: mins(1), original } }).decision, "deny");
});

test("evaluateCorrection: invariant failure denies before policy is consulted", () => {
  const r = evaluateCorrection({ original, prior: [], correction: corr({ amountCents: 6000 }), ctx: { actor: owner, now: mins(1) } });
  assert.equal(r.decision, "deny");
  assert.deepEqual(r.reasons, ["EXCEEDS_CAPTURED"]);
});

test("default policy carries the approved tiers", () => {
  assert.deepEqual([P.cashierWithManagerLimitCents, P.managerLimitCents], [5000, 25000]);
  assert.equal(P.closedPeriod.maxAgeAfterDayCloseMs, 30 * 24 * 3600_000);
});
