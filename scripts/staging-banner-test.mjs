import assert from "node:assert/strict";
import { test } from "node:test";
import { STAGING_BANNER_TEXT, stagingBannerVisible } from "../apps/web/src/shared/stagingBanner.js";

test("shows on the staging host when the build flag is on", () => {
  assert.equal(stagingBannerVisible({ flag: "true", hostname: "staging.loohar.com" }), true);
  assert.equal(stagingBannerVisible({ flag: "true", hostname: "STAGING.loohar.com" }), true);
  assert.equal(stagingBannerVisible({ flag: "true", hostname: "localhost" }), true);
});
test("never shows without the build flag", () => {
  for (const flag of [undefined, "", "false", "1", "TRUE", "yes"]) assert.equal(stagingBannerVisible({ flag, hostname: "staging.loohar.com" }), false, String(flag));
});
test("cannot show on any production Loohar host, even if the flag is wrongly set", () => {
  for (const hostname of ["loohar.com", "www.loohar.com", "app.loohar.com", "admin.loohar.com", "driver.loohar.com", "some-restaurant.loohar.com", "api.loohar.com", "evil.staging.loohar.com"])
    assert.equal(stagingBannerVisible({ flag: "true", hostname }), false, hostname);
});
test("does not show on unrelated hosts", () => {
  for (const hostname of ["example.com", "loohar.com.evil.example", "", undefined]) assert.equal(stagingBannerVisible({ flag: "true", hostname }), false, String(hostname));
});
test("banner text is exactly the requested wording", () => {
  assert.equal(STAGING_BANNER_TEXT, "STAGING ENVIRONMENT — TEST DATA ONLY");
});
