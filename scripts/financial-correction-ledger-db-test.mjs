// Database test for the financial correction ledger and the customer tip route.
// Disposable LOCAL database only:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node --experimental-test-module-mocks scripts/financial-correction-ledger-db-test.mjs
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP financial correction ledger DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", EMAIL_PROVIDER: "console", JWT_SECRET: "local-fin-test-secret", REFRESH_TOKEN_SECRET: "local-fin-test-refresh" });
console.log = () => {};
mock.module(new URL("../apps/api/src/middleware/entitlements.js", import.meta.url).href, {
  namedExports: {
    assertFeatureForRestaurant: async () => true, assertUsageLimitForRestaurant: async () => true, assertUsageWithinEntitlement: () => true,
    featureGuard: () => (req, res, next) => next(), loadRestaurantEntitlements: async () => ({})
  }
});

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const orderRoutes = (await import("../apps/api/src/routes/orders.js")).default;
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");
const { hashToken } = await import("../apps/api/src/services/orderWorkflowService.js");
const ledger = await import("../apps/api/src/services/correctionLedgerService.js");

const app = express();
app.use(express.json());
app.use("/api/orders", orderRoutes);
app.use(errorHandler);
const runId = `fl${Date.now().toString(36)}`;
let server; let baseUrl; const ctx = {}; let n = 0;

async function call(method, path, { body, headers = {} } = {}) {
  const r = await fetch(`${baseUrl}${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function unpaidOrder({ type = "PICKUP", createdAt } = {}) {
  n += 1;
  const order = await prisma.order.create({
    data: {
      restaurant: { connect: { id: ctx.restaurant.id } }, customer: { connect: { id: ctx.customer.id } }, orderNumber: `${runId}-${n}`, type, status: "PENDING",
      subtotalCents: 2000, totalCents: 2000, trackingTokenHash: hashToken(`t-${runId}-${n}`), trackingTokenExpiresAt: new Date(Date.now() + 86_400_000),
      ...(createdAt ? { createdAt } : {}),
      payment: { create: { amountCents: 2000, restaurantNetCents: 2000, status: "PENDING" } }
    }
  });
  return { order, token: `t-${runId}-${n}` };
}
const tip = (o, token, body, headers) => call("PATCH", `/api/orders/${o.id}/tip?token=${encodeURIComponent(token)}`, { body, headers });

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  ctx.restaurant = await prisma.restaurant.create({ data: { name: `FL ${runId}`, slug: `${runId}-a`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT" } });
  ctx.user = await prisma.user.create({ data: { email: `u-${runId}@example.test`, passwordHash: "x", name: "Actor", role: "RESTAURANT_MANAGER", restaurantId: ctx.restaurant.id } });
  ctx.customer = await prisma.customer.create({ data: { restaurantId: ctx.restaurant.id, name: "Guest", email: `g-${runId}@example.test` } });
});
after(async () => { server?.close(); await prisma.$disconnect(); });

test("tip change writes the order, an audit row and an append-only ledger entry together", async () => {
  const { order, token } = await unpaidOrder();
  const res = await tip(order, token, { tipCents: 300 });
  assert.equal(res.status, 200);
  const after1 = await prisma.order.findUnique({ where: { id: order.id }, include: { payment: true } });
  assert.equal(after1.totalCents, 2300);
  assert.equal(after1.payment.amountCents, 2300);
  const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderId: order.id } });
  assert.equal(rows.length, 1);
  const e = rows[0];
  assert.equal(e.kind, "TIP_ADJUSTMENT");
  assert.equal(e.reasonCode, "CUSTOMER_TIP_CHOICE");
  assert.equal(e.actorType, "CUSTOMER_TOKEN");
  assert.equal(e.amountCents, 300);
  assert.equal(e.beforeJson.totalCents, 2000);
  assert.equal(e.afterJson.totalCents, 2300);
  assert.equal(e.legacyPaymentId, after1.payment.id);
  const audit = await prisma.auditLog.findMany({ where: { restaurantId: ctx.restaurant.id, entityId: { in: [e.id, order.id] } } });
  assert.ok(audit.some((a) => a.action === "finance.correction.tip_adjustment"));
  assert.ok(audit.some((a) => a.action === "order.tip.updated" && a.metadataJson.correctionId === e.id));
});

test("second change appends a new row; unchanged tip appends nothing; same key replays", async () => {
  const { order, token } = await unpaidOrder();
  assert.equal((await tip(order, token, { tipCents: 200 })).status, 200);
  assert.equal((await tip(order, token, { tipCents: 200 })).status, 200);
  assert.equal((await tip(order, token, { tipCents: 500 })).status, 200);
  const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderId: order.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(rows.map((r) => r.amountCents), [200, 300], "before/after chain");
  assert.equal(rows[1].beforeJson.tipCents, 200);
  const key = `key-${runId}-0000000001`;
  const { order: o2, token: t2 } = await unpaidOrder();
  assert.equal((await tip(o2, t2, { tipCents: 100 }, { "Idempotency-Key": key })).status, 200);
  const replay = await tip(o2, t2, { tipCents: 100 }, { "Idempotency-Key": key });
  assert.equal(replay.status, 200);
  assert.equal(await prisma.financialCorrectionEntry.count({ where: { orderId: o2.id } }), 1);
  const reuse = await call("PATCH", `/api/orders/${o2.id}/tip?token=${encodeURIComponent(t2)}`, { body: { tipCents: 900 }, headers: { "Idempotency-Key": key } });
  assert.equal(reuse.status, 409);
  assert.equal(reuse.body.code, "CORRECTION_IDEMPOTENCY_KEY_REUSED");
  assert.equal((await prisma.order.findUnique({ where: { id: o2.id } })).tipCents, 100, "rejected change did not reach the order");
});

test("paid order and closed business day refuse the tip change and write nothing", async () => {
  const { order, token } = await unpaidOrder();
  await prisma.payment.update({ where: { orderId: order.id }, data: { status: "PAID" } });
  assert.equal((await tip(order, token, { tipCents: 100 })).status, 409);
  const { order: old, token: t3 } = await unpaidOrder({ createdAt: new Date("2026-02-15T18:00:00Z") });
  const tz = await ledger.resolveTimeZone(prisma, ctx.restaurant.id, null);
  await prisma.businessDayClose.create({ data: { restaurantId: ctx.restaurant.id, businessDate: ledger.businessDateFor(old.createdAt, tz), timeZone: tz, closedByUserId: "u", totalsJson: {}, reconciliationJson: {}, totalsHash: "x" } });
  const r = await tip(old, t3, { tipCents: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "ORDER_TIP_PERIOD_CLOSED");
  assert.equal(await prisma.financialCorrectionEntry.count({ where: { orderId: old.id } }), 0);
});

test("ledger rows cannot be updated (except status progression), deleted or truncated", async () => {
  const { order, token } = await unpaidOrder();
  await tip(order, token, { tipCents: 50 });
  const row = await prisma.financialCorrectionEntry.findFirst({ where: { orderId: order.id } });
  await assert.rejects(() => prisma.financialCorrectionEntry.update({ where: { id: row.id }, data: { amountCents: 1 } }), /append-only/);
  await assert.rejects(() => prisma.financialCorrectionEntry.update({ where: { id: row.id }, data: { reasonCode: "OTHER" } }), /append-only/);
  await assert.rejects(() => prisma.financialCorrectionEntry.delete({ where: { id: row.id } }), /cannot be deleted/);
  await assert.rejects(() => prisma.$executeRawUnsafe('TRUNCATE "FinancialCorrectionEntry"'), /cannot be deleted/);
  await assert.rejects(() => prisma.financialCorrectionEntry.update({ where: { id: row.id }, data: { status: "FAILED" } }), /final/);
});

test("pending entry may progress once, then is final", async () => {
  const base = { restaurantId: ctx.restaurant.id, kind: "NOTE", idempotencyKey: `pend-${runId}-000000001`, request: { a: 1 }, reasonCode: "OTHER_WITH_NOTE", amountCents: 0, before: {}, after: {}, businessDate: new Date("2026-01-01"), postedBusinessDate: new Date("2026-01-01"), createdByUserId: ctx.user.id, status: "PROCESSING" };
  const { entry } = await prisma.$transaction((tx) => ledger.appendCorrection(tx, base));
  await prisma.financialCorrectionEntry.update({ where: { id: entry.id }, data: { status: "COMPLETED", completedAt: new Date() } });
  await assert.rejects(() => prisma.financialCorrectionEntry.update({ where: { id: entry.id }, data: { status: "FAILED" } }), /final/);
});

test("database refuses corrections that total more than the captured amount, even if the app does not", async () => {
  const order = await prisma.order.create({ data: { restaurant: { connect: { id: ctx.restaurant.id } }, customer: { connect: { id: ctx.customer.id } }, orderNumber: `${runId}-cap`, type: "PICKUP", status: "PENDING", subtotalCents: 1000, totalCents: 1000 } });
  const pay = await prisma.restaurantOrderPayment.create({ data: { restaurantId: ctx.restaurant.id, orderId: order.id, status: "PAID", subtotalCents: 1000, totalCents: 1000, restaurantGrossCents: 1000, restaurantNetCents: 1000, provider: "MANUAL" } });
  const mk = (i, amount) => ({ restaurantId: ctx.restaurant.id, kind: "REFUND_PARTIAL", orderId: order.id, orderPaymentId: pay.id, idempotencyKey: `cap-${runId}-${i}-000000`, request: { i }, reasonCode: "CUSTOMER_COMPLAINT", amountCents: amount, before: {}, after: {}, businessDate: new Date("2026-01-01"), postedBusinessDate: new Date("2026-01-01"), createdByUserId: ctx.user.id });
  await prisma.$transaction((tx) => ledger.appendCorrection(tx, mk(1, -600)));
  await assert.rejects(() => prisma.$transaction((tx) => ledger.appendCorrection(tx, mk(2, -500))), /exceed the captured amount/);
  await prisma.$transaction((tx) => ledger.appendCorrection(tx, mk(3, -400)));
  assert.equal(await ledger.reducedCentsForPayment(prisma, pay.id), 1000);
  // Concurrent attempts: only what fits survives.
  const o2 = await prisma.order.create({ data: { restaurant: { connect: { id: ctx.restaurant.id } }, customer: { connect: { id: ctx.customer.id } }, orderNumber: `${runId}-cap2`, type: "PICKUP", status: "PENDING", subtotalCents: 1000, totalCents: 1000 } });
  const p2 = await prisma.restaurantOrderPayment.create({ data: { restaurantId: ctx.restaurant.id, orderId: o2.id, status: "PAID", subtotalCents: 1000, totalCents: 1000, restaurantGrossCents: 1000, restaurantNetCents: 1000, provider: "MANUAL" } });
  const results = await Promise.allSettled([1, 2, 3, 4].map((i) => prisma.$transaction((tx) => ledger.appendCorrection(tx, { ...mk(i + 10, -400), orderId: o2.id, orderPaymentId: p2.id, idempotencyKey: `race-${runId}-${i}-00000` }))));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2, "400 x 2 = 800 fits, a third would be 1200");
  assert.ok(await ledger.reducedCentsForPayment(prisma, p2.id) <= 1000);
});
