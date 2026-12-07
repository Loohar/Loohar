# Financial corrections, refunds and tip adjustments: design

Status: DESIGN AND TEST PREPARATION ONLY. Nothing here changes running behaviour. The policy engine
(`apps/api/src/services/financialCorrectionPolicy.js`) is not called by any route, and the migration
(`docs/pos/financial_corrections_append_only.draft.sql`) is not in `prisma/migrations` and has not been
applied anywhere. Every threshold is a PROPOSED DEFAULT pending the owner decisions in the last section.

## 1. Current behaviour and gaps (at commit d9772ff)

What exists:

- `RestaurantOrderPayment` (one per order, unique `orderId`): totals, tax, tips, provider (`STRIPE_CONNECT`, `AUTHORIZE_NET`, `MANUAL`), status (`PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`...). Cash sales are `provider=MANUAL` with `quoteJson.source=POS_CASH`.
- `RestaurantRefund`: append-style row per refund, unique `idempotencyKey` (hashed with payment id), status `PENDING/SUCCEEDED/FAILED/CANCELED`, `requestedByUserId`, free-text `reason`. No approver, device, shift or before/after fields.
- `FinancialCorrection`: used only for `VOID_ENTERED_IN_ERROR`, `DUPLICATE_PAYMENT` (written next to a full cash refund) and two note kinds (`NOTE`, `DRAWER_DISCREPANCY_EXPLANATION`). Unique `idempotencyKey`, `createdByUserId`, free-text reason, `metadataJson`. Rows are never updated in application code, but nothing in the database prevents it.
- `cashRefundService.refundCashPayment`: one transaction that locks the payment row and the drawer (`FOR UPDATE`), sums `PENDING`+`SUCCEEDED` refunds, rejects over-balance, writes the refund, a negative `CashLedgerEntry`, decrements `CashDrawer.currentBalanceCents`, updates payment status, writes a receipt and an `AuditLog`. Good pattern. Requires an open shift and drawer on a verified device. Permission `POS_REFUND_CASH` only; no amount threshold, no approver.
- `orderPaymentService.refundOrderPayment` (`POST /order-payments/refund`): Stripe Connect only, role check only (owner/admin/manager/super admin), same lock-and-reserve idempotency, then submits to Stripe; a sweep (`refundSweep.js`) reconciles pending refunds.
- Drawer and shift tables: `CashDrawer`, `CashDrawerSession` (`closedAt`, expected/closing/discrepancy), `EmployeeShift`, `CashLedgerEntry` (signed, append-style). Discrepancy explanations are notes only.
- Admin two-person approval: `AdminApproval` (action, targetId, detailHash, requester, decider, status, TTL 24h, single-use `usedAt`), consumed atomically in `adminAccess.consumeApproval`. It is scoped to platform admins and to the actions `restaurant.delete`, `admin.create`, `admin.role.change`; it is not available to restaurant staff.
- `AuditLog`: generic table (actor, action, entity, `metadataJson`); `recordAudit` helper. Mutable by anyone with DB write.
- Reports: `adminFinancialReportService` subtracts refund shares (tax, tip, fee, sales) pro rata. There is no Z report, no business-day close and no closed-period concept in the schema; only shift and drawer session closes.

Gaps:

1. Original rows are mutated: `restaurantOrderPayment.status` is rewritten on refund; legacy `Payment.status` flips to `REFUNDED`; `PATCH /orders/:id/tip` rewrites `Order.totalCents`, `Order.payment.amountCents`, `driverTipCents` in place for non-card orders, with no audit row and no correction record.
2. No void for card payments before capture (Stripe `PaymentIntent` cancel, Authorize.net `voidTransaction`); only refund after payment. `AUTHORIZE_NET` has no refund path in `refundOrderPayment` (Stripe only).
3. No tip adjustment correction, cash correction (other than refund), payment-method correction, or chargeback adjustment record. `RestaurantPaymentDispute` exists but does not feed corrections.
4. No approval for restaurant staff actions; no amount tiers, no self-approval ban, no time limits, no reason codes (free text), no device/approver/before-after on the record.
5. No closed-day/closed-shift policy: a refund against a sale from a long-closed shift posts into the current open drawer and the current report period.
6. `FinancialCorrection` and `RestaurantRefund` have no database immutability; `kind` is an unconstrained string; idempotency key reuse detection on corrections compares only reason and kind.
7. Refund tax share is computed at refund time only and is not stored per row, so reports recompute it.
8. Cash refunds can be issued by anyone with `POS_REFUND_CASH` up to the whole sale.

## 2. Principle: append-only corrections linked to the original

The original sale, payment, refund and ledger rows are never edited (except provider-driven status progression on a refund that is still in flight) and never deleted. Every correction is a new row in a correction ledger, linked to the original payment (and line when relevant), carrying:

- kind: `VOID`, `REFUND_FULL`, `REFUND_PARTIAL`, `TIP_ADJUSTMENT`, `CASH_CORRECTION`, `PAYMENT_METHOD_CORRECTION`, `CHARGEBACK_ADJUSTMENT` (plus `NOTE`)
- idempotency key hash plus a request hash (same key with different content is a 409)
- actor, approvers (separate append-only rows), device, shift, drawer session
- reason code (from a per-restaurant list) and free-text note
- signed amount delta, tax/tip/fee deltas, `beforeJson` and `afterJson` snapshots, original tender and refund tender
- policy version and snapshot used for the decision
- `businessDate` (the original's day) and `postedBusinessDate` (the day the correction happens)
- timestamps and provider reference

A mistaken correction is reversed by a new row with `supersedesEntryId`, never by editing. Current payment state shown to users (`status`, "remaining refundable") is a derived value: `captured + sum(corrections)`. The existing `status` column becomes a cache that is rewritten only inside the same transaction as the correction, until it can be derived. This is the main migration trade-off (section 10).

## 3. Invariants (implemented as pure functions)

Implemented and tested in `checkCorrectionInvariants`:

- Amounts are whole cents, non-negative inputs, signed in the ledger.
- Sum of reducing corrections (`VOID`, `REFUND_*`, `CHARGEBACK_ADJUSTMENT`) on a payment never exceeds the captured amount; the same limit applies per line when line-level links are used. Pending and in-flight corrections count (matches the current `PENDING`+`SUCCEEDED` rule). Failed, rejected and expired corrections do not.
- `VOID` and `REFUND_FULL` equal the captured amount and follow no earlier reducing entry.
- Tip adjustment: the amount equals the tip change; the new tip is bounded by a share of the bill; it cannot be raised after settlement; before settlement the new total cannot exceed the authorization plus the processor ceiling.
- Refunds return to the original tender only (when so configured).
- Every correction has an idempotency key and a listed reason code.
- Drawer movement: a cash refund requires an open drawer holding enough cash (existing check), and the ledger entry equals the correction amount.
- Defence in depth in the database: a deferred constraint trigger recomputes the sum at commit (draft SQL), because application locks can be bypassed by a future code path.

Conservation check for reports: `original captured + sum(signed corrections) = net collected`, and `sum(tax deltas) + sum(tip deltas) + sum(fee deltas) + sales delta = amount delta`.

## 4. Processor constraints (verified against official documentation)

Stripe (Connect), docs.stripe.com/refunds, fetched during this work:

- Several refunds may be issued against one charge, but the total cannot exceed the original charge amount.
- Refunds go only to the original payment method; they cannot be redirected.
- If the PaymentIntent is `requires_capture` (authorized, not captured), the charge cannot be refunded; the PaymentIntent must be canceled instead. A succeeded PaymentIntent cannot be canceled. So "void" and "refund" are different provider calls and the correction kind must select the call from the payment state.
- Refunds issued shortly after the charge may be processed as a reversal (the charge disappears from the statement); `destination_details.card.type = "reversal"` tells which.
- Refunds can be `pending` and later fail (`refund.failed`, up to 30 days; pending up to 45 days for insufficient balance). A failed refund must release the reserved amount via a new status entry, not by deleting the row (existing design already counts only `PENDING`/`SUCCEEDED`).
- Card refunds can be canceled only from the Dashboard within about 30 minutes; not by API. The platform should treat a submitted refund as final.
- Connect: refunds on direct charges debit the connected account; on destination charges they debit the platform and transfers may need reversing. The existing `applicationFeeRefundedCents` and `transferReversedCents` columns exist for this. Which charge type Loohar uses must be confirmed before processing corrections.
- Stripe's processing fee is not returned on refund.
- Overcapture (docs.stripe.com/payments/overcapture): capturing above the authorized amount is limited to online card payments, IC+ pricing accounts, specific brands, and a percent cap by network and merchant category; for US restaurants Visa and Mastercard +30%, Discover +20%, Amex +30% (20% for debit and prepaid). It requires `request_overcapture=if_available` at confirmation and checking `maximum_amount_capturable`. It does not apply to in-person (Terminal) payments, which use Stripe's tipping features. I could not retrieve the Terminal tipping page (404 on the URL tried), so Terminal tip-adjust rules are UNVERIFIED and need a second look.
- The proposed `maxPercentOverAuthorized: 20` is a conservative placeholder, not a verified universal rule; the real ceiling must be read from `maximum_amount_capturable` per payment at runtime.

Authorize.net, developer.authorize.net payment transactions reference:

- Void cancels a transaction before settlement; a settled transaction cannot be voided.
- Refund (`refundTransaction`) applies only to settled transactions, creates a new transaction, and may be for any amount up to the settled amount (partial allowed). The reference states a 180 day window after settlement.
- `priorAuthCaptureTransaction` captures a prior authorization (must be within 30 days, not already captured) for an amount less than or equal to the authorized amount; only one capture per authorization.
- Tips: the official page says nothing on tip adjustment. Developer-forum posts (community.developer.authorize.net, 2017, and community.developer.cybersource.com) report that capture above the authorized amount is rejected, that a staff member said tip-after-authorization is supported only with certain processors (TSYS named), and that restaurants authorize a buffer and capture less. These are community statements and UNVERIFIED against current documentation; confirm with the processor before promising tip adjustment on Authorize.net.
- Consequence for the design: for Authorize.net the safe tip path is "authorize with buffer, then partial capture"; "raise a tip after capture" must be denied by the invariant engine unless the owner confirms processor support.

## 5. Closed-day and closed-shift policy options

The schema has shift and drawer-session closes but no business-day close. Options:

A. Post into the current open period always; link back to the original date. Simple; reports for the past day stay frozen; correction appears in "today".
B. Allow only before shift close; afterwards deny. Strict; forces owner action outside the app.
C. Allow after close with elevated approval (proposed): owner role plus the kind's normal approvals, within a time limit, always posted to the current day with `businessDate` pointing at the original day.
D. Re-open the closed day. Rejected: it mutates closed reports.

Recommendation: A+C combined (post in current period, elevated approval after close). A new `BusinessDayClose` table (restaurant, location, businessDate, closedBy, totals snapshot, hash) is needed to know a day is closed; until then only shift/drawer closes are available. The engine takes `shiftClosedAt` and `dayClosedAt` as inputs.

## 6. Configurable approval thresholds (data model)

`FinancialCorrectionPolicy` (draft SQL): per restaurant, versioned, `policyJson`, `effectiveFrom`. The decision stores `policyVersion` and a snapshot. Shape (see `PROPOSED_DEFAULT_POLICY`):

- `kinds[kind]`: `actorMinRole`, `tiers[] {upToCents|null, requires: NONE|MANAGER|OWNER, approvals: count}`, `selfApprovalBan`, `maxAgeMs` after the original payment.
- `closedPeriod`: `afterShiftClose`, `afterDayClose` (`deny` | `owner_with_approval` | `same_as_open`), `maxAgeAfterDayCloseMs`.
- `tip`: `adjustWindowMs`, `maxPercentOfOriginalBase`, `maxPercentOverAuthorized`.
- `reasonCodes`, `requireReasonCode`, `refundToOriginalTenderOnly`.

Engine output: `allow`, `needs_approval` with `{minRole, count, missing}`, or `deny`, each with reasons. Approvals are counted only when distinct, of sufficient role, and (if banned) not the actor. Per-location overrides and per-role (not just minimum role) tiers are a later extension; roles map to `STAFF/MANAGER/OWNER` from existing POS permissions (mapping to be written when implemented).

Approval record: `FinancialCorrectionApproval` rows (approver, role, device, decision, time), unique per entry and approver. Unlike `AdminApproval`, which is single-use and keyed on a request hash, the correction request is itself a stored row in `PENDING_APPROVAL`, approved by additional rows, then executed. Reuse the `detailHash` idea: the approval is bound to the exact amount and target, so an approver cannot be tricked into approving a different amount. Approvals expire (proposed 24h, same as `APPROVAL_TTL_MS`).

## 7. Report impact (Z report, daily close, tax)

- Z/daily close must show, per day: gross sales by original date, corrections posted that day by kind, and net. Corrections never rewrite a closed day's numbers; they appear on the posting day with a "relates to" original date. A line `prior-period corrections` is shown separately so the restaurant can reconcile to filed tax.
- Tax: each correction carries its own `taxDeltaCents` computed with the existing running-total method (`refundTaxShareCents`), stored on the row so tax reports sum stored values and never recompute. Tax filing for the original period: the restaurant decides whether to amend the original period or take the credit in the current one; the data supports both because `businessDate` is kept.
- Tips: tip adjustments move liability between server/driver and house; tip reports use `tipDeltaCents`. Existing `adminFinancialReportService.refundShares` should read stored deltas after migration.
- Cash: cash corrections are paired with a `CashLedgerEntry` so expected-cash for a session includes them; corrections after a drawer session closed go into the current session, never the closed one, with the discrepancy explanation note linking to both.
- Currently no Z report exists; this section defines the data the future report needs.

## 8. Audit and immutability enforcement

Options:

1. Application-level only (today): simple, but a bug, a migration or a direct DB user can alter history.
2. Database triggers (proposed in draft SQL): `BEFORE UPDATE OR DELETE` blocks changes except status progression columns; `TRUNCATE` blocked; deferred constraint trigger enforces the over-correction sum. Cost: Prisma `updateMany` of blocked columns raises errors that must be translated; migrations that backfill need `ALTER TABLE ... DISABLE TRIGGER` (a privileged, auditable step); a superuser can still drop triggers, so also restrict the application database role via `GRANT`/`REVOKE` (column-level UPDATE).
3. Hash chain: each row stores `prevHash` and `rowHash` per restaurant, verified by a nightly job; detects tampering by privileged users. More complexity; recommended as phase 2.
4. Write-once export: nightly copy of corrections to object storage with object lock. Outside the database trust boundary; operations decision.

Recommendation: 1 + 2 now, 3 later. Every correction also writes an `AuditLog` row in the same transaction (action `finance.correction.<kind>`), including denials for approvals attempted (so attempted abuse is visible). The existing `AuditLog` should also get an update/delete block trigger (separate decision; affects all audit writers).

## 9. Tip adjustments

- Cash and manual payments: record a `TIP_ADJUSTMENT` entry with before/after; stop `PATCH /orders/:id/tip` mutating order totals for paid orders; allow it only before payment (already so for card).
- Card: allowed only while the processor allows it (before capture/settlement), within the percent ceiling. After settlement the only fix for a too-high tip is a partial refund; a too-low tip cannot be raised. The engine encodes this.
- Window and approval for raising a tip are owner decisions.

## 10. Migration plan from the existing `FinancialCorrection` table

1. Expand: create the new tables, enums and triggers (draft SQL), no code change. Reviewed and applied to a throwaway database first.
2. Dual write: new correction flows write the new entry and keep writing the legacy `FinancialCorrection` and `RestaurantRefund` rows for the same event (the legacy `idempotencyKey` hash is reused so replays match).
3. Backfill: copy legacy rows with `legacyCorrectionId`: `VOID_ENTERED_IN_ERROR` to `VOID`, `DUPLICATE_PAYMENT` to `REFUND_FULL`, both note kinds to `NOTE`. Missing fields use explicit sentinels (`reasonCode = 'LEGACY'`, `policyVersion = 'LEGACY'`, empty approvers). `beforeJson` from `metadataJson.originalStatus`. `businessDate` from the order, restaurant time zone.
4. Verify: row counts and per-payment sums equal `RestaurantRefund` totals; report differences, no automatic fixes.
5. Switch reads (reports, receipts, refundable balance) to the new ledger behind a flag; compare for a period.
6. Stop dual write, revoke app UPDATE/DELETE on legacy `FinancialCorrection`, keep it read-only. Contract (drop) only after retention review.
7. Add `LEGACY` to the reason code list so the CHECK/validation accepts backfilled rows; rollback is "stop reading new tables", since the legacy data kept being written.

Open: whether `RestaurantRefund` stays the provider-facing record (recommended: yes, one entry per refund row, `refundId` link) or folds into the ledger.

## 11. Threat model

| Threat | Example | Mitigation |
|---|---|---|
| Insider cash skimming via refunds | Cashier refunds a cash sale and keeps cash | Amount tiers, manager approval, self-approval ban, device/shift on every row, daily refund-rate report per actor, drawer ledger |
| Collusion of two staff | Cashier and friend manager | Owner tier above a threshold, notifications, per-actor refund rate alerts; cannot be fully prevented |
| Approver tricked | Approves a small amount, executed with a larger one | Approval bound to a hash of kind, target, amount |
| Replay / double submit | Network retry duplicates refund | Idempotency key plus request hash; locks on payment row; DB uniqueness |
| Over-refund via race | Two parallel refunds | `FOR UPDATE` on payment, deferred sum trigger |
| Refund to a different tender | Cash refund of a card sale | Original-tender-only invariant; provider call derived from original payment |
| Back-dated tampering | Editing a closed day | Append-only ledger, triggers, closed-period elevation, `businessDate` vs `postedBusinessDate` |
| Privileged DB tampering | Admin edits rows | Restricted DB role, hash chain, off-box export |
| Tip inflation | Raising tip after signature | Settlement rule, percent cap, approval, before/after logging, notification |
| Support session abuse | Platform support issues refunds | Keep `forbidInSupportSession` on all correction routes (existing pattern) |
| Cross-tenant access | Correction against another restaurant's payment | Always scope queries by `restaurantId` (existing tests under tenant isolation); add correction cases |
| Stolen device | Refund from lost tablet | Existing device verification plus shift requirement; revoke device kills sessions |
| Log tampering/noise | Metadata with PII | No card data stored; reasons are free text, length-limited, not rendered unescaped |

## 12. Test preparation delivered

- `apps/api/src/services/financialCorrectionPolicy.js`: pure invariants and policy evaluation, with `PROPOSED_DEFAULT_POLICY` clearly marked.
- `scripts/financial-correction-policy-test.mjs` (14 tests, `npm run test:financial-correction-policy`).
- Still to write when implemented: DB tests for the draft SQL on a throwaway database (trigger blocks update and delete, deferred sum rejects over-refund, concurrent refunds), route tests for approval flow, report tests for conservation, and tenant isolation cases.

## DECISIONS REQUIRED FROM THE OWNER

Each item lists options, recommendation and consequences. The proposed defaults in code are placeholders until these are answered.

1. Approval thresholds in dollars by role
   - Options: (a) flat per role limit; (b) tiers per kind as proposed; (c) one global manager limit.
   - Recommendation: (b). Proposed (not approved): staff void up to $25 alone; refunds up to $50 by a manager alone; $50 to $200 one manager approval; above $200 two approvers including an owner; tip changes above $20 need a manager; cash and payment method corrections need an owner above $20.
   - Consequence: low limits slow service at busy times; high limits widen fraud exposure.
2. Who may correct after day close
   - Options: nobody; owner only; owner plus second approver.
   - Recommendation: owner plus the normal approvals (`owner_with_approval`).
   - Consequence: "nobody" forces off-system adjustments that break the audit trail.
3. How long after close
   - Options: 7 days, 30 days, 90 days, unlimited for owner.
   - Recommendation: 30 days after day close, and 90 days after the sale for refunds (Authorize.net window is 180 days from settlement; Stripe has no fixed window in the refund page we read, but issuers limit it).
   - Consequence: chargeback-related adjustments may need an exception beyond the limit.
4. Manager self-approval below a threshold
   - Options: always banned; allowed below $X; allowed for tip changes only.
   - Recommendation: banned everywhere, including owners acting alone above the lowest tier (small corrections need no approval anyway).
   - Consequence: a solo owner-operator cannot approve their own large refund; they need a second authorised person or a documented exception setting (an "owner solo mode" would be a policy flag).
5. Tip adjustment window
   - Options: same shift; 24h; until settlement; until batch close.
   - Recommendation: until the earlier of settlement or 24h, card tips raised only within the processor ceiling; lowering allowed through partial refund later.
   - Consequence: Authorize.net tip raise depends on processor support that is unverified; may need buffer-and-partial-capture.
6. Cash vs card handling
   - Options: cash refunds only for cash sales and drawer must hold cash (today); allow cash refund of card sale (not recommended).
   - Recommendation: keep the current separation; card corrections go through the processor; a cash correction is only a drawer fix.
   - Consequence: customers wanting cash for a card sale are refused.
7. Refund to original tender only
   - Options: strict; strict with owner-approved exception (store credit, gift card).
   - Recommendation: strict, exceptions out of scope for now.
   - Consequence: lost-card cases rely on issuer handling; Stripe itself cannot redirect refunds.
8. Reason code list
   - Proposed: ENTERED_IN_ERROR, DUPLICATE_PAYMENT, CUSTOMER_COMPLAINT, ITEM_UNAVAILABLE, WRONG_TENDER, TIP_CORRECTION, CASH_COUNT_ERROR, CHARGEBACK, OTHER_WITH_NOTE.
   - Options: fixed global list; per-restaurant editable list with a locked core.
   - Recommendation: global core plus per-restaurant extras, free text required for OTHER.
   - Consequence: more codes give better reporting but slower entry.
9. Notification rules
   - Options: none; owner email/push for every correction above a tier; daily digest; real-time for after-close and chargeback adjustments.
   - Recommendation: real-time to owner for anything needing approval or after close; daily digest of all corrections with refund rate per staff member.
   - Consequence: noise versus visibility; message content must not include customer card data.
9a. Other items needing a decision: whether to add a business-day close (needed for Z reports), whether `RestaurantRefund` stays provider-facing, whether to add a hash chain, and whether to block `AuditLog` updates and deletes globally.
