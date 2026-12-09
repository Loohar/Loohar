# Staging deployment approval package: integration v03 (2026-12-08)

**Nothing has been pushed or deployed. Approval is requested for staging only.**

The approval given for `a2450e9` was not used: it failed the PIN rollback gate (an older server accepted its PIN tokens). This candidate replaces it.

## Candidate
Branch `loohar-integration-v03`; the exact code commit is recorded in `Documents/Loohar/Release/evidence-integration-v03/commit.txt` and in the approval request.
Built on `483d3c9` (preserved). Staging currently runs `4c4f0fe`; production `e554a2f` is unaffected.

## Added since 483d3c9
| Change | Commits |
|---|---|
| Only platform owners change an administrator's status; concurrent changes cannot remove every owner | `1169e81`, `44a4f80` |
| Provider-initiated refunds recorded in the correction ledger | `93bd120`, `25db358` |
| Card disputes and won-dispute reversals recorded | `7e905e5` |
| Employee PIN sign-in on activated registers (server only); new PINs 6 to 8 digits; attempts counted before comparison | `e40aff2` |
| PIN rollback protection: separate PIN token key, `POS_PIN_SIGNIN_ENABLED` switch (off unless `true`), session-ending command, rehearsal | this commit |
| Staging test secrets in the Keychain; certification records | `553f699`, `20cdb61` and earlier |

## Database migrations (9 beyond production, apply in order, before the API)
20261127000000, 20261204090000, 20261205090000, 20261206090000, 20261207090000, 20261208090000, 20261209090000, 20261211090000, **20261212090000_chargeback_reversal** (new since 483d3c9: widens two check constraints; no rows change). Staging's current migration state must be read before applying; only missing ones run.

## Test results on the exact commit (local, fresh database)
npm ci, Prisma validate and migrate, secret scan, production dependency audit, lint, security scan, web build, main tests with browser render gate, **37 of 37 database suites**: all passed.
Upgrade from the production schema: passed, sample order and payment unchanged, no drift. This used the repository's schema, not production data.
Security: 13 PIN sign-in tests (isolation, scope, limits, switching, idle, expiry, revocation), 16 administrator role tests, 14 credential leakage tests.
Financial: 12 integrity tests including provider refunds and disputes, plus the existing ledger, policy and reconciliation suites.
Evidence: `Documents/Loohar/Release/evidence-integration-v03/`.

## Before deploying
1. Record a restorable staging database backup and its time.
2. Set `POS_PIN_SIGNIN_ENABLED=true` on the **staging** API only.
3. Keep `DEVICE_ALERT_SCHEDULER_ENABLED` and `VITE_PRINTER_QUEUE_ENABLED` off.
4. In Stripe **test mode**, subscribe the Connect webhook to `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`, `refund.created`, `refund.updated`, `refund.failed` (current subscriptions not checked).
5. Owner runs the staging account SQL for fresh test administrators.

## Rollback
Follow `PIN_ROLLBACK_PROCEDURE.md` (rehearsed against `4c4f0fe`, including password sign-in on the new schema). Never delete ledger or session rows.

## Hosted acceptance plan
1. API suite and expiry boundary suite with fresh accounts.
2. Administrator status: security administrator refused on an owner; owner succeeds; audit entry present.
3. PIN sign-in on a new test register with a test restaurant (needs approved test tax setup): sign in, order, switch, lock, idle timeout, revoke register.
4. Owner PIN session refused on administration routes.
5. Stripe test mode: dashboard refund, then a test dispute and its resolution; day totals match.
6. Tenant status baseline before and after.

## Known limitations
- **The apps do not use PIN sign-in or device activation yet**; the register still needs a password sign-in. A PIN session has no live socket updates.
- No manager-PIN approval inside a cashier's session. Attribution through PIN sessions is not yet covered by an end-to-end sale test.
- Dispute fees and payout settlement reconciliation are not recorded. After a won dispute the refundable balance stays reduced (conservative, by code reading).
- Authorize.net: its documentation read shows no chargeback webhook or API; chargebacks there need manual entry or a decision.
- Not hosted-certified. Mobile builds 369 do not contain these changes.

## Business decisions for the owner
1. Authorize.net chargebacks: manual entry screen, or leave outside Loohar? (Recommend manual entry.)
2. Dispute fees: record as a restaurant cost in reports? (Recommend yes, once balance transactions are imported.)
3. Payout reconciliation: Stripe itemizes only automatic payouts. Require automatic payouts? (Recommend yes.)
4. Still open from before: approval thresholds per request or cumulative, solo-owner rule above $250, whether day close is mandatory.
