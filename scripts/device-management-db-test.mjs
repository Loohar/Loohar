// Runs the device services against a real PostgreSQL. Local throwaway database only; refuses any non-local host.
// Usage: DEVICE_TEST_DATABASE_URL=postgresql://user@127.0.0.1:PORT/db DEVICE_TEST_PRISMA_CLIENT=/path/to/generated/client node --test scripts/device-management-db-test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const url = process.env.DEVICE_TEST_DATABASE_URL;
const clientPath = process.env.DEVICE_TEST_PRISMA_CLIENT;
const skip = !url || !clientPath ? "set DEVICE_TEST_DATABASE_URL and DEVICE_TEST_PRISMA_CLIENT" : (/^postgres(ql)?:\/\/[^@]*@?(127\.0\.0\.1|localhost)[:/]/.test(url) ? false : "refusing a non-local database");

test("device services against a local PostgreSQL", { skip }, async () => {
  const { PrismaClient } = createRequire(import.meta.url)(clientPath);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const { createEnrolmentCode, redeemEnrolmentCode, authenticateDeviceCredential, rotateDeviceCredential, revokeDeviceCredentials } = await import("../apps/api/src/services/deviceCredentialService.js");
  const { recordHeartbeat, restaurantDeviceDashboard, sweepConnectivityAlerts, assignDevice } = await import("../apps/api/src/services/deviceFleetService.js");
  const { requestCommand, decideCommand, pendingCommandsForDevice, acknowledgeCommand } = await import("../apps/api/src/services/deviceCommandService.js");
  const audit = async () => {};
  const tag = Date.now().toString(36);
  try {
    const mk = (n) => db.restaurant.create({ data: { name: `Dev ${n} ${tag}`, slug: `dev-${n}-${tag}` } });
    const [ra, rb] = [await mk("a"), await mk("b")];
    const da = await db.posDevice.create({ data: { restaurantId: ra.id, name: "A front", status: "ACTIVE" } });
    const dbb = await db.posDevice.create({ data: { restaurantId: rb.id, name: "B front", status: "ACTIVE" } });

    // enrolment: single use, tenant bound
    const { code } = await createEnrolmentCode({ restaurantId: ra.id, deviceId: da.id, actorUserId: "u1", db, audit });
    await assert.rejects(() => createEnrolmentCode({ restaurantId: rb.id, deviceId: da.id, actorUserId: "u1", db, audit }), { code: "DEVICE_NOT_FOUND" });
    const results = await Promise.allSettled([redeemEnrolmentCode({ code, db, audit }), redeemEnrolmentCode({ code, db, audit })]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const issued = results.find((r) => r.status === "fulfilled").value;
    const stored = await db.posDeviceCredential.findMany({ where: { deviceId: da.id } });
    assert.equal(stored.length, 1);
    assert.ok(!issued.credential.includes(stored[0].secretHash));

    // heartbeat through the credential, then dashboard shows only restaurant A
    const auth = await authenticateDeviceCredential({ token: issued.credential, db });
    assert.equal(auth.restaurantId, ra.id);
    await recordHeartbeat({ restaurantId: auth.restaurantId, deviceId: auth.deviceId, body: { appVersion: "1.0.0", batteryPercent: 77, printerStatus: "ok" }, db });
    const dash = await restaurantDeviceDashboard({ restaurantId: ra.id, db });
    assert.deepEqual(dash.devices.map((d) => d.id), [da.id]);
    assert.equal(dash.devices[0].connectivity, "online");
    assert.equal(dash.devices[0].batteryPercent, 77);

    // rotation: old credential refused; one active credential enforced by the partial unique index
    const rotated = await rotateDeviceCredential({ auth, db, audit });
    assert.equal(await authenticateDeviceCredential({ token: issued.credential, db }), null);
    assert.ok(await authenticateDeviceCredential({ token: rotated.credential, db }));
    await assert.rejects(() => db.posDeviceCredential.create({ data: { restaurantId: ra.id, deviceId: da.id, secretHash: "x" } }));

    // alerts: once only, then recovery
    const later = Date.now() + 10 * 60_000;
    const first = await sweepConnectivityAlerts({ restaurantId: ra.id, now: later, db, audit });
    const second = await sweepConnectivityAlerts({ restaurantId: ra.id, now: later, db, audit });
    assert.deepEqual([first.length, second.length], [1, 0]);
    await recordHeartbeat({ restaurantId: ra.id, deviceId: da.id, body: {}, db });
    assert.deepEqual((await sweepConnectivityAlerts({ restaurantId: ra.id, db, audit })).map((n) => n.kind), ["device.recovered"]);

    // assignment cannot reach across tenants
    await assert.rejects(() => assignDevice({ restaurantId: ra.id, deviceId: dbb.id, actorUserId: "u1", body: { stationName: "X" }, db, audit }), { code: "DEVICE_NOT_FOUND" });

    // commands: tenant isolation, two-person approval, replay refusal
    const env = { DEVICE_COMMANDS_ENABLED: "true", DEVICE_COMMAND_SIGNING_KEY: "k".repeat(40) };
    await assert.rejects(() => requestCommand({ restaurantId: ra.id, deviceId: dbb.id, actorUserId: "u1", input: { commandType: "refresh_config", idempotencyKey: `k${tag}`.padEnd(20, "0"), reason: "cross tenant attempt" }, db, audit, env }), { code: "DEVICE_NOT_FOUND" });
    const { command } = await requestCommand({ restaurantId: ra.id, deviceId: da.id, actorUserId: "u1", input: { commandType: "lock_screen", idempotencyKey: `l${tag}`.padEnd(20, "0"), reason: "unattended terminal" }, db, audit, env });
    assert.equal(command.status, "PENDING_APPROVAL");
    await assert.rejects(() => decideCommand({ restaurantId: ra.id, commandId: command.id, actorUserId: "u1", approve: true, db, audit, env }), { code: "SELF_APPROVAL_FORBIDDEN" });
    await assert.rejects(() => decideCommand({ restaurantId: rb.id, commandId: command.id, actorUserId: "u2", approve: true, db, audit, env }), { code: "COMMAND_NOT_FOUND" });
    await decideCommand({ restaurantId: ra.id, commandId: command.id, actorUserId: "u2", approve: true, db, audit, env });
    assert.equal((await pendingCommandsForDevice({ restaurantId: rb.id, deviceId: da.id, db, env })).length, 0);
    assert.equal((await pendingCommandsForDevice({ restaurantId: ra.id, deviceId: da.id, db, env })).length, 1);
    await acknowledgeCommand({ restaurantId: ra.id, deviceId: da.id, commandId: command.id, result: "ok", db, audit });
    await assert.rejects(() => acknowledgeCommand({ restaurantId: ra.id, deviceId: da.id, commandId: command.id, result: "ok", db, audit }), { code: "COMMAND_NOT_ACKNOWLEDGEABLE" });
    await revokeDeviceCredentials({ restaurantId: ra.id, deviceId: da.id, actorUserId: "u1", reason: "end of test cleanup", db, audit });
    assert.equal(await authenticateDeviceCredential({ token: rotated.credential, db }), null);
  } finally {
    await db.$disconnect();
  }
});
