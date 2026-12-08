# Integration release candidate (2026-12-08)

Status: **local only. Not pushed, not deployed, not approved. Not ready for production** (see blockers).

## 1. Commit
Code: `483d3c956ec56122727931ce07bc8121d4232764`, branch `loohar-integration-v01` (this report is committed on top).
Base: `loohar-staging-rc-1` `097e580`. Production reference: `e554a2f`.

## 2. Included
Device management, financial corrections, printer routing, customer app, report-only Content-Security-Policy, Android release hardening, plus everything in the staging release candidate.

Fixes made during integration:
- Device management routes called permission checks that were never imported (would have returned 500).
- Day close counted pre-payment tips twice, counted failed refunds, and let a shortage cancel another difference. Differences now add up in size.
- A retried older tip request could undo a newer tip.
- Cash settlement could overwrite a paid card payment, or change a drawer after its shift closed.
- Late refund events could downgrade a refund or payment.
- Card refunds and refund approvals were allowed inside a support session.
- The register could retake an unconfirmed cash sale offline as a second sale (guard is in memory; a reload clears it).
- The register reported "sent to printer queue" for failed or unconfirmed print jobs.
- Customer Android app lacked release hardening.

## 3. Migrations (8 beyond production, all additive: no drop, rename or data rewrite)
1. 20261127000000_lock_down_data_api_roles
2. 20261204090000_support_sessions
3. 20261205090000_admin_roles
4. 20261206090000_account_access_expiry
5. 20261207090000_device_fleet
6. 20261208090000_device_management
7. 20261209090000_financial_correction_ledger
8. 20261211090000_customer_account_deletion

No duplicate identifiers (there is no 20261210; nothing is missing). Fresh install: passed. Upgrade from the `e554a2f` schema with a sample order and payment: passed, no schema drift, rows unchanged. This used the repository's schema, not a copy of production data.

## 4. Test results on 483d3c9 (local, fresh database)
npm ci, prisma validate and migrate, secret scan, production dependency audit (high), lint, security scan, web build, main test suite with browser render gate, 36 of 36 database suites: all passed. Lockfile needed no regeneration.

Mobile (staging API): signed APK and AAB for four apps; all four launch on an Android emulator and an iOS simulator. Launch only: no sign-in, sale, offline or printing acceptance on any device. Artifacts: `Documents/Loohar/Builds/integration-483d3c9-staging/` with SHA256SUMS.

The hosted staging certification covers `4c4f0fe`, **not** this commit.

## 5. Security findings still open
- INC-2026-12-04-01: owner confirmation and account cleanup.
- 2026-12-08: passwords of three temporary staging administrators were printed into a local session transcript (two-step keys were not). They expire about 2026-12-09 07:48 UTC.
- Revoking a device credential does not stop selling: POS requests do not use it.
- CSP is report-only.

## 6. Open defects and limitations
Money (verified): refunds started at the payment provider never reach the correction ledger, so day totals overstate net.
Money (suspected, not reproduced): card intent creation can reset a just-paid row; a failed terminal cancel is still recorded as cancelled; a pending refund without a provider id can block day close.
Money (by reading): refund approval tiers apply per request, so split refunds stay in lower tiers.
Orders (traced): a lost response on Send to Kitchen can lead to a duplicate order.
Offline: no unlock after lock or restart; no receipt or kitchen ticket offline; a sale synced after shift close leaves that shift's variance wrong; a reload offline may show a blank page (suspected).
Devices: no app enrols or sends heartbeats yet; no command signing on hosted environments.
Printing: no settings screen, retry timer or uncertain-job screen; no station splitting; SUNMI bridge has no implementation; no physical printer tested. Simulated tests only.
Screens missing: refund approvals, reason codes, day close, device credential revocation.

## 7. Deployment sequence (needs explicit approval at each step)
1. Staging: note backup time, apply migrations, deploy API, deploy web, run API and browser certification with fresh accounts, run the expiry boundary suite.
2. Keep off: `DEVICE_ALERT_SCHEDULER_ENABLED`, `VITE_PRINTER_QUEUE_ENABLED`.
3. Production only after the blockers below are closed. Migrations must be applied before the API (schema guard).

## 8. Backup
A confirmed restorable database backup taken immediately before migration, with its time recorded. Point-in-time recovery is not enabled (RISK-011).

## 9. Rollback
Redeploy the previous API and web build. Leave the new schema in place: all changes are additive. **Not tested:** running the old API against the new schema. Do not delete ledger, approval or support-session rows. Restore from backup only for data damage.

## 10. Business decisions pending
Approval thresholds (per request or cumulative), solo-owner rule above $250, who edits policy, whether day close is mandatory, retention period and privacy wording, accounting rule for tip, discount and payment-method corrections, customer location permission.

## 11. Production blockers
Section 5 incident, section 6 money items, staging certification of this commit, backup evidence, day-close and approval screens (or a decision to ship without them), owner approval.
