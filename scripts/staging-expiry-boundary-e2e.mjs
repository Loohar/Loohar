// Account expiry boundary, unused-refresh-token and revocation certification against the STAGING API only.
//   node scripts/staging-expiry-boundary-e2e.mjs --accounts <staging-expiry-RUN.txt> --owner <staging-auto-admins-RUN.txt>
// Accounts come from generate-staging-expiry-sql.mjs (run its SQL first, then start this within about 5 minutes).
// Covers:
//   EXP-B  three repeated boundary tests: access is probed every ~250 ms from 4 s before to 4 s after accessExpiresAt
//          (read from the API for each account, so no clock is assumed), then sign-in is attempted after expiry.
//   EXP-R  an UNUSED refresh token is submitted after the account expires. Must be refused as inactive, not as replay,
//          issue no tokens, and the existing access token and a new sign-in must also be refused.
//   REV    the same for revocation: an owner disables the account.
// Sanitized evidence (no tokens, passwords or e-mail addresses) goes to --evidence <dir>. Staging API only.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";

const API = "https://loohar-api-staging.onrender.com";
const arg = (n, d = "") => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const accountsFile = arg("accounts");
const ownerFile = arg("owner");
const evidenceDir = arg("evidence", join(homedir(), "Documents/Loohar/Evidence/super-admin-certification-2026-12-03"));
if (!accountsFile || !ownerFile) { console.error("usage: --accounts <file> --owner <file> [--evidence <dir>]"); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ms) => { while (Date.now() < ms) await sleep(Math.min(250, Math.max(5, ms - Date.now()))); };
const results = [];
const evidence = [];
const check = (id, name, ok, detail) => { results.push({ id, name, ok: Boolean(ok), detail }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}  (${detail})`); };
const note = (row) => evidence.push({ at: new Date().toISOString(), ...row });

async function call(method, path, { token, body } = {}) {
  const sent = Date.now();
  const r = await fetch(API + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const received = Date.now();
  const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json: j, code: j.code || "", sent, received, serverDate: r.headers.get("date") || "" };
}
const tokensIn = (r) => Boolean(r.json.accessToken || r.json.refreshToken || r.json.token);

function parseBlocks(file, prefix) {
  const out = {};
  for (const block of readFileSync(file, "utf8").split(/\n(?=[a-z]+-)/)) {
    const label = (block.match(new RegExp(`^(${prefix}[a-z0-9-]*)`)) || [])[1];
    const email = (block.match(/email:\s*(\S+)/) || [])[1];
    const password = (block.match(/password:\s*(\S+)/) || [])[1];
    if (label && email && password) out[label] = { email, password };
  }
  return out;
}
const accounts = parseBlocks(accountsFile, "exp-");
const owners = parseBlocks(ownerFile, "auto-");
const keysFile = join(dirname(accountsFile), `${accountsFile.split("/").pop().replace(".txt", "")}-mfa.txt`);
const ownerKeysFile = join(dirname(ownerFile), `${ownerFile.split("/").pop().replace(".txt", "")}-mfa.txt`);
const readKeys = (f) => (existsSync(f) ? Object.fromEntries(readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => l.split(/\s+/))) : {});
const keys = readKeys(keysFile);
const ownerKeys = readKeys(ownerKeysFile);
for (const l of ["exp-b1", "exp-b2", "exp-b3", "exp-r1", "exp-r2", "exp-v1", "exp-v2"]) if (!accounts[l]) { console.error(`missing ${l}`); process.exit(2); }
if (!owners["auto-owner-a"] || !ownerKeys["owner-a"]) { console.error("owner-a credentials or two-step key missing"); process.exit(2); }

const usedStep = new Map();
async function code(label, secret) {
  for (let i = 0; i < 70; i += 1) {
    const s = totpStep();
    if (usedStep.get(label) !== s) { usedStep.set(label, s); return generateTotp(base32Decode(secret), s); }
    await sleep(1000);
  }
  throw new Error("no fresh two-step window");
}
async function enrol(label) {
  const { email, password } = accounts[label];
  const login = await call("POST", "/api/auth/login", { body: { email, password } });
  const limited = login.json.accessToken || login.json.token;
  const start = await call("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} });
  const secret = start.json.enrollment?.secret;
  const done = await call("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: generateTotp(base32Decode(secret), totpStep()), currentPassword: password } });
  usedStep.set(label, totpStep());
  if (done.status !== 200) throw new Error(`enrolment failed for ${label}: ${done.status} ${done.code}`);
  keys[label] = secret;
  writeFileSync(keysFile, Object.entries(keys).map(([k, v]) => `${k} ${v}`).join("\n") + "\n", { mode: 0o600 });
  chmodSync(keysFile, 0o600);
}
async function signIn(label) {
  const { email, password } = accounts[label];
  const login = await call("POST", "/api/auth/login", { body: { email, password } });
  if (!login.json.mfaRequired) return { status: login.status, code: login.code, access: "", refresh: "" };
  const v = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: await code(label, keys[label]) } });
  return { status: v.status, code: v.code, access: v.json.accessToken || "", refresh: v.json.refreshToken || "" };
}
async function expiryOf(access) {
  const me = await call("GET", "/api/auth/me", { token: access });
  const raw = me.json.user?.accessExpiresAt ?? me.json.accessExpiresAt;
  return { at: raw ? new Date(raw).getTime() : NaN, id: String(me.json.user?.id ?? me.json.id ?? "") };
}

// Deployment identity and clock reference.
const health = await call("GET", "/health");
const deployment = { commit: String(health.json.deployment?.commitSha || "").slice(0, 40), status: health.status };
const skewSamples = [];
for (let i = 0; i < 5; i += 1) { const h = await call("GET", "/health"); const s = Date.parse(h.serverDate); if (s) skewSamples.push(s - Math.round((h.sent + h.received) / 2)); await sleep(300); }
const skewMs = skewSamples.length ? Math.round(skewSamples.reduce((a, b) => a + b, 0) / skewSamples.length) : 0;
note({ type: "context", deployment, serverMinusLocalMs: skewMs, note: "Date header has 1 s resolution, so skew is approximate to about +/-500 ms" });
console.log(`deployment ${deployment.commit || "(not reported)"}; server minus local clock ${skewMs} ms (+/-500)`);

for (const label of Object.keys(accounts)) if (!keys[label]) await enrol(label);

// Learn each account's expiry from the server, using a brief sign-in.
const plan = {};
for (const label of ["exp-b1", "exp-b2", "exp-b3", "exp-r1", "exp-r2"]) {
  const s = await signIn(label);
  const e = await expiryOf(s.access);
  // /auth/me does not return accessExpiresAt, so the exact value comes from the database (read-only query, millisecond precision): --expiries exp-b1=ISO,exp-b2=ISO,...
  const given = Object.fromEntries(arg("expiries").split(",").filter(Boolean).map((p) => p.split("=")));
  if (given[label]) e.at = Date.parse(given[label]);
  if (!s.access || Number.isNaN(e.at)) { console.error(`cannot read accessExpiresAt for ${label} (status ${s.status})`); process.exit(2); }
  plan[label] = { expiresAt: e.at, userId8: e.id.slice(0, 8) };
  note({ type: "plan", account: label, accessExpiresAt: new Date(e.at).toISOString(), minutesFromNow: Math.round((e.at - Date.now()) / 600) / 100 });
  if (e.at - Date.now() < 7 * 60_000) { console.error(`${label} expires in under 7 minutes; run the SQL again`); process.exit(2); }
}

const probe = (access) => call("GET", "/api/admin/me/permissions", { token: access });

async function boundary(label) {
  const E = plan[label].expiresAt;
  await until(E - 5 * 60_000);
  const s = await signIn(label); // fresh sign-in so the access token (15 minute life) is far from its own expiry
  if (!s.access) { check(`EXP-B-${label}-0`, "sign-in before expiry", false, `status ${s.status} ${s.code}`); return; }
  const prelogin = await (async () => { await until(E - 9_000); return call("POST", "/api/auth/login", { body: accounts[label] }); })();
  note({ type: "pre-expiry-login", account: label, status: prelogin.status, code: prelogin.code, mfaChallenge: Boolean(prelogin.json.mfaRequired), local: new Date(prelogin.received).toISOString(), server: prelogin.serverDate });
  check(`EXP-B-${label}-1`, "sign-in 9 s before expiry reaches the two-step challenge", prelogin.status === 200 && prelogin.json.mfaRequired === true, `status ${prelogin.status}`);
  await until(E - 4_000);
  const rows = [];
  while (Date.now() < E + 4_000) {
    const r = await probe(s.access);
    const mid = Math.round((r.sent + r.received) / 2);
    rows.push({ deltaMs: mid + skewMs - E, status: r.status, code: r.code, rttMs: r.received - r.sent });
    await sleep(150);
  }
  rows.forEach((r) => note({ type: "probe", account: label, ...r }));
  const firstRefused = rows.find((r) => r.status !== 200);
  const lastOk = [...rows].reverse().find((r) => r.status === 200);
  const monotonic = firstRefused ? rows.slice(rows.indexOf(firstRefused)).every((r) => r.status !== 200) : false;
  const earlyRefusal = rows.some((r) => r.status !== 200 && r.deltaMs < -1500);
  const lateAccept = rows.some((r) => r.status === 200 && r.deltaMs > 1500);
  const refusedWithExpiryCode = rows.filter((r) => r.status !== 200).every((r) => r.status === 403 && r.code === "AUTH_ACCOUNT_EXPIRED");
  check(`EXP-B-${label}-2`, "access is accepted before and refused after accessExpiresAt, with no flapping", Boolean(firstRefused) && monotonic && !earlyRefusal && !lateAccept && refusedWithExpiryCode,
    `${rows.length} probes; last accepted at ${lastOk ? lastOk.deltaMs : "n/a"} ms, first refused at ${firstRefused ? firstRefused.deltaMs : "n/a"} ms (relative to expiry, +/-500 ms clock); refusal code ${firstRefused?.code}`);
  const parallel = await Promise.all([1, 2, 3, 4, 5].map(() => probe(s.access)));
  check(`EXP-B-${label}-3`, "five simultaneous requests after expiry are all refused", parallel.every((r) => r.status === 403 && r.code === "AUTH_ACCOUNT_EXPIRED"), parallel.map((r) => `${r.status}`).join(","));
  const logins = await Promise.all([1, 2, 3].map(() => call("POST", "/api/auth/login", { body: accounts[label] })));
  logins.forEach((l) => note({ type: "post-expiry-login", account: label, status: l.status, code: l.code, tokens: tokensIn(l), server: l.serverDate }));
  check(`EXP-B-${label}-4`, "three simultaneous sign-ins after expiry are refused as inactive, with no tokens", logins.every((l) => l.status === 403 && l.code === "AUTH_USER_INACTIVE" && !tokensIn(l)), logins.map((l) => `${l.status} ${l.code}`).join("; "));
}

async function unusedRefresh(label, order) {
  const E = plan[label].expiresAt;
  await until(E - 4 * 60_000);
  const s = await signIn(label);
  if (!s.access || !s.refresh) { check(`EXP-R-${label}-0`, "sign-in before expiry", false, `status ${s.status}`); return; }
  // The refresh token is deliberately not used or rotated before expiry.
  await until(E + 10_000);
  const accessCheck = async (tag) => { const r = await probe(s.access); note({ type: `access-${tag}`, account: label, status: r.status, code: r.code }); return r; };
  let a1; let ref;
  if (order === "access-first") { a1 = await accessCheck("before-refresh"); ref = await call("POST", "/api/auth/refresh", { body: { refreshToken: s.refresh } }); }
  else { ref = await call("POST", "/api/auth/refresh", { body: { refreshToken: s.refresh } }); a1 = await accessCheck("after-refresh"); }
  note({ type: "refresh-after-expiry", account: label, status: ref.status, code: ref.code, tokensIssued: tokensIn(ref), server: ref.serverDate });
  check(`EXP-R-${label}-1`, "unused refresh token is refused after expiry because the account is inactive (not replay, not token expiry)", ref.status === 403 && ref.code === "AUTH_USER_INACTIVE", `status ${ref.status} code ${ref.code}`);
  check(`EXP-R-${label}-2`, "no replacement access or refresh token is issued", !tokensIn(ref), `tokens in response: ${tokensIn(ref)}`);
  check(`EXP-R-${label}-3`, "the existing access token is refused", a1.status >= 401 && a1.status <= 403, `status ${a1.status} code ${a1.code} (${order})`);
  const again = await probe(s.access);
  check(`EXP-R-${label}-4`, "the existing access token stays refused", again.status >= 401 && again.status <= 403, `status ${again.status} code ${again.code}`);
  const login = await call("POST", "/api/auth/login", { body: accounts[label] });
  check(`EXP-R-${label}-5`, "a new sign-in is refused", login.status === 403 && login.code === "AUTH_USER_INACTIVE" && !tokensIn(login), `status ${login.status} code ${login.code}`);
}

// Revocation by an owner.
async function ownerSession() {
  const o = owners["auto-owner-a"];
  const login = await call("POST", "/api/auth/login", { body: o });
  const v = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: await code("owner-a", ownerKeys["owner-a"]) } });
  return v.json.accessToken;
}
async function revocation(label) {
  const s = await signIn(label);
  const e = await expiryOf(s.access);
  const ownerToken = await ownerSession();
  const step = await call("POST", "/api/admin/step-up", { token: ownerToken, body: { code: await code("owner-a", ownerKeys["owner-a"]) } });
  const before = await probe(s.access);
  check(`REV-${label}-0`, "account works before revocation", before.status === 200 && step.status === 200, `access ${before.status}, owner step-up ${step.status}`);
  const disable = await call("PATCH", `/api/admin/users/${e.id}/status`, { token: ownerToken, body: { status: "DISABLED" } });
  check(`REV-${label}-1`, "owner with fresh step-up disables the account", disable.status === 200, `status ${disable.status} code ${disable.code}`);
  const a = await probe(s.access);
  note({ type: "revoked-access", account: label, status: a.status, code: a.code });
  check(`REV-${label}-2`, "existing access token is refused at once", a.status === 401 || a.status === 403, `status ${a.status} code ${a.code}`);
  const ref = await call("POST", "/api/auth/refresh", { body: { refreshToken: s.refresh } });
  note({ type: "revoked-refresh", account: label, status: ref.status, code: ref.code, tokensIssued: tokensIn(ref) });
  check(`REV-${label}-3`, "unused refresh token is refused as revoked or inactive (not replay) and issues no tokens", [401, 403].includes(ref.status) && ref.code !== "AUTH_REFRESH_TOKEN_REPLAY" && !tokensIn(ref), `status ${ref.status} code ${ref.code}`);
  const login = await call("POST", "/api/auth/login", { body: accounts[label] });
  check(`REV-${label}-4`, "a new sign-in is refused", login.status === 403 && login.code === "AUTH_USER_INACTIVE" && !tokensIn(login), `status ${login.status} code ${login.code}`);
}

// Revocation runs first (it does not depend on time), then the timed tests run in parallel.
await revocation("exp-v1");
await revocation("exp-v2");
await Promise.all([boundary("exp-b1"), boundary("exp-b2"), boundary("exp-b3"), unusedRefresh("exp-r1", "access-first"), unusedRefresh("exp-r2", "refresh-first")]);

const failed = results.filter((r) => !r.ok).length;
mkdirSync(evidenceDir, { recursive: true });
const out = join(evidenceDir, `expiry-boundary-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(out, JSON.stringify({ deployment, skewMs, results, evidence }, null, 2));
console.log(`${results.length - failed} passed, ${failed} failed, 0 skipped\nsanitized evidence: ${out}`);
process.exit(failed ? 1 : 0);
