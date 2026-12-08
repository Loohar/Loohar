// Database-backed HTTP test for the customer storefront payload used by web checkout.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node --experimental-test-module-mocks scripts/storefront-checkout-db-test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, mock, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = "";
try {
  host = new URL(databaseUrl).hostname;
} catch {
  host = "";
}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP storefront DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", JWT_SECRET: "local-storefront-test" });
mock.module(new URL("../apps/api/src/middleware/entitlements.js", import.meta.url).href, {
  namedExports: { assertFeatureForRestaurant: async () => true, assertUsageWithinEntitlement: () => true, featureGuard: () => (req, res, next) => next(), loadRestaurantEntitlements: async () => ({}) }
});

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const customerRoutes = (await import("../apps/api/src/routes/customer.js")).default;
const publicRoutes = (await import("../apps/api/src/routes/public.js")).default;
const { stripeSubscriptionPeriod } = await import("../apps/api/src/utils/stripeSubscriptionPeriod.js");
const { hashToken } = await import("../apps/api/src/services/orderWorkflowService.js");
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");
const app = express();
app.use(express.json());
app.use("/api/customer", customerRoutes);
app.use("/api/public", publicRoutes);
app.use(errorHandler);

const runId = `sf${Date.now().toString(36)}`;
let server;
let baseUrl;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const restaurant = await prisma.restaurant.create({ data: { name: "Storefront", slug: `${runId}`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT" } });
  const category = await prisma.menuCategory.create({ data: { restaurantId: restaurant.id, name: "Bowls" } });
  const item = await prisma.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name: "Bowl", priceCents: 1000 } });
  const group = await prisma.menuItemOptionGroup.create({ data: { menuItemId: item.id, name: "Protein", minSelect: 1, maxSelect: 1, required: true } });
  await prisma.menuItemOption.create({ data: { menuItemId: item.id, optionGroupId: group.id, name: "Chicken", priceCents: 0 } });
});
after(async () => {
  server?.close();
  await prisma.$disconnect();
});

for (const path of ["restaurants", "sites"]) {
  test(`/${path}/:slug exposes modifier groups but no internal tenant fields`, async () => {
    const response = await fetch(`${baseUrl}/api/customer/${path}/${runId}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    const [item] = body.restaurant.categories[0].items;
    assert.equal(item.optionGroups.length, 1, "required modifier groups reach the storefront");
    assert.equal(item.optionGroups[0].options[0].name, "Chicken");
    assert.deepEqual(body.fulfillment, { pickup: true, delivery: true }, "storefront reports the fulfilment checkout accepts");
    for (const field of ["billingMode", "tenantClassification", "trialConfigJson", "paymentLifecycleStatus", "settingsJson", "tenantLifecycleStatus"]) {
      assert.equal(field in body.restaurant, false, `${field} is not public`);
    }
  });
}

const INTERNAL_FIELDS = ["billingMode", "tenantClassification", "trialConfigJson", "paymentLifecycleStatus", "settingsJson", "tenantLifecycleStatus", "trialEndsAt", "onboardingSkippedSteps", "deliveryZoneJson", "coupons"];
for (const path of [`restaurants/${"SLUG"}`, `sites/${"SLUG"}`, `restaurants/${"SLUG"}/site`, `sites/${"SLUG"}/site`, `restaurants/${"SLUG"}/order-config`]) {
  test(`/api/public/${path} returns no internal tenant fields`, async () => {
    const response = await fetch(`${baseUrl}/api/public/${path.replace("SLUG", runId)}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    for (const key of ["restaurant", "tenant"]) {
      if (!body[key]) continue;
      assert.equal(body[key].id !== undefined, true);
      for (const field of INTERNAL_FIELDS) assert.equal(field in body[key], false, `${key}.${field} is not public`);
    }
  });
}

test("a customer tracking an order sees whether it is paid", async () => {
  const restaurant = await prisma.restaurant.findUnique({ where: { slug: runId } });
  const customer = await prisma.customer.create({ data: { restaurantId: restaurant.id, name: "Tracker", email: `tracker-${runId}@example.test` } });
  const trackingToken = `track-${runId}`;
  const order = await prisma.order.create({
    data: {
      restaurant: { connect: { id: restaurant.id } },
      customer: { connect: { id: customer.id } },
      orderNumber: `${runId}-track`,
      type: "PICKUP",
      subtotalCents: 4140,
      taxCents: 342,
      restaurantTipCents: 300,
      totalCents: 4782,
      trackingTokenHash: hashToken(trackingToken),
      trackingTokenExpiresAt: new Date(Date.now() + 86_400_000)
    }
  });
  const payment = await prisma.restaurantOrderPayment.create({
    data: {
      restaurantId: restaurant.id, orderId: order.id, provider: "STRIPE_CONNECT", status: "REQUIRES_PAYMENT_METHOD",
      subtotalCents: 4140, taxCents: 342, restaurantTipCents: 300, totalCents: 4782, restaurantGrossCents: 4782, restaurantNetCents: 4782,
      checkoutIdempotencyKeyHash: `hash-${runId}-track`
    }
  });
  const statusUrl = `${baseUrl}/api/customer/orders/${order.id}/status?token=${encodeURIComponent(trackingToken)}`;
  const unpaid = await (await fetch(statusUrl)).json();
  assert.equal(unpaid.payment.status, "REQUIRES_PAYMENT_METHOD");
  assert.equal(unpaid.payment.totalCents, 4782);
  assert.equal("checkoutIdempotencyKeyHash" in unpaid.payment, false, "internal payment fields stay private");

  await prisma.restaurantOrderPayment.update({ where: { id: payment.id }, data: { status: "PAID", paidAt: new Date() } });
  const paid = await (await fetch(statusUrl)).json();
  assert.equal(paid.payment.status, "PAID");
  assert.ok(paid.payment.paidAt);

  const wrongToken = await fetch(`${baseUrl}/api/customer/orders/${order.id}/status?token=not-the-token`);
  assert.equal(wrongToken.status, 403, "payment state needs the order's own tracking token");
});

test("subscription periods pair start and end from the item that renews first", () => {
  assert.deepEqual(stripeSubscriptionPeriod({ current_period_start: 10, current_period_end: 20 }), { currentPeriodStart: 10, currentPeriodEnd: 20 });
  assert.deepEqual(stripeSubscriptionPeriod({ items: { data: [
    { current_period_start: 100, current_period_end: 1000 },
    { current_period_start: 500, current_period_end: 600 }
  ] } }), { currentPeriodStart: 500, currentPeriodEnd: 600 });
  assert.deepEqual(stripeSubscriptionPeriod({ items: { data: [] } }), { currentPeriodStart: null, currentPeriodEnd: null });
  assert.deepEqual(stripeSubscriptionPeriod({}), { currentPeriodStart: null, currentPeriodEnd: null });
});

test("a paid order emails the customer an itemized receipt, not a data dump", async () => {
  const { renderOrderReceiptEmail } = await import("../apps/api/src/services/emailTemplates/orderReceiptEmail.js");
  const receipt = {
    restaurant: { name: "Loohar Kitchen", phone: "555-0101" },
    order: { orderNumber: "359885" },
    items: [
      { name: "Signature Bowl", quantity: 2, totalCents: 4140 }
    ],
    totals: { subtotalCents: 4140, discountCents: 0, taxCents: 342, deliveryFeeCents: 0, restaurantTipCents: 300, driverTipCents: 0, totalCents: 4782 },
    payment: { provider: "STRIPE_CONNECT", status: "PAID", refundedCents: 0 }
  };
  const { html, text } = renderOrderReceiptEmail({ receipt, trackingUrl: "https://example.test/app/order/o1?token=t" });
  for (const fragment of ["Loohar Kitchen", "359885", "2 x Signature Bowl", "$41.40", "$3.42", "$3.00", "$47.82", "Card", "Paid"]) {
    assert.ok(html.includes(fragment), `receipt email shows ${fragment}`);
    assert.ok(text.includes(fragment), `plain-text receipt shows ${fragment}`);
  }
  assert.equal(html.includes("<pre>"), false, "the receipt is not a JSON dump");

  const refunded = renderOrderReceiptEmail({ receipt: { ...receipt, payment: { ...receipt.payment, status: "PARTIALLY_REFUNDED", refundedCents: 500 } } });
  assert.ok(refunded.text.includes("Refunded: -$5.00"), "a refunded amount is shown to the customer");

  const cash = renderOrderReceiptEmail({ receipt: { ...receipt, payment: { provider: "MANUAL", status: "PAID", source: "POS_CASH" } } });
  assert.ok(cash.text.includes("Cash"), "the tender type is named");

  const service = readFileSync("apps/api/src/modules/orderPayments/orderPaymentService.js", "utf8");
  assert.ok(service.includes("customerReceiptEmailFor(order).then((email) => notifyOrderConfirmation(email))"), "settlement sends the itemized receipt without blocking on it");
});

test("a hostile item name cannot inject markup into the receipt email", async () => {
  const { renderOrderReceiptEmail } = await import("../apps/api/src/services/emailTemplates/orderReceiptEmail.js");
  const { html } = renderOrderReceiptEmail({
    receipt: {
      restaurant: { name: `Bad "Diner" <img src=x onerror=alert(1)>`, phone: "<b>555</b>" },
      order: { orderNumber: "1<script>" },
      items: [{ name: "<script>alert(1)</script>", quantity: 1, totalCents: 100 }],
      totals: { subtotalCents: 100, taxCents: 0, totalCents: 100 },
      payment: { provider: "STRIPE_CONNECT", status: "PAID" }
    },
    trackingUrl: 'https://example.test/app/order/o1?token=t" onload="alert(1)'
  });
  assert.equal(html.includes("<script>"), false, "script tags are escaped");
  assert.equal(html.includes("<img"), false, "an image tag cannot reach the customer's mail client");
  assert.equal(html.includes('token=t" onload='), false, "the tracking link cannot break out of its attribute");
  assert.ok(html.includes("&lt;script&gt;"), "the hostile name is shown as text");
});

test("the emailed receipt lines add up to the printed total", async () => {
  const { renderOrderReceiptEmail } = await import("../apps/api/src/services/emailTemplates/orderReceiptEmail.js");
  const { buildReceiptPayload } = await import("../apps/api/src/services/orderWorkflowService.js");
  const restaurant = await prisma.restaurant.findUnique({ where: { slug: runId } });
  const menuItem = await prisma.menuItem.findFirst({ where: { restaurantId: restaurant.id } });
  const customer = await prisma.customer.create({ data: { restaurantId: restaurant.id, name: "Fees", email: `fees-${runId}@example.test` } });
  const order = await prisma.order.create({
    data: {
      restaurant: { connect: { id: restaurant.id } },
      customer: { connect: { id: customer.id } },
      orderNumber: `${runId}-fees`,
      type: "DELIVERY",
      subtotalCents: 4000,
      discountCents: 500,
      taxCents: 280,
      deliveryFeeCents: 300,
      restaurantTipCents: 200,
      driverTipCents: 150,
      totalCents: 4430,
      items: { create: [{ menuItem: { connect: { id: menuItem.id } }, name: "Plate", quantity: 2, unitPriceCents: 2000 }] }
    }
  });
  await prisma.restaurantOrderPayment.create({
    data: {
      restaurantId: restaurant.id, orderId: order.id, provider: "STRIPE_CONNECT", status: "PAID", paidAt: new Date(),
      subtotalCents: 4000, discountCents: 500, taxCents: 280, deliveryFeeCents: 300, serviceFeeCents: 0,
      restaurantTipCents: 200, driverTipCents: 150, totalCents: 4430, restaurantGrossCents: 4280, restaurantNetCents: 4280
    }
  });
  const full = await prisma.order.findUnique({ where: { id: order.id }, include: { restaurant: true, customer: true, items: true, statusHistory: true, payment: true, restaurantOrderPayment: { include: { refunds: true } } } });
  const receipt = buildReceiptPayload(full, { kind: "customer" });
  const { text } = renderOrderReceiptEmail({ receipt });
  const lineAmounts = text
    .split("\n")
    .filter((line) => /^(Subtotal|Discount|Delivery|Service fee|Tax|Tip|Driver tip|Other):/.test(line))
    .map((line) => {
      const amount = line.split(": ").pop().trim();
      const negative = amount.startsWith("-");
      return Math.round(Number(amount.replace(/[-$,]/g, "")) * 100) * (negative ? -1 : 1);
    });
  const summed = Math.round(lineAmounts.reduce((total, amount) => total + amount, 0));
  assert.equal(summed, receipt.totals.totalCents, `emailed lines (${summed}) must add up to the total (${receipt.totals.totalCents})`);
  assert.ok(text.includes("Total: $44.30"));
});

test("web storefront starts from real restaurant fulfilment and no sample customer", () => {
  const app = readFileSync("apps/web/src/App.jsx", "utf8");
  assert.ok(app.includes('useState(apiOnline ? "PICKUP" : "DELIVERY")'));
  assert.ok(app.includes("setFulfillment(available)"));
  assert.ok(app.includes("{fulfillment.delivery ? <button"));
  assert.ok(app.includes("Sample customer details are only for the offline demo"));
});

test("web checkout initialises Stripe.js with the restaurant's connected account", () => {
  const app = readFileSync("apps/web/src/App.jsx", "utf8");
  assert.ok(app.includes("Stripe(paymentPublicKey, { stripeAccount: paymentStripeAccount })"));
  assert.ok(app.includes('setPaymentStripeAccount(payload.stripeAccountId || "")'));
});
