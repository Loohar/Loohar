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

## Open decisions for the owner

1. Whether restaurant owners may request commands themselves, or only platform support (design assumes both, each with step-up).
2. Whether `lock_screen` should be single-person for restaurant managers (fast loss response) and two-person only for platform staff.
3. Signing key custody and rotation schedule; whether devices get a per-device keypair instead of the shared HMAC key before wide rollout.
4. Delivery transport (heartbeat piggyback vs push) and the native-app work for each command.
5. Separate device credential for heartbeat and acknowledgement. Today the heartbeat is authenticated by the staff POS session bound to the device id; an unattended device with no employee unlocked cannot report. A device-level credential (issued at registration, stored hashed, revocable) should replace this before commands are enabled.
