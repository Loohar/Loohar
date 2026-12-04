# Super Admin hosted staging certification report

Environment: staging API `https://loohar-api-staging` (Render `srv-d9n15gh42hec73emor9g`), staging Supabase `ilazzxrscfoccvholchi`, API commit `5dae33daf0fbc8ff6513ea97031807d4115abe29`.
Branch under test: `loohar-admin-recovery`. Not approved for production; production runs `e554a2f` (hardening only, no Super Admin work).
Period: 2026-12-03. Evidence logs: `e2e-run1.log`, `e2e-followup.log`, `e2e-followup2.log`, `e2e-followup3.log`, `e2e-expiry.log`, `ci-audfix.log`, `ci-fleet.log` in the session scratchpad (copied to `Evidence/super-admin-certification-2026-12-03/`).

## Result

Counts are reported per run. They are not summed, because the follow-up runs deliberately repeat and extend earlier checks.

| Run | Passed | Failed | Skipped | What it covers |
|---|---|---|---|---|
| Main E2E (`staging-admin-e2e.mjs`) | 93 | 7 | 0 | MFA, roles, audit, step-up, dual approval, support sessions, account expiry |
| Follow-up, first run (`staging-followup-e2e.mjs`) | 25 | 1 | 0 | Retests, tenant isolation, audit fields, concurrency |
| Follow-up, after audit fix | 25 | 0 | 0 | Same 26 checks, FU-12 now passing |
| Follow-up, final at `5dae33d` | 30 | 0 | 0 | Adds device inventory checks FU-22 to FU-26 |
| Account expiry (`staging-expiry-e2e.mjs`) | 7 | 0 | 0 | Time-dependent expiry and step-up window |
| Local CI (isolated database) | 38 | 0 | 0 | Includes row-level security 73/73 |

Net position of the 100 scenarios in the main run: 93 passed first time. The 7 that failed each have a corrective action or explanation and a passing retest (below). Skipped: 0. One further failure, FU-12, was found by the follow-up run and fixed.

## The 7 original failures

| # | Check | Observed | Cause | Corrective action | Retest |
|---|---|---|---|---|---|
| 1 | SUP-00 two staging restaurants with signed-in owners | owner B could not sign in (`[true, false]`) | Test precondition. Restaurant B had been left SUSPENDED by the run's own suspension check, so its owner was refused with `AUTH_TENANT_FORBIDDEN`. The refusal is the correct behavior. | Follow-up restores B through the API with fresh step-up (no database edits), then repeats sign-in and isolation checks. No product change. | FU-02 to FU-09 pass: suspended owner refused (403 `AUTH_TENANT_FORBIDDEN`), owner B restored, signs in, reads own restaurant; A and B cross reads and writes refused with 403. |
| 2 | EXP-03 an expired account cannot sign in | status 200 | Not established from the logs. The main run used a short-lived account in a sequence that waited out a 5 minute support session; the account may not yet have been past its expiry. I did not prove this. | Separate dedicated expiry test with fixed timing. | EXP-06 passes: expired account refused with 403 `AUTH_USER_INACTIVE`. EXP-04 passes: a token issued before expiry is refused with `AUTH_ACCOUNT_EXPIRED`. |
| 3 | AUDIT admin.step_up recorded | not present | Probable test artifact: the audit checks ran late in the run, after a 5 minute wait, with an administrator token that had probably expired (15 minute access token). The original response was not captured, so this is inferred. The events exist on a fresh read. | Re-ran with fresh sessions. | FU-AUD-admin.step_up passes (present, of 200 rows). |
| 4 | AUDIT admin.approval.requested | not present | Same as #3. | Same as #3. | FU-AUD-admin.approval.requested passes. |
| 5 | AUDIT admin.approval.approved | not present | Same as #3. | Same as #3. | FU-AUD-admin.approval.approved passes. |
| 6 | AUDIT admin.role.changed | not present | Same as #3. | Same as #3. | FU-AUD-admin.role.changed passes. |
| 7 | AUDIT support session records name the real administrator and keep end reason | 0 sessions | Same as #3. | Same as #3. | FU-13 (4 sessions, administrator named), FU-14 (ended sessions keep their reason), FU-15 and FU-16 (owner history matches, no secrets or administrator email). |

Causes for #3 to #7 and #1 are my diagnosis from the logs and the follow-up results, supported by the retests, not from a trace of the original request. #2 is marked unestablished.

## Finding from the follow-up run: audit over-fetch (FU-12)

The audit endpoint returned each actor's full user record (phone, multi-factor state, expiry and login timestamps). No password hashes, multi-factor secrets or tokens were included, which FU-11 confirms.
Fix: explicit field selection in `apps/api/src/routes/superAdmin.js` (actor: id, name, role; restaurant: id, name, slug), with a regression test in `scripts/admin-roles-db-test.mjs`. After the fix FU-12 reports actor keys `id,name,role`.

## Capabilities verified

- **MFA:** pre-enrolment tokens refused on admin APIs, bad, expired and reused codes refused (MFA-01 to MFA-11), for five accounts.
- **Roles:** support and auditor least privilege, no self-escalation, no administrator creation without approval (ROLE-01 to ROLE-12).
- **Step-up and dual approval:** requester cannot approve, approval bound to target and detail, single use, role change ends sessions (APPR-01 to APPR-12). Concurrency: four parallel approvals succeed once, four parallel uses apply once (FU-17, FU-18). Deletion refused without approval (FU-20, FU-21).
- **Support sessions:** reason and duration limits, capped lifetime and no refresh token, cross-tenant read and write refused, password, MFA, sign-out-all, refunds and corrections blocked, immediate revocation, tenant-visible history (SUP-01 to SUP-29).
- **Account expiry:** access token, refresh and sign-in refused after `accessExpiresAt`; step-up window enforced at 10 minutes (expiry run).
- **Device inventory:** responds with a connection summary, never exposes fingerprint, registration or kiosk PIN hashes; auditor can read but not revoke (FU-22 to FU-26).

## Not verified or caveats

- **EXP-05:** the refusal was `AUTH_REFRESH_TOKEN_REPLAY`, because the refresh token had already been used. That does not prove refusal at expiry. A local test (`scripts/account-expiry-db-test.mjs`, 5/5) covers an unused refresh token; it has not been run against staging.
- **Browser interface:** these were API-level tests. The administrator console screens, support banner and countdown were not exercised by this suite in a browser here.
- **Production:** none of this ran in production. The device fleet migration is staging only. No Super Admin release is approved.
- **Provisioning:** the staging administrators were created with the SQL scripts you ran; sample and automation accounts exist until cleaned up.
- **Cause of #2** is unproven (above).

## Cleanup of temporary administrator accounts

Not yet run. It needs your action in the staging Supabase SQL editor:
1. Open https://supabase.com/dashboard/project/ilazzxrscfoccvholchi/sql/new
2. Paste `~/Documents/Loohar/Release/STAGING_SUPER_ADMINS_CLEANUP.sql` and run it.
It disables both families of temporary accounts, revokes their `AuthSession` rows and ends with a verification select. Audit records are preserved. Review the script before running; rerun the final select to confirm no active temporary sessions.
Credential files under `~/.loohar/staging-accounts/` (mode 600) should be deleted after cleanup.

## Production approval status

None requested. A production release of this branch needs a separate approval naming an exact commit, a migration plan for `20261207090000_device_fleet`, and a rollback plan.
