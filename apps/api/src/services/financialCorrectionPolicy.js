// Pure policy and invariant engine for financial corrections. No database, no clock, no network.
//
// Used by correctionService and the routes. A restaurant may override the defaults with its own policy
// object (FinancialCorrectionPolicy). See docs/pos/FINANCIAL_CORRECTIONS_DESIGN.md.

export const CORRECTION_KINDS = Object.freeze([
  "VOID",
  "REFUND_FULL",
  "REFUND_PARTIAL",
  "TIP_ADJUSTMENT",
  "CASH_CORRECTION",
  "PAYMENT_METHOD_CORRECTION",
  "CHARGEBACK_ADJUSTMENT",
  "CHARGEBACK_REVERSAL"
]);

// Kinds that reduce what was collected and so count against the original captured amount.
const REDUCING_KINDS = new Set(["VOID", "REFUND_FULL", "REFUND_PARTIAL", "CHARGEBACK_ADJUSTMENT"]);

// What a cashier may ask for, and what the cashier and manager limits apply to.
export const CASHIER_KINDS = Object.freeze(["VOID", "REFUND_FULL", "REFUND_PARTIAL"]);

export const ROLE_RANK = Object.freeze({ NONE: 0, STAFF: 1, MANAGER: 2, OWNER: 3 });
export const DECISIONS = Object.freeze({ ALLOW: "allow", NEEDS_APPROVAL: "needs_approval", DENY: "deny" });

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// DEFAULTS. Voids and refunds follow two limits the owner sets per restaurant:
//   cashier limit (default $50): a cashier asks and a manager authorizes that exact request by PIN;
//   manager limit (default $250): a manager acts on their own session;
//   above the manager limit: an owner acts, or authorizes the request, with a fresh step-up check.
// Both limits are tested against everything returned on the order, not the single request. Other values
// (closed-day rule, 30 day post-close window) are subject to processor and legal limits. All of it is
// configurable through FinancialCorrectionPolicy rows; the engine takes whatever policy object it is given.
//
// Tier fields: upToCents (null = no limit); requires = minimum role of an approver; approvals = number of
// independent approvers (never the actor when selfApprovalBan); ownerActorSatisfies = an OWNER actor with
// step-up needs no further approver; requireOwnerAmongApprovers; stepUp = the owner involved must have a
// fresh step-up (MFA) check; actorCountsAsApprover = the actor may be one of the approvers;
// upToManagerLimit = the tier ends at the restaurant's manager limit.
const T_WITHIN_MANAGER_LIMIT = { upToManagerLimit: true, requires: "NONE", approvals: 0 };
const T_ABOVE_MANAGER_LIMIT = { upToCents: null, requires: "OWNER", approvals: 1, ownerActorSatisfies: true, requireOwnerAmongApprovers: true, stepUp: true };
const T_SMALL = { upToCents: 5000, requires: "NONE", approvals: 0 };
const T_OWNER = { upToCents: 25000, requires: "OWNER", approvals: 1, ownerActorSatisfies: true, stepUp: true };
const T_TWO = { upToCents: null, requires: "MANAGER", approvals: 2, requireOwnerAmongApprovers: true, stepUp: true, actorCountsAsApprover: false };
export const DEFAULT_POLICY = Object.freeze({
  version: "DEFAULT-2",
  requireReasonCode: true,
  // Owner approved: a cashier may carry out a void or refund up to this total per payment when a manager
  // authorizes that exact request. Restaurants may change it.
  cashierWithManagerLimitCents: 5000,
  // The most a manager may void or refund on one order without an owner. Never below the cashier limit.
  managerLimitCents: 25000,
  reasonCodes: ["ENTERED_IN_ERROR", "DUPLICATE_PAYMENT", "CUSTOMER_COMPLAINT", "ITEM_UNAVAILABLE", "WRONG_TENDER", "TIP_CORRECTION", "CASH_COUNT_ERROR", "CHARGEBACK", "CUSTOMER_TIP_CHOICE", "OTHER_WITH_NOTE"],
  refundToOriginalTenderOnly: true,
  closedPeriod: {
    afterShiftClose: "same_as_open",
    // "deny" | "owner" (an owner must act or approve, with step-up) | "same_as_open"
    afterDayClose: "owner",
    // Configurable; processors may impose shorter limits (Authorize.net refunds: 180 days from settlement).
    maxAgeAfterDayCloseMs: 30 * DAY
  },
  notify: { refundOverCents: 10000, anyAfterDayClose: true, anyChargebackAdjustment: true, refundsPerActorPerDay: 5 },
  tip: { adjustWindowMs: 24 * HOUR, maxPercentOfOriginalBase: 100 },
  kinds: {
    VOID: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 24 * HOUR, tiers: [T_WITHIN_MANAGER_LIMIT, T_ABOVE_MANAGER_LIMIT] },
    REFUND_FULL: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 90 * DAY, tiers: [T_WITHIN_MANAGER_LIMIT, T_ABOVE_MANAGER_LIMIT] },
    REFUND_PARTIAL: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 90 * DAY, tiers: [T_WITHIN_MANAGER_LIMIT, T_ABOVE_MANAGER_LIMIT] },
    TIP_ADJUSTMENT: { actorMinRole: "STAFF", selfApprovalBan: true, maxAgeMs: 24 * HOUR, tiers: [{ upToCents: 2000, requires: "NONE", approvals: 0 }, { upToCents: null, requires: "MANAGER", approvals: 1 }] },
    CASH_CORRECTION: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 7 * DAY, tiers: [{ upToCents: 2000, requires: "NONE", approvals: 0 }, T_OWNER, T_TWO] },
    PAYMENT_METHOD_CORRECTION: { actorMinRole: "MANAGER", selfApprovalBan: true, maxAgeMs: 7 * DAY, tiers: [T_OWNER, T_TWO] },
    CHARGEBACK_ADJUSTMENT: { actorMinRole: "OWNER", selfApprovalBan: true, maxAgeMs: null, tiers: [T_TWO] },
    NOTE: { actorMinRole: "MANAGER", selfApprovalBan: false, maxAgeMs: null, tiers: [{ upToCents: null, requires: "NONE", approvals: 0 }] }
  }
});
// Kept so existing imports keep working; the defaults are no longer "proposed".
export const PROPOSED_DEFAULT_POLICY = DEFAULT_POLICY;

function isCents(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

// Double-entry style checks against the original captured payment. `prior` is the list of earlier
// non-failed correction rows for the same payment. Returns { ok, violations: [{code, message}] }.
export function checkCorrectionInvariants({ original, prior = [], correction, policy = DEFAULT_POLICY }) {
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
      if (newTip > tipNow && original.cardProcessed) {
        // Verified: Stripe overcapture happens at capture and Authorize.net allows one capture of at most the
        // authorized amount, so a card tip cannot be raised once captured or settled.
        if (original.settled || original.captured) fail("TIP_INCREASE_AFTER_CAPTURE", "A card tip cannot be raised after the payment was captured.");
        else {
          const newTotal = original.capturedCents - tipNow + newTip;
          // The ceiling above the authorization must come from the processor (Stripe reports
          // maximum_amount_capturable / overcapture_supported); there is no safe universal percentage.
          const ceiling = isCents(original.processorCeilingCents) ? original.processorCeilingCents : original.authorizedCents;
          if (!isCents(ceiling) || newTotal > ceiling) fail("TIP_ABOVE_PROCESSOR_LIMIT", "The processor has not confirmed that this total can be captured.");
        }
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

function tierFor(policy, tiers, amountCents) {
  const resolved = tiers.map((t) => t.upToManagerLimit ? { ...t, upToCents: managerLimitFor(policy) } : t);
  return resolved.find((t) => t.upToCents === null || amountCents <= t.upToCents) || resolved[resolved.length - 1];
}

// An unreadable limit means nobody but an owner: fail closed.
export function managerLimitFor(policy) {
  return isCents(policy?.managerLimitCents) ? policy.managerLimitCents : -1;
}

// The cashier limit can never exceed the manager limit, even if a stored policy says so.
export function cashierLimitFor(policy) {
  const cashier = policy?.cashierWithManagerLimitCents;
  return isCents(cashier) ? Math.min(cashier, managerLimitFor(policy)) : -1;
}

// ctx: { kind, amountCents, priorReducedCents?, actor:{id, role, stepUp?}, approvals:[{userId, role, stepUp?}],
//        now, original:{capturedAt}, shiftClosedAt?, dayClosedAt? }
// priorReducedCents is what was already returned on the order; voids and refunds are tiered on the total.
// Returns { decision, approval:{ tier, minRole, count, missing, ownerRequired, stepUp, satisfied }|null, reasons:[string], notify:[string] }.
export function evaluateCorrectionPolicy({ policy = DEFAULT_POLICY, ctx }) {
  const reasons = [];
  const notify = [];
  const deny = (r) => ({ decision: DECISIONS.DENY, approval: null, reasons: [...reasons, r], notify });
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

  const cumulativeCents = ctx.amountCents + (CASHIER_KINDS.includes(ctx.kind) ? ctx.priorReducedCents || 0 : 0);
  const tier = tierFor(policy, rule.tiers, cumulativeCents);
  let minRole = tier.requires;
  let count = tier.approvals;
  let ownerRequired = Boolean(tier.requireOwnerAmongApprovers) || tier.requires === "OWNER";
  let stepUp = Boolean(tier.stepUp);
  let ownerActorSatisfies = Boolean(tier.ownerActorSatisfies);
  const actorCounts = Boolean(tier.actorCountsAsApprover);

  const cp = policy.closedPeriod || {};
  const mode = ctx.dayClosedAt ? cp.afterDayClose : ctx.shiftClosedAt ? cp.afterShiftClose : "same_as_open";
  if (ctx.dayClosedAt) {
    reasons.push("The business day is closed.");
    notify.push("CLOSED_DAY_CORRECTION");
    if (cp.maxAgeAfterDayCloseMs != null && now - new Date(ctx.dayClosedAt).getTime() > cp.maxAgeAfterDayCloseMs) {
      return deny("Too long after day close for a correction.");
    }
  } else if (ctx.shiftClosedAt) reasons.push("The shift is closed.");
  if (mode === "deny") return deny("Corrections are not allowed after this period closed.");
  if (mode === "owner") {
    // Closed-day: an owner must act or approve, with step-up, on top of the amount tier.
    ownerRequired = true;
    stepUp = true;
    if (count === 0) { count = 1; minRole = "OWNER"; ownerActorSatisfies = true; }
  }
  if (ctx.kind === "CHARGEBACK_ADJUSTMENT" && policy.notify?.anyChargebackAdjustment) notify.push("CHARGEBACK_ADJUSTMENT");
  if (policy.notify?.refundOverCents != null && ["REFUND_FULL", "REFUND_PARTIAL", "VOID"].includes(ctx.kind) && cumulativeCents > policy.notify.refundOverCents) notify.push("HIGH_VALUE_REFUND");

  if (count === 0 && !ownerRequired) return { decision: DECISIONS.ALLOW, approval: null, reasons: [...reasons, "Within the actor's own limit."], notify };

  const actorIsOwner = ctx.actor.role === "OWNER";
  // An owner acting alone satisfies a tier that allows it, provided their own step-up is fresh.
  if (ownerActorSatisfies && actorIsOwner) {
    if (stepUp && !ctx.actor.stepUp) {
      return { decision: DECISIONS.NEEDS_APPROVAL, approval: { tier: tier.upToCents, minRole: "OWNER", count: 0, missing: 0, ownerRequired: true, stepUp: true, needsActorStepUp: true, satisfied: false }, reasons: [...reasons, "The owner must confirm with a fresh step-up check."], notify };
    }
    return { decision: DECISIONS.ALLOW, approval: { tier: tier.upToCents, minRole: "OWNER", count: 0, missing: 0, ownerRequired, stepUp, satisfied: true }, reasons: [...reasons, "Owner with step-up."], notify };
  }

  const seen = new Set();
  const valid = [];
  const consider = (a, isActor) => {
    if (!a?.userId || seen.has(a.userId)) return;
    if (!isActor && rule.selfApprovalBan && a.userId === ctx.actor.id) { reasons.push("Self-approval is not allowed."); return; }
    if (rank(a.role) < rank(minRole)) return;
    seen.add(a.userId);
    valid.push(a);
  };
  for (const a of ctx.approvals || []) consider(a, false);
  if (actorCounts) consider({ userId: ctx.actor.id, role: ctx.actor.role, stepUp: ctx.actor.stepUp }, true);

  let missing = Math.max(0, count - valid.length);
  const ownerApprovers = valid.filter((a) => a.role === "OWNER" || a.role === "SUPER_ADMIN");
  const ownerPresent = actorIsOwner || ownerApprovers.length > 0;
  let ownerMissing = ownerRequired && !ownerPresent;
  let stepUpMissing = false;
  if (stepUp) {
    const stepUpOwner = (actorIsOwner && ctx.actor.stepUp) || ownerApprovers.some((a) => a.stepUp);
    if (ownerRequired && ownerPresent && !stepUpOwner) stepUpMissing = true;
    if (!ownerRequired) stepUpMissing = valid.some((a) => !a.stepUp);
  }
  if (ownerMissing && missing === 0) missing = 1;
  const satisfied = missing === 0 && !ownerMissing && !stepUpMissing;
  const approval = { tier: tier.upToCents, minRole, count, missing, ownerRequired, stepUp, satisfied };
  if (satisfied) return { decision: DECISIONS.ALLOW, approval, reasons: [...reasons, "Required approvals present."], notify };
  const bits = [];
  if (missing) bits.push(`${missing} more approval(s) from ${minRole} or higher`);
  if (ownerMissing) bits.push("an owner");
  if (stepUpMissing) bits.push("a fresh step-up check by the owner");
  return { decision: DECISIONS.NEEDS_APPROVAL, approval, reasons: [...reasons, `Needs ${bits.join(", ")}.`], notify };
}

// A cashier never acts alone. `priorReducedCents` is everything already returned on the payment, so
// splitting a refund into small pieces cannot pass the limit.
export function evaluateCashierCorrection({ policy = DEFAULT_POLICY, kind, amountCents, priorReducedCents = 0, approvals = [], actorId, capturedAt = null, dayClosedAt = null, now }) {
  const deny = (reason) => ({ decision: DECISIONS.DENY, approval: null, reasons: [reason], notify: [] });
  if (!CASHIER_KINDS.includes(kind)) return deny("A manager must carry out this correction.");
  if (dayClosedAt) return deny("The business day is closed. A manager must carry out this correction.");
  const maxAge = policy.kinds?.[kind]?.maxAgeMs;
  if (maxAge != null && capturedAt && new Date(now).getTime() - new Date(capturedAt).getTime() > maxAge) return deny(`${kind} is past its time limit after the original payment.`);
  const limit = cashierLimitFor(policy);
  if (priorReducedCents + amountCents > limit) return deny("This is above the cashier limit for this order. A manager must carry it out.");
  const approval = { tier: limit, minRole: "MANAGER", count: 1, missing: 1, ownerRequired: false, stepUp: false, satisfied: false };
  if (!approvals.some((a) => a.userId !== actorId && ROLE_RANK[a.role] >= ROLE_RANK.MANAGER)) {
    return { decision: DECISIONS.NEEDS_APPROVAL, approval, reasons: ["A manager must authorize this request."], notify: [] };
  }
  return { decision: DECISIONS.ALLOW, approval: { ...approval, missing: 0, satisfied: true }, reasons: ["Manager authorized."], notify: [] };
}

// Convenience: invariants first (hard failures deny), then policy.
export function evaluateCorrection({ policy = DEFAULT_POLICY, original, prior = [], correction, ctx }) {
  const inv = checkCorrectionInvariants({ original, prior, correction, policy });
  if (!inv.ok) return { decision: DECISIONS.DENY, approval: null, reasons: inv.violations.map((v) => v.code) };
  return evaluateCorrectionPolicy({ policy, ctx: { ...ctx, kind: correction.kind, amountCents: correction.amountCents, reasonCode: correction.reasonCode, original: { ...(ctx?.original || {}), capturedAt: original.capturedAt } } });
}
