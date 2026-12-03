// Database-backed test of the tenant indexing policy: which restaurants reach the public sitemap, the
// public listing and the page's own robots flag. Needs a DISPOSABLE local database with migrations:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/search-index-db-test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP search index DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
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
app.use("/api/public", (await import("../apps/api/src/routes/public.js")).default);
app.use(errorHandler);

const run = `seo${Date.now().toString(36)}`;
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

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const create = (label, data) => prisma.restaurant.create({ data: { name: `${run} ${label}`, slug: slug(label), status: "ACTIVE", ...data } });
  const now = new Date();
  made.published = await create("published", { tenantPurpose: "LIVE", websitePublishedAt: now });
  made.unpublished = await create("unpublished", { tenantPurpose: "LIVE" });
  made.test = await create("test", { websitePublishedAt: now }); // no purpose given: defaults to TEST
  made.demo = await create("demo", { tenantPurpose: "DEMO", websitePublishedAt: now });
  made.internal = await create("internal", { tenantPurpose: "INTERNAL", websitePublishedAt: now });
  made.pilotPlain = await create("pilotplain", { tenantPurpose: "PILOT", websitePublishedAt: now });
  made.pilotOk = await create("pilotok", { tenantPurpose: "PILOT", searchIndexingAuthorized: true, websitePublishedAt: now });
  made.betaClass = await create("betaclass", { tenantPurpose: "TEST", tenantClassification: "PRIVATE_BETA", websitePublishedAt: now });
  made.liveInternalClass = await create("liveinternalclass", { tenantPurpose: "LIVE", tenantClassification: "INTERNAL_DEVELOPMENT", websitePublishedAt: now });
  made.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
  made.manager = await makeUser("RESTAURANT_MANAGER", made.published.id, "manager");
  made.deleted = await create("deleted", { status: "DELETED", tenantPurpose: "LIVE", websitePublishedAt: now });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

const EXCLUDED = ["unpublished", "test", "demo", "internal", "pilotplain", "betaclass", "deleted"];
const INCLUDED = ["published", "pilotok", "liveinternalclass"];

test("a new restaurant starts as TEST and is not indexable", () => {
  assert.equal(made.test.tenantPurpose, "TEST");
  assert.equal(made.test.searchIndexingAuthorized, false);
});

test("only published, active LIVE or authorized PILOT restaurants are in the sitemap and the public listing", async () => {
  const sitemap = await get("/api/public/sitemap.xml");
  assert.equal(sitemap.status, 200);
  for (const label of INCLUDED) assert.ok(sitemap.text.includes(`https://loohar.com/${slug(label)}/menu`), `${label} must be listed`);
  for (const label of EXCLUDED) assert.ok(!sitemap.text.includes(slug(label)), `${label} must not be listed`);
  const listing = (await get("/api/public/discover")).json.restaurants.map((row) => row.slug);
  for (const label of INCLUDED) assert.ok(listing.includes(slug(label)), `${label} in the listing`);
  for (const label of EXCLUDED) assert.ok(!listing.includes(slug(label)), `${label} not in the listing`);
});

test("the entitlement classification does not decide indexing", async () => {
  assert.ok((await get("/api/public/sitemap.xml")).text.includes(slug("liveinternalclass")), "LIVE purpose with an internal entitlement class is still indexable");
  assert.ok(!(await get("/api/public/sitemap.xml")).text.includes(slug("betaclass")), "TEST purpose with a private-beta class is not");
});

test("the page robots flag follows the same rule, and a change takes effect at once", async () => {
  const flag = async (label) => { const page = await get(`/api/public/restaurants/${slug(label)}`); return page.status === 200 ? page.json.seo.indexable : "not served"; };
  for (const label of INCLUDED) assert.equal(await flag(label), true, label);
  for (const label of ["test", "demo", "internal", "pilotplain", "betaclass"]) assert.equal(await flag(label), false, label);
  await prisma.restaurant.update({ where: { id: made.published.id }, data: { tenantPurpose: "DEMO" } });
  assert.equal(await flag("published"), false, "demoted");
  assert.ok(!(await get("/api/public/sitemap.xml")).text.includes(slug("published")));
  await prisma.restaurant.update({ where: { id: made.published.id }, data: { tenantPurpose: "LIVE" } });
  assert.equal(await flag("published"), true, "restored");
});

test("the owner's own opt-out and staging both keep a restaurant out", async () => {
  await get(`/api/public/restaurants/${slug("published")}`); // creates the website settings row if needed
  const changed = await prisma.restaurantWebsiteSettings.updateMany({ where: { restaurantId: made.published.id }, data: { indexingEnabled: false } });
  assert.equal(changed.count, 1, "the site has a settings row");
  assert.ok(!(await get("/api/public/sitemap.xml")).text.includes(slug("published")), "opted out of the sitemap");
  assert.equal((await get(`/api/public/restaurants/${slug("published")}`)).json.seo.indexable, false, "and its pages say noindex");
  await prisma.restaurantWebsiteSettings.updateMany({ where: { restaurantId: made.published.id }, data: { indexingEnabled: true } });
  assert.equal((await get(`/api/public/restaurants/${slug("published")}`)).json.seo.indexable, true, "opting back in");
  process.env.APP_ENV = "staging";
  try {
    assert.equal((await get("/api/public/sitemap.xml")).status, 404, "no sitemap on staging");
    assert.equal((await get(`/api/public/restaurants/${slug("published")}`)).json.seo.indexable, false, "never indexable on staging");
    const stagingListing = (await get("/api/public/discover")).json.restaurants.map((row) => row.slug);
    assert.ok(stagingListing.includes(slug("test")), "test restaurants stay discoverable on staging so discovery can be tested");
  } finally {
    process.env.APP_ENV = "production";
  }
});

test("Super Admin sets a tenant's purpose, with a reason, a history and an audit record, and nothing else changes", async () => {
  const id = made.unpublished.id;
  const patch = (body, token = made.admin.token, restaurantId = id) => call("PATCH", `/api/admin/restaurants/${restaurantId}/purpose`, { token, body });
  const snapshot = async () => { const { tenantPurpose, searchIndexingAuthorized, updatedAt, ...rest } = await prisma.restaurant.findUnique({ where: { id } }); return JSON.stringify(rest); };

  await prisma.restaurant.update({ where: { id }, data: { tenantPurpose: "TEST", searchIndexingAuthorized: false } });
  assert.equal((await call("PATCH", `/api/admin/restaurants/${id}/purpose`, { body: { purpose: "LIVE", reason: "nope" } })).status, 401, "signed out");
  assert.equal((await patch({ purpose: "LIVE", reason: "not allowed" }, made.manager.token)).status, 403, "restaurant staff cannot");
  assert.equal((await patch({ purpose: "LIVE", reason: "ab" })).status, 400, "a reason is required");
  assert.equal((await patch({ purpose: "REAL", reason: "unknown purpose" })).status, 400);
  assert.equal(await prisma.tenantPurposeChange.count({ where: { restaurantId: id } }), 0, "refused requests leave no history");

  const before = await snapshot();
  const pilot = await patch({ purpose: "PILOT", searchIndexingAuthorized: true, reason: "First pilot restaurant approved by the owner" });
  assert.equal(pilot.status, 200, pilot.json.error);
  assert.deepEqual([pilot.json.tenantPurpose, pilot.json.searchIndexingAuthorized, pilot.json.indexing.eligibleInProduction], ["PILOT", true, false], "authorized pilot, but not published yet");
  assert.ok(pilot.json.indexing.blockersInProduction.includes("Website is not published"));
  assert.equal(await snapshot(), before, "plan, tax, payment, status, publication and entitlement class are untouched");

  const again = await patch({ purpose: "PILOT", searchIndexingAuthorized: true, reason: "Repeat of the same change" });
  assert.deepEqual([again.status, again.json.unchanged], [200, true]);
  const cleared = await patch({ purpose: "DEMO", searchIndexingAuthorized: true, reason: "Used for demonstrations only" });
  assert.deepEqual([cleared.json.tenantPurpose, cleared.json.searchIndexingAuthorized], ["DEMO", false], "authorization applies to PILOT only");

  const history = await call("GET", `/api/admin/restaurants/${id}/purpose-history`, { token: made.admin.token });
  assert.deepEqual(history.json.changes.map((row) => `${row.fromPurpose}>${row.toPurpose}`), ["TEST>PILOT", "PILOT>DEMO"]);
  assert.equal(history.json.changes[0].changedByUserId, made.admin.id);
  const audit = await prisma.auditLog.findMany({ where: { restaurantId: id, action: "tenant.purpose.changed" } });
  assert.equal(audit.length, 2);
  await assert.rejects(prisma.tenantPurposeChange.update({ where: { id: history.json.changes[0].id }, data: { reason: "edited" } }), /cannot be changed or deleted/);

  const suspended = await prisma.restaurant.create({ data: { name: `${run} suspended`, slug: `${run}-suspended`, status: "SUSPENDED" } });
  const refused = await patch({ purpose: "LIVE", reason: "Trying to promote a suspended tenant" }, made.admin.token, suspended.id);
  assert.deepEqual([refused.status, refused.json.code], [409, "PURPOSE_RESTAURANT_NOT_ACTIVE"]);
  assert.equal((await prisma.restaurant.findUnique({ where: { id: suspended.id } })).tenantPurpose, "TEST");

  const [first, second] = await Promise.all([patch({ purpose: "INTERNAL", reason: "Concurrent change one" }), patch({ purpose: "LIVE", reason: "Concurrent change two" })]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  const final = await prisma.restaurant.findUnique({ where: { id } });
  const last = await prisma.tenantPurposeChange.findFirst({ where: { restaurantId: id }, orderBy: { createdAt: "desc" } });
  assert.equal(final.tenantPurpose, last.toPurpose, "the stored purpose matches the last recorded change");
  assert.equal(await prisma.tenantPurposeChange.count({ where: { restaurantId: id } }), 4, "both concurrent changes were recorded in order");

  const explained = await call("GET", `/api/admin/restaurants/${id}/indexing`, { token: made.admin.token });
  assert.equal(explained.status, 200);
  assert.equal((await call("GET", `/api/admin/restaurants/${id}/indexing`, { token: made.manager.token })).status, 403);
  assert.equal((await call("GET", `/api/admin/restaurants/doesnotexist/indexing`, { token: made.admin.token })).status, 404);
});
