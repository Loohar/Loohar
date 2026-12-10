# Financial corrections, refunds and tip adjustments: design

Status: the owner approved this direction (subject to production acceptance). The ledger, policy engine,
approvals, cash and card refund wiring, tip-route fix, owner notifications and business-day close are
implemented on branch `loohar-financial-corrections` and tested against a throwaway local database.
Nothing has been applied to any hosted database, pushed or deployed. Migration:
`apps/api/prisma/migrations/20261209090000_financial_correction_ledger` (device branch uses
`20261208090000`). Section 13 lists exactly what is implemented, tested, verified against official
documentation and still unverified or unimplemented.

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
- Defence in depth in the database: a deferred constraint trigger recomputes the sum at commit (migration), because application locks can be bypassed by a future code path.

Conservation check for reports: `original captured + sum(signed corrections) = net collected`, and `sum(tax deltas) + sum(tip deltas) + sum(fee deltas) + sales delta = amount delta`.

## 4. Processor constraints (re-verified against official documentation on 2026-12-07)

Only rules confirmed below are encoded in `apps/api/src/services/processorCorrectionRules.js`; everything else
returns "unsupported" and is refused.

Stripe (Connect)
- Refunds, https://docs.stripe.com/refunds. Several refunds may be issued against one charge but the total cannot exceed the original charge. Refunds go only to the original payment method. A `requires_capture` (authorized, uncaptured) payment cannot be refunded; the PaymentIntent must be canceled, and a succeeded PaymentIntent cannot be canceled. Early refunds may be processed as a reversal (`destination_details.card.type = "reversal"`). Refunds can be pending and later fail (`refund.failed`; pending up to 45 days for insufficient balance; failed refund funds return within up to 30 days). Card refund cancellation is Dashboard only, within about 30 minutes, so a submitted refund is treated as final. Stripe's processing fee is not returned. Connect: direct-charge refunds debit the connected account; destination-charge refunds debit the platform and transfers may need reversing. The page states no fixed refund age limit.
- Authorization and capture, https://docs.stripe.com/payments/place-a-hold-on-a-payment-method. Card holds last 7 days online (Visa MIT 5 days); in person Visa 5 days, Mastercard, American Express and Discover 2 days. A partial capture releases the remainder, and most payments allow one capture only.
- Overcapture (online card payments), https://docs.stripe.com/payments/overcapture. Capturing above the authorization is limited to online card payments on IC+ pricing, request `request_overcapture=if_available` at confirmation, and read `maximum_amount_capturable` from the charge. Percent caps by network and merchant category (US restaurants: Visa +30%, Mastercard +30% for US-issued cards, American Express +30% (20% for debit and prepaid), Discover +20%).
- In-person tips (Terminal), https://docs.stripe.com/terminal/features/collecting-tips/overview and https://docs.stripe.com/terminal/features/collecting-tips/on-receipt. On-receipt tipping is US only, needs `capture_method=manual`, an eligible restaurant category and Visa, Mastercard, American Express or Discover; the tip is added through overcapture at capture time, limited to 50% of the authorized amount or 50 USD, whichever is greater (check `overcapture_supported`). On-reader tipping includes the tip before authorization. A mandatory tip must be in the original amount. After capture there is no documented way to add a tip.

Authorize.net, https://developer.authorize.net/api/reference/features/payment-transactions.html
- Void: "The transaction specified in the refTransId element is canceled before settlement." and "Once a transaction settles, it cannot be voided."
- Refund (`refundTransaction`): settled transactions only; "By default, the merchant can refund a settled transaction within 180 days of settlement."; credits "in amounts up to the original capture amount"; partial refunds are therefore allowed.
- Prior authorization capture: the authorization must be within 30 days and not expired; "Only one Prior Authorization Capture request can be submitted"; the amount may be less than or equal to the authorization ("If no amount is submitted, Authorize.net settles the transaction for the original authorization amount.").
- The page does not mention tips or restaurant tip adjustment. A search of developer.authorize.net and support.authorize.net found no documented tip-adjust field; community posts (https://community.developer.authorize.net/t5/Integration-and-Testing/prior-auth-and-capture-with-higher-amount-than-the-original/m-p/29728) report that capturing more than the authorization is rejected. That is a community report, not documentation: a tip above the authorization on Authorize.net is UNVERIFIED and refused by the engine.

Consequences encoded in the code
- Void or full refund: Stripe `requires_capture` selects "cancel the PaymentIntent"; `succeeded` selects "create refund". Authorize.net unsettled selects void, settled selects refund.
- A card tip cannot be raised after capture or settlement (verified for both processors). Before capture, a total above the authorization is accepted only if the processor reported a ceiling for that payment (`processorCeilingCents`); there is no universal percentage. The earlier placeholder of +20% was removed.
- Refund windows: only Authorize.net's 180 days is documented. The configurable 30 day post-close window is a Loohar policy, and processor limits can be shorter than a restaurant's setting.
- NOT implemented: the Stripe cancel call for uncaptured card payments, Stripe overcapture/tip capture, and any Authorize.net operation (no Authorize.net client exists in this codebase).

## 5. Closed-day and closed-shift policy options

The schema has shift and drawer-session closes but no business-day close. Options:

A. Post into the current open period always; link back to the original date. Simple; reports for the past day stay frozen; correction appears in "today".
B. Allow only before shift close; afterwards deny. Strict; forces owner action outside the app.
C. Allow after close with elevated approval (proposed): owner role plus the kind's normal approvals, within a time limit, always posted to the current day with `businessDate` pointing at the original day.
D. Re-open the closed day. Rejected: it mutates closed reports.

Recommendation: A+C combined (post in current period, elevated approval after close). A new `BusinessDayClose` table (restaurant, location, businessDate, closedBy, totals snapshot, hash) is needed to know a day is closed; until then only shift/drawer closes are available. The engine takes `shiftClosedAt` and `dayClosedAt` as inputs.

## 6. Configurable approval thresholds (data model)

`FinancialCorrectionPolicy` (migration): per restaurant, versioned, `policyJson`, `effectiveFrom`. The decision stores `policyVersion` and a snapshot. Shape (see `DEFAULT_POLICY`):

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
2. Database triggers (implemented in the migration and tested locally): `BEFORE UPDATE OR DELETE` blocks changes except status progression columns; `TRUNCATE` blocked; an insert trigger that locks the payment row enforces the over-correction sum (not deferred, see section 13). Cost: Prisma `updateMany` of blocked columns raises errors that must be translated; migrations that backfill need `ALTER TABLE ... DISABLE TRIGGER` (a privileged, auditable step); a superuser can still drop triggers, so also restrict the application database role via `GRANT`/`REVOKE` (column-level UPDATE).
3. Hash chain: each row stores `prevHash` and `rowHash` per restaurant, verified by a nightly job; detects tampering by privileged users. More complexity; recommended as phase 2.
4. Write-once export: nightly copy of corrections to object storage with object lock. Outside the database trust boundary; operations decision.

Recommendation: 1 + 2 now, 3 later. Every correction also writes an `AuditLog` row in the same transaction (action `finance.correction.<kind>`), including denials for approvals attempted (so attempted abuse is visible). The existing `AuditLog` should also get an update/delete block trigger (separate decision; affects all audit writers).

## 9. Tip adjustments

- Cash and manual payments: record a `TIP_ADJUSTMENT` entry with before/after; stop `PATCH /orders/:id/tip` mutating order totals for paid orders; allow it only before payment (already so for card).
- Card: allowed only while the processor allows it (before capture/settlement), within the percent ceiling. After settlement the only fix for a too-high tip is a partial refund; a too-low tip cannot be raised. The engine encodes this.
- Window and approval for raising a tip are owner decisions.

## 10. Migration plan from the existing `FinancialCorrection` table

1. Expand: create the new tables and triggers (migration `20261209090000_financial_correction_ledger`). Reviewed and applied to a throwaway database first.
2. Dual write (in place for cash refunds and card refunds): new correction flows write the new entry and keep writing the legacy `FinancialCorrection` and `RestaurantRefund` rows for the same event (the legacy `idempotencyKey` hash is reused so replays match).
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

## 12. Tests

See section 13 for the list and results. Still to write: report conservation tests (sales plus corrections equal net) against real day data, cross-tenant cases for the approval and business-day routes, and tests against the hosted-like staging database (not run: out of scope).

## 13. Implementation status

Implemented (branch `loohar-financial-corrections`):
- Append-only ledger tables, triggers and the approval, policy and business-day tables (migration `20261209090000_financial_correction_ledger`; no foreign keys by design, see the migration header).
- `financialCorrectionPolicy.js` (pure engine, approved tiers as configurable defaults), `correctionLedgerService.js`, `correctionAuthorizationService.js` (policy gate, approvals bound to the exact request, owner step-up), `correctionNotificationService.js`, `businessDayService.js`, `tipAdjustmentService.js`, `processorCorrectionRules.js`.
- Customer tip route `PATCH /orders/:orderId/tip`: one transaction under a row lock writes the order change, the audit rows and a `TIP_ADJUSTMENT` ledger entry (reason `CUSTOMER_TIP_CHOICE`, actor type `CUSTOMER_TOKEN`, before and after). Paid or settled orders, card orders and orders on a closed business day are refused. The order total is still updated in place before payment, now never without a ledger entry.
- Cash refunds (`POST /pos/payments/cash/refund`) and card refunds (`POST /order-payments/refund`): reason code required, policy decision before anything is written, ledger entry in the same transaction, approvals consumed once, owner notifications after commit. Card entries start `PROCESSING` and follow the provider outcome (response, webhook, sweep).
- Approval endpoints: `POST /pos/corrections/approvals` and `POST /order-payments/refund-approvals`.
- Business day: `GET /pos/business-day/:date`, `POST /pos/business-day/:date/close`.
- The legacy `FinancialCorrection` and `RestaurantRefund` rows are still written (dual write); reports have not been switched to the ledger.

Tested (local throwaway PostgreSQL only; all passing at the final commit):
- `npm run test:financial-correction-policy` (16), `test:processor-correction-rules` (4), `test:financial-correction-ledger-db` (6), `test:financial-correction-policy-db` (7), plus regression runs of `pos-cash-lifecycle-db-test` (30), `refund-idempotency-db-test` (12), `refund-reconciliation-db-test` (6), `stripe-webhook-hardening-db-test` (12), `authz-money-hardening-db-test` (7) and `schema-migration-drift-db-test` (PASS).
- Database behaviour verified locally: updates, deletes and truncate refused, status final once, over-correction refused under concurrency, approvals single use.

Verified against official documentation: section 4 (cited).

Unverified or not implemented:
- Not applied to any hosted database; not exercised against real Stripe or Authorize.net.
- Stripe cancel-uncaptured-payment call, Stripe overcapture and Terminal on-receipt tip capture, all Authorize.net operations: not implemented. Authorize.net tip adjustment: unverified, refused.
- Prisma 5.22 did not raise an error for a failing deferred constraint trigger at COMMIT in an interactive transaction (observed locally: the transaction rolled back silently). The over-correction trigger is therefore not deferred; it takes the payment row lock and checks on every insert. Other code that relies on deferred constraints should be reviewed.
- Refunds made outside Loohar (Stripe Dashboard) are still mirrored into `RestaurantRefund` only; they have no ledger entry and show up as an unledgered difference in the business-day reconciliation.
- Web screens for the approval flow, reason-code picker and business-day close are not built. The existing refund buttons send `OTHER_WITH_NOTE` with the typed reason, and a refund that needs approval shows the API message.
- Role mapping assumption: `TENANT_OWNER` and `RESTAURANT_OWNER` are owners; `RESTAURANT_ADMIN` and `RESTAURANT_MANAGER` are managers; `SUPER_ADMIN` is denied for restaurant refunds (it could previously refund cards through `/order-payments/refund`).
- Owner step-up uses the session's MFA time (`sessionMfaVerifiedAt`, default window 10 minutes, `FINANCE_STEP_UP_MINUTES`) or an `mfaCode` sent with the approval. Owners without MFA enrolled never have step-up.
- Approvals expire after 15 minutes (`FINANCE_APPROVAL_MINUTES`).
- Per-restaurant policy rows (`FinancialCorrectionPolicy`) are read but there is no screen or route to write them.
- Chargeback adjustments, payment-method corrections and cash corrections have policy rules but no route yet.
- Hash chain, off-box export and a block on `AuditLog` updates are not implemented.

## 14. Files that overlap with other branches

Expect merge conflicts or semantic overlap in:
- `apps/api/prisma/schema.prisma`: only appended models at the end of the file (no edits to existing models, no relations), which merges cleanly unless another branch also appends.
- `apps/api/src/routes/pos.js`: new imports, two extra fields in the cash refund call, and three new routes (approvals, business-day preview and close) inserted before `/corrections/note`.
- `apps/web/src/App.jsx`: two refund requests gained a `reasonCode` field (lines near `refundCashSale` and `refundPayment`).
- `package.json`: four new `test:*` scripts after `test:refund-idempotency` (not added to the aggregate `test`).
- Also touched: `apps/api/src/routes/orders.js` (tip route), `apps/api/src/routes/orderPayments.js` (refund schema and approvals route), `apps/api/src/modules/orderPayments/orderPaymentService.js` and `refundSweep.js` (refund path and status sync), `apps/api/src/services/cashRefundService.js`, `apps/api/src/services/notificationService.js` (one `finance_alert` template branch), `apps/api/src/middleware/errorHandler.js` (passes `error.publicDetails` on 4xx), and the tests `scripts/pos-cash-lifecycle-db-test.mjs`, `scripts/refund-idempotency-db-test.mjs`, `scripts/certify-pilot-staging.mjs` (reason code added to refund calls).
- Migration ordering: this branch is `20261209090000`; the device branch is `20261208090000`. Neither touches the other's tables.

## Current authority model for voids and refunds (replaces the amount tiers described earlier and below)

Applies to cash refunds, card refunds and voids of submitted unpaid orders. The amount tested is the total returned on the order including this request, so splitting does not pass a limit.

| Who | What they can do |
| --- | --- |
| Cashier | Never alone. With a manager's PIN, up to and including the cashier limit (default $50). |
| Manager or restaurant administrator | Alone on their own sign-in, up to and including the manager limit (default $250). |
| Above the manager limit | A restaurant owner performs it with a fresh authenticator check, or authorizes a manager through `POST /pos/corrections/approvals` on the owner's own sign-in. The earlier two-approver step above $250 no longer applies. |

- Owners and restaurant administrators change both limits (`PUT /pos/corrections/limits`) with an authenticator code; only an owner may raise one above its default. Managers can read them. The cashier limit can never exceed the manager limit (application check under a per-restaurant lock, and the `FinancialCorrectionPolicy_limit_order_check` constraint).
- A manager PIN approval is single-use, lasts five minutes, and is bound to the restaurant, order, operation, amount, register and requesting cashier. It never signs the manager in.
- A cancelled unpaid order writes a `VOID` ledger row with `amountCents = 0`. The database accepts that shape only: an order id, no payment, refund, tender or provider fields, no tax, tip or fee change, and `afterJson.action = "UNPAID_ORDER_VOID"`. One per order. Day close lists these under `totals.unpaidVoids`, outside the money totals.
- A card attempt blocks the void unless the provider confirms it cancelled, or declined and then cancelled. Pending, authorized, captured and unreadable states block.

### Rolling back to the earlier code after this migration

The earlier code runs against the migrated database. Two differences once new data exists: its day-close preview counts unpaid voids among corrections (at $0, so no money total changes), and changing the cashier limit above the stored manager limit (or above $250 where none is stored) fails with a server error from the database constraint.

## DECISIONS REQUIRED FROM THE OWNER (approved direction and what is still open)

Approved by the owner (subject to production acceptance) and implemented as configurable defaults:
1. Manager refunds up to $50 alone. Above $50 up to $250: an owner with step-up (an owner acting alone needs a fresh step-up; a manager needs an owner approval). Above $250: two independent approvers, at least one an owner with step-up; the actor does not count as an approver.
2. No self-approval where independent approval applies (approvals by the actor are ignored by the engine and refused when created).
3. Reason code on every correction (list in `DEFAULT_POLICY.reasonCodes`).
4. Closed-day corrections need an owner, with step-up, on top of the amount tier; 30 days after day close, configurable (`closedPeriod.maxAgeAfterDayCloseMs`), subject to processor and legal limits.
5. Original transactions preserved; append-only ledger.
6. Owner notifications for refunds over $100 (`notify.refundOverCents`, proposed), any closed-day correction, chargeback adjustments, more than 5 refunds per employee in 24 hours (proposed) and day closes with an acknowledged difference.
7. Cash and card refunds handled separately: a cash refund only for a cash sale from the open drawer; a card refund only through the processor to the same card.
8. Business-day closing with reconciliation.

Still open and needing an owner decision:
- Notification thresholds ($100 and 5 per day are my proposals) and recipients beyond owners.
- Whether the actor may count as one of the two approvers above $250. Today they may not, so a restaurant with a single owner and no other approver cannot refund above $250. Options: allow owner plus one other; allow an "owner solo mode" policy flag; keep strict. Recommendation: allow a policy flag per restaurant, default strict.
- Whether `RESTAURANT_ADMIN` counts as an owner (today a manager) and whether platform administrators may ever refund restaurant cards (today denied).
- Tip adjustment window and approval after payment (today staff tip corrections have a rule but no route; the customer can change only before payment).
- Void tiers (today the same as refunds, 24 hours, manager minimum) and cash correction and payment-method correction tiers.
- Per-restaurant policy editing: who may change thresholds, and whether changes themselves need approval.
- Whether a business day close should be mandatory and who closes it automatically if nobody does.
- Retention period for ledger rows and approvals.
- Refund to a different tender (store credit, gift card): out of scope, currently never allowed.
