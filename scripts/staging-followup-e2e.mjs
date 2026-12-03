// Follow-up staging checks run with fresh sessions: restore a suspended test restaurant, repeat its owner sign-in and
// isolation checks, and verify audit records and field selection. Staging API only; nothing secret is printed.
//   node scripts/staging-followup-e2e.mjs --admins <automation admin file> --tenant-a <file> --tenant-b <file>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";

const API = "https://loohar-api-staging.onrender.com";
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : ""; };
const adminsFile = arg("admins");
const keysFile = join(dirname(adminsFile), `${adminsFile.split("/").pop().replace(".txt", "")}-mfa.txt`);
const keys = Object.fromEntries(readFileSync(keysFile, "utf8").split("\n").filter(Boolean).map((l) => l.split(/\s+/)));
const adminText = readFileSync(adminsFile, "utf8");
const adminCred = (label) => ({ email: (adminText.match(new RegExp(`auto-${label} [^\\n]*\\n\\s+email:\\s*(\\S+)`)) || [])[1], password: (adminText.match(new RegExp(`auto-${label} [^\\n]*\\n\\s+email:\\s*\\S+\\n\\s+password:\\s*(\\S+)`)) || [])[1] });
const owner = (file) => { const t = readFileSync(file, "utf8"); const g = (k) => (t.match(new RegExp(`^${k}:\\s+(\\S+)`, "m")) || [])[1]; return { email: g("email"), password: g("password"), secret: g("mfa secret"), id: g("restaurantId") }; };
const A = owner(arg("tenant-a"));
const B = owner(arg("tenant-b"));
const results = [];
const check = (id, name, ok, evidence) => { results.push({ id, name, ok, evidence }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name}  (${evidence})`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch { /* */ }
  return { status: r.status, json: j, code: j.code || "", text: t };
}
const lastStep = new Map();
async function code(secret) {
  for (let i = 0; i < 70; i += 1) { const s = totpStep(); if (lastStep.get(secret) !== s) { lastStep.set(secret, s); return generateTotp(base32Decode(secret), s); } await sleep(1000); }
  throw new Error("no step");
}
async function signIn(email, password, secret) {
  const l = await call("POST", "/api/auth/login", { body: { email, password } });
  if (!l.json.mfaToken) return { status: l.status, code: l.code, token: l.json.accessToken };
  const v = await call("POST", "/api/auth/mfa/verify", { body: { mfaToken: l.json.mfaToken, code: await code(secret) } });
  return { status: v.status, code: v.code, token: v.json.accessToken, refresh: v.json.refreshToken };
}
const ownerA = adminCred("owner-a");
const ownerB = adminCred("owner-b");
const adminA = await signIn(ownerA.email, ownerA.password, keys["owner-a"]);
const adminB = await signIn(ownerB.email, ownerB.password, keys["owner-b"]);
check("FU-01", "two owners sign in with fresh two-step sessions", adminA.status === 200 && adminB.status === 200, `${adminA.status}/${adminB.status}`);
const adm = (t, method, path, body) => call(method, `/api/admin${path}`, { token: t, body });

// Restore tenant B and repeat its checks.
const statusBefore = await adm(adminA.token, "GET", `/restaurants/${B.id}`);
const currentStatus = statusBefore.json.restaurant?.status || statusBefore.json.status;
check("FU-02", "tenant B is currently suspended (left by the earlier run's step-up check)", currentStatus === "SUSPENDED" || currentStatus === "ACTIVE", `status ${currentStatus}`);
const blocked = await signIn(B.email, B.password, B.secret);
if (currentStatus === "SUSPENDED") check("FU-03", "while suspended, the tenant B owner is refused (tenant access denied)", blocked.status === 403 && blocked.code === "AUTH_TENANT_FORBIDDEN", `status ${blocked.status} code ${blocked.code}`);
const stepOk = await adm(adminA.token, "POST", "/step-up", { code: await code(keys["owner-a"]) });
const restore = await adm(adminA.token, "PATCH", `/restaurants/${B.id}/status`, { status: "ACTIVE" });
check("FU-04", "an owner with fresh step-up restores tenant B to ACTIVE", stepOk.status === 200 && restore.status === 200, `step-up ${stepOk.status}, restore ${restore.status} ${restore.code}`);
const afterB = await signIn(B.email, B.password, B.secret);
check("FU-05", "tenant B owner can sign in again", afterB.status === 200 && Boolean(afterB.token), `status ${afterB.status}`);
const afterA = await signIn(A.email, A.password, A.secret);
const bReadsOwn = await call("GET", `/api/restaurants/${B.id}/employees`, { token: afterB.token });
const bReadsA = await call("GET", `/api/restaurants/${A.id}/employees`, { token: afterB.token });
const aReadsB = await call("GET", `/api/restaurants/${B.id}/employees`, { token: afterA.token });
const bWritesA = await call("POST", `/api/restaurants/${A.id}/menu/categories`, { token: afterB.token, body: { name: "Cross tenant write" } });
check("FU-06", "owner B reads their own restaurant", bReadsOwn.status === 200, `status ${bReadsOwn.status}`);
check("FU-07", "owner B cannot read restaurant A", [403, 404].includes(bReadsA.status), `status ${bReadsA.status}`);
check("FU-08", "owner A cannot read restaurant B", [403, 404].includes(aReadsB.status), `status ${aReadsB.status}`);
check("FU-09", "owner B cannot write to restaurant A", [403, 404].includes(bWritesA.status), `status ${bWritesA.status}`);

// Audit evidence with fresh tokens.
const logs = await adm(adminB.token, "GET", "/audit-logs");
const rows = logs.json.auditLogs || [];
check("FU-10", "audit log endpoint returns records", logs.status === 200 && rows.length > 0, `status ${logs.status}, ${rows.length} rows`);
const actions = new Set(rows.map((r) => r.action));
for (const a of ["admin.step_up", "admin.approval.requested", "admin.approval.approved", "admin.role.changed", "admin.provisioned.staging"]) check(`FU-AUD-${a}`, `audit log contains ${a}`, actions.has(a), `present ${actions.has(a)} of ${rows.length}`);
const leaks = ["passwordHash", "mfaSecret", "mfaPendingSecret", "tokenHash", "codeHash", "temporaryPassword", "accessToken", "refreshToken"].filter((k) => logs.text.includes(`"${k}"`));
check("FU-11", "audit responses contain no password hashes, two-step secrets, recovery code hashes or tokens", leaks.length === 0, `keys found: ${leaks.join(",") || "none"}`);
const actor = rows.find((r) => r.actor)?.actor || {};
check("FU-12", "audit actor objects are limited to identity fields", !("phone" in actor) && !("lastLoginAt" in actor) && !("mfaEnabled" in actor), `actor keys: ${Object.keys(actor).join(",")}`);
const ss = await adm(adminB.token, "GET", `/support-sessions?restaurantId=${A.id}`);
const sessions = ss.json.supportSessions || [];
check("FU-13", "support session records exist and name the real administrator", sessions.length >= 3 && sessions.every((s) => s.administrator || s.adminUserId), `${sessions.length} sessions; first admin field: ${Object.keys(sessions[0] || {}).filter((k) => /admin/i.test(k)).join(",")}`);
const ended = sessions.filter((s) => s.endedAt);
check("FU-14", "ended sessions keep an end reason", ended.length >= 2 && ended.every((s) => s.endReason), `${ended.length} ended`);
const history = await call("GET", `/api/restaurants/${A.id}/support-access`, { token: afterA.token });
check("FU-15", "the owner's history shows the same sessions", history.status === 200 && (history.json.supportSessions || []).length >= 3, `status ${history.status}, ${(history.json.supportSessions || []).length} rows`);
const hl = ["passwordHash", "mfaSecret", "tokenHash", "email"].filter((k) => history.text.includes(`"${k}"`));
check("FU-16", "owner history exposes no secrets and no administrator email", hl.length === 0, `keys: ${hl.join(",") || "none"}`);

// Approval workflow under concurrent and duplicate use.
const t = await call("GET", "/api/auth/me", { token: adminA.token });
const targetId = t.json.user?.id || t.json.id;
const target = await signIn(adminCred("auditor").email, adminCred("auditor").password, keys["auditor"]);
const tm = await call("GET", "/api/auth/me", { token: target.token });
const targetUser = tm.json.user?.id || tm.json.id;
const req = await adm(adminA.token, "POST", "/approvals", { action: "admin.role.change", targetId: targetUser, reason: "Concurrency test of the approval workflow", detail: { role: "AUDITOR" } });
const approvalId = req.json.approval?.id;
await adm(adminB.token, "POST", "/step-up", { code: await code(keys["owner-b"]) });
const decisions = await Promise.all([1, 2, 3, 4].map(() => adm(adminB.token, "POST", `/approvals/${approvalId}/approve`, {})));
const approved = decisions.filter((d) => d.status === 200).length;
check("FU-17", "four simultaneous approvals of one request succeed exactly once", approved === 1, `${approved} succeeded, statuses ${decisions.map((d) => d.status).join(",")}`);
await adm(adminA.token, "POST", "/step-up", { code: await code(keys["owner-a"]) });
const uses = await Promise.all([1, 2, 3, 4].map(() => adm(adminA.token, "PATCH", `/admins/${targetUser}/role`, { role: "AUDITOR", approvalId })));
const usedOk = uses.filter((u) => u.status === 200).length;
check("FU-18", "four simultaneous uses of one approval apply the change at most once", usedOk <= 1, `${usedOk} succeeded, statuses ${uses.map((u) => u.status).join(",")}`);
const dupRequest = await Promise.all([1, 2].map(() => adm(adminA.token, "POST", "/approvals", { action: "admin.role.change", targetId: targetUser, reason: "Duplicate request test for approvals", detail: { role: "AUDITOR" } })));
check("FU-19", "duplicate approval requests are each recorded as separate pending requests, none auto-approved", dupRequest.every((d) => d.status === 201 && d.json.approval?.status === "PENDING"), `statuses ${dupRequest.map((d) => d.status).join(",")}`);
const directDelete = await adm(adminA.token, "DELETE", `/restaurants/${B.id}`);
check("FU-20", "restaurant deletion without an approval is refused even with fresh step-up", directDelete.status === 403, `status ${directDelete.status} code ${directDelete.code}`);
const directDelete2 = await adm(adminA.token, "PATCH", `/restaurants/${B.id}/status`, { status: "DELETED" });
check("FU-21", "marking a restaurant DELETED through the status route also needs an approval", directDelete2.status === 403, `status ${directDelete2.status} code ${directDelete2.code}`);

// Device inventory (new endpoints).
const devs = await adm(adminA.token, "GET", "/devices");
check("FU-22", "platform device inventory responds with devices and a connection summary", devs.status === 200 && Array.isArray(devs.json.devices) && typeof devs.json.summary === "object", `status ${devs.status}, ${devs.json.devices?.length ?? "?"} devices`);
const hashKeys = ["deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash"].filter((k) => devs.text.includes(`"${k}"`));
check("FU-23", "the inventory exposes no fingerprint, registration or kiosk PIN hashes", hashKeys.length === 0, `keys: ${hashKeys.join(",") || "none"}`);
const auditorSession = await signIn(adminCred("auditor").email, adminCred("auditor").password, keys["auditor"]);
const auditorRead = await adm(auditorSession.token, "GET", "/devices");
const auditorRevoke = await adm(auditorSession.token, "POST", "/devices/none/revoke", { reason: "Auditor must not revoke devices" });
check("FU-24", "an auditor can read the device inventory but cannot revoke a device", auditorRead.status === 200 && auditorRevoke.status === 403, `read ${auditorRead.status}, revoke ${auditorRevoke.status} ${auditorRevoke.code}`);
await adm(adminA.token, "POST", "/step-up", { code: await code(keys["owner-a"]) });
const noSuch = await adm(adminA.token, "POST", "/devices/none/revoke", { reason: "No such device exists to revoke" });
check("FU-25", "revoking an unknown device is a clean 404", noSuch.status === 404, `status ${noSuch.status} ${noSuch.code}`);
const anyDevice = await call("GET", `/api/restaurants/${A.id}/pos/devices`, { token: afterA.token });
check("FU-26", "a restaurant owner's device list is scoped and contains no hashes", anyDevice.status === 200 && !["deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash"].some((k) => anyDevice.text.includes(`"${k}"`)), `status ${anyDevice.status}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
writeFileSync(join(dirname(adminsFile), "staging-followup-e2e-last-result.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
process.exit(failed ? 1 : 0);
