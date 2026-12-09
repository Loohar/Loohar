// Employee PIN sign-in on an activated register: isolation, limits, scope and revocation, over real HTTP.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/pos-pin-signin-db-test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP POS PIN sign-in DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", JWT_SECRET: "local-pin-signin-test", REFRESH_TOKEN_SECRET: "local-pin-signin-refresh", POS_PIN_SIGNIN_ENABLED: "true" });
console.log = () => {};
console.info = () => {};

const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const express = require("express");
const bcrypt = require("bcrypt");
const { prisma } = await import("../apps/api/src/config/prisma.js");
const { default: deviceRoutes } = await import("../apps/api/src/routes/deviceAgent.js");
const { default: posRoutes } = await import("../apps/api/src/routes/pos.js");
const { requireAuth, authenticateAccessToken } = await import("../apps/api/src/middleware/auth.js");
const { createEnrolmentCode, redeemEnrolmentCode, revokeDeviceCredentials } = await import("../apps/api/src/services/deviceCredentialService.js");
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");

const run = `pin${Date.now().toString(36)}`;
const PIN = "482915";
let server, base, A, B, counter = 0;

async function restaurant(label) {
  const r = await prisma.restaurant.create({ data: { name: `${run}-${label}`, slug: `${run}-${label}`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT", locations: { create: [{ name: "Main" }, { name: "Annex" }] } }, include: { locations: true } });
  return { ...r, main: r.locations.find((l) => l.name === "Main"), annex: r.locations.find((l) => l.name === "Annex") };
}
async function employee(r, role, { pin = PIN, locationIds = null, mfa = false } = {}) {
  counter += 1;
  const user = await prisma.user.create({ data: { email: `${run}-${counter}@example.test`, name: `${role} ${counter}`, role, restaurantId: r.id, passwordHash: "x", mfaEnabled: mfa } });
  const staff = await prisma.restaurantStaff.create({ data: { restaurantId: r.id, userId: user.id, role, active: true, posPinHash: await bcrypt.hash(pin, 4), ...(locationIds ? { locationIdsJson: locationIds } : {}) } });
  return { user, staff };
}
async function register(r, owner) {
  counter += 1;
  const device = await prisma.posDevice.create({ data: { restaurantId: r.id, locationId: r.main.id, name: `Register ${counter}`, deviceType: "MAIN_TERMINAL", status: "ACTIVE" } });
  const { code } = await createEnrolmentCode({ restaurantId: r.id, deviceId: device.id, actorUserId: owner.user.id });
  const { credential } = await redeemEnrolmentCode({ code });
  return { device, credential };
}
async function call(method, path, { token, credential, headers = {}, body } = {}) {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(credential ? { "x-loohar-device-credential": credential } : {}), ...headers }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  return { status: response.status, json: await response.json().catch(() => ({})) };
}
const signIn = (reg, who, pin = PIN) => call("POST", "/api/device/staff-session", { credential: reg.credential, body: { staffId: who.staff.id, pin } });
const posGet = (r, reg, session, path) => call("GET", `/api/restaurants/${r.id}/pos/${path}`, { token: session.accessToken, headers: { "x-loohar-device-id": reg.device.id, "x-loohar-pos-session": session.posSessionToken } });

before(async () => {
  const app = express();
  app.use("/api/device", deviceRoutes);
  app.use(express.json());
  app.get("/api/auth/me", requireAuth, (req, res) => res.json({ id: req.user.id }));
  app.get("/api/admin/anything", requireAuth, (req, res) => res.json({ reached: true }));
  app.use("/api/restaurants", posRoutes);
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const make = async (label) => {
    const r = await restaurant(label);
    const owner = await employee(r, "TENANT_OWNER", { mfa: true });
    return { r, owner, cashier: await employee(r, "CASHIER"), server: await employee(r, "SERVER") };
  };
  A = await make("a");
  B = await make("b");
  A.register = await register(A.r, A.owner);
});
after(async () => { await new Promise((resolve) => server.close(resolve)); await prisma.$disconnect(); });

test("an activated register lists only its own eligible employees, and nothing secret", async () => {
  const annexOnly = await employee(A.r, "CASHIER", { locationIds: [A.r.annex.id] });
  const kitchen = await employee(A.r, "KITCHEN_STAFF");
  const out = await call("GET", "/api/device/staff", { credential: A.register.credential });
  assert.equal(out.status, 200);
  const ids = out.json.staff.map((s) => s.staffId);
  assert.ok(ids.includes(A.cashier.staff.id) && ids.includes(A.server.staff.id));
  for (const hidden of [annexOnly, kitchen, B.cashier]) assert.ok(!ids.includes(hidden.staff.id));
  assert.equal(out.json.idleLockMinutes, 2);
  assert.doesNotMatch(JSON.stringify(out.json), /hash|email|@/i);
});

test("a PIN signs in without a password, across restaurants and locations it does not", async () => {
  const ok = await signIn(A.register, A.cashier);
  assert.equal(ok.status, 201);
  assert.equal(ok.json.employee.role, "CASHIER");
  assert.equal(ok.json.refreshToken, undefined);
  assert.equal((await posGet(A.r, A.register, ok.json, "config")).status, 200);
  const annexOnly = await employee(A.r, "CASHIER", { locationIds: [A.r.annex.id] });
  for (const other of [B.cashier, annexOnly]) assert.equal((await signIn(A.register, other)).status, 403);
  assert.equal((await posGet(B.r, A.register, ok.json, "config")).status, 403, "another restaurant's register data");
});

test("an owner's PIN session cannot reach administration, configuration or sockets", async () => {
  const { json: s } = await signIn(A.register, A.owner);
  assert.equal((await call("GET", "/api/auth/me", { token: s.accessToken })).status, 200);
  for (const [method, path] of [["GET", "/api/admin/anything"], ["GET", `/api/restaurants/${A.r.id}/pos/devices`], ["POST", `/api/restaurants/${A.r.id}/pos/devices`], ["PATCH", `/api/restaurants/${A.r.id}/pos/pin`], ["PATCH", `/api/restaurants/${A.r.id}/pos/idle-lock`], ["POST", `/api/restaurants/${A.r.id}/pos/devices/${A.register.device.id}/enrolment-code`]]) {
    const refused = await call(method, path, { token: s.accessToken, body: { minutes: 5 } });
    assert.equal(refused.status, 403, `${method} ${path}`);
    assert.equal(refused.json.code, "AUTH_PIN_SESSION_SCOPE", `${method} ${path}`);
  }
  await assert.rejects(authenticateAccessToken(s.accessToken), { code: "AUTH_PIN_SESSION_SCOPE" });
});

test("a device credential alone cannot act as an employee", async () => {
  for (const path of ["menu", "config", "open-orders"]) {
    assert.equal((await call("GET", `/api/restaurants/${A.r.id}/pos/${path}`, { credential: A.register.credential })).status, 401);
  }
  assert.equal((await call("GET", "/api/admin/anything", { token: A.register.credential })).status, 401);
});

test("switching ends the previous session; locking ends the current one", async () => {
  const first = (await signIn(A.register, A.cashier)).json;
  const second = (await signIn(A.register, A.server)).json;
  assert.equal((await posGet(A.r, A.register, first, "config")).status, 401);
  assert.equal((await posGet(A.r, A.register, second, "config")).status, 200);
  assert.equal((await call("POST", "/api/device/staff-session/lock", { credential: A.register.credential })).json.ended, 1);
  assert.equal((await posGet(A.r, A.register, second, "config")).status, 401);
});

test("two people switching at once leave exactly one signed in", async () => {
  const [x, y] = await Promise.all([signIn(A.register, A.cashier), signIn(A.register, A.server)]);
  const alive = await Promise.all([x, y].map((r) => posGet(A.r, A.register, r.json, "config")));
  assert.deepEqual(alive.map((r) => r.status).sort(), [200, 401]);
});

test("parallel guesses cannot exceed five attempts, and the lockout holds for the right PIN", async () => {
  const target = await employee(A.r, "CASHIER");
  const guesses = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn(A.register, target, `10000${i % 10}`)));
  const evaluated = await prisma.auditLog.count({ where: { action: "pos.pin.failed", entityId: target.staff.id } });
  assert.equal(guesses.filter((g) => g.status === 201).length, 0);
  assert.ok(guesses.some((g) => g.status === 423));
  assert.ok(guesses.filter((g) => g.status === 401).length <= 5, `${guesses.map((g) => g.status)} (${evaluated} audited)`);
  assert.equal((await signIn(A.register, target)).status, 423);
});

test("short PINs cannot be set or used to sign in", async () => {
  const legacy = await employee(A.r, "CASHIER", { pin: "1234" });
  assert.notEqual((await signIn(A.register, legacy, "1234")).status, 201);
});

test("an idle or expired session is refused", async () => {
  const idle = (await signIn(A.register, A.cashier)).json;
  await prisma.authSession.updateMany({ where: { userId: A.cashier.user.id, revokedAt: null }, data: { lastSeenAt: new Date(Date.now() - 3 * 60_000) } });
  assert.equal((await posGet(A.r, A.register, idle, "config")).json.code, "AUTH_PIN_SESSION_LOCKED");
  assert.equal((await posGet(A.r, A.register, idle, "config")).status, 401, "cannot be revived");
  const old = (await signIn(A.register, A.cashier)).json;
  await prisma.authSession.updateMany({ where: { userId: A.cashier.user.id, revokedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await posGet(A.r, A.register, old, "config")).status, 401);
});

test("a disabled employee or revoked register stops at the next request", async () => {
  const leaver = await employee(A.r, "CASHIER");
  const s = (await signIn(A.register, leaver)).json;
  await prisma.restaurantStaff.update({ where: { id: leaver.staff.id }, data: { active: false } });
  assert.equal((await posGet(A.r, A.register, s, "config")).status, 403);
  assert.equal((await signIn(A.register, leaver)).status, 403);

  const spare = await register(A.r, A.owner);
  const live = (await signIn(spare, A.cashier)).json;
  await revokeDeviceCredentials({ restaurantId: A.r.id, deviceId: spare.device.id, actorUserId: A.owner.user.id, reason: "test: register lost" });
  assert.equal((await posGet(A.r, spare, live, "config")).json.code, "AUTH_PIN_DEVICE_REVOKED");
  assert.equal((await signIn(spare, A.cashier)).status, 401);
});

test("a server's PIN session cannot refund, and the attempt is refused by permission", async () => {
  const s = (await signIn(A.register, A.server)).json;
  const out = await call("POST", `/api/restaurants/${A.r.id}/pos/payments/cash/refund`, { token: s.accessToken, headers: { "x-loohar-device-id": A.register.device.id, "x-loohar-pos-session": s.posSessionToken }, body: { orderId: "none", amountCents: 100, reasonCode: "OTHER", idempotencyKey: `${run}-refund` } });
  assert.equal(out.status, 403, JSON.stringify(out.json));
});

test("new PINs need 6 to 8 digits", async () => {
  const { setCashierPin } = await import("../apps/api/src/services/posService.js");
  const who = await employee(A.r, "CASHIER");
  const attempt = (pin) => setCashierPin({ restaurantId: A.r.id, user: who.user, pin, currentPin: PIN });
  for (const pin of ["1234", "12345", "123456789"]) await assert.rejects(attempt(pin), { code: "POS_PIN_INVALID" });
  assert.equal((await attempt("738291")).configured, true);
});

test("a PIN token cannot be verified with the ordinary access key, and the switch stops sign-in and sessions", async () => {
  const jwt = require("jsonwebtoken");
  const signed = await signIn(A.register, A.owner);
  assert.equal(signed.status, 201);
  assert.throws(() => jwt.verify(signed.json.accessToken, process.env.JWT_SECRET), /invalid signature/);
  process.env.POS_PIN_SIGNIN_ENABLED = "false";
  try {
    assert.equal((await signIn(A.register, A.cashier)).status, 503);
    assert.equal((await call("GET", "/api/auth/me", { token: signed.json.accessToken })).status, 401);
  } finally {
    process.env.POS_PIN_SIGNIN_ENABLED = "true";
  }
});

test("a manager PIN signs off exactly one correction for the signed-in employee and grants nothing else", async () => {
  const manager = await employee(A.r, "RESTAURANT_MANAGER", { pin: "551177" });
  const foreignManager = await employee(B.r, "RESTAURANT_MANAGER", { pin: "551177" });
  const customer = await prisma.customer.create({ data: { restaurantId: A.r.id, name: "g", email: `${run}-g@example.test` } });
  const order = await prisma.order.create({ data: { restaurantId: A.r.id, customerId: customer.id, locationId: A.r.main.id, orderNumber: `${run}-mp`, type: "PICKUP", status: "PENDING", subtotalCents: 1000, totalCents: 1000 } });
  await prisma.restaurantOrderPayment.create({ data: { restaurantId: A.r.id, orderId: order.id, status: "PAID", subtotalCents: 1000, totalCents: 1000, restaurantGrossCents: 1000, restaurantNetCents: 1000, provider: "MANUAL", quoteJson: { source: "POS_CASH" } } });
  const reg = await register(A.r, A.owner);
  const session = (await signIn(reg, A.cashier)).json;
  const ask = (who, extra = {}) => call("POST", `/api/restaurants/${A.r.id}/pos/corrections/manager-approvals`, {
    token: session.accessToken, headers: { "x-loohar-device-id": reg.device.id, "x-loohar-pos-session": session.posSessionToken },
    body: { staffId: who.staff.id, pin: "551177", orderId: order.id, kind: "REFUND_PARTIAL", amountCents: 400, requestedByUserId: A.owner.user.id, ...extra }
  });

  assert.equal((await ask(manager, { pin: "000000" })).status, 403, "wrong PIN");
  assert.equal((await ask(foreignManager)).status, 403, "another restaurant's manager");
  assert.equal((await ask(A.server)).status, 403, "not a manager");
  const ok = await ask(manager);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.stepUpVerified, false, "a PIN is not a step-up check");
  assert.deepEqual(Object.keys(ok.json).sort(), ["approvalId", "expiresAt", "stepUpVerified"], "no token for the manager");
  const row = await prisma.financialCorrectionApproval.findUnique({ where: { id: ok.json.approvalId } });
  assert.deepEqual([row.requestedByUserId, row.approverUserId, row.amountCents, row.kind], [A.cashier.user.id, manager.user.id, 400, "REFUND_PARTIAL"], "both people recorded; requester from the session");
  const again = await ask(manager);
  assert.equal(again.json.approvalId, ok.json.approvalId, "asking again does not create a second sign-off");
  assert.notEqual((await ask(manager, { amountCents: 900 })).json.approvalId, ok.json.approvalId, "another amount is another sign-off");
  assert.equal(await prisma.authSession.count({ where: { userId: manager.user.id } }), 0, "the manager is never signed in");
  assert.equal(await prisma.auditLog.count({ where: { restaurantId: A.r.id, action: "finance.correction.approved", actorUserId: manager.user.id } }), 2);

  let last;
  for (let i = 0; i < 6; i += 1) last = await ask(manager, { pin: "000000" });
  assert.equal(last.status, 423, "guessing locks the manager's PIN");
});
