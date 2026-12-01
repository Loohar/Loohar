import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeBusinessAddress } from "../apps/api/src/services/taxDomain.js";
import { temporaryTestTaxRateBps } from "../apps/api/src/services/temporaryTestTax.js";

const location = (state, country = "US") => ({ address: "1 Test Street", settingsJson: { city: "Denver", state, zip: "80239", country } });

test("a US state typed as a name is matched the same as its code", () => {
  for (const state of ["Colorado", "colorado", "  Colorado ", "CO", "co"]) assert.equal(normalizeBusinessAddress(location(state)).stateProvince, "CO", state);
  assert.equal(normalizeBusinessAddress(location("District of  Columbia")).stateProvince, "DC");
  assert.equal(normalizeBusinessAddress(location("West Virginia", "USA")).stateProvince, "WV");
});

test("unknown names and other countries are left as typed", () => {
  assert.equal(normalizeBusinessAddress(location("Coloradoo")).stateProvince, "COLORADOO");
  assert.equal(normalizeBusinessAddress(location("constructor")).stateProvince, "CONSTRUCTOR");
  assert.equal(normalizeBusinessAddress(location("Georgia", "GE")).stateProvince, "GEORGIA");
});

test("the testing rate is 8% unless chosen, and a bad choice is never replaced by another rate", () => {
  assert.equal(temporaryTestTaxRateBps({}), 800);
  assert.equal(temporaryTestTaxRateBps({}, 0), 0);
  assert.equal(temporaryTestTaxRateBps({ LOOHAR_TEST_TAX_RATE_BPS: "700" }), 700);
  assert.equal(temporaryTestTaxRateBps({ LOOHAR_TEST_TAX_RATE_BPS: "700" }, 825), 825);
  for (const bad of [-1, 2001, 8.5, "800"]) assert.equal(temporaryTestTaxRateBps({}, bad), null, String(bad));
});
