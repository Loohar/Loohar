// Database-backed test of temporary account expiry: a sign-in works before accessExpiresAt, stops after it,
// and an already-issued token stops working the moment the expiry passes. Needs a DISPOSABLE local database:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/account-expiry-db-test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP account expiry DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", APP_ENV: "production", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex")
});
console.log = console.info = console.warn = console.error = () => {};

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const bcrypt = (await import("bcrypt")).default;
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");
const app = express();
app.use(express.json());
app.use("/api/auth", (await import("../apps/api/src/routes/auth.js")).default);
app.use(errorHandler);

const run = `exp${Date.now().toString(36)}`;
let server;
let base;
const call = async (method, path, { token, body } = {}) => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body || {}) });
  let json = {};
  try { json = JSON.parse(await response.text()); } catch { /* not JSON */ }
  return { status: response.status, json };
};
const password = `Aa1!${randomBytes(18).toString("base64url")}`;
async function makeUser(label, accessExpiresAt) {
  return prisma.user.create({ data: { email: `${label}-${run}@example.test`, name: label, role: "CUSTOMER", passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date(), accessExpiresAt } });
}

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await prisma.authSession.deleteMany({ where: { user: { email: { contains: run } } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => {});
  server.close();
  await prisma.$disconnect();
});

test("an account with no expiry signs in normally", async () => {
  const user = await makeUser("noexpiry", null);
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  assert.equal(login.status, 200);
});

test("an account whose expiry is in the future signs in and its token works", async () => {
  const user = await makeUser("future", new Date(Date.now() + 3600_000));
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  assert.equal(login.status, 200);
  const me = await call("GET", "/api/auth/me", { token: login.json.token || login.json.accessToken });
  assert.equal(me.status, 200);
});

test("an account past its expiry cannot sign in", async () => {
  const user = await makeUser("past", new Date(Date.now() - 1000));
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  assert.equal(login.status, 403);
  assert.equal(login.json.code, "AUTH_USER_INACTIVE");
});

test("a token issued before the expiry stops working once the expiry passes", async () => {
  const user = await makeUser("midway", new Date(Date.now() + 3600_000));
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  const token = login.json.token || login.json.accessToken;
  assert.equal((await call("GET", "/api/auth/me", { token })).status, 200);
  await prisma.user.update({ where: { id: user.id }, data: { accessExpiresAt: new Date(Date.now() - 1000) } });
  const after = await call("GET", "/api/auth/me", { token });
  assert.equal(after.status, 403);
  assert.equal(after.json.code, "AUTH_ACCOUNT_EXPIRED");
});

test("a refresh token that has never been used is refused once the account has expired", async () => {
  const user = await makeUser("refresh", new Date(Date.now() + 3600_000));
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  assert.equal(login.status, 200);
  const refreshToken = login.json.refreshToken;
  assert.ok(refreshToken, "a refresh token was issued");
  await prisma.user.update({ where: { id: user.id }, data: { accessExpiresAt: new Date(Date.now() - 1000) } });
  const refreshed = await call("POST", "/api/auth/refresh", { body: { refreshToken } });
  assert.equal(refreshed.status, 403);
  assert.equal(refreshed.json.code, "AUTH_USER_INACTIVE", "refused because the account expired, not because of token replay");
  const session = await prisma.authSession.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
  assert.ok(session.revokedAt, "the session is revoked");
});
