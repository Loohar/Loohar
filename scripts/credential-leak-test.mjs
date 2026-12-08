// Regression tests: staging test credentials must not reach files or command output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format, inspect } from "node:util";
import { test } from "node:test";
import { Secret, keychainBackend, loadAccounts, secretName, writeManifest } from "./lib/credential-store.mjs";

const root = new URL("..", import.meta.url).pathname;

test("a loaded secret cannot be logged or serialised by accident", () => {
  const secret = new Secret("Lh!do-not-print");
  for (const shown of [String(secret), `${secret}`, JSON.stringify({ secret }), inspect({ secret }), format("%s %o %j", secret, secret, secret)]) {
    assert.ok(!shown.includes("do-not-print"), shown);
  }
  assert.equal(secret.reveal(), "Lh!do-not-print");
});

test("the Keychain write never puts the value in process arguments", () => {
  const calls = [];
  keychainBackend((command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; }).set("run/a/password", "Lh!value123");
  assert.ok(!calls[0].args.join(" ").includes("value123"));
  assert.ok(calls[0].options.input.includes("value123"));
  assert.deepEqual(calls[0].options.stdio.slice(1), ["ignore", "ignore"]);
});

test("the manifest holds no secrets even if a caller passes them", () => {
  const file = join(mkdtempSync(join(tmpdir(), "cred-")), "run.json");
  writeManifest(file, { run: "abc", accounts: [{ label: "auto-owner-a", email: "a@example.test", role: "AUDITOR", id: "x", password: "Lh!value123" }] });
  assert.ok(!readFileSync(file, "utf8").includes("value123"));
  const loaded = loadAccounts(file, { get: (name) => (name === secretName("abc", "auto-owner-a", "password") ? new Secret("Lh!value123") : null) });
  assert.ok(!inspect(loaded).includes("value123"));
});

test("the administrator generator prints and writes no password", () => {
  const home = mkdtempSync(join(tmpdir(), "cred-home-"));
  const output = execFileSync(process.execPath, ["scripts/generate-staging-admin-sql.mjs", "--out", join(home, "out"), "--dry-store"], { cwd: root, env: { ...process.env, HOME: home }, encoding: "utf8" });
  const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
  const written = walk(home).map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(written.includes("staging-auto-owner-a-"), "the generator produced its files");
  for (const text of [output, written]) assert.doesNotMatch(text, /Lh![A-Za-z0-9_-]{10,}|password:/);
});

// Scripts that still keep plaintext credential files. This list may only shrink.
const NOT_YET_MIGRATED = new Set([
  "generate-staging-browser-accounts-sql.mjs", "generate-staging-expiry-sql.mjs", "provision-staging-accounts.mjs"
]);
test("no other script writes a password into a file", () => {
  const offenders = readdirSync(join(root, "scripts"))
    .filter((name) => name.endsWith(".mjs") && name !== "credential-leak-test.mjs" && !NOT_YET_MIGRATED.has(name))
    .filter((name) => /password:\s*\$\{/.test(readFileSync(join(root, "scripts", name), "utf8")) && /writeFileSync/.test(readFileSync(join(root, "scripts", name), "utf8")));
  assert.deepEqual(offenders, []);
});
