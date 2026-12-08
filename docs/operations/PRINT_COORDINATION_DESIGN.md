# Multi-register print coordination (design)

Status: design plus pure functions with unit tests. **No endpoint, no table in any database, nothing applied.** Draft migration: `apps/api/prisma/drafts/20261210090000_print_jobs/migration.sql` (kept outside `prisma/migrations` on purpose; it has never been applied locally, to staging or to production).

## Problem
Several registers can feed the same kitchen or receipt printer. Per-device queues (today's `apps/shared/printing/queue.js`) cannot see each other, so two registers can print the same order, interleave tickets, or retry a job another register already sent.

## Model
- `PrintJob` row per (printer, order, kind, revision). Unique on `(restaurantId, idempotencyKey)`; key = `orderId:kind:revision@printerId`. Reprints get a new key and `isReprint`, `reprintOfId`, `reprintReason`, `reprintByUserId` (a CHECK requires all four).
- `PrintJobEvent`: append-only history (trigger blocks update and delete): ENQUEUED, CLAIMED, SENDING, PRINTED, RETRY_SCHEDULED, FAILED, LEASE_EXPIRED_REQUEUED, MARKED_UNCERTAIN, UNCERTAIN_CONFIRMED_PRINTED, UNCERTAIN_SUPERSEDED, REPRINT_ENQUEUED.
- Printer identity is the logical printer id from the settings (`settingsJson.printing.printers`), not a device.

## Claim protocol (implemented as pure functions in `apps/shared/printing/coordination.js`)
1. **Enqueue** is idempotent on the key; a repeat returns the existing row.
2. **Claim**: a register asks for the next job for a printer it can reach. The server (inside a transaction, locking that printer's rows) returns the lowest `seq` PENDING job only if no live lease exists on that printer (one job in flight per printer, strict order) and the backoff time has passed. State becomes CLAIMED with a lease (default 30 s), `attempts + 1`.
3. **Heartbeat** extends the lease while the register works.
4. **Sending**: the register must report SENDING *before* writing the first byte. This is the point after which the outcome cannot be known if the register disappears.
5. **Complete** (PRINTED) or **fail**. Fail with `not_sent` (could not connect) goes back to PENDING with exponential backoff (cap 30 s) until max attempts, then FAILED. Fail with `send_unknown`, or any failure once SENDING was reported, becomes UNCERTAIN.
6. **Lease sweeper**: an expired CLAIMED lease returns to PENDING (nothing was sent). An expired SENDING lease becomes UNCERTAIN. Only the lease holder can heartbeat, mark sending, complete or fail.
7. **UNCERTAIN is terminal for automation.** It is never claimed again. A manager (role check done by the API using existing restaurant roles) either confirms "it printed" or authorizes a reprint with a reason: the original becomes SUPERSEDED and a new job is enqueued. Both write audit events with actor and reason, and should also write the existing `recordAudit` entry (`receipt.reprinted`).

## Relation to the on-device queue
The on-device queue stays as the offline buffer. Online, a register mirrors jobs to the server and only the claim holder prints. Offline, it prints through its own queue to printers it can reach directly; on reconnect the same keys are submitted and dedupe. Jobs printed offline are reported with PRINTED so another register does not repeat them. A job whose state cannot be reconciled (device died offline) is shown as UNCERTAIN.

## Open items (owner / later work)
- API endpoints, auth, tenant isolation tests, rate limits, realtime notification of UNCERTAIN jobs to managers.
- Clock skew: leases use server time only.
- Two registers reaching the same network printer directly while offline cannot be coordinated; document as an operational rule or require one print host per printer.
- Retention of PrintJobEvent.
- The migration is a draft and has not been reviewed against the live schema checks (`test:schema-compatibility`).
