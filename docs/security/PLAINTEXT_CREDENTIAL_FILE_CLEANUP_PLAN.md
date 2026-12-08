# Plaintext credential file cleanup plan

**Status:** PLAN ONLY. Nothing has been deleted. Every deletion and every account change needs the owner's approval.

The patterns below come from the earlier script code. No file was opened or listed to write this plan, so which of them exist on a given Mac is not known.

## Files the earlier scripts wrote

Unless stated, they are in `~/.loohar/staging-accounts/`.

| Pattern | Written by | Holds |
|---|---|---|
| `staging-auto-admins-<run>.txt` | earlier administrator generator | administrator passwords |
| `staging-auto-admins-<run>-mfa.txt` | API and browser suites | two-step keys |
| `staging-browser-<run>.txt` | browser-account generator | administrator passwords |
| `staging-browser-<run>-mfa.txt` | browser suites | two-step keys |
| `staging-expiry-<run>.txt` | expiry-account generator | administrator passwords |
| `staging-expiry-<run>-mfa.txt` | expiry boundary suite | two-step keys |
| `staging-<label>-<id>.txt` | restaurant-owner provisioning | owner password, two-step key, cashier PIN |
| `~/.loohar/pos-demo-staging.txt` | provisioning with `--as-ui-fixture` | copy of one owner file |
| `vercel-share-link.txt` | placed by hand | staging web access link |

Related places that may hold the same values:

- `apps/mobile/uitests/LooharUITests.xcodeproj/` in every checkout where the native UI test ran: the generated scheme contains the owner password, two-step key and PIN.
- `loohar-ui-runner/` under the system temporary directory: Xcode test configuration and result logs, which can contain the same values and the typed text.
- Copies in backups (Time Machine, cloud sync) and in session transcripts.

Not covered here: `~/.loohar/staging.env` (staging deploy credential) and `~/.loohar/android/` (app signing key). They are not test-account secrets and are still in use. **Do not delete them as part of this cleanup.** Manifests ending `.json` hold no secrets.

## Order

Disable first, delete second. A deleted file does not disable an account, and a copy may survive elsewhere.

1. **Inventory.** The owner, or someone the owner authorises, lists file names only (never contents) and matches each run id to its accounts.
2. **Approve the account list.** The owner approves an explicit list of account IDs, as required by INC-2026-12-04-01.
3. **Disable or expire the accounts.** Administrators: confirm each is expired or disabled with no unrevoked sessions, then run the approved cleanup (`STAGING_SUPER_ADMINS_CLEANUP.sql`, kept outside the repository; check that it covers every listed run). Test restaurant owners do not expire on their own: disable each owner or suspend its restaurant, and revoke its sessions and registered POS devices.
4. **Revoke the access link** in Vercel. If staging browser tests are still needed, create a new link and store it with `pbpaste | node scripts/store-staging-share-link.mjs`, then clear the clipboard.
5. **Verify** that sign-in is refused for the retired accounts, using account status and audit records rather than the old passwords.
6. **Delete the files**, after the owner approves the file name list. Include the generated Xcode project and the temporary test output.
7. **Record** the date, the file names removed and the approver in `SECURITY_INCIDENT_REGISTER.md`.

Keychain items (service `com.loohar.staging-test`) for retired runs can be removed in Keychain Access after step 5.

A run created before this change cannot be used by the current scripts. Create new accounts instead of converting old files.
