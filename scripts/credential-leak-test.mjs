// Regression tests: staging test credentials must not reach files or command output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format, inspect } from "node:util";
import { test } from "node:test";
import { Secret, keychainBackend, loadAccounts, loadOwner, loginBody, memoryBackend, openAccounts, readShareLink, saveOwner, saveShareLink, secretName, writeManifest } from "./lib/credential-store.mjs";

const root = new URL("..", import.meta.url).pathname;

test("a loaded secret cannot be logged or serialised by accident", () => {
  const secret = new Secret("Lh!do-not-print");
  for (const shown of [inspect(secret), inspect({ secret }), format("%o", secret), format({ secret })]) {
    assert.ok(!shown.includes("do-not-print"), shown);
  }
  assert.equal(secret.reveal(), "Lh!do-not-print");
});

test("a secret that was not revealed cannot be sent as a placeholder", () => {
  const password = new Secret("Lh!do-not-print");
  for (const use of [() => JSON.stringify({ password }), () => `${password}`, () => String(password), () => "" + password, () => new URLSearchParams({ password })]) {
    assert.throws(use, (error) => /revealed/.test(error.message) && !error.message.includes("do-not-print"));
  }
  assert.equal(JSON.stringify(loginBody({ email: "a@example.test", password })), '{"email":"a@example.test","password":"Lh!do-not-print"}');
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
  const written = walk(home).map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(written.includes("staging-auto-owner-a-"), "the generator produced its files");
  for (const text of [output, written]) assert.doesNotMatch(text, /Lh![A-Za-z0-9_-]{10,}|password:/);
});

const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const temp = () => mkdtempSync(join(tmpdir(), "cred-"));

for (const [script, extra, expected] of [
  ["generate-staging-browser-accounts-sql.mjs", [], "staging-auto-browser-support-"],
  ["generate-staging-expiry-sql.mjs", [], "staging-exp-b1-"],
  ["generate-staging-expiry-sql.mjs", ["--accounts", "exp-ui=35"], "staging-exp-ui-"]
]) {
  test(`${script} ${extra.join(" ")} prints and writes no password`, () => {
    const home = temp();
    const output = execFileSync(process.execPath, [`scripts/${script}`, "--out", join(home, "out"), "--dry-store", ...extra], { cwd: root, env: { ...process.env, HOME: home }, encoding: "utf8" });
    const files = walk(home);
    const written = files.map((f) => readFileSync(f, "utf8")).join("\n");
    assert.ok(written.includes(expected), "the generator produced its files");
    assert.deepEqual(files.filter((f) => !/\.(sql|json)$/.test(f)), []);
    for (const text of [output, written]) assert.doesNotMatch(text, /Lh![A-Za-z0-9_-]{10,}|password:|"password"/);
  });
}

test("a restaurant owner round-trips with its secrets outside the manifest", () => {
  const file = join(temp(), "owner.json");
  const store = memoryBackend();
  saveOwner(file, store, { run: "r1", email: "o@example.test", restaurantId: "rest1", slug: "staging-o", password: "Lh!value123", mfaSecret: "JBSWY3DPEHPK3PXP", pin: "4821" });
  assert.doesNotMatch(readFileSync(file, "utf8"), /value123|JBSWY3DP|4821/);
  const owner = loadOwner(file, store);
  assert.deepEqual([owner.password.reveal(), owner.secret.reveal(), owner.restaurantId, owner.slug], ["Lh!value123", "JBSWY3DPEHPK3PXP", "rest1", "staging-o"]);
  const set = openAccounts(file, store);
  set.saveMfa(set.accounts.owner, "MFRGGZDFMZTWQ2LK");
  assert.equal(set.mfa(set.accounts.owner).reveal(), "MFRGGZDFMZTWQ2LK");
  assert.equal(set.mfa(set.accounts.missing), null);
});

test("older plaintext account files are refused without quoting them", () => {
  const dir = temp();
  for (const name of ["old-mfa.txt", "broken.json"]) {
    writeFileSync(join(dir, name), "owner-a JBSWY3DPEHPK3PXP\n");
    assert.throws(() => loadAccounts(join(dir, name), memoryBackend()), (error) => !error.message.includes("JBSWY"));
  }
});

test("the Keychain refuses a missing value or one that could add a second command", () => {
  const store = keychainBackend(() => assert.fail("nothing should be run"));
  for (const value of [undefined, "", "a b", "a\ndelete-keychain", 'a"b', new Secret("abc")]) assert.throws(() => store.set("r/a/password", value));
});

test("the staging access link is kept as a secret", () => {
  const store = memoryBackend();
  assert.throws(() => readShareLink(store), /store-staging-share-link/);
  saveShareLink("https://staging.example.test/?_vercel_share=abc123", store);
  assert.equal(readShareLink(store).reveal(), "https://staging.example.test/?_vercel_share=abc123");
  const calls = [];
  saveShareLink("https://staging.example.test/?a=1&b=%2F", keychainBackend((command, args, options) => { calls.push({ args, options }); return { status: 0 }; }));
  assert.ok(!calls[0].args.join(" ").includes("https"));
});

// Scripts that still keep plaintext credential files. This list may only shrink.
const NOT_YET_MIGRATED = new Set([]);
const sources = walk(join(root, "scripts"))
  .filter((file) => file.endsWith(".mjs") && !file.endsWith("credential-leak-test.mjs") && !NOT_YET_MIGRATED.has(file.split("/").pop()))
  .map((file) => ({ name: file.slice(root.length), text: readFileSync(file, "utf8") }));

test("no script writes a password into a file", () => {
  assert.deepEqual(sources.filter(({ text }) => /password:\s*\$\{/.test(text) && /writeFileSync/.test(text)).map((s) => s.name), []);
});

test("no script refers to a plaintext account, two-step key or access link file", () => {
  const plaintext = /-mfa\.txt|pos-demo-staging|vercel-share-link|staging-accounts\/[^"'`\s]*\.txt|\.replace\("\.txt"|(staging-(browser|expiry|auto-admins)[^"'`\s]*)\.txt/;
  assert.deepEqual(sources.filter(({ text }) => plaintext.test(text)).map((s) => s.name), []);
});
