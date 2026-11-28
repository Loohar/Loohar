// Restaurant separation and login sweep. Disposable local database only.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/restaurant-separation-db-test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP restaurant separation DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  STRIPE_CONNECT_SECRET_KEY: "sk_test_local_fake_separation" });
const out = (...a) => process.stdout.write(a.join(" ") + "\n");
console.log = console.info = console.warn = () => {};
const causes = new Map();
console.error = (...a) => { const d = a.find((x) => x && typeof x === "object"); if (d?.status >= 500 || d?.code) causes.set(`${d.method} ${d.route} code=${d.code} ${String(d.message).split("\n").filter(Boolean).pop()?.slice(0, 110)}`, 1); };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => { if (!String(url).startsWith("http://127.0.0.1")) throw new Error("external call blocked in test"); return realFetch(url, options); };

const api = new URL("../apps/api/src/", import.meta.url);
const load = (p) => import(new URL(p, api));
const express = (await import("express")).default;
const bcrypt = (await import("bcrypt")).default;
const { prisma } = await load("config/prisma.js");
const { errorHandler } = await load("middleware/errorHandler.js");
const mfa = await load("services/mfaService.js");

// Mount exactly the /api routers server.js mounts, in the same order (without the global rate limit).
const server_js = readFileSync(new URL("server.js", api), "utf8");
const names = {};
for (const m of server_js.matchAll(/import\s+(\w+)\s+from\s+"\.\/(routes\/\w+\.js)"/g)) names[m[1]] = { file: m[2], key: "default" };
for (const m of server_js.matchAll(/import\s+\{([^}]+)\}\s+from\s+"\.\/(routes\/\w+\.js)"/g)) for (const n of m[1].split(",")) names[n.trim()] = { file: m[2], key: n.trim() };
const app = express(); app.use(express.json({ limit: "1mb" }));
const routes = new Map();
for (const m of server_js.matchAll(/app\.use\("(\/api\/[^"]+)",\s*(\w+)\)/g)) {
  const ref = names[m[2]]; if (!ref) continue;
  app.use(m[1], (await load(ref.file))[ref.key]);
  for (const r of readFileSync(new URL(ref.file, api), "utf8").matchAll(/\w*[Rr]outer\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)) {
    const decl = m[1] + (r[2] === "/" ? "" : r[2]);
    routes.set(`${r[1].toUpperCase()} ${decl}`, { method: r[1].toUpperCase(), decl, file: ref.file });
  }
}
app.use(errorHandler);

const run = `sep${Date.now().toString(36)}`;
const ROLES = ["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_ADMIN", "RESTAURANT_MANAGER", "CASHIER", "KITCHEN_STAFF", "DRIVER", "CUSTOMER"];
let server, base; const T = {};
async function call(method, path, { token, body } = {}) {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}), signal: AbortSignal.timeout(20000) });
  const text = await r.text(); let json = {}; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}
async function seed(label) {
  const mark = `ZZMARK${label}${run}`;
  const restaurant = await prisma.restaurant.create({ data: { name: `${mark} Kitchen`, slug: `${run}-${label}`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT", locations: { create: { name: `${mark} Main` } } }, include: { locations: true } });
  const t = { label, mark, restaurant, users: {}, tokens: {}, login: {} };
  for (const role of ROLES) {
    const password = `Aa1!${randomBytes(18).toString("base64url")}`;
    const user = await prisma.user.create({ data: { email: `${role.toLowerCase().replace(/_/g, "-")}-${label}-${run}@example.test`, passwordHash: await bcrypt.hash(password, 10), name: `${mark} ${role}`, role, restaurantId: restaurant.id, passwordChangedAt: new Date() } });
    if (role !== "CUSTOMER") await prisma.restaurantStaff.create({ data: { restaurantId: restaurant.id, userId: user.id, role, active: true } });
    t.users[role] = { ...user, password };
  }
  t.driver = await prisma.driver.create({ data: { restaurantId: restaurant.id, userId: t.users.DRIVER.id } }).catch(() => null);
  t.customer = await prisma.customer.create({ data: { restaurantId: restaurant.id, name: `${mark} Guest`, email: `guest-${label}-${run}@example.test` } });
  t.category = await prisma.menuCategory.create({ data: { restaurantId: restaurant.id, name: `${mark} Mains` } });
  t.item = await prisma.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: t.category.id, name: `${mark} Plate`, priceCents: 1200 } });
  t.order = await prisma.order.create({ data: { restaurant: { connect: { id: restaurant.id } }, location: { connect: { id: restaurant.locations[0].id } }, customer: { connect: { id: t.customer.id } }, orderNumber: `${mark}-1`, type: "PICKUP", subtotalCents: 1200, totalCents: 1200, items: { create: [{ menuItem: { connect: { id: t.item.id } }, name: `${mark} Plate`, quantity: 1, unitPriceCents: 1200 }] } } });
  t.coupon = await prisma.coupon.create({ data: { restaurantId: restaurant.id, code: `${mark}10`, discountType: "PERCENT", discountValue: 10 } }).catch(() => null);
  return t;
}
async function signIn(t, role) {
  const user = t.users[role];
  const bad = await call("POST", "/api/auth/login", { body: { email: user.email, password: `${user.password}x` } });
  const res = await call("POST", "/api/auth/login", { body: { email: user.email, password: user.password } });
  let token = res.json.token || res.json.accessToken, mfaDone = false;
  if (token && mfa.roleRequiresMfa(role)) {
    const start = await call("POST", "/api/auth/mfa/enroll/start", { token });
    const secret = start.json.enrollment?.secret || start.json.enrollment?.manualEntryKey;
    if (secret) {
      const code = mfa.generateTotp(mfa.base32Decode(secret.replace(/\s/g, "")), mfa.totpStep());
      const done = await call("POST", "/api/auth/mfa/enroll/confirm", { token, body: { code, currentPassword: user.password } });
      if (done.status === 200) { token = done.json.token || done.json.accessToken; mfaDone = true; }
    }
  }
  t.tokens[role] = token;
  t.login[role] = { wrongPassword: bad.status, rightPassword: res.status, token: Boolean(token), mfaRequired: mfa.roleRequiresMfa(role), mfaDone };
}
const snapshot = async (t) => JSON.stringify(await Promise.all([
  prisma.restaurant.findUnique({ where: { id: t.restaurant.id } }),
  prisma.user.findMany({ where: { restaurantId: t.restaurant.id }, select: { id: true, role: true, status: true, name: true, email: true, passwordHash: true, restaurantId: true }, orderBy: { id: "asc" } }),
  ...["restaurantStaff", "customer", "menuCategory", "menuItem", "order", "coupon", "restaurantLocation"].map((m) => prisma[m].findMany({ where: { restaurantId: t.restaurant.id }, orderBy: { id: "asc" } }))
]));
function fill(decl, owner, objects) {
  let first = true;
  return decl.replace(/:(\w+)/g, (_, p) => {
    if (first && /^\/api\/restaurants?\/:/.test(decl)) { first = false; return /slug/i.test(p) ? owner.restaurant.slug : owner.restaurant.id; }
    if (/slug/i.test(p)) return objects.restaurant.slug;
    if (/order/i.test(p)) return objects.order.id;
    if (/categor/i.test(p)) return objects.category.id;
    if (/item/i.test(p)) return objects.item.id;
    if (/customer/i.test(p)) return objects.customer.id;
    if (/employee|user|staff/i.test(p)) return objects.users.CASHIER.id;
    if (/driver/i.test(p)) return objects.driver?.id || objects.users.DRIVER.id;
    if (/promotion|coupon/i.test(p)) return objects.coupon?.id || "missing";
    if (/location/i.test(p)) return objects.restaurant.locations[0].id;
    if (/restaurant/i.test(p)) return objects.restaurant.id;
    return objects.order.id;
  });
}

before(async () => { server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; T.a = await seed("a"); T.b = await seed("b"); });
after(async () => { server?.close(); await prisma.$disconnect(); });

test("every role signs in with its own password, wrong password is refused", async () => {
  for (const role of ROLES) await signIn(T.a, role);
  for (const role of ["TENANT_OWNER", "RESTAURANT_MANAGER"]) await signIn(T.b, role); // stays within the 20-per-window login limit
  for (const t of [T.a, T.b]) for (const [role, r] of Object.entries(t.login)) {
    out(`LOGIN ${t.label} ${role}: wrong=${r.wrongPassword} right=${r.rightPassword} token=${r.token} mfaRequired=${r.mfaRequired} mfaCompleted=${r.mfaDone}`);
  }
  for (const t of [T.a, T.b]) for (const [role, r] of Object.entries(t.login)) {
    assert.equal(r.wrongPassword, 401, `${role} wrong password`);
    assert.ok(r.rightPassword === 200 && r.token, `${role} login`);
    if (r.mfaRequired) assert.ok(r.mfaDone, `${role} two-factor setup`);
  }
});

test("positive control: restaurant A can read its own data", async () => {
  const gets = [...routes.values()].filter((r) => r.method === "GET" && /^\/api\/restaurants?\/:/.test(r.decl));
  for (const role of ["TENANT_OWNER", "RESTAURANT_MANAGER", "CASHIER", "KITCHEN_STAFF"]) {
    const ok = [];
    for (const r of gets) { const res = await call("GET", fill(r.decl, T.a, T.a), { token: T.a.tokens[role] }); if (res.status < 300) ok.push(r.decl.replace(/^\/api\/restaurants?\/:\w+/, "")); }
    out(`OWN-DATA ${role}: ${ok.length} of ${gets.length} read routes returned 2xx: ${[...new Set(ok)].sort().join(" ")}`);
    if (role === "TENANT_OWNER") assert.ok(ok.length >= 10, "positive control too weak");
  }
});

test("restaurant A cannot read or change restaurant B", async () => {
  const before = await snapshot(T.b);
  const leaks = [], changedOk = [], errors = [], tally = {};
  const record = (kind, role, r, res) => {
    const key = res.status < 300 ? "2xx" : [401, 403, 404].includes(res.status) ? "refused" : res.status < 500 ? "4xx-before-or-after-access-check" : "5xx";
    tally[kind] ??= {}; tally[kind][key] = (tally[kind][key] || 0) + 1;
    const line = `${kind} ${role} ${r.method} ${r.decl} -> ${res.status}`;
    if (res.text.includes(T.b.mark)) leaks.push(line); else if (res.status < 300) changedOk.push(line); else if (res.status >= 500) errors.push(`${line} ${res.text.slice(0, 100)}`);
  };
  for (const r of routes.values()) {
    const prefixed = /^\/api\/restaurants?\/:/.test(r.decl);
    const objectRoute = !prefixed && /:/.test(r.decl) && !/^\/api\/(public|registration)\/|\/sites?\/:slug|\/restaurants\/:slug/.test(r.decl);
    for (const role of ROLES) {
      const token = T.a.tokens[role];
      if (prefixed) {
        record("other-restaurant", role, r, await call(r.method, fill(r.decl, T.b, T.b), { token, body: { restaurantId: T.b.restaurant.id } }));
        if ((r.decl.match(/:/g) || []).length > 1) record("own-path-other-object", role, r, await call(r.method, fill(r.decl, T.a, T.b), { token }));
      } else if (objectRoute && !/^\/api\/auth\//.test(r.decl)) {
        record("object-id", role, r, await call(r.method, fill(r.decl, T.b, T.b), { token }));
      } else if (!prefixed && r.method === "GET" && !/^\/api\/(public|registration|auth)/.test(r.decl) && !/:/.test(r.decl)) {
        record("query-override", role, r, await call("GET", `${r.decl}?restaurantId=${T.b.restaurant.id}`, { token }));
      }
    }
  }
  out(`ROUTES in sweep source: ${routes.size}`);
  for (const [k, v] of Object.entries(tally)) out(`SWEEP ${k}: ${JSON.stringify(v)}`);
  out(`LEAKS (response contained restaurant B data): ${leaks.length}`); leaks.forEach((l) => out("  " + l));
  const grouped = {}; for (const l of changedOk) { const [kind, role, m, d, , s] = l.split(" "); (grouped[`${kind} ${m} ${d} ${s}`] ??= []).push(role); }
  out(`2xx without B data: ${Object.keys(grouped).length} route patterns`); for (const [k, v] of Object.entries(grouped)) out(`  ${k} [${v.length} roles: ${v.slice(0, 3).join(",")}]`);
  out(`5xx: ${errors.length}`); [...new Set(errors)].slice(0, 15).forEach((l) => out("  " + l));
  out(`5xx causes: ${causes.size}`); [...causes.keys()].forEach((l) => out("  " + l));
  const unchanged = before === await snapshot(T.b);
  out(`Restaurant B core records unchanged: ${unchanged}`);
  assert.equal(leaks.length, 0, "restaurant B data leaked");
  assert.equal(tally["other-restaurant"]["2xx"] || 0, 0, "a request addressed to restaurant B succeeded");
  assert.ok(unchanged, "restaurant B was modified");
});
