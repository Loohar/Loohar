import assert from "node:assert/strict";
import test from "node:test";
import { scanText } from "./secret-scan.mjs";

// Values are assembled at run time so this file never contains anything shaped like a credential.
const letters = (count) => "aB3dE6gH9k".repeat(10).slice(0, count);
const token = (role) => [Buffer.from('{"alg":"HS256"}').toString("base64url"), Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url"), letters(43)].join(".");
const found = (text) => scanText(text).map((finding) => finding.rule);

test("credential shapes are reported with their line", () => {
  assert.deepEqual(scanText(`a\nkey=${"sk_" + "live_" + letters(24)}`), [{ rule: "Stripe live key", line: 2 }]);
  assert.deepEqual(found("sb_" + "secret_" + letters(30)), ["Supabase secret key"]);
  assert.deepEqual(found(token("service_role")), ["signed service role token"]);
  assert.deepEqual(found("postgres" + "ql://app:" + letters(16) + "@db.abcd.supabase.co:5432/postgres"), ["database address with password"]);
  assert.deepEqual(found("https://api.render.com/deploy/" + "srv-abc123?key=" + letters(12)), ["Render deploy hook"]);
});

test("public keys, local databases and templates are not reported", () => {
  assert.deepEqual(found(token("anon")), []);
  assert.deepEqual(found("postgres" + "ql://postgres:postgres@127.0.0.1:5432/app"), []);
  assert.deepEqual(found("postgres" + "ql://postgres.PROJECT_REF:password@db.PROJECT_REF.supabase.co:5432/postgres"), []);
  assert.deepEqual(found("sk_" + "test_placeholder"), []);
});

test("a finding never carries the matched text", () => {
  const secret = "sk_" + "live_" + letters(24);
  assert.ok(!JSON.stringify(scanText(secret)).includes(secret));
});
