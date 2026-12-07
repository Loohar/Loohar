// Customer account deletion against a DISPOSABLE local PostgreSQL database with migrations applied:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node --test scripts/customer-account-deletion-db-test.mjs
// Refuses to run against anything but a loopback host.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP customer account deletion DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl,
  DIRECT_URL: databaseUrl,
  NODE_ENV: "test",
  EMAIL_PROVIDER: "console",
  JWT_SECRET: "local-deletion-test-access-secret",
  REFRESH_TOKEN_SECRET: "local-deletion-test-refresh-secret",
  MFA_ENCRYPTION_KEY: "local-deletion-test-encryption-key"
});

const express = (await import("express")).default;
const bcrypt = (await import("bcrypt")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const authRoutes = (await import("../apps/api/src/routes/auth.js")).default;
const customerRoutes = (await import("../apps/api/src/routes/customer.js")).default;
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");

const app = express();
app.set("trust proxy", true);
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use("/api/customer", customerRoutes);
app.use(errorHandler);

const runId = `del${Date.now().toString(36)}`;
const PASSWORD = "Loohar-Test-Password-2026!";
let server;
let baseUrl;
let calls = 0;
let restaurantA;
let restaurantB;

async function call(method, path, { token, body } = {}) {
  calls += 1;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.9.${(calls >> 8) & 255}.${calls & 255}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: response.status, body: json };
}

async function makeCustomer(label) {
  const email = `${label}-${runId}@example.test`;
  const user = await prisma.user.create({ data: { email, passwordHash: await bcrypt.hash(PASSWORD, 4), name: label, phone: "555-0100", role: "CUSTOMER", passwordChangedAt: new Date() } });
  const profiles = [];
  for (const restaurant of [restaurantA, restaurantB]) {
    profiles.push(await prisma.customer.create({
      data: { restaurantId: restaurant.id, userId: restaurant === restaurantA ? user.id : null, name: label, email, phone: "555-0100", defaultAddress: "1 Test Street", notes: "allergic", birthday: new Date("1990-01-01"), favoriteItemsJson: ["x"] }
    }));
  }
  return { user, email, linked: profiles[0], guest: profiles[1] };
}

async function makeOrder(customer, restaurant, status = "DELIVERED", number = "1") {
  return prisma.order.create({
    data: { restaurantId: restaurant.id, customerId: customer.id, orderNumber: `${runId}-${number}`, type: "DELIVERY", status, subtotalCents: 1000, taxCents: 80, tipCents: 100, totalCents: 1180, deliveryAddress: "1 Test Street", notes: "ring twice" }
  });
}

const login = (email, password = PASSWORD) => call("POST", "/api/auth/login", { body: { email, password } });

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  restaurantA = await prisma.restaurant.create({ data: { name: `Del A ${runId}`, slug: `${runId}-a`, status: "ACTIVE" } });
  restaurantB = await prisma.restaurant.create({ data: { name: `Del B ${runId}`, slug: `${runId}-b`, status: "ACTIVE" } });
});
after(async () => { server?.close(); await prisma.$disconnect(); });

test("deletion needs authentication and the customer role", async () => {
  assert.equal((await call("POST", "/api/customer/me/delete-account", { body: { password: PASSWORD, confirm: "DELETE" } })).status, 401);
  const staff = await prisma.user.create({ data: { email: `staff-${runId}@example.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), name: "s", role: "RESTAURANT_OWNER", restaurantId: restaurantA.id, passwordChangedAt: new Date() } });
  const session = await login(staff.email);
  assert.equal((await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { password: PASSWORD, confirm: "DELETE" } })).status, 403);
  assert.equal((await prisma.user.findUnique({ where: { id: staff.id } })).status, "ACTIVE");
});

test("a wrong or missing password, or a missing confirmation, deletes nothing and is audited", async () => {
  const c = await makeCustomer("wrongpw");
  const session = await login(c.email);
  const wrong = await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { password: "not-the-password", confirm: "DELETE" } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, "ACCOUNT_DELETE_PASSWORD_INVALID");
  assert.equal((await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { confirm: "DELETE" } })).status >= 400, true);
  assert.equal((await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { password: PASSWORD } })).status >= 400, true);
  const user = await prisma.user.findUnique({ where: { id: c.user.id } });
  assert.equal(user.status, "ACTIVE");
  assert.equal(user.email, c.email);
  assert.equal((await call("GET", "/api/customer/me/orders", { token: session.body.accessToken })).status, 200, "the session still works");
  assert.ok(await prisma.auditLog.findFirst({ where: { actorUserId: c.user.id, action: "customer.account_deletion.rejected" } }));
});

test("an order in progress blocks deletion", async () => {
  const c = await makeCustomer("openorder");
  await makeOrder(c.linked, restaurantA, "PREPARING", "open");
  const session = await login(c.email);
  const refused = await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { password: PASSWORD, confirm: "DELETE" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "ACCOUNT_DELETE_OPEN_ORDERS");
  assert.equal((await prisma.user.findUnique({ where: { id: c.user.id } })).status, "ACTIVE");
});

test("deleting anonymises the profile, keeps financial records, revokes sessions and audits", async () => {
  const c = await makeCustomer("gone");
  const bystander = await makeCustomer("bystander");
  const order = await makeOrder(c.linked, restaurantA, "DELIVERED", "kept");
  await prisma.delivery.create({ data: { restaurantId: restaurantA.id, orderId: order.id, pickupAddress: "Kitchen", dropoffAddress: "1 Test Street", status: "DELIVERED" } });
  const bystanderOrder = await makeOrder(bystander.linked, restaurantA, "DELIVERED", "bystander");
  const first = await login(c.email);
  const second = await login(c.email);
  assert.equal(first.status, 200);

  const result = await call("POST", "/api/customer/me/delete-account", { token: first.body.accessToken, body: { password: PASSWORD, confirm: "DELETE" } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.deleted, true);

  const user = await prisma.user.findUnique({ where: { id: c.user.id } });
  assert.equal(user.status, "DELETED");
  assert.ok(user.deletedAt);
  assert.notEqual(user.email, c.email);
  assert.equal(user.phone, null);
  assert.equal(await bcrypt.compare(PASSWORD, user.passwordHash), false);

  const profile = await prisma.customer.findUnique({ where: { id: c.linked.id } });
  assert.equal(profile.userId, null);
  assert.ok(profile.anonymizedAt);
  for (const field of ["email", "name", "phone", "defaultAddress", "notes"]) assert.notEqual(profile[field], c.linked[field], field);
  assert.equal(profile.birthday, null);
  assert.equal(profile.favoriteItemsJson, null);

  const kept = await prisma.order.findUnique({ where: { id: order.id }, include: { delivery: true } });
  assert.equal(kept.totalCents, 1180, "financial amounts stay");
  assert.equal(kept.taxCents, 80);
  assert.equal(kept.status, "DELIVERED");
  assert.equal(kept.customerId, c.linked.id, "the order stays linked to the anonymised profile");
  assert.equal(kept.deliveryAddress, null);
  assert.equal(kept.notes, null);
  assert.equal(kept.delivery.dropoffAddress, "[removed at customer request]");

  // The same person's guest record at another restaurant is not linked to the account and is untouched.
  const guest = await prisma.customer.findUnique({ where: { id: c.guest.id } });
  assert.equal(guest.email, c.email);
  assert.equal(guest.anonymizedAt, null);
  // Someone else's account and orders are untouched.
  assert.equal((await prisma.user.findUnique({ where: { id: bystander.user.id } })).status, "ACTIVE");
  assert.equal((await prisma.order.findUnique({ where: { id: bystanderOrder.id } })).deliveryAddress, "1 Test Street");
  assert.equal((await prisma.customer.findUnique({ where: { id: bystander.linked.id } })).email, bystander.email);

  assert.equal(await prisma.authSession.count({ where: { userId: c.user.id, revokedAt: null } }), 0);
  assert.equal((await call("GET", "/api/customer/me/orders", { token: first.body.accessToken })).status, 401, "the access token stops working");
  assert.equal((await call("GET", "/api/customer/me/orders", { token: second.body.accessToken })).status, 401, "so does every other device's");
  const refreshed = await call("POST", "/api/auth/refresh", { body: { refreshToken: second.body.refreshToken } });
  assert.equal(refreshed.status >= 400, true, "and refresh tokens");
  assert.equal((await login(c.email)).status >= 400, true);
  assert.equal((await login(user.email)).status >= 400, true);

  const audit = await prisma.auditLog.findFirst({ where: { actorUserId: c.user.id, action: "customer.account_deleted" } });
  assert.ok(audit);
  assert.equal(audit.metadataJson.verification, "password");
  assert.equal(audit.metadataJson.profilesAnonymized, 1);
  assert.doesNotMatch(JSON.stringify(audit.metadataJson), new RegExp(c.email));

  const again = await call("POST", "/api/customer/me/delete-account", { token: first.body.accessToken, body: { password: PASSWORD, confirm: "DELETE" } });
  assert.equal(again.status >= 400, true, "a second request does nothing");
});

test("the original email can register a new account afterwards", async () => {
  const c = await makeCustomer("again");
  const session = await login(c.email);
  assert.equal((await call("POST", "/api/customer/me/delete-account", { token: session.body.accessToken, body: { password: PASSWORD, confirm: "DELETE" } })).status, 200);
  const registered = await call("POST", "/api/auth/register", { body: { email: c.email, password: PASSWORD, name: "New me" } });
  assert.equal(registered.status, 201);
  assert.notEqual(registered.body.user.id, c.user.id);
});
