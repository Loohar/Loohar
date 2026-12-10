// Register rules for Send to Kitchen and open checks: what is offered, retry keys, printing and wording.
//   node --test scripts/pos-open-checks-ui-test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  canAddToCheck, canPayCheck, checkStatusLine, createSendAttempts, isUnpaid, kitchenPrintRequest, kitchenSendSignature, quoteForCheck, sendOutcomeUnknown, sentToKitchenMessage
} from "../apps/web/src/apps/pos/openChecks.js";
import { approvalOperation, isVoidableUnpaid, operationLabel } from "../apps/web/src/apps/pos/voidRefund.js";
import { POS_EVENT, POS_WORKFLOW, posWorkflowReducer } from "../apps/web/src/apps/pos/stateMachine.js";
import { buildDriversFromConfig, createMemoryPrintStore, createPrintQueue, dispatchPrint } from "../apps/shared/printing/index.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const app = read("apps/web/src/App.jsx");
const screens = read("apps/web/src/apps/pos/PosWorkflowScreens.jsx");
const check = (over = {}) => ({ id: "o1", orderNumber: "P-1", status: "PENDING", type: "DINE_IN", subtotalCents: 1000, taxCents: 80, totalCents: 1080, restaurantOrderPayment: null, ...over });

test("an unpaid check can be added to and paid; a paid, cancelled or online one cannot", () => {
  for (const status of ["PENDING", "ACCEPTED", "PREPARING", "READY", "DELIVERED"]) assert.equal(canAddToCheck(check({ status })), true, status);
  for (const status of ["CANCELLED", "REJECTED", "PICKED_UP"]) assert.equal(canAddToCheck(check({ status })), false, status);
  for (const status of ["PAID", "AUTHORIZED", "PARTIALLY_REFUNDED", "REFUNDED"]) assert.equal(canPayCheck(check({ restaurantOrderPayment: { status } })), false, status);
  assert.equal(canPayCheck(check({ restaurantOrderPayment: { status: "FAILED" } })), true, "a declined card can be paid another way");
  assert.equal(canAddToCheck(check({ restaurantOrderPayment: { status: "REQUIRES_PAYMENT_METHOD", checkoutIdempotencyKeyHash: "h" } })), false);
  assert.equal(isUnpaid(check({ payment: { status: "PAID" } })), false);
});

test("a check with a failed card attempt is still a void, not a refund", () => {
  const order = check({ restaurantOrderPayment: { status: "FAILED", provider: "STRIPE_CONNECT", totalCents: 1080 } });
  assert.equal(isVoidableUnpaid(order), true);
  assert.equal(approvalOperation({ order, amountCents: 1080 }), "VOID");
  assert.equal(operationLabel({ order }), "Void unpaid order");
});

test("kitchen progress and payment are shown separately", () => {
  assert.equal(checkStatusLine(check({ tableNumber: "12", fulfillmentStatus: "READY", paymentStatus: "UNPAID" })), "Table 12 · Kitchen: Ready · Payment: Not paid");
  assert.equal(checkStatusLine(check({ fulfillmentStatus: "SENT", paymentStatus: "PAID" })), "Kitchen: Sent to kitchen · Payment: Paid");
});

test("paying a check uses the server's totals", () => {
  assert.deepEqual(quoteForCheck(check()), { id: "check:o1", subtotalCents: 1000, taxCents: 80, tipCents: 0, deliveryFeeCents: 0, discountCents: 0, totalCents: 1080 });
  assert.match(sentToKitchenMessage({ order: check() }), /not paid yet/);
  assert.match(sentToKitchenMessage({ order: check(), added: true }), /New items/);
});

test("a retry reuses its key; a changed cart or another check gets a new one", () => {
  let n = 0;
  const attempts = createSendAttempts(() => `key-${++n}`);
  const cart = [{ menuItemId: "m1", quantity: 1 }];
  const first = kitchenSendSignature({ orderSequence: 1, orderType: "WALK_IN", cart });
  assert.equal(attempts.for(first).key, "key-1");
  assert.equal(attempts.for(first).key, "key-1", "double tap or retry");
  assert.equal(attempts.for(kitchenSendSignature({ orderSequence: 1, orderType: "WALK_IN", cart: [{ menuItemId: "m1", quantity: 2 }] })).key, "key-2");
  assert.equal(attempts.for(kitchenSendSignature({ checkId: "o1", orderSequence: 1, orderType: "WALK_IN", cart })).key, "key-3");
  assert.notEqual(kitchenSendSignature({ orderSequence: 2, orderType: "WALK_IN", cart }), first, "the next guest ordering the same thing is a new order");
  attempts.finish(first);
  assert.equal(attempts.for(first).key, "key-4");
  assert.deepEqual([sendOutcomeUnknown(new Error("network")), sendOutcomeUnknown({ status: 502 }), sendOutcomeUnknown({ status: 409 }), sendOutcomeUnknown({ status: 400 })], [true, true, false, false]);
});

test("kitchen tickets go through the configured printer routing, split by station, once per ticket number", async () => {
  const ticket = { documentType: "KITCHEN_ADDITION", revision: 2, ticketText: "ADD TO ORDER\n#P-1\nDINE IN - Table 12\n\n1x Burger\n1x Beer", items: [{ name: "Burger", quantity: 1, categoryId: "food", modifiers: [], specialInstructions: "No onions" }, { name: "Beer", quantity: 1, categoryId: "bar", modifiers: [] }] };
  const printers = [{ id: "kit", type: "escpos-network", host: "192.168.1.51" }, { id: "bar", type: "escpos-network", host: "192.168.1.52" }];
  const settings = { settingsJson: { printing: { printers, routing: { kitchenPrinterId: "kit", stations: { bar: { printerId: "bar", categoryIds: ["bar"] } } } } } };
  const sent = [];
  const drivers = buildDriversFromConfig(printers, { tcpTransport: { send: async (host, port, bytes) => { sent.push({ host, text: Buffer.from(bytes).toString("latin1") }); }, probe: async () => true } });
  const queue = createPrintQueue({ store: createMemoryPrintStore(), drivers, authorizeReprint: async () => false });
  const request = kitchenPrintRequest({ ticket, order: check(), settings, locationId: "loc1" });
  assert.deepEqual([request.kind, request.revision, request.orderType, request.items.length, request.locationId], ["kitchen", 2, "DINE_IN", 2, "loc1"]);
  const station = request.renderTicket([ticket.items[0]]);
  assert.match(station, /ADD TO ORDER\n#P-1\nDINE IN - Table 12\n\n1x Burger\n {2}! No onions/);
  assert.doesNotMatch(station, /Beer/);
  const printed = await dispatchPrint({ ...request, enabled: true, queue, drivers });
  assert.equal(printed.handled, true);
  assert.deepEqual(sent.map((job) => job.host).sort(), ["192.168.1.51", "192.168.1.52"]);
  assert.match(sent.find((job) => job.host === "192.168.1.52").text, /Beer/);
  await dispatchPrint({ ...request, enabled: true, queue, drivers });
  assert.equal(sent.length, 2, "the same ticket is not printed twice");
  await dispatchPrint({ ...kitchenPrintRequest({ ticket: { ...ticket, revision: 100000, ticketText: "*** CANCELLED - DO NOT MAKE ***\n#P-1\n\n1x Burger" }, order: check(), settings, locationId: "loc1" }), enabled: true, queue, drivers });
  assert.equal(sent.length, 4, "a cancellation is a new ticket");
});

test("Send to Kitchen is on the order screen next to Pay, and is not available offline", () => {
  const entry = screens.slice(screens.indexOf("export function OrderEntryScreen"), screens.indexOf("export function OrderReviewScreen"));
  assert.match(entry, /data-testid="send-to-kitchen"/);
  assert.match(entry, />Pay<\/button>/);
  assert.match(entry, /disabled=\{!cart\.length \|\| saving \|\| offline\}[^>]*data-testid="send-to-kitchen"|onClick=\{onSendToKitchen\} disabled=\{!cart\.length \|\| saving \|\| offline\}/);
  assert.match(app, /onSendToKitchen=\{\(config\?\.permissions \|\| \[\]\)\.includes\("POS_SEND_TO_KITCHEN"\) \? sendCurrentOrderToKitchen : null\}/);
});

test("the register sends with an Idempotency-Key, guards double taps and never takes payment while sending", () => {
  const send = app.slice(app.indexOf("async function sendCurrentOrderToKitchen"), app.indexOf("function startAddingItems"));
  assert.match(send, /if \(kitchenSendInFlightRef\.current \|\| !cart\.length\) return;/);
  assert.match(send, /"idempotency-key": attempt\.key/);
  assert.match(send, /\/orders\/\$\{encodeURIComponent\(check\.id\)\}\/items/);
  assert.doesNotMatch(send, /payments\//);
});

test("open orders can be returned to for adding items", () => {
  assert.equal(posWorkflowReducer({ value: POS_WORKFLOW.RECENT_ORDERS, context: {}, transitionCount: 0 }, { type: POS_EVENT.START_ORDER }).value, POS_WORKFLOW.ORDER_ENTRY);
  assert.match(screens, /data-testid="order-add-items"/);
  assert.match(screens, /data-testid="order-pay"/);
});

test("the kitchen display warns about cancellations and marks added items", () => {
  assert.match(app, /data-testid="kds-cancelled"/);
  assert.match(app, /optionsJson\?\.kitchen\?\.revision > 1 \? <StatusPill tone="bad">Added<\/StatusPill>/);
});
