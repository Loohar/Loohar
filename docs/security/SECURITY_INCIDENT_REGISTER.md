# Security incident register

## INC-2026-12-04-01: staging administrator passwords printed in agent tool output

| Field | Value |
|---|---|
| Environment | Staging only (Supabase `ilazzxrscfoccvholchi`, API `loohar-api-staging`). Production not involved. |
| Detected | 2026-12-04, by the engineer (this agent) while masking a credential listing |
| Cause | A BSD `sed` masking pattern using `\S` is not supported on macOS, so the filter failed and the plaintext of three throwaway staging administrator passwords was printed into the agent session output. |
| Accounts | `staging-admin-owner-a` (PLATFORM_OWNER), `staging-admin-owner-b` (PLATFORM_OWNER), `staging-admin-support` (TECHNICAL_SUPPORT). Ids `stgadm...`. Example-domain test addresses, no real person, no customer data. MFA keys were never in the output. |
| Exposure | The agent session transcript and tool output only. No repository, log, screenshot or committed file. |
| Contained | 2026-12-04 05:30:01 UTC, by the owner running `STAGING_CONTAIN_EXPOSED_ADMINS.sql` (accounts DISABLED, access expired, sessionVersion +1, all sessions and support sessions revoked, one `admin.contained.staging` audit row each). |
| Credential file | `staging-super-admins-eb545c.txt` deleted from the engineer's machine after verification. |

### Independent verification (2026-12-04, by direct database reads and live sign-in attempts)

| Check | Result |
|---|---|
| Account status | all three DISABLED; `accessExpiresAt` 05:30:01 (in the past); `sessionVersion` 2 |
| New sign-in with the exposed passwords (three live attempts) | all three refused, 403 `AUTH_USER_INACTIVE`, no tokens returned |
| Unrevoked sessions | 0 for all three. Their refresh tokens belong to those revoked sessions, so they cannot mint access tokens. The accounts held 10 sessions in total; the one live session (owner-b) was revoked by containment and the other 9 had already been revoked earlier by refresh-token rotation handling. |
| Existing access tokens | rejected: the middleware checks session revocation and `sessionVersion`; the same path was certified in the revocation tests (REV, 10 checks) |
| Open support sessions | 0 |
| Containment audit events | 3 (`admin.contained.staging`), created 05:30:01 |
| Audit preservation | no audit rows deleted; earlier events for these actors are still present |

### Review of activity during the exposure window

The three accounts were created at about 21:47 UTC on 2026-12-03. Everything they did, from that time to containment:
- owner-a: 4 successful sign-ins, 3 two-step challenges, 3 failed challenges, 4 failed enrolment attempts, 3 logouts, two-step enabled once. Last activity 23:56 UTC on 2026-12-03.
- owner-b: 2 successful sign-ins and one two-step challenge (last at 04:54 UTC on 2026-12-04), two-step enabled once, one logout.
- support: 1 sign-in, two-step enabled once.

All of it is authentication and two-step enrolment. There were no tenant changes, approvals, support sessions, device actions, exports, or administrator creation by these accounts.

Source data (re-checked 2026-12-04 after the first version of this record wrongly said there was none): the audit log stores a source address and a hashed user agent on **failed** events only. Successful sign-ins carry none. Every recorded address is in a `172.68.x.x` range, which belongs to the CDN in front of the API, so it does not identify a client location.
- owner-a's three failed two-step attempts (21:51 UTC on 2026-12-03) came through three CDN addresses with one user-agent hash: consistent with one browser, which is how an owner mistyping codes would look.
- The three refusals at 05:55 UTC on 2026-12-04 (one per account, one address, one user-agent hash) are the engineer's own containment verification attempts after containment, each refused 403.
- owner-b's successful sign-in at 04:54 UTC on 2026-12-04 has no source data.

Finding: **no evidence of unauthorized privileged actions. The data cannot prove who performed the earlier sign-ins, so the owner's confirmation below stays required.**

### Corrective actions
- Never print credential files. Mask only with a purely programmatic script that writes nothing sensitive to the output; the agent no longer uses `sed` for this.
- Throwaway administrator passwords are still generated per run and kept in mode-600 files outside the repository.

### Closure criteria
1. Owner confirms the 04:54 UTC owner-b sign-in and the owner-a failed attempts were theirs (or flags them). **Open.**
2. The cleanup of all temporary administrators has run, with owner approval. **Open (pending approval).**
3. Passwords were unique to these accounts and are never reused. Satisfied.

Status: **contained and verified; open until criteria 1 and 2 close.**

### Status update 2026-12-07 (INC-2026-12-04-01)
- No new exposure. Hosted certification of `4c4f0fe` used only dedicated temporary accounts (runs 609991, 59f8d0, 609b6b); credentials stayed in mode-600 files outside the repository and were never printed.
- Closure criterion 1 (owner confirmation of the historical sign-ins) remains **open**.
- Closure criterion 2 (cleanup) remains **open**: no cleanup has run and none is authorised until certification finishes and the owner approves an explicit account-ID allowlist.
- An API-suite attempt on 2026-12-07 against run id 6f21cf was invalid (accounts not yet created, every sign-in 401). It is excluded from results and caused no data change.

## INC-2026-12-08-01: staging test administrator passwords printed to a session transcript

**Status:** CONTAINED 2026-12-08 20:15:08 UTC. Open until the owner accepts closure.
**Environment:** staging only. Production not involved.

**What happened.** About 20:09 UTC, while checking the layout of a credential file, a command printed the first 600 characters through a text substitution meant to mask passwords. The substitution expected the password on the same line as the address; the file puts it on the next line, so nothing was masked.
**Exposed:** passwords of `auto-owner-a` and `auto-owner-b` (run 6f21cf, PLATFORM_OWNER), into the local session transcript. The output ended before the `auto-support` password; an earlier statement that three were exposed was wrong. Two-step keys were not printed. No file in a repository received them.
**Use after exposure:** one sign-in with `auto-owner-b` by the retest at 20:10:02 (restored a test restaurant). No other activity on these accounts until containment.
**Containment:** `auto-owner-a`, `auto-owner-b` and `auto-support` disabled through the staging API by an account whose password was not exposed (`auto-auditor`). Verified: all DISABLED, 0 unrevoked sessions. Two support-session rows have no end time; their expiry times are 19:57 and 20:22 UTC and a disabled administrator's support token is refused.
**Review:** authentication and audit records from 20:07 show only the retest and the containment. Stored session IP addresses differ for almost every session from one machine, so they cannot identify a source (follow-up).

**Why the safeguards failed.** Secrets were stored as plain text in files. The only protection was remembering to mask each command, and the masking pattern was written without knowing the file layout. INC-2026-12-04-01 had already shown that handling rules alone do not hold.

**Fix (branch `loohar-credential-safety-v01`).** The administrator generator and the API suite keep passwords and two-step keys in the macOS Keychain; the file on disk lists addresses and roles only; loaded values print as `[secret]`. `scripts/credential-leak-test.mjs` runs in `npm test`.
**Follow-up (same branch).** The browser-account, expiry-account and restaurant-owner generators and their consumers now use the Keychain; no script reads or writes a plaintext account, two-step key or access link file. These scripts were checked locally only and have not been run against staging since the change. The signed-in mobile UI test now skips, because its harness cannot pass secrets to Xcode without writing them to disk.
**Still open.** Existing plaintext files have not been deleted (needs owner approval; see `PLAINTEXT_CREDENTIAL_FILE_CLEANUP_PLAN.md`).


## INC-2026-12-08-02: PIN sessions would have survived a rollback with full privileges (found before deployment)

- Status: closed for the undeployed candidate. No environment was ever exposed.
- Finding: candidate `a2450e9` signed 12-hour PIN tokens with the ordinary key. An older server has no PIN scope check, so after a rollback an owner PIN token had full owner access. The package listed only a manual revocation step.
- Raised by: the owner's rollback gate. Confirmed by running `4c4f0fe` against an `a2450e9` token (HTTP 200).
- Fix: `327ef93` (separate derived signing key, sign-in switch off by default, session-ending command, rehearsal). Same rehearsal now returns 401.
- Rule: any new restricted session type must be unverifiable by server versions that do not enforce its limits.
