# Device remote commands: design

Status: design, with a record and state-machine skeleton in `apps/api/src/services/deviceCommandService.js` (no routes, no device transport, disabled unless `DEVICE_COMMANDS_ENABLED=true`). Migration `20261208090000_device_management` creates `PosDeviceCommand`; it has not been applied to any database.

## Principles

1. A command names one action from a fixed allowlist. It carries no script, shell text, URL or free-form parameters. The app on the device decides how to perform the action; the server never sends code.
2. Every command is a durable record: signed, idempotent, expiring, acknowledged by the device, and audited.
3. Tenant isolation is structural. Every query filters on the `restaurantId` of the authenticated context (restaurant staff session, or the admin's explicit target for platform operators), never on client-supplied ids alone.
4. Destructive commands need two people.

## Allowlist

| Command | Effect on the device | Destructive | Approval | TTL |
|---|---|---|---|---|
| `refresh_config` | Re-fetch menu, settings and entitlements | no | requester only | 10 min |
| `clear_print_queue` | Drop unsent print jobs (jobs are listed in the audit record count only) | no | requester only | 10 min |
| `restart_app` | Reload the app after finishing the current action | yes | second person | 10 min |
| `lock_screen` | Return to the PIN lock and end the employee POS session | yes | second person | 10 min |
| `revoke_credentials` | Device deletes its stored credentials and registration; server sets status REVOKED | yes | second person | 30 min |

Anything not in `COMMAND_POLICY` is rejected with `COMMAND_NOT_ALLOWED`. Adding a command is a code change plus a row in this table, reviewed like a permission change. `paramsJson` is reserved and must be empty today.

## Authorization

- Restaurant side: owner or administrator roles holding the POS manage-devices permission. Platform side: `devices.manage` in `adminAccess.js` (roles DEVICE_ADMIN and above), with `stepUp: true` on the request route, matching the existing `POST /devices/:id/revoke` rule.
- Step-up: requesting any command requires a fresh MFA step-up (same freshness check as `stepUpIsFresh`). Approving a destructive command requires step-up as well.
- Two-person approval: destructive commands are created as `PENDING_APPROVAL`. The approver must be a different user, hold the same permission in the same tenant, and decide before expiry. Self-approval is refused in the service and by a database CHECK (`approvedByUserId <> requestedByUserId`). The decision is a conditional update (`status = PENDING_APPROVAL`), so concurrent approvals cannot both win. Platform operators reuse the `AdminApproval` pattern; a command approved there is bound to the command id and detail hash.
- Support sessions: commands cannot be requested from inside an impersonation session (`forbidInSupportSession`).

## Record and lifecycle

`PosDeviceCommand`: id, restaurantId, deviceId, commandType, status, idempotencyKey, reason (10-300 chars, required), requestedBy, approvedBy, approvedAt, deliveredAt, acknowledgedAt, resultCode, expiresAt, signature.

```
PENDING_APPROVAL -> PENDING -> DELIVERED -> ACKNOWLEDGED | FAILED
        |              |            |
     REJECTED       EXPIRED      EXPIRED          (CANCELLED by requester before delivery)
```

- Idempotency: unique `(restaurantId, idempotencyKey)`. Replaying the same key for the same device and type returns the existing record; the same key for a different device or type is `IDEMPOTENCY_KEY_REUSED`.
- Signature: HMAC-SHA256 over `restaurantId, deviceId, commandType, idempotencyKey, expiresAt` using `DEVICE_COMMAND_SIGNING_KEY` (at least 32 bytes, secret store only, rotated by key id when a transport is added). The device checks the signature against the key it was provisioned with and refuses a mismatch, a different device id, or an expired command. The server re-verifies before delivery.
- Expiry: short TTL per command; a sweep (`expireCommands`) marks overdue records `EXPIRED`. An expired command can never be acknowledged or delivered.
- Acknowledgement: the device reports `ok`, `failed` or `unsupported` once, authenticated by its own device credential, for its own command only (`restaurantId`, `deviceId` and `commandId` all in the `where`). A second acknowledgement is refused.
- Delivery (future transport): the device polls with its heartbeat and receives at most five approved, unexpired, signature-valid commands. No push channel is needed for v1.

## Audit trail

One `AuditLog` row per transition: `device.command.requested`, `.approved`, `.rejected`, `.acknowledged`, `.expired`. Metadata holds actor, target device, command type, reason, and `before`/`after` (device status and command status). `revoke_credentials` additionally writes the existing `device.revoked.*` audit. No PII, tokens or hashes in metadata.

## Limits and containment

- Per device: 20 commands per hour (`COMMAND_RATE_LIMIT`); a route-level IP limiter should wrap the request and decision endpoints as well.
- Kill switch: `DEVICE_COMMANDS_ENABLED` must be exactly `true` (default off). `DEVICE_COMMANDS_KILL_SWITCH=true` overrides it and also stops delivery of already-approved commands. Both are read per call, so a config change plus restart disables them without a deploy of code.
- Revoked devices are refused new commands. Revocation by the existing admin or restaurant route remains the emergency path and does not depend on this feature.
- Failure mode: if the signing key is missing the service refuses to create commands (`COMMAND_SIGNING_UNAVAILABLE`).

## Tenant isolation

Tests in `scripts/device-management-test.mjs` run the service against an in-memory store that applies each `where` clause, so a missing `restaurantId` filter fails: tenant A cannot request, approve, acknowledge or read tenant B's device or commands, and a signature minted for one tenant does not verify for another.

## Approved direction and what is implemented

Owner-approved (subject to production acceptance): device credentials independent of employee sessions; enrolment by authorized, tenant-bound codes; heartbeat default 60 s (configurable); warning after 3 missed heartbeats and critical after 5 minutes; notices to restaurant owners and designated managers, with serious incidents to a configurable platform address; allowlisted commands only; signing keys from a managed secrets service or KMS; no arbitrary shell execution, ever.

### Device credentials and enrolment
- `PosDeviceCredential`: one per device (partial unique index allows a single ACTIVE row). The token is `ldc_<credentialId>_<secret>`, shown once; only the SHA-256 of the secret (a 36-byte random value) is stored. Lookup is by credential id and compared in constant time. The restaurant and device come from the stored row, never from the URL, body or an employee session.
- Enrolment: a manager with the manage-devices permission calls `POST /api/restaurants/:restaurantId/pos/devices/:deviceId/enrolment-code`. The 12-character code expires in 15 minutes, is single use (conditional update is the claim), and a newer code cancels older unused ones. Only its hash is stored. The device calls `POST /api/device/enrol` (10 attempts per 15 minutes per address) and receives its credential. Re-enrolment revokes the previous credential.
- Rotation: `POST /api/device/credential/rotate` with the current credential; the old one stops working immediately and presenting it again is refused. Revocation: `POST .../devices/:deviceId/credential/revoke` (reason required), the admin device revoke, and an acknowledged `revoke_credentials` command all revoke credentials.
- Device endpoints (all credential-authenticated, rate limited per credential): `POST /api/device/heartbeat`, `GET /api/device/commands`, `POST /api/device/commands/:id/ack`. The older employee-session heartbeat route remains for existing clients and should be retired once devices enrol.

### Connectivity and alerts
- `DEVICE_HEARTBEAT_INTERVAL_SECONDS` (15-300, default 60). Online up to 3 intervals, delayed (warning) after that, offline (critical) after 5 minutes (never earlier than one interval beyond the warning point).
- Scheduler: `DEVICE_ALERT_SCHEDULER_ENABLED=true` turns it on (default off); `DEVICE_ALERT_SWEEP_SECONDS` (15-600, default 60). Each device alert is claimed with a compare-and-set on the stored alert level, so any number of API instances can run it and a notice is sent by exactly one. Delivery is at most once: a crash between claim and send drops that one notice rather than repeating it.
- Recipients: active owners of the restaurant plus staff marked `receivesDeviceAlerts` (`PATCH /api/restaurants/:id/pos/device-alert-recipients/:staffId`). When every active device of a restaurant with at least two devices is offline, a notice also goes to `DEVICE_PLATFORM_ALERT_EMAIL` (default contact@loohar.com). Email goes through the existing notification provider policy, so staging uses the console provider and sends nothing real.

### Signing keys
Commands are signed through a key-provider interface (`deviceCommandKeyProvider.js`): `sign`, `verify`, `currentKeyId`. The signature is stored as `<keyId>:<hex>` so a rotated key still verifies commands that have not expired. `EnvKeyProvider` reads `DEVICE_COMMAND_SIGNING_KEY` and refuses to run when `NODE_ENV=production` or `APP_ENV` is staging, preview, sandbox or production: development only. `KmsKeyProvider` is a refusing stub. KMS options to evaluate (nothing is purchased or configured): AWS KMS (HMAC keys with GenerateMac/VerifyMac), Google Cloud KMS (MacSign/MacVerify), Azure Key Vault (managed HSM keys), HashiCorp Vault transit (hmac). Prefer a provider where the key never leaves the service. `DEVICE_COMMAND_KEY_PROVIDER=kms` selects the stub until one is implemented.

### Admin routes
`GET /api/admin/devices/:deviceId/commands` (devices.read); `POST /api/admin/devices/:deviceId/commands` and `POST /api/admin/device-commands/:commandId/approve|reject` (devices.manage, fresh step-up). Destructive commands need a different administrator to approve the command record; this uses the command's own two-person state rather than `AdminApproval`, because the approval must be bound to a specific command id, device and expiry. The restaurant is taken from the stored device or command, and the service filters every query by it.

## Open decisions for the owner

1. Whether restaurant owners may request commands themselves; today only platform administrators have routes.
2. Whether `lock_screen` should be single-person for restaurant managers.
3. Which KMS or secrets service holds the signing key, and its rotation schedule; per-device keypairs versus a shared HMAC key.
4. Native-app work: enrolment screen, credential storage in the platform keystore, polling and executing each command, and replay protection on the device (remember executed command ids until expiry).
5. When to retire the employee-session heartbeat route.
6. Whether the platform notice rule (all devices of a restaurant offline) is the right definition of a serious incident.
