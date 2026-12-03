// Database-backed test of Loohar support sessions: reason, expiry, revocation, identity, tenant
// isolation, forbidden actions and the owner-visible record. Needs a DISPOSABLE local database with migrations:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/support-session-db-test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP support session DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
import { randomBytes } from "node:crypto";
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", APP_ENV: "production", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex")
});
console.log = console.info = console.warn = console.error = () => {};

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const bcrypt = (await import("bcrypt")).default;
const mfa = await import("../apps/api/src/services/mfaService.js");
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api/auth", (await import("../apps/api/src/routes/auth.js")).default);
app.use("/api/admin", (await import("../apps/api/src/routes/superAdmin.js")).default);
app.use("/api/restaurants", (await import("../apps/api/src/routes/pos.js")).default);
app.use("/api/restaurants", (await import("../apps/api/src/routes/restaurant.js")).default);
app.use(errorHandler);

const run = `sup${Date.now().toString(36)}`;
const slug = (label) => `${run}-${label}`;
const made = {};
let server;
let base;
const call = async (method, path, { token, body } = {}) => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
};
async function makeUser(role, restaurantId, label) {
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const user = await prisma.user.create({ data: { email: `${label}-${run}@example.test`, name: label, role, restaurantId, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  if (restaurantId) await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } });
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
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
  return { ...user, token };
}
const get = async (path) => { const response = await fetch(base + path); const text = await response.text(); let json = {}; try { json = JSON.parse(text); } catch { /* xml */ } return { status: response.status, text, json }; };


const SQL_GUARD = 'ALTER TABLE "SupportSession" %s TRIGGER "SupportSession_guard"';
const good = { reason: "Owner called: printer will not connect, checking settings", ticketRef: "SUP-1042" };
const open = (token, restaurantId, body = good) => call("POST", `/api/admin/restaurants/${restaurantId}/support-sessions`, { token, body });

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  made.a = await prisma.restaurant.create({ data: { name: `${run} A`, slug: `${run}-a`, status: "ACTIVE" } });
  made.b = await prisma.restaurant.create({ data: { name: `${run} B`, slug: `${run}-b`, status: "ACTIVE" } });
  made.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
  made.ownerA = await makeUser("RESTAURANT_OWNER", made.a.id, "owner-a");
  made.ownerB = await makeUser("RESTAURANT_OWNER", made.b.id, "owner-b");
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test("a reason, a sensible duration and a real administrator are required", async () => {
  assert.equal((await call("POST", `/api/admin/restaurants/${made.a.id}/support-sessions`, { body: good })).status, 401);
  assert.equal((await open(made.ownerA.token, made.a.id)).status, 403, "a restaurant owner cannot open a support session");
  for (const body of [{}, { reason: "short" }, { reason: "x".repeat(501) }, { ...good, durationMinutes: 120 }, { ...good, durationMinutes: 1 }]) {
    assert.equal((await open(made.admin.token, made.a.id, body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await call("POST", `/api/admin/restaurants/${made.a.id}/impersonate`, { token: made.admin.token, body: {} })).status, 400, "the old route needs a reason too");
  assert.equal(await prisma.supportSession.count({ where: { restaurantId: { in: [made.a.id, made.b.id] } } }), 0, "nothing was created by the refused requests");
  assert.equal((await open(made.admin.token, "no-such-restaurant")).status, 404);
});

test("a support session records who, why and until when, and shows a banner payload", async () => {
  const started = await open(made.admin.token, made.a.id);
  assert.equal(started.status, 201);
  made.support = started.json;
  const record = await prisma.supportSession.findUnique({ where: { id: started.json.supportSession.id } });
  assert.equal(record.adminUserId, made.admin.id, "the administrator's identity is preserved");
  assert.equal(record.targetUserId, made.ownerA.id);
  assert.equal(record.restaurantId, made.a.id);
  assert.equal(record.reason, good.reason);
  assert.equal(record.ticketRef, "SUP-1042");
  const minutes = (record.expiresAt - record.startedAt) / 60000;
  assert.ok(minutes > 29 && minutes < 31, `default 30 minutes, got ${minutes}`);
  assert.equal(started.json.refreshToken, null, "no refresh token: the session cannot be extended");
  const audit = await prisma.auditLog.findFirst({ where: { action: "support.session.started", entityId: record.id } });
  assert.equal(audit.actorUserId, made.admin.id);
  const me = await call("GET", "/api/auth/me", { token: started.json.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.supportSession.id, record.id);
  assert.equal(me.json.supportSession.reason, good.reason);
  const normal = await call("GET", "/api/auth/me", { token: made.ownerA.token });
  assert.equal(normal.json.supportSession, null, "an ordinary session shows no banner");
});

test("money, passwords and sign-in security are refused inside a support session", async () => {
  const token = made.support.accessToken;
  for (const [path, body] of [["/api/auth/change-password", { currentPassword: "x", newPassword: "Zz9!zzzzzzzzzz" }], ["/api/auth/mfa/disable", {}], ["/api/auth/logout-all-devices", {}], ["/api/auth/mfa/recovery-codes/regenerate", {}], [`/api/restaurants/${made.a.id}/pos/payments/cash/refund`, {}], [`/api/restaurants/${made.a.id}/pos/corrections/note`, {}]]) {
    const result = await call("POST", path, { token, body });
    assert.equal(result.status, 403, path);
    assert.equal(result.json.code, "SUPPORT_SESSION_ACTION_FORBIDDEN", path);
  }
});

test("the owner sees the support history; support cannot read it and cannot cross into another restaurant", async () => {
  const owner = await call("GET", `/api/restaurants/${made.a.id}/support-access`, { token: made.ownerA.token });
  assert.equal(owner.status, 200);
  assert.equal(owner.json.supportSessions.length, 1);
  const row = owner.json.supportSessions[0];
  assert.equal(row.reason, good.reason);
  assert.equal(row.status, "ACTIVE");
  assert.ok(row.administrator.name, "the administrator is named");
  assert.ok(!JSON.stringify(owner.json).includes(made.admin.email), "the administrator's email is not exposed");
  assert.equal((await call("GET", `/api/restaurants/${made.a.id}/support-access`, { token: made.support.accessToken })).status, 403);
  const other = await call("GET", `/api/restaurants/${made.b.id}/support-access`, { token: made.support.accessToken });
  assert.ok([403, 404].includes(other.status), `tenant isolation, got ${other.status}`);
  assert.equal((await call("GET", `/api/restaurants/${made.a.id}/support-access`, { token: made.ownerB.token })).status === 200, false, "another restaurant's owner is refused");
  assert.equal((await call("GET", "/api/admin/restaurants", { token: made.support.accessToken })).status, 403, "the support token is not a platform token");
});

test("the person inside the session can end it, and the token stops working at once", async () => {
  const ended = await call("POST", "/api/auth/support-session/end", { token: made.support.accessToken });
  assert.equal(ended.status, 200);
  assert.equal((await call("GET", "/api/auth/me", { token: made.support.accessToken })).status, 401);
  const record = await prisma.supportSession.findUnique({ where: { id: made.support.supportSession.id } });
  assert.ok(record.endedAt);
  assert.equal(record.endedByUserId, made.ownerA.id);
  assert.equal((await prisma.authSession.findUnique({ where: { id: record.authSessionId } })).revokedReason, "support_session_ended");
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "support.session.ended", entityId: record.id } }));
  assert.equal((await call("POST", "/api/auth/support-session/end", { token: made.ownerA.token })).status, 409, "an ordinary session is not a support session");
});

test("an administrator can list and end sessions; an expired session or a disabled administrator stops access", async () => {
  const s1 = (await open(made.admin.token, made.a.id)).json;
  const list = await call("GET", `/api/admin/support-sessions?restaurantId=${made.a.id}`, { token: made.admin.token });
  assert.equal(list.status, 200);
  assert.ok(list.json.supportSessions.some((row) => row.id === s1.supportSession.id && row.status === "ACTIVE"));
  assert.equal((await call("POST", `/api/admin/support-sessions/${s1.supportSession.id}/end`, { token: made.admin.token, body: { reason: "finished" } })).status, 200);
  assert.equal((await call("GET", "/api/auth/me", { token: s1.accessToken })).status, 401);

  const s2 = (await open(made.admin.token, made.a.id)).json;
  await prisma.$executeRawUnsafe(SQL_GUARD.replace("%s", "DISABLE"));
  await prisma.supportSession.update({ where: { id: s2.supportSession.id }, data: { startedAt: new Date(Date.now() - 3 * 60000), expiresAt: new Date(Date.now() - 1000) } });
  await prisma.$executeRawUnsafe(SQL_GUARD.replace("%s", "ENABLE"));
  const expired = await call("GET", "/api/auth/me", { token: s2.accessToken });
  assert.equal(expired.status, 401);
  assert.equal(expired.json.code, "AUTH_SUPPORT_SESSION_ENDED");

  const s3 = (await open(made.admin.token, made.a.id)).json;
  await prisma.user.update({ where: { id: made.admin.id }, data: { status: "DISABLED" } });
  assert.equal((await call("GET", "/api/auth/me", { token: s3.accessToken })).status, 401, "disabling the administrator cuts off their open support session");
  await prisma.user.update({ where: { id: made.admin.id }, data: { status: "ACTIVE" } });
});

test("support session rows cannot be deleted or rewritten", async () => {
  const row = await prisma.supportSession.findFirst({ where: { endedAt: null, restaurantId: made.a.id } });
  await assert.rejects(() => prisma.supportSession.delete({ where: { id: row.id } }), /cannot be deleted/);
  await assert.rejects(() => prisma.supportSession.update({ where: { id: row.id }, data: { reason: "rewritten history entry here" } }), /cannot be changed/);
  const ended = await prisma.supportSession.findFirst({ where: { endedAt: { not: null }, restaurantId: made.a.id } });
  await assert.rejects(() => prisma.supportSession.update({ where: { id: ended.id }, data: { endReason: "again" } }), /already ended/);
});
