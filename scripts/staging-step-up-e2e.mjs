// STEP-01 on STAGING: a sensitive action is refused once the two-step confirmation is no longer recent.
// Non-destructive: it asks to set a test restaurant to ACTIVE, the state it is already in.
//   node scripts/staging-step-up-e2e.mjs --admins <manifest.json> --restaurant <test restaurant id>
// Run after staging-admin-e2e.mjs, which enrols the administrators. Takes about 11 minutes.
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";
import { keychainBackend, loadAccounts, secretName } from "./lib/credential-store.mjs";

const API = "https://loohar-api-staging.onrender.com";
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : ""; };
if (!arg("admins") || !arg("restaurant")) { console.error("usage: --admins <manifest.json> --restaurant <id>"); process.exit(2); }
const store = keychainBackend();
const { run, accounts } = loadAccounts(arg("admins"), store);
const admin = accounts["owner-a"];
const key = store.get(secretName(run, admin.label, "mfa"));
if (!key) { console.error("owner-a is not enrolled yet; run staging-admin-e2e.mjs first."); process.exit(2); }
const code = () => generateTotp(base32Decode(key.reveal()), totpStep());
const call = async (method, path, token, body) => {
  const r = await fetch(`${API}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await r.json().catch(() => ({}));
  return { status: r.status, code: json.code || "", json };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const login = await call("POST", "/api/auth/login", null, { email: admin.email, password: admin.password.reveal() });
const session = await call("POST", "/api/auth/mfa/verify", null, { mfaToken: login.json.mfaToken, code: code() });
const token = session.json.accessToken || session.json.token;
if (!token) { console.error(`sign-in failed: ${session.status} ${session.code}`); process.exit(1); }
await sleep(10.5 * 60_000);
const path = `/api/admin/restaurants/${arg("restaurant")}/status`;
const stale = await call("PATCH", path, token, { status: "ACTIVE" });
const refused = stale.status === 403 && stale.code === "ADMIN_STEP_UP_REQUIRED";
console.log(`${refused ? "PASS" : "FAIL"} STEP-01 refused without recent confirmation: ${stale.status} ${stale.code}`);
const up = await call("POST", "/api/admin/step-up", token, { code: code() });
const allowed = await call("PATCH", path, token, { status: "ACTIVE" });
console.log(`${up.status === 200 && allowed.status === 200 ? "PASS" : "FAIL"} STEP-01b allowed after confirmation: ${up.status} / ${allowed.status}`);
await call("POST", "/api/auth/logout", token);
process.exit(refused && allowed.status === 200 ? 0 : 1);
