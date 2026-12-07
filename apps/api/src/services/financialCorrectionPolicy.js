// Pure policy and invariant engine for financial corrections. No database, no clock, no network.
//
// STATUS: PREPARATION ONLY. Nothing in the running API calls this module yet. Every number in
// PROPOSED_DEFAULT_POLICY is a PROPOSED DEFAULT awaiting an owner decision (see
// docs/pos/FINANCIAL_CORRECTIONS_DESIGN.md, "Decisions required from the owner"). A restaurant
// would load its own policy object; these defaults must not be treated as approved business rules.

export const CORRECTION_KINDS = Object.freeze([
  "VOID",
  "REFUND_FULL",
  "REFUND_PARTIAL",
  "TIP_ADJUSTMENT",
  "CASH_CORRECTION",
  "PAYMENT_METHOD_CORRECTION",
  "CHARGEBACK_ADJUSTMENT"
]);

// Kinds that reduce what was collected and so count against the original captured amount.
const REDUCING_KINDS = new Set(["VOID", "REFUND_FULL", "REFUND_PARTIAL", "CHARGEBACK_ADJUSTMENT"]);

export const ROLE_RANK = Object.freeze({ NONE: 0, STAFF: 1, MANAGER: 2, OWNER: 3 });
export const DECISIONS = Object.freeze({ ALLOW: "allow", NEEDS_APPROVAL: "needs_approval", DENY: "deny" });

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// PROPOSED DEFAULTS - NOT APPROVED. Dollar tiers are cents. `requires` is the minimum approver role
// for a correction up to `upToCents` (null = no upper bound); `approvals` is how many distinct people.
export const PROPOSED_DEFAULT_POLICY = Object.freeze({
  version: "PROPOSED-0",
  proposedDefaultsNotApproved: true,
  requireReasonCode: true,
  reasonCodes: ["ENTERED_IN_ERROR", "DUPLICATE_PAYMENT", "CUSTOMER_COMPLAINT", "ITEM_UNAVAILABLE", "WRONG_TENDER", "TIP_CORRECTION", "CASH_COUNT_ERROR", "CHARGEBACK", "OTHER_WITH_NOTE"],
  refundToOriginalTenderOnly: true,
  closedPeriod: {
    // "deny": nobody; "owner_with_approval": owner role plus the kind's normal approvals;
    // "same_as_open": no special treatment.
    afterShiftClose: "owner_with_approval",
    afterDayClose: "owner_with_approval",
    maxAgeAfterDayCloseMs: 30 * DAY
  },
  tip: { adjustWindowMs: 24 * HOUR, maxPercentOfOriginalBase: 100, maxPercentOverAuthorized: 20 },
  kinds: {
    VOID: { actorMinRole: "STAFF", selfApprovalBan: true, maxAgeMs: 2 * HOUR, tiers: [{ upToCents: 2500, requires: "NONE", approvals: 0 }, { upToCents: 10000, requires: "MANAGER", approvals: 1 }, { upToCents: null, requires: "OWNER", approvals: 1 }] },
    REFUND_FULL: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 90 * DAY, tiers: [{ upToCents: 5000, requires: "NONE", approvals: 0 }, { upToCents: 20000, requires: "MANAGER", approvals: 1 }, { upToCents: null, requires: "OWNER", approvals: 2 }] },
    REFUND_PARTIAL: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 90 * DAY, tiers: [{ upToCents: 5000, requires: "NONE", approvals: 0 }, { upToCents: 20000, requires: "MANAGER", approvals: 1 }, { upToCents: null, requires: "OWNER", approvals: 2 }] },
    TIP_ADJUSTMENT: { actorMinRole: "STAFF", selfApprovalBan: true, maxAgeMs: 24 * HOUR, tiers: [{ upToCents: 2000, requires: "NONE", approvals: 0 }, { upToCents: null, requires: "MANAGER", approvals: 1 }] },
    CASH_CORRECTION: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 7 * DAY, tiers: [{ upToCents: 2000, requires: "NONE", approvals: 0 }, { upToCents: null, requires: "OWNER", approvals: 1 }] },
    PAYMENT_METHOD_CORRECTION: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 7 * DAY, tiers: [{ upToCents: null, requires: "OWNER", approvals: 1 }] },
    CHARGEBACK_ADJUSTMENT: { actorMinRole: "OWNER", selfApprovalBan: true, maxAgeMs: null, tiers: [{ upToCents: null, requires: "OWNER", approvals: 2 }] }
  }
});

function isCents(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

// Double-entry style checks against the original captured payment. `prior` is the list of earlier
// non-failed correction rows for the same payment. Returns { ok, violations: [{code, message}] }.
export function checkCorrectionInvariants({ original, prior = [], correction, policy = PROPOSED_DEFAULT_POLICY }) {
  const violations = [];
  const fail = (code, message) => violations.push({ code, message });
  if (!CORRECTION_KINDS.includes(correction?.kind)) fail("KIND_UNKNOWN", "Unknown correction kind.");
  if (!isCents(original?.capturedCents) || !isCents(correction?.amountCents)) {
    fail("AMOUNT_NOT_INTEGER_CENTS", "Amounts must be non-negative whole cents.");
    return { ok: false, violations };
  }
  const amount = correction.amountCents;
  if (amount === 0 && correction.kind !== "PAYMENT_METHOD_CORRECTION") fail("AMOUNT_ZERO", "A correction must change an amount.");
  if (correction.kind !== "PAYMENT_METHOD_CORRECTION" && !correction.idempotencyKey) fail("IDEMPOTENCY_KEY_REQUIRED", "Every correction needs an idempotency key.");
  if (policy.requireReasonCode && !policy.reasonCodes.includes(correction.reasonCode)) fail("REASON_CODE_INVALID", "Choose a listed reason code.");
  if (correction.kind === "VOID" || correction.kind === "REFUND_FULL") {
    // A full return must return exactly what is left and must not follow earlier reducing entries
    // unless they are the only reason it is not whole (then it is a partial).
    const reducedBefore = prior.filter((p) => REDUCING_KINDS.has(p.kind)).reduce((s, p) => s + p.amountCents, 0);
    if (reducedBefore !== 0) fail("FULL_AFTER_PARTIAL", "A void or full refund needs nothing returned before.");
    if (amount !== original.capturedCents) fail("FULL_AMOUNT_MISMATCH", "A void or full refund must equal the captured amount.");
  }
  if (REDUCING_KINDS.has(correction.kind)) {
    const reduced = prior.filter((p) => REDUCING_KINDS.has(p.kind)).reduce((s, p) => s + p.amountCents, 0);
    if (reduced + amount > original.capturedCents) {
      fail("EXCEEDS_CAPTURED", `Corrections would total ${reduced + amount} against ${original.capturedCents} captured.`);
    }
  }
  if (correction.kind === "TIP_ADJUSTMENT") {
    const tipNow = original.tipCents ?? 0;
    const newTip = correction.newTipCents;
    if (!isCents(newTip)) fail("TIP_NEW_INVALID", "Give the new tip in whole cents.");
    else {
      const base = original.capturedCents - tipNow;
      if (correction.amountCents !== Math.abs(newTip - tipNow)) fail("TIP_DELTA_MISMATCH", "Amount must equal the tip change.");
      if (base > 0 && newTip * 100 > base * policy.tip.maxPercentOfOriginalBase) fail("TIP_ABOVE_MAX_PERCENT", "Tip is above the allowed share of the bill.");
      if (original.settled && newTip > tipNow) fail("TIP_INCREASE_AFTER_SETTLEMENT", "A tip cannot be raised after the payment settled; the processor will not take it.");
      if (isCents(original.authorizedCents) && !original.settled) {
        const ceiling = Math.floor(original.authorizedCents * (100 + policy.tip.maxPercentOverAuthorized) / 100);
        if (original.capturedCents - tipNow + newTip > ceiling) fail("TIP_ABOVE_PROCESSOR_LIMIT", "Total would exceed what the card network allows above the authorization.");
      }
    }
  }
  if (policy.refundToOriginalTenderOnly && REDUCING_KINDS.has(correction.kind) && correction.kind !== "CHARGEBACK_ADJUSTMENT" && correction.refundTender && original.tender && correction.refundTender !== original.tender) {
    fail("TENDER_MISMATCH", "A refund must go back to the original tender.");
  }
  return { ok: violations.length === 0, violations };
}

function rank(role) {
  return ROLE_RANK[role] ?? 0;
}

function tierFor(tiers, amountCents) {
  return tiers.find((t) => t.upToCents === null || amountCents <= t.upToCents) || tiers[tiers.length - 1];
}

// ctx: { kind, amountCents, reasonCode, actor:{id, role}, approvals:[{userId, role}], now, original:{capturedAt},
//        shiftClosedAt?, dayClosedAt? }
// Returns { decision, approval:{ minRole, count, satisfied, missing }|null, reasons:[string] }.
export function evaluateCorrectionPolicy({ policy = PROPOSED_DEFAULT_POLICY, ctx }) {
  const reasons = [];
  const deny = (r) => ({ decision: DECISIONS.DENY, approval: null, reasons: [...reasons, r] });
  const rule = policy?.kinds?.[ctx?.kind];
  if (!rule) return deny(`No policy for kind ${ctx?.kind}.`);
  if (!ctx.actor?.id) return deny("Actor is required.");
  if (rank(ctx.actor.role) < rank(rule.actorMinRole)) return deny(`${ctx.kind} needs role ${rule.actorMinRole} or higher.`);
  const now = ctx.now instanceof Date ? ctx.now.getTime() : Number(ctx.now);
  const capturedAt = ctx.original?.capturedAt ? new Date(ctx.original.capturedAt).getTime() : null;
  if (rule.maxAgeMs != null && capturedAt != null && now - capturedAt > rule.maxAgeMs) {
    return deny(`${ctx.kind} is past its time limit after the original payment.`);
  }
  if (ctx.kind === "TIP_ADJUSTMENT" && capturedAt != null && now - capturedAt > policy.tip.adjustWindowMs) {
    return deny("The tip adjustment window has passed.");
  }

  let tier = tierFor(rule.tiers, ctx.amountCents);
  let minRole = tier.requires;
  let count = tier.approvals;

  // Closed periods raise the bar; they never lower it.
  const cp = policy.closedPeriod || {};
  const mode = ctx.dayClosedAt ? cp.afterDayClose : ctx.shiftClosedAt ? cp.afterShiftClose : "same_as_open";
  if (ctx.dayClosedAt) {
    reasons.push("The business day is closed.");
    if (cp.maxAgeAfterDayCloseMs != null && now - new Date(ctx.dayClosedAt).getTime() > cp.maxAgeAfterDayCloseMs) {
      return deny("Too long after day close for a correction.");
    }
  } else if (ctx.shiftClosedAt) reasons.push("The shift is closed.");
  if (mode === "deny") return deny("Corrections are not allowed after this period closed.");
  if (mode === "owner_with_approval") {
    if (rank(minRole) < ROLE_RANK.OWNER) minRole = "OWNER";
    if (count < 1) count = 1;
  }

  if (count === 0 && minRole === "NONE") return { decision: DECISIONS.ALLOW, approval: null, reasons: [...reasons, "Within the actor's own limit."] };

  const seen = new Set();
  const valid = [];
  for (const a of ctx.approvals || []) {
    if (!a?.userId || seen.has(a.userId)) continue;
    if (rule.selfApprovalBan && a.userId === ctx.actor.id) { reasons.push("Self-approval is not allowed."); continue; }
    if (rank(a.role) < rank(minRole)) continue;
    seen.add(a.userId);
    valid.push(a);
  }
  const missing = Math.max(0, count - valid.length);
  if (missing === 0) return { decision: DECISIONS.ALLOW, approval: { minRole, count, satisfied: true, missing: 0 }, reasons: [...reasons, "Required approvals present."] };
  return { decision: DECISIONS.NEEDS_APPROVAL, approval: { minRole, count, satisfied: false, missing }, reasons: [...reasons, `Needs ${missing} more approval(s) from ${minRole} or higher.`] };
}

// Convenience: invariants first (hard failures deny), then policy.
export function evaluateCorrection({ policy = PROPOSED_DEFAULT_POLICY, original, prior = [], correction, ctx }) {
  const inv = checkCorrectionInvariants({ original, prior, correction, policy });
  if (!inv.ok) return { decision: DECISIONS.DENY, approval: null, reasons: inv.violations.map((v) => v.code) };
  return evaluateCorrectionPolicy({ policy, ctx: { ...ctx, kind: correction.kind, amountCents: correction.amountCents, reasonCode: correction.reasonCode, original: { ...(ctx?.original || {}), capturedAt: original.capturedAt } } });
}
