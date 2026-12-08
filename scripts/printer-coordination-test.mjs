import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SERVER_JOB_STATE as S, claimNext, completeJob, enqueueServerJob, expireLeases, failJob,
  heartbeat, markSending, resolveUncertainServer
} from "../apps/shared/printing/coordination.js";

function world() {
  let id = 0, seq = 0; const jobs = [];
  const ids = { nextId: () => `j${++id}`, nextSeq: () => ++seq };
  const put = (j) => { const i = jobs.findIndex((x) => x.id === j.id); if (i >= 0) jobs[i] = j; else jobs.push(j); return j; };
  const add = (key, now = 0, printerId = "p1") => put(enqueueServerJob(jobs, { restaurantId: "r", printerId, idempotencyKey: key, orderId: key, kind: "kitchen" }, { now, ...ids }).job);
  return { jobs, put, add, ids };
}

test("enqueue is idempotent per restaurant and key", () => {
  const w = world();
  const a = w.add("k1");
  const again = enqueueServerJob(w.jobs, { restaurantId: "r", printerId: "p1", idempotencyKey: "k1", orderId: "k1", kind: "kitchen" }, { now: 5, ...w.ids });
  assert.equal(again.duplicate, true);
  assert.equal(again.job.id, a.id);
  const other = enqueueServerJob(w.jobs, { restaurantId: "r2", printerId: "p1", idempotencyKey: "k1", orderId: "k1", kind: "kitchen" }, { now: 5, ...w.ids });
  assert.equal(other.duplicate, false);
});

test("two registers cannot both claim: one job in flight per printer, strict order", () => {
  const w = world(); w.add("a"); w.add("b");
  const c1 = claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 100 });
  w.put(c1.job);
  assert.equal(c1.job.orderId, "a");
  assert.equal(claimNext(w.jobs, { printerId: "p1", deviceId: "regB", now: 101 }).reason, "printer_busy");
  const done = completeJob(c1.job, { deviceId: "regA", now: 102 }); w.put(done.job);
  const c2 = claimNext(w.jobs, { printerId: "p1", deviceId: "regB", now: 103 });
  assert.equal(c2.job.orderId, "b");
  assert.equal(c2.job.claimedByDeviceId, "regB");
});

test("different printers are claimed independently", () => {
  const w = world(); w.add("a", 0, "p1"); w.add("b", 0, "p2");
  w.put(claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 1 }).job);
  assert.equal(claimNext(w.jobs, { printerId: "p2", deviceId: "regB", now: 1 }).job.orderId, "b");
});

test("lease expiry before sending requeues safely; expiry while sending becomes UNCERTAIN", () => {
  const w = world(); w.add("a");
  w.put(claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 0, leaseMs: 10 }).job);
  let r = expireLeases(w.jobs, 11); r.changed.forEach(w.put);
  assert.equal(w.jobs[0].state, S.PENDING);
  assert.equal(r.events[0].type, "LEASE_EXPIRED_REQUEUED");
  // claim again, start sending, then the register vanishes
  const c = claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 20, leaseMs: 10 }); w.put(c.job);
  w.put(markSending(c.job, { deviceId: "regA", now: 21, leaseMs: 10 }).job);
  r = expireLeases(w.jobs, 40); r.changed.forEach(w.put);
  assert.equal(w.jobs[0].state, S.UNCERTAIN);
  assert.equal(w.jobs[0].uncertainReason, "lease_expired_while_sending");
  // never claimed again automatically
  assert.equal(claimNext(w.jobs, { printerId: "p1", deviceId: "regB", now: 10_000 }).reason, "empty");
});

test("only the lease holder can mark sending or heartbeat; others are rejected", () => {
  const w = world(); w.add("a");
  const c = claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 0, leaseMs: 100 }); w.put(c.job);
  assert.equal(markSending(c.job, { deviceId: "regB", now: 1 }).error, "not_owner_or_expired");
  assert.equal(markSending(c.job, { deviceId: "regA", now: 200 }).error, "not_owner_or_expired");
  assert.ok(heartbeat(c.job, { deviceId: "regA", now: 50 }).job.leaseExpiresAt > 100);
  assert.equal(completeJob(c.job, { deviceId: "regB", now: 2 }).error, "not_owner");
});

test("failure before send retries with backoff; exhaustion fails; failure after send is UNCERTAIN", () => {
  const w = world(); w.add("a");
  let c = claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 0 }); w.put(c.job);
  let f = failJob(c.job, { deviceId: "regA", now: 1, outcome: "not_sent", maxAttempts: 2 }); w.put(f.job);
  assert.equal(f.job.state, S.PENDING);
  assert.equal(claimNext(w.jobs, { printerId: "p1", deviceId: "regB", now: 2 }).reason, "backoff");
  c = claimNext(w.jobs, { printerId: "p1", deviceId: "regB", now: 1002 }); w.put(c.job);
  f = failJob(c.job, { deviceId: "regB", now: 1003, outcome: "not_sent", maxAttempts: 2 });
  assert.equal(f.job.state, S.FAILED);
  const w2 = world(); w2.add("x");
  c = claimNext(w2.jobs, { printerId: "p1", deviceId: "regA", now: 0 });
  const s = markSending(c.job, { deviceId: "regA", now: 1 });
  f = failJob(s.job, { deviceId: "regA", now: 2, outcome: "send_unknown", error: "timeout" });
  assert.equal(f.job.state, S.UNCERTAIN);
  // even if the client claims "not_sent" after SENDING began, it is treated as uncertain
  f = failJob(s.job, { deviceId: "regA", now: 2, outcome: undefined });
  assert.equal(f.job.state, S.UNCERTAIN);
});

test("authorized reprint of an uncertain job: reason, actor, audit events, original superseded", () => {
  const w = world(); w.add("a");
  const c = claimNext(w.jobs, { printerId: "p1", deviceId: "regA", now: 0 });
  const unc = failJob(markSending(c.job, { deviceId: "regA", now: 1 }).job, { deviceId: "regA", now: 2, outcome: "send_unknown" }).job;
  const args = { actorId: "m1", reason: "no paper out", outcome: "reprint", now: 3, newId: w.ids.nextId, newSeq: w.ids.nextSeq };
  assert.equal(resolveUncertainServer(unc, { ...args, authorized: false }).error, "not_authorized");
  assert.equal(resolveUncertainServer(unc, { ...args, authorized: true, reason: "" }).error, "actor_and_reason_required");
  assert.equal(resolveUncertainServer({ ...unc, state: S.PRINTED }, { ...args, authorized: true }).error, "not_uncertain");
  const r = resolveUncertainServer(unc, { ...args, authorized: true });
  assert.equal(r.job.state, S.SUPERSEDED);
  assert.equal(r.reprint.state, S.PENDING);
  assert.equal(r.reprint.isReprint, true);
  assert.equal(r.reprint.reprintOfId, unc.id);
  assert.equal(r.reprint.reprintBy, "m1");
  assert.deepEqual(r.events.map((e) => e.type), ["UNCERTAIN_SUPERSEDED", "REPRINT_ENQUEUED"]);
  const printed = resolveUncertainServer(unc, { ...args, authorized: true, outcome: "printed" });
  assert.equal(printed.job.state, S.PRINTED);
  assert.equal(printed.reprint, null);
});
