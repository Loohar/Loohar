import assert from "node:assert/strict";
import test from "node:test";
import { effectiveNotificationProvider } from "../apps/api/src/services/notificationProviderPolicy.js";

test("staging is forced to console whatever is configured", () => {
  for (const p of ["resend", "sendgrid", "twilio", "RESEND", " sendgrid "]) assert.equal(effectiveNotificationProvider(p, { APP_ENV: "staging" }), "console");
  assert.equal(effectiveNotificationProvider("resend", { LOOHAR_ENV: "staging" }), "console");
  assert.equal(effectiveNotificationProvider("resend", { NODE_ENV: "preview" }), "console");
});
test("production keeps its configured provider", () => {
  assert.equal(effectiveNotificationProvider("resend", { APP_ENV: "production" }), "resend");
  assert.equal(effectiveNotificationProvider("sendgrid", { LOOHAR_ENV: "production", NODE_ENV: "production" }), "sendgrid");
});
test("an unnamed environment is left alone, and an unset provider means console", () => {
  assert.equal(effectiveNotificationProvider("resend", {}), "resend");
  assert.equal(effectiveNotificationProvider(undefined, {}), "console");
  assert.equal(effectiveNotificationProvider("", { APP_ENV: "production" }), "console");
});
