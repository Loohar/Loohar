// Device management: connectivity rules, heartbeat telemetry, assignment, tenant isolation and the command record skeleton.
// Uses an in-memory store that applies every `where` the service sends, so a missing restaurantId filter shows up as a failure.
import test from "node:test";
import assert from "node:assert/strict";
import { CONNECTIVITY, connectivityState, evaluateConnectivityAlert, parseTelemetry } from "../apps/api/src/services/deviceConnectivity.js";
import { assignDevice, parseHeartbeat, recordHeartbeat, restaurantDeviceDashboard, sweepConnectivityAlerts } from "../apps/api/src/services/deviceFleetService.js";
import { COMMAND_TYPES, acknowledgeCommand, decideCommand, expireCommands, pendingCommandsForDevice, requestCommand, signCommand, verifyCommandSignature } from "../apps/api/src/services/deviceCommandService.js";

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return cond.some((w) => matches(row, w));
    const v = row[key] === undefined ? null : row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("in" in cond) return cond.in.includes(v);
      if ("not" in cond) return v !== cond.not;
      if ("gt" in cond) return new Date(v) > new Date(cond.gt);
      if ("gte" in cond) return new Date(v) >= new Date(cond.gte);
      if ("lte" in cond) return new Date(v) <= new Date(cond.lte);
    }
    return v === cond;
  });
}
function table(rows = []) {
  let n = 0;
  return {
    rows,
    findMany: async ({ where } = {}) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    findFirst: async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r } : null; },
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
    create: async ({ data }) => { const r = { id: `cmd${++n}`, createdAt: new Date(Date.UTC(2026, 11, 7, 12, 0, 0)), ...data }; rows.push(r); return { ...r }; }
  };
}
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const ago = (min) => new Date(NOW - min * 60_000);
function makeDb() {
  return {
    posDevice: table([
      { id: "dA1", restaurantId: "A", name: "Front", status: "ACTIVE", lastHeartbeatAt: ago(1), appVersion: "1.2.0" },
      { id: "dA2", restaurantId: "A", name: "Bar", status: "ACTIVE", lastHeartbeatAt: ago(10) },
      { id: "dA3", restaurantId: "A", name: "Old", status: "ACTIVE", lastHeartbeatAt: ago(60) },
      { id: "dA4", restaurantId: "A", name: "New", status: "ACTIVE" },
      { id: "dB1", restaurantId: "B", name: "Other tenant", status: "ACTIVE", lastHeartbeatAt: ago(1) }
    ]),
    restaurantLocation: table([{ id: "lA", restaurantId: "A" }, { id: "lB", restaurantId: "B" }]),
    restaurantStaff: table([{ id: "sA", restaurantId: "A", active: true }, { id: "sB", restaurantId: "B", active: true }]),
    posDeviceCommand: table([])
  };
}
const noAudit = () => { const log = []; const fn = async (e) => { log.push(e); }; fn.log = log; return fn; };
const ENV = { DEVICE_COMMANDS_ENABLED: "true", DEVICE_COMMAND_SIGNING_KEY: "k".repeat(40) };

test("connectivity state is computed from heartbeat age", () => {
  const d = (over) => ({ status: "ACTIVE", ...over });
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(1) }), NOW), CONNECTIVITY.ONLINE);
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(10) }), NOW), CONNECTIVITY.STALE);
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(16) }), NOW), CONNECTIVITY.OFFLINE);
  assert.equal(connectivityState(d({}), NOW), CONNECTIVITY.NEVER_SEEN);
  assert.equal(connectivityState({ status: "REVOKED", lastHeartbeatAt: ago(1) }, NOW), CONNECTIVITY.INACTIVE);
});

test("alert rules: once per level, escalation once, recovery once, no repeat", () => {
  assert.deepEqual(evaluateConnectivityAlert({ state: "stale", lastNotified: null }), { action: "alert", level: "stale", next: "stale" });
  assert.equal(evaluateConnectivityAlert({ state: "stale", lastNotified: "stale" }).action, "none");
  assert.deepEqual(evaluateConnectivityAlert({ state: "offline", lastNotified: "stale" }), { action: "alert", level: "offline", next: "offline" });
  assert.equal(evaluateConnectivityAlert({ state: "offline", lastNotified: "offline" }).action, "none");
  assert.deepEqual(evaluateConnectivityAlert({ state: "offline", lastNotified: null }), { action: "alert", level: "offline", next: "offline" });
  assert.deepEqual(evaluateConnectivityAlert({ state: "online", lastNotified: "offline" }), { action: "recover", level: "offline", next: null });
  assert.equal(evaluateConnectivityAlert({ state: "online", lastNotified: null }).action, "none");
  assert.equal(evaluateConnectivityAlert({ state: "never_seen", lastNotified: null }).action, "none");
  assert.deepEqual(evaluateConnectivityAlert({ state: "inactive", lastNotified: "offline" }), { action: "none", level: null, next: null });
});

test("sweep alerts once, recovers once, and only touches the given restaurant", async () => {
  const db = makeDb();
  const audit = noAudit();
  const first = await sweepConnectivityAlerts({ restaurantId: "A", now: NOW, db, audit });
  assert.deepEqual(first.map((n) => n.kind).sort(), ["device.offline", "device.stale"]);
  assert.equal((await sweepConnectivityAlerts({ restaurantId: "A", now: NOW, db, audit })).length, 0);
  db.posDevice.rows.find((r) => r.id === "dA3").lastHeartbeatAt = new Date(NOW);
  const rec = await sweepConnectivityAlerts({ restaurantId: "A", now: NOW, db, audit });
  assert.deepEqual(rec.map((n) => n.kind), ["device.recovered"]);
  assert.ok(audit.log.every((e) => e.restaurantId === "A"));
  assert.equal(db.posDevice.rows.find((r) => r.id === "dB1").connectivityAlert, undefined);
});

test("heartbeat telemetry is validated and allowlisted", () => {
  assert.deepEqual(parseTelemetry({ batteryPercent: 80, batteryCharging: true, printerStatus: "PAPER_LOW", customerName: "x" }), { batteryPercent: 80, batteryCharging: true, printerStatus: "paper_low" });
  assert.throws(() => parseTelemetry({ batteryPercent: 101 }), /batteryPercent/);
  assert.throws(() => parseTelemetry({ printerStatus: "Receipt for John Smith" }), /printerStatus/);
  assert.throws(() => parseTelemetry({ batteryCharging: "yes" }), /batteryCharging/);
  const parsed = parseHeartbeat({ appVersion: "2.0.1", platform: "ios", batteryPercent: 5, note: "ignored" });
  assert.equal(parsed.note, undefined);
  assert.equal(parsed.batteryPercent, 5);
});

test("heartbeat writes only the authenticated device inside its restaurant", async () => {
  const db = makeDb();
  const out = await recordHeartbeat({ restaurantId: "A", deviceId: "dA2", body: { appVersion: "1.3.0", batteryPercent: 40 }, db });
  assert.equal(out.appVersion, "1.3.0");
  await assert.rejects(() => recordHeartbeat({ restaurantId: "A", deviceId: "dB1", body: { appVersion: "9.9.9" }, db }), { code: "DEVICE_NOT_ACTIVE" });
  assert.equal(db.posDevice.rows.find((r) => r.id === "dB1").appVersion, undefined);
});

test("dashboard shows only the caller's restaurant with server-side states", async () => {
  const dash = await restaurantDeviceDashboard({ restaurantId: "A", now: NOW, db: makeDb() });
  assert.equal(dash.total, 4);
  assert.ok(dash.devices.every((d) => d.restaurantId === "A"));
  assert.deepEqual(dash.summary, { online: 1, stale: 1, offline: 1, never_seen: 1, inactive: 0 });
  assert.equal(dash.devices.some((d) => "deviceFingerprintHash" in d || "registrationTokenHash" in d || "kioskExitPinHash" in d), false);
});

test("assignment validates location, employee and tag inside the restaurant and audits before/after", async () => {
  const db = makeDb();
  const audit = noAudit();
  const dev = await assignDevice({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", body: { locationId: "lA", stationName: "Bar 1", assignedStaffId: "sA", assetTag: "TAB-001" }, db, audit });
  assert.equal(dev.stationName, "Bar 1");
  assert.equal(audit.log[0].action, "device.assignment.updated");
  assert.equal(audit.log[0].metadata.after.assignedStaffId, "sA");
  await assert.rejects(() => assignDevice({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", body: { locationId: "lB" }, db, audit }), { code: "LOCATION_NOT_FOUND" });
  await assert.rejects(() => assignDevice({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", body: { assignedStaffId: "sB" }, db, audit }), { code: "STAFF_NOT_FOUND" });
  await assert.rejects(() => assignDevice({ restaurantId: "A", deviceId: "dB1", actorUserId: "u1", body: { stationName: "x" }, db, audit }), { code: "DEVICE_NOT_FOUND" });
  await assert.rejects(() => assignDevice({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", body: { assetTag: "!!" }, db, audit }), { code: "ASSET_TAG_INVALID" });
});

const key = (c) => `idem-${c}`.padEnd(20, "-") + c;
const req = (db, over = {}) => requestCommand({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", input: { commandType: "refresh_config", idempotencyKey: key("a"), reason: "Pick up new menu now" }, now: NOW, db, audit: over.audit || noAudit(), env: ENV, ...over });

test("commands: allowlist only, kill switch, signed, idempotent", async () => {
  assert.deepEqual([...COMMAND_TYPES].sort(), ["clear_print_queue", "lock_screen", "refresh_config", "restart_app", "revoke_credentials"]);
  const db = makeDb();
  await assert.rejects(() => req(db, { input: { commandType: "run_shell", idempotencyKey: key("a"), reason: "Pick up new menu now" } }), { code: "COMMAND_NOT_ALLOWED" });
  await assert.rejects(() => req(db, { input: { commandType: "refresh_config", idempotencyKey: key("a"), reason: "Pick up new menu now", params: { cmd: "ls" } } }), { code: "COMMAND_PARAMS_NOT_ALLOWED" });
  await assert.rejects(() => req(db, { env: { ...ENV, DEVICE_COMMANDS_KILL_SWITCH: "true" } }), { code: "COMMANDS_DISABLED" });
  await assert.rejects(() => req(db, { env: {} }), { code: "COMMANDS_DISABLED" });
  const a = await req(db);
  assert.equal(a.command.status, "PENDING");
  assert.ok(verifyCommandSignature(a.command, ENV));
  assert.equal(verifyCommandSignature({ ...a.command, deviceId: "dB1" }, ENV), false);
  const again = await req(db);
  assert.equal(again.replayed, true);
  assert.equal(db.posDeviceCommand.rows.length, 1);
  await assert.rejects(() => req(db, { input: { commandType: "clear_print_queue", idempotencyKey: key("a"), reason: "Pick up new menu now" } }), { code: "IDEMPOTENCY_KEY_REUSED" });
});

test("destructive commands need a different approver and expire", async () => {
  const db = makeDb();
  const audit = noAudit();
  const { command } = await req(db, { audit, input: { commandType: "lock_screen", idempotencyKey: key("b"), reason: "Terminal left unattended" } });
  assert.equal(command.status, "PENDING_APPROVAL");
  assert.equal((await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW, db, env: ENV })).length, 0);
  await assert.rejects(() => decideCommand({ restaurantId: "A", commandId: command.id, actorUserId: "u1", approve: true, now: NOW, db, audit, env: ENV }), { code: "SELF_APPROVAL_FORBIDDEN" });
  await assert.rejects(() => decideCommand({ restaurantId: "B", commandId: command.id, actorUserId: "u2", approve: true, now: NOW, db, audit, env: ENV }), { code: "COMMAND_NOT_FOUND" });
  await assert.rejects(() => decideCommand({ restaurantId: "A", commandId: command.id, actorUserId: "u2", approve: true, now: NOW + 3_600_000, db, audit, env: ENV }), { code: "COMMAND_EXPIRED" });
  await decideCommand({ restaurantId: "A", commandId: command.id, actorUserId: "u2", approve: true, now: NOW, db, audit, env: ENV });
  assert.equal((await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW, db, env: ENV })).length, 1);
  assert.equal((await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW + 3_600_000, db, env: ENV })).length, 0);
  assert.ok(audit.log.every((e) => e.metadata && e.entityType === "PosDeviceCommand"));
  assert.equal(await expireCommands({ now: NOW + 3_600_000, db }), 1);
});

test("acknowledgement is single-use, device-bound and tenant-bound", async () => {
  const db = makeDb();
  const audit = noAudit();
  const { command } = await req(db, { audit });
  await assert.rejects(() => acknowledgeCommand({ restaurantId: "A", deviceId: "dA2", commandId: command.id, result: "ok", now: NOW, db, audit }), { code: "COMMAND_NOT_ACKNOWLEDGEABLE" });
  await assert.rejects(() => acknowledgeCommand({ restaurantId: "B", deviceId: "dA1", commandId: command.id, result: "ok", now: NOW, db, audit }), { code: "COMMAND_NOT_ACKNOWLEDGEABLE" });
  await assert.rejects(() => acknowledgeCommand({ restaurantId: "A", deviceId: "dA1", commandId: command.id, result: "rm -rf", now: NOW, db, audit }), { code: "ACK_RESULT_INVALID" });
  assert.deepEqual(await acknowledgeCommand({ restaurantId: "A", deviceId: "dA1", commandId: command.id, result: "ok", now: NOW, db, audit }), { id: command.id, status: "ACKNOWLEDGED" });
  await assert.rejects(() => acknowledgeCommand({ restaurantId: "A", deviceId: "dA1", commandId: command.id, result: "ok", now: NOW, db, audit }), { code: "COMMAND_NOT_ACKNOWLEDGEABLE" });
});

test("tenant A cannot command or read tenant B devices", async () => {
  const db = makeDb();
  await assert.rejects(() => req(db, { deviceId: "dB1" }), { code: "DEVICE_NOT_FOUND" });
  assert.equal(db.posDeviceCommand.rows.length, 0);
  const dash = await restaurantDeviceDashboard({ restaurantId: "A", now: NOW, db });
  assert.ok(!dash.devices.some((d) => d.id === "dB1"));
  assert.equal(signCommand({ restaurantId: "A", deviceId: "d", commandType: "refresh_config", idempotencyKey: key("z"), expiresAt: NOW }, ENV) === signCommand({ restaurantId: "B", deviceId: "d", commandType: "refresh_config", idempotencyKey: key("z"), expiresAt: NOW }, ENV), false);
});

test("command rate limit per device", async () => {
  const db = makeDb();
  for (let i = 0; i < 20; i++) await req(db, { input: { commandType: "refresh_config", idempotencyKey: key(`r${i}`), reason: "Pick up new menu now" } });
  await assert.rejects(() => req(db, { input: { commandType: "refresh_config", idempotencyKey: key("r99"), reason: "Pick up new menu now" } }), { code: "COMMAND_RATE_LIMITED" });
});

import { assignmentPayload, connectivityLabel, lastSeenText } from "../apps/web/src/apps/restaurant/deviceModel.js";
test("restaurant screen model labels server state and cleans assignment input", () => {
  assert.equal(connectivityLabel("never_seen"), "Never connected");
  assert.equal(lastSeenText(null), "Never");
  assert.equal(lastSeenText(new Date(NOW - 5 * 60_000), NOW), "5 min ago");
  assert.deepEqual(assignmentPayload({ locationId: " ", stationName: " Bar ", assignedStaffId: "", assetTag: "T-1" }), { locationId: null, stationName: "Bar", assignedStaffId: null, assetTag: "T-1" });
});
