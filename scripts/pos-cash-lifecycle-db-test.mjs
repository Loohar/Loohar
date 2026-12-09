// End-to-end cash register lifecycle with the temporary testing tax. Disposable local database only.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db \
//   node --experimental-test-module-mocks --test scripts/pos-cash-lifecycle-db-test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, mock, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP POS cash lifecycle DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  LOOHAR_TEST_TAX_ENABLED: "true", LOOHAR_TEST_TAX_RESTAURANT_IDS: ""
});
const quiet = () => {};
console.log = console.info = console.warn = console.error = quiet;

// Plan entitlements are certified by their own suites; this test isolates money behaviour.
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

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api/auth", (await api("routes/auth.js")).default);
app.use("/api/admin", (await api("routes/superAdmin.js")).default);
app.use("/api/kitchen", (await api("routes/kitchen.js")).default);
app.use("/api/restaurants", (await api("routes/pos.js")).default);
app.use("/api/restaurants", (await api("routes/taxProfiles.js")).default);
app.use("/api/restaurants", (await api("routes/restaurant.js")).default);
app.use("/api/public", (await api("routes/public.js")).default);
app.use(errorHandler);

const run = `cash${Date.now().toString(36)}`;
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
  try { json = JSON.parse(text); } catch { /* not JSON, for example XML */ }
  return { status: response.status, json, text };
}

async function makeUser(role, restaurantId, label) {
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const email = `${label}-${run}@example.test`;
  const user = await prisma.user.create({ data: { email, name: label, role, restaurantId, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  if (restaurantId) await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } });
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
  return { ...user, token };
}

const PRICES = { hundred: 10000, twentyFive: 2500, nineteen: 1999, fifty: 5000, ten: 1000, seventyFive: 7500, free: 0 };

async function makeRestaurant(label, classification) {
  const restaurant = await prisma.restaurant.create({
    data: {
      name: `${run} ${label}`, slug: `${run}-${label}`, status: "ACTIVE", tenantClassification: classification,
      locations: { create: { name: "Main", address: "100 Test Street", settingsJson: { city: "Testville", state: "CO", postalCode: "80000", country: "US" } } }
    },
    include: { locations: true }
  });
  const category = await prisma.menuCategory.create({ data: { restaurantId: restaurant.id, name: "Mains" } });
  const items = {};
  for (const [key, priceCents] of Object.entries(PRICES)) {
    items[key] = await prisma.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name: `Item ${key}`, priceCents } });
  }
  return { restaurant, location: restaurant.locations[0], items };
}

const taxPath = (r, suffix) => `/api/restaurants/${r.restaurant.id}/locations/${r.location.id}/tax-profile/${suffix}`;

async function activateTestTax(r, admin, body = {}) {
  const created = await call("POST", taxPath(r, "temporary-test"), { token: admin.token, body });
  if (created.status !== 201) return created;
  return call("POST", taxPath(r, "acknowledge"), { token: admin.token, body: { profileId: created.json.profile.id, configurationVersion: created.json.profile.configurationVersion, confirmed: true } });
}

// A register: device, PIN, unlocked POS session and an open shift on the drawer.
async function openRegister(r, user, label, openingCashCents, existingDevice = null) {
  const prefix = `/api/restaurants/${r.restaurant.id}/pos`;
  const fingerprint = `${run}-${label}`;
  let device = existingDevice;
  if (!device) {
    const registered = await call("POST", `${prefix}/devices`, { token: user.token, headers: { "x-loohar-device-fingerprint": fingerprint }, body: { name: label, deviceType: "MAIN_TERMINAL", locationId: r.location.id } });
    assert.ok(registered.status < 300, `register device: ${registered.status} ${registered.json.code || registered.json.error}`);
    device = registered.json.device;
  }
  const deviceHeaders = { "x-loohar-device-id": device.id, "x-loohar-device-fingerprint": fingerprint };
  const pinned = await call("PATCH", `${prefix}/pin`, { token: user.token, headers: deviceHeaders, body: { pin: "482173", currentPin: "482173" } });
  assert.ok(pinned.status < 300, `set PIN: ${pinned.status} ${pinned.json.code}`);
  const unlocked = await call("POST", `${prefix}/unlock`, { token: user.token, headers: deviceHeaders, body: { pin: "482173" } });
  assert.equal(unlocked.status, 200, `unlock: ${unlocked.json.code}`);
  const headers = { ...deviceHeaders, "x-loohar-pos-session": unlocked.json.posSessionToken };
  const post = (path, body, extra = {}) => call("POST", `${prefix}${path}`, { token: user.token, headers: { ...headers, ...extra }, body });
  const shift = await post("/shifts/clock-in", { cashDrawerId: device.cashDrawerId, openingCashCents });
  assert.ok(shift.status < 300, `clock in: ${shift.status} ${shift.json.code || shift.json.error}`);
  return {
    r, user, device, headers, post, prefix,
    shift: shift.json.shift,
    drawer: () => prisma.cashDrawer.findUnique({ where: { id: device.cashDrawerId } }),
    quote: (lines, extra = {}) => post("/quotes", { orderType: "WALK_IN", locationId: r.location.id, lineItems: lines.map(([key, quantity = 1]) => ({ menuItemId: r.items[key].id, quantity })), ...extra }),
    pay: (quoteId, amountCents) => post("/payments/cash", { quoteId, amountCents }),
    refund: (orderId, amountCents, reason = "Guest returned an item", key = randomBytes(16).toString("hex")) => post("/payments/cash/refund", { orderId, amountCents, reason, reasonCode: "CUSTOMER_COMPLAINT" }, { "idempotency-key": key })
  };
}

const counts = async (restaurantId) => ({
  orders: await prisma.order.count({ where: { restaurantId } }),
  ledger: await prisma.cashLedgerEntry.count({ where: { restaurantId } }),
  refunds: await prisma.restaurantRefund.count({ where: { restaurantId } })
});

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  S.a = await makeRestaurant("a", "INTERNAL_DEVELOPMENT");
  S.b = await makeRestaurant("b", "INTERNAL_DEVELOPMENT");
  S.live = await makeRestaurant("live", "STANDARD");
  S.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
  S.owner = await makeUser("RESTAURANT_ADMIN", S.a.restaurant.id, "owner-a");
  S.manager = await makeUser("RESTAURANT_MANAGER", S.a.restaurant.id, "manager-a");
  S.cashier = await makeUser("CASHIER", S.a.restaurant.id, "cashier-a");
  S.managerB = await makeUser("RESTAURANT_MANAGER", S.b.restaurant.id, "manager-b");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = [S.a.restaurant.id, S.b.restaurant.id, S.live.restaurant.id].join(",");
});

after(async () => {
  server?.close();
  await prisma.$disconnect();
});

test("only a platform administrator can create the testing tax, and never for a real restaurant", async () => {
  const byOwner = await call("POST", taxPath(S.a, "temporary-test"), { token: S.owner.token });
  assert.equal(byOwner.status, 403, "restaurant staff cannot create it");

  const forLive = await call("POST", taxPath(S.live, "temporary-test"), { token: S.admin.token });
  assert.equal(forLive.status, 403, "a STANDARD restaurant is refused even when its id is listed");
  assert.equal(forLive.json.code, "TAX_TEST_PROVIDER_NOT_ALLOWED");

  const listed = process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS;
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = "";
  assert.equal((await call("POST", taxPath(S.a, "temporary-test"), { token: S.admin.token })).status, 403, "unlisted restaurant");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = "*";
  assert.equal((await call("POST", taxPath(S.a, "temporary-test"), { token: S.admin.token })).status, 403, "there is no wildcard");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = listed;
  process.env.LOOHAR_TEST_TAX_ENABLED = "false";
  assert.equal((await call("POST", taxPath(S.a, "temporary-test"), { token: S.admin.token })).status, 403, "switched off");
  process.env.LOOHAR_TEST_TAX_ENABLED = "true";

  for (const r of [S.a, S.b]) {
    const active = await activateTestTax(r, S.admin);
    assert.equal(active.status, 200, `activate: ${active.json.code || active.json.error}`);
    assert.equal(active.json.profile.taxRateBps, 800, "8% unless a rate is chosen");
    assert.equal(active.json.profile.provider, "LOOHAR_TEMPORARY_TEST");
    assert.ok(active.json.profile.expiresAt, "the testing rate always expires");
  }
});

// The owner's required cases at the 8% testing rate. The $100.00 sale stays first: the refund tests use it.
const CASES = [
  { name: "$100.00", lines: [["hundred"]], subtotal: 10000, tax: 800, total: 10800, tender: 12000, change: 1200 },
  { name: "$10.00", lines: [["ten"]], subtotal: 1000, tax: 80, total: 1080, tender: 2000, change: 920 },
  { name: "$25.00", lines: [["twentyFive"]], subtotal: 2500, tax: 200, total: 2700, tender: 3000, change: 300 },
  { name: "$50.00", lines: [["fifty"]], subtotal: 5000, tax: 400, total: 5400, tender: 6000, change: 600 },
  { name: "$19.99 rounds tax up", lines: [["nineteen"]], subtotal: 1999, tax: 160, total: 2159, tender: 2500, change: 341 },
  { name: "$75.00", lines: [["seventyFive"]], subtotal: 7500, tax: 600, total: 8100, tender: 10000, change: 1900 },
  { name: "$50.00 with a $5.00 tip", lines: [["fifty"]], extra: { tipCents: 500 }, subtotal: 5000, tax: 400, total: 5900, tender: 6000, change: 100 },
  { name: "$100.00 less a $10.00 discount", lines: [["hundred"]], extra: { discountCents: 1000 }, subtotal: 10000, tax: 720, total: 9720, tender: 10000, change: 280 },
  { name: "exact cash, several items and quantities", lines: [["twentyFive", 2], ["nineteen", 1]], subtotal: 6999, tax: 560, total: 7559, tender: 7559, change: 0 }
];

test("the required cash cases calculate, settle and record correctly", async () => {
  S.till = await openRegister(S.a, S.manager, "till-a", 20000);
  S.sales = [];
  let drawerExpected = 20000;
  for (const c of CASES) {
    const quoted = await S.till.quote(c.lines, c.extra);
    assert.equal(quoted.status, 201, `${c.name}: quote ${quoted.json.code || quoted.json.error}`);
    const quote = quoted.json.quote;
    assert.deepEqual([quote.subtotalCents, quote.taxCents, quote.totalCents], [c.subtotal, c.tax, c.total], c.name);
    const paid = await S.till.pay(quote.id, c.tender);
    assert.equal(paid.status, 201, `${c.name}: pay ${paid.json.code || paid.json.error}`);
    assert.equal(paid.json.changeDueCents, c.change, `${c.name}: change`);
    drawerExpected += c.total;
    assert.equal((await S.till.drawer()).currentBalanceCents, drawerExpected, `${c.name}: drawer`);
    const order = await prisma.order.findUnique({ where: { id: paid.json.order.id }, include: { payment: true, restaurantOrderPayment: true, taxSnapshot: true } });
    assert.deepEqual(
      [order.taxCents, order.totalCents, order.payment.status, order.payment.amountCents, order.restaurantOrderPayment.status, order.taxSnapshot.taxRateBps, order.taxSnapshot.taxCents, order.taxSnapshot.provider],
      [c.tax, c.total, "PAID", c.total, "PAID", 800, c.tax, "LOOHAR_TEMPORARY_TEST"], `${c.name}: stored records`);
    assert.ok(order.taxSnapshot.createdAt);
    S.sales.push({ ...c, quoteId: quote.id, orderId: order.id });
  }
  S.salesTotal = S.sales.reduce((sum, sale) => sum + sale.total, 0);
});

test("client-supplied tax and totals are ignored", async () => {
  const quoted = await S.till.quote([["hundred"]], { taxCents: 0, totalCents: 1, taxRateBps: 0 });
  assert.deepEqual([quoted.json.quote.taxCents, quoted.json.quote.totalCents], [800, 10800]);
});

test("receipts mark the testing rate", async () => {
  const receipt = await call("GET", `/api/restaurants/${S.a.restaurant.id}/orders/${S.sales[0].orderId}/receipt`, { token: S.manager.token });
  assert.equal(receipt.status, 200, `receipt ${receipt.json.error}`);
  const document = receipt.json.receipt?.text ? receipt.json.receipt : receipt.json;
  assert.ok(document.text.totals.some(([label, value]) => label === "Tax (TEST RATE)" && value === "$8.00"), JSON.stringify(document.text.totals));
  assert.match(document.text.notice, /TEST TAX RATE/);
});

test("insufficient, negative and fractional tenders are rejected and record nothing", async () => {
  const quote = (await S.till.quote([["hundred"]])).json.quote;
  const beforeCounts = await counts(S.a.restaurant.id);
  const drawerBefore = (await S.till.drawer()).currentBalanceCents;
  for (const [tender, code] of [[10799, "POS_CASH_TENDER_INSUFFICIENT"], [0, "POS_CASH_TENDER_INSUFFICIENT"], [-100, "POS_CASH_TENDER_INVALID"], [10800.5, "POS_CASH_TENDER_INVALID"], [1e300, "POS_CASH_TENDER_INVALID"]]) {
    const attempt = await S.till.pay(quote.id, tender);
    assert.equal(attempt.status, 400, `tender ${tender}: ${attempt.status}`);
    assert.equal(attempt.json.code, code, `tender ${tender}`);
  }
  assert.deepEqual(await counts(S.a.restaurant.id), beforeCounts);
  assert.equal((await S.till.drawer()).currentBalanceCents, drawerBefore);
});

test("resubmitting and double-tapping one sale charges it once", async () => {
  const quote = (await S.till.quote([["twentyFive"]])).json.quote;
  const beforeCounts = await counts(S.a.restaurant.id);
  const drawerBefore = (await S.till.drawer()).currentBalanceCents;
  const burst = await Promise.all(Array.from({ length: 5 }, () => S.till.pay(quote.id, 3000)));
  const succeeded = burst.filter((r) => r.status < 300);
  assert.ok(succeeded.length >= 1, `no attempt succeeded: ${burst.map((r) => `${r.status} ${r.json.code}`).join(", ")}`);
  assert.ok(burst.every((r) => r.status < 500), "no server errors");
  assert.equal(new Set(succeeded.map((r) => r.json.order.id)).size, 1);
  // A browser refresh or retry after the response was lost sends the same quote again.
  const retry = await S.till.pay(quote.id, 3000);
  assert.ok(retry.status < 300);
  assert.equal(retry.json.order.id, succeeded[0].json.order.id);
  const afterCounts = await counts(S.a.restaurant.id);
  assert.equal(afterCounts.orders - beforeCounts.orders, 1);
  assert.equal(afterCounts.ledger - beforeCounts.ledger, 1);
  assert.equal((await S.till.drawer()).currentBalanceCents - drawerBefore, 2700);
  S.salesTotal += 2700;
});

test("separate sales paid at the same moment all succeed and add up", async () => {
  const quotes = [];
  for (let i = 0; i < 6; i += 1) quotes.push((await S.till.quote([["twentyFive"]])).json.quote);
  const drawerBefore = (await S.till.drawer()).currentBalanceCents;
  const results = await Promise.all(quotes.map((quote) => S.till.pay(quote.id, 3000)));
  assert.deepEqual(results.map((r) => r.status), Array(6).fill(201), results.map((r) => `${r.status} ${r.json.code || r.json.error || ""}`).join(", "));
  assert.equal(new Set(results.map((r) => r.json.order.orderNumber)).size, 6, "order numbers are unique");
  assert.equal((await S.till.drawer()).currentBalanceCents - drawerBefore, 6 * 2700);
  S.salesTotal += 6 * 2700;
});

test("cash refunds need permission, a reason and a key, and keep the original sale", async () => {
  const sale = S.sales[0];
  const cashierTill = await openRegister(S.a, S.cashier, "till-a", 0, S.till.device);
  S.cashierTill = cashierTill;
  const byCashier = await cashierTill.refund(sale.orderId, 1000);
  assert.equal(byCashier.status, 403, `a cashier without the permission: ${byCashier.status} ${byCashier.json.code}`);

  assert.equal((await S.till.refund(sale.orderId, 1000, "  ")).json.code, "POS_CASH_REFUND_REASON_REQUIRED");
  assert.equal((await S.till.refund(sale.orderId, -1)).json.code, "POS_CASH_REFUND_AMOUNT_INVALID");
  assert.equal((await S.till.refund(sale.orderId, 0)).json.code, "POS_CASH_REFUND_AMOUNT_INVALID");
  assert.equal((await S.till.refund(sale.orderId, 10.5)).json.code, "POS_CASH_REFUND_AMOUNT_INVALID");
  assert.equal((await S.till.post("/payments/cash/refund", { orderId: sale.orderId, amountCents: 100, reason: "no key", reasonCode: "CUSTOMER_COMPLAINT" })).json.code, "REFUND_IDEMPOTENCY_KEY_REQUIRED");
  assert.equal((await S.till.refund(sale.orderId, 10801)).json.code, "POS_CASH_REFUND_EXCEEDS_BALANCE");
  assert.equal((await counts(S.a.restaurant.id)).refunds, 0);

  const original = await prisma.restaurantOrderPayment.findUnique({ where: { orderId: sale.orderId } });
  const drawerBefore = (await S.till.drawer()).currentBalanceCents;
  const key = randomBytes(16).toString("hex");
  const partial = await S.till.refund(sale.orderId, 1000, "Guest returned an item", key);
  assert.equal(partial.status, 201, `${partial.json.code} ${partial.json.error}`);
  assert.deepEqual([partial.json.paymentStatus, partial.json.remainingCents, partial.json.refundTaxShareCents], ["PARTIALLY_REFUNDED", 9800, 74]);

  const replay = await S.till.refund(sale.orderId, 1000, "Guest returned an item", key);
  assert.deepEqual([replay.status, replay.json.refund.id], [200, partial.json.refund.id]);
  assert.equal((await S.till.refund(sale.orderId, 2000, "Different amount", key)).json.code, "REFUND_IDEMPOTENCY_KEY_REUSED");
  assert.equal((await S.till.drawer()).currentBalanceCents, drawerBefore - 1000);

  const racing = await Promise.all(Array.from({ length: 4 }, () => S.till.refund(sale.orderId, 4000)));
  assert.equal(racing.filter((r) => r.status === 201).length, 2, racing.map((r) => `${r.status} ${r.json.code}`).join(", "));
  assert.ok(racing.every((r) => r.status === 201 || r.status === 409));
  const rest = await S.till.refund(sale.orderId, 1800);
  assert.deepEqual([rest.status, rest.json.paymentStatus, rest.json.remainingCents], [201, "REFUNDED", 0]);
  assert.equal((await S.till.refund(sale.orderId, 1)).status, 409);

  const after = await prisma.restaurantOrderPayment.findUnique({ where: { orderId: sale.orderId }, include: { refunds: true } });
  assert.deepEqual(
    [after.totalCents, after.taxCents, after.subtotalCents, after.paidAt.toISOString()],
    [original.totalCents, original.taxCents, original.subtotalCents, original.paidAt.toISOString()], "the original sale is unchanged");
  assert.equal(after.refunds.reduce((sum, refund) => sum + refund.amountCents, 0), 10800);
  assert.equal((await prisma.payment.findUnique({ where: { orderId: sale.orderId } })).status, "REFUNDED");
  const audits = await prisma.auditLog.findMany({ where: { restaurantId: S.a.restaurant.id, action: "pos.cash.refunded" }, orderBy: { createdAt: "asc" } });
  assert.equal(audits.length, 4);
  assert.equal(audits.reduce((sum, row) => sum + row.metadataJson.refundTaxShareCents, 0), 800, "tax shares add up to the tax collected");
  assert.ok(audits.every((row) => row.actorUserId === S.manager.id && row.metadataJson.reason && row.metadataJson.originalTotalCents === 10800));
  S.refundTotal = 10800;
});

test("priced modifiers are added on the server before tax", async () => {
  const item = S.a.items.ten;
  const group = await prisma.menuItemOptionGroup.create({ data: { menuItemId: item.id, name: "Extras", minSelect: 0, maxSelect: 2 } });
  const cheese = await prisma.menuItemOption.create({ data: { menuItemId: item.id, optionGroupId: group.id, name: "Cheese", priceCents: 150 } });
  const quoted = await S.till.quote([], { lineItems: [{ menuItemId: item.id, quantity: 2, modifierSelections: [{ modifierGroupId: group.id, modifierOptionId: cheese.id }] }] });
  assert.equal(quoted.status, 201, `${quoted.json.code || quoted.json.error}`);
  assert.deepEqual([quoted.json.quote.subtotalCents, quoted.json.quote.taxCents, quoted.json.quote.totalCents], [2300, 184, 2484]);
  const paid = await S.till.pay(quoted.json.quote.id, 2500);
  assert.deepEqual([paid.status, paid.json.changeDueCents], [201, 16]);
  S.salesTotal += 2484;
});

test("a rate change applies to new sales only; old sales and their refunds keep the original tax", async () => {
  for (const taxRateBps of [-1, 2001, 8.5, "800"]) {
    const refused = await call("POST", taxPath(S.a, "temporary-test"), { token: S.admin.token, body: { taxRateBps } });
    assert.equal(refused.status, 400, `rate ${taxRateBps}: ${refused.status}`);
  }
  assert.equal((await call("POST", taxPath(S.a, "temporary-test"), { token: S.owner.token, body: { taxRateBps: 0 } })).status, 403, "an owner cannot set the rate");
  const staleQuote = (await S.till.quote([["twentyFive"]])).json.quote;
  const changed = await activateTestTax(S.a, S.admin, { taxRateBps: 700 });
  assert.equal(changed.status, 200, `${changed.json.code || changed.json.error}`);
  const fresh = (await S.till.quote([["hundred"]])).json.quote;
  assert.deepEqual([fresh.taxCents, fresh.totalCents], [700, 10700]);
  const atNewRate = await S.till.pay(fresh.id, 10700);
  assert.equal(atNewRate.status, 201, `${atNewRate.json.code || atNewRate.json.error}`);
  S.salesTotal += 10700;
  // A total shown before the change is settled at the rate it showed, or refused; never silently repriced.
  const stale = await S.till.pay(staleQuote.id, 3000);
  if (stale.status === 201) {
    assert.equal(stale.json.order.totalCents, 2700);
    S.salesTotal += 2700;
  } else assert.equal(stale.status, 409, `${stale.status} ${stale.json.code}`);

  const old = S.sales.find((sale) => sale.name === "$75.00");
  const snapshot = await prisma.orderTaxSnapshot.findFirst({ where: { orderId: old.orderId } });
  assert.deepEqual([snapshot.taxRateBps, snapshot.taxCents], [800, 600]);
  const refund = await S.till.refund(old.orderId, 4050, "Half the meal was returned");
  assert.deepEqual([refund.status, refund.json.refundTaxShareCents], [201, 300], "the refund carries the tax charged at the time");
  S.extraRefunds = 4050;
  assert.equal((await activateTestTax(S.a, S.admin)).status, 200, "back to 8%");
  assert.equal((await S.till.quote([["hundred"]])).json.quote.taxCents, 800);
});

test("two registers taking cash at the same moment keep separate drawers that add up", async () => {
  const second = await openRegister(S.a, S.owner, "till-a-two", 10000);
  const quotesFor = async (till) => { const list = []; for (let i = 0; i < 4; i += 1) list.push((await till.quote([["ten"]])).json.quote); return list; };
  const [firstQuotes, secondQuotes] = [await quotesFor(S.till), await quotesFor(second)];
  const before = (await S.till.drawer()).currentBalanceCents;
  const results = await Promise.all([...firstQuotes.map((q) => S.till.pay(q.id, 2000)), ...secondQuotes.map((q) => second.pay(q.id, 2000))]);
  assert.deepEqual(results.map((r) => r.status), Array(8).fill(201), results.map((r) => `${r.status} ${r.json.code || ""}`).join(", "));
  assert.equal(new Set(results.map((r) => r.json.order.orderNumber)).size, 8);
  assert.equal((await S.till.drawer()).currentBalanceCents - before, 4 * 1080);
  assert.equal((await second.drawer()).currentBalanceCents, 10000 + 4 * 1080);
  S.salesTotal += 8 * 1080;
  S.secondTillSales = 4 * 1080;
  const closed = await second.post(`/shifts/${second.shift.id}/clock-out`, { closingCashCents: 10000 + 4 * 1080 });
  assert.deepEqual([closed.status, closed.json.shift.discrepancyCents], [200, 0], closed.json.error);
});

test("a sale survives a server restart between the total and the payment", async () => {
  const quote = (await S.till.quote([["twentyFive"]])).json.quote;
  await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const paid = await S.till.pay(quote.id, 2700);
  assert.deepEqual([paid.status, paid.json.changeDueCents], [201, 0]);
  const again = await S.till.pay(quote.id, 2700);
  assert.equal(again.json.order.id, paid.json.order.id);
  S.salesTotal += 2700;
});

test("another restaurant cannot refund or read this sale", async () => {
  const tillB = await openRegister(S.b, S.managerB, "till-b", 50000);
  const attempt = await tillB.refund(S.sales[1].orderId, 100);
  assert.equal(attempt.status, 404);
  const throughA = await call("POST", `/api/restaurants/${S.a.restaurant.id}/pos/payments/cash/refund`, { token: S.managerB.token, headers: { ...tillB.headers, "idempotency-key": randomBytes(16).toString("hex") }, body: { orderId: S.sales[1].orderId, amountCents: 100, reason: "cross tenant", reasonCode: "CUSTOMER_COMPLAINT" } });
  assert.ok([401, 403, 404].includes(throughA.status), `cross-restaurant path returned ${throughA.status}`);
  assert.equal((await tillB.drawer()).currentBalanceCents, 50000);
});

test("withdrawing authorization stops sales: the testing rate never lingers", async () => {
  const listed = process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS;
  const expectBlocked = async (label) => {
    const quoted = await S.till.quote([["hundred"]]);
    assert.equal(quoted.status, 409, `${label}: ${quoted.status}`);
    assert.equal(quoted.json.code, "POS_TAX_CONFIGURATION_REQUIRED", label);
  };
  process.env.LOOHAR_TEST_TAX_ENABLED = "false";
  await expectBlocked("switched off");
  process.env.LOOHAR_TEST_TAX_ENABLED = "true";
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = S.b.restaurant.id;
  await expectBlocked("removed from the list");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS = listed;
  await prisma.restaurant.update({ where: { id: S.a.restaurant.id }, data: { tenantClassification: "STANDARD" } });
  await expectBlocked("restaurant became a real one");
  await prisma.restaurant.update({ where: { id: S.a.restaurant.id }, data: { tenantClassification: "INTERNAL_DEVELOPMENT" } });
  assert.equal((await S.till.quote([["hundred"]])).status, 201);
});

test("daily reporting agrees with the register", async () => {
  const report = await call("GET", `/api/restaurants/${S.a.restaurant.id}/reporting/daily`, { token: S.manager.token });
  assert.equal(report.status, 200, report.json.error);
  const summary = report.json.report || report.json.summary || report.json;
  S.refundTotal += S.extraRefunds;
  assert.equal(summary.payments.collectedCents, S.salesTotal);
  assert.equal(summary.refunds.amountCents, S.refundTotal);
  const snapshots = await prisma.orderTaxSnapshot.aggregate({ where: { restaurantId: S.a.restaurant.id }, _sum: { taxCents: true } });
  assert.equal(summary.sales.taxCents, snapshots._sum.taxCents, "reported tax equals the tax stored with each sale");
  assert.equal(summary.payments.taxCollectedCents, snapshots._sum.taxCents);
  assert.equal(summary.reconciliation.netCollectedCents, S.salesTotal - S.refundTotal);
});

test("the platform administrator report equals the underlying records", async () => {
  const id = S.a.restaurant.id;
  const get = (path, user = S.admin) => call("GET", `/api/admin/financials${path}`, { token: user?.token });
  const response = await get(`/restaurants/${id}/report?group=hour`);
  assert.equal(response.status, 200, response.json.error);
  const report = response.json;
  const payments = await prisma.restaurantOrderPayment.findMany({ where: { restaurantId: id, status: { in: ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] } } });
  const refunds = await prisma.restaurantRefund.findMany({ where: { restaurantId: id, status: "SUCCEEDED" } });
  const add = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
  const t = report.totals;
  assert.deepEqual(
    [t.saleCount, t.collectedCents, t.grossSalesCents, t.discountCents, t.taxCollectedCents, t.tipsCents, t.refundCount, t.refundedCents],
    [payments.length, S.salesTotal, add(payments, "subtotalCents"), add(payments, "discountCents"), add(payments, "taxCents"), add(payments, "restaurantTipCents") + add(payments, "driverTipCents"), refunds.length, S.refundTotal]);
  assert.deepEqual([t.cashSalesCents, t.cashRefundsCents, t.netCashCents, t.cardSalesCents, t.otherSalesCents, t.feeCents], [S.salesTotal, S.refundTotal, S.salesTotal - S.refundTotal, 0, 0, 0]);
  // Net sales, net tax and refunded tips together account for every cent kept.
  assert.equal(t.netSalesCents + t.netTaxCents + t.tipsCents - t.tipsRefundedCents, t.netCollectedCents);
  for (const field of ["collectedCents", "netSalesCents", "netTaxCents", "refundedCents"]) {
    assert.equal(add(report.series, field), t[field], `hourly ${field} adds up`);
  }
  assert.equal(add(report.tax.byRate, "taxCents"), t.taxCollectedCents);
  assert.ok(report.tax.byRate.every((row) => row.testing), "testing tax is labelled");
  assert.deepEqual(report.tax.byRate.map((row) => row.rateBps).sort(), [700, 800]);
  assert.equal(add(report.employees, "collectedCents"), t.collectedCents);
  assert.equal(add(report.employees, "refundsProcessedCents"), t.refundedCents);
  assert.equal(report.employees.find((row) => row.userId === S.owner.id).collectedCents, S.secondTillSales);
  const drawers = await prisma.cashDrawer.findMany({ where: { restaurantId: id } });
  assert.equal(add(report.cash.drawers, "currentBalanceCents"), add(drawers, "currentBalanceCents"));
  assert.equal(report.restaurant.testRestaurant, true);
  assert.deepEqual(report.integrity, [], JSON.stringify(report.integrity));

  const overview = (await get("/overview")).json;
  const row = overview.restaurants.find((entry) => entry.id === id);
  assert.deepEqual(row.totals, t, "the overview row equals the restaurant report");
  const other = overview.restaurants.find((entry) => entry.id === S.b.restaurant.id);
  assert.equal(other.totals.collectedCents, 0, "one restaurant's sales never appear under another");
  assert.ok(overview.test.collectedCents >= t.collectedCents, "test restaurants are totalled apart");
  assert.equal(overview.restaurants.filter((entry) => !entry.testRestaurant).reduce((total, entry) => total + entry.totals.collectedCents, 0), overview.commercial.collectedCents);
  const empty = (await get(`/restaurants/${id}/report?from=2001-01-01&to=2001-01-31`)).json;
  assert.deepEqual([empty.totals.saleCount, empty.totals.collectedCents, empty.series.length], [0, 0, 0]);
});

test("a record that disagrees is reported, not hidden", async () => {
  const id = S.a.restaurant.id;
  const sale = S.sales[1];
  const original = await prisma.orderTaxSnapshot.findUnique({ where: { orderId: sale.orderId } });
  await prisma.orderTaxSnapshot.update({ where: { orderId: sale.orderId }, data: { taxCents: original.taxCents + 1 } });
  const ledger = await prisma.cashLedgerEntry.findFirst({ where: { orderId: S.sales[2].orderId, entryType: "SALE_CASH" } });
  await prisma.cashLedgerEntry.update({ where: { id: ledger.id }, data: { amountCents: ledger.amountCents - 1 } });
  try {
    const report = (await call("GET", `/api/admin/financials/restaurants/${id}/report`, { token: S.admin.token })).json;
    assert.deepEqual(report.integrity.map((finding) => [finding.code, finding.count]), [["TAX_RECORD_MISMATCH", 1], ["CASH_LEDGER_SALE_MISMATCH", 1]]);
  } finally {
    await prisma.orderTaxSnapshot.update({ where: { orderId: sale.orderId }, data: { taxCents: original.taxCents } });
    await prisma.cashLedgerEntry.update({ where: { id: ledger.id }, data: { amountCents: ledger.amountCents } });
  }
});

test("an old sale can be found, and exports are recorded", async () => {
  const id = S.a.restaurant.id;
  const base = `/api/admin/financials/restaurants/${id}/transactions`;
  const sale = S.sales[4];
  const order = await prisma.order.findUnique({ where: { id: sale.orderId } });
  const byNumber = (await call("GET", `${base}?query=${encodeURIComponent(order.orderNumber)}`, { token: S.admin.token })).json;
  assert.deepEqual([byNumber.total, byNumber.transactions[0].orderId, byNumber.transactions[0].totalCents], [1, sale.orderId, 2159]);
  const byAmount = (await call("GET", `${base}?query=21.59`, { token: S.admin.token })).json;
  assert.ok(byAmount.transactions.some((row) => row.orderId === sale.orderId));
  const paged = (await call("GET", `${base}?pageSize=200`, { token: S.admin.token })).json;
  assert.equal(paged.total, paged.transactions.length);
  const wrongRestaurant = (await call("GET", `/api/admin/financials/restaurants/${S.b.restaurant.id}/transactions?query=${sale.orderId}`, { token: S.admin.token })).json;
  assert.equal(wrongRestaurant.total, 0);
  assert.equal((await call("GET", `/api/admin/financials/restaurants/${id}/report?locationId=${S.b.location.id}`, { token: S.admin.token })).status, 404);

  const exported = await call("GET", `${base}/export`, { token: S.admin.token });
  assert.equal(exported.status, 200, exported.json.error);
  assert.equal(exported.json.rowCount, paged.total);
  assert.equal(exported.json.csv.split("\r\n").length, paged.total + 1);
  assert.equal(await prisma.auditLog.count({ where: { action: "admin.financials.exported", actorUserId: S.admin.id, restaurantId: id } }), 1);
});

test("restaurant staff and anonymous callers get no platform financial data", async () => {
  const id = S.a.restaurant.id;
  const paths = ["/overview", `/restaurants/${id}/report`, `/restaurants/${id}/transactions`, `/restaurants/${id}/transactions/export`];
  for (const path of paths) {
    for (const [label, user] of [["owner", S.owner], ["manager", S.manager], ["cashier", S.cashier], ["another restaurant", S.managerB]]) {
      assert.equal((await call("GET", `/api/admin/financials${path}`, { token: user.token })).status, 403, `${label} ${path}`);
    }
    assert.equal((await call("GET", `/api/admin/financials${path}`)).status, 401, `anonymous ${path}`);
  }
});

test("closing the drawer needs a real count and reports the true difference", async () => {
  // The cashier joined the same drawer, so the manager's close is not the last one out.
  const shifts = await prisma.employeeShift.findMany({ where: { restaurantId: S.a.restaurant.id, status: "OPEN" }, orderBy: { openedAt: "asc" } });
  assert.equal(shifts.length, 2);
  const cashierShift = shifts.find((shift) => shift.employeeUserId === S.cashier.id);
  const shared = await S.till.post(`/shifts/${cashierShift.id}/clock-out`, {});
  assert.equal(shared.status, 200, `leaving a shared drawer needs no count: ${shared.json.code}`);
  assert.equal(shared.json.shift.discrepancyCents, null);

  const expected = 20000 + S.salesTotal - S.secondTillSales - S.refundTotal;
  for (const body of [{}, { closingCashCents: null }, { closingCashCents: -1 }, { closingCashCents: "1000" }]) {
    const refused = await S.till.post(`/shifts/${S.till.shift.id}/clock-out`, body);
    assert.equal(refused.status, 400, `${JSON.stringify(body)} -> ${refused.status}`);
  }
  assert.equal((await S.till.drawer()).status, "OPEN", "a refused close changes nothing");

  const closed = await S.till.post(`/shifts/${S.till.shift.id}/clock-out`, { closingCashCents: expected - 500 });
  assert.equal(closed.status, 200, closed.json.error);
  assert.deepEqual([closed.json.shift.expectedCashCents, closed.json.shift.discrepancyCents], [expected, -500]);
  const session = await prisma.cashDrawerSession.findFirst({ where: { cashDrawerId: S.till.device.cashDrawerId }, orderBy: { openedAt: "desc" } });
  assert.deepEqual([session.expectedCashCents, session.closingCashCents, session.discrepancyCents], [expected, expected - 500, -500]);
  assert.equal((await S.till.drawer()).currentBalanceCents, expected - 500);
});

test("the next drawer session starts clean", async () => {
  const next = await S.till.post("/shifts/clock-in", { cashDrawerId: S.till.device.cashDrawerId, openingCashCents: 15000 });
  assert.ok(next.status < 300, next.json.code);
  const quote = (await S.till.quote([["hundred"]])).json.quote;
  assert.equal((await S.till.pay(quote.id, 11000)).status, 201);
  const closed = await S.till.post(`/shifts/${next.json.shift.id}/clock-out`, { closingCashCents: 25800 });
  assert.deepEqual([closed.json.shift.expectedCashCents, closed.json.shift.discrepancyCents], [25800, 0]);
});

const MANAGEMENT_PAGES = ["settings", "settings/audit", "dashboard", "profile", "menu/items", "orders", "staff", "employees", "customers", "coupons", "loyalty", "inventory", "reporting/payments", "reporting/daily", "reports/sales", "analytics", "locations", "tax-profiles"];

test("owners and managers can add a server; the server account is frontline staff", async () => {
  for (const [label, actor] of [["owner", S.owner], ["manager", S.manager]]) {
    const created = await call("POST", `/api/restaurants/${S.a.restaurant.id}/employees`, { token: actor.token, body: { name: `New server by ${label}`, email: `new-server-${label}-${run}@example.test`, role: "SERVER" } });
    assert.equal(created.status, 201, `${label}: ${created.json.code || created.json.error}`);
    assert.equal(created.json.employee.role, "SERVER", "not silently turned into another role");
    const staff = await prisma.restaurantStaff.findUnique({ where: { userId: created.json.employee.id } });
    assert.equal(staff.role, "SERVER");
  }
  S.server = await makeUser("SERVER", S.a.restaurant.id, "server-a");
});

test("management pages refuse servers and cashiers, and the same pages open for a manager", async () => {
  const id = S.a.restaurant.id;
  for (const page of MANAGEMENT_PAGES) {
    const path = `/api/restaurants/${id}/${page}`;
    assert.equal((await call("GET", path, { token: S.manager.token })).status, 200, `the page exists: ${page}`);
    for (const [label, user] of [["server", S.server], ["cashier", S.cashier]]) {
      assert.equal((await call("GET", path, { token: user.token })).status, 403, `${label} ${page}`);
    }
  }
  const writes = [["POST", "menu/items"], ["PATCH", "profile"], ["POST", "employees"], ["POST", "staff"], ["POST", "coupons"], ["PATCH", "settings/payments"]];
  for (const [method, page] of writes) {
    assert.equal((await call(method, `/api/restaurants/${id}/${page}`, { token: S.server.token, body: { name: "x", role: "RESTAURANT_MANAGER" } })).status, 403, `server ${method} ${page}`);
  }
  assert.equal((await call("GET", `/api/admin/financials/restaurants/${id}/report`, { token: S.server.token })).status, 403);
  assert.equal((await call("GET", `/api/restaurants/${S.b.restaurant.id}/pos/config`, { token: S.server.token })).status, 403, "another restaurant's register");
  const registered = await call("POST", `/api/restaurants/${id}/pos/devices`, { token: S.server.token, headers: { "x-loohar-device-fingerprint": `${run}-rogue` }, body: { name: "rogue", deviceType: "MAIN_TERMINAL", locationId: S.a.location.id } });
  assert.equal(registered.status, 403, "a server cannot enrol a device");
});

test("the kitchen screen is for kitchen staff and managers, not cashiers or servers", async () => {
  const path = `/api/kitchen/${S.a.restaurant.id}/orders`;
  S.cook = await makeUser("KITCHEN_STAFF", S.a.restaurant.id, "cook-a");
  for (const [label, user, status] of [["manager", S.manager, 200], ["kitchen", S.cook, 200], ["cashier", S.cashier, 403], ["server", S.server, 403]]) {
    const response = await call("GET", path, { token: user.token });
    assert.equal(response.status, status, `${label}: ${response.status} ${response.json.code || response.json.error || ""}`);
  }
});

test("a server takes orders and cash on a drawer a manager opened, and nothing more", async () => {
  const till = S.till;
  const config = await call("GET", `${till.prefix}/config`, { token: S.server.token, headers: { "x-loohar-device-id": till.device.id, "x-loohar-device-fingerprint": `${run}-till-a` } });
  assert.equal(config.status, 200, config.json.code);
  const granted = (config.json.config || config.json).permissions;
  for (const permission of ["POS_ACCEPT_CASH", "POS_SEND_TO_KITCHEN", "POS_CREATE_ORDER"]) assert.ok(granted.includes(permission), permission);
  for (const permission of ["POS_REFUND_CASH", "POS_APPLY_DISCOUNT", "POS_MANAGE_DEVICES", "POS_VIEW_REPORTS", "POS_OPEN_CASH_DRAWER", "POS_CLOSE_CASH_DRAWER"]) assert.ok(!granted.includes(permission), permission);

  // The drawer is closed: a server may not start a session on it.
  await assert.rejects(openRegister(S.a, S.server, "till-a", 5000, till.device), /clock in: 403 POS_PERMISSION_DENIED/);
  assert.equal((await till.drawer()).status, "CLOSED");

  const managerShift = await till.post("/shifts/clock-in", { cashDrawerId: till.device.cashDrawerId, openingCashCents: 10000 });
  assert.ok(managerShift.status < 300, managerShift.json.code);
  const serverTill = await openRegister(S.a, S.server, "till-a", 999999, till.device);
  assert.equal((await till.drawer()).currentBalanceCents, 10000, "joining does not reset the drawer");

  const quoted = await serverTill.quote([["nineteen"]]);
  assert.equal(quoted.status, 201, quoted.json.code || quoted.json.error);
  const paid = await serverTill.pay(quoted.json.quote.id, 2500);
  assert.equal(paid.status, 201, paid.json.code || paid.json.error);
  assert.deepEqual([paid.json.order.totalCents, paid.json.changeDueCents], [2159, 341]);
  assert.equal((await till.drawer()).currentBalanceCents, 12159);
  assert.equal((await prisma.restaurantOrderPayment.findUnique({ where: { orderId: paid.json.order.id } })).quoteJson.cashTender.cashierUserId, S.server.id);

  assert.equal((await serverTill.refund(paid.json.order.id, 100)).status, 403, "no refunds");
  assert.equal((await serverTill.quote([["hundred"]], { discountCents: 500 })).status, 403, "no discounts");
  const others = await serverTill.post(`/shifts/${managerShift.json.shift.id}/clock-out`, { closingCashCents: 12159 });
  assert.deepEqual([others.status, others.json.code], [403, "POS_SHIFT_NOT_YOURS"], "a server cannot close another employee's shift");
  const cashierTill = await openRegister(S.a, S.cashier, "till-a", 0, till.device);
  const byCashier = await cashierTill.post(`/shifts/${serverTill.shift.id}/clock-out`, {});
  assert.deepEqual([byCashier.status, byCashier.json.code], [403, "POS_SHIFT_NOT_YOURS"], "nor can a cashier");
  assert.equal((await cashierTill.post(`/shifts/${cashierTill.shift.id}/clock-out`, {})).status, 200);

  // Once the manager leaves, the server is last on the drawer and may not count it out.
  assert.equal((await till.post(`/shifts/${managerShift.json.shift.id}/clock-out`, {})).status, 200);
  const counted = await serverTill.post(`/shifts/${serverTill.shift.id}/clock-out`, { closingCashCents: 12159 });
  assert.deepEqual([counted.status, counted.json.code], [403, "POS_PERMISSION_DENIED"]);
  assert.equal((await till.drawer()).status, "OPEN");
  const byManager = await till.post(`/shifts/${serverTill.shift.id}/clock-out`, { closingCashCents: 12159 });
  assert.equal(byManager.status, 200, byManager.json.code || byManager.json.error);
  assert.equal(byManager.json.shift.discrepancyCents, 0);
});

test("an older sale is found by its number for a refund, only with refund permission", async () => {
  const sale = S.sales[1];
  const till = await openRegister(S.a, S.manager, "till-a", 20000, S.till.device);
  const stored = await prisma.order.findUnique({ where: { id: sale.orderId } });
  await prisma.order.update({ where: { id: stored.id }, data: { createdAt: new Date(Date.now() - 6 * 86400000) } });
  const get = (session, query = "") => call("GET", `${session.prefix}/recent-orders${query}`, { token: session.user.token, headers: session.headers });

  const today = await get(till);
  assert.equal(today.status, 200, today.json.code);
  assert.ok(!today.json.orders.some((order) => order.id === stored.id), "today's list does not reach back");

  const found = await get(till, `?search=${encodeURIComponent(stored.orderNumber.toLowerCase())}`);
  assert.deepEqual([found.status, found.json.scope, found.json.orders.map((order) => order.id)], [200, "SEARCH", [stored.id]]);
  assert.ok(Array.isArray(found.json.orders[0].restaurantOrderPayment.refunds), "refund history comes with the order");

  const asServer = (S.serverReg = await openRegister(S.a, S.server, "till-a", 0, till.device));
  assert.equal((await get(asServer)).status, 200, "a server still sees today's orders");
  assert.equal((await get(asServer, `?search=${stored.orderNumber}`)).status, 403, "but cannot search older sales");

  const before = await prisma.restaurantOrderPayment.findUnique({ where: { orderId: stored.id }, include: { refunds: true } });
  const refundable = before.totalCents - before.refunds.reduce((sum, refund) => sum + refund.amountCents, 0);
  assert.ok(refundable > 0, "this sale still has a balance to refund");
  const refunded = await till.refund(stored.id, 1, "Charged twice for a side");
  assert.equal(refunded.status, 201, refunded.json.code);
  const after = await prisma.restaurantOrderPayment.findUnique({ where: { orderId: stored.id } });
  assert.deepEqual([after.totalCents, after.subtotalCents, after.taxCents], [before.totalCents, before.subtotalCents, before.taxCents], "the original sale is unchanged");
});

test("a restaurant's audit list never shows the network address of a sign-in attempt", async () => {
  const wrong = await call("POST", "/api/auth/login", { body: { email: S.server.email, password: "not-the-password-1234" } });
  assert.equal(wrong.status, 401);
  const stored = await prisma.auditLog.findFirst({ where: { restaurantId: S.a.restaurant.id, action: "login.failed" }, orderBy: { createdAt: "desc" } });
  assert.ok(stored.metadataJson.source.ipAddress);
  const seen = await call("GET", `/api/restaurants/${S.a.restaurant.id}/settings/audit`, { token: S.manager.token });
  assert.equal(seen.status, 200, seen.json.code || seen.json.error);
  const shown = seen.json.events.find((event) => event.id === stored.id);
  assert.ok(shown, "the attempt itself is visible");
  assert.equal(shown.metadataJson.source, undefined);
  assert.equal(shown.metadataJson.reason, "password_mismatch");
});


test("a sale entered in error is voided as a linked correction, once, with the cash returned", async () => {
  // Reuse the manager's register session: PIN changes are rate limited per address.
  const till = (S.corrTill = S.till);
  const joined = await till.post("/shifts/clock-in", { cashDrawerId: till.device.cashDrawerId, openingCashCents: 20000 });
  assert.ok(joined.status < 300, joined.json.code);
  const quoted = await till.quote([["twentyFive"]]);
  const sale = await till.pay(quoted.json.quote.id, quoted.json.quote.totalCents);
  assert.equal(sale.status, 201, sale.json.code);
  const orderId = sale.json.order.id;
  const total = quoted.json.quote.totalCents;
  const original = await prisma.restaurantOrderPayment.findUnique({ where: { orderId } });
  const drawerBefore = (await till.drawer()).currentBalanceCents;
  const voidSale = (amount, key, kind = "VOID_ENTERED_IN_ERROR") => till.post("/payments/cash/refund", { orderId, amountCents: amount, reason: "Rung up on the wrong table", reasonCode: "ENTERED_IN_ERROR", correctionKind: kind }, { "idempotency-key": key });

  assert.equal((await voidSale(total, randomBytes(16).toString("hex"), "MADE_UP")).status, 400, "unknown correction type");
  const partial = await voidSale(total - 1, randomBytes(16).toString("hex"));
  assert.deepEqual([partial.status, partial.json.code], [409, "POS_CORRECTION_NOT_FULL_SALE"]);
  const asServer = (S.corrServer = S.serverReg);
  const denied = await asServer.post("/payments/cash/refund", { orderId, amountCents: total, reason: "Rung up on the wrong table", reasonCode: "ENTERED_IN_ERROR", correctionKind: "VOID_ENTERED_IN_ERROR" }, { "idempotency-key": randomBytes(16).toString("hex") });
  assert.equal(denied.status, 403, "a server cannot void");
  assert.equal(await prisma.financialCorrection.count({ where: { orderId } }), 0, "refused attempts leave no record");

  const key = randomBytes(16).toString("hex");
  const [first, second] = await Promise.all([voidSale(total, key), voidSale(total, key)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201], "a double tap voids once");
  assert.equal(await prisma.financialCorrection.count({ where: { orderId } }), 1);
  const correction = await prisma.financialCorrection.findFirst({ where: { orderId } });
  assert.deepEqual([correction.kind, correction.amountCents, correction.createdByUserId], ["VOID_ENTERED_IN_ERROR", total, S.manager.id]);
  const refund = await prisma.restaurantRefund.findFirst({ where: { orderPaymentId: original.id } });
  assert.equal(correction.refundId, refund.id, "the correction points at the refund");
  assert.equal((await till.drawer()).currentBalanceCents, drawerBefore - total, "the cash left the drawer once");
  const after = await prisma.restaurantOrderPayment.findUnique({ where: { orderId } });
  assert.deepEqual([after.status, after.totalCents, after.taxCents, after.subtotalCents], ["REFUNDED", original.totalCents, original.taxCents, original.subtotalCents], "the sale itself is untouched");
  assert.equal((await voidSale(total, randomBytes(16).toString("hex"))).status, 409, "a second void is refused");

  await assert.rejects(prisma.financialCorrection.update({ where: { id: correction.id }, data: { reason: "edited" } }), /cannot be changed or deleted/);
  await assert.rejects(prisma.financialCorrection.delete({ where: { id: correction.id } }), /cannot be changed or deleted/);
  S.voided = { orderId, total };
});

test("notes on a sale and an explanation of a drawer shortage are recorded and listed, never edited", async () => {
  const till = S.corrTill;
  const note = (body, key = randomBytes(16).toString("hex")) => till.post("/corrections/note", body, { "idempotency-key": key });
  const key = randomBytes(16).toString("hex");
  const first = await note({ kind: "NOTE", orderId: S.voided.orderId, reason: "Guest rang the wrong table; checked with the server" }, key);
  const replay = await note({ kind: "NOTE", orderId: S.voided.orderId, reason: "Guest rang the wrong table; checked with the server" }, key);
  assert.deepEqual([first.status, replay.status, replay.json.correction.id === first.json.correction.id], [201, 200, true]);
  assert.equal((await note({ kind: "NOTE", orderId: S.voided.orderId, reason: "A different note" }, key)).status, 409, "a reused key with other content");
  assert.equal((await note({ kind: "NOTE", reason: "No order named" })).status, 400);
  assert.equal((await note({ kind: "NOTE", orderId: "missing", reason: "Nothing here" })).status, 404);
  assert.equal((await note({ kind: "NOTE", orderId: S.voided.orderId, reason: "ab" })).status, 400, "reason too short");

  const closedSession = await prisma.cashDrawerSession.findFirst({ where: { restaurantId: S.a.restaurant.id, closedAt: { not: null }, discrepancyCents: -500 } });
  assert.ok(closedSession, "the earlier shortage session exists");
  const explained = await note({ kind: "DRAWER_DISCREPANCY_EXPLANATION", cashDrawerSessionId: closedSession.id, reason: "Counted twice; recount found the same shortage; owner informed" });
  assert.equal(explained.status, 201, explained.json.code);
  const stored = await prisma.cashDrawerSession.findUnique({ where: { id: closedSession.id } });
  assert.deepEqual([stored.expectedCashCents, stored.closingCashCents, stored.discrepancyCents], [closedSession.expectedCashCents, closedSession.closingCashCents, -500], "the counted figures are not rewritten");
  const openSession = await prisma.cashDrawerSession.findFirst({ where: { restaurantId: S.a.restaurant.id, closedAt: null } });
  if (openSession) assert.equal((await note({ kind: "DRAWER_DISCREPANCY_EXPLANATION", cashDrawerSessionId: openSession.id, reason: "Not closed yet" })).status, 409, "an open drawer cannot be explained");

  const listed = await call("GET", `${till.prefix}/corrections?orderId=${S.voided.orderId}`, { token: S.manager.token, headers: till.headers });
  assert.equal(listed.status, 200, listed.json.code);
  assert.deepEqual(listed.json.corrections.map((row) => row.kind), ["VOID_ENTERED_IN_ERROR", "NOTE"]);
  const asServer = S.corrServer;
  assert.equal((await asServer.post("/corrections/note", { kind: "NOTE", orderId: S.voided.orderId, reason: "Not allowed" }, { "idempotency-key": randomBytes(16).toString("hex") })).status, 403);
  assert.equal((await call("GET", `${asServer.prefix}/corrections?orderId=${S.voided.orderId}`, { token: S.server.token, headers: asServer.headers })).status, 403);
  const otherRestaurant = await call("GET", `/api/restaurants/${S.b.restaurant.id}/pos/corrections?orderId=${S.voided.orderId}`, { token: S.manager.token, headers: till.headers });
  assert.ok([401, 403, 404].includes(otherRestaurant.status), `another restaurant: ${otherRestaurant.status}`);
});

test("Super Admin sets a tenant's purpose, with a reason, a history and an audit record, and nothing else changes", async () => {
  const id = S.live.restaurant.id;
  const patch = (body, token = S.admin.token, restaurantId = id) => call("PATCH", `/api/admin/restaurants/${restaurantId}/purpose`, { token, body });
  const snapshot = async () => { const { tenantPurpose, searchIndexingAuthorized, updatedAt, ...rest } = await prisma.restaurant.findUnique({ where: { id } }); return JSON.stringify(rest); };

  assert.equal((await prisma.restaurant.findUnique({ where: { id } })).tenantPurpose, "TEST", "a new restaurant is TEST");
  assert.equal((await call("PATCH", `/api/admin/restaurants/${id}/purpose`, { body: { purpose: "LIVE", reason: "nope" } })).status, 401, "signed out");
  assert.equal((await patch({ purpose: "LIVE", reason: "not allowed" }, S.manager.token)).status, 403, "restaurant staff cannot");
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

  const history = await call("GET", `/api/admin/restaurants/${id}/purpose-history`, { token: S.admin.token });
  assert.deepEqual(history.json.changes.map((row) => `${row.fromPurpose}>${row.toPurpose}`), ["TEST>PILOT", "PILOT>DEMO"]);
  assert.equal(history.json.changes[0].changedByUserId, S.admin.id);
  const audit = await prisma.auditLog.findMany({ where: { restaurantId: id, action: "tenant.purpose.changed" } });
  assert.equal(audit.length, 2);
  await assert.rejects(prisma.tenantPurposeChange.update({ where: { id: history.json.changes[0].id }, data: { reason: "edited" } }), /cannot be changed or deleted/);

  const suspended = await prisma.restaurant.create({ data: { name: `${run} suspended`, slug: `${run}-suspended`, status: "SUSPENDED" } });
  const refused = await patch({ purpose: "LIVE", reason: "Trying to promote a suspended tenant" }, S.admin.token, suspended.id);
  assert.deepEqual([refused.status, refused.json.code], [409, "PURPOSE_RESTAURANT_NOT_ACTIVE"]);
  assert.equal((await prisma.restaurant.findUnique({ where: { id: suspended.id } })).tenantPurpose, "TEST");

  const [first, second] = await Promise.all([patch({ purpose: "INTERNAL", reason: "Concurrent change one" }), patch({ purpose: "LIVE", reason: "Concurrent change two" })]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  const final = await prisma.restaurant.findUnique({ where: { id } });
  const last = await prisma.tenantPurposeChange.findFirst({ where: { restaurantId: id }, orderBy: { createdAt: "desc" } });
  assert.equal(final.tenantPurpose, last.toPurpose, "the stored purpose matches the last recorded change");
  assert.equal(await prisma.tenantPurposeChange.count({ where: { restaurantId: id } }), 4, "both concurrent changes were recorded in order");

  const explained = await call("GET", `/api/admin/restaurants/${id}/indexing`, { token: S.admin.token });
  assert.equal(explained.status, 200);
  assert.equal((await call("GET", `/api/admin/restaurants/${id}/indexing`, { token: S.manager.token })).status, 403);
  assert.equal((await call("GET", `/api/admin/restaurants/doesnotexist/indexing`, { token: S.admin.token })).status, 404);
});

test("a cashier returns cash only with a manager's PIN, up to the restaurant's cumulative limit", async () => {
  process.env.POS_PIN_SIGNIN_ENABLED = "true";
  const cashier = S.cashierTill;
  assert.ok((await S.till.post("/shifts/clock-in", { cashDrawerId: S.till.device.cashDrawerId, openingCashCents: 20000 })).status < 300);
  assert.ok((await cashier.post("/shifts/clock-in", { cashDrawerId: S.till.device.cashDrawerId, openingCashCents: 0 })).status < 300);
  const other = await makeUser("CASHIER", S.a.restaurant.id, "cashier-two");
  const second = await openRegister(S.a, other, "till-a", 0, S.till.device);
  const managerStaff = await prisma.restaurantStaff.findUnique({ where: { userId: S.manager.id } });
  const quote = (await cashier.quote([["seventyFive"]])).json.quote;
  const sale = (await cashier.pay(quote.id, quote.totalCents)).json;
  const orderId = sale.orderId || sale.order.id;

  const approve = (amountCents, extra = {}) => cashier.post("/corrections/manager-approvals", { staffId: managerStaff.id, pin: "482173", orderId, kind: "REFUND_PARTIAL", amountCents, ...extra });
  const refund = (till, amountCents, approvalId) => till.post("/payments/cash/refund", { orderId, amountCents, reason: "Guest returned an item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: approvalId ? [approvalId] : [] }, { "idempotency-key": randomBytes(16).toString("hex") });
  const refunds = () => prisma.restaurantRefund.count({ where: { orderPayment: { orderId } } });

  assert.equal((await refund(cashier, 3000)).json.code, "CORRECTION_APPROVAL_REQUIRED", "never alone");
  assert.equal((await approve(5001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  const first = await approve(3000);
  assert.equal(first.status, 201, `${first.json.code} ${first.json.error}`);
  assert.ok(new Date(first.json.expiresAt) - Date.now() <= 5 * 60_000, "short lived");
  assert.equal((await refund(cashier, 2999, first.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another amount");
  assert.equal((await refund(second, 3000, first.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another cashier");
  assert.equal(await refunds(), 0);
  const done = await refund(cashier, 3000, first.json.approvalId);
  assert.equal(done.status, 201, `${done.json.code} ${done.json.error}`);
  assert.equal((await refund(cashier, 3000, first.json.approvalId)).status, 403, "single use");
  const entry = await prisma.financialCorrectionEntry.findFirst({ where: { orderId } });
  const used = await prisma.financialCorrectionApproval.findUnique({ where: { id: first.json.approvalId } });
  assert.deepEqual([entry.createdByUserId, used.approverUserId, used.requestedByUserId, used.consumedByEntryId], [S.cashier.id, S.manager.id, S.cashier.id, entry.id], "both people recorded");

  // Two more pieces of the same size by the same manager are separate requests, until the limit.
  for (const amount of [1000, 1000]) {
    const next = await approve(amount);
    assert.equal(next.status, 201, `${next.json.code}`);
    assert.equal((await refund(cashier, amount, next.json.approvalId)).status, 201);
  }
  assert.equal((await approve(1)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT", "pieces cannot pass the limit");
  assert.equal((await refund(cashier, 1)).json.code, "CORRECTION_DENIED");
  assert.equal(await refunds(), 3);

  const limitPath = `/api/restaurants/${S.a.restaurant.id}/pos/corrections/cashier-limit`;
  const put = (user, limitCents) => call("PUT", limitPath, { token: user.token, body: { limitCents } });
  assert.equal((await put(S.cashier, 9000)).status, 403);
  assert.equal((await put(S.manager, 1000)).status, 403);
  assert.equal((await put(S.managerB, 1000)).status, 403, "another restaurant");
  assert.equal((await put(S.owner, 9000)).json.code, "CORRECTION_POLICY_OWNER_REQUIRED");
  const lowered = await put(S.owner, 2000);
  assert.equal(lowered.status, 200, `${lowered.json.code} ${lowered.json.error}`);
  assert.equal((await call("GET", limitPath, { token: S.cashier.token, headers: cashier.headers })).json.cashierWithManagerLimitCents, 2000);
  assert.equal((await approve(1)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.a.restaurant.id, action: "finance.correction.cashier_limit_changed" } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.beforeCents, audit.metadataJson.afterCents], [S.owner.id, 5000, 2000]);
});
