import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  PRINT_JOB_STATE as S, buildDriversFromConfig, createMemoryPrintStore, createPrintQueue, dispatchPrint,
  escposFromText, readPrintingConfig
} from "../apps/shared/printing/index.js";

const settings = {
  settingsJson: { printing: {
    printers: [
      { id: "rcpt", type: "escpos-network", host: "192.168.1.50" },
      { id: "kit", type: "escpos-network", host: "192.168.1.51" },
      { id: "bar", type: "escpos-network", host: "192.168.1.52" },
      { id: "web", type: "browser" }
    ],
    routing: { receiptPrinterId: "rcpt", kitchenPrinterId: "kit", stations: { bar: { printerId: "bar", categoryIds: ["drinks"] } } }
  } }
};

function setup({ fail = null } = {}) {
  const sent = [];
  const tcpTransport = { send: async (host, port, bytes) => { if (fail) throw fail; sent.push({ host, port, bytes }); }, probe: async () => true };
  const drivers = buildDriversFromConfig(settings.settingsJson.printing.printers, { tcpTransport, browserPrint: async () => {} });
  const queue = createPrintQueue({ store: createMemoryPrintStore(), drivers, authorizeReprint: async ({ actorRole }) => actorRole === "RESTAURANT_MANAGER" });
  return { sent, drivers, queue };
}
const base = (o) => ({ settings, order: { id: "o1", orderNumber: 7 }, kind: "receipt", ticketText: "Total 5.00\nThanks", ...o });

test("flag off or no routing keeps browser print behaviour", async () => {
  const { queue, drivers, sent } = setup();
  assert.deepEqual(await dispatchPrint(base({ enabled: false, queue, drivers })), { handled: false, reason: "flag_off" });
  assert.equal((await dispatchPrint(base({ enabled: true, queue, drivers, settings: { settingsJson: {} } }))).reason, "no_routing");
  assert.equal(sent.length, 0);
  assert.equal((await queue.list()).length, 0);
});

test("receipt goes to the Ethernet receipt printer as ESC/POS bytes on port 9100", async () => {
  const { queue, drivers, sent } = setup();
  const r = await dispatchPrint(base({ enabled: true, queue, drivers }));
  assert.equal(r.handled, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].host, "192.168.1.50");
  assert.equal(sent[0].port, 9100);
  assert.deepEqual(sent[0].bytes.slice(0, 2), [0x1b, 0x40]);
  // double tap does not print twice
  const again = await dispatchPrint(base({ enabled: true, queue, drivers }));
  assert.equal(again.jobs[0].duplicate, true);
  assert.equal(sent.length, 1);
});

test("split kitchen ticket needs a renderer, otherwise the browser path is kept", async () => {
  const { queue, drivers, sent } = setup();
  const items = [{ name: "Cola", categoryId: "drinks" }, { name: "Burger", categoryId: "mains" }];
  const args = base({ enabled: true, queue, drivers, kind: "kitchen", items });
  assert.equal((await dispatchPrint(args)).reason, "split_needs_renderer");
  const r = await dispatchPrint({ ...args, renderTicket: (its) => its.map((i) => i.name).join("\n") });
  assert.equal(r.handled, true);
  assert.deepEqual(sent.map((s) => s.host).sort(), ["192.168.1.51", "192.168.1.52"]);
});

test("browser printer target is left to window.print", async () => {
  const { queue, drivers } = setup();
  const cfg = structuredClone(settings);
  cfg.settingsJson.printing.routing.receiptPrinterId = "web";
  assert.equal((await dispatchPrint(base({ enabled: true, queue, drivers, settings: cfg }))).reason, "browser_or_unknown_printer");
});

test("timeout after send is UNCERTAIN, not retried, and needs a manager to resolve", async () => {
  const { queue, drivers } = setup({ fail: Object.assign(new Error("timeout"), { phase: "write" }) });
  await dispatchPrint(base({ enabled: true, queue, drivers }));
  await queue.processAll();
  const [job] = await queue.list();
  assert.equal(job.state, S.UNCERTAIN);
  assert.equal(job.attempts, 1);
});

test("connect failure retries; reprint at register needs an authorized role", async () => {
  const { queue, drivers } = setup({ fail: Object.assign(new Error("down"), { phase: "connect" }) });
  await dispatchPrint(base({ enabled: true, queue, drivers }));
  assert.equal((await queue.list())[0].state, S.RETRY_WAIT);
  await assert.rejects(() => dispatchPrint(base({ enabled: true, queue, drivers, isReprint: true, actor: { id: "c1", role: "CASHIER" }, reason: "r" })), /Not authorized/);
  const ok = await dispatchPrint(base({ enabled: true, queue, drivers, isReprint: true, actor: { id: "m1", role: "RESTAURANT_MANAGER" }, reason: "r" }));
  assert.equal(ok.handled, true);
});

test("ESC/POS encoder is pure and safe", () => {
  const b = escposFromText("Café\r\nA", { cut: true });
  assert.deepEqual(b.slice(0, 5), [0x1b, 0x40, 0x1b, 0x74, 0]);
  assert.ok(b.includes(0x3f)); // é replaced
  assert.deepEqual(b.slice(-4), [0x1d, 0x56, 0x42, 0x00]);
  assert.ok(b.every((n) => Number.isInteger(n) && n >= 0 && n <= 255));
  assert.equal(escposFromText("x", { cut: false }).includes(0x1d), false);
  assert.equal(readPrintingConfig({}), null);
});

test("POS integration is guarded by the flag and keeps the browser print path", () => {
  const app = readFileSync("apps/web/src/App.jsx", "utf8");
  assert.ok(app.includes("if (printQueueEnabled)"));
  assert.ok(app.includes("else window.setTimeout(() => window.print(), 150);"));
  const runtime = readFileSync("apps/web/src/shared/printQueueRuntime.js", "utf8");
  assert.ok(runtime.includes("isPrinterQueueEnabled(import.meta.env)"));
  const plugin = readFileSync("apps/mobile/pos/android/app/src/main/java/com/loohar/pos/printing/EscposTcpPlugin.java", "utf8");
  assert.ok(plugin.includes('call.getInt("port", 9100)'));
  assert.ok(!/password|credential|token/i.test(plugin.replace(/No credentials[^\n]*|no credentials[^\n]*/g, "")));
});

test("the register message follows the real job state", async () => {
  const { printOutcomeMessage } = await import("../apps/shared/printing/dispatch.js");
  assert.equal(printOutcomeMessage([{ state: "PRINTED" }]).ok, true);
  for (const state of ["QUEUED", "RETRY_WAIT", "FAILED", "UNCERTAIN", undefined]) assert.equal(printOutcomeMessage([{ state }]).ok, false);
});
