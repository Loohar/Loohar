// The hosted staging API (APP_ENV=staging) answers the staging web origin and the native app origins, and never a production web origin.
import assert from "node:assert/strict";
import { test } from "node:test";

const { createCorsPolicy, STAGING_WEB_ORIGINS } = await import("../apps/api/src/config/corsPolicy.js");
const PRODUCTION_ORIGINS = ["https://loohar.com", "https://www.loohar.com", "https://app.loohar.com", "https://admin.loohar.com", "https://driver.loohar.com"];
const STAGING = { NODE_ENV: "production", APP_ENV: "staging", ALLOW_NATIVE_APP_ORIGINS: "true" };

test("staging allows only the staging web origin even when nothing is configured", () => {
  const policy = createCorsPolicy(STAGING);
  assert.deepEqual([...STAGING_WEB_ORIGINS], ["https://staging.loohar.com"]);
  assert.equal(policy.isCorsOriginAllowed("https://staging.loohar.com"), true);
  for (const origin of PRODUCTION_ORIGINS) assert.equal(policy.isCorsOriginAllowed(origin), false, origin);
  assert.equal(policy.isCorsOriginAllowed("https://evil.example"), false);
});

test("staging refuses production origins even when a production URL is left in an origin variable", () => {
  const policy = createCorsPolicy({ ...STAGING, CORS_ORIGINS: "https://loohar.com,https://staging.loohar.com", APP_URL: "https://app.loohar.com", ADMIN_URL: "https://admin.loohar.com" });
  assert.equal(policy.isCorsOriginAllowed("https://staging.loohar.com"), true);
  for (const origin of PRODUCTION_ORIGINS) assert.equal(policy.isCorsOriginAllowed(origin), false, origin);
});

test("staging keeps the native app origins (the TestFlight and Android staging builds)", () => {
  const policy = createCorsPolicy(STAGING);
  assert.equal(policy.isCorsOriginAllowed("capacitor://localhost"), true);
  assert.equal(policy.isCorsOriginAllowed("https://localhost"), true);
});

test("production is unchanged: it still allows its own web origins and not the staging origin", () => {
  const policy = createCorsPolicy({ NODE_ENV: "production", CORS_ORIGINS: "https://loohar.com" });
  for (const origin of PRODUCTION_ORIGINS) assert.equal(policy.isCorsOriginAllowed(origin), true, origin);
  assert.equal(policy.isCorsOriginAllowed("https://staging.loohar.com"), false);
});
