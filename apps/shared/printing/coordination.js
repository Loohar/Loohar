// Multi-register print coordination: pure functions describing the SERVER side print job table and
// claim protocol (see docs/operations/PRINT_COORDINATION_DESIGN.md). No I/O: the API layer would run
// these inside a database transaction (SELECT ... FOR UPDATE on the printer's jobs) and persist the
// returned jobs and events. Nothing here is wired to any database or endpoint yet.
import { PRINT_JOB_STATE } from "./constants.js";

export const SERVER_JOB_STATE = Object.freeze({
  PENDING: "PENDING",
  CLAIMED: "CLAIMED", // a register holds the lease but has not started sending bytes
  SENDING: "SENDING", // the register reported it began sending; the outcome is no longer knowable if it vanishes
  PRINTED: "PRINTED",
  FAILED: "FAILED",
  UNCERTAIN: PRINT_JOB_STATE.UNCERTAIN,
  SUPERSEDED: PRINT_JOB_STATE.SUPERSEDED,
  CANCELLED: PRINT_JOB_STATE.CANCELLED
});
const S = SERVER_JOB_STATE;
export const DEFAULT_LEASE_MS = 30_000;

const event = (job, type, at, extra = {}) => ({ jobId: job.id, restaurantId: job.restaurantId, type, at, ...extra });

// Idempotent on (restaurantId, idempotencyKey).
export function enqueueServerJob(jobs, input, { now, nextId, nextSeq }) {
  const existing = jobs.find((j) => j.restaurantId === input.restaurantId && j.idempotencyKey === input.idempotencyKey);
  if (existing) return { job: existing, duplicate: true, events: [] };
  const job = {
    id: nextId(), restaurantId: input.restaurantId, locationId: input.locationId ?? null, printerId: input.printerId,
    idempotencyKey: input.idempotencyKey, orderId: input.orderId, kind: input.kind, revision: input.revision ?? 1,
    payload: input.payload ?? null, state: S.PENDING, seq: nextSeq(), attempts: 0, nextAttemptAt: 0,
    claimedByDeviceId: null, leaseExpiresAt: null, sendStartedAt: null, printedAt: null,
    uncertainReason: null, lastError: null, isReprint: false, reprintOfId: null, reprintReason: null, reprintBy: null,
    resolution: null, createdAt: now, updatedAt: now
  };
  return { job, duplicate: false, events: [event(job, "ENQUEUED", now)] };
}

// Turns expired leases into safe outcomes. CLAIMED (nothing sent) returns to PENDING.
// SENDING (bytes may be on the wire) becomes UNCERTAIN: never retried automatically.
export function expireLeases(jobs, now) {
  const changed = []; const events = [];
  for (const j of jobs) {
    if (j.leaseExpiresAt == null || j.leaseExpiresAt > now) continue;
    if (j.state === S.CLAIMED) {
      changed.push({ ...j, state: S.PENDING, claimedByDeviceId: null, leaseExpiresAt: null, updatedAt: now });
      events.push(event(j, "LEASE_EXPIRED_REQUEUED", now, { deviceId: j.claimedByDeviceId }));
    } else if (j.state === S.SENDING) {
      changed.push({ ...j, state: S.UNCERTAIN, uncertainReason: "lease_expired_while_sending", leaseExpiresAt: null, updatedAt: now });
      events.push(event(j, "MARKED_UNCERTAIN", now, { deviceId: j.claimedByDeviceId, reason: "lease_expired_while_sending" }));
    }
  }
  return { changed, events };
}

// One job in flight per printer, strict order by seq. A PENDING job waiting for backoff blocks later ones.
export function claimNext(jobs, { printerId, deviceId, now, leaseMs = DEFAULT_LEASE_MS }) {
  const forPrinter = jobs.filter((j) => j.printerId === printerId);
  if (forPrinter.some((j) => (j.state === S.CLAIMED || j.state === S.SENDING) && (j.leaseExpiresAt ?? Infinity) > now)) return { job: null, reason: "printer_busy" };
  const head = forPrinter.filter((j) => j.state === S.PENDING).sort((a, b) => a.seq - b.seq)[0];
  if (!head) return { job: null, reason: "empty" };
  if (head.nextAttemptAt > now) return { job: null, reason: "backoff" };
  const job = { ...head, state: S.CLAIMED, attempts: head.attempts + 1, claimedByDeviceId: deviceId, leaseExpiresAt: now + leaseMs, updatedAt: now };
  return { job, events: [event(job, "CLAIMED", now, { deviceId })] };
}

function ownedBy(job, deviceId, now) {
  return job && job.claimedByDeviceId === deviceId && (job.leaseExpiresAt ?? 0) > now;
}

export function heartbeat(job, { deviceId, now, leaseMs = DEFAULT_LEASE_MS }) {
  if (!ownedBy(job, deviceId, now) || ![S.CLAIMED, S.SENDING].includes(job.state)) return { error: "not_owner_or_expired" };
  return { job: { ...job, leaseExpiresAt: now + leaseMs, updatedAt: now }, events: [] };
}

// The register must call this BEFORE it writes the first byte.
export function markSending(job, { deviceId, now, leaseMs = DEFAULT_LEASE_MS }) {
  if (!ownedBy(job, deviceId, now) || job.state !== S.CLAIMED) return { error: "not_owner_or_expired" };
  const next = { ...job, state: S.SENDING, sendStartedAt: now, leaseExpiresAt: now + leaseMs, updatedAt: now };
  return { job: next, events: [event(next, "SENDING", now, { deviceId })] };
}

export function completeJob(job, { deviceId, now }) {
  if (job?.claimedByDeviceId !== deviceId || ![S.CLAIMED, S.SENDING].includes(job.state)) return { error: "not_owner" };
  // A late completion after the lease expired is still accepted if the job is still ours (state not changed by expireLeases).
  const next = { ...job, state: S.PRINTED, printedAt: now, leaseExpiresAt: null, lastError: null, updatedAt: now };
  return { job: next, events: [event(next, "PRINTED", now, { deviceId })] };
}

// outcome: "not_sent" (failed before any byte: safe retry), "send_unknown" (failed or timed out after send began).
export function failJob(job, { deviceId, now, outcome, error = null, maxAttempts = 5, backoffMs = 1000 }) {
  if (job?.claimedByDeviceId !== deviceId || ![S.CLAIMED, S.SENDING].includes(job.state)) return { error: "not_owner" };
  const base = { ...job, claimedByDeviceId: null, leaseExpiresAt: null, lastError: error ? String(error).slice(0, 300) : null, updatedAt: now };
  if (outcome === "send_unknown" || job.state === S.SENDING && outcome !== "not_sent") {
    const next = { ...base, state: S.UNCERTAIN, uncertainReason: "send_outcome_unknown" };
    return { job: next, events: [event(next, "MARKED_UNCERTAIN", now, { deviceId, reason: next.uncertainReason })] };
  }
  if (job.attempts >= maxAttempts) {
    const next = { ...base, state: S.FAILED };
    return { job: next, events: [event(next, "FAILED", now, { deviceId, attempts: job.attempts })] };
  }
  const next = { ...base, state: S.PENDING, nextAttemptAt: now + Math.min(30_000, backoffMs * 2 ** Math.max(0, job.attempts - 1)) };
  return { job: next, events: [event(next, "RETRY_SCHEDULED", now, { deviceId, attempts: job.attempts })] };
}

// UNCERTAIN jobs are resolved only by an authorized person with a reason; each step is an audit event.
export function resolveUncertainServer(job, { actorId, authorized, reason, outcome, now, newId, newSeq }) {
  if (!job || job.state !== S.UNCERTAIN) return { error: "not_uncertain" };
  if (!authorized) return { error: "not_authorized" };
  if (!actorId || !reason) return { error: "actor_and_reason_required" };
  if (outcome === "printed") {
    const next = { ...job, state: S.PRINTED, printedAt: now, resolution: { outcome, actorId, reason, at: now }, updatedAt: now };
    return { job: next, reprint: null, events: [event(next, "UNCERTAIN_CONFIRMED_PRINTED", now, { actorId, reason })] };
  }
  if (outcome !== "reprint") return { error: "bad_outcome" };
  const old = { ...job, state: S.SUPERSEDED, resolution: { outcome, actorId, reason, at: now }, updatedAt: now };
  const reprint = {
    ...job, id: newId(), seq: newSeq(), idempotencyKey: `${job.idempotencyKey}#reprint-${job.id}`, state: S.PENDING, attempts: 0,
    nextAttemptAt: 0, claimedByDeviceId: null, leaseExpiresAt: null, sendStartedAt: null, printedAt: null, uncertainReason: null,
    lastError: null, isReprint: true, reprintOfId: job.id, reprintReason: reason, reprintBy: actorId, resolution: null, createdAt: now, updatedAt: now
  };
  return { job: old, reprint, events: [event(old, "UNCERTAIN_SUPERSEDED", now, { actorId, reason }), event(reprint, "REPRINT_ENQUEUED", now, { actorId, reason, reprintOfId: job.id })] };
}
