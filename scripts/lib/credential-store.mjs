// Test-account secrets live in the macOS Keychain, never in files. The file on disk (the manifest) holds
// only addresses and roles, so printing, searching or copying it cannot expose a credential.
// A loaded secret is wrapped: logging it shows a placeholder, and turning it into text or JSON throws, so a
// request can never carry the placeholder instead of the value. Only reveal() returns the value.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { inspect } from "node:util";

const SERVICE = "com.loohar.staging-test";
const PLACEHOLDER = "[secret]";
// "security -i" splits its input on spaces, quotes and backslashes, so none of those are accepted.
const SAFE = /^[A-Za-z0-9!_@.\/+=:?&%~-]+$/;
const SHARE_LINK = "vercel/staging-share/url";

export class Secret {
  #value;
  constructor(value) { this.#value = value; }
  reveal() { return this.#value; }
  toString() { throw new Error("A credential must be revealed before it is used as text."); }
  toJSON() { throw new Error("A credential must be revealed before it is serialised."); }
  [inspect.custom]() { return PLACEHOLDER; }
}

export function keychainBackend(run = spawnSync) {
  return {
    set(account, value) {
      // Commands go to "security -i" on stdin, so the value is never a process argument.
      if (typeof value !== "string" || !SAFE.test(account) || !SAFE.test(value)) throw new Error("Unsupported characters in a credential entry.");
      const result = run("security", ["-i"], { input: `add-generic-password -U -s ${SERVICE} -a ${account} -w ${value}\n`, stdio: ["pipe", "ignore", "ignore"] });
      if (result.status !== 0) throw new Error(`Keychain write failed for ${account}.`);
    },
    get(account) {
      const result = run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const value = String(result.stdout || "").replace(/\n$/, "");
      return result.status === 0 && value ? new Secret(value) : null;
    }
  };
}

// Dry runs and tests: holds values in memory only.
export function memoryBackend(entries = new Map()) {
  return {
    set(account, value) { entries.set(account, value); },
    get(account) { return entries.has(account) ? new Secret(entries.get(account)) : null; }
  };
}

export const reveal = (value) => (value instanceof Secret ? value.reveal() : value);
export const loginBody = (account) => ({ email: account.email, password: account.password.reveal() });
export const secretName = (run, label, kind) => `${run}/${label}/${kind}`;

export function writeManifest(file, { run, accounts }) {
  const safe = accounts.map(({ label, email, role, id, restaurantId, slug }) => ({ label, email, role, id, restaurantId, slug }));
  writeFileSync(file, `${JSON.stringify({ run, accounts: safe }, null, 2)}\n`, { mode: 0o600 });
}

// Only manifests are read. An older plaintext account file is refused without being opened, and a parse
// error is replaced because the original message quotes the file.
function readManifest(file) {
  if (!String(file).endsWith(".json")) throw new Error("Pass an account manifest (.json). Plaintext account files are no longer read.");
  const text = readFileSync(file, "utf8");
  try {
    const manifest = JSON.parse(text);
    if (manifest.run && Array.isArray(manifest.accounts)) return manifest;
  } catch { /* reported below */ }
  throw new Error("That file is not an account manifest.");
}

export function loadAccounts(manifestFile, backend = keychainBackend()) {
  const { run, accounts } = readManifest(manifestFile);
  const out = {};
  for (const account of accounts) {
    const password = backend.get(secretName(run, account.label, "password"));
    if (!password) throw new Error(`No Keychain password for ${account.label} (run ${run}).`);
    out[account.label.replace("auto-", "")] = { ...account, password };
  }
  return { run, accounts: out };
}

// Accounts plus their two-step keys, for suites that enrol and sign in.
export function openAccounts(manifestFile, backend = keychainBackend()) {
  const { run, accounts } = loadAccounts(manifestFile, backend);
  return {
    run,
    accounts,
    mfa: (account) => (account ? backend.get(secretName(run, account.label, "mfa")) : null),
    saveMfa: (account, value) => backend.set(secretName(run, account.label, "mfa"), value)
  };
}

// A test restaurant owner made by provision-staging-accounts.mjs.
export function saveOwner(file, backend, { run, email, restaurantId, slug, password, mfaSecret, pin }) {
  for (const [kind, value] of [["password", password], ["mfa", mfaSecret], ["pin", pin]]) backend.set(secretName(run, "owner", kind), value);
  writeManifest(file, { run, accounts: [{ label: "owner", email, role: "RESTAURANT_OWNER", restaurantId, slug }] });
}

export function loadOwner(manifestFile, backend = keychainBackend()) {
  const { run, accounts } = loadAccounts(manifestFile, backend);
  if (!accounts.owner) throw new Error("That manifest has no restaurant owner.");
  const secret = backend.get(secretName(run, "owner", "mfa"));
  if (!secret) throw new Error(`No Keychain two-step key for the owner (run ${run}).`);
  return { ...accounts.owner, run, secret };
}

// The staging web access link is a bearer token, so it is kept with the other secrets.
export function saveShareLink(url, backend = keychainBackend()) {
  if (!/^https:\/\//.test(url)) throw new Error("The access link must start with https://");
  backend.set(SHARE_LINK, url);
}
export function readShareLink(backend = keychainBackend()) {
  const link = backend.get(SHARE_LINK);
  if (!link) throw new Error("No staging access link in the Keychain. Store it with: pbpaste | node scripts/store-staging-share-link.mjs");
  return link;
}
