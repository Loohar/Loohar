import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PRINT_JOB_STATE as S, PRINT_TICKET_KIND as K, PRINTER_STATUS, buildJobKey, createMemoryPrintStore,
  createIndexedDbPrintStore, createPrintQueue, createMockDriver, createSunmiInnerDriver,
  createEscposNetworkDriver, createBrowserPrintDriver, PrintDriverError, routePrintJob,
  printRetryDelayMs, isPrinterQueueEnabled, assertPrinterDriver
} from "../apps/shared/printing/index.js";

function clock(start = 1000) { let t = start; const f = () => t; f.advance = (ms) => { t += ms; }; return f; }
const transient = () => new PrintDriverError("jam", { retryable: true });

test("feature flag defaults off", () => {
  assert.equal(isPrinterQueueEnabled({}), false);
  assert.equal(isPrinterQueueEnabled(undefined), false);
  assert.equal(isPrinterQueueEnabled({ VITE_PRINTER_QUEUE_ENABLED: "false" }), false);
  assert.equal(isPrinterQueueEnabled({ VITE_PRINTER_QUEUE_ENABLED: "true" }), true);
});

test("job key is order + kind + revision and validates input", () => {
  assert.equal(buildJobKey({ orderId: "o1", kind: K.KITCHEN, revision: 2 }), "o1:kitchen:2");
  assert.throws(() => buildJobKey({ kind: K.KITCHEN }));
  assert.throws(() => buildJobKey({ orderId: "o", kind: "bogus" }));
  assert.throws(() => buildJobKey({ orderId: "o", kind: K.RECEIPT, revision: 0 }));
});

test("duplicate enqueue is prevented, new revision is allowed", async () => {
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: {} });
  const a = await q.enqueue({ orderId: "o1", kind: K.KITCHEN, printerId: "k", payload: { text: "x" } });
  const b = await q.enqueue({ orderId: "o1", kind: K.KITCHEN, printerId: "k", payload: { text: "x" } });
  const c = await q.enqueue({ orderId: "o1", kind: K.KITCHEN, revision: 2, printerId: "k", payload: { text: "y" } });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(c.duplicate, false);
  assert.equal((await q.list()).length, 2);
});

test("a printed job is never printed twice automatically", async () => {
  const driver = createMockDriver({ id: "r" });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { r: driver } });
  await q.enqueue({ orderId: "o1", kind: K.RECEIPT, printerId: "r", payload: { text: "t" } });
  await q.processAll();
  await q.enqueue({ orderId: "o1", kind: K.RECEIPT, printerId: "r", payload: { text: "t" } });
  await q.processAll();
  assert.equal(driver.printed.length, 1);
});

test("reprint is explicit, audited, and needs actor and reason", async () => {
  const audits = [];
  const driver = createMockDriver({ id: "r" });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { r: driver }, audit: async (e) => audits.push(e), authorizeReprint: async ({ actorRole }) => actorRole !== "CASHIER" });
  const base = { orderId: "o1", kind: K.RECEIPT, printerId: "r", payload: { text: "t" } };
  await q.enqueue(base);
  await assert.rejects(() => q.reprint({ ...base }));
  await assert.rejects(() => q.reprint({ ...base, actorId: "u1", actorRole: "RESTAURANT_MANAGER" }));
  await assert.rejects(() => q.reprint({ ...base, actorId: "u2", actorRole: "CASHIER", reason: "x" }), /Not authorized/);
  const one = await q.reprint({ ...base, actorId: "u1", actorRole: "RESTAURANT_MANAGER", reason: "paper jam" });
  const two = await q.reprint({ ...base, actorId: "u1", actorRole: "RESTAURANT_MANAGER", reason: "customer asked" });
  assert.notEqual(one.job.key, two.job.key);
  assert.equal(one.job.isReprint, true);
  await q.processAll();
  assert.equal(driver.printed.length, 3);
  assert.equal(audits.filter((a) => a.action === "print.reprint_requested").length, 2);
  assert.equal(driver.printed.filter((j) => j.isReprint).length, 2);
});

test("retry with backoff then success", async () => {
  const now = clock();
  const driver = createMockDriver({ id: "r", script: [transient(), transient()] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { r: driver }, now });
  const { job } = await q.enqueue({ orderId: "o", kind: K.RECEIPT, printerId: "r", payload: {} });
  await q.processPrinter("r");
  let cur = (await q.list())[0];
  assert.equal(cur.state, S.RETRY_WAIT);
  assert.equal(cur.nextAttemptAt, 1000 + 1000);
  await q.processPrinter("r"); // too early: no attempt
  assert.equal(driver.attempts.length, 1);
  now.advance(1000);
  await q.processPrinter("r");
  cur = (await q.list())[0];
  assert.equal(cur.nextAttemptAt, 2000 + 2000);
  now.advance(2000);
  await q.processPrinter("r");
  cur = (await q.list())[0];
  assert.equal(cur.state, S.PRINTED);
  assert.equal(cur.attempts, 3);
  assert.equal(job.key, cur.key);
});

test("backoff delay grows and is capped", () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => printRetryDelayMs(n)), [1000, 2000, 4000, 8000]);
  assert.equal(printRetryDelayMs(50), 30000);
});

test("retry exhaustion marks FAILED, audits, and does not block later jobs", async () => {
  const now = clock();
  const audits = [];
  const driver = createMockDriver({ id: "r", script: [transient(), transient(), transient()] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { r: driver }, now, maxAttempts: 3, audit: async (e) => audits.push(e) });
  await q.enqueue({ orderId: "a", kind: K.RECEIPT, printerId: "r", payload: {} });
  await q.enqueue({ orderId: "b", kind: K.RECEIPT, printerId: "r", payload: {} });
  for (let i = 0; i < 3; i++) { await q.processPrinter("r"); now.advance(60000); }
  await q.processPrinter("r");
  const jobs = Object.fromEntries((await q.list()).map((j) => [j.orderId, j]));
  assert.equal(jobs.a.state, S.FAILED);
  assert.equal(jobs.a.attempts, 3);
  assert.equal(jobs.b.state, S.PRINTED);
  assert.ok(audits.some((a) => a.action === "print.failed" && a.key === "a:receipt:1@r"));
  // manager retry
  await assert.rejects(() => q.retryFailed("a:receipt:1@r"));
  await q.retryFailed("a:receipt:1@r", { actorId: "m1" });
  await q.processPrinter("r");
  assert.equal((await q.list()).find((j) => j.orderId === "a").state, S.PRINTED);
});

test("permanent driver error fails immediately", async () => {
  const driver = createMockDriver({ id: "r", script: [new PrintDriverError("no bridge", { retryable: false })] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { r: driver } });
  await q.enqueue({ orderId: "a", kind: K.RECEIPT, printerId: "r", payload: {} });
  await q.processPrinter("r");
  assert.equal((await q.list())[0].state, S.FAILED);
  assert.equal(driver.attempts.length, 1);
});

test("ordering is preserved per printer while head job waits to retry", async () => {
  const now = clock();
  const driver = createMockDriver({ id: "k", script: [transient()] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { k: driver }, now });
  await q.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: {} });
  await q.enqueue({ orderId: "2", kind: K.KITCHEN, printerId: "k", payload: {} });
  await q.processPrinter("k");
  assert.equal(driver.printed.length, 0); // 2 must not jump ahead of 1
  now.advance(1000);
  await q.processPrinter("k");
  assert.deepEqual(driver.printed.map((j) => j.jobId), ["1:kitchen:1@k", "2:kitchen:1@k"]);
});

test("printers are independent: one offline printer does not block another", async () => {
  const bad = createMockDriver({ id: "k", script: [transient()] });
  const good = createMockDriver({ id: "r" });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { k: bad, r: good } });
  await q.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: {} });
  await q.enqueue({ orderId: "1", kind: K.RECEIPT, printerId: "r", payload: {} });
  await q.processAll();
  assert.equal(good.printed.length, 1);
  assert.equal(bad.printed.length, 0);
});

test("crash/restart recovery: queued jobs resume, interrupted job becomes UNCERTAIN and is not retried", async () => {
  const store = createMemoryPrintStore();
  const q1 = createPrintQueue({ store, drivers: {} }); // no driver: jobs stay queued (offline)
  await q1.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: {} });
  await q1.enqueue({ orderId: "2", kind: K.KITCHEN, printerId: "k", payload: {} });
  // simulate crash mid-print of job 1
  const j = await store.get("1:kitchen:1@k");
  j.state = S.PRINTING; j.attempts = 1; await store.put(j);
  // restart: fresh queue over the same store
  const driver = createMockDriver({ id: "k" });
  const audits = [];
  const q2 = createPrintQueue({ store, drivers: { k: driver }, audit: async (e) => audits.push(e) });
  assert.equal(await q2.recover(), 1);
  await q2.processAll();
  assert.deepEqual(driver.printed.map((p) => p.jobId), ["2:kitchen:1@k"]); // 1 is NOT blindly retried
  assert.equal((await store.get("1:kitchen:1@k")).state, S.UNCERTAIN);
  assert.ok(audits.some((a) => a.action === "print.marked_uncertain"));
  const n = await q2.enqueue({ orderId: "3", kind: K.KITCHEN, printerId: "k", payload: {} });
  assert.ok(n.job.seq > 2);
  assert.equal((await q2.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: {} })).duplicate, true);
  await q2.processAll();
  assert.equal((await store.get("1:kitchen:1@k")).state, S.UNCERTAIN); // still waiting for a manager
});

test("uncertain send (timeout after bytes sent) is never retried automatically", async () => {
  const now = clock();
  const driver = createMockDriver({ id: "n", script: [new PrintDriverError("timeout after write", { uncertain: true })] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { n: driver }, now });
  await q.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "n", payload: {} });
  for (let i = 0; i < 5; i++) { await q.processAll(); now.advance(120000); }
  assert.equal(driver.attempts.length, 1);
  const job = (await q.list())[0];
  assert.equal(job.state, S.UNCERTAIN);
  assert.equal(job.uncertainReason, "send_outcome_unknown");
});

test("manager resolves UNCERTAIN: confirm printed, or authorized reprint supersedes", async () => {
  const audits = [];
  const driver = createMockDriver({ id: "n", script: [new PrintDriverError("x", { uncertain: true }), new PrintDriverError("y", { uncertain: true })] });
  const q = createPrintQueue({ store: createMemoryPrintStore(), drivers: { n: driver }, audit: async (e) => audits.push(e), authorizeReprint: async ({ actorRole }) => actorRole === "RESTAURANT_MANAGER" });
  await q.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "n", payload: { text: "t" } });
  await q.enqueue({ orderId: "2", kind: K.KITCHEN, printerId: "n", payload: { text: "t" } });
  await q.processAll();
  const key1 = "1:kitchen:1@n", key2 = "2:kitchen:1@n";
  await assert.rejects(() => q.resolveUncertain(key1, { actorId: "c", actorRole: "CASHIER", reason: "r", outcome: "reprint" }), /Not authorized/);
  await assert.rejects(() => q.resolveUncertain(key1, { actorId: "m", actorRole: "RESTAURANT_MANAGER", outcome: "reprint" }));
  const ok = await q.resolveUncertain(key1, { actorId: "m", actorRole: "RESTAURANT_MANAGER", reason: "ticket not on paper", outcome: "printed" });
  assert.equal(ok.job.state, S.PRINTED);
  const res = await q.resolveUncertain(key2, { actorId: "m", actorRole: "RESTAURANT_MANAGER", reason: "nothing came out", outcome: "reprint" });
  assert.equal(res.job.state, S.SUPERSEDED);
  assert.equal(res.reprint.isReprint, true);
  assert.equal(res.reprint.reprintBy, "m");
  await q.processAll();
  assert.equal(driver.printed.length, 1); // only the authorized reprint reached paper
  assert.ok(audits.some((a) => a.action === "print.uncertain_superseded"));
  await assert.rejects(() => q.resolveUncertain(key1, { actorId: "m", actorRole: "RESTAURANT_MANAGER", reason: "r", outcome: "printed" }));
});

test("network driver: connect failure is safe to retry, write failure is uncertain", async () => {
  const mk = (phase) => createEscposNetworkDriver({ id: "n", host: "h", transport: { send: async () => { throw Object.assign(new Error("e"), { phase }); } } });
  await assert.rejects(() => mk("connect").print({ payload: { escposBytes: [1] } }), (e) => e.retryable === true && e.uncertain === false);
  await assert.rejects(() => mk("write").print({ payload: { escposBytes: [1] } }), (e) => e.retryable === false && e.uncertain === true);
  await assert.rejects(() => mk(undefined).print({ payload: { escposBytes: [1] } }), (e) => e.uncertain === true);
});

test("offline then reconnect: jobs wait, then print in order", async () => {
  const store = createMemoryPrintStore();
  const driver = createMockDriver({ id: "r" });
  driver.setStatus(PRINTER_STATUS.OFFLINE);
  const offline = new PrintDriverError("offline", { retryable: true });
  const now = clock();
  const scripted = createMockDriver({ id: "r", script: [offline, offline] });
  const q = createPrintQueue({ store, drivers: { r: scripted }, now });
  await q.enqueue({ orderId: "1", kind: K.RECEIPT, printerId: "r", payload: {} });
  await q.processAll();
  now.advance(5000);
  await q.processAll(); // reconnect trigger
  now.advance(5000);
  await q.processAll();
  assert.equal(scripted.printed.length, 1);
});

test("routing: receipts go to receipt printer, kitchen splits by category and order type, fallback works", () => {
  const config = {
    receiptPrinterId: "rcpt", kitchenPrinterId: "kit", fallbackPrinterId: "fb",
    stations: {
      bar: { printerId: "bar", categoryIds: ["drinks"] },
      delivery: { printerId: "pack", orderTypes: ["DELIVERY"] }
    }
  };
  const items = [{ name: "Cola", categoryId: "drinks" }, { name: "Burger", categoryId: "mains" }];
  assert.deepEqual(routePrintJob({ config, kind: K.RECEIPT }).map((r) => r.printerId), ["rcpt"]);
  assert.deepEqual(routePrintJob({ config, kind: K.GUEST }).map((r) => r.printerId), ["rcpt"]);
  const split = routePrintJob({ config, kind: K.KITCHEN, orderType: "DINE_IN", items });
  assert.deepEqual(split.map((r) => [r.printerId, r.items.map((i) => i.name)]), [["bar", ["Cola"]], ["kit", ["Burger"]]]);
  const del = routePrintJob({ config, kind: K.KITCHEN, orderType: "DELIVERY", items: [items[1]] });
  assert.deepEqual(del.map((r) => r.printerId), ["pack"]);
  // fallback when kitchen printer is down
  const fb = routePrintJob({ config, kind: K.KITCHEN, orderType: "DINE_IN", items, availability: { kit: false } });
  assert.deepEqual(fb.map((r) => [r.printerId, r.fellBack]), [["bar", false], ["fb", true]]);
  // everything down: nothing routed
  assert.deepEqual(routePrintJob({ config, kind: K.RECEIPT, availability: { rcpt: false, fb: false } }), []);
  // empty items: whole ticket to kitchen
  assert.deepEqual(routePrintJob({ config, kind: K.KITCHEN, items: [] }).map((r) => r.printerId), ["kit"]);
});

test("routing: per-location configuration", () => {
  const config = { locations: { L1: { receiptPrinterId: "a" }, L2: { receiptPrinterId: "b" } } };
  assert.equal(routePrintJob({ config, locationId: "L1", kind: K.RECEIPT })[0].printerId, "a");
  assert.equal(routePrintJob({ config, locationId: "L2", kind: K.RECEIPT })[0].printerId, "b");
  assert.deepEqual(routePrintJob({ config, locationId: "L9", kind: K.RECEIPT }), []);
});

test("driver adapters honor the contract using injected bridges", async () => {
  const calls = [];
  const sunmi = createSunmiInnerDriver({ id: "s", bridge: { getStatus: async () => "READY", printText: async (t) => calls.push(["text", t]), printBytes: async () => {} } });
  await sunmi.print({ payload: { text: "hi" } });
  assert.deepEqual(calls, [["text", "hi"]]);
  const paper = createSunmiInnerDriver({ id: "s", bridge: { getStatus: async () => "OUT_OF_PAPER", printText: async () => {} } });
  await assert.rejects(() => paper.print({ payload: { text: "x" } }), (e) => e.status === PRINTER_STATUS.OUT_OF_PAPER);
  const nobridge = createSunmiInnerDriver({ id: "s" });
  await assert.rejects(() => nobridge.print({ payload: {} }), (e) => e.retryable === false);
  assert.equal(await nobridge.getStatus(), PRINTER_STATUS.UNKNOWN);

  const sent = [];
  const net = createEscposNetworkDriver({ id: "n", host: "10.0.0.5", transport: { send: async (h, p, b) => sent.push([h, p, b]), probe: async () => true } });
  assert.equal(await net.getStatus(), PRINTER_STATUS.READY);
  await net.print({ payload: { escposBytes: [1, 2] } });
  assert.deepEqual(sent, [["10.0.0.5", 9100, [1, 2]]]);
  await assert.rejects(() => net.print({ payload: {} }), (e) => e.retryable === false);

  let printed = 0;
  const br = createBrowserPrintDriver({ printFn: async () => { printed += 1; } });
  assert.equal((await br.print({ payload: {} })).unconfirmed, true);
  assert.equal(printed, 1);
  assert.throws(() => assertPrinterDriver({ id: "x", type: "nope" }));
});

// Minimal IndexedDB fake covering only what the durable store uses.
function fakeIndexedDb(shared = new Map()) {
  return {
    open() {
      const req = {};
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        transaction() {
          const tx = {};
          const wrap = (fn) => { const r = {}; queueMicrotask(() => { r.result = fn(); r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); }); return r; };
          tx.objectStore = () => ({
            put: (v) => wrap(() => { shared.set(v.key, JSON.parse(JSON.stringify(v))); }),
            get: (k) => wrap(() => shared.get(k)),
            getAll: () => wrap(() => [...shared.values()]),
            delete: (k) => wrap(() => { shared.delete(k); })
          });
          return tx;
        }
      };
      queueMicrotask(() => { req.result = db; req.onupgradeneeded?.(); req.onsuccess?.(); });
      return req;
    }
  };
}

test("durable IndexedDB store: jobs survive a new store instance (restart)", async () => {
  const backing = new Map();
  const s1 = createIndexedDbPrintStore(fakeIndexedDb(backing));
  const q1 = createPrintQueue({ store: s1, drivers: {} });
  await q1.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: { text: "a" } });
  const s2 = createIndexedDbPrintStore(fakeIndexedDb(backing));
  const driver = createMockDriver({ id: "k" });
  const q2 = createPrintQueue({ store: s2, drivers: { k: driver } });
  assert.equal((await q2.enqueue({ orderId: "1", kind: K.KITCHEN, printerId: "k", payload: {} })).duplicate, true);
  await q2.processAll();
  assert.equal(driver.printed.length, 1);
  assert.equal((await s2.get("1:kitchen:1@k")).state, S.PRINTED);
  await s2.delete("1:kitchen:1@k");
  assert.equal(await s2.get("1:kitchen:1@k"), null);
  await assert.rejects(() => createIndexedDbPrintStore(null).getAll());
});
