// Both owner alert templates must render their own content, escaped. Delivery is stubbed: nothing leaves the machine.
import assert from "node:assert/strict";

process.env.EMAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "test-key-not-real";
process.env.EMAIL_FROM = "alerts@example.test";
const sent = [];
globalThis.fetch = async (url, options) => {
  sent.push(JSON.parse(options.body));
  return new Response(JSON.stringify({ id: "stub" }), { status: 200, headers: { "content-type": "application/json" } });
};

const { sendEmail } = await import("../apps/api/src/services/notificationService.js");
await sendEmail({ to: "owner@example.test", subject: "device", template: "device_alert", data: { headline: "Register <1> offline", detail: "No contact for 5 minutes." } });
await sendEmail({ to: "owner@example.test", subject: "finance", template: "finance_alert", data: { headline: "Correction needs attention", lines: ["Refund <b>$300</b>", "Second line"] } });

assert.equal(sent.length, 2);
assert.match(sent[0].html, /Register &lt;1&gt; offline/);
assert.match(sent[0].html, /No contact for 5 minutes\./);
assert.match(sent[1].html, /Correction needs attention/);
assert.match(sent[1].html, /<li>Refund &lt;b&gt;\$300&lt;\/b&gt;<\/li><li>Second line<\/li>/);
console.log("notification-templates-test passed (device_alert, finance_alert, escaping)");
