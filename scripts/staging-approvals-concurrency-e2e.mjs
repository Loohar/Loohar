// Two-person approval certification against the STAGING API only: self-approval, unauthorized approvers, a second authorized administrator,
// concurrent decisions (exactly one wins) and the audit trail. Nothing is bypassed and no approved change is applied.
//   node scripts/staging-approvals-concurrency-e2e.mjs --admins <staging-auto-admins-RUN.json> [--browser <staging-browser-RUN.json>]
// Needs owner-a, owner-b, support and auditor already enrolled (two-step keys in the Keychain, saved by the other staging suites). Nothing secret is printed.
import { apiCall, arg, freshCode } from "./browser-cert/lib.mjs";
import { loginBody, openAccounts } from "./lib/credential-store.mjs";
const adminsFile = arg("admins"), browserFile = arg("browser"); if (!adminsFile) { console.error("usage: --admins F"); process.exit(2); }
const admins = openAccounts(adminsFile), accts = admins.accounts;
const results = []; const check = (id, name, ok, detail) => { results.push({ id, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${name} (${detail})`); };
// --browser uses the Technical Support account of the browser suite, so this test never signs in the account another test is holding.
const browserSet = browserFile ? openAccounts(browserFile) : null;
const supportSet = browserSet || admins;
const supportAcct = browserSet ? browserSet.accounts["browser-support"] : accts.support;
const who = { "owner-a": accts["owner-a"], "owner-b": accts["owner-b"], support: supportAcct, auditor: accts.auditor };
const keys = { "owner-a": admins.mfa(who["owner-a"]), "owner-b": admins.mfa(who["owner-b"]), support: supportSet.mfa(supportAcct), auditor: admins.mfa(who.auditor) };
const tok = {};
for (const [label, a] of Object.entries(who)) {
  if (!a || !keys[label]) { console.error(`missing account or key: ${label}`); process.exit(2); }
  const login = await apiCall("POST", "/api/auth/login", { body: loginBody(a) });
  const v = await apiCall("POST", "/api/auth/mfa/verify", { body: { mfaToken: login.json.mfaToken, code: await freshCode(label, keys[label]) } });
  tok[label] = v.json.accessToken; if (!tok[label]) { console.error(`sign-in failed for ${label}: ${v.status}`); process.exit(2); }
}
const adm = (label, method, path, body) => apiCall(method, `/api/admin${path}`, { token: tok[label], body });
const audId = (await apiCall("GET", "/api/auth/me", { token: tok.auditor })).json.user?.id;
const idOf = async (label) => (await apiCall("GET", "/api/auth/me", { token: tok[label] })).json.user?.id;
const [idA, idB] = [await idOf("owner-a"), await idOf("owner-b")];
const request = async (reason) => (await adm("owner-a", "POST", "/approvals", { action: "admin.role.change", targetId: audId, reason, detail: { role: "SECURITY_ADMIN" } })).json.approval?.id;
const tag = Date.now().toString(36);

// ---- Request 1: who may and may not approve, then four simultaneous approvals
const r1 = await request(`Approval concurrency check 1 ${tag}`);
check("APX-01", "owner-a requests an approval", Boolean(r1), `id present ${Boolean(r1)}`);
const self = await adm("owner-a", "POST", `/approvals/${r1}/approve`, {});
check("APX-02", "the requester cannot approve their own request", self.status === 403 && self.code === "APPROVAL_SELF_FORBIDDEN", `${self.status} ${self.code}`);
const sup = await adm("support", "POST", `/approvals/${r1}/approve`, {});
check("APX-03", "an administrator without the permission (Technical Support) is refused", sup.status === 403, `${sup.status} ${sup.code}`);
const aud = await adm("auditor", "POST", `/approvals/${r1}/approve`, {});
check("APX-04", "an Auditor (read-only) is refused", aud.status === 403, `${aud.status} ${aud.code}`);
const stillPending = ((await adm("owner-b", "GET", "/approvals")).json.approvals || []).find((x) => x.id === r1)?.status;
check("APX-05", "refused attempts leave the request pending", stillPending === "PENDING", `status ${stillPending}`);
const burst = await Promise.all([adm("owner-b", "POST", `/approvals/${r1}/approve`, {}), adm("owner-b", "POST", `/approvals/${r1}/approve`, {}), adm("owner-b", "POST", `/approvals/${r1}/approve`, {}), adm("owner-b", "POST", `/approvals/${r1}/approve`, {}), adm("owner-a", "POST", `/approvals/${r1}/approve`, {}), adm("support", "POST", `/approvals/${r1}/approve`, {})]);
const wins = burst.filter((r) => r.status === 200).length;
check("APX-06", "six simultaneous approval attempts: exactly one succeeds", wins === 1, `statuses ${burst.map((r) => r.status).join(",")}`);
const final1 = ((await adm("owner-b", "GET", "/approvals")).json.approvals || []).find((x) => x.id === r1);
check("APX-07", "the approval is recorded once, by the second administrator", final1?.status === "APPROVED" && final1.decidedByUserId === idB && final1.requestedByUserId === idA, `status ${final1?.status}; decided by second administrator ${final1?.decidedByUserId === idB}; requester differs ${final1?.requestedByUserId !== final1?.decidedByUserId}`);

// ---- Request 2: approve and reject at the same moment; exactly one decision stands
const r2 = await request(`Approval concurrency check 2 ${tag}`);
const race = await Promise.all([adm("owner-b", "POST", `/approvals/${r2}/approve`, {}), adm("owner-b", "POST", `/approvals/${r2}/reject`, {})]);
const decided = race.filter((r) => r.status === 200).length;
const final2 = ((await adm("owner-b", "GET", "/approvals")).json.approvals || []).find((x) => x.id === r2);
check("APX-08", "approve and reject at the same moment: exactly one decision stands", decided === 1 && ["APPROVED", "REJECTED"].includes(final2?.status), `statuses ${race.map((r) => r.status).join(",")}; final ${final2?.status}`);
const late = await adm("owner-b", "POST", `/approvals/${r2}/${final2?.status === "APPROVED" ? "reject" : "approve"}`, {});
check("APX-09", "a decided request cannot be decided again", late.status === 409 && late.code === "APPROVAL_NOT_PENDING", `${late.status} ${late.code}`);

// ---- Audit evidence
const logs = (await adm("auditor", "GET", "/audit-logs?limit=200")).json.auditLogs || [];
const forId = (id, action) => logs.filter((l) => l.entityId === id && l.action === action);
check("APX-10", "the audit log has one 'requested' entry per request, naming the requester", forId(r1, "admin.approval.requested").length === 1 && forId(r1, "admin.approval.requested")[0].actorUserId === idA, `entries ${forId(r1, "admin.approval.requested").length}`);
check("APX-11", "the audit log has exactly one decision entry for request 1, by the second administrator", forId(r1, "admin.approval.approved").length === 1 && forId(r1, "admin.approval.approved")[0].actorUserId === idB, `approved entries ${forId(r1, "admin.approval.approved").length}`);
const decisionEntries = forId(r2, "admin.approval.approved").length + forId(r2, "admin.approval.rejected").length;
check("APX-12", "the audit log has exactly one decision entry for request 2", decisionEntries === 1, `decision entries ${decisionEntries}`);
const idSupport = await idOf("support");
check("APX-13", "refused approvers left no decision entry", logs.filter((l) => l.entityId === r1 && /admin\.approval\.(approved|rejected)/.test(l.action) && [idA, idSupport, audId].includes(l.actorUserId)).length === 0, "none by the requester, support or auditor");
const bad = results.filter((r) => !r.ok).length; console.log(`\n${results.length - bad} passed, ${bad} failed (staging API only)`); process.exit(bad ? 1 : 0);
