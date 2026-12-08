// Test-account secrets live in the macOS Keychain, never in files. The file on disk (the manifest) holds
// only addresses and roles, so printing, searching or copying it cannot expose a credential.
// A loaded secret is wrapped so that logging or serialising it shows a placeholder; only reveal() returns it.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { inspect } from "node:util";

const SERVICE = "com.loohar.staging-test";
const PLACEHOLDER = "[secret]";
const SAFE = /^[A-Za-z0-9!_@.\/+=:-]+$/;

export class Secret {
  #value;
  constructor(value) { this.#value = value; }
  reveal() { return this.#value; }
  toString() { return PLACEHOLDER; }
  toJSON() { return PLACEHOLDER; }
  [inspect.custom]() { return PLACEHOLDER; }
}

export function keychainBackend(run = spawnSync) {
  return {
    set(account, value) {
      // Commands go to "security -i" on stdin, so the value is never a process argument.
      if (!SAFE.test(account) || !SAFE.test(value)) throw new Error("Unsupported characters in a credential entry.");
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

export const secretName = (run, label, kind) => `${run}/${label}/${kind}`;

export function writeManifest(file, { run, accounts }) {
  const safe = accounts.map(({ label, email, role, id }) => ({ label, email, role, id }));
  writeFileSync(file, `${JSON.stringify({ run, accounts: safe }, null, 2)}\n`, { mode: 0o600 });
}

export function loadAccounts(manifestFile, backend = keychainBackend()) {
  const { run, accounts } = JSON.parse(readFileSync(manifestFile, "utf8"));
  const out = {};
  for (const account of accounts) {
    const password = backend.get(secretName(run, account.label, "password"));
    if (!password) throw new Error(`No Keychain password for ${account.label} (run ${run}).`);
    out[account.label.replace("auto-", "")] = { ...account, password };
  }
  return { run, accounts: out };
}
