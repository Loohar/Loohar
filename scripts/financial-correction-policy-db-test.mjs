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

// ---- Financial corrections: approved tiers, approvals, ledger, notifications, business-day close ----
const ledgerSvc = await api("services/correctionLedgerService.js");
const notifySvc = await api("services/correctionNotificationService.js");

async function cashSale(till, lines = [["hundred"]], tender = 12000) {
  const quoted = await till.quote(lines);
  const sale = await till.pay(quoted.json.quote.id, tender);
  assert.equal(sale.status, 201, sale.json.code);
  return { orderId: sale.json.order.id, total: quoted.json.quote.totalCents };
}

test("finance setup: a restaurant with a manager till and an owner on the same register", async () => {
  S.f = await makeRestaurant("fin", "INTERNAL_DEVELOPMENT");
  process.env.LOOHAR_TEST_TAX_RESTAURANT_IDS += `,${S.f.restaurant.id}`;
  assert.equal((await activateTestTax(S.f, S.admin)).status, 200);
  S.fMgr = await makeUser("RESTAURANT_MANAGER", S.f.restaurant.id, "mgr-f");
  S.fOwner = await makeUser("RESTAURANT_OWNER", S.f.restaurant.id, "owner-f");
  S.fOwner2 = await makeUser("TENANT_OWNER", S.f.restaurant.id, "owner2-f");
  S.fMgrTill = await openRegister(S.f, S.fMgr, "till-f", 100000);
  S.fOwnerTill = await openRegister(S.f, S.fOwner, "till-f", 0, S.fMgrTill.device);
});

test("reason code is required and must be on the list; small manager refund is allowed alone", async () => {
  const sale = await cashSale(S.fMgrTill);
  const send = (body, key = randomBytes(16).toString("hex")) => S.fMgrTill.post("/payments/cash/refund", { orderId: sale.orderId, reason: "Cold food", ...body }, { "idempotency-key": key });
  assert.equal((await send({ amountCents: 1000 })).json.code, "POS_CORRECTION_REASON_CODE_REQUIRED");
  assert.equal((await send({ amountCents: 1000, reasonCode: "MADE_UP" })).json.code, "POS_CORRECTION_REASON_CODE_INVALID");
  const ok = await send({ amountCents: 5000, reasonCode: "CUSTOMER_COMPLAINT" });
  assert.equal(ok.status, 201, ok.json.code);
  const entry = await prisma.financialCorrectionEntry.findUnique({ where: { id: ok.json.correctionId } });
  assert.deepEqual([entry.kind, entry.amountCents, entry.tender, entry.refundTender, entry.reasonCode, entry.createdByUserId, entry.actorRole], ["REFUND_PARTIAL", -5000, "CASH", "CASH", "CUSTOMER_COMPLAINT", S.fMgr.id, "RESTAURANT_MANAGER"]);
  assert.equal(entry.beforeJson.refundedCents, 0);
  assert.equal(entry.afterJson.refundedCents, 5000);
  assert.ok(entry.cashLedgerEntryId && entry.cashDrawerSessionId === null || entry.cashDrawerSessionId, "linked to the drawer ledger");
  assert.equal(entry.deviceId, S.fMgrTill.device.id);
  assert.ok(await prisma.auditLog.findFirst({ where: { entityId: entry.id, action: "finance.correction.refund_partial" } }));
  S.f.sale = sale;
});

test("over the manager limit needs an owner with step-up; approval is bound to the exact amount, single use, never self", async () => {
  const sale = await cashSale(S.fMgrTill, [["hundred"], ["hundred"], ["hundred"]], 35000);
  assert.ok(sale.total > 28000);
  const refund = (amountCents, approvalIds, key = randomBytes(16).toString("hex")) => S.fMgrTill.post("/payments/cash/refund", { orderId: sale.orderId, amountCents, reason: "Wrong order", reasonCode: "WRONG_TENDER", approvalIds }, { "idempotency-key": key });
  const needs = await refund(26000, []);
  assert.deepEqual([needs.status, needs.json.code, needs.json.approval.minRole, needs.json.kind, needs.json.aboveManagerLimit], [403, "CORRECTION_APPROVAL_REQUIRED", "OWNER", "REFUND_PARTIAL", true]);
  assert.equal(await prisma.restaurantRefund.count({ where: { orderPayment: { orderId: sale.orderId } } }), 0, "nothing written while approval is missing");

  const approve = (till, body) => till.post("/corrections/approvals", { orderId: sale.orderId, kind: "REFUND_PARTIAL", amountCents: 26000, requestedByUserId: S.fMgr.id, ...body });
  assert.equal((await approve(S.fMgrTill, {})).json.code, "CORRECTION_SELF_APPROVAL_DENIED");
  const forOwner = await approve(S.fMgrTill, { requestedByUserId: S.fOwner.id });
  assert.equal(forOwner.status, 201, "a manager may record a sign-off for someone else; the engine still needs an owner");
  assert.equal((await refund(26000, [forOwner.json.approvalId])).json.code, "CORRECTION_APPROVAL_REQUIRED", "a manager sign-off is not enough above the manager limit");

  const owner = await approve(S.fOwnerTill, {});
  assert.equal(owner.status, 201, owner.json.code);
  assert.equal(owner.json.stepUpVerified, true, "the owner's session carries a fresh two-step check");
  const wrongAmount = await refund(26100, [owner.json.approvalId]);
  assert.equal(wrongAmount.json.code, "CORRECTION_APPROVAL_REQUIRED", "approval for $260.00 does not cover $261.00");
  const key = randomBytes(16).toString("hex");
  const ok = await refund(26000, [owner.json.approvalId], key);
  assert.equal(ok.status, 201, ok.json.code);
  const entry = await prisma.financialCorrectionEntry.findUnique({ where: { id: ok.json.correctionId } });
  assert.deepEqual(entry.approvalIdsJson, [owner.json.approvalId]);
  const used = await prisma.financialCorrectionApproval.findUnique({ where: { id: owner.json.approvalId } });
  assert.equal(used.consumedByEntryId, entry.id);
  assert.equal((await refund(26000, [owner.json.approvalId], key)).status, 200, "a retry of the same request replays and needs no second approval");
  assert.equal((await refund(2000, [owner.json.approvalId])).json.code, "CORRECTION_APPROVAL_REQUIRED", "$20 more takes the order past the manager limit, and the used approval covers nothing");
  await assert.rejects(prisma.financialCorrectionApproval.update({ where: { id: used.id }, data: { amountCents: 1 } }), /append-only|already used/);
});

test("splitting a refund cannot pass the manager limit: the limit is on the whole order", async () => {
  const sale = await cashSale(S.fMgrTill, [["hundred"], ["hundred"], ["hundred"]], 35000);
  const refund = (till, amountCents, extra = {}) => till.post("/payments/cash/refund", { orderId: sale.orderId, amountCents, reason: "Large party left", reasonCode: "CUSTOMER_COMPLAINT", ...extra }, { "idempotency-key": randomBytes(16).toString("hex") });
  assert.equal((await refund(S.fMgrTill, 20000)).status, 201, "within the manager's own limit");
  assert.equal((await refund(S.fMgrTill, 5001)).json.code, "CORRECTION_APPROVAL_REQUIRED", "one cent past $250 in total");
  assert.equal((await refund(S.fMgrTill, 5000)).status, 201, "up to and including $250 in total");
  assert.equal((await refund(S.fMgrTill, 1)).json.code, "CORRECTION_APPROVAL_REQUIRED", "nothing more without an owner");
  S.fOwner2Till = await openRegister(S.f, S.fOwner2, "till-f", 0, S.fMgrTill.device);
  const byOwner = await refund(S.fOwner2Till, 1000);
  assert.equal(byOwner.status, 201, `${byOwner.json.code} ${byOwner.json.error}`);
});

test("a closed business day needs an owner even for a small refund, and notifies owners", async () => {
  const sale = await cashSale(S.fMgrTill, [["ten"]], 2000);
  const tz = await ledgerSvc.resolveTimeZone(prisma, S.f.restaurant.id, null);
  const today = ledgerSvc.businessDateFor(new Date(), tz);
  await prisma.businessDayClose.create({ data: { restaurantId: S.f.restaurant.id, businessDate: today, timeZone: tz, closedByUserId: S.fOwner.id, totalsJson: {}, reconciliationJson: {}, totalsHash: "t" } });
  const refund = (ids) => S.fMgrTill.post("/payments/cash/refund", { orderId: sale.orderId, amountCents: 300, reason: "Late complaint", reasonCode: "CUSTOMER_COMPLAINT", approvalIds: ids }, { "idempotency-key": randomBytes(16).toString("hex") });
  const needs = await refund([]);
  assert.deepEqual([needs.status, needs.json.code, needs.json.approval.minRole], [403, "CORRECTION_APPROVAL_REQUIRED", "OWNER"]);
  const approval = await S.fOwnerTill.post("/corrections/approvals", { orderId: sale.orderId, kind: "REFUND_PARTIAL", amountCents: 300, requestedByUserId: S.fMgr.id });
  const ok = await refund([approval.json.approvalId]);
  assert.equal(ok.status, 201, ok.json.code);
  const entry = await prisma.financialCorrectionEntry.findUnique({ where: { id: ok.json.correctionId } });
  assert.equal(entry.periodClosedAtCreate, true);
  // The closed day's own row cannot be rewritten.
  const close = await prisma.businessDayClose.findFirst({ where: { restaurantId: S.f.restaurant.id } });
  await assert.rejects(prisma.businessDayClose.update({ where: { id: close.id }, data: { totalsHash: "x" } }), /append-only/);
});

test("owner notifications go through the notification service for high value, closed day, chargeback and unusual activity", async () => {
  const sent = [];
  const send = async (message) => { sent.push(message); return { queued: false }; };
  const base = { restaurantId: S.f.restaurant.id, kind: "REFUND_PARTIAL", amountCents: 12000, actorUserId: S.fMgr.id, orderNumber: "N-1", correctionId: "c1", reasonCode: "CUSTOMER_COMPLAINT", client: prisma, send };
  const r = await notifySvc.notifyCorrectionEvents({ ...base, events: ["HIGH_VALUE_REFUND", "CLOSED_DAY_CORRECTION"] });
  assert.equal(r.sent, 2, "both owners");
  assert.equal(sent[0].template, "finance_alert");
  assert.ok(sent[0].data.lines.some((l) => l.includes("$120.00")));
  assert.ok(!JSON.stringify(sent[0]).match(/card|pan|cvv/i));
  // Unusual activity: this manager has now made more than the daily limit.
  const many = await notifySvc.notifyCorrectionEvents({ ...base, events: [] });
  assert.ok(many.events.includes("UNUSUAL_REFUND_RATE") === (await prisma.financialCorrectionEntry.count({ where: { restaurantId: S.f.restaurant.id, createdByUserId: S.fMgr.id } })) >= 5);
  const failing = await notifySvc.notifyCorrectionEvents({ ...base, events: ["CHARGEBACK_ADJUSTMENT"], send: async () => { throw new Error("provider down"); } });
  assert.equal(failing.error, true, "a failed notification is reported, never thrown");
});

test("business day close: reconciles, blocks on open drawers and pending refunds, needs an owner for a difference", async () => {
  const day = "2026-03-02";
  // A drawer session left open from that day blocks the close; a pending refund also blocks it.
  await prisma.cashDrawerSession.create({ data: { restaurantId: S.f.restaurant.id, cashDrawerId: S.fMgrTill.device.cashDrawerId, openedByUserId: S.fMgr.id, openedAt: new Date(`${day}T14:00:00Z`) } });
  const blocked = await S.fMgrTill.post(`/business-day/${day}/close`, {});
  assert.deepEqual([blocked.status, blocked.json.code], [409, "BUSINESS_DAY_BLOCKED"]);
  assert.ok(blocked.json.blockers.some((b) => b.code === "DRAWER_SESSIONS_OPEN"));
  const notEnded = await S.fMgrTill.post("/business-day/2999-01-01/close", {});
  assert.deepEqual([notEnded.status, notEnded.json.code], [409, "BUSINESS_DAY_NOT_ENDED"]);
  assert.equal((await S.fMgrTill.post("/business-day/not-a-date/close", {})).json.code, "BUSINESS_DAY_INVALID");
  const svc = await api("services/businessDayService.js");
  assert.equal(await svc.previewBusinessDay({ restaurantId: S.f.restaurant.id, user: { id: "x", role: "CASHIER" }, businessDate: day }).catch((e) => e.code), "BUSINESS_DAY_ROLE_DENIED");
  // Open drawers belong to the real clock; reconcile() is the pure part and is checked directly.
  const clean = svc.reconcile({});
  assert.equal(clean.balanced, true);
  const off = svc.reconcile({ unledgeredRefunds: [{ amountCents: 700 }], cashRefundLedgerCents: -500, cashRefundCorrectionCents: -500, drawerDiscrepancyCents: -100 });
  assert.deepEqual([off.discrepancyCents, off.balanced], [800, false]); // differences add up; they never offset
  // Two drawers, one $3.00 short and one $1.00 over: shown separately, never netted away.
  const mixed = svc.reconcile({ drawerDiscrepancyCents: -200, drawerAbsoluteCents: 400 });
  assert.deepEqual([mixed.drawerShortageCents, mixed.drawerOverageCents, mixed.drawerDiscrepancyCents], [300, 100, -200]);
  assert.equal(svc.reconcile({ openSessions: 1, pendingRefunds: 1 }).blockers.length, 2);
  assert.equal(svc.tenderOf({ provider: "MANUAL", quoteJson: { source: "POS_CASH" } }), "CASH");
  assert.equal(svc.tenderOf({ provider: "STRIPE_CONNECT" }), "CARD");

  // A separate restaurant with nothing open can close a past day; closing twice returns the same record.
  S.g = await makeRestaurant("fin-quiet", "INTERNAL_DEVELOPMENT");
  S.gOwner = await makeUser("RESTAURANT_OWNER", S.g.restaurant.id, "owner-g");
  const gCust = await prisma.customer.create({ data: { restaurantId: S.g.restaurant.id, name: "G", email: `g-${run}@example.test` } });
  const oldPayment = await prisma.order.create({ data: { restaurant: { connect: { id: S.g.restaurant.id } }, customer: { connect: { id: gCust.id } }, orderNumber: `${run}-g1`, type: "PICKUP", status: "DELIVERED", subtotalCents: 1000, totalCents: 1000 } });
  const pay = await prisma.restaurantOrderPayment.create({ data: { restaurantId: S.g.restaurant.id, orderId: oldPayment.id, status: "PAID", provider: "MANUAL", quoteJson: { source: "POS_CASH" }, subtotalCents: 1000, totalCents: 1000, taxCents: 80, restaurantGrossCents: 1000, restaurantNetCents: 1000, paidAt: new Date(`${day}T18:00:00Z`) } });
  const preview = await svc.previewBusinessDay({ restaurantId: S.g.restaurant.id, user: S.gOwner, businessDate: day });
  assert.deepEqual([preview.totals.sales.count, preview.totals.sales.capturedCents, preview.totals.sales.byTender.CASH, preview.reconciliation.balanced], [1, 1000, 1000, true]);
  const closed = await svc.closeBusinessDay({ restaurantId: S.g.restaurant.id, user: S.gOwner, businessDate: day });
  assert.equal(closed.replayed, false);
  assert.equal(closed.close.totalsHash.length, 64);
  assert.equal((await svc.closeBusinessDay({ restaurantId: S.g.restaurant.id, user: S.gOwner, businessDate: day })).close.id, closed.close.id);

  // A refund the provider made outside Loohar is not in the correction ledger: the day does not reconcile.
  const day2 = "2026-03-03";
  const o2 = await prisma.order.create({ data: { restaurant: { connect: { id: S.g.restaurant.id } }, customer: { connect: { id: gCust.id } }, orderNumber: `${run}-g2`, type: "PICKUP", status: "DELIVERED", subtotalCents: 2000, totalCents: 2000 } });
  const p2 = await prisma.restaurantOrderPayment.create({ data: { restaurantId: S.g.restaurant.id, orderId: o2.id, status: "PARTIALLY_REFUNDED", provider: "STRIPE_CONNECT", subtotalCents: 2000, totalCents: 2000, restaurantGrossCents: 2000, restaurantNetCents: 2000, paidAt: new Date(`${day2}T18:00:00Z`) } });
  await prisma.restaurantRefund.create({ data: { restaurantId: S.g.restaurant.id, orderPaymentId: p2.id, provider: "STRIPE_CONNECT", status: "SUCCEEDED", amountCents: 700, reason: "provider_initiated", createdAt: new Date(`${day2}T19:00:00Z`) } });
  const manager = await makeUser("RESTAURANT_MANAGER", S.g.restaurant.id, "mgr-g");
  const noOwner = await svc.closeBusinessDay({ restaurantId: S.g.restaurant.id, user: manager, businessDate: day2 }).catch((e) => e.code);
  assert.equal(noOwner, "BUSINESS_DAY_DISCREPANCY_OWNER_REQUIRED");
  const noNote = await svc.closeBusinessDay({ restaurantId: S.g.restaurant.id, user: S.gOwner, businessDate: day2 }).catch((e) => e.code);
  assert.equal(noNote, "BUSINESS_DAY_DISCREPANCY_NOTE_REQUIRED");
  const ack = await svc.closeBusinessDay({ restaurantId: S.g.restaurant.id, user: S.gOwner, businessDate: day2, acknowledgeDiscrepancy: true, discrepancyNote: "Refund issued in the provider dashboard" });
  assert.deepEqual([ack.close.discrepancyCents, ack.close.acknowledgedByUserId], [700, S.gOwner.id]);
  void pay;
});

test("cashier limit settings: managers read it, owners change it with an audit entry, cashiers and other restaurants are refused", async () => {
  const url = (r, suffix = "") => `/api/restaurants/${r.restaurant.id}/pos/corrections/cashier-limit${suffix}`;
  const cashier = await makeUser("CASHIER", S.f.restaurant.id, "cashier-f");
  const read = (r, user) => call("GET", url(r, "/settings"), { token: user.token });
  const standing = await read(S.f, S.fMgr);
  assert.deepEqual([standing.status, standing.json.cashierWithManagerLimitCents], [200, 5000], "the standard limit is $50 until it is changed");
  assert.equal((await read(S.f, cashier)).json.code, "CORRECTION_POLICY_ROLE_DENIED", "a cashier cannot open the settings read");
  const other = await read(S.f, S.gOwner);
  assert.ok([401, 403, 404].includes(other.status), `another restaurant's owner is refused: ${other.status}`);
  assert.equal(other.json.cashierWithManagerLimitCents, undefined);

  const put = (r, user, body) => call("PUT", url(r), { token: user.token, body });
  assert.equal((await put(S.f, S.fMgr, { limitCents: 1000 })).json.code, "CORRECTION_POLICY_ROLE_DENIED", "a manager may view but not change the limit");
  assert.equal((await put(S.f, cashier, { limitCents: 1000 })).json.code, "CORRECTION_POLICY_ROLE_DENIED");
  const crossPut = await put(S.f, S.gOwner, { limitCents: 1000 });
  assert.ok([401, 403, 404].includes(crossPut.status), `another restaurant's owner cannot change it: ${crossPut.status}`);
  assert.equal((await put(S.f, S.fOwner, { limitCents: -1 })).json.code, "CORRECTION_AMOUNT_INVALID");
  assert.equal((await put(S.f, S.fOwner, { limitCents: 12.5 })).json.code, "CORRECTION_AMOUNT_INVALID");
  assert.equal((await read(S.f, S.fMgr)).json.cashierWithManagerLimitCents, 5000, "refusals changed nothing");

  const changed = await put(S.f, S.fOwner, { limitCents: 3000 });
  assert.equal(changed.status, 200, changed.json.code);
  assert.equal((await read(S.f, S.fMgr)).json.cashierWithManagerLimitCents, 3000);
  assert.equal((await read(S.g, S.gOwner)).json.cashierWithManagerLimitCents, 5000, "the other restaurant keeps its own limit");
  const audit = await prisma.auditLog.findFirst({ where: { restaurantId: S.f.restaurant.id, action: "finance.correction.cashier_limit_changed" }, orderBy: { createdAt: "desc" } });
  assert.deepEqual([audit.actorUserId, audit.metadataJson.beforeCents, audit.metadataJson.afterCents], [S.fOwner.id, 5000, 3000]);
  assert.equal(await put(S.f, S.fOwner, { limitCents: 5000 }).then((r) => r.status), 200, "restored for later tests");
});

test("business day close over HTTP: a cashier and another restaurant cannot close or preview a day", async () => {
  const day = "2026-03-09";
  const path = (r, suffix = "") => `/api/restaurants/${r.restaurant.id}/pos/business-day/${day}${suffix}`;
  const cross = await call("POST", path(S.f, "/close"), { token: S.gOwner.token, body: {} });
  assert.ok([401, 403, 404].includes(cross.status), `close from another restaurant: ${cross.status}`);
  assert.equal((await call("GET", path(S.f), { token: S.gOwner.token })).json.totals, undefined);
  assert.equal(await prisma.businessDayClose.count({ where: { restaurantId: S.f.restaurant.id, businessDate: new Date(`${day}T00:00:00Z`) } }), 0);
  const cashier = await makeUser("CASHIER", S.f.restaurant.id, "cashier-f2");
  const till = await openRegister(S.f, cashier, "till-f", 0, S.fMgrTill.device);
  const denied = await till.post(`/business-day/${day}/close`, {});
  assert.deepEqual([denied.status, denied.json.code], [403, "BUSINESS_DAY_ROLE_DENIED"]);
  assert.equal(await prisma.businessDayClose.count({ where: { restaurantId: S.f.restaurant.id, businessDate: new Date(`${day}T00:00:00Z`) } }), 0);
});
