// Time-dependent staging checks, run alongside staging-admin-e2e.mjs:
//  * a token issued before a temporary account expires stops working once it expires (with the specific code),
//  * the refresh token and sign-in are refused after expiry,
//  * a sensitive action needs a fresh two-step confirmation once the 10 minute window has passed.
//   node scripts/staging-expiry-e2e.mjs --admins <automation admin file> --tenant-b <owner file>
// Uses the two-step keys saved by staging-admin-e2e.mjs. Nothing secret is printed. Staging API only.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";

const API = "https://loohar-api-staging.onrender.com";
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : ""; };
const adminsFile = arg("admins");
const tenantBFile = arg("tenant-b");
const keysFile = join(dirname(adminsFile), `${adminsFile.split("/").pop().replace(".txt", "")}-mfa.txt`);
const keys = Object.fromEntries(readFileSync(keysFile, "utf8").split("\n").filter(Boolean).map((l) => l.split(/\s+/)));
const text = readFileSync(adminsFile, "utf8");
const cred = (label) => ({ email: (text.match(new RegExp(`auto-${label} [^\\n]*\\n\\s+email:\\s*(\\S+)`)) || [])[1], password: (text.match(new RegExp(`auto-${label} [^\\n]*\\n\\s+email:\\s*\\S+\\n\\s+password:\\s*(\\S+)`)) || [])[1] });
const tb = readFileSync(tenantBFile, "utf8");
const restaurantB = (tb.match(/^restaurantId:\s+(\S+)/m) || [])[1];
const results = [];
const check = (id, name, ok, evidence) => { results.push({ id, name, ok, evidence }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}${ok ? "" : `  [${evidence}]`}  (${evidence})`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch { /* */ }
  return { status: r.status, json: j, code: j.code || "" };
}
const used = new Map();
async function code(label) {
  for (let i = 0; i < 70; i += 1) {
    const s = totpStep();
    if (used.get(label) !== s) { used.set(label, s); return generateTotp(base32Decode(keys[label]), s); }
    await sleep(1000);
  }
  throw new Error("no fresh step");
}
async function signIn(label) {
  const c = cred(label);
  const l = await call("POST", "/api/auth/login", { body: c });
  const v = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: l.json.mfaToken, code: await code(label) } });
  return { token: v.json.accessToken, refresh: v.json.refreshToken, status: v.status };
}

// Short-lived account: sign in now; refresh shortly before expiry so the access token outlives the account.
const expiryAt = new Date(process.argv.includes("--expiry") ? arg("expiry") : 0);
if (Number.isNaN(expiryAt.getTime()) || expiryAt.getTime() < Date.now() - 1000) { console.error("pass --expiry <ISO time when the short account expires>"); process.exit(2); }
let short = await signIn("short");
check("EXP-01", "short-lived account signs in with two-step before expiry", short.status === 200 && Boolean(short.token), `status ${short.status}`);
// Owner-b signs in now; after more than 10 minutes the step-up window is over.
const ownerB = await signIn("owner-b");
const signedOwnerAt = Date.now();
const waitUntil = expiryAt.getTime() - 3 * 60_000;
while (Date.now() < waitUntil) await sleep(10_000);
const refreshed = await call("POST", "/api/auth/refresh", { body: { refreshToken: short.refresh } });
const freshToken = refreshed.json.accessToken;
check("EXP-02", "a new access token is issued shortly before expiry (so it is still within its own 15 minute life)", refreshed.status === 200 && Boolean(freshToken), `status ${refreshed.status}`);
const before = await call("GET", "/api/admin/me/permissions", { token: freshToken });
check("EXP-03", "that token works before the account expires", before.status === 200, `status ${before.status}`);
// Stale step-up: owner-b signed in more than 10 minutes ago.
const waitedMin = Math.round((Date.now() - signedOwnerAt) / 60000);
// Refresh owner-b's access token (15 minute life) without a new two-step check: the session's verification time stays old.
const ownerBRefreshed = await call("POST", "/api/auth/refresh", { body: { refreshToken: ownerB.refresh } });
const stale = await call("PATCH", `/api/admin/restaurants/${restaurantB}/status`, { token: ownerBRefreshed.json.accessToken, body: { status: "SUSPENDED" } });
check("STEP-01", `a sensitive action is refused once the 10 minute step-up window has passed (${waitedMin} min since sign-in)`, stale.status === 403 && stale.code === "ADMIN_STEP_UP_REQUIRED", `status ${stale.status} code ${stale.code}`);
while (Date.now() < expiryAt.getTime() + 20_000) await sleep(5_000);
const after = await call("GET", "/api/admin/me/permissions", { token: freshToken });
check("EXP-04", "the token issued before expiry is refused once the account expires, with the expiry code", after.status === 403 && after.code === "AUTH_ACCOUNT_EXPIRED", `status ${after.status} code ${after.code}`);
const refreshAfter = await call("POST", "/api/auth/refresh", { body: { refreshToken: short.refresh } });
check("EXP-05", "the refresh token no longer works after expiry", refreshAfter.status >= 400, `status ${refreshAfter.status} code ${refreshAfter.code}`);
const c = cred("short");
const loginAfter = await call("POST", "/api/auth/login", { body: c });
check("EXP-06", "an expired account cannot sign in", loginAfter.status === 403, `status ${loginAfter.status} code ${loginAfter.code}`);
const failed = results.filter((r) => !r.ok).length;
writeFileSync(join(dirname(adminsFile), "staging-expiry-e2e-last-result.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
