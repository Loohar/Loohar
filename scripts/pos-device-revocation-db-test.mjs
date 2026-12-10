// A revoked or suspended POS device must stay off until someone with device permission reactivates it, and
// nothing issued to it before may ever work again. Runs against a disposable database only.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL;
if (!databaseUrl) {
  console.log("SKIP pos-device-revocation-db-test: LOOHAR_TEST_DATABASE_URL is not set");
  process.exit(0);
}
const { hostname } = new URL(databaseUrl);
if (!["127.0.0.1", "localhost"].includes(hostname)) throw new Error("This test only runs against a local database.");

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = databaseUrl;
process.env.DIRECT_URL = databaseUrl;
// Throwaway signing values for this run only.
process.env.JWT_SECRET = randomBytes(48).toString("hex");
process.env.JWT_REFRESH_SECRET = randomBytes(48).toString("hex");

const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const express = require("express");
const jwt = require("jsonwebtoken");
const api = (path) => import(new URL(`../apps/api/src/${path}`, import.meta.url));
const { prisma } = await api("config/prisma.js");
const { createAuthSession } = await api("services/authSessionService.js");
const { signAccessToken, signPosOfflineConfigurationProof, verifyPosSessionToken } = await api("utils/tokens.js");
const { errorHandler } = await api("middleware/errorHandler.js");

const app = express();
// Each request gets its own client address, so the per-address rate limits do not interfere.
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api/restaurants", (await api("routes/pos.js")).default);
app.use(errorHandler);

const run = `rev${Date.now().toString(36)}`;
const PIN = "482173";
const REASON = "Terminal was found in the office";
let server;
let base;
let requests = 0;
const S = {};

async function call(method, path, { token, headers = {}, body } = {}) {
  requests += 1;
  const response = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.${(requests >> 16) & 255}.${(requests >> 8) & 255}.${requests & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30000)
  });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

async function makeUser(role, restaurantId, label) {
  const user = await prisma.user.create({
    data: { email: `${label}-${run}@example.test`, name: label, role, restaurantId, passwordHash: "x", mfaEnabled: true, passwordChangedAt: new Date() }
  });
  const staff = restaurantId ? await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } }) : null;
  const { session } = await createAuthSession({ user, req: { headers: {} }, mfaVerifiedAt: new Date() });
  return { ...user, token: signAccessToken(user, session), sessionId: session.id, staffId: staff?.id };
}

async function makeRestaurant(label) {
  const restaurant = await prisma.restaurant.create({
    data: { name: `${run} ${label}`, slug: `${run}-${label}`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT", locations: { create: [{ name: "Main" }, { name: "Patio" }] } },
    include: { locations: true }
  });
  const prefix = `/api/restaurants/${restaurant.id}/pos`;
  const owner = await makeUser("RESTAURANT_OWNER", restaurant.id, `owner-${label}`);
  const pinned = await call("PATCH", `${prefix}/pin`, { token: owner.token, body: { pin: PIN } });
  assert.ok(pinned.status < 300, pinned.text);
  return { id: restaurant.id, prefix, owner, locationId: restaurant.locations[0].id, otherLocationId: restaurant.locations[1].id };
}

let counter = 0;
// A working register: registered the way the web app does it and unlocked with a PIN.
async function makeRegister(shop = S.a) {
  const label = `till-${++counter}`;
  const fingerprint = `${run}-${label}`;
  const body = { name: label, deviceType: "MAIN_TERMINAL", locationId: shop.locationId, cardPaymentsEnabled: false, status: "ACTIVE" };
  const register = (overrides = {}, headerFingerprint = fingerprint) => call("POST", `${shop.prefix}/devices`, {
    token: shop.owner.token,
    headers: headerFingerprint === null ? {} : { "x-loohar-device-fingerprint": headerFingerprint },
    body: { ...body, ...overrides }
  });
  const registered = await register();
  assert.equal(registered.status, 201, registered.text);
  const device = registered.json.device;
  const deviceHeaders = { "x-loohar-device-id": device.id, "x-loohar-device-fingerprint": fingerprint };
  const unlock = async () => {
    const out = await call("POST", `${shop.prefix}/unlock`, { token: shop.owner.token, headers: deviceHeaders, body: { pin: PIN } });
    return { ...out, headers: { ...deviceHeaders, "x-loohar-pos-session": out.json.posSessionToken } };
  };
  const unlocked = await unlock();
  assert.equal(unlocked.status, 200, unlocked.text);
  // Any route behind requirePosSession shows whether a register session is still accepted.
  const use = (headers) => call("GET", `${shop.prefix}/shifts/current`, { token: shop.owner.token, headers });
  return {
    shop, device, fingerprint, register, unlock, use,
    session: unlocked.headers,
    oldSession: () => use(unlocked.headers),
    row: () => prisma.posDevice.findUnique({ where: { id: device.id } }),
    patch: (patchBody, token = shop.owner.token) => call("PATCH", `${shop.prefix}/devices/${device.id}`, { token, body: patchBody }),
    reactivate: (reactivateBody = { reason: REASON }, token = shop.owner.token) => call("POST", `${shop.prefix}/devices/${device.id}/reactivate`, { token, body: reactivateBody })
  };
}

async function assertSessionDead(till, label) {
  const out = await till.oldSession();
  assert.equal(out.status, 401, `${label}: the earlier register session must be refused, got ${out.status} ${out.text.slice(0, 160)}`);
}

const deviceCount = (restaurantId) => prisma.posDevice.count({ where: { restaurantId } });

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  S.a = await makeRestaurant("diner");
  S.b = await makeRestaurant("bakery");
  S.cashier = await makeUser("CASHIER", S.a.id, "cashier");
  S.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
});

after(async () => {
  server?.close();
  await prisma.$disconnect();
});

test("an active register keeps its session through re-registration and the web app's save", async () => {
  const till = await makeRegister();
  assert.equal((await till.oldSession()).status, 200);
  const again = await till.register();
  assert.equal(again.status, 201, again.text);
  assert.equal(again.json.device.id, till.device.id);
  assert.equal((await till.oldSession()).status, 200, "re-registration must not sign the register out");
  assert.equal((await till.patch({ name: "Front counter", status: "ACTIVE" })).status, 200);
  assert.equal((await till.oldSession()).status, 200, "saving an active register must not sign it out");
  assert.equal((await till.row()).revokedAt, null);
});

test("registering the same hardware again never brings a revoked register back", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  await assertSessionDead(till, "revoked");

  const again = await till.register();
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "POS_DEVICE_REVOKED");
  assert.equal((await till.row()).status, "REVOKED");
  assert.ok((await till.row()).revokedAt);
  await assertSessionDead(till, "after re-registration");
  assert.equal((await till.unlock()).status, 403, "a revoked register cannot be unlocked");
});

test("no variation of the registration request gets around a revocation", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  const before = await deviceCount(S.a.id);
  const attempts = {
    "status ACTIVE": () => till.register({ status: "ACTIVE" }),
    "status PENDING": () => till.register({ status: "PENDING" }),
    "status SUSPENDED": () => till.register({ status: "SUSPENDED" }),
    "status REVOKED": () => till.register({ status: "REVOKED" }),
    "no status": () => till.register({ status: undefined }),
    "kiosk device type": () => till.register({ deviceType: "POS_KIOSK" }),
    "kitchen display type": () => till.register({ deviceType: "KITCHEN_DISPLAY" }),
    "another location": () => till.register({ locationId: S.a.otherLocationId }),
    "new name and settings": () => till.register({ name: "Brand new till", settings: { internalDevelopment: true } }),
    "upper-case identifier": () => till.register({}, till.fingerprint.toUpperCase()),
    "padded identifier": () => till.register({}, `  ${till.fingerprint}  `),
    "identifier in the body": () => till.register({ fingerprint: `\t${till.fingerprint.toUpperCase()}\n` }, null)
  };
  for (const [label, attempt] of Object.entries(attempts)) {
    const out = await attempt();
    assert.equal(out.status, 409, `${label}: ${out.status} ${out.text.slice(0, 200)}`);
    assert.equal((await till.row()).status, "REVOKED", label);
  }
  assert.equal(await deviceCount(S.a.id), before, "no second row was created for the same hardware");
  await assertSessionDead(till, "after every variation");
});

test("no other device write turns a revoked register back on", async () => {
  const other = await makeRegister();
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);

  for (const status of ["ACTIVE", "PENDING", "SUSPENDED"]) {
    const patched = await till.patch({ status });
    assert.equal(patched.status, 409, `PATCH ${status}: ${patched.status} ${patched.text.slice(0, 200)}`);
  }
  const combined = await till.patch({ status: "ACTIVE", name: "x", deviceType: "POS_KIOSK", locationId: S.a.otherLocationId });
  assert.equal(combined.status, 409, combined.text);

  // Edits that leave the status alone are still allowed, and revoking again is harmless.
  assert.equal((await till.patch({ name: "In the drawer" })).status, 200);
  assert.equal((await till.patch({ cardPaymentsEnabled: true })).status, 200);
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);

  // Kiosk routes, reached with another register's session, and the config read that touches the device.
  await call("POST", `${S.a.prefix}/devices/${till.device.id}/kiosk`, { token: S.a.owner.token, headers: other.session, body: { enabled: true, exitPin: "9911" } });
  await call("POST", `${S.a.prefix}/devices/${till.device.id}/kiosk/exit`, { token: S.a.owner.token, headers: other.session, body: { pin: "9911" } });
  const config = await call("GET", `${S.a.prefix}/config`, { token: S.a.owner.token, headers: { "x-loohar-device-id": till.device.id, "x-loohar-device-fingerprint": till.fingerprint } });
  assert.equal(config.status, 200, config.text);
  assert.notEqual(config.json.device?.id, till.device.id);

  assert.equal((await till.row()).status, "REVOKED");
  await assertSessionDead(till, "after other writes");
});

test("a suspended register is not reactivated by registration or by an ordinary edit", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "SUSPENDED" })).status, 200);

  const again = await till.register();
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "POS_DEVICE_SUSPENDED");
  for (const status of ["ACTIVE", "PENDING"]) assert.equal((await till.patch({ status })).status, 409, status);
  assert.equal((await till.row()).status, "SUSPENDED");
  await assertSessionDead(till, "suspended");

  // A suspension may be turned into a revocation, never the other way round.
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  assert.equal((await till.patch({ status: "SUSPENDED" })).status, 409);
  assert.equal((await till.row()).status, "REVOKED");
});

test("a revocation sent through registration, or parked as pending, still holds", async () => {
  const till = await makeRegister();
  assert.equal((await till.register({ status: "REVOKED" })).status, 201);
  assert.ok((await till.row()).revokedAt, "revoking through registration records when");
  assert.equal((await till.register()).status, 409);

  // A row that the old code moved from revoked to pending is still treated as revoked.
  await prisma.posDevice.update({ where: { id: till.device.id }, data: { status: "PENDING" } });
  assert.equal((await till.register()).status, 409);
  assert.equal((await till.patch({ status: "ACTIVE" })).status, 409);
  assert.equal((await till.reactivate()).status, 200);
});

test("reactivation is explicit, permissioned, audited and needs a reason", async () => {
  for (const status of ["REVOKED", "SUSPENDED"]) {
    const till = await makeRegister();
    await prisma.posDevice.update({ where: { id: till.device.id }, data: { kioskModeEnabled: true, kioskExitPinHash: "old-kiosk-pin", kioskExitPinUpdatedAt: new Date() } });
    assert.equal((await till.patch({ status })).status, 200);

    for (const bad of [{}, { reason: "no" }, { reason: "          " }, { reason: "x".repeat(301) }, { reason: { toString: "long enough reason" } }]) {
      const refused = await till.reactivate(bad);
      assert.equal(refused.status, 400, `${JSON.stringify(bad).slice(0, 40)}: ${refused.text}`);
      assert.equal(refused.json.code, "DEVICE_REASON_REQUIRED");
    }
    const cashier = await till.reactivate(undefined, S.cashier.token);
    assert.equal(cashier.status, 403, `a cashier cannot reactivate: ${cashier.text}`);
    assert.equal((await call("POST", `${S.a.prefix}/devices/${till.device.id}/reactivate`, { body: { reason: REASON } })).status, 401, "signed out");
    assert.equal((await till.row()).status, status);
    assert.equal(await prisma.auditLog.count({ where: { action: "pos.device.reactivated", entityId: till.device.id } }), 0);

    const done = await till.reactivate();
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.device.status, "ACTIVE");
    for (const hidden of ["deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash"]) assert.equal(done.json.device[hidden], undefined, hidden);
    const row = await till.row();
    assert.equal(row.kioskExitPinHash, null, "the earlier kiosk PIN is gone");
    assert.equal(row.kioskModeEnabled, false);
    assert.ok(row.revokedAt, "the cut-off time is kept");
    const audit = await prisma.auditLog.findFirst({ where: { action: "pos.device.reactivated", entityId: till.device.id } });
    assert.equal(audit.actorUserId, S.a.owner.id);
    assert.equal(audit.restaurantId, S.a.id);
    assert.equal(audit.metadataJson.previousStatus, status);
    assert.equal(audit.metadataJson.reason, REASON);

    await assertSessionDead(till, `reactivated from ${status}`);
    const fresh = await till.unlock();
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal((await till.use(fresh.headers)).status, 200, "a new unlock works");
    assert.equal((await till.register()).status, 201, "registration works again");
    assert.equal((await till.use(fresh.headers)).status, 200);
    await assertSessionDead(till, "re-registered after reactivation");
    const twice = await till.reactivate();
    assert.equal(twice.status, 409);
    assert.equal(twice.json.code, "POS_DEVICE_NOT_SHUT_OFF");
  }
});

test("a session from before an earlier revocation stays dead through several cycles", async () => {
  const till = await makeRegister();
  const sessions = [till.session];
  for (let cycle = 0; cycle < 3; cycle += 1) {
    assert.equal((await till.patch({ status: cycle % 2 ? "SUSPENDED" : "REVOKED" })).status, 200);
    assert.equal((await till.reactivate()).status, 200);
    for (const [index, session] of sessions.entries()) assert.equal((await till.use(session)).status, 401, `cycle ${cycle}, session ${index}`);
    const fresh = await till.unlock();
    assert.equal((await till.use(fresh.headers)).status, 200);
    sessions.push(fresh.headers);
  }
});

test("sessions signed before this fix keep working unless the device was revoked after they were signed", async () => {
  const till = await makeRegister();
  const legacy = (iat) => {
    const { deviceEpoch, exp, ...claims } = verifyPosSessionToken(till.session["x-loohar-pos-session"]);
    return { ...till.session, "x-loohar-pos-session": jwt.sign({ ...claims, iat, exp: iat + 8 * 3600 }, process.env.JWT_SECRET) };
  };
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await till.use(legacy(now - 3600))).status, 200, "a never-revoked register stays signed in across the deployment");

  // The state the old bug leaves behind: active again, but with a revocation time on it.
  await prisma.posDevice.update({ where: { id: till.device.id }, data: { revokedAt: new Date((now - 1800) * 1000) } });
  assert.equal((await till.use(legacy(now - 3600))).status, 401, "signed before the revocation");
  assert.equal((await till.use(legacy(now - 600))).status, 200, "signed after it");

  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  assert.equal((await till.reactivate()).status, 200);
  assert.equal((await till.use(legacy(now - 600))).status, 401, "a reactivation never revives it");
});

test("an offline configuration issued before a revocation is refused after reactivation", async () => {
  const till = await makeRegister();
  const proof = (deviceEpoch) => signPosOfflineConfigurationProof({ restaurantId: S.a.id, deviceId: till.device.id, ...(deviceEpoch === undefined ? {} : { deviceEpoch }) });
  const reconcile = async (headers, offlineConfigurationProof) => call("POST", `${S.a.prefix}/offline/reconcile`, {
    token: S.a.owner.token,
    headers,
    body: {
      transaction: {
        schemaVersion: S.offlineSchema, localTransactionId: "local-1", idempotencyKey: "idem-1", restaurantId: S.a.id, tenantId: S.a.id,
        terminalId: till.device.id, staffId: S.a.owner.staffId, locationId: S.a.locationId, shiftId: "shift", cashDrawerId: "drawer",
        completedAt: new Date().toISOString(), offlineConfigurationProof
      }
    }
  });
  S.offlineSchema = (await import(new URL("../apps/shared/posOfflinePricing.js", import.meta.url))).POS_OFFLINE_SCHEMA_VERSION;
  const current = proof(0);
  const unstamped = proof(undefined);
  assert.notEqual((await reconcile(till.session, current)).json.code, "POS_OFFLINE_CONFIGURATION_REVOKED");

  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  assert.equal((await till.reactivate()).status, 200);
  const fresh = await till.unlock();
  for (const [label, stale] of [["stamped", current], ["signed before the fix", unstamped]]) {
    const refused = await reconcile(fresh.headers, stale);
    assert.equal(refused.status, 403, `${label}: ${refused.text}`);
    assert.equal(refused.json.code, "POS_OFFLINE_CONFIGURATION_REVOKED", label);
  }
  const renewed = proof((await till.row()).revokedAt.getTime());
  assert.notEqual((await reconcile(fresh.headers, renewed)).json.code, "POS_OFFLINE_CONFIGURATION_REVOKED");
});

test("another restaurant cannot see, revoke or reactivate a device, and the same hardware there is separate", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);

  const throughTheirs = await call("POST", `${S.b.prefix}/devices/${till.device.id}/reactivate`, { token: S.b.owner.token, body: { reason: REASON } });
  assert.equal(throughTheirs.status, 404, throughTheirs.text);
  const throughOurs = await call("POST", `${S.a.prefix}/devices/${till.device.id}/reactivate`, { token: S.b.owner.token, body: { reason: REASON } });
  assert.equal(throughOurs.status, 403, throughOurs.text);
  assert.equal((await call("PATCH", `${S.b.prefix}/devices/${till.device.id}`, { token: S.b.owner.token, body: { status: "ACTIVE" } })).status, 404);
  assert.equal((await till.row()).status, "REVOKED");

  const elsewhere = await call("POST", `${S.b.prefix}/devices`, {
    token: S.b.owner.token, headers: { "x-loohar-device-fingerprint": till.fingerprint },
    body: { name: "Their till", deviceType: "MAIN_TERMINAL", locationId: S.b.locationId }
  });
  assert.equal(elsewhere.status, 201, elsewhere.text);
  assert.notEqual(elsewhere.json.device.id, till.device.id);
  assert.equal((await till.row()).status, "REVOKED");

  // One register's session cannot be pointed at another device.
  const first = await makeRegister();
  const second = await makeRegister();
  assert.equal((await first.use({ ...first.session, "x-loohar-device-id": second.device.id })).status, 401);
  assert.equal((await first.patch({ status: "REVOKED" })).status, 200);
  assert.equal((await second.oldSession()).status, 200, "revoking one register leaves the others signed in");
});

test("platform accounts cannot operate devices, and a restaurant cannot work around a platform suspension", async () => {
  const shop = await makeRestaurant("suspended");
  const till = await makeRegister(shop);
  const admin = await till.reactivate(undefined, S.admin.token);
  assert.equal(admin.status, 403, admin.text);
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);

  await prisma.restaurant.update({ where: { id: shop.id }, data: { status: "SUSPENDED" } });
  assert.equal((await till.reactivate()).status, 403);
  assert.equal((await till.register()).status, 403);
  assert.equal((await till.row()).status, "REVOKED");
});

// Holds the device row, revokes inside that transaction, starts the competing request while it is still
// uncommitted, and commits only once the request is waiting on the row. This is the exact interleaving that
// let a request which had read an active device write over the revocation.
async function revokeWhileInFlight(deviceId, request) {
  let pending;
  await prisma.$transaction(async (tx) => {
    await tx.posDevice.update({ where: { id: deviceId }, data: { status: "REVOKED", revokedAt: new Date() } });
    pending = request();
    for (let attempt = 0; ; attempt += 1) {
      // pg_locks is read live. pg_stat_activity would be frozen at its first read inside this transaction.
      const [{ waiting }] = await tx.$queryRaw`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;
      if (waiting > 0) break;
      assert.ok(attempt < 150, "the competing request never reached the device row");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }, { timeout: 15000 });
  return pending;
}

test("a registration or edit that is already in flight cannot overwrite a revocation", async () => {
  const cases = {
    registration: (till) => till.register(),
    "kiosk registration": (till) => till.register({ deviceType: "POS_KIOSK" }),
    "edit to ACTIVE": (till) => till.patch({ status: "ACTIVE", name: "Front counter" })
  };
  for (const [label, request] of Object.entries(cases)) {
    const till = await makeRegister();
    const out = await revokeWhileInFlight(till.device.id, () => request(till));
    assert.equal(out.status, 409, `${label}: ${out.status} ${out.text.slice(0, 200)}`);
    assert.equal((await till.row()).status, "REVOKED", label);
    await assertSessionDead(till, label);
  }
});

test("a reactivation cannot override a revocation that arrives while it is in flight", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "SUSPENDED" })).status, 200);
  const out = await revokeWhileInFlight(till.device.id, () => till.reactivate());
  assert.equal(out.status, 409, out.text);
  assert.equal(out.json.code, "POS_DEVICE_CHANGED");
  assert.equal((await till.row()).status, "REVOKED");
});

test("many registrations and edits racing a revocation never leave the register active", async () => {
  for (let round = 0; round < 25; round += 1) {
    const till = await makeRegister();
    const writers = [
      () => till.register(),
      () => till.register({ deviceType: "POS_KIOSK" }),
      () => till.patch({ status: "ACTIVE" }),
      () => till.register(),
      () => till.patch({ status: "ACTIVE", name: "Front counter" }),
      () => till.register()
    ];
    const attempts = writers.map((write, index) => new Promise((resolve) => setTimeout(resolve, (index * (round % 5)) * 2)).then(write));
    const revocation = new Promise((resolve) => setTimeout(resolve, (round % 7) * 3)).then(() => till.patch({ status: "REVOKED" }));
    const [revoked, ...others] = await Promise.all([revocation, ...attempts]);
    assert.equal(revoked.status, 200, `round ${round}: ${revoked.text}`);
    for (const other of others) assert.ok([200, 201, 409].includes(other.status), `round ${round}: ${other.status} ${other.text.slice(0, 300)}`);
    assert.equal((await till.row()).status, "REVOKED", `round ${round}`);
    await assertSessionDead(till, `round ${round}`);
  }
});
