// Register void and card refund screens: which actions are offered, how a sign-off request is classified,
// how outcomes are worded (a pending card refund is never "done"), and how the register is wired.
// No database or network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  approvalOperation, hasPendingRefund, isVoidableUnpaid, operationLabel, reasonCodeFor, refundDoneMessage, refundableCents, returnedCents, saleTender
} from "../apps/web/src/apps/pos/voidRefund.js";
import { pinSessionAllows } from "../apps/api/src/services/posPinSessionScope.js";

const read = (path) => readFileSync(join(process.cwd(), path), "utf8");
const app = read("apps/web/src/App.jsx");
const screens = read("apps/web/src/apps/pos/PosWorkflowScreens.jsx");
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

const cash = (over = {}) => ({ id: "o1", orderNumber: "A-1", status: "DELIVERED", restaurantOrderPayment: { provider: "MANUAL", quoteJson: { source: "POS_CASH" }, status: "PAID", totalCents: 4000, refunds: [], ...over } });
const card = (over = {}) => ({ id: "o2", orderNumber: "A-2", status: "DELIVERED", restaurantOrderPayment: { provider: "STRIPE_CONNECT", status: "PAID", totalCents: 4000, refunds: [], ...over } });
const unpaid = (status = "PENDING", extra = {}) => ({ id: "o3", orderNumber: "A-3", status, totalCents: 1500, restaurantOrderPayment: null, payment: null, ...extra });

test("tender and refundable amount come from the stored payment and count pending refunds", () => {
  assert.equal(saleTender(cash()), "CASH");
  assert.equal(saleTender(card()), "CARD");
  assert.equal(saleTender(unpaid()), null);
  assert.equal(saleTender({ restaurantOrderPayment: { provider: "MANUAL", quoteJson: {} } }), null, "other manual tenders are not returned here");
  const withRefunds = card({ refunds: [{ status: "SUCCEEDED", amountCents: 1000 }, { status: "PENDING", amountCents: 500 }, { status: "FAILED", amountCents: 900 }, { status: "CANCELED", amountCents: 700 }] });
  assert.equal(returnedCents(withRefunds), 1500, "failed and cancelled refunds do not count");
  assert.equal(refundableCents(withRefunds), 2500);
  assert.equal(refundableCents(card({ status: "REFUNDED" })), 0);
  assert.equal(refundableCents(card({ status: "REQUIRES_PAYMENT_METHOD" })), 0, "an unpaid card attempt has nothing to refund");
  assert.equal(refundableCents(unpaid()), 0);
  assert.equal(hasPendingRefund(withRefunds), true);
  assert.equal(hasPendingRefund(card()), false);
});

test("a void is offered only for a submitted order that nobody has paid for", () => {
  for (const status of ["PENDING", "ACCEPTED", "PREPARING", "READY"]) assert.equal(isVoidableUnpaid(unpaid(status)), true, status);
  for (const status of ["PICKED_UP", "ON_THE_WAY", "DELIVERED", "CANCELLED", "REJECTED"]) assert.equal(isVoidableUnpaid(unpaid(status)), false, status);
  assert.equal(isVoidableUnpaid(cash({}) && { ...cash(), status: "PENDING" }), false, "a paid order is refunded, not voided");
  assert.equal(isVoidableUnpaid(unpaid("PENDING", { payment: { status: "PAID" } })), false);
  // A card attempt that collected nothing does not hide the button; the server asks the provider before allowing it.
  for (const status of ["REQUIRES_PAYMENT_METHOD", "PROCESSING", "FAILED", "CANCELED"]) assert.equal(isVoidableUnpaid(unpaid("PENDING", { restaurantOrderPayment: { status } })), true, status);
  for (const status of ["PAID", "AUTHORIZED", "PARTIALLY_REFUNDED", "REFUNDED"]) assert.equal(isVoidableUnpaid(unpaid("PENDING", { restaurantOrderPayment: { status } })), false, status);
  assert.equal(isVoidableUnpaid(unpaid("PENDING", { restaurantOrderPayment: { status: "REQUIRES_PAYMENT_METHOD", checkoutIdempotencyKeyHash: "x" } })), false, "an online checkout is handled online");
  assert.equal(isVoidableUnpaid(null), false);
});

test("the sign-off request is classified exactly as the server classifies the action", () => {
  assert.equal(approvalOperation({ order: unpaid(), amountCents: 1500 }), "VOID");
  assert.equal(approvalOperation({ order: cash(), amountCents: 4000, kind: "VOID_ENTERED_IN_ERROR" }), "VOID");
  assert.equal(approvalOperation({ order: card(), amountCents: 4000 }), "REFUND_FULL");
  assert.equal(approvalOperation({ order: card(), amountCents: 1000 }), "REFUND_PARTIAL");
  assert.equal(approvalOperation({ order: card({ refunds: [{ status: "PENDING", amountCents: 100 }] }), amountCents: 4000 }), "REFUND_PARTIAL", "a second piece is never a full refund");
  assert.equal(approvalOperation({ order: card({ refunds: [{ status: "FAILED", amountCents: 100 }] }), amountCents: 4000 }), "REFUND_FULL", "a failed refund returned nothing");
  assert.equal(operationLabel({ order: unpaid() }), "Void unpaid order");
  assert.equal(operationLabel({ order: card() }), "Card refund");
  assert.equal(operationLabel({ order: cash() }), "Cash refund");
  assert.equal(reasonCodeFor("VOID_ENTERED_IN_ERROR"), "ENTERED_IN_ERROR");
  assert.equal(reasonCodeFor(null), "OTHER_WITH_NOTE");
});

test("a card refund the provider has not confirmed is worded as pending", () => {
  const pending = refundDoneMessage({ order: card(), amountCents: 1000, pending: true, money });
  assert.match(pending, /PENDING/);
  assert.doesNotMatch(pending, /refunded to the customer/i);
  assert.match(refundDoneMessage({ order: card(), amountCents: 1000, pending: false, money }), /original card/);
  assert.match(refundDoneMessage({ order: cash(), amountCents: 1000, pending: false, money }), /Hand the customer \$10\.00/);
});

test("register wiring: cards use the card route, voids use the order route, and the PIN is never kept", () => {
  assert.match(app, /card \? "\/payments\/card\/refund" : "\/payments\/cash\/refund"/);
  assert.match(app, /\/orders\/\$\{encodeURIComponent\(order\.id\)\}\/void/);
  assert.match(app, /"idempotency-key": `void-\$\{order\.id\}`/);
  assert.match(app, /onVoid=\{orderListMode === "open"/);
  assert.match(app, /pending: Boolean\(card && result\?\.refund\?\.status === "PENDING"\)/);
  assert.match(app, /const operation = approvalOperation\(\{ order, amountCents, kind \}\)/);
  assert.match(screens, /data-testid="void-form"/);
  assert.match(screens, /onVoid && isVoidableUnpaid\(order\)/);
  assert.match(screens, /const ready = reason\.trim\(\)\.length >= 3 && !busy;/, "a void needs a reason");
  assert.match(screens, /\(card \|\| handedBack\)/, "a cash refund still needs the drawer confirmation; a card refund does not");
  assert.match(screens, /if \(approval\) \{\n      setPending\(\{ order, amountCents: order\.totalCents, reason, kind: null, isVoid: true \}\)/, "a cashier's void goes through manager approval first");
  const manager = read("apps/web/src/apps/pos/ManagerApproval.jsx");
  assert.match(manager, /setPin\(""\)/);
  assert.doesNotMatch(manager + screens, /console\.(log|info|warn|error)|localStorage\.setItem|sessionStorage\.setItem/);
});

test("a register PIN session may void and refund by card but the routes stay inside its own restaurant", () => {
  const ctx = { restaurantId: "r1", restaurantSlug: "r-one" };
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r1/pos/orders/o1/void", ...ctx }), true);
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r1/pos/payments/card/refund", ...ctx }), true);
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r2/pos/orders/o1/void", ...ctx }), false);
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r1/pos/orders/o1/void/extra", ...ctx }), false);
  assert.equal(pinSessionAllows({ method: "GET", path: "/api/restaurants/r1/pos/orders/o1/void", ...ctx }), false);
  assert.equal(pinSessionAllows({ method: "DELETE", path: "/api/restaurants/r1/pos/orders/o1", ...ctx }), false);
});
