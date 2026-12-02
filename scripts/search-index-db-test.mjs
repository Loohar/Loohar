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
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "production", APP_ENV: "production", JWT_SECRET: "local-search-index-test-secret" });

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const publicRoutes = (await import("../apps/api/src/routes/public.js")).default;
const app = express();
app.use("/api/public", publicRoutes);
app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));

const run = `seo${Date.now().toString(36)}`;
const slug = (label) => `${run}-${label}`;
const made = {};
let server;
let base;
const get = async (path) => { const response = await fetch(base + path); const text = await response.text(); let json = {}; try { json = JSON.parse(text); } catch { /* xml */ } return { status: response.status, text, json }; };

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const create = (label, data) => prisma.restaurant.create({ data: { name: `${run} ${label}`, slug: slug(label), status: "ACTIVE", tenantClassification: "STANDARD", ...data } });
  made.published = await create("published", { websitePublishedAt: new Date() });
  made.unpublished = await create("unpublished", {});
  made.demo = await create("demo", { tenantClassification: "DEMO", websitePublishedAt: new Date() });
  made.internal = await create("internal", { tenantClassification: "INTERNAL_DEVELOPMENT", websitePublishedAt: new Date() });
  made.beta = await create("beta", { tenantClassification: "PRIVATE_BETA", websitePublishedAt: new Date() });
  made.deleted = await create("deleted", { status: "DELETED", websitePublishedAt: new Date() });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test("only a published, active, standard restaurant is in the sitemap and the public listing", async () => {
  const sitemap = await get("/api/public/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.text, new RegExp(`https://loohar.com/${slug("published")}/menu`));
  for (const label of ["unpublished", "demo", "internal", "beta", "deleted"]) assert.ok(!sitemap.text.includes(slug(label)), `${label} must not be listed`);
  assert.ok(sitemap.text.includes("https://loohar.com/discover"));
  const listing = (await get("/api/public/discover")).json.restaurants.map((row) => row.slug);
  assert.ok(listing.includes(slug("published")));
  for (const label of ["unpublished", "demo", "internal", "beta", "deleted"]) assert.ok(!listing.includes(slug(label)), `${label} must not be in the public listing`);
});

test("the page's robots flag follows the same rule, and a change takes effect at once", async () => {
  const flag = async (label) => { const page = await get(`/api/public/restaurants/${slug(label)}`); return page.status === 200 ? page.json.seo.indexable : "not served"; };
  assert.equal(await flag("published"), true);
  assert.notEqual(await flag("demo"), true);
  assert.notEqual(await flag("internal"), true);
  assert.notEqual(await flag("unpublished"), true);
  await prisma.restaurant.update({ where: { id: made.published.id }, data: { tenantClassification: "DEMO" } });
  assert.notEqual(await flag("published"), true, "reclassified as demo");
  assert.ok(!(await get("/api/public/sitemap.xml")).text.includes(slug("published")));
  await prisma.restaurant.update({ where: { id: made.published.id }, data: { tenantClassification: "STANDARD" } });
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
  } finally {
    process.env.APP_ENV = "production";
  }
});
