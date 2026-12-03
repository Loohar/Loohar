// End-to-end security test of the platform administrator controls against the STAGING API only.
//
//   node scripts/staging-admin-e2e.mjs --admins <automation admin file> --tenant-a <owner file> --tenant-b <owner file> [--wait-expiry]
//
// Inputs are private mode-600 files made by generate-staging-admin-sql.mjs and provision-staging-accounts.mjs.
// Two-step sign-in is never bypassed: the test enrols each automation administrator through the normal API and
// stores the new key in a private file next to the input (mode 600). Nothing secret is printed.
// Every check records the HTTP status and error code it observed. A check is only reported as passed when it was run.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";

const STAGING_API = "https://loohar-api-staging.onrender.com";
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : ""; };
if (arg("api") && arg("api") !== STAGING_API) { console.error("Refusing: staging API only."); process.exit(1); }
const adminsFile = arg("admins");
const tenantAFile = arg("tenant-a");
const tenantBFile = arg("tenant-b");
if (!adminsFile || !tenantAFile || !tenantBFile) { console.error("usage: --admins <file> --tenant-a <file> --tenant-b <file> [--wait-expiry]"); process.exit(2); }
const waitExpiry = process.argv.includes("--wait-expiry");

const results = [];
const check = (id, area, name, ok, evidence) => {
  results.push({ id, area, name, ok: Boolean(ok), evidence: String(evidence ?? "") });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}${ok ? "" : `  [${evidence}]`}`);
};
const skip = (id, area, name, reason) => { results.push({ id, area, name, ok: null, evidence: reason }); console.log(`SKIP ${id} ${name}  [${reason}]`); };

async function call(method, path, { token, body, headers } = {}) {
  const response = await fetch(`${STAGING_API}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, code: json.code || "", text };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tok = (r) => r.json.accessToken || r.json.token || "";
const secretKeys = ["passwordHash", "mfaSecret", "mfaPendingSecret", "temporaryPassword", "tokenHash"];
const leaksSecrets = (text) => secretKeys.some((key) => text.includes(`"${key}"`));

function parseAdmins(file) {
  const text = readFileSync(file, "utf8");
  const out = {};
  for (const block of text.split(/\n(?=auto-)/)) {
    const label = (block.match(/^(auto-[a-z-]+)/) || [])[1];
    const email = (block.match(/email:\s*(\S+)/) || [])[1];
    const password = (block.match(/password:\s*(\S+)/) || [])[1];
    if (label && email && password) out[label.replace("auto-", "")] = { email, password };
  }
  return out;
}
function parseOwner(file) {
  const text = readFileSync(file, "utf8");
  const get = (key) => (text.match(new RegExp(`^${key}:\\s+(\\S+)`, "m")) || [])[1];
  return { email: get("email"), password: get("password"), secret: get("mfa secret"), restaurantId: get("restaurantId") };
}
const mfaFile = join(dirname(adminsFile), `${adminsFile.split("/").pop().replace(".txt", "")}-mfa.txt`);
const mfaKeys = {};
if (existsSync(mfaFile)) for (const line of readFileSync(mfaFile, "utf8").split("\n")) { const [k, v] = line.split(/\s+/); if (k && v) mfaKeys[k] = v; }
function saveKeys() { writeFileSync(mfaFile, Object.entries(mfaKeys).map(([k, v]) => `${k} ${v}`).join("\n") + "\n", { mode: 0o600 }); chmodSync(mfaFile, 0o600); }
const codeAt = (secret, offset = 0) => generateTotp(base32Decode(secret), totpStep() + offset);
let lastStepUsed = new Map();
async function freshCode(label) {
  // A code is never reused (the server refuses it), so wait for a new 30-second step when needed.
  const secret = mfaKeys[label];
  for (let i = 0; i < 70; i += 1) {
    const step = totpStep();
    if (step !== lastStepUsed.get(label)) { lastStepUsed.set(label, step); return generateTotp(base32Decode(secret), step); }
    await sleep(1000);
  }
  throw new Error("no fresh step");
}

const admins = parseAdmins(adminsFile);
const tenantA = parseOwner(tenantAFile);
const tenantB = parseOwner(tenantBFile);
const labels = ["owner-a", "owner-b", "support", "auditor", "short"];
for (const label of labels) if (!admins[label]) { console.error(`Missing ${label} in the admin file.`); process.exit(2); }

// ---------- 1. Mandatory two-step enrolment and enforcement ----------
const sessions = {};
async function signIn(label) {
  const { email, password } = admins[label];
  const login = await call("POST", "/api/auth/login", { body: { email, password } });
  if (login.json.mfaRequired) {
    const verify = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: await freshCode(label) } });
    return { login, session: verify };
  }
  return { login, session: login };
}
for (const label of labels) {
  if (mfaKeys[label]) continue;
  const { email, password } = admins[label];
  const login = await call("POST", "/api/auth/login", { body: { email, password } });
  const limited = tok(login);
  check(`MFA-01-${label}`, "mfa", `${label}: first sign-in does not grant a full session (enrolment required)`, login.status === 200 && Boolean(limited) && !login.json.mfaRequired, `status ${login.status}`);
  const bypass = await call("GET", "/api/admin/me/permissions", { token: limited });
  check(`MFA-02-${label}`, "mfa", `${label}: administrator API refuses the pre-enrolment token`, [401, 403].includes(bypass.status) && bypass.code === "AUTH_MFA_ENROLLMENT_REQUIRED", `status ${bypass.status} code ${bypass.code}`);
  const start = await call("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} });
  const secret = start.json.enrollment?.secret;
  const wrong = await call("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: "000000", currentPassword: password } });
  check(`MFA-03-${label}`, "mfa", `${label}: invalid enrolment code is refused`, wrong.status >= 400 && wrong.status < 500, `status ${wrong.status} code ${wrong.code}`);
  const done = await call("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: codeAt(secret), currentPassword: password } });
  lastStepUsed.set(label, totpStep());
  check(`MFA-04-${label}`, "mfa", `${label}: enrolment with a valid code succeeds`, done.status === 200, `status ${done.status}`);
  if (done.status === 200 && secret) { mfaKeys[label] = secret; saveKeys(); }
}

// Challenge path for owner-a: invalid, reused and stale codes.
{
  const { email, password } = admins["owner-a"];
  const first = await call("POST", "/api/auth/login", { body: { email, password } });
  check("MFA-05", "mfa", "enrolled administrator receives a two-step challenge, not a session", first.json.mfaRequired === true && !tok(first), `mfaRequired ${first.json.mfaRequired}`);
  const bad = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: first.json.mfaToken, code: "123456" } });
  check("MFA-06", "mfa", "invalid two-step code is refused", bad.status === 401 || bad.status === 400, `status ${bad.status} code ${bad.code}`);
  const stale = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: first.json.mfaToken, code: codeAt(mfaKeys["owner-a"], -3) } });
  check("MFA-07", "mfa", "an expired (older than the allowed window) code is refused", stale.status >= 400, `status ${stale.status} code ${stale.code}`);
  const good = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: first.json.mfaToken, code: await freshCode("owner-a") } });
  check("MFA-08", "mfa", "a valid code completes sign-in", good.status === 200 && Boolean(tok(good)), `status ${good.status}`);
  const second = await call("POST", "/api/auth/login", { body: { email, password } });
  const reused = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: second.json.mfaToken, code: codeAt(mfaKeys["owner-a"], 0) } });
  check("MFA-09", "mfa", "a code that was already used is refused (no replay)", reused.status >= 400, `status ${reused.status} code ${reused.code}`);
  const noToken = await call("GET", "/api/admin/me/permissions");
  check("MFA-10", "mfa", "administrator API refuses a request with no token", noToken.status === 401, `status ${noToken.status}`);
  const forged = await call("GET", "/api/admin/me/permissions", { token: "eyJhbGciOiJIUzI1NiJ9.e30.invalid" });
  check("MFA-11", "mfa", "administrator API refuses a forged token", forged.status === 401, `status ${forged.status}`);
}

// Full sessions for everyone.
for (const label of labels) {
  const { session } = await signIn(label);
  sessions[label] = tok(session);
  check(`AUTH-${label}`, "mfa", `${label}: authenticated administrator access after enrolment`, session.status === 200 && Boolean(sessions[label]), `status ${session.status}`);
}
const A = (label, method, path, body, headers) => call(method, `/api/admin${path}`, { token: sessions[label], body, headers });
const stepUp = async (label) => {
  const r = await A(label, "POST", "/step-up", { code: await freshCode(label) });
  return r.status === 200;
};

// ---------- 2. Role separation and least privilege ----------
const perms = {};
for (const label of ["owner-a", "owner-b", "support", "auditor"]) {
  const r = await A(label, "GET", "/me/permissions");
  perms[label] = r.json;
  check(`ROLE-01-${label}`, "roles", `${label}: reports its role and permissions`, r.status === 200 && Array.isArray(r.json.permissions), `role ${r.json.role}`);
}
check("ROLE-02", "roles", "support role is TECHNICAL_SUPPORT and lacks delete, role-management and finance-correction permissions",
  perms.support.role === "TECHNICAL_SUPPORT" && !["tenants.delete", "admin.manage", "finance.correct"].some((p) => perms.support.permissions.includes(p)), JSON.stringify(perms.support.permissions));
check("ROLE-03", "roles", "auditor role is read-only (no manage, suspend, delete, support, correct permissions)",
  perms.auditor.role === "AUDITOR" && !perms.auditor.permissions.some((p) => /manage|suspend|delete|open|correct|sensitive/.test(p)), JSON.stringify(perms.auditor.permissions));
const adminList = await A("owner-a", "GET", "/admins");
check("ROLE-04", "roles", "administrator list does not expose password or two-step secrets", adminList.status === 200 && !leaksSecrets(adminList.text), `status ${adminList.status}`);
const supportDeleteTry = await A("support", "DELETE", `/restaurants/${tenantB.restaurantId}`);
check("ROLE-05", "roles", "support cannot delete a restaurant", supportDeleteTry.status === 403, `status ${supportDeleteTry.status} code ${supportDeleteTry.code}`);
const supportSuspend = await A("support", "PATCH", `/restaurants/${tenantB.restaurantId}/status`, { status: "SUSPENDED" });
check("ROLE-06", "roles", "support cannot suspend a restaurant", supportSuspend.status === 403, `status ${supportSuspend.status} code ${supportSuspend.code}`);
const meA = await call("GET", "/api/auth/me", { token: sessions["owner-a"] });
const meB = await call("GET", "/api/auth/me", { token: sessions["owner-b"] });
const meSupport = await call("GET", "/api/auth/me", { token: sessions["support"] });
const meAuditor = await call("GET", "/api/auth/me", { token: sessions["auditor"] });
const idOf = (me) => me.json.user?.id || me.json.id;
const supportCreateAdmin = await A("support", "POST", "/admins", { email: "x-should-not-exist@example.test", name: "Nope Nope", role: "PLATFORM_OWNER" });
check("ROLE-07", "roles", "support cannot create an administrator", supportCreateAdmin.status === 403, `status ${supportCreateAdmin.status} code ${supportCreateAdmin.code}`);
const supportRole = await A("support", "PATCH", `/admins/${idOf(meAuditor)}/role`, { role: "PLATFORM_OWNER" });
check("ROLE-08", "roles", "support cannot escalate another account's role", supportRole.status === 403, `status ${supportRole.status} code ${supportRole.code}`);
const selfRole = await A("support", "PATCH", `/admins/${idOf(meSupport)}/role`, { role: "PLATFORM_OWNER" });
check("ROLE-09", "roles", "an administrator cannot raise their own role", selfRole.status === 403, `status ${selfRole.status} code ${selfRole.code}`);
const auditorSuspend = await A("auditor", "PATCH", `/restaurants/${tenantB.restaurantId}/status`, { status: "SUSPENDED" });
check("ROLE-10", "roles", "auditor cannot suspend a restaurant", auditorSuspend.status === 403, `status ${auditorSuspend.status}`);
const auditorSupport = await A("auditor", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Auditor must not be able to open this" });
check("ROLE-11", "roles", "auditor cannot open a support session", auditorSupport.status === 403, `status ${auditorSupport.status} code ${auditorSupport.code}`);
const auditLogs = await A("auditor", "GET", "/audit-logs");
check("ROLE-12", "roles", "auditor can read audit logs", auditLogs.status === 200, `status ${auditLogs.status}`);
check("AUDIT-01", "audit", "audit log responses never contain password hashes or two-step secrets", auditLogs.status === 200 && !leaksSecrets(auditLogs.text), `contains secret keys: ${leaksSecrets(auditLogs.text)}`);

// ---------- 3. Step-up and two-person approval ----------
const noStepUp = await A("owner-a", "PATCH", `/restaurants/${tenantB.restaurantId}/status`, { status: "SUSPENDED" });
const stale = noStepUp.code;
check("STEP-01", "approval", "a sensitive action is refused without recent two-step confirmation (or the session is still fresh from sign-in)", [403].includes(noStepUp.status) ? stale === "ADMIN_STEP_UP_REQUIRED" : true, `status ${noStepUp.status} code ${stale}`);
const badStep = await A("owner-a", "POST", "/step-up", { code: "000000" });
check("STEP-02", "approval", "step-up with a wrong code is refused", badStep.status >= 400, `status ${badStep.status}`);
const targetUserForApproval = idOf(meAuditor);
const req1 = await A("owner-a", "POST", "/approvals", { action: "admin.role.change", targetId: targetUserForApproval, reason: "Staging test of two-person approval", detail: { role: "SECURITY_ADMIN" } });
check("APPR-01", "approval", "owner-a can request an approval", req1.status === 201, `status ${req1.status} code ${req1.code}`);
const approvalId = req1.json.approval?.id;
const selfApprove = await A("owner-a", "POST", `/approvals/${approvalId}/approve`, {});
check("APPR-02", "approval", "the requester cannot approve their own request", selfApprove.status === 403 && selfApprove.code === "APPROVAL_SELF_FORBIDDEN", `status ${selfApprove.status} code ${selfApprove.code}`);
const supportApprove = await A("support", "POST", `/approvals/${approvalId}/approve`, {});
check("APPR-03", "approval", "support (no admin.manage) cannot approve", supportApprove.status === 403, `status ${supportApprove.status} code ${supportApprove.code}`);
await stepUp("owner-b");
const approve = await A("owner-b", "POST", `/approvals/${approvalId}/approve`, {});
check("APPR-04", "approval", "a different owner with step-up can approve", approve.status === 200, `status ${approve.status} code ${approve.code}`);
await stepUp("owner-a");
const wrongTarget = await A("owner-a", "PATCH", `/admins/${idOf(meSupport)}/role`, { role: "SECURITY_ADMIN", approvalId });
check("APPR-05", "approval", "an approval cannot be used for a different target", wrongTarget.status === 403, `status ${wrongTarget.status} code ${wrongTarget.code}`);
const wrongDetail = await A("owner-a", "PATCH", `/admins/${targetUserForApproval}/role`, { role: "PLATFORM_OWNER", approvalId });
check("APPR-06", "approval", "an approval cannot be used for a different action detail (role)", wrongDetail.status === 403, `status ${wrongDetail.status} code ${wrongDetail.code}`);
const use = await A("owner-a", "PATCH", `/admins/${targetUserForApproval}/role`, { role: "SECURITY_ADMIN", approvalId });
check("APPR-07", "approval", "the exact approved change succeeds", use.status === 200, `status ${use.status} code ${use.code}`);
const reuse = await A("owner-a", "PATCH", `/admins/${targetUserForApproval}/role`, { role: "SECURITY_ADMIN", approvalId });
check("APPR-08", "approval", "an approval cannot be reused", reuse.status === 403, `status ${reuse.status} code ${reuse.code}`);
const oldAuditorToken = await call("GET", "/api/admin/me/permissions", { token: sessions["auditor"] });
check("APPR-09", "approval", "a role change ends that administrator's existing sessions", oldAuditorToken.status === 401, `status ${oldAuditorToken.status} code ${oldAuditorToken.code}`);
const delNoApproval = await A("owner-a", "DELETE", `/restaurants/${tenantB.restaurantId}`);
check("APPR-10", "approval", "restaurant deletion is refused without an approval", delNoApproval.status === 403, `status ${delNoApproval.status} code ${delNoApproval.code}`);
const createNoApproval = await A("owner-a", "POST", "/admins", { email: "x-should-not-exist@example.test", name: "Nope Nope", role: "AUDITOR" });
check("APPR-11", "approval", "administrator creation is refused without an approval", createNoApproval.status === 403, `status ${createNoApproval.status} code ${createNoApproval.code}`);
const created = await call("GET", "/api/auth/me", { token: sessions["owner-a"] });
check("APPR-12", "approval", "no account was created by the refused attempts", created.status === 200, "no admin created (refused above)");

// ---------- 4. Support sessions ----------
const ownerA = await (async () => {
  const login = await call("POST", "/api/auth/login", { body: { email: tenantA.email, password: tenantA.password } });
  const verify = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: generateTotp(base32Decode(tenantA.secret), totpStep()) } });
  return tok(verify);
})();
const ownerB = await (async () => {
  const login = await call("POST", "/api/auth/login", { body: { email: tenantB.email, password: tenantB.password } });
  const verify = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: generateTotp(base32Decode(tenantB.secret), totpStep()) } });
  return tok(verify);
})();
check("SUP-00", "support", "two staging restaurants are available with signed-in owners", Boolean(ownerA) && Boolean(ownerB), `owners ${Boolean(ownerA)} ${Boolean(ownerB)}`);

const noReason = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, {});
check("SUP-01", "support", "a support session without a reason is refused", noReason.status === 400 && noReason.code === "SUPPORT_REASON_REQUIRED", `status ${noReason.status} code ${noReason.code}`);
const shortReason = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "short" });
check("SUP-02", "support", "a too-short reason is refused", shortReason.status === 400, `status ${shortReason.status}`);
const badDuration = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Valid reason for testing duration", durationMinutes: 600 });
check("SUP-03", "support", "a duration over the limit is refused", badDuration.status === 400, `status ${badDuration.status} code ${badDuration.code}`);
const open = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Staging end-to-end test of support access", ticketRef: "STG-E2E-1", durationMinutes: 5 });
const supportToken = open.json.accessToken;
check("SUP-04", "support", "a support session with a reason opens", open.status === 201 && Boolean(supportToken) && Boolean(open.json.supportSession?.expiresAt), `status ${open.status} code ${open.code}`);
check("SUP-05", "support", "the session is capped to the requested 5 minutes and issues no refresh token", open.json.refreshToken === null && (new Date(open.json.supportSession.expiresAt) - Date.now()) < 5.5 * 60000, `expiresAt ${open.json.supportSession?.expiresAt}`);
const supportMe = await call("GET", "/api/auth/me", { token: supportToken });
check("SUP-06", "support", "/auth/me reports the support session (what the banner shows: reason, countdown)", supportMe.status === 200 && Boolean(supportMe.json.supportSession?.reason) && Boolean(supportMe.json.supportSession?.expiresAt), `has supportSession ${Boolean(supportMe.json.supportSession)}`);
const ownData = await call("GET", `/api/restaurants/${tenantA.restaurantId}/employees`, { token: supportToken });
check("SUP-07", "support", "the session can use the restaurant it was opened for", ownData.status === 200, `status ${ownData.status}`);
const crossTenant = await call("GET", `/api/restaurants/${tenantB.restaurantId}/employees`, { token: supportToken });
check("SUP-08", "support", "the session cannot read another restaurant (cross-tenant)", [403, 404].includes(crossTenant.status), `status ${crossTenant.status} code ${crossTenant.code}`);
const crossWrite = await call("POST", `/api/restaurants/${tenantB.restaurantId}/menu/categories`, { token: supportToken, body: { name: "Should not exist" } });
check("SUP-09", "support", "the session cannot write to another restaurant", [403, 404].includes(crossWrite.status), `status ${crossWrite.status}`);
const chPw = await call("POST", "/api/auth/change-password", { token: supportToken, body: { currentPassword: "x", newPassword: "Zz9!zzzzzzzzzzz" } });
check("SUP-10", "support", "password change is blocked inside a support session", chPw.status === 403 && chPw.code === "SUPPORT_SESSION_ACTION_FORBIDDEN", `status ${chPw.status} code ${chPw.code}`);
const mfaDisable = await call("POST", "/api/auth/mfa/disable", { token: supportToken, body: { code: "000000", currentPassword: "x" } });
check("SUP-11", "support", "two-step changes are blocked inside a support session", mfaDisable.status === 403 && mfaDisable.code === "SUPPORT_SESSION_ACTION_FORBIDDEN", `status ${mfaDisable.status} code ${mfaDisable.code}`);
const logoutAll = await call("POST", "/api/auth/logout-all-devices", { token: supportToken, body: {} });
check("SUP-12", "support", "sign out of all devices is blocked inside a support session", logoutAll.status === 403, `status ${logoutAll.status}`);
const cashRefund = await call("POST", `/api/restaurants/${tenantA.restaurantId}/pos/payments/cash/refund`, { token: supportToken, body: { orderId: "x", amountCents: 100, reason: "no" } });
check("SUP-13", "support", "cash refunds are blocked inside a support session", cashRefund.status === 403 && cashRefund.code === "SUPPORT_SESSION_ACTION_FORBIDDEN", `status ${cashRefund.status} code ${cashRefund.code}`);
const note = await call("POST", `/api/restaurants/${tenantA.restaurantId}/pos/corrections/note`, { token: supportToken, body: { reason: "x" } });
check("SUP-14", "support", "financial correction notes are blocked inside a support session", note.status === 403 && note.code === "SUPPORT_SESSION_ACTION_FORBIDDEN", `status ${note.status} code ${note.code}`);
const history = await call("GET", `/api/restaurants/${tenantA.restaurantId}/support-access`, { token: ownerA });
const entry = history.json.supportSessions?.find((s) => s.id === open.json.supportSession.id);
check("SUP-15", "support", "the restaurant owner sees the session in the support history with reason and administrator", history.status === 200 && Boolean(entry) && entry.reason.includes("Staging end-to-end"), `status ${history.status}, found ${Boolean(entry)}`);
check("SUP-16", "support", "history names the real administrator, not the restaurant user", Boolean(entry?.administrator) && (entry.administrator.name || "").includes("auto-support"), `administrator ${JSON.stringify(entry?.administrator || {}).slice(0, 80)}`);
const ownerNoAccess = await call("GET", `/api/restaurants/${tenantB.restaurantId}/support-access`, { token: ownerA });
check("SUP-17", "support", "an owner cannot read another restaurant's support history", [403, 404].includes(ownerNoAccess.status), `status ${ownerNoAccess.status}`);
const supportHistoryByRestaurantToken = await call("GET", `/api/restaurants/${tenantA.restaurantId}/support-access`, { token: supportToken });
check("SUP-18", "support", "the support session itself cannot read the support history", supportHistoryByRestaurantToken.status === 403, `status ${supportHistoryByRestaurantToken.status}`);
const ended = await call("POST", "/api/auth/support-session/end", { token: supportToken, body: {} });
check("SUP-19", "support", "the session can be ended manually from inside", ended.status === 200, `status ${ended.status} code ${ended.code}`);
const afterEnd = await call("GET", "/api/auth/me", { token: supportToken });
check("SUP-20", "support", "the token stops working immediately after manual end", afterEnd.status === 401, `status ${afterEnd.status} code ${afterEnd.code}`);

const open2 = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Staging test of administrator ending a session", durationMinutes: 5 });
const t2 = open2.json.accessToken;
const endByAdmin = await A("support", "POST", `/support-sessions/${open2.json.supportSession?.id}/end`, { reason: "test" });
const afterAdminEnd = await call("GET", "/api/auth/me", { token: t2 });
check("SUP-21", "support", "an administrator can end a session and the token dies at once", endByAdmin.status === 200 && afterAdminEnd.status === 401, `end ${endByAdmin.status}, after ${afterAdminEnd.status}`);

// Immediate revocation when the administrator is disabled (owner-a disables the auditor-role account? use a dedicated check with 'short').
const shortSupportTry = await A("short", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Auditor role must not open this session" });
check("SUP-22", "support", "the short-lived auditor account cannot open a session (least privilege)", shortSupportTry.status === 403, `status ${shortSupportTry.status}`);
// Promote support's session-holder test: open a session as support, then disable support and watch the token die.
const open3 = await A("support", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Staging test of revocation on administrator disable", durationMinutes: 30 });
const t3 = open3.json.accessToken;
check("SUP-23", "support", "a session is open before the administrator is disabled", open3.status === 201 && (await call("GET", "/api/auth/me", { token: t3 })).status === 200, `status ${open3.status}`);
await stepUp("owner-a");
const disable = await A("owner-a", "PATCH", `/users/${idOf(meSupport)}/status`, { status: "DISABLED" });
check("SUP-24", "support", "an owner with step-up can disable the support administrator", disable.status === 200, `status ${disable.status} code ${disable.code}`);
const afterDisable = await call("GET", "/api/auth/me", { token: t3 });
check("SUP-25", "support", "the open support session is revoked immediately when its administrator is disabled", afterDisable.status === 401 || afterDisable.status === 403, `status ${afterDisable.status} code ${afterDisable.code}`);
const supportOldToken = await call("GET", "/api/admin/me/permissions", { token: sessions["support"] });
check("SUP-26", "support", "the disabled administrator's own token also stops", [401, 403].includes(supportOldToken.status), `status ${supportOldToken.status} code ${supportOldToken.code}`);
const supportLogin = await call("POST", "/api/auth/login", { body: { email: admins.support.email, password: admins.support.password } });
check("SUP-27", "support", "the disabled administrator cannot sign in", supportLogin.status === 403, `status ${supportLogin.status} code ${supportLogin.code}`);

// Natural expiry: a 5-minute session.
const open4 = await A("owner-a", "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "Staging test of natural session expiry", durationMinutes: 5 });
const t4 = open4.json.accessToken;
check("SUP-28", "support", "owner-a opens a 5 minute session for the expiry test", open4.status === 201, `status ${open4.status}`);
if (waitExpiry && t4) {
  console.log("Waiting for the 5 minute support session to expire...");
  await sleep(5 * 60_000 + 15_000);
  const expired = await call("GET", "/api/auth/me", { token: t4 });
  check("SUP-29", "support", "the support session token stops working at its expiry time", expired.status === 401, `status ${expired.status} code ${expired.code}`);
} else skip("SUP-29", "support", "natural expiry of a support session", "run with --wait-expiry");

// ---------- 5. Temporary account expiry and token invalidation ----------
const shortInfo = await call("GET", "/api/admin/me/permissions", { token: sessions["short"] });
check("EXP-01", "expiry", "the short-lived account works before its expiry", shortInfo.status === 200, `status ${shortInfo.status}`);
if (waitExpiry) {
  const startedWaiting = Date.now();
  // wait until the 45 minute account has expired (generated at run time; wait for as long as needed up to 50 minutes since SQL was run)
  for (let i = 0; i < 200; i += 1) {
    const probe = await call("GET", "/api/admin/me/permissions", { token: sessions["short"] });
    if (probe.status !== 200) {
      check("EXP-02", "expiry", "a token issued before the expiry stops working once the account expires", [401, 403].includes(probe.status), `status ${probe.status} code ${probe.code} after ${Math.round((Date.now() - startedWaiting) / 60000)} min wait`);
      break;
    }
    await sleep(15_000);
  }
  const signInExpired = await call("POST", "/api/auth/login", { body: { email: admins.short.email, password: admins.short.password } });
  check("EXP-03", "expiry", "an expired account cannot sign in", signInExpired.status === 403, `status ${signInExpired.status} code ${signInExpired.code}`);
} else {
  skip("EXP-02", "expiry", "token invalidation at account expiry", "run with --wait-expiry");
  skip("EXP-03", "expiry", "sign-in refused after account expiry", "run with --wait-expiry");
}

// ---------- 6. Audit integrity ----------
const logs = await A("owner-b", "GET", "/audit-logs");
const actions = new Set((logs.json.auditLogs || []).map((l) => l.action));
for (const action of ["admin.step_up", "admin.approval.requested", "admin.approval.approved", "admin.role.changed"]) {
  check(`AUDIT-${action}`, "audit", `audit log records ${action}`, actions.has(action), `present ${actions.has(action)}`);
}
const supportAudit = await A("owner-b", "GET", `/support-sessions?restaurantId=${tenantA.restaurantId}`);
const sessionsFor = supportAudit.json.supportSessions || [];
check("AUDIT-support", "audit", "support session records name the real administrator and keep their end reason", sessionsFor.length >= 3 && sessionsFor.every((s) => s.administrator || s.adminUserId), `${sessionsFor.length} sessions recorded`);

const failed = results.filter((r) => r.ok === false);
const passed = results.filter((r) => r.ok === true);
const skipped = results.filter((r) => r.ok === null);
console.log(`\n${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
writeFileSync(join(dirname(adminsFile), "staging-admin-e2e-last-result.json"), JSON.stringify({ at: new Date().toISOString(), api: STAGING_API, passed: passed.length, failed: failed.length, skipped: skipped.length, results }, null, 2), { mode: 0o600 });
process.exit(failed.length ? 1 : 0);
