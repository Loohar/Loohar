// A revoked or suspended register stays off until someone authorized explicitly reactivates it, and
// nothing issued before then ever works again. Disposable local database only.
//   npm run test:pos-device-revocation-db   (needs the local test database address, like the other DB tests)
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, mock, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP POS device revocation DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", EMAIL_PROVIDER: "console", POS_PIN_SIGNIN_ENABLED: "true",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex")
});
if (!process.env.LOOHAR_TEST_DEBUG) console.log = console.info = console.warn = console.error = () => {};

// Plan entitlements are certified by their own suites.
mock.module(new URL("../apps/api/src/middleware/entitlements.js", import.meta.url).href, {
  namedExports: {
    assertFeatureForRestaurant: async () => true,
    assertUsageLimitForRestaurant: async () => true,
    assertUsageWithinEntitlement: () => true,
    featureGuard: () => (req, res, next) => next(),
    loadRestaurantEntitlements: async () => ({})
  }
});

const api = (path) => import(new URL(`../apps/api/src/${path}`, import.meta.url).href);
const express = (await import("express")).default;
const bcrypt = (await import("bcrypt")).default;
const { prisma } = await api("config/prisma.js");
const { errorHandler } = await api("middleware/errorHandler.js");
const mfa = await api("services/mfaService.js");
const commands = await api("services/deviceCommandService.js");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api/auth", (await api("routes/auth.js")).default);
app.use("/api/admin", (await api("routes/superAdmin.js")).default);
app.use("/api/device", (await api("routes/deviceAgent.js")).default);
app.use("/api/restaurants", (await api("routes/pos.js")).default);
app.use(errorHandler);

const run = `rev${Date.now().toString(36)}`;
const PIN = "482173";
let server;
let base;
const S = {};

async function call(method, path, { token, headers = {}, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30000)
  });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

async function makeUser(role, restaurantId, label) {
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const email = `${label}-${run}@example.test`;
  const user = await prisma.user.create({ data: { email, name: label, role, restaurantId, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  const staff = restaurantId ? await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } }) : null;
  const login = await call("POST", "/api/auth/login", { body: { email, password } });
  assert.equal(login.status, 200, `${label} sign-in`);
  let token = login.json.token || login.json.accessToken;
  if (mfa.roleRequiresMfa(role)) {
    const start = await call("POST", "/api/auth/mfa/enroll/start", { token });
    const secret = start.json.enrollment?.secret || start.json.enrollment?.manualEntryKey;
    const code = mfa.generateTotp(mfa.base32Decode(secret.replace(/\s/g, "")), mfa.totpStep());
    const done = await call("POST", "/api/auth/mfa/enroll/confirm", { token, body: { code, currentPassword: password } });
    assert.equal(done.status, 200, `${label} two-step enrolment`);
    token = done.json.token || done.json.accessToken;
  }
  return { ...user, token, staffId: staff?.id };
}

let counter = 0;
// A working register: registered, activated with a device credential, unlocked by the owner, and with a
// cashier signed in by PIN.
async function makeRegister() {
  const label = `till-${++counter}`;
  const fingerprint = `${run}-${label}`;
  const register = () => call("POST", `${S.prefix}/devices`, { token: S.owner.token, headers: { "x-loohar-device-fingerprint": fingerprint }, body: { name: label, deviceType: "MAIN_TERMINAL", locationId: S.locationId, status: "ACTIVE" } });
  const registered = await register();
  assert.equal(registered.status, 201, registered.text);
  const device = registered.json.device;
  const deviceHeaders = { "x-loohar-device-id": device.id, "x-loohar-device-fingerprint": fingerprint };
  const unlock = async () => {
    const out = await call("POST", `${S.prefix}/unlock`, { token: S.owner.token, headers: deviceHeaders, body: { pin: PIN } });
    return { ...out, headers: { ...deviceHeaders, "x-loohar-pos-session": out.json.posSessionToken } };
  };
  const unlocked = await unlock();
  assert.equal(unlocked.status, 200, unlocked.text);
  const activate = async () => {
    const code = await call("POST", `${S.prefix}/devices/${device.id}/enrolment-code`, { token: S.owner.token });
    assert.equal(code.status, 201, code.text);
    const enrolled = await call("POST", "/api/device/enrol", { body: { code: code.json.code } });
    assert.equal(enrolled.status, 201, enrolled.text);
    return enrolled.json.credential;
  };
  const credential = await activate();
  const signedIn = await call("POST", "/api/device/staff-session", { headers: { "x-loohar-device-credential": credential }, body: { staffId: S.cashier.staffId, pin: PIN } });
  assert.equal(signedIn.status, 201, signedIn.text);

  return {
    device, register, unlock, activate, credential,
    session: unlocked.headers,
    // The register session issued to the owner before anything happened to the device.
    oldSession: () => call("POST", `${S.prefix}/devices/heartbeat`, { token: S.owner.token, headers: unlocked.headers, body: { appVersion: "1.0" } }),
    oldCredential: () => call("GET", "/api/device/staff", { headers: { "x-loohar-device-credential": credential } }),
    oldPinSession: () => call("GET", `${S.prefix}/shifts/current`, { token: signedIn.json.accessToken, headers: { "x-loohar-device-id": device.id, "x-loohar-pos-session": signedIn.json.posSessionToken } }),
    row: () => prisma.posDevice.findUnique({ where: { id: device.id } }),
    patch: (body, token = S.owner.token) => call("PATCH", `${S.prefix}/devices/${device.id}`, { token, body }),
    reactivate: (body = { reason: "Terminal was found in the office" }, token = S.owner.token) => call("POST", `${S.prefix}/devices/${device.id}/reactivate`, { token, body }),
    adminRevoke: () => call("POST", `/api/admin/devices/${device.id}/revoke`, { token: S.admin.token, body: { reason: "Terminal reported stolen to support" } }),
    adminReactivate: (body = { reason: "Police returned the terminal" }) => call("POST", `/api/admin/devices/${device.id}/reactivate`, { token: S.admin.token, body })
  };
}

async function assertAllDead(register, label) {
  for (const [name, attempt] of [["register session", register.oldSession], ["device credential", register.oldCredential], ["PIN session", register.oldPinSession]]) {
    const out = await attempt();
    assert.ok([401, 403].includes(out.status), `${label}: old ${name} must be refused, got ${out.status} ${out.text.slice(0, 160)}`);
  }
}

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  S.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
  const restaurant = await prisma.restaurant.create({
    data: { name: `${run} diner`, slug: `${run}-diner`, status: "ACTIVE", locations: { create: { name: "Main", address: "100 Test Street" } } },
    include: { locations: true }
  });
  S.restaurantId = restaurant.id;
  S.locationId = restaurant.locations[0].id;
  S.prefix = `/api/restaurants/${restaurant.id}/pos`;
  S.owner = await makeUser("RESTAURANT_OWNER", restaurant.id, "owner");
  S.cashier = await makeUser("CASHIER", restaurant.id, "cashier");
  for (const user of [S.owner, S.cashier]) {
    const pinned = await call("PATCH", `${S.prefix}/pin`, { token: user.token, body: { pin: PIN } });
    assert.ok(pinned.status < 300, pinned.text);
  }
});

after(async () => {
  server?.close();
  await prisma.$disconnect();
});

test("a working register accepts its session, credential and PIN session", async () => {
  const till = await makeRegister();
  assert.equal((await till.oldSession()).status, 200);
  assert.equal((await till.oldCredential()).status, 200);
  assert.equal((await till.oldPinSession()).status, 200);
});

test("registering the same hardware again never brings a revoked register back", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);

  const again = await till.register();
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "POS_DEVICE_REVOKED");
  assert.equal((await till.row()).status, "REVOKED");
  assert.ok((await till.row()).revokedAt);
  await assertAllDead(till, "after re-registration");
});

test("an administrator revocation cannot be undone by the restaurant in any way", async () => {
  const till = await makeRegister();
  assert.equal((await till.adminRevoke()).status, 200);

  const again = await till.register();
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "POS_DEVICE_REVOKED_BY_PLATFORM");
  for (const status of ["ACTIVE", "PENDING", "SUSPENDED"]) {
    const patched = await till.patch({ status });
    assert.equal(patched.status, 409, `PATCH ${status}: ${patched.text}`);
  }
  // Revoking it again from the restaurant side must not launder the administrator's decision.
  assert.equal((await till.patch({ status: "REVOKED" })).status, 200);
  const own = await till.reactivate();
  assert.equal(own.status, 403, own.text);
  assert.equal(own.json.code, "POS_DEVICE_REVOKED_BY_PLATFORM");
  assert.equal((await till.row()).status, "REVOKED");
  await assertAllDead(till, "administrator revoked");
});

test("an approved remote revoke command is an administrator revocation too", async () => {
  const till = await makeRegister();
  const command = await prisma.posDeviceCommand.create({
    data: { restaurantId: S.restaurantId, deviceId: till.device.id, commandType: "revoke_credentials", status: "DELIVERED", idempotencyKey: `${run}-cmd`, requestedByUserId: S.admin.id, reason: "Terminal reported stolen", signature: "unused", expiresAt: new Date(Date.now() + 60_000) }
  });
  await commands.acknowledgeCommand({ restaurantId: S.restaurantId, deviceId: till.device.id, commandId: command.id, result: "ok" });
  assert.equal((await till.row()).status, "REVOKED");
  assert.equal((await till.register()).json.code, "POS_DEVICE_REVOKED_BY_PLATFORM");
  assert.equal((await till.reactivate()).status, 403);
});

test("a suspended register is not reactivated by registration or by an ordinary edit", async () => {
  const till = await makeRegister();
  assert.equal((await till.patch({ status: "SUSPENDED" })).status, 200);

  const again = await till.register();
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "POS_DEVICE_SUSPENDED");
  const patched = await till.patch({ status: "ACTIVE" });
  assert.equal(patched.status, 409, patched.text);
  assert.equal((await till.row()).status, "SUSPENDED");
  await assertAllDead(till, "suspended");

  // Editing something else about it is still allowed.
  assert.equal((await till.patch({ name: "Back office till" })).status, 200);
  assert.equal((await till.row()).status, "SUSPENDED");
});

test("reactivation is explicit, authorized and audited, and nothing issued before it works again", async () => {
  for (const status of ["REVOKED", "SUSPENDED"]) {
    const till = await makeRegister();
    assert.equal((await till.patch({ status })).status, 200);

    assert.equal((await till.reactivate({ reason: "no" })).status, 400, "a reason is required");
    const cashier = await till.reactivate(undefined, S.cashier.token);
    assert.equal(cashier.status, 403, `a cashier cannot reactivate: ${cashier.text}`);
    assert.equal((await till.row()).status, status);

    const done = await till.reactivate();
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.device.status, "ACTIVE");
    const audit = await prisma.auditLog.findFirst({ where: { action: "pos.device.reactivated", entityId: till.device.id } });
    assert.equal(audit.actorUserId, S.owner.id);
    assert.equal(audit.metadataJson.previousStatus, status);
    assert.equal(audit.metadataJson.reason, "Terminal was found in the office");
    await assertAllDead(till, `reactivated from ${status}`);

    // A fresh unlock and a fresh activation work.
    const fresh = await till.unlock();
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal((await call("POST", `${S.prefix}/devices/heartbeat`, { token: S.owner.token, headers: fresh.headers, body: { appVersion: "1.1" } })).status, 200);
    const credential = await till.activate();
    assert.equal((await call("GET", "/api/device/staff", { headers: { "x-loohar-device-credential": credential } })).status, 200);
    // Even with the register activated again, the PIN session from before stays signed out.
    assert.equal((await till.oldPinSession()).status, 401);
    assert.equal((await till.reactivate()).status, 409, "an active register has nothing to reactivate");
  }
});

test("only an administrator can reactivate what an administrator revoked, and old access stays dead", async () => {
  const till = await makeRegister();
  assert.equal((await till.adminRevoke()).status, 200);
  assert.equal((await till.adminReactivate({ reason: "short" })).status, 400);

  const done = await till.adminReactivate();
  assert.equal(done.status, 200, done.text);
  assert.equal((await till.row()).status, "ACTIVE");
  const audit = await prisma.auditLog.findFirst({ where: { action: "device.reactivated.by_admin", entityId: till.device.id } });
  assert.equal(audit.actorUserId, S.admin.id);
  await assertAllDead(till, "administrator reactivated");
  assert.equal((await till.register()).status, 201, "registration works again once reactivated");
  await assertAllDead(till, "re-registered after reactivation");
});

test("a registration racing a revocation cannot leave the register active", async () => {
  // Registration only, without activating: activation codes are rate limited.
  for (let round = 0; round < 5; round += 1) {
    const headers = { "x-loohar-device-fingerprint": `${run}-race-${round}` };
    const register = () => call("POST", `${S.prefix}/devices`, { token: S.owner.token, headers, body: { name: `race-${round}`, deviceType: "POS_KIOSK", locationId: S.locationId } });
    const device = (await register()).json.device;
    const [revoked] = await Promise.all([call("POST", `/api/admin/devices/${device.id}/revoke`, { token: S.admin.token, body: { reason: "Terminal reported stolen to support" } }), register()]);
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal((await prisma.posDevice.findUnique({ where: { id: device.id } })).status, "REVOKED", `round ${round}`);
  }
});
