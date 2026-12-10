// Send to Kitchen and open checks, VOID records for unpaid cancellations, and the owner-set cashier and
// manager limits, including the races and bypass attempts. Disposable local database only.
//   npm run test:pos-open-checks-db   (needs the local test database address, like the other DB tests)
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, mock, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP POS open checks DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  LOOHAR_TEST_TAX_ENABLED: "true", LOOHAR_TEST_TAX_RESTAURANT_IDS: ""
});
const quiet = () => {};
if (!process.env.LOOHAR_TEST_DEBUG) console.log = console.info = console.warn = console.error = quiet;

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

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  S.admin = await makeUser("SUPER_ADMIN", null, "platform-admin");
});

after(async () => {
  server?.close();
  await prisma.$disconnect();
});

// ---- A fake card provider: PaymentIntents (retrieve, cancel, search) and refunds ----
const stripe = { intents: new Map(), down: false, refuseCancel: false, cancels: [], refunds: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const target = String(url);
  if (!target.startsWith("https://api.stripe.com/v1/")) return realFetch(url, options);
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (stripe.down) return json(500, { error: { message: "Simulated outage" } });
  if (target.includes("/refunds")) return json(200, { id: `re_test_${process.pid}_${++stripe.refunds}`, status: "succeeded", amount: Number(new URLSearchParams(options.body).get("amount")) });
  if (target.includes("/payment_intents/search")) {
    const wanted = new URL(target).searchParams.get("query").split("'")[3];
    return json(200, { data: [...stripe.intents.values()].filter((intent) => intent.orderPaymentId === wanted), has_more: false });
  }
  const [, id, action] = target.match(/payment_intents\/([^/?]+)(\/cancel)?/) || [];
  const intent = stripe.intents.get(id);
  if (!intent) return json(404, { error: { code: "resource_missing", message: "No such intent" } });
  if (action) {
    stripe.cancels.push(id);
    if (stripe.refuseCancel) return json(400, { error: { code: "payment_intent_unexpected_state", message: "Cannot cancel" } });
    intent.status = "canceled";
  }
  return json(200, intent);
};

const PIN = "482173";
const key = () => randomBytes(16).toString("hex");
const staffOf = (user) => prisma.restaurantStaff.findUnique({ where: { userId: user.id } });
const orderRow = (id) => prisma.order.findUnique({ where: { id }, include: { items: true, restaurantOrderPayment: true, taxSnapshot: true } });
const ticketsFor = async (orderId) => (await prisma.posReceipt.findMany({ where: { orderId, kind: "KITCHEN_TICKET" }, orderBy: { createdAt: "asc" } })).map((row) => row.payloadJson);
const voidsFor = (orderId) => prisma.financialCorrectionEntry.findMany({ where: { orderId, kind: "VOID" } });

// Every till can read, add to, re-table and void checks.
function tillTools(till) {
  const send = (method, path, body, headers = {}) => call(method, `${till.prefix}${path}`, { token: till.user.token, headers: { ...till.headers, ...headers }, body });
  return Object.assign(till, {
    get: (path) => send("GET", path),
    patch: (path, body, headers) => send("PATCH", path, body, headers),
    send: async (lines, { orderType = "WALK_IN", customer = {}, idem = key() } = {}) => {
      const quoted = await till.quote(lines, { orderType });
      assert.equal(quoted.status, 201, `${quoted.json.code} ${quoted.json.error}`);
      return till.post("/orders", { quoteId: quoted.json.quote.id, customer }, { "idempotency-key": idem });
    },
    add: async (orderId, lines, { idem = key(), quoteId = null, orderType = "WALK_IN" } = {}) => {
      const quoted = quoteId ? null : await till.quote(lines, { orderType });
      if (quoted) assert.equal(quoted.status, 201, `${quoted.json.code} ${quoted.json.error}`);
      return till.post(`/orders/${orderId}/items`, { quoteId: quoteId || quoted.json.quote.id }, { "idempotency-key": idem });
    },
    openChecks: async () => (await send("GET", "/open-orders")).json.orders,
    day: async () => (await send("GET", `/business-day/${S.today}`)).json,
    voidOrder: (orderId, extra = {}, idem = key()) => till.post(`/orders/${orderId}/void`, { reason: "Guest left before paying", reasonCode: "ENTERED_IN_ERROR", ...extra }, { "idempotency-key": idem }),
    approve: (orderId, amountCents, extra = {}) => till.post("/corrections/manager-approvals", { staffId: S.mgrStaff.id, pin: PIN, orderId, kind: "VOID", amountCents, note: "Guest left", ...extra })
  });
}
async function register(r, user, label, cash = 0, device = null) {
  return tillTools(await openRegister(r, user, label, cash, device));
}
const kitchen = async (query = "") => (await call("GET", `/api/kitchen/orders${query}`, { token: S.cook.token })).json.orders || [];
const kitchenSet = (orderId, status) => call("PATCH", `/api/kitchen/orders/${orderId}/status`, { token: S.cook.token, body: { status } });
const ok = (response, status = 201) => { assert.equal(response.status, status, `${response.json.code} ${response.json.error}`); return response.json; };

const DINE_IN = { orderType: "DINE_IN", customer: { tableNumber: "12", server: "Sam", guestCount: "3" } };

test("setup: a restaurant with owner, manager, two cashiers, a kitchen screen and a second restaurant", async () => {
  process.env.POS_PIN_SIGNIN_ENABLED = "true";
  process.env.STRIPE_CONNECT_SECRET_KEY = "sk_test_local_fake_open_checks";
  S.r = await makeRestaurant("checks", "INTERNAL_DEVELOPMENT");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS += `,${S.r.restaurant.id}`;
  assert.equal((await activateTestTax(S.r, S.admin)).status, 200);
  await prisma.restaurantMerchantAccount.create({ data: { restaurantId: S.r.restaurant.id, provider: "STRIPE_CONNECT", status: "ENABLED", stripeAccountId: `acct_${run}`, stripeChargesEnabled: true } });
  S.mgr = await makeUser("RESTAURANT_MANAGER", S.r.restaurant.id, "mgr");
  S.owner = await makeUser("RESTAURANT_OWNER", S.r.restaurant.id, "owner");
  S.cashier = await makeUser("CASHIER", S.r.restaurant.id, "cashier");
  S.cashier2 = await makeUser("CASHIER", S.r.restaurant.id, "cashier2");
  S.cook = await makeUser("KITCHEN_STAFF", S.r.restaurant.id, "cook");
  S.mgrTill = await register(S.r, S.mgr, "till", 200000);
  S.ownerTill = await register(S.r, S.owner, "till", 0, S.mgrTill.device);
  S.till = await register(S.r, S.cashier, "till", 0, S.mgrTill.device);
  S.till2 = await register(S.r, S.cashier2, "till", 0, S.mgrTill.device);
  S.mgrStaff = await staffOf(S.mgr);
  const { localDay } = await api("services/reportTime.js");
  const { resolveTimeZone } = await api("services/correctionLedgerService.js");
  S.today = localDay(new Date(), await resolveTimeZone(prisma, S.r.restaurant.id, S.r.location.id));

  S.w = await makeRestaurant("checks-other", "INTERNAL_DEVELOPMENT");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS += `,${S.w.restaurant.id}`;
  assert.equal((await activateTestTax(S.w, S.admin)).status, 200);
  S.wMgr = await makeUser("RESTAURANT_MANAGER", S.w.restaurant.id, "mgr-w");
  S.wTill = await register(S.w, S.wMgr, "till-w", 10000);
});

test("send to kitchen: an unpaid dine-in order reaches the kitchen with separate order, kitchen and payment status", async () => {
  const made = ok(await S.till.send([["ten"], ["nineteen", 2]], DINE_IN));
  S.check = made.order;
  const stored = await orderRow(made.order.id);
  assert.equal(stored.status, "PENDING");
  assert.equal(stored.restaurantOrderPayment, null, "nothing is paid");
  assert.equal(stored.subtotalCents, 1000 + 2 * 1999, "priced from the menu");
  assert.equal(stored.totalCents, stored.subtotalCents + stored.taxCents);
  const [ticket] = await ticketsFor(made.order.id);
  assert.deepEqual([ticket.documentType, ticket.revision, ticket.tableNumber, ticket.items.length], ["KITCHEN_TICKET", 1, "12", 2]);
  assert.match(ticket.ticketText, /Table 12/);
  assert.ok((await kitchen()).some((order) => order.id === made.order.id), "on the kitchen display");
  const listed = (await S.till.openChecks()).find((order) => order.id === made.order.id);
  assert.deepEqual([listed.orderState, listed.fulfillmentStatus, listed.paymentStatus, listed.tableNumber], ["OPEN", "SENT", "UNPAID", "12"]);
  const audit = await prisma.auditLog.findFirst({ where: { action: "pos.order.submitted", entityId: made.order.id } });
  assert.equal(audit.actorUserId, S.cashier.id);
});

test("send to kitchen: every order type can be sent unpaid", async () => {
  const customer = { name: "Guest", phone: "5550100", tableNumber: "4", server: "Sam", guestCount: "2", headcount: "20", pickupTime: "6pm", vehicle: "Blue", parkingSpot: "3", eventName: "Party", eventDateTime: "2027-01-01T18:00" };
  const sent = [];
  for (const orderType of ["WALK_IN", "DINE_IN", "PICKUP", "DRIVE_THRU", "CURBSIDE", "CATERING"]) {
    const made = ok(await S.till.send([["ten"]], { orderType, customer }));
    assert.equal(made.order.type, orderType);
    sent.push(made.order.id);
  }
  const onScreen = new Set((await kitchen()).map((order) => order.id));
  assert.ok(sent.every((id) => onScreen.has(id)));
});

test("send to kitchen: double taps, retries and parallel requests make one order and one ticket", async () => {
  const quoted = ok(await S.till.quote([["ten"]]));
  const idem = key();
  const send = () => S.till.post("/orders", { quoteId: quoted.quote.id }, { "idempotency-key": idem });
  const results = await Promise.all([send(), send(), send(), send(), send()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 201], JSON.stringify(results.map((r) => r.json.error)));
  const ids = new Set(results.map((r) => r.json.order.id));
  assert.equal(ids.size, 1);
  const [orderId] = ids;
  assert.equal((await ticketsFor(orderId)).length, 1);
  // A lost reply followed by a re-priced retry of the same cart is still the same order.
  const requoted = ok(await S.till.quote([["ten"]]));
  const again = await S.till.post("/orders", { quoteId: requoted.quote.id }, { "idempotency-key": idem });
  assert.deepEqual([again.status, again.json.order.id], [200, orderId]);
  const different = ok(await S.till.quote([["fifty"]]));
  assert.equal((await S.till.post("/orders", { quoteId: different.quote.id }, { "idempotency-key": idem })).json.code, "POS_IDEMPOTENCY_KEY_REUSED");
  assert.equal((await S.till.post("/orders", { quoteId: quoted.quote.id })).status, 409, "without a key a used quote is refused");
});

test("add items: only the new items go to the kitchen, totals are recomputed on the server", async () => {
  const before = await orderRow(S.check.id);
  assert.equal((await kitchenSet(S.check.id, "READY")).status, 200);
  const added = ok(await S.till.add(S.check.id, [["fifty"]], { orderType: "DINE_IN" }));
  const after = await orderRow(S.check.id);
  assert.equal(after.items.length, before.items.length + 1);
  assert.equal(after.subtotalCents, before.subtotalCents + 5000);
  assert.equal(after.totalCents, after.subtotalCents + after.taxCents);
  assert.equal(after.taxSnapshot.taxCents, after.taxCents);
  assert.equal(after.status, "PENDING", "new food puts a ready ticket back in the queue");
  const last = (await ticketsFor(S.check.id)).at(-1);
  assert.deepEqual([last.documentType, last.revision, last.items.map((i) => i.name)], ["KITCHEN_ADDITION", 2, ["Item fifty"]]);
  assert.equal(added.receipt.payloadJson.items.length, 1);
  const shown = (await kitchen()).find((order) => order.id === S.check.id);
  assert.deepEqual(shown.items.map((item) => item.optionsJson.kitchen.revision).sort(), [1, 1, 2]);
});

test("add items: retries and parallel requests never duplicate; two different additions both apply", async () => {
  const before = await orderRow(S.check.id);
  const quoted = ok(await S.till.quote([["ten"]], { orderType: "DINE_IN" }));
  const idem = key();
  const same = await Promise.all([1, 2, 3, 4].map(() => S.till.add(S.check.id, null, { idem, quoteId: quoted.quote.id })));
  assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 200, 201], JSON.stringify(same.map((r) => r.json.error)));
  assert.equal((await orderRow(S.check.id)).items.length, before.items.length + 1);
  assert.equal((await S.till.add(S.check.id, [["ten"]], { idem, orderType: "DINE_IN" })).json.code, "POS_IDEMPOTENCY_KEY_REUSED");
  assert.equal((await S.till.add(S.check.id, null, { quoteId: quoted.quote.id })).json.code, "POS_QUOTE_UNAVAILABLE", "a priced addition is used once");
  const two = await Promise.all([S.till.add(S.check.id, [["ten"]], { orderType: "DINE_IN" }), S.till2.add(S.check.id, [["nineteen"]], { orderType: "DINE_IN" })]);
  two.forEach((r) => ok(r));
  const after = await orderRow(S.check.id);
  assert.equal(after.subtotalCents, before.subtotalCents + 1000 + 1000 + 1999, "no lost update");
  assert.equal(after.totalCents, after.subtotalCents + after.taxCents);
  const revisions = (await ticketsFor(S.check.id)).map((t) => t.revision);
  assert.equal(new Set(revisions).size, revisions.length, "every ticket has its own number");
  assert.equal((await S.till.post(`/orders/${S.check.id}/items`, { quoteId: quoted.quote.id })).json.code, "POS_IDEMPOTENCY_KEY_REQUIRED");
});

test("open checks survive a cashier switch and a fresh sign-in; changes and table moves are attributed", async () => {
  const restarted = await register(S.r, S.cashier2, "till", 0, S.mgrTill.device);
  const seen = (await restarted.openChecks()).find((order) => order.id === S.check.id);
  assert.ok(seen, "listed for another cashier after unlocking again");
  const item = (await orderRow(S.check.id)).items.find((row) => row.name === "Item fifty");
  const idem = key();
  const change = () => restarted.patch(`/orders/${S.check.id}/items/${item.id}`, { specialInstructions: "No onions" }, { "idempotency-key": idem });
  ok(await change(), 200);
  const count = (await ticketsFor(S.check.id)).length;
  ok(await change(), 200);
  const tickets = await ticketsFor(S.check.id);
  assert.equal(tickets.length, count, "a retried change sends no second ticket");
  const last = tickets.at(-1);
  assert.deepEqual([last.documentType, last.items.map((i) => [i.name, i.specialInstructions])], ["KITCHEN_CHANGE", [["Item fifty", "No onions"]]]);
  ok(await S.mgrTill.patch(`/orders/${S.check.id}/table`, { tableNumber: "7" }), 200);
  assert.equal((await S.till.openChecks()).find((order) => order.id === S.check.id).tableNumber, "7");
  const detail = ok(await S.till.get(`/orders/${S.check.id}/check`), 200);
  const people = new Set(detail.history.map((row) => row.by?.name).filter(Boolean));
  assert.ok(["cashier", "cashier2", "mgr"].every((name) => people.has(name)), [...people].join());
  assert.ok(detail.kitchenTickets.length >= 5);
});

test("pay after preparation and pay before preparation; a paid order takes no more items", async () => {
  assert.equal((await kitchenSet(S.check.id, "COMPLETED")).status, 200);
  const served = (await S.till.openChecks()).find((order) => order.id === S.check.id);
  assert.deepEqual([served.orderState, served.fulfillmentStatus, served.paymentStatus], ["OPEN", "SERVED", "UNPAID"], "served but unpaid stays open");
  ok(await S.till.add(S.check.id, [["ten"]], { orderType: "DINE_IN" }));
  assert.equal((await kitchenSet(S.check.id, "COMPLETED")).status, 200);
  const total = (await orderRow(S.check.id)).totalCents;
  ok(await S.till.post("/payments/cash", { orderId: S.check.id, amountCents: total }));
  assert.equal((await orderRow(S.check.id)).restaurantOrderPayment.totalCents, total);
  assert.ok(!(await S.till.openChecks()).some((order) => order.id === S.check.id));
  assert.equal((await S.till.add(S.check.id, [["ten"]], { orderType: "DINE_IN" })).json.code, "POS_CHECK_ALREADY_PAID");

  const early = ok(await S.till.send([["ten"]]));
  const earlyTotal = (await orderRow(early.order.id)).totalCents;
  ok(await S.till.post("/payments/cash", { orderId: early.order.id, amountCents: earlyTotal }));
  const paid = (await S.till.openChecks()).find((order) => order.id === early.order.id);
  assert.deepEqual([paid.orderState, paid.fulfillmentStatus, paid.paymentStatus], ["PAID_IN_PROGRESS", "SENT", "PAID"]);
  assert.equal((await kitchenSet(early.order.id, "PREPARING")).status, 200, "the kitchen still makes it");
});

test("the kitchen screen moves an order forward only; a repeated tap is harmless", async () => {
  const made = ok(await S.till.send([["ten"]]));
  const history = () => prisma.orderStatusHistory.count({ where: { orderId: made.order.id } });
  const status = async () => (await orderRow(made.order.id)).status;
  assert.equal((await kitchenSet(made.order.id, "READY")).status, 200);
  for (const back of ["PREPARING", "ACCEPTED", "NEW", "PENDING"]) {
    const refused = await kitchenSet(made.order.id, back);
    assert.deepEqual([refused.status, refused.json.code], [409, "ORDER_STATUS_TRANSITION_INVALID"], `READY to ${back}`);
    assert.equal(await status(), "READY");
  }
  const rows = await history();
  const repeat = await kitchenSet(made.order.id, "READY");
  assert.deepEqual([repeat.status, repeat.json.order.status, await history()], [200, "READY", rows], "a repeat changes nothing");

  // New items on a ready check go back to the kitchen as new work, then move forward again.
  ok(await S.till.add(made.order.id, [["fifty"]], {}));
  assert.equal(await status(), "PENDING");
  const reopened = (await kitchen()).find((order) => order.id === made.order.id);
  assert.deepEqual([reopened.kdsStatus, reopened.items.length], ["NEW", 2]);
  assert.equal((await kitchenSet(made.order.id, "PREPARING")).status, 200);
  assert.equal((await kitchenSet(made.order.id, "NEW")).status, 409);
  assert.equal((await kitchenSet(made.order.id, "READY")).status, 200);
  assert.equal((await kitchenSet(made.order.id, "COMPLETED")).status, 200);
  const served = await history();
  assert.deepEqual([(await kitchenSet(made.order.id, "COMPLETED")).status, await history()], [200, served], "completing twice changes nothing");
  const closed = await kitchenSet(made.order.id, "READY");
  assert.deepEqual([closed.status, closed.json.code], [409, "ORDER_STATUS_FINAL"]);
  assert.equal(await status(), "DELIVERED");
});

test("card payment after preparation settles without moving the kitchen status", async () => {
  const made = ok(await S.till.send([["ten"]]));
  assert.equal((await kitchenSet(made.order.id, "READY")).status, 200);
  const order = await orderRow(made.order.id);
  const payment = await prisma.restaurantOrderPayment.create({ data: { restaurantId: S.r.restaurant.id, orderId: order.id, provider: "STRIPE_CONNECT", status: "REQUIRES_PAYMENT_METHOD", providerPaymentIntentId: `pi_${run}_late`, subtotalCents: order.subtotalCents, taxCents: order.taxCents, totalCents: order.totalCents, restaurantGrossCents: order.totalCents, restaurantNetCents: order.totalCents, quoteJson: { source: "POS_TERMINAL" } } });
  const { markOrderPaymentPaid } = await api("modules/orderPayments/orderPaymentService.js");
  const result = await markOrderPaymentPaid({ payment, providerChargeId: "ch_late" });
  assert.ok(!result?.reviewRequired);
  const after = await orderRow(order.id);
  assert.deepEqual([after.status, after.restaurantOrderPayment.status], ["READY", "PAID"]);
});

test("isolation: another restaurant, another location, the kitchen role and a missing register are all refused", async () => {
  const made = ok(await S.till.send([["ten"]], DINE_IN));
  const id = made.order.id;
  const item = (await orderRow(id)).items[0];
  const theirQuote = ok(await S.wTill.quote([["ten"]], { orderType: "DINE_IN" }));
  assert.equal((await S.wTill.get(`/orders/${id}/check`)).status, 404);
  assert.equal((await S.wTill.add(id, null, { quoteId: theirQuote.quote.id })).status, 404);
  assert.equal((await S.wTill.patch(`/orders/${id}/table`, { tableNumber: "1" })).status, 404);
  assert.equal((await S.wTill.patch(`/orders/${id}/items/${item.id}`, { specialInstructions: "x" }, { "idempotency-key": key() })).status, 404);
  assert.equal((await S.wTill.voidOrder(id)).status, 404);
  assert.ok(!(await S.wTill.openChecks()).some((order) => order.id === id));
  // Their sign-in against this restaurant's address.
  for (const [method, path] of [["GET", `/orders/${id}/check`], ["POST", `/orders/${id}/items`], ["PATCH", `/orders/${id}/table`], ["POST", `/orders/${id}/void`]]) {
    const crossed = await call(method, `${S.till.prefix}${path}`, { token: S.wMgr.token, headers: { ...S.wTill.headers, "idempotency-key": key() }, body: { quoteId: theirQuote.quote.id, tableNumber: "1", reason: "Not ours", reasonCode: "ENTERED_IN_ERROR" } });
    assert.ok([401, 403, 404].includes(crossed.status), `${method} ${path}: ${crossed.status}`);
  }
  // Items priced for the other restaurant cannot be used here.
  assert.equal((await S.till.add(id, null, { quoteId: theirQuote.quote.id })).json.code, "POS_QUOTE_NOT_FOUND");
  assert.equal((await S.till.post("/orders", { quoteId: theirQuote.quote.id })).status, 404);
  // An order at a second location of the same restaurant is not this register's.
  const second = await prisma.restaurantLocation.create({ data: { restaurantId: S.r.restaurant.id, name: "Second", address: "2 Side Street" } });
  await prisma.order.update({ where: { id }, data: { locationId: second.id } });
  assert.equal((await S.till.get(`/orders/${id}/check`)).status, 404);
  assert.equal((await S.till.voidOrder(id)).status, 404);
  await prisma.order.update({ where: { id }, data: { locationId: S.r.location.id } });
  await prisma.restaurantLocation.update({ where: { id: second.id }, data: { active: false } });
  // Without an unlocked register session, and as kitchen staff.
  const bare = await call("POST", `${S.till.prefix}/orders/${id}/items`, { token: S.cashier.token, headers: { "idempotency-key": key() }, body: {} });
  assert.ok([401, 403].includes(bare.status), `no register session: ${bare.status}`);
  const cook = await call("POST", `${S.till.prefix}/orders/${id}/items`, { token: S.cook.token, headers: { ...S.till.headers, "idempotency-key": key() }, body: { quoteId: "x" } });
  assert.ok([401, 403].includes(cook.status), `kitchen staff: ${cook.status}`);
  assert.equal((await orderRow(id)).items.length, 1, "nothing changed");
  const { pinSessionAllows } = await api("services/posPinSessionScope.js");
  const allows = (method, path) => pinSessionAllows({ method, path: `/api/restaurants/r1/pos/${path}`, restaurantId: "r1" });
  assert.deepEqual([allows("GET", "orders/a/check"), allows("POST", "orders/a/items"), allows("PATCH", "orders/a/table"), allows("PATCH", "orders/a/items/b")], [true, true, true, true]);
  assert.deepEqual([allows("PUT", "corrections/limits"), allows("GET", "corrections/limits"), allows("PUT", "corrections/cashier-limit")], [false, false, false], "a register PIN never reaches the limit settings");
});

// ---- VOID records ----
test("an unpaid cancellation writes a VOID record with zero financial impact, and tells the kitchen", async () => {
  const dayBefore = await S.mgrTill.day();
  const made = ok(await S.till.send([["ten"], ["nineteen"]], DINE_IN));
  const total = (await orderRow(made.order.id)).totalCents;
  assert.equal((await S.till.voidOrder(made.order.id)).json.code, "CORRECTION_APPROVAL_REQUIRED", "a cashier never voids alone");
  const approval = ok(await S.till.approve(made.order.id, total));
  const since = new Date(Date.now() - 1000).toISOString();
  const done = ok(await S.till.voidOrder(made.order.id, { approvalIds: [approval.approvalId] }));
  const [entry] = await voidsFor(made.order.id);
  assert.deepEqual([entry.kind, entry.amountCents, entry.orderPaymentId, entry.refundId, entry.tender, entry.status, entry.restaurantId, entry.locationId, entry.orderId, entry.deviceId, entry.createdByUserId],
    ["VOID", 0, null, null, null, "COMPLETED", S.r.restaurant.id, S.r.location.id, made.order.id, S.mgrTill.device.id, S.cashier.id]);
  const record = entry.afterJson;
  assert.deepEqual([record.action, record.originalOrderValueCents, record.financialImpactCents, record.registerDeviceId, record.requestedByUserId, record.approvedByUserIds, record.reason],
    ["UNPAID_ORDER_VOID", total, 0, S.mgrTill.device.id, S.cashier.id, [S.mgr.id], "Guest left before paying"]);
  assert.ok(entry.createdAt && record.voidedAt);
  assert.deepEqual([record.kitchenCancellation.required, record.kitchenCancellation.kitchenDisplay], [true, "NOTICE_SENT"]);
  const audit = await prisma.auditLog.findUnique({ where: { id: record.auditEventId } });
  assert.deepEqual([audit.action, audit.entityId], ["pos.order.voided", made.order.id]);
  const cancelTicket = (await ticketsFor(made.order.id)).at(-1);
  assert.equal(cancelTicket.documentType, "KITCHEN_CANCELLATION");
  assert.match(cancelTicket.ticketText, /DO NOT MAKE/);
  assert.equal(done.kitchenTicket.documentType, "KITCHEN_CANCELLATION");
  assert.ok(!(await kitchen()).some((order) => order.id === made.order.id));
  assert.equal((await kitchen(`?since=${encodeURIComponent(since)}`)).find((order) => order.id === made.order.id)?.status, "CANCELLED", "a screen catching up learns of the cancellation");
  assert.equal((await kitchenSet(made.order.id, "PREPARING")).status, 409);
  assert.equal((await S.till.add(made.order.id, [["ten"]], { orderType: "DINE_IN" })).json.code, "POS_ORDER_CLOSED");
  const dayAfter = await S.mgrTill.day();
  const totals = (day) => day.totals || day.preview?.totals || day.snapshot?.totals;
  assert.ok(totals(dayAfter), Object.keys(dayAfter).join());
  assert.equal(totals(dayAfter).netCollectedCents, totals(dayBefore).netCollectedCents, "collected revenue is unchanged");
  assert.deepEqual(totals(dayAfter).corrections, totals(dayBefore).corrections, "it is not a correction or a refund");
  assert.equal(totals(dayAfter).unpaidVoids.count, totals(dayBefore).unpaidVoids.count + 1);
  assert.equal(totals(dayAfter).unpaidVoids.originalValueCents, totals(dayBefore).unpaidVoids.originalValueCents + total);
  assert.equal(await prisma.restaurantRefund.count({ where: { restaurantId: S.r.restaurant.id } }), 0);
  S.voided = { orderId: made.order.id, entry };
});

test("the database still refuses every other zero-amount money record", async () => {
  const { entry } = S.voided;
  const made = ok(await S.till.send([["ten"]]));
  const { id, createdAt, ...row } = entry;
  void id; void createdAt;
  const insert = (change) => prisma.financialCorrectionEntry.create({ data: { ...row, approvalIdsJson: [], orderId: made.order.id, idempotencyKeyHash: key(), ...change } });
  const paidPayment = await prisma.restaurantOrderPayment.findFirst({ where: { restaurantId: S.r.restaurant.id, status: "PAID" } });
  const refused = {
    "zero partial refund": { kind: "REFUND_PARTIAL" },
    "zero full refund": { kind: "REFUND_FULL" },
    "zero chargeback": { kind: "CHARGEBACK_ADJUSTMENT" },
    "zero chargeback reversal": { kind: "CHARGEBACK_REVERSAL" },
    "positive void": { amountCents: 100 },
    "zero void tied to a payment": { orderPaymentId: paidPayment.id },
    "zero void with a tender": { tender: "CASH" },
    "zero void with a provider": { provider: "MANUAL" },
    "zero void changing tax": { taxDeltaCents: -1 },
    "zero void changing the tip": { tipDeltaCents: -1 },
    "zero void without an order": { orderId: null },
    "zero void not marked as an unpaid cancellation": { afterJson: { orderStatus: "CANCELLED" } },
    "zero void claiming money moved": { afterJson: { ...entry.afterJson, financialImpactCents: 500 } },
    "zero void without the order value": { afterJson: { action: "UNPAID_ORDER_VOID", financialImpactCents: 0 } },
    "zero void still processing": { status: "PROCESSING" }
  };
  for (const [label, change] of Object.entries(refused)) {
    await assert.rejects(insert(change), label);
  }
  await assert.rejects(insert({ orderId: S.voided.orderId }), "an order is cancelled once");
  await assert.rejects(prisma.financialCorrectionEntry.update({ where: { id: entry.id }, data: { amountCents: -1 } }));
  await assert.rejects(prisma.financialCorrectionEntry.delete({ where: { id: entry.id } }));
  assert.ok(await insert({}), "the one permitted shape is accepted");
});

test("card attempts: only a provider-confirmed cancelled or declined attempt allows the void", async () => {
  const withAttempt = async ({ intent = null, status = "REQUIRES_PAYMENT_METHOD", ageMs = 0 }) => {
    const made = ok(await S.till.send([["ten"]]));
    const order = await orderRow(made.order.id);
    const intentId = intent ? `pi_${run}_${key().slice(0, 8)}` : null;
    const payment = await prisma.restaurantOrderPayment.create({ data: { restaurantId: S.r.restaurant.id, orderId: order.id, provider: "STRIPE_CONNECT", status, providerPaymentIntentId: intentId, subtotalCents: order.subtotalCents, taxCents: order.taxCents, totalCents: order.totalCents, restaurantGrossCents: order.totalCents, restaurantNetCents: order.totalCents, quoteJson: { source: "POS_TERMINAL" } } });
    if (intent) stripe.intents.set(intentId, { id: intentId, orderPaymentId: payment.id, ...intent });
    if (ageMs) await prisma.$executeRaw`UPDATE "RestaurantOrderPayment" SET "updatedAt" = ${new Date(Date.now() - ageMs)}, "createdAt" = ${new Date(Date.now() - ageMs)} WHERE id = ${payment.id}`;
    return { orderId: order.id, intentId, paymentId: payment.id };
  };
  const blocked = async (setup, code, label, extra) => {
    const sale = await withAttempt(setup);
    const response = await S.mgrTill.voidOrder(sale.orderId, extra);
    assert.equal(response.json.code, code, `${label}: ${response.status} ${response.json.error}`);
    assert.equal((await orderRow(sale.orderId)).status, "PENDING", label);
  };
  await blocked({ intent: { status: "requires_payment_method" } }, "ORDER_VOID_CARD_ATTEMPT_PENDING", "waiting for a card");
  await blocked({ intent: { status: "processing" } }, "ORDER_VOID_CARD_ATTEMPT_PENDING", "processing");
  await blocked({ intent: { status: "requires_action" } }, "ORDER_VOID_CARD_ATTEMPT_PENDING", "awaiting the customer");
  await blocked({ intent: { status: "requires_capture" } }, "ORDER_VOID_HAS_PAYMENT", "authorized");
  await blocked({ intent: { status: "succeeded" } }, "ORDER_VOID_HAS_PAYMENT", "captured, webhook not yet received");
  await blocked({ status: "PAID", intent: { status: "canceled" } }, "ORDER_VOID_HAS_PAYMENT", "recorded as paid");
  await blocked({ status: "AUTHORIZED", intent: { status: "canceled" } }, "ORDER_VOID_HAS_PAYMENT", "recorded as authorized");
  await blocked({ status: "PROCESSING" }, "ORDER_VOID_CARD_ATTEMPT_UNRESOLVED", "processing with no reference");
  await blocked({}, "ORDER_VOID_CARD_ATTEMPT_UNRESOLVED", "just started, reference not stored yet");
  await blocked({ intent: { status: "processing" } }, "ORDER_VOID_CARD_ATTEMPT_PENDING", "the client cannot assert the outcome", { paymentStatus: "CANCELED", cardAttempt: "canceled" });
  stripe.down = true;
  await blocked({ status: "CANCELED", intent: { status: "canceled" } }, "ORDER_VOID_CARD_ATTEMPT_UNRESOLVED", "provider unreachable");
  stripe.down = false;
  stripe.refuseCancel = true;
  await blocked({ status: "FAILED", intent: { status: "requires_payment_method", last_payment_error: { code: "card_declined" } } }, "ORDER_VOID_CARD_ATTEMPT_UNRESOLVED", "declined but the provider would not close it");
  stripe.refuseCancel = false;

  const allowed = async (setup, label) => {
    const sale = await withAttempt(setup);
    const response = await S.mgrTill.voidOrder(sale.orderId);
    assert.equal(response.status, 201, `${label}: ${response.json.code} ${response.json.error}`);
    const order = await orderRow(sale.orderId);
    assert.deepEqual([order.status, order.restaurantOrderPayment.status], ["CANCELLED", "CANCELED"], label);
    assert.equal((await voidsFor(sale.orderId)).length, 1, label);
    return sale;
  };
  await allowed({ intent: { status: "canceled" } }, "cancelled at the provider");
  const declined = await allowed({ status: "FAILED", intent: { status: "requires_payment_method", last_payment_error: { code: "card_declined" } } }, "declined");
  assert.equal(stripe.intents.get(declined.intentId).status, "canceled", "the declined attempt was closed so it can never be paid");
  await allowed({ ageMs: 10 * 60_000 }, "abandoned before the provider was ever asked");

  // Without authority, the provider is not asked to cancel anything.
  const guarded = await withAttempt({ status: "FAILED", intent: { status: "requires_payment_method" } });
  const calls = stripe.cancels.length;
  assert.equal((await S.till.voidOrder(guarded.orderId)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  assert.equal(stripe.cancels.length, calls);
});

test("concurrency: void against cash payment, and void against adding items", async () => {
  for (let round = 0; round < 4; round += 1) {
    const made = ok(await S.till.send([["ten"]]));
    const total = (await orderRow(made.order.id)).totalCents;
    const [voided, paid] = await Promise.all([S.mgrTill.voidOrder(made.order.id), S.till.post("/payments/cash", { orderId: made.order.id, amountCents: total })]);
    assert.equal([voided.status, paid.status].filter((s) => s === 201).length, 1, `exactly one wins: ${voided.status} ${voided.json.code} / ${paid.status} ${paid.json.code}`);
    const order = await orderRow(made.order.id);
    assert.equal(order.status === "CANCELLED", !order.restaurantOrderPayment, "never voided and paid");
  }
  for (let round = 0; round < 4; round += 1) {
    const made = ok(await S.till.send([["ten"]]));
    const quoted = ok(await S.till.quote([["fifty"]]));
    const [voided, added] = await Promise.all([S.mgrTill.voidOrder(made.order.id), S.till.add(made.order.id, null, { quoteId: quoted.quote.id })]);
    const order = await orderRow(made.order.id);
    if (voided.status === 201) {
      const [entry] = await voidsFor(made.order.id);
      assert.equal(entry.afterJson.originalOrderValueCents, order.totalCents, "the record covers exactly what was cancelled");
    } else {
      assert.equal(order.status, "PENDING", `${voided.status} ${voided.json.code}`);
      assert.equal(added.status, 201);
    }
  }
});

// ---- Limits ----
test("cumulative and concurrent refunds are held to the cashier and manager limits", async () => {
  const sale = async (lines) => {
    const quoted = ok(await S.mgrTill.quote(lines));
    const paid = ok(await S.mgrTill.pay(quoted.quote.id, quoted.quote.totalCents));
    return { orderId: paid.order.id, total: quoted.quote.totalCents };
  };
  const refund = (till, orderId, amountCents, extra = {}) => till.post("/payments/cash/refund", { orderId, amountCents, reason: "Returned", reasonCode: "CUSTOMER_COMPLAINT", ...extra }, { "idempotency-key": key() });
  const refunded = async (orderId) => (await prisma.restaurantRefund.aggregate({ where: { orderPayment: { orderId } }, _sum: { amountCents: true } }))._sum.amountCents || 0;
  const askPin = (orderId, amountCents) => S.till.approve(orderId, amountCents, { kind: "REFUND_PARTIAL" });

  const small = await sale([["hundred"]]);
  assert.equal((await refund(S.till, small.orderId, 100)).json.code, "CORRECTION_APPROVAL_REQUIRED", "never alone");
  assert.equal((await askPin(small.orderId, 5001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  const first = ok(await askPin(small.orderId, 3000));
  ok(await refund(S.till, small.orderId, 3000, { approvalIds: [first.approvalId] }));
  assert.equal((await askPin(small.orderId, 2001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT", "the limit is on the order, not the request");
  const second = ok(await askPin(small.orderId, 2000));
  ok(await refund(S.till, small.orderId, 2000, { approvalIds: [second.approvalId] }));
  assert.equal(await refunded(small.orderId), 5000, "up to and including $50");
  const beyond = await refund(S.till, small.orderId, 1);
  assert.equal(beyond.status, 403, `${beyond.status} ${beyond.json.code}`);

  // A manager racing two refunds that are each within the limit but not together.
  const big = await sale([["hundred"], ["hundred"], ["hundred"]]);
  const raced = await Promise.all([refund(S.mgrTill, big.orderId, 15000), refund(S.mgrTill, big.orderId, 15000)]);
  assert.deepEqual(raced.map((r) => r.status).sort(), [201, 403], JSON.stringify(raced.map((r) => r.json.error)));
  assert.equal(await refunded(big.orderId), 15000);
  assert.equal((await S.mgrTill.approve(big.orderId, 100, { kind: "REFUND_PARTIAL" })).json.code, "CORRECTION_SELF_APPROVAL_DENIED");
  // A wrong authenticator code is a refusal, not a sign-out.
  const wrong = await refund(S.ownerTill, big.orderId, 15000, { mfaCode: "000000" });
  assert.equal(wrong.status, 403, `${wrong.status} ${wrong.json.code}`);
  // The owner carries out what is above the manager limit.
  ok(await refund(S.ownerTill, big.orderId, 15000));
});

test("above the manager limit a manager needs an owner's authorization, bound to that exact void", async () => {
  const made = ok(await S.till.send([["hundred"], ["hundred"], ["hundred"]]));
  const total = (await orderRow(made.order.id)).totalCents;
  assert.equal((await S.till.approve(made.order.id, total)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  assert.equal((await S.mgrTill.voidOrder(made.order.id)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  const approval = ok(await S.ownerTill.post("/corrections/approvals", { orderId: made.order.id, kind: "VOID", amountCents: total, requestedByUserId: S.mgr.id }));
  const approvalId = approval.approvalId || approval.approval?.id;
  ok(await S.mgrTill.voidOrder(made.order.id, { approvalIds: [approvalId] }));
  const [entry] = await voidsFor(made.order.id);
  assert.deepEqual([entry.createdByUserId, entry.afterJson.approvedByUserIds], [S.mgr.id, [S.owner.id]]);
});

test("dashboard cancellation of an unpaid order follows the same rules and writes the same record", async () => {
  const made = ok(await S.till.send([["ten"]]));
  const patch = (user, body, orderId = made.order.id) => call("PATCH", `/api/restaurants/${S.r.restaurant.id}/orders/${orderId}/status`, { token: user.token, body });
  assert.equal((await patch(S.mgr, { status: "CANCELLED" })).json.code, "ORDER_VOID_REASON_REQUIRED");
  assert.ok([401, 403].includes((await patch(S.cashier, { status: "CANCELLED", reason: "Mine" })).status), "a cashier cannot use the dashboard route");
  assert.ok([401, 403, 404].includes((await patch(S.wMgr, { status: "CANCELLED", reason: "Not ours" })).status));
  const done = await patch(S.mgr, { status: "CANCELLED", reason: "Customer phoned to cancel" });
  assert.equal(done.status, 200, `${done.json.code} ${done.json.error}`);
  const [entry] = await voidsFor(made.order.id);
  assert.deepEqual([entry.amountCents, entry.deviceId, entry.afterJson.kitchenCancellation.required], [0, null, true]);
  const big = ok(await S.till.send([["hundred"], ["hundred"], ["hundred"]]));
  assert.equal((await patch(S.mgr, { status: "CANCELLED", reason: "Too large for a manager" }, big.order.id)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  assert.equal((await patch(S.mgr, { status: "REJECTED", reason: "Too large for a manager" }, big.order.id)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  assert.equal((await orderRow(big.order.id)).status, "PENDING");
});

test("limits: managers view, only owners and administrators change, with step-up, audit and no crossing", async () => {
  const url = `/api/restaurants/${S.r.restaurant.id}/pos/corrections/limits`;
  const get = (user) => call("GET", url, { token: user.token });
  const put = (user, body) => call("PUT", url, { token: user.token, body });
  const admin = await makeUser("RESTAURANT_ADMIN", S.r.restaurant.id, "radmin");
  const view = await get(S.mgr);
  assert.deepEqual([view.status, view.json.cashierWithManagerLimitCents, view.json.managerLimitCents, view.json.canChange], [200, 5000, 25000, false]);
  assert.equal((await get(S.cashier)).status, 403);
  assert.ok([403, 404].includes((await get(S.wMgr)).status));
  assert.equal((await put(S.mgr, { managerLimitCents: 20000 })).json.code, "CORRECTION_POLICY_ROLE_DENIED");
  assert.equal((await put(S.cashier, { cashierLimitCents: 100000 })).status, 403);
  assert.ok([403, 404].includes((await put(S.wMgr, { managerLimitCents: 1 })).status));
  assert.equal((await put(admin, { managerLimitCents: 30000 })).json.code, "CORRECTION_POLICY_OWNER_REQUIRED");
  assert.equal((await put(S.owner, { managerLimitCents: 4000 })).json.code, "CORRECTION_LIMIT_ORDER_INVALID", "only the manager limit, below the cashier limit");
  assert.equal((await put(S.owner, { cashierLimitCents: 25001 })).json.code, "CORRECTION_LIMIT_ORDER_INVALID", "only the cashier limit, above the manager limit");
  assert.equal((await put(S.owner, {})).json.code, "CORRECTION_AMOUNT_INVALID");
  assert.equal((await put(S.owner, { managerLimitCents: -1 })).json.code, "CORRECTION_AMOUNT_INVALID");
  const wrongCode = await put(S.owner, { managerLimitCents: 20000, mfaCode: "000000" });
  assert.deepEqual([wrongCode.status, wrongCode.json.code], [403, "AUTH_MFA_CODE_INVALID"], "a wrong code must not look like an expired sign-in");
  const saved = await put(S.owner, { managerLimitCents: 20000, cashierLimitCents: 4000 });
  assert.deepEqual([saved.status, saved.json.managerLimitCents, saved.json.cashierWithManagerLimitCents], [200, 20000, 4000], saved.json.error);
  const audits = await prisma.auditLog.findMany({ where: { restaurantId: S.r.restaurant.id, action: { in: ["finance.correction.cashier_limit_changed", "finance.correction.manager_limit_changed"] } } });
  assert.deepEqual(audits.map((a) => a.action).sort(), ["finance.correction.cashier_limit_changed", "finance.correction.manager_limit_changed"]);
  assert.ok(audits.every((a) => a.actorUserId === S.owner.id));

  // Two changes at once that are each fine alone but cross together.
  for (let round = 0; round < 4; round += 1) {
    ok(await put(S.owner, { managerLimitCents: 20000, cashierLimitCents: 4000 }), 200);
    const both = await Promise.all([put(S.owner, { cashierLimitCents: 15000 }), put(S.owner, { managerLimitCents: 10000 })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.json)));
    const now = (await get(S.mgr)).json;
    assert.ok(now.cashierWithManagerLimitCents <= now.managerLimitCents, JSON.stringify(now));
  }
  // The database refuses a crossed pair even if the application is bypassed.
  const last = await prisma.financialCorrectionPolicy.findFirst({ where: { restaurantId: S.r.restaurant.id }, orderBy: { version: "desc" } });
  const { id, createdAt, version, policyJson, ...base } = last;
  void id; void createdAt; void policyJson;
  for (const crossed of [{ cashierWithManagerLimitCents: 9000, managerLimitCents: 8000 }, { cashierWithManagerLimitCents: 25001 }, { managerLimitCents: 4999 }]) {
    await assert.rejects(prisma.financialCorrectionPolicy.create({ data: { ...base, version: version + 1, policyJson: crossed } }), /constraint/i, JSON.stringify(crossed));
  }
  // A lowered manager limit applies at once.
  ok(await put(S.owner, { managerLimitCents: 1000, cashierLimitCents: 500 }), 200);
  const made = ok(await S.till.send([["fifty"]]));
  assert.equal((await S.mgrTill.voidOrder(made.order.id)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  assert.equal((await S.till.approve(made.order.id, (await orderRow(made.order.id)).totalCents)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
});
