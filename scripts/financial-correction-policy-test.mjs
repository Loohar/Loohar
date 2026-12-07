// Tests for the PROPOSED financial correction policy engine. The default values asserted here are
// proposals pending owner decisions; tests that depend on them say so. Pure: no database or network.
import test from "node:test";
import assert from "node:assert/strict";
import {
  PROPOSED_DEFAULT_POLICY as P,
  checkCorrectionInvariants,
  evaluateCorrectionPolicy,
  evaluateCorrection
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

test("invariants: tip raise blocked after settlement; limit over authorization", () => {
  const tip = (newTipCents, o = {}) => checkCorrectionInvariants({ original: { ...original, ...o }, correction: corr({ kind: "TIP_ADJUSTMENT", newTipCents, amountCents: Math.abs(newTipCents - 500) }) });
  assert.equal(tip(700).ok, true);
  assert.ok(tip(700, { settled: true }).violations.some((v) => v.code === "TIP_INCREASE_AFTER_SETTLEMENT"));
  assert.equal(tip(300, { settled: true }).ok, true, "lowering a tip after settlement is a refund-like reduction, not blocked here");
  // PROPOSED DEFAULT: +20% over authorization. 5000 authorized -> ceiling 6000; base 4500 + tip 1500 = 6000 ok, 1501 not.
  assert.equal(tip(1500).ok, true);
  assert.ok(tip(1501).violations.some((v) => v.code === "TIP_ABOVE_PROCESSOR_LIMIT"));
  const mismatch = checkCorrectionInvariants({ original, correction: corr({ kind: "TIP_ADJUSTMENT", newTipCents: 700, amountCents: 100 }) });
  assert.ok(mismatch.violations.some((v) => v.code === "TIP_DELTA_MISMATCH"));
});

test("policy (proposed defaults): small partial refund by manager is allowed alone; mid tier needs one approval", () => {
  const small = evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 4000, actor: mgr, now: mins(10), original } });
  assert.equal(small.decision, "allow");
  const mid = evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 10000, actor: mgr, now: mins(10), original } });
  assert.equal(mid.decision, "needs_approval");
  assert.deepEqual([mid.approval.minRole, mid.approval.count], ["MANAGER", 1]);
});

test("policy: self-approval banned and duplicate approvers counted once", () => {
  const ctx = { kind: "REFUND_PARTIAL", amountCents: 10000, actor: mgr, now: mins(10), original };
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [{ userId: mgr.id, role: "MANAGER" }] } }).decision, "needs_approval");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...ctx, approvals: [{ userId: owner.id, role: "OWNER" }] } }).decision, "allow");
  const two = { ...ctx, amountCents: 30000 };
  const dup = evaluateCorrectionPolicy({ ctx: { ...two, approvals: [{ userId: "o1", role: "OWNER" }, { userId: "o1", role: "OWNER" }] } });
  assert.equal(dup.decision, "needs_approval");
  assert.equal(dup.approval.missing, 1);
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...two, approvals: [{ userId: "o1", role: "OWNER" }, { userId: "o2", role: "OWNER" }] } }).decision, "allow");
});

test("policy: insufficient role is denied; low-role approver does not count", () => {
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 100, actor: staff, now: mins(1), original } }).decision, "deny");
  const r = evaluateCorrectionPolicy({ ctx: { kind: "REFUND_PARTIAL", amountCents: 10000, actor: mgr, now: mins(1), original, approvals: [{ userId: "s9", role: "STAFF" }] } });
  assert.equal(r.decision, "needs_approval");
});

test("policy: time limits (void window) deny", () => {
  const r = evaluateCorrectionPolicy({ ctx: { kind: "VOID", amountCents: 1000, actor: staff, now: mins(3 * 60), original } });
  assert.equal(r.decision, "deny");
});

test("policy: closed day raises the bar to owner approval and expires", () => {
  const base = { kind: "REFUND_PARTIAL", amountCents: 1000, actor: mgr, now: mins(60), original, dayClosedAt: mins(30) };
  const r = evaluateCorrectionPolicy({ ctx: base });
  assert.equal(r.decision, "needs_approval");
  assert.equal(r.approval.minRole, "OWNER");
  assert.equal(evaluateCorrectionPolicy({ ctx: { ...base, approvals: [{ userId: owner.id, role: "OWNER" }] } }).decision, "allow");
  const late = { ...base, now: new Date(base.dayClosedAt.getTime() + 31 * 24 * 3600_000) };
  assert.equal(evaluateCorrectionPolicy({ ctx: late }).decision, "deny");
});

test("policy: a restaurant can load its own policy, including deny after close", () => {
  const strict = { ...P, closedPeriod: { ...P.closedPeriod, afterDayClose: "deny" } };
  const r = evaluateCorrectionPolicy({ policy: strict, ctx: { kind: "REFUND_PARTIAL", amountCents: 100, actor: owner, now: mins(60), original, dayClosedAt: mins(30) } });
  assert.equal(r.decision, "deny");
  const noBan = { ...P, kinds: { ...P.kinds, REFUND_PARTIAL: { ...P.kinds.REFUND_PARTIAL, selfApprovalBan: false } } };
  const ok = evaluateCorrectionPolicy({ policy: noBan, ctx: { kind: "REFUND_PARTIAL", amountCents: 10000, actor: owner, now: mins(1), original, approvals: [{ userId: owner.id, role: "OWNER" }] } });
  assert.equal(ok.decision, "allow");
});

test("policy: chargeback adjustment needs two owners; unknown kind denied", () => {
  const r = evaluateCorrectionPolicy({ ctx: { kind: "CHARGEBACK_ADJUSTMENT", amountCents: 100, actor: owner, now: mins(1), original } });
  assert.equal(r.approval.count, 2);
  assert.equal(evaluateCorrectionPolicy({ ctx: { kind: "NOPE", amountCents: 1, actor: owner, now: mins(1), original } }).decision, "deny");
});

test("evaluateCorrection: invariant failure denies before policy is consulted", () => {
  const r = evaluateCorrection({ original, prior: [], correction: corr({ amountCents: 6000 }), ctx: { actor: owner, now: mins(1) } });
  assert.equal(r.decision, "deny");
  assert.deepEqual(r.reasons, ["EXCEEDS_CAPTURED"]);
});

test("proposed default policy is flagged as unapproved", () => {
  assert.equal(P.proposedDefaultsNotApproved, true);
});
