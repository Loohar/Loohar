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
| Expiry boundary and revocation (`staging-expiry-boundary-e2e.mjs`, 2026-12-04) | 32 | 0 | 0 | 3 boundary repeats, 2 unused refresh tokens, 2 revocations, concurrency. Dedicated accounts. See below. |
| Local CI (isolated database) | 38 | 0 | 0 | Includes row-level security 73/73 |

Net position of the 100 scenarios in the main run: 93 passed first time. The 7 that failed each have a corrective action or explanation and a passing retest (below). Skipped: 0. One further failure, FU-12, was found by the follow-up run and fixed.

## The 7 original failures

| # | Check | Observed | Cause | Corrective action | Retest |
|---|---|---|---|---|---|
| 1 | SUP-00 two staging restaurants with signed-in owners | owner B could not sign in (`[true, false]`) | Test precondition. Restaurant B had been left SUSPENDED by the run's own suspension check, so its owner was refused with `AUTH_TENANT_FORBIDDEN`. The refusal is the correct behavior. | Follow-up restores B through the API with fresh step-up (no database edits), then repeats sign-in and isolation checks. No product change. | FU-02 to FU-09 pass: suspended owner refused (403 `AUTH_TENANT_FORBIDDEN`), owner B restored, signs in, reads own restaurant; A and B cross reads and writes refused with 403. |
| 2 | EXP-03 an expired account cannot sign in | status 200 | **Root cause established (test defect).** The staging audit log shows the original sign-in at 22:26:39 UTC (`login.mfa_challenge`) for an account whose `accessExpiresAt` was 22:54:09 UTC, 27.5 minutes later. The account had not expired, so 200 (the two-step challenge) was correct. The test waited in a loop that ended when a probe stopped returning 200; that happened at 22:26, well before account expiry, probably because the access token's own lifetime ended, so the loop did not wait for the account to expire. The same defect means the original EXP-02 pass is not valid evidence of account-expiry enforcement. Staging was running `1f2d055`, which already had the sign-in check. The later 403 `AUTH_USER_INACTIVE` (`login.failed` at 22:54:34 UTC, 25 s after expiry) is in the audit log. | Replace with a dedicated boundary test (`scripts/staging-expiry-boundary-e2e.mjs`): three repeats probing every ~150 ms from 4 s before to 4 s after expiry, parallel requests and sign-ins after expiry. | **Closed by evidence, 2026-12-04:** boundary run 32/32 (below): sign-in 9 s before expiry reaches the two-step challenge, access refused from the expiry instant with `AUTH_ACCOUNT_EXPIRED`, three parallel sign-ins after expiry refused with `AUTH_USER_INACTIVE` and no tokens, repeated three times. |
| 3 | AUDIT admin.step_up recorded | not present | Probable test artifact: the audit checks ran late in the run, after a 5 minute wait, with an administrator token that had probably expired (15 minute access token). The original response was not captured, so this is inferred. The events exist on a fresh read. | Re-ran with fresh sessions. | FU-AUD-admin.step_up passes (present, of 200 rows). |
| 4 | AUDIT admin.approval.requested | not present | Same as #3. | Same as #3. | FU-AUD-admin.approval.requested passes. |
| 5 | AUDIT admin.approval.approved | not present | Same as #3. | Same as #3. | FU-AUD-admin.approval.approved passes. |
| 6 | AUDIT admin.role.changed | not present | Same as #3. | Same as #3. | FU-AUD-admin.role.changed passes. |
| 7 | AUDIT support session records name the real administrator and keep end reason | 0 sessions | Same as #3. | Same as #3. | FU-13 (4 sessions, administrator named), FU-14 (ended sessions keep their reason), FU-15 and FU-16 (owner history matches, no secrets or administrator email). |

Causes for #3 to #7 and #1 are my diagnosis from the logs and the follow-up results, supported by the retests, not from a trace of the original request. #2 is marked unestablished.

## Open items from the release-gate review (2026-12-04)

- **EXP-02 (original):** the original pass is withdrawn as evidence: the loop ended on a natural token failure before account expiry. Replaced by EXP-B-2 below.
- **EXP-03:** closed (see row 2 and the section below).
- **EXP-05:** closed on staging with an unused refresh token (EXP-R-r1 and r2 below).
- **Staging CORS:** the staging API allowed production web origins (`app`, `admin`, `loohar.com`). Fixed in code (`APP_ENV=staging` allows only `https://staging.loohar.com` plus native app origins), 4 unit tests. Not deployed to staging yet.

## Expiry boundary, unused refresh token and revocation (staging, 2026-12-04)

Run: `scripts/staging-expiry-boundary-e2e.mjs`, staging API commit `5dae33daf0fbc8ff6513ea97031807d4115abe29` (health `commitSha`), seven dedicated AUDITOR accounts (`STAGING_EXPIRY_ACCOUNTS.sql`). 32 checks: 32 passed, 0 failed, 0 skipped. Sanitized evidence: `Evidence/super-admin-certification-2026-12-03/expiry-boundary-2026-12-04T05-14-07-044Z.json` (no tokens, passwords or e-mail addresses). Expiry times were read from the database (millisecond precision), because `/auth/me` does not return `accessExpiresAt`.

| Check | Result |
|---|---|
| EXP-B (three accounts): access probed about every 400 ms from 4 s before to 4 s after expiry | Accepted before, refused after, no flapping, refusal `403 AUTH_ACCOUNT_EXPIRED`. Last accepted / first refused, relative to expiry: b1 -661 / -384 ms, b2 -586 / -278 ms, b3 -596 / -353 ms |
| EXP-B: five simultaneous requests after expiry | 403 for all, in each of three repeats |
| EXP-B: sign-in 9 s before expiry | reaches the two-step challenge (account still valid) |
| EXP-B: three simultaneous sign-ins after expiry | 403 `AUTH_USER_INACTIVE`, no tokens, in each repeat |
| EXP-R (two accounts): unused refresh token submitted 10 s after expiry | 403 `AUTH_USER_INACTIVE` (not replay, not token expiry), no new tokens, in both |
| EXP-R: previously issued access token | refused (403 `AUTH_ACCOUNT_EXPIRED` when checked first, 401 `AUTH_SESSION_REVOKED` after the refresh attempt revoked the session) |
| EXP-R: new sign-in | 403 `AUTH_USER_INACTIVE` |
| REV (two accounts): owner with fresh step-up disables the account | access token refused at once (401 `AUTH_SESSION_REVOKED`); unused refresh token refused (401 `AUTH_SESSION_REVOKED`, not replay), no tokens; new sign-in 403 `AUTH_USER_INACTIVE` |

Reading the timings: the refusal appears 0.28 to 0.38 s before the stored expiry on my clock. Local-to-server clock error is about +/-0.5 s (the `Date` header has 1 s resolution), and the expiry value comes from the database clock while the comparison uses the API server clock, so a few hundred milliseconds of skew between them is expected. What the data establishes: no request was accepted after expiry, and the refusal does not lag. It does not prove an exact millisecond boundary.

Residual risks: (1) the refresh route rotates (consumes) the refresh token before it checks account status, so a refused refresh still consumes the token, which is harmless here but worth knowing; (2) enforcement relies on the API clock against a database-written timestamp.

## Browser certification (Playwright, hosted staging, 2026-12-04)

Target: `https://staging.loohar.com` (frontend deployment `c2065b94c394d69fdb0511adfe91e46e58ea347e`, backend `5dae33daf0fbc8ff6513ea97031807d4115abe29`). Suite: `scripts/browser-cert/staging-admin-browser-cert.mjs`. Staging only, dedicated accounts, no real customers. Sanitized evidence (no credentials, MFA secrets or tokens): `Evidence/super-admin-certification-2026-12-03/browser/` (JSON per run and `screens/`). Runs are reported separately and are not added together.

| Run | Passed | Failed | Skipped | Unverified | Notes |
|---|---|---|---|---|---|
| Run 1 (full, first suite version) | 19 | 15 | 0 | 2 | 4 failures are missing screens; 1 real product defect; 10 were suite defects (below) |
| Run 2 (background launch) | n/a | n/a | n/a | n/a | Process ended after BR-01 with no result. Not counted. |
| Run 3 (corrected suite) | 19 | 15 | 0 | 2 | **Invalid for auditor scenarios.** Run 1's revocation test (BR-18b) had disabled the single-use browser auditor, so every auditor step failed. Not counted as product evidence. |
| Run 4 (corrected suite, `--stable-auditor`) | 27 | 5 | 2 | 2 | The two skips are BR-04a and BR-18b, whose single-use account run 1 consumed; their run-1 results stand (BR-04a PASS, BR-18b PASS) |

Run 4 failures (all still open):
- **BR-05-ui-support (product defect, fixed in code, not deployed):** the Admin Center header showed a hardcoded "Platform owner" label to a Technical Support administrator. Fixed on `loohar-admin-screens` to show the server-reported role.
- **BR-10, BR-12, BR-13b, BR-14 (missing screens):** the deployed staging frontend has no approval center, step-up prompt, platform-wide audit screen or device fleet screen. These screens are built on `loohar-admin-screens` (61380fb) and pass a fixture-backed browser test (30/30, three screen sizes) and unit tests (5/5). That is not staging evidence. They stay FAIL until deployed to staging and re-run.

Suite defects found and fixed in the suite (not product failures): wrong response key (`businesses` not `tenants`), wrong restaurant read route, audit history is rendered as cards not table rows, and an invalid assumption that support has at least as many permissions as auditor. A bug in my new step-up dialog (a wrong code signed the administrator out) was found by the fixture test and fixed before any deployment.

Unverified: BR-09b (support session expiry through the screen; verified at the API as SUP-29) and BR-18c (15 minute token expiry in the browser; verified at the API).

Passing in run 4 (27): Vercel protection (BR-01), two-step screens and sign-in for four roles (BR-04b/c), deployment identity (BR-02), staging-only data origin (BR-03), role permissions (BR-05), inventory, search and filter (BR-06), suspend and reactivate with tenant refused while suspended (BR-07), support and auditor refused from the screen and API (BR-08), support session banner (BR-09), self-approval refused (BR-11), per-restaurant audit history without secrets (BR-13a), tenant isolation (BR-15), direct URL and API bypass refused (BR-16, BR-17), logout (BR-18a), responsive layout at three sizes (BR-19), no console errors, 5xx or failed requests (BR-20).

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
- **Browser interface:** the API suites above are API-level. The browser results are in their own section.
- **Production:** none of this ran in production. The device fleet migration is staging only. No Super Admin release is approved.
- **Provisioning:** the staging administrators were created with the SQL scripts you ran; sample and automation accounts exist until cleaned up.
- **Cause of #2** is unproven (above).

## Hosted certification of release candidate `4c4f0fe` (staging, 2026-12-07)

Candidate: API and web both at `4c4f0fe0a33bdd2334b2149ce11f2028078b3794` (staging API `srv-d9n15gh42hec73emor9g`; web deployment `dpl_C1dvLAVD7pVj3ZudKHdU9FC1tRa5`, branch `staging-web`). Production unchanged at `e554a2f96209a497b940ad878969409cecea12b6`. Staging was not redeployed during certification. Test tooling committed after `4c4f0fe` (suite and scripts only, no product code) is listed in the git log of `loohar-staging-rc-1`. Accounts: fresh short-lived administrators (run ids `609991`, `59f8d0`, `609b6b`) and tenants A, B and C. Evidence: `Evidence/super-admin-certification-2026-12-03/browser/` (sanitized JSON and screenshots; failure screenshots are `screens/failure-*`).

Counts are per run and are not summed. Original failures are kept; root cause and retest are separate rows.

| Run | Passed | Failed | Skipped | Unverified | Notes |
|---|---|---|---|---|---|
| Browser run B (07:20 UTC, 36 scenarios) | 33 | 2 | 0 | 1 | Failed: BR-09b, BR-10. Unverified: BR-18c (run separately). |
| Browser run C (07:37, 36 scenarios, stable auditor) | 31 | 1 | 2 | 2 | Failed: BR-10 (same cause). BR-04a and BR-18b skipped (single-use browser auditor consumed by run B). BR-09b recorded unverified by design (below). BR-12 did not run because it sits in the BR-10 block. |
| Browser run D (08:02, 37 scenarios, stable auditor) | 33 | 0 | 2 | 2 | BR-10, BR-12, BR-13b, BR-14 pass. An earlier launch of run D aborted at start because of a key-handling defect in the suite (1 scenario recorded; log kept as `browser-cert-rc4c-runD-aborted.log`). |
| BR-18c dedicated expiry test (07:20 to 07:57) | 1 | 0 | 0 | 0 | Pass, in the hosted browser. |
| BR-09b dedicated 30-minute support-session test (07:53 to 08:24) | 1 | 0 | 0 | 0 | Pass, in the hosted browser, genuine 30-minute session. |
| Approval concurrency (`staging-approvals-concurrency-e2e.mjs`) | 13 | 0 | 0 | 0 | API level; not browser evidence. |
| Isolation probes (`staging-isolation-probe.mjs`) | 7 | 1 | 0 | 0 | ISO-04 fails: the web has no real Content-Security-Policy (V-006, open). |
| Full local CI at exactly `4c4f0fe` | 38 | 0 | 0 | 0 | Local copy of the CI workflow (prisma, lint, security scan, build, unit suite, 32 database suites, production audit). Not a GitHub Actions run. |

### Failures, root causes and retests

| Original failure | Root cause | Classification | Retest |
|---|---|---|---|
| BR-10 in runs B and C: `locator.selectOption` timed out | The test selected the Role field with an exact-name match. The field's accessible name includes its own option text, so the name is never exactly "Role". Reproduced with identical markup: exact match finds 0 elements, the visible-label match finds 1. The failure screenshot shows the form working (Action chosen, target filled) and earlier self-approval requests with Approve disabled. | Suite defect. No product defect. No control was loosened. | Run D: BR-10 pass (requester's Approve disabled; auditor cannot request or approve; second owner approves; status APPROVED by a different administrator). BR-12 also passes in run D. |
| BR-09b in run B: token never refused within 480 s | The screen offers no duration choice and the default session is 30 minutes. The test waited 8 minutes. | Suite defect (impossible wait). | Runs C and D record BR-09b as unverified. The dedicated 30-minute test passes (below). |
| Run D first launch aborted | Re-running with the stable auditor tried to enrol an already enrolled account. | Suite defect. | Fixed; run D completed. |

### Scenarios that passed in a dedicated test

- **BR-18c (browser):** after 16.5 minutes the original access token was refused (401) while the open screen kept working through a silent refresh with a new token; after the account's expiry the API refused it (401), the screen showed no admin data, and sign-in was refused (403).
- **BR-09b (browser, real 30-minute session):** session length 30 minutes; tenant data returned 200 while active and 401 after expiry; the support banner was gone; the browser ended on the sign-in screen. Caveats: the token was refused 3 seconds before the stated expiry (earlier, not later); the "administrator token afterwards 401" figure is not evidence, because that access token was already older than its 15-minute life.
- **Approval concurrency (API):** self-approval refused (403); Technical Support and Auditor refused; refused attempts left the request pending; six simultaneous approvals gave exactly one success; approve and reject at the same moment gave exactly one decision; a decided request cannot be decided again (409); the audit log holds one request entry and one decision entry per request, naming the right administrators; refused approvers left no decision entry.

### Skipped, unverified and not run

- **Skipped:** BR-04a and BR-18b in runs C and D. Both use the single-use browser auditor, which run B consumed. Their results are in run B.
- **Not run in this phase (unverified):** the full API suite (`staging-admin-e2e.mjs`) on `4c4f0fe`, because its short-lived account expired at 08:01 UTC and fresh accounts need a SQL step by the owner; the account-expiry boundary and revocation suite, which needs its own fresh accounts. Their last results are the 2026-12-04 runs above on `5dae33d`.
- **Enrolment enforcement for owner accounts:** the owner accounts were enrolled by the browser suite through the normal API, so the first-sign-in enforcement check in the API suite cannot be repeated for them.
- **Unverified items outside this run:** Render environment values (`EMAIL_PROVIDER`, `SMS_PROVIDER`, Stripe key mode) are not readable by engineering; the historical sign-ins in the security incident register are not confirmed by the owner.
- **Hosted isolation:** see `docs/security/STAGING_ISOLATION.md` (CORS verified live, robots and noindex verified live, CSP not met).

## Cleanup of temporary administrator accounts

Not yet run. It needs your action in the staging Supabase SQL editor:
1. Open https://supabase.com/dashboard/project/ilazzxrscfoccvholchi/sql/new
2. Paste `~/Documents/Loohar/Release/STAGING_SUPER_ADMINS_CLEANUP.sql` and run it.
It disables both families of temporary accounts, revokes their `AuthSession` rows and ends with a verification select. Audit records are preserved. Review the script before running; rerun the final select to confirm no active temporary sessions.
Credential files under `~/.loohar/staging-accounts/` (mode 600) should be deleted after cleanup.

## Production approval status

None requested. A production release of this branch needs a separate approval naming an exact commit, a migration plan for `20261207090000_device_fleet`, and a rollback plan.

## API suite on staging 4c4f0fe, 2026-12-08 (accounts run 6f21cf)

Original run: 93 passed, 7 failed, 0 skipped. The original log is kept unchanged (`Documents/Loohar/Release/evidence-2026-12-08-staging/`).

| Failure | Cause | Retest |
|---|---|---|
| SUP-00 | Suite defect: STEP-01 suspended test restaurant B and never restored it | Restored; owner B signs in: pass 20:10 UTC |
| Five AUDIT checks | Suite defect: read with an expired administrator token | Fresh session: all five pass 20:10 UTC |
| EXP-03 | Suite defect: ran about 25 minutes before the account expired | At the real expiry 20:33:20: token 403 AUTH_ACCOUNT_EXPIRED, sign-in 403 AUTH_USER_INACTIVE: pass |

Reclassified:
- **STEP-01: unverified.** The original "pass" was a 200 on a still-fresh session; it proved nothing.
- **SUP-08, SUP-09: unverified.** They passed while restaurant B was suspended, so the refusal may not be the tenant check.
- Original EXP-02 pass: invalid (before expiry); replaced by the boundary retest.

**Result: 97 passed, 0 failed, 0 skipped, 3 unverified. Not complete certification.**
Added the same day: both restaurant owners are refused on the other's support history, POS devices, POS config, staff and orders (403), and no token gets 401. This is owner isolation; it does not replace SUP-08/09 (support session).
To close: fresh accounts, the corrected suite and `scripts/staging-step-up-e2e.mjs` from `loohar-credential-safety-v01`.

## Final consolidated result for staging candidate 4c4f0fe (2026-12-08, run 2ee7b3)

119 unique scenario identifiers across all 2026-12-08 runs; the latest result of every one is PASS. Counts of individual runs overlap and must not be added.

- Closed from the earlier list: STEP-01 (403 without recent confirmation, 200 after), SUP-08, SUP-09, SUP-29.
- Auditor: read permissions only; administrator status, role, creation and restaurant status changes refused. The earlier account that could disable users had been changed to Security Administrator by an approved change (audit log, 19:52 UTC).
- Account expiry boundary: allowed 15 seconds before, refused 5 seconds after (AUTH_ACCOUNT_EXPIRED), sign-in refused.
- Tenant data: restaurant B ACTIVE; status hash of the other 110 restaurants unchanged from the baseline taken before the run.
- History kept: original 93/7 run, retests, one aborted run (password placeholder defect in the suite), one run that crashed near the end (undefined flag; remaining checks run separately) and one rejected step-up sign-in code.
- Limits: the unused-refresh-token and owner-revocation expiry scenarios were not repeated in this run.

**Not covered:** integration commit 483d3c9 and the later fix branches have not been deployed or certified on any hosted environment.
Evidence: `Documents/Loohar/Release/evidence-2026-12-08-run2ee7b3/`.
