// Financial corrections wired to the cash register: approved tiers, approvals, ledger, notifications and
// business-day close. Disposable local database only.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db \
//   node --experimental-test-module-mocks --test scripts/financial-correction-policy-db-test.mjs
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

// ---- Cashier void of an unpaid order and cashier card refunds: manager PIN approval, limit, audit, concurrency ----
const stripe = { creates: 0, refunds: new Map(), nextStatus: "succeeded", rejectNext: false };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  if (!String(url).startsWith("https://api.stripe.com/v1/refunds")) return realFetch(url, options);
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const key = options.headers?.["Idempotency-Key"];
  if (stripe.refunds.has(key)) return json(200, stripe.refunds.get(key));
  if (stripe.rejectNext) { stripe.rejectNext = false; return json(400, { error: { type: "invalid_request_error", message: "Simulated refund failure" } }); }
  await new Promise((resolve) => setTimeout(resolve, 20));
  stripe.creates += 1;
  const params = new URLSearchParams(options.body);
  const refund = { id: `re_test_${process.pid}_${stripe.creates}`, status: stripe.nextStatus, amount: Number(params.get("amount")) };
  stripe.refunds.set(key, refund);
  return json(200, refund);
};


let cashierCount = 0;
async function freshCashier() {
  const user = await makeUser("CASHIER", S.v.restaurant.id, `cashier-v-${++cashierCount}`);
  return openRegister(S.v, user, "till-v", 0, S.vMgrTill.device);
}
const PIN = "482173";
const key = () => randomBytes(16).toString("hex");
const staffOf = (user) => prisma.restaurantStaff.findUnique({ where: { userId: user.id } });

async function submitOrder(till, lines) {
  const quoted = await till.quote(lines);
  assert.equal(quoted.status, 201, quoted.json.code);
  const made = await till.post("/orders", { quoteId: quoted.json.quote.id });
  assert.equal(made.status, 201, `${made.json.code} ${made.json.error}`);
  return { orderId: made.json.order.id, total: quoted.json.quote.totalCents, quoteId: quoted.json.quote.id };
}

async function cardSale(r, device, totalCents, label) {
  const customer = await prisma.customer.create({ data: { restaurantId: r.restaurant.id, name: label, email: `${label}-${run}@example.test` } });
  const order = await prisma.order.create({ data: { restaurant: { connect: { id: r.restaurant.id } }, location: { connect: { id: r.location.id } }, customer: { connect: { id: customer.id } }, orderNumber: `${run}-${label}`, type: "PICKUP", status: "DELIVERED", subtotalCents: totalCents, totalCents } });
  const payment = await prisma.restaurantOrderPayment.create({ data: { restaurantId: r.restaurant.id, orderId: order.id, status: "PAID", provider: "STRIPE_CONNECT", providerPaymentIntentId: `pi_${run}_${label}`, subtotalCents: totalCents, totalCents, taxCents: 0, restaurantGrossCents: totalCents, restaurantNetCents: totalCents, paidAt: new Date() } });
  void device;
  return { orderId: order.id, paymentId: payment.id, total: totalCents };
}

test("void/refund setup: restaurant, manager and cashier registers, a second restaurant, a card account", async () => {
  process.env.POS_PIN_SIGNIN_ENABLED = "true";
  process.env.STRIPE_CONNECT_SECRET_KEY = "sk_test_local_fake_register_refunds";
  S.v = await makeRestaurant("void", "INTERNAL_DEVELOPMENT");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS += `,${S.v.restaurant.id}`;
  assert.equal((await activateTestTax(S.v, S.admin)).status, 200);
  await prisma.restaurantMerchantAccount.create({ data: { restaurantId: S.v.restaurant.id, provider: "STRIPE_CONNECT", status: "ENABLED", stripeAccountId: `acct_${run}`, stripeChargesEnabled: true } });
  S.vMgr = await makeUser("RESTAURANT_MANAGER", S.v.restaurant.id, "mgr-v");
  S.vOwner = await makeUser("RESTAURANT_OWNER", S.v.restaurant.id, "owner-v");
  S.vCashier = await makeUser("CASHIER", S.v.restaurant.id, "cashier-v");
  S.vCashier2 = await makeUser("CASHIER", S.v.restaurant.id, "cashier-v2");
  S.vMgrTill = await openRegister(S.v, S.vMgr, "till-v", 100000);
  S.vOwnerTill = await openRegister(S.v, S.vOwner, "till-v", 0, S.vMgrTill.device);
  S.vTill = await openRegister(S.v, S.vCashier, "till-v", 0, S.vMgrTill.device);
  S.vTill2 = await openRegister(S.v, S.vCashier2, "till-v", 0, S.vMgrTill.device);
  S.vMgrStaff = await staffOf(S.vMgr);
  // A second manager, so two different approvals can exist for the same request.
  S.vMgr2 = await makeUser("RESTAURANT_MANAGER", S.v.restaurant.id, "mgr-v2");
  await openRegister(S.v, S.vMgr2, "till-v", 0, S.vMgrTill.device);
  S.vMgr2Staff = await staffOf(S.vMgr2);
  // A second restaurant with its own manager, to prove nothing crosses over.
  S.w = await makeRestaurant("void-other", "INTERNAL_DEVELOPMENT");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS += `,${S.w.restaurant.id}`;
  assert.equal((await activateTestTax(S.w, S.admin)).status, 200);
  S.wMgr = await makeUser("RESTAURANT_MANAGER", S.w.restaurant.id, "mgr-w");
  S.wMgrTill = await openRegister(S.w, S.wMgr, "till-w", 10000);
  S.wMgrStaff = await staffOf(S.wMgr);
});

const approveVoid = (till, orderId, amountCents, extra = {}) => till.post("/corrections/manager-approvals", { staffId: S.vMgrStaff.id, pin: PIN, orderId, kind: "VOID", amountCents, note: "Customer left", ...extra });
const voidOrder = (till, orderId, approvalId, extra = {}, idem = key()) => till.post(`/orders/${orderId}/void`, { reason: "Guest left before paying", reasonCode: "ENTERED_IN_ERROR", approvalIds: approvalId ? [approvalId] : [], ...extra }, { "idempotency-key": idem });
const orderStatus = async (id) => (await prisma.order.findUnique({ where: { id } })).status;

test("void of a submitted unpaid order: a cashier always needs a manager PIN approval for this exact order", async () => {
  const sale = await submitOrder(S.vTill, [["ten"]]);
  assert.ok(sale.total <= 5000);
  assert.equal((await voidOrder(S.vTill, sale.orderId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "never alone, even for a small order");
  assert.equal(await orderStatus(sale.orderId), "PENDING");
  assert.equal((await voidOrder(S.vTill, sale.orderId, null, { reason: "x" })).json.code, "ORDER_VOID_REASON_REQUIRED");
  assert.equal((await voidOrder(S.vTill, sale.orderId, null, { reasonCode: null })).json.code, "POS_CORRECTION_REASON_CODE_REQUIRED");
  // The approval request itself is checked against the order.
  assert.equal((await approveVoid(S.vTill, sale.orderId, sale.total - 1)).json.code, "CORRECTION_AMOUNT_INVALID", "a void covers the whole order");
  assert.equal((await approveVoid(S.vTill, sale.orderId, sale.total, { kind: "REFUND_FULL" })).json.code, "CORRECTION_PAYMENT_NOT_FOUND", "an unpaid order has nothing to refund");
  assert.equal((await approveVoid(S.vTill, sale.orderId, sale.total, { pin: "000000" })).status, 403, "a wrong PIN is a 403, so the cashier stays signed in");
  assert.equal((await approveVoid(S.vTill, "nonexistent", sale.total)).status, 404);
  assert.equal(await prisma.financialCorrectionApproval.count({ where: { restaurantId: S.v.restaurant.id, orderId: sale.orderId } }), 0, "nothing was recorded by the refusals");
  const asCashier = await approveVoid(S.vTill, sale.orderId, sale.total, { staffId: (await staffOf(S.vCashier2)).id });
  assert.equal(asCashier.json.code, "CORRECTION_APPROVER_ROLE_DENIED", "only a manager or owner can authorize");
  assert.equal((await approveVoid(S.vMgrTill, sale.orderId, sale.total)).json.code, "CORRECTION_SELF_APPROVAL_DENIED", "a manager cannot approve their own request");

  const approval = await approveVoid(S.vTill, sale.orderId, sale.total);
  assert.equal(approval.status, 201, `${approval.json.code} ${approval.json.error}`);
  assert.ok(new Date(approval.json.expiresAt) - Date.now() <= 5 * 60_000, "short lived");
  assert.equal(JSON.stringify(approval.json).includes(PIN), false, "the PIN is never echoed");
  // Wrong cashier, wrong order, expired: all refused with nothing changed.
  assert.equal((await voidOrder(S.vTill2, sale.orderId, approval.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another cashier");
  const other = await submitOrder(S.vTill, [["ten"]]);
  assert.equal((await voidOrder(S.vTill, other.orderId, approval.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another order");
  // Approvals are append-only rows, so expiry is checked by deciding the same request after the five minutes are up.
  const authz = await api("services/correctionAuthorizationService.js");
  const later = new Date(Date.now() + 6 * 60_000);
  const decide = (now) => prisma.$transaction((tx) => authz.authorizeCorrection({ tx, restaurantId: S.v.restaurant.id, locationId: S.v.location.id, user: { id: S.vCashier.id, role: "CASHIER" }, kind: "VOID", amountCents: sale.total, orderId: sale.orderId, original: { capturedAt: new Date() }, approvalIds: [approval.json.approvalId], now, deviceId: S.vMgrTill.device.id, reasonCode: "ENTERED_IN_ERROR" })).then(() => "allowed", (error) => error.code);
  assert.equal(await decide(new Date()), "allowed", "valid inside its window");
  assert.equal(await decide(later), "CORRECTION_APPROVAL_REQUIRED", "expired");
  assert.deepEqual([await orderStatus(sale.orderId), await orderStatus(other.orderId)], ["PENDING", "PENDING"]);

  const fresh = await approveVoid(S.vTill, sale.orderId, sale.total);
  assert.ok(fresh.status < 300, "the same request by the same manager is the same approval, not a second one");
  const idem = key();
  const done = await voidOrder(S.vTill, sale.orderId, fresh.json.approvalId, {}, idem);
  assert.equal(done.status, 201, `${done.json.code} ${done.json.error}`);
  assert.equal(await orderStatus(sale.orderId), "CANCELLED");
  const entry = await prisma.financialCorrectionEntry.findUnique({ where: { id: done.json.correctionId } });
  assert.deepEqual([entry.kind, entry.amountCents, entry.orderId, entry.createdByUserId, entry.reasonCode, entry.deviceId], ["VOID", 0, sale.orderId, S.vCashier.id, "ENTERED_IN_ERROR", S.vMgrTill.device.id]);
  assert.equal(entry.afterJson.voidedCents, sale.total);
  const used = await prisma.financialCorrectionApproval.findUnique({ where: { id: fresh.json.approvalId } });
  assert.deepEqual([used.approverUserId, used.requestedByUserId, used.consumedByEntryId], [S.vMgr.id, S.vCashier.id, entry.id], "both people recorded on the approval");
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.v.restaurant.id, action: "pos.order.voided", entityId: sale.orderId } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.requestedByUserId, audit.metadataJson.approverUserIds, audit.metadataJson.voidedCents], [S.vCashier.id, S.vCashier.id, [S.vMgr.id], sale.total]);
  assert.ok(await prisma.orderStatusHistory.findFirst({ where: { orderId: sale.orderId, status: "CANCELLED", changedBy: S.vCashier.id } }), "the order history says who voided it");
  assert.equal(JSON.stringify(audit.metadataJson).includes(PIN), false);
  // The same request again is the same void; the approval cannot be used for anything else.
  const replay = await voidOrder(S.vTill, sale.orderId, fresh.json.approvalId, {}, idem);
  assert.deepEqual([replay.status, replay.json.replayed, replay.json.correctionId], [200, true, entry.id]);
  assert.equal(await prisma.financialCorrectionEntry.count({ where: { orderId: sale.orderId } }), 1);
  assert.equal((await voidOrder(S.vTill, sale.orderId, fresh.json.approvalId)).json.code, "ORDER_VOID_NOT_ALLOWED", "a voided order cannot be voided again");
  assert.equal((await S.vTill.post("/payments/cash", { orderId: sale.orderId, amountCents: sale.total })).status >= 400, true, "a voided order cannot be paid");
  assert.equal(await prisma.restaurantOrderPayment.count({ where: { orderId: sale.orderId } }), 0);
  S.vOther = other;
});

test("void: above the cashier limit the cashier path is refused; a paid order is refunded, not voided", async () => {
  const big = await submitOrder(S.vTill, [["seventyFive"]]);
  assert.ok(big.total > 5000);
  assert.equal((await approveVoid(S.vTill, big.orderId, big.total)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  assert.equal((await voidOrder(S.vTill, big.orderId)).json.code, "CORRECTION_DENIED", "the cashier path is refused outright");
  assert.equal(await orderStatus(big.orderId), "PENDING");
  // A manager voids it on their own sign-in, up to the manager limit.
  const byManager = await voidOrder(S.vMgrTill, big.orderId);
  assert.equal(byManager.status, 201, `${byManager.json.code} ${byManager.json.error}`);
  assert.equal(await orderStatus(big.orderId), "CANCELLED");
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.v.restaurant.id, action: "pos.order.voided", entityId: big.orderId } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.approverUserIds], [S.vMgr.id, []]);
  // Above the manager limit it takes an owner.
  const huge = await submitOrder(S.vTill, [["seventyFive"], ["seventyFive"], ["seventyFive"], ["seventyFive"]]);
  assert.ok(huge.total > 25000);
  assert.equal((await voidOrder(S.vMgrTill, huge.orderId)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  assert.equal(await orderStatus(huge.orderId), "PENDING");
  const byOwner = await voidOrder(S.vOwnerTill, huge.orderId);
  assert.equal(byOwner.status, 201, `${byOwner.json.code} ${byOwner.json.error}`);

  const paid = await submitOrder(S.vTill, [["ten"]]);
  const pay = await S.vTill.post("/payments/cash", { orderId: paid.orderId, amountCents: paid.total });
  assert.equal(pay.status, 201, `${pay.json.code} ${pay.json.error}`);
  assert.equal((await approveVoid(S.vTill, paid.orderId, paid.total)).status, 201, "a void of a paid cash sale is the existing cash path");
  assert.equal((await voidOrder(S.vMgrTill, paid.orderId)).json.code, "ORDER_VOID_HAS_PAYMENT");
  assert.equal(await orderStatus(paid.orderId), "PENDING");
});

test("void: another restaurant's manager, PIN and register cannot touch this restaurant's orders", async () => {
  const sale = await submitOrder(S.vTill, [["ten"]]);
  // Their manager's staff id and PIN do not authorize here.
  const foreignManager = await approveVoid(S.vTill, sale.orderId, sale.total, { staffId: S.wMgrStaff.id });
  assert.equal(foreignManager.json.code, "CORRECTION_APPROVER_ROLE_DENIED");
  // Their register cannot name this restaurant's order; nor can their token use this restaurant's URL.
  const foreignVoid = await S.wMgrTill.post(`/orders/${sale.orderId}/void`, { reason: "Not ours", reasonCode: "ENTERED_IN_ERROR" }, { "idempotency-key": key() });
  assert.ok([403, 404].includes(foreignVoid.status), `their register: ${foreignVoid.status}`);
  const wrongTenant = await call("POST", `/api/restaurants/${S.v.restaurant.id}/pos/orders/${sale.orderId}/void`, { token: S.wMgr.token, headers: { ...S.wMgrTill.headers, "idempotency-key": key() }, body: { reason: "Not ours", reasonCode: "ENTERED_IN_ERROR" } });
  assert.ok([401, 403, 404].includes(wrongTenant.status), `cross-tenant: ${wrongTenant.status}`);
  assert.equal(await orderStatus(sale.orderId), "PENDING");
  // An approval made for the other restaurant's order cannot be carried across.
  const theirs = await submitOrder(S.wMgrTill, [["ten"]]);
  const foreignApproval = await S.wMgrTill.post("/corrections/manager-approvals", { staffId: S.wMgrStaff.id, pin: PIN, orderId: sale.orderId, kind: "VOID", amountCents: sale.total });
  assert.ok(foreignApproval.status >= 400, `their approval request: ${foreignApproval.status}`);
  assert.equal(await prisma.financialCorrectionApproval.count({ where: { orderId: sale.orderId } }), 0);
  void theirs;
  S.vSale = sale;
});

test("concurrency: one approval cannot cancel an order twice, and a void and a payment cannot both win", async () => {
  const sale = await submitOrder(S.vTill, [["ten"]]);
  const approval = await approveVoid(S.vTill, sale.orderId, sale.total);
  const results = await Promise.all([voidOrder(S.vTill, sale.orderId, approval.json.approvalId), voidOrder(S.vTill, sale.orderId, approval.json.approvalId), voidOrder(S.vTill, sale.orderId, approval.json.approvalId)]);
  assert.equal(results.filter((r) => r.status === 201).length, 1, results.map((r) => `${r.status}:${r.json.code}`).join(","));
  assert.equal(await prisma.financialCorrectionEntry.count({ where: { orderId: sale.orderId } }), 1);
  assert.equal(await prisma.financialCorrectionApproval.count({ where: { id: approval.json.approvalId, consumedByEntryId: { not: null } } }), 1);

  const race = await submitOrder(S.vTill, [["ten"]]);
  const raceApproval = await approveVoid(S.vTill, race.orderId, race.total);
  const [voided, paid] = await Promise.all([voidOrder(S.vTill, race.orderId, raceApproval.json.approvalId), S.vMgrTill.post("/payments/cash", { orderId: race.orderId, amountCents: race.total })]);
  const status = await orderStatus(race.orderId);
  const payments = await prisma.restaurantOrderPayment.count({ where: { orderId: race.orderId } });
  if (voided.status === 201) assert.deepEqual([status, payments, paid.status >= 400], ["CANCELLED", 0, true], `void won: ${paid.status} ${paid.json.code}`);
  else assert.deepEqual([paid.status, payments, status === "CANCELLED"], [201, 1, false], `payment won: ${voided.status} ${voided.json.code}`);
});

test("cash refund by a cashier still needs the manager PIN, within the cumulative limit, and two at once cannot both pass", async () => {
  const sale = await S.vTill.quote([["fifty"]]).then((q) => S.vTill.pay(q.json.quote.id, q.json.quote.totalCents));
  assert.equal(sale.status, 201);
  const orderId = sale.json.orderId || sale.json.order.id;
  const approve = (amountCents, staffId = S.vMgrStaff.id) => S.vTill.post("/corrections/manager-approvals", { staffId, pin: PIN, orderId, kind: "REFUND_PARTIAL", amountCents });
  const refund = (amountCents, approvalId) => S.vTill.post("/payments/cash/refund", { orderId, amountCents, reason: "Guest returned an item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: approvalId ? [approvalId] : [] }, { "idempotency-key": key() });
  assert.equal((await refund(1000)).json.code, "CORRECTION_APPROVAL_REQUIRED");
  const a = await approve(3000);
  const b = await approve(3000, S.vMgr2Staff.id);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201, "two managers each sign off before either refund exists");
  assert.notEqual(a.json.approvalId, b.json.approvalId);
  const [r1, r2] = await Promise.all([refund(3000, a.json.approvalId), refund(3000, b.json.approvalId)]);
  assert.equal([r1, r2].filter((r) => r.status === 201).length, 1, `${r1.status}:${r1.json.code} ${r2.status}:${r2.json.code}`);
  const refunded = await prisma.restaurantRefund.aggregate({ where: { orderPayment: { orderId } }, _sum: { amountCents: true } });
  assert.equal(refunded._sum.amountCents, 3000, "the cumulative limit holds under concurrency");
  assert.equal((await approve(2001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT", "pieces cannot pass the limit");
  const entries = await prisma.financialCorrectionEntry.findMany({ where: { orderId } });
  assert.equal(entries.length, 1);
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.v.restaurant.id, action: "pos.cash.refunded", entityId: entries[0].orderPaymentId } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.requestedByUserId, audit.metadataJson.approverUserIds.length], [S.vCashier.id, S.vCashier.id, 1]);
  assert.ok([S.vMgr.id, S.vMgr2.id].includes(audit.metadataJson.approverUserIds[0]), "the approving manager is recorded");
});

test("card refund by a cashier: manager PIN approval for this refund, cumulative limit, original card, pending stays pending", async () => {
  const sale = await cardSale(S.v, S.vMgrTill.device, 4000, "card1");
  const approve = (amountCents, extra = {}) => S.vTill.post("/corrections/manager-approvals", { staffId: S.vMgrStaff.id, pin: PIN, orderId: sale.orderId, kind: "REFUND_PARTIAL", amountCents, ...extra });
  const refund = (till, amountCents, approvalId, extra = {}, idem = key()) => till.post("/payments/card/refund", { orderId: sale.orderId, amountCents, reason: "Wrong item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: approvalId ? [approvalId] : [], ...extra }, { "idempotency-key": idem });
  const stripeBefore = stripe.creates;
  assert.equal((await refund(S.vTill, 1000)).json.code, "CORRECTION_APPROVAL_REQUIRED", "never alone");
  assert.equal((await refund(S.vTill, 1000, null, { reason: "" })).json.code, "POS_CARD_REFUND_REASON_REQUIRED");
  assert.equal((await refund(S.vTill, 0)).json.code, "POS_CARD_REFUND_AMOUNT_INVALID");
  assert.equal((await approve(1000, { kind: "VOID" })).json.code, "CORRECTION_KIND_INVALID", "a card sale is refunded, not voided");
  assert.equal((await approve(4001)).json.code, "POS_CASH_REFUND_EXCEEDS_BALANCE", "more than the sale");
  assert.equal(stripe.creates, stripeBefore, "nothing reached the provider");

  const first = await approve(1000);
  assert.equal(first.status, 201, `${first.json.code} ${first.json.error}`);
  assert.equal((await refund(S.vTill2, 1000, first.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another cashier");
  assert.equal((await refund(S.vTill, 999, first.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "another amount");
  const idem = key();
  stripe.nextStatus = "pending";
  const pending = await refund(S.vTill, 1000, first.json.approvalId, {}, idem);
  assert.equal(pending.status, 202, `${pending.json.code} ${pending.json.error}`);
  assert.deepEqual([pending.json.refund.status, pending.json.pending, pending.json.refund.amountCents], ["PENDING", true, 1000]);
  const ledger = await prisma.financialCorrectionEntry.findFirst({ where: { orderId: sale.orderId } });
  assert.deepEqual([ledger.status, ledger.refundTender, ledger.createdByUserId], ["PROCESSING", "CARD", S.vCashier.id], "a pending refund is never recorded as completed");
  // The same request again is the same refund: one provider call.
  const again = await refund(S.vTill, 1000, first.json.approvalId, {}, idem);
  assert.equal(again.json.refund.id, pending.json.refund.id);
  assert.equal(stripe.creates - stripeBefore, 1);
  assert.equal((await refund(S.vTill, 1000, first.json.approvalId)).json.code, "CORRECTION_APPROVAL_REQUIRED", "single use");
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.v.restaurant.id, action: "order_payment.refund.requested", entityId: pending.json.refund.id } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.requestedByUserId, audit.metadataJson.approverUserIds, audit.metadataJson.status], [S.vCashier.id, S.vCashier.id, [S.vMgr.id], "PENDING"]);

  // The provider confirms: a final refund. Cumulative cap: 1000 pending + 4000 limit means 4000 total at most, but the cashier limit is 5000 and the sale is 4000.
  stripe.nextStatus = "succeeded";
  const second = await approve(2500);
  assert.equal(second.status, 201);
  const done = await refund(S.vTill, 2500, second.json.approvalId);
  assert.equal(done.status, 201, `${done.json.code} ${done.json.error}`);
  assert.equal(done.json.refund.status, "SUCCEEDED");
  assert.equal((await approve(501)).json.code, "POS_CASH_REFUND_EXCEEDS_BALANCE", "never more than the original");
  const sum = await prisma.restaurantRefund.aggregate({ where: { orderPayment: { orderId: sale.orderId } }, _sum: { amountCents: true } });
  assert.equal(sum._sum.amountCents, 3500);
  const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderId: sale.orderId }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(rows.map((r) => [r.kind, r.amountCents, r.status]), [["REFUND_PARTIAL", -1000, "PROCESSING"], ["REFUND_PARTIAL", -2500, "COMPLETED"]]);
});

test("card refund: cash sales, other restaurants, the cashier limit and a refused provider", async () => {
  const till = await freshCashier();
  const sale = await cardSale(S.v, S.vMgrTill.device, 9000, "card2");
  const approve = (amountCents, via = till, extra = {}) => via.post("/corrections/manager-approvals", { staffId: S.vMgrStaff.id, pin: PIN, orderId: sale.orderId, kind: "REFUND_PARTIAL", amountCents, ...extra });
  const refund = (till, amountCents, approvalId) => till.post("/payments/card/refund", { orderId: sale.orderId, amountCents, reason: "Wrong item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: approvalId ? [approvalId] : [] }, { "idempotency-key": key() });
  assert.equal((await approve(5001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  assert.equal((await refund(till, 5001)).json.code, "CORRECTION_DENIED", "above the limit the cashier path is refused outright");
  // Cumulative: the limit counts everything already returned on the payment.
  const a = await approve(3000);
  assert.equal((await refund(till, 3000, a.json.approvalId)).status, 201);
  assert.equal((await approve(2001)).json.code, "CORRECTION_ABOVE_CASHIER_LIMIT");
  const b = await approve(2000);
  assert.equal(b.status, 201);
  stripe.rejectNext = true;
  const rejected = await refund(till, 2000, b.json.approvalId);
  assert.ok(rejected.status >= 400 && rejected.status < 500, `provider refusal: ${rejected.status}`);
  const failedRow = await prisma.restaurantRefund.findFirst({ where: { orderPayment: { orderId: sale.orderId }, status: "FAILED" } });
  assert.equal(failedRow.amountCents, 2000, "a refused refund is recorded as failed, never as done");
  // A manager (no approval needed up to $50) can use the direct path; their own identity is the actor.
  const direct = await S.vMgrTill.post("/payments/card/refund", { orderId: sale.orderId, amountCents: 1500, reason: "Manager goodwill", reasonCode: "CUSTOMER_COMPLAINT" }, { "idempotency-key": key() });
  assert.equal(direct.status, 201, `${direct.json.code} ${direct.json.error}`);

  const cash = await till.quote([["ten"]]).then((q) => till.pay(q.json.quote.id, q.json.quote.totalCents));
  const cashOrder = cash.json.orderId || cash.json.order.id;
  const wrong = await till.post("/payments/card/refund", { orderId: cashOrder, amountCents: 100, reason: "Wrong item", reasonCode: "CUSTOMER_COMPLAINT" }, { "idempotency-key": key() });
  assert.equal(wrong.json.code, "POS_CARD_REFUND_NOT_CARD_SALE");
  // Another restaurant: its register cannot refund this sale, and its manager cannot approve one.
  const foreign = await S.wMgrTill.post("/payments/card/refund", { orderId: sale.orderId, amountCents: 100, reason: "Not ours", reasonCode: "CUSTOMER_COMPLAINT" }, { "idempotency-key": key() });
  assert.equal(foreign.status, 404);
  assert.equal((await approve(100, till, { staffId: S.wMgrStaff.id })).json.code, "CORRECTION_APPROVER_ROLE_DENIED");
  const crossUrl = await call("POST", `/api/restaurants/${S.v.restaurant.id}/pos/payments/card/refund`, { token: S.wMgr.token, headers: { ...S.wMgrTill.headers, "idempotency-key": key() }, body: { orderId: sale.orderId, amountCents: 100, reason: "Not ours", reasonCode: "CUSTOMER_COMPLAINT" } });
  assert.ok([401, 403, 404].includes(crossUrl.status), `cross-tenant: ${crossUrl.status}`);
});

test("card refund: two simultaneous refunds with their own approvals cannot exceed the cashier limit or the sale", async () => {
  const till = await freshCashier();
  const sale = await cardSale(S.v, S.vMgrTill.device, 6000, "card3");
  const approve = (amountCents, staffId = S.vMgrStaff.id) => till.post("/corrections/manager-approvals", { staffId, pin: PIN, orderId: sale.orderId, kind: "REFUND_PARTIAL", amountCents });
  const refund = (amountCents, approvalId) => till.post("/payments/card/refund", { orderId: sale.orderId, amountCents, reason: "Wrong item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: [approvalId] }, { "idempotency-key": key() });
  const a = await approve(3000);
  const b = await approve(3000, S.vMgr2Staff.id);
  const [r1, r2] = await Promise.all([refund(3000, a.json.approvalId), refund(3000, b.json.approvalId)]);
  assert.equal([r1, r2].filter((r) => r.status < 300).length, 1, `${r1.status}:${r1.json.code} ${r2.status}:${r2.json.code}`);
  const sum = await prisma.restaurantRefund.aggregate({ where: { orderPayment: { orderId: sale.orderId }, status: { in: ["PENDING", "SUCCEEDED"] } }, _sum: { amountCents: true } });
  assert.equal(sum._sum.amountCents, 3000);
  // The same approval used twice at once: one refund.
  const c = await approve(2000);
  const [s1, s2] = await Promise.all([refund(2000, c.json.approvalId), refund(2000, c.json.approvalId)]);
  assert.equal([s1, s2].filter((r) => r.status < 300).length, 1, `${s1.status}:${s1.json.code} ${s2.status}:${s2.json.code}`);
});

test("closed business day: a cashier cannot void or refund into it and its totals do not change", async () => {
  const till = await freshCashier();
  const sale = await submitOrder(till, [["ten"]]);
  const card = await cardSale(S.v, S.vMgrTill.device, 2000, "card4");
  const approvalV = await approveVoid(till, sale.orderId, sale.total);
  const approvalR = await till.post("/corrections/manager-approvals", { staffId: S.vMgrStaff.id, pin: PIN, orderId: card.orderId, kind: "REFUND_PARTIAL", amountCents: 500 });
  assert.equal(approvalV.status, 201);
  assert.equal(approvalR.status, 201);
  const timeZone = (await prisma.restaurantLocation.findUnique({ where: { id: S.v.location.id } })).timezone || (await prisma.restaurant.findUnique({ where: { id: S.v.restaurant.id } })).timezone || "America/Denver";
  const { businessDateFor } = await import(new URL("../apps/api/src/services/correctionLedgerService.js", import.meta.url).href);
  const closeRow = await prisma.businessDayClose.create({ data: { restaurantId: S.v.restaurant.id, locationKey: "", locationId: null, businessDate: businessDateFor(new Date(), timeZone), timeZone, closedByUserId: S.vOwner.id, closedAt: new Date(), totalsJson: { frozen: true }, reconciliationJson: {}, discrepancyCents: 0, totalsHash: "a".repeat(64) } });
  const voided = await voidOrder(till, sale.orderId, approvalV.json.approvalId);
  assert.deepEqual([voided.status, voided.json.code], [403, "CORRECTION_DENIED"]);
  const refunded = await till.post("/payments/card/refund", { orderId: card.orderId, amountCents: 500, reason: "Wrong item", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: [approvalR.json.approvalId] }, { "idempotency-key": key() });
  assert.deepEqual([refunded.status, refunded.json.code], [403, "CORRECTION_DENIED"]);
  assert.equal(await orderStatus(sale.orderId), "PENDING");
  assert.equal(await prisma.restaurantRefund.count({ where: { orderPayment: { orderId: card.orderId } } }), 0);
  const after = await prisma.businessDayClose.findUnique({ where: { id: closeRow.id } });
  assert.deepEqual(after.totalsJson, { frozen: true }, "the closed day's totals never change");
  // An owner may still correct it; the correction posts to the open day and keeps the original date.
  const byOwner = await voidOrder(S.vOwnerTill, sale.orderId);
  if (byOwner.status === 201) {
    const entry = await prisma.financialCorrectionEntry.findUnique({ where: { id: byOwner.json.correctionId } });
    assert.equal(entry.periodClosedAtCreate, true);
  } else {
    assert.equal(byOwner.json.code, "CORRECTION_APPROVAL_REQUIRED", "or it needs a further sign-off, never a silent change");
  }
  assert.deepEqual((await prisma.businessDayClose.findUnique({ where: { id: closeRow.id } })).totalsJson, { frozen: true });
});
