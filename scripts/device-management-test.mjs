// Device management: connectivity rules, heartbeat telemetry, assignment, tenant isolation and the command record skeleton.
// Uses an in-memory store that applies every `where` the service sends, so a missing restaurantId filter shows up as a failure.
import test from "node:test";
import assert from "node:assert/strict";
import { CONNECTIVITY, connectivityState, evaluateConnectivityAlert, parseTelemetry } from "../apps/api/src/services/deviceConnectivity.js";
import { assignDevice, parseHeartbeat, recordHeartbeat, restaurantDeviceDashboard, sweepConnectivityAlerts } from "../apps/api/src/services/deviceFleetService.js";
import { DEFAULT_HEARTBEAT_SECONDS, deviceThresholds, heartbeatIntervalSeconds } from "../apps/api/src/services/deviceConnectivity.js";
import { EnvKeyProvider, KmsKeyProvider } from "../apps/api/src/services/deviceCommandKeyProvider.js";
import { authenticateDeviceCredential, createEnrolmentCode, parseCredential, redeemEnrolmentCode, revokeDeviceCredentials, rotateDeviceCredential } from "../apps/api/src/services/deviceCredentialService.js";
import { deviceAlertRecipients, noticeText, platformAlertAddress, runAlertCycle, schedulerEnabled, startDeviceAlertScheduler, stopDeviceAlertScheduler } from "../apps/api/src/services/deviceAlertScheduler.js";
import { matchPolicy } from "../apps/api/src/services/adminAccess.js";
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
function table(rows = [], defaults = {}) {
  let n = 0;
  return {
    rows,
    findMany: async ({ where } = {}) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    findFirst: async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r } : null; },
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
    create: async ({ data }) => { const r = { id: `cmd${++n}`.padEnd(12, "x") + Math.random().toString(36).slice(2, 12), createdAt: new Date(Date.UTC(2026, 11, 7, 12, 0, 0)), ...defaults, ...data }; rows.push(r); return { ...r }; }
  };
}
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const ago = (min) => new Date(NOW - min * 60_000);
function makeDb() {
  return {
    posDevice: table([
      { id: "dA1", restaurantId: "A", name: "Front", status: "ACTIVE", lastHeartbeatAt: ago(1), appVersion: "1.2.0" },
      { id: "dA2", restaurantId: "A", name: "Bar", status: "ACTIVE", lastHeartbeatAt: ago(4) },
      { id: "dA3", restaurantId: "A", name: "Old", status: "ACTIVE", lastHeartbeatAt: ago(60) },
      { id: "dA4", restaurantId: "A", name: "New", status: "ACTIVE" },
      { id: "dB1", restaurantId: "B", name: "Other tenant", status: "ACTIVE", lastHeartbeatAt: ago(1) }
    ]),
    restaurantLocation: table([{ id: "lA", restaurantId: "A" }, { id: "lB", restaurantId: "B" }]),
    posDeviceCommand: table([]),
    posDeviceCredential: table([], { status: "ACTIVE" }),
    posDeviceEnrolment: table([]),
    user: table([{ id: "uA", restaurantId: "A", role: "RESTAURANT_OWNER", status: "ACTIVE", email: "Owner@A.test" }, { id: "uB", restaurantId: "B", role: "RESTAURANT_OWNER", status: "ACTIVE", email: "owner@b.test" }]),
    restaurantStaff: table([{ id: "sA", restaurantId: "A", active: true, receivesDeviceAlerts: true, user: { email: "mgr@a.test", status: "ACTIVE" } }, { id: "sA2", restaurantId: "A", active: true, receivesDeviceAlerts: false, user: { email: "cashier@a.test", status: "ACTIVE" } }, { id: "sB", restaurantId: "B", active: true, receivesDeviceAlerts: true, user: { email: "mgr@b.test", status: "ACTIVE" } }])
  };
}
const noAudit = () => { const log = []; const fn = async (e) => { log.push(e); }; fn.log = log; return fn; };
const ENV = { DEVICE_COMMANDS_ENABLED: "true", DEVICE_COMMAND_SIGNING_KEY: "k".repeat(40) };

test("connectivity state is computed from heartbeat age", () => {
  const d = (over) => ({ status: "ACTIVE", ...over });
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(1) }), NOW), CONNECTIVITY.ONLINE);
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(4) }), NOW), CONNECTIVITY.STALE);
  assert.equal(connectivityState(d({ lastHeartbeatAt: ago(6) }), NOW), CONNECTIVITY.OFFLINE);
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
  const keys = new EnvKeyProvider(ENV);
  assert.ok(await verifyCommandSignature(a.command, keys));
  assert.equal(await verifyCommandSignature({ ...a.command, deviceId: "dB1" }, keys), false);
  assert.equal(await verifyCommandSignature({ ...a.command, restaurantId: "B" }, keys), false);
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
  const k = new EnvKeyProvider(ENV);
  assert.notEqual(await signCommand({ restaurantId: "A", deviceId: "d", commandType: "refresh_config", idempotencyKey: key("z"), expiresAt: NOW }, k), await signCommand({ restaurantId: "B", deviceId: "d", commandType: "refresh_config", idempotencyKey: key("z"), expiresAt: NOW }, k));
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

test("heartbeat defaults to 60 s, is configurable, warns after 3 missed and is critical after 5 minutes", () => {
  assert.equal(DEFAULT_HEARTBEAT_SECONDS, 60);
  assert.deepEqual(deviceThresholds({}), { onlineMs: 180_000, staleMs: 300_000 });
  assert.equal(heartbeatIntervalSeconds({ DEVICE_HEARTBEAT_INTERVAL_SECONDS: "30" }), 30);
  assert.equal(heartbeatIntervalSeconds({ DEVICE_HEARTBEAT_INTERVAL_SECONDS: "1" }), 60);
  assert.deepEqual(deviceThresholds({ DEVICE_HEARTBEAT_INTERVAL_SECONDS: "120" }), { onlineMs: 360_000, staleMs: 480_000 });
});

test("key provider: env is development only, KMS stub refuses", async () => {
  assert.equal(await new EnvKeyProvider({ ...ENV, NODE_ENV: "production" }).verify("p", "dev-1", "00"), false);
  await assert.rejects(() => new EnvKeyProvider({ ...ENV, NODE_ENV: "production" }).sign("p"), { code: "COMMAND_SIGNING_UNAVAILABLE" });
  await assert.rejects(() => new EnvKeyProvider({ ...ENV, APP_ENV: "staging" }).sign("p"), { code: "COMMAND_SIGNING_UNAVAILABLE" });
  await assert.rejects(() => new EnvKeyProvider({}).sign("p"), { code: "COMMAND_SIGNING_UNAVAILABLE" });
  await assert.rejects(() => new KmsKeyProvider().sign("p"), { code: "COMMAND_SIGNING_UNAVAILABLE" });
  const dev = new EnvKeyProvider(ENV);
  const { keyId, signature } = await dev.sign("payload");
  assert.equal(await dev.verify("payload", keyId, signature), true);
  assert.equal(await dev.verify("payload!", keyId, signature), false);
  assert.equal(await dev.verify("payload", "old-key", signature), false);
});

async function enrol(db, restaurantId = "A", deviceId = "dA1", now = NOW) {
  const { code } = await createEnrolmentCode({ restaurantId, deviceId, actorUserId: "u1", now, db, audit: noAudit() });
  return { code, issued: await redeemEnrolmentCode({ code, now, db, audit: noAudit() }) };
}

test("enrolment code: single use, expiring, tenant-bound, hash only stored", async () => {
  const db = makeDb();
  await assert.rejects(() => createEnrolmentCode({ restaurantId: "A", deviceId: "dB1", actorUserId: "u1", now: NOW, db, audit: noAudit() }), { code: "DEVICE_NOT_FOUND" });
  const { code, issued } = await enrol(db);
  assert.equal(issued.restaurantId, "A");
  assert.equal(issued.deviceId, "dA1");
  assert.ok(parseCredential(issued.credential));
  assert.ok(db.posDeviceEnrolment.rows.every((r) => r.codeHash && !JSON.stringify(r).includes(code.replace(/-/g, ""))));
  const stored = db.posDeviceCredential.rows[0];
  assert.ok(!issued.credential.includes(stored.secretHash) && !JSON.stringify(stored).includes(parseCredential(issued.credential).secret));
  await assert.rejects(() => redeemEnrolmentCode({ code, now: NOW, db, audit: noAudit() }), { code: "ENROLMENT_CODE_INVALID" });
  const second = await createEnrolmentCode({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", now: NOW, db, audit: noAudit() });
  await assert.rejects(() => redeemEnrolmentCode({ code: second.code, now: NOW + 16 * 60_000, db, audit: noAudit() }), { code: "ENROLMENT_CODE_INVALID" });
  await assert.rejects(() => redeemEnrolmentCode({ code: "AAAA-BBBB-CCCC", now: NOW, db, audit: noAudit() }), { code: "ENROLMENT_CODE_INVALID" });
});

test("a newer enrolment code cancels the older unused one; concurrent redemption yields one credential", async () => {
  const db = makeDb();
  const a = await createEnrolmentCode({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", now: NOW, db, audit: noAudit() });
  const b = await createEnrolmentCode({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", now: NOW, db, audit: noAudit() });
  await assert.rejects(() => redeemEnrolmentCode({ code: a.code, now: NOW, db, audit: noAudit() }), { code: "ENROLMENT_CODE_INVALID" });
  const results = await Promise.allSettled([redeemEnrolmentCode({ code: b.code, now: NOW, db, audit: noAudit() }), redeemEnrolmentCode({ code: b.code, now: NOW, db, audit: noAudit() })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(db.posDeviceCredential.rows.filter((r) => r.status === "ACTIVE").length, 1);
});

test("device credential authenticates its own device only; rotation and revocation replay refused", async () => {
  const db = makeDb();
  const { issued } = await enrol(db);
  assert.deepEqual(await authenticateDeviceCredential({ token: issued.credential, now: NOW, db }), { restaurantId: "A", deviceId: "dA1", credentialId: issued.credentialId });
  const tampered = issued.credential.slice(0, -2) + (issued.credential.endsWith("aa") ? "bb" : "aa");
  assert.equal(await authenticateDeviceCredential({ token: tampered, now: NOW, db }), null);
  assert.equal(await authenticateDeviceCredential({ token: "garbage", now: NOW, db }), null);
  const auth = await authenticateDeviceCredential({ token: issued.credential, now: NOW, db });
  const rotated = await rotateDeviceCredential({ auth, now: NOW, db, audit: noAudit() });
  assert.equal(await authenticateDeviceCredential({ token: issued.credential, now: NOW, db }), null, "old credential replay refused");
  await assert.rejects(() => rotateDeviceCredential({ auth, now: NOW, db, audit: noAudit() }), { code: "DEVICE_CREDENTIAL_INVALID" });
  assert.ok(await authenticateDeviceCredential({ token: rotated.credential, now: NOW, db }));
  await assert.rejects(() => revokeDeviceCredentials({ restaurantId: "B", deviceId: "dA1", actorUserId: "u9", reason: "attempt from other tenant", db, audit: noAudit() }), { code: "DEVICE_NOT_FOUND" });
  assert.ok(await authenticateDeviceCredential({ token: rotated.credential, now: NOW, db }));
  await revokeDeviceCredentials({ restaurantId: "A", deviceId: "dA1", actorUserId: "u1", reason: "Device was lost at the venue", db, audit: noAudit() });
  assert.equal(await authenticateDeviceCredential({ token: rotated.credential, now: NOW, db }), null);
});

test("a credential stops working when its device is revoked, and cannot cross tenants", async () => {
  const db = makeDb();
  const a = (await enrol(db, "A", "dA1")).issued;
  const b = (await enrol(db, "B", "dB1")).issued;
  assert.equal((await authenticateDeviceCredential({ token: b.credential, now: NOW, db })).restaurantId, "B");
  assert.equal((await authenticateDeviceCredential({ token: a.credential, now: NOW, db })).deviceId, "dA1");
  db.posDevice.rows.find((r) => r.id === "dA1").status = "REVOKED";
  assert.equal(await authenticateDeviceCredential({ token: a.credential, now: NOW, db }), null);
  // heartbeat through the credential writes only the device named by the credential
  const auth = await authenticateDeviceCredential({ token: b.credential, now: NOW, db });
  await recordHeartbeat({ restaurantId: auth.restaurantId, deviceId: auth.deviceId, body: { appVersion: "3.0.0", printerStatus: "ok" }, db });
  assert.equal(db.posDevice.rows.find((r) => r.id === "dB1").appVersion, "3.0.0");
  assert.equal(db.posDevice.rows.find((r) => r.id === "dA2").appVersion, undefined);
});

test("approved revoke_credentials command, once acknowledged, revokes credentials and the device; replayed ack refused", async () => {
  const db = makeDb();
  const { issued } = await enrol(db);
  const audit = noAudit();
  const { command } = await req(db, { audit, input: { commandType: "revoke_credentials", idempotencyKey: key("rc"), reason: "Device reported stolen today" } });
  await decideCommand({ restaurantId: "A", commandId: command.id, actorUserId: "u2", approve: true, now: NOW, db, audit, env: ENV });
  const offered = await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW, db, env: ENV });
  assert.equal(offered.length, 1);
  assert.equal(db.posDeviceCommand.rows[0].status, "DELIVERED");
  assert.equal((await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW, db, env: ENV })).length, 1, "offered again until acknowledged");
  await acknowledgeCommand({ restaurantId: "A", deviceId: "dA1", commandId: command.id, result: "ok", now: NOW, db, audit });
  assert.equal(await authenticateDeviceCredential({ token: issued.credential, now: NOW, db }), null);
  assert.equal(db.posDevice.rows.find((r) => r.id === "dA1").status, "REVOKED");
  await assert.rejects(() => acknowledgeCommand({ restaurantId: "A", deviceId: "dA1", commandId: command.id, result: "ok", now: NOW, db, audit }), { code: "COMMAND_NOT_ACKNOWLEDGEABLE" });
  assert.equal((await pendingCommandsForDevice({ restaurantId: "A", deviceId: "dA1", now: NOW, db, env: ENV })).length, 0);
});

test("admin policy: command routes are mapped, need devices permissions and step-up", () => {
  const post = matchPolicy("POST", "/devices/d1/commands");
  assert.equal(post.permission, "devices.manage");
  assert.equal(post.stepUp, true);
  assert.equal(matchPolicy("GET", "/devices/d1/commands").permission, "devices.read");
  const approve = matchPolicy("POST", "/device-commands/c1/approve");
  assert.equal(approve.permission, "devices.manage");
  assert.equal(approve.stepUp, true);
  assert.equal(matchPolicy("POST", "/device-commands/c1/run"), null);
});

test("alert recipients are the restaurant's owners and designated managers only", async () => {
  const db = makeDb();
  assert.deepEqual((await deviceAlertRecipients({ restaurantId: "A", db })).sort(), ["mgr@a.test", "owner@a.test"]);
  assert.deepEqual((await deviceAlertRecipients({ restaurantId: "B", db })).sort(), ["mgr@b.test", "owner@b.test"]);
});

test("alert cycle: notifies owners and managers once, recovery once, platform on restaurant-wide outage", async () => {
  const db = makeDb();
  const sent = [];
  const send = async (m) => { sent.push(m); };
  const env = {};
  // Restaurant B has one device only: warning/critical to B people, no platform notice (needs 2+ devices).
  db.posDevice.rows.find((r) => r.id === "dB1").lastHeartbeatAt = ago(30);
  // Restaurant C: two devices, both offline -> platform notice.
  db.posDevice.rows.push({ id: "dC1", restaurantId: "C", name: "C1", status: "ACTIVE", lastHeartbeatAt: ago(30) }, { id: "dC2", restaurantId: "C", name: "C2", status: "ACTIVE", lastHeartbeatAt: ago(40) });
  const one = await runAlertCycle({ now: NOW, db, env, send, sweep: (a) => sweepConnectivityAlerts({ ...a, audit: noAudit() }) });
  assert.ok(one.delivered.some((d) => d.to === "platform" && d.restaurantId === "C"));
  assert.ok(!one.delivered.some((d) => d.to === "platform" && d.restaurantId === "A"));
  const platform = sent.filter((m) => m.to === "contact@loohar.com");
  assert.equal(platform.length, 1);
  const toA = sent.filter((m) => ["owner@a.test", "mgr@a.test"].includes(m.to));
  assert.equal(toA.length, 4, "stale device and offline device, two recipients each");
  assert.ok(!sent.some((m) => m.to === "cashier@a.test"));
  assert.ok(!toA.some((m) => /Restaurant B|dB1/.test(JSON.stringify(m))));
  sent.length = 0;
  const again = await runAlertCycle({ now: NOW, db, env, send, sweep: (a) => sweepConnectivityAlerts({ ...a, audit: noAudit() }) });
  assert.equal(again.delivered.length, 0, "no repeat while the condition persists");
  db.posDevice.rows.find((r) => r.id === "dA3").lastHeartbeatAt = new Date(NOW);
  await runAlertCycle({ now: NOW, db, env, send, sweep: (a) => sweepConnectivityAlerts({ ...a, audit: noAudit() }) });
  assert.equal(sent.filter((m) => /back online/.test(m.subject)).length, 2);
});

test("two scheduler instances running at once notify exactly once", async () => {
  const db = makeDb();
  const sent = [];
  const run = () => runAlertCycle({ now: NOW, db, env: {}, send: async (m) => { sent.push(m); }, sweep: (a) => sweepConnectivityAlerts({ ...a, audit: noAudit() }) });
  await Promise.all([run(), run(), run()]);
  const perDevice = sent.filter((m) => m.to === "owner@a.test");
  assert.equal(perDevice.length, 2, "one stale and one offline notice for restaurant A, not tripled");
});

test("scheduler is off by default and platform address is configurable", () => {
  assert.equal(schedulerEnabled({}), false);
  assert.equal(schedulerEnabled({ DEVICE_ALERT_SCHEDULER_ENABLED: "true" }), true);
  assert.equal(startDeviceAlertScheduler({ env: {} }), null);
  assert.equal(platformAlertAddress({}), "contact@loohar.com");
  assert.equal(platformAlertAddress({ DEVICE_PLATFORM_ALERT_EMAIL: "ops@example.test" }), "ops@example.test");
  const t = startDeviceAlertScheduler({ env: { DEVICE_ALERT_SCHEDULER_ENABLED: "true" }, run: async () => {} });
  assert.ok(t);
  assert.equal(startDeviceAlertScheduler({ env: { DEVICE_ALERT_SCHEDULER_ENABLED: "true" } }), null, "a second start in one process is a no-op");
  stopDeviceAlertScheduler();
  assert.match(noticeText({ kind: "device.offline", level: "offline", name: "Front" }).subject, /Critical/);
});

test("device agent routes refuse requests without a valid credential and rate-limit heartbeats", async () => {
  const express = (await import("express")).default;
  const { default: agent } = await import("../apps/api/src/routes/deviceAgent.js");
  const app = express();
  app.use(express.json());
  app.use("/api/device", agent);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/device`;
    const hb = (headers = {}) => fetch(`${base}/heartbeat`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
    const none = await hb();
    assert.equal(none.status, 401);
    assert.equal((await none.json()).code, "DEVICE_CREDENTIAL_INVALID");
    assert.equal((await hb({ "x-loohar-device-credential": "ldc_garbage" })).status, 401);
    // an employee POS session header is not a device credential
    assert.equal((await hb({ "x-loohar-pos-session": "token", "x-loohar-device-id": "dA1" })).status, 401);
    assert.equal((await (await fetch(`${base}/commands`)).status), 401);
    assert.equal((await fetch(`${base}/commands/x/ack`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/enrol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "nope" }) })).status, 400);
    const statuses = [];
    for (let i = 0; i < 8; i++) statuses.push((await hb({ "x-loohar-device-credential": "ldc_ratelimit" })).status);
    assert.ok(statuses.includes(429), `expected a 429 in ${statuses}`);
  } finally { server.close(); }
});
