import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cashOutcomeUnknown, cashSaleSignature } from "../apps/web/src/shared/posCashOutcome.js";

for (const error of [new TypeError("Failed to fetch"), { status: 0 }, { status: 502 }]) assert.equal(cashOutcomeUnknown(error), true);
for (const status of [400, 401, 403, 409, 422]) assert.equal(cashOutcomeUnknown({ status }), false);
const sale = { cart: [{ id: "a", quantity: 1 }], orderType: "PICKUP", tableNumber: "" };
assert.equal(cashSaleSignature(sale), cashSaleSignature({ ...sale }));
assert.notEqual(cashSaleSignature(sale), cashSaleSignature({ ...sale, cart: [{ id: "a", quantity: 2 }] }));
const app = readFileSync(new URL("../apps/web/src/App.jsx", import.meta.url), "utf8");
assert.ok(app.indexOf("unconfirmedCashSaleRef.current === saleSignature") < app.indexOf("await completeOfflineCashPayment("), "the guard must run before an offline sale is stored");
console.log("pos-cash-outcome-test passed");
