import { PRINT_JOB_STATE, PRINT_JOB_ACTIVE_STATES, PRINTER_STATUS_NEEDS_PERSON } from "./constants.js";
import { buildJobKey, buildReprintKey } from "./jobKey.js";

export function printRetryDelayMs(attempts = 1, { baseMs = 1000, maxMs = 30000 } = {}) {
  return Math.min(maxMs, baseMs * 2 ** Math.min(10, Math.max(0, Number(attempts || 1) - 1)));
}

// Persistent per-printer print queue. Ordering: jobs for one printer print strictly in
// creation order (seq); a job waiting to retry blocks later jobs for that printer so tickets
// never come out of order. Different printers proceed independently.
export function createPrintQueue({
  store, drivers = {}, now = () => Date.now(), maxAttempts = 5,
  backoff = {}, audit = async () => {}, onChange = () => {},
  // Decides who may authorize a reprint. Denies by default: the caller must supply the rule.
  authorizeReprint = async () => false
} = {}) {
  if (!store) throw new Error("Print queue needs a store.");
  let seq = 0;
  let seeded = false;
  const running = new Set();

  async function seed() {
    if (seeded) return;
    for (const job of await store.getAll()) seq = Math.max(seq, job.seq || 0);
    seeded = true;
  }

  async function save(job) { job.updatedAt = now(); await store.put(job); onChange(job); return job; }

  async function enqueue({ orderId, kind, revision = 1, printerId, payload, meta = {} }) {
    await seed();
    const key = buildJobKey({ orderId, kind, revision, printerId });
    const existing = await store.get(key);
    if (existing) return { job: existing, duplicate: true };
    const job = {
      key, orderId, kind, revision, printerId, payload, meta, seq: ++seq,
      state: PRINT_JOB_STATE.QUEUED, attempts: 0, nextAttemptAt: 0, lastError: null,
      isReprint: false, createdAt: now(), updatedAt: now()
    };
    await save(job);
    return { job, duplicate: false };
  }

  // Explicit reprint: requires an actor and reason; always creates a new audited job.
  async function reprint({ orderId, kind, revision = 1, printerId, payload, actorId, actorRole = null, reason, meta = {} }) {
    await seed();
    if (!actorId || !reason) throw new Error("A reprint needs an actor and a reason.");
    if (!(await authorizeReprint({ actorId, actorRole, kind, orderId }))) throw new Error("Not authorized to reprint.");
    const baseKey = buildJobKey({ orderId, kind, revision, printerId });
    const count = (await store.getAll()).filter((j) => j.reprintOf === baseKey).length;
    const key = buildReprintKey(baseKey, count + 1);
    const job = {
      key, orderId, kind, revision, printerId, payload, meta, seq: ++seq,
      state: PRINT_JOB_STATE.QUEUED, attempts: 0, nextAttemptAt: 0, lastError: null,
      isReprint: true, reprintOf: baseKey, reprintBy: actorId, reprintReason: reason,
      createdAt: now(), updatedAt: now()
    };
    await save(job);
    await audit({ action: "print.reprint_requested", key, reprintOf: baseKey, actorId, reason });
    return { job, duplicate: false };
  }

  // Crash recovery: a job left PRINTING by a dead process may or may not have reached paper.
  // It is NOT retried: it becomes UNCERTAIN and waits for a manager.
  async function recover() {
    await seed();
    let recovered = 0;
    for (const job of await store.getAll()) {
      if (job.state === PRINT_JOB_STATE.PRINTING) {
        job.state = PRINT_JOB_STATE.UNCERTAIN;
        job.uncertainReason = "interrupted_while_printing";
        await save(job);
        await audit({ action: "print.marked_uncertain", key: job.key, reason: job.uncertainReason });
        recovered += 1;
      }
    }
    return recovered;
  }

  async function processPrinter(printerId) {
    const driver = drivers[printerId];
    if (!driver || running.has(printerId)) return { printed: 0 };
    running.add(printerId);
    let printed = 0;
    try {
      for (;;) {
        const jobs = (await store.getAll())
          .filter((j) => j.printerId === printerId && PRINT_JOB_ACTIVE_STATES.includes(j.state))
          .sort((a, b) => a.seq - b.seq);
        const job = jobs[0];
        if (!job) break;
        if (job.nextAttemptAt > now()) break; // head-of-line waits; preserves order
        job.state = PRINT_JOB_STATE.PRINTING;
        job.attempts += 1;
        await save(job);
        try {
          await driver.print({ jobId: job.key, kind: job.kind, printerId, payload: job.payload, isReprint: job.isReprint });
          job.state = PRINT_JOB_STATE.PRINTED;
          job.lastError = null;
          job.printedAt = now();
          await save(job);
          printed += 1;
          await audit({ action: "print.printed", key: job.key, attempts: job.attempts });
        } catch (error) {
          job.lastError = String(error?.message || error).slice(0, 300);
          if (error?.uncertain) {
            job.state = PRINT_JOB_STATE.UNCERTAIN;
            job.uncertainReason = "send_outcome_unknown";
            await save(job);
            await audit({ action: "print.marked_uncertain", key: job.key, reason: job.uncertainReason, error: job.lastError });
            continue; // later tickets for this printer proceed; this one waits for a manager
          }
          const permanent = error?.retryable === false;
          const needsPerson = PRINTER_STATUS_NEEDS_PERSON.includes(error?.status);
          if (permanent || job.attempts >= maxAttempts) {
            job.state = PRINT_JOB_STATE.FAILED;
            await save(job);
            await audit({ action: "print.failed", key: job.key, attempts: job.attempts, error: job.lastError });
            // a failed head job must not silently block the printer forever: the next job proceeds
            continue;
          }
          job.state = PRINT_JOB_STATE.RETRY_WAIT;
          job.nextAttemptAt = now() + printRetryDelayMs(job.attempts, backoff) * (needsPerson ? 2 : 1);
          await save(job);
          break;
        }
      }
    } finally {
      running.delete(printerId);
    }
    return { printed };
  }

  async function processAll() {
    await seed();
    const ids = new Set((await store.getAll()).filter((j) => PRINT_JOB_ACTIVE_STATES.includes(j.state)).map((j) => j.printerId));
    let printed = 0;
    for (const id of ids) printed += (await processPrinter(id)).printed;
    return { printed };
  }

  // Manager action on a FAILED job: put it back in the queue, audited.
  async function retryFailed(key, { actorId } = {}) {
    const job = await store.get(key);
    if (!job || job.state !== PRINT_JOB_STATE.FAILED) throw new Error("Only a failed job can be retried.");
    if (!actorId) throw new Error("Retrying a failed job needs an actor.");
    job.state = PRINT_JOB_STATE.QUEUED; job.attempts = 0; job.nextAttemptAt = 0;
    await save(job);
    await audit({ action: "print.retry_requested", key, actorId });
    return job;
  }

  // Manager resolves an UNCERTAIN job. outcome "printed": the ticket is on paper. outcome "reprint":
  // it is not; an audited reprint job is created and the original is SUPERSEDED.
  async function resolveUncertain(key, { actorId, actorRole = null, reason, outcome } = {}) {
    const job = await store.get(key);
    if (!job || job.state !== PRINT_JOB_STATE.UNCERTAIN) throw new Error("Only an uncertain job can be resolved.");
    if (!actorId || !reason) throw new Error("Resolving an uncertain job needs an actor and a reason.");
    if (!(await authorizeReprint({ actorId, actorRole, kind: job.kind, orderId: job.orderId }))) throw new Error("Not authorized to resolve this job.");
    if (outcome === "printed") {
      job.state = PRINT_JOB_STATE.PRINTED;
      job.resolution = { outcome, actorId, reason, at: now() };
      await save(job);
      await audit({ action: "print.uncertain_confirmed_printed", key, actorId, reason });
      return { job, reprint: null };
    }
    if (outcome !== "reprint") throw new Error("Outcome must be printed or reprint.");
    job.state = PRINT_JOB_STATE.SUPERSEDED;
    job.resolution = { outcome, actorId, reason, at: now() };
    await save(job);
    await audit({ action: "print.uncertain_superseded", key, actorId, reason });
    const { job: next } = await reprint({ orderId: job.orderId, kind: job.kind, revision: job.revision, printerId: job.printerId, payload: job.payload, actorId, actorRole, reason, meta: { supersedes: key } });
    return { job, reprint: next };
  }

  async function cancel(key, { actorId } = {}) {
    const job = await store.get(key);
    if (!job || !PRINT_JOB_ACTIVE_STATES.includes(job.state) && job.state !== PRINT_JOB_STATE.FAILED) throw new Error("Job cannot be cancelled.");
    job.state = PRINT_JOB_STATE.CANCELLED;
    await save(job);
    await audit({ action: "print.cancelled", key, actorId });
    return job;
  }

  return { enqueue, reprint, resolveUncertain, recover, processPrinter, processAll, retryFailed, cancel, list: () => store.getAll() };
}
