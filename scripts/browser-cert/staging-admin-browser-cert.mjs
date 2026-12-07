// Loohar Super Admin browser certification against the hosted STAGING site only (https://staging.loohar.com).
//   node scripts/browser-cert/staging-admin-browser-cert.mjs --owners <staging-auto-admins-RUN.txt> --browser <staging-browser-RUN.txt> \
//        --tenant-a <owner file> --tenant-b <owner file> [--out <evidence dir>] [--share-file <private file with the Vercel access link>]
// Statuses: PASS (control verified), FAIL (control or screen missing or wrong), SKIP (deliberately not run), UNVERIFIED (could not be verified here).
// Reusable for future releases. Sanitized evidence only: no credentials, two-step keys, tokens, or the access link are written anywhere.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { API, WEB, VIEWPORTS, Recorder, apiCall, arg, bodyText, codeNow, freshCode, openSession, readBlocks, readKeys, readOwner, saveKeys, shot, signInThroughUi, sleep } from "./lib.mjs";

const dir = `${homedir()}/.loohar/staging-accounts`;
const share = readFileSync(arg("share-file", `${dir}/vercel-share-link.txt`), "utf8").trim();
const ownersFile = arg("owners"), browserFile = arg("browser"), tenantAFile = arg("tenant-a"), tenantBFile = arg("tenant-b");
if (!ownersFile || !browserFile || !tenantAFile || !tenantBFile) { console.error("usage: --owners F --browser F --tenant-a F --tenant-b F"); process.exit(2); }
const rec = new Recorder(arg("out", `${homedir()}/Documents/Loohar/Evidence/super-admin-certification-2026-12-03/browser`));

const owners = readBlocks(ownersFile, "auto-");
const ownerKeys = readKeys(ownersFile.replace(".txt", "-mfa.txt"));
const browserAccts = readBlocks(browserFile, "auto-");
const browserKeyFile = browserFile.replace(".txt", "-mfa.txt");
const browserKeys = readKeys(browserKeyFile);
const tenantA = readOwner(tenantAFile), tenantB = readOwner(tenantBFile);
const A = { owner: owners["auto-owner-a"], owner2: owners["auto-owner-b"], support: browserAccts["auto-browser-support"], auditor: browserAccts["auto-browser-auditor"] };
const K = { owner: ownerKeys["owner-a"], owner2: ownerKeys["owner-b"], support: browserKeys["support"], auditor: browserKeys["auditor"] };
// The browser auditor is single use: BR-04a needs it unenrolled and BR-18b disables it. A rerun passes --stable-auditor to use the
// separate, still-active automation auditor for everything else, and records BR-04a and BR-18b as skipped (their valid result is in the run that consumed it).
const sacrificial = { acct: A.auditor, key: K.auditor };
const stable = process.argv.includes("--stable-auditor");
if (stable) { A.auditor = owners["auto-auditor"]; K.auditor = ownerKeys["auditor"]; }
for (const [k, v] of Object.entries(A)) if (!v) { console.error(`missing account: ${k}`); process.exit(2); }

// Fresh owner accounts are unenrolled: enrol them through the normal API (never bypassed) and keep the keys in a private file.
const ownerKeyFile = ownersFile.replace(".txt", "-mfa.txt");
for (const [k, label] of [["owner", "owner-a"], ["owner2", "owner-b"]]) if (!K[k]) K[k] = await enrolViaApi(A[k], label, ownerKeys, ownerKeyFile);
const browser = await chromium.launch({ channel: "chrome" });
const sessions = [];
const open = async (label, viewport) => { const s = await openSession(browser, { share, viewport, label }); sessions.push(s); return s; };
const guarded = async (id, name, fn) => { try { await fn(); } catch (e) { rec.fail(id, name, `exception: ${String(e.message).split("\n")[0].slice(0, 160)}`); } };
const adminApi = (token, method, path, body) => apiCall(method, `/api/admin${path}`, { token, body });
const stepUp = async (token, label, secret) => (await adminApi(token, "POST", "/step-up", { code: await freshCode(label, secret) })).status === 200;

async function enrolViaApi(account, label, store = browserKeys, storeFile = browserKeyFile) {
  const login = await apiCall("POST", "/api/auth/login", { body: account });
  const limited = login.json.accessToken || login.json.token;
  if (!limited) throw new Error(`cannot sign in ${label}: ${login.status} ${login.code}`);
  const start = await apiCall("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} });
  const secret = start.json.enrollment?.secret;
  const done = await apiCall("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: codeNow(secret), currentPassword: account.password } });
  if (done.status !== 200) throw new Error(`enrolment failed ${label}: ${done.status}`);
  store[label] = secret; saveKeys(storeFile, store);
  await sleep(31000); // the enrolment used this time window's code; the sign-in must not reuse it (replay protection refuses that, correctly)
  return secret;
}

// ---- BR-01 Vercel protection
await guarded("BR-01", "staging site is behind Vercel sign-in for visitors without the access link", async () => {
  const r = await fetch(WEB, { redirect: "manual" });
  const loc = r.headers.get("location") || "";
  rec.check("BR-01", "staging site is behind Vercel sign-in for visitors without the access link", [301, 302, 303, 307, 308].includes(r.status) && /vercel\.com\/sso/.test(loc), `status ${r.status}, redirect host ${loc ? new URL(loc).host : "none"}`);
});

// ---- BR-04a mandatory MFA: first sign-in of an unenrolled administrator, through the real screen
const auditorUi = stable ? null : await open("auditor-first-login");
if (stable) rec.skip("BR-04a", "an administrator without two-step cannot reach the Admin Center (enrolment is forced)", "single-use account already consumed by an earlier run; its result is recorded there");
else await guarded("BR-04a", "an administrator without two-step cannot reach the Admin Center (enrolment is forced)", async () => {
  const r = await signInThroughUi(auditorUi, { email: A.auditor.email, password: A.auditor.password, label: "auditor", secret: K.auditor });
  const text = await bodyText(auditorUi.page);
  const onAdmin = /Loohar Admin Center|FOOD BUSINESSES/i.test(text);
  rec.check("BR-04a", "an administrator without two-step cannot reach the Admin Center (enrolment is forced)", !K.auditor && !onAdmin, `stage ${r.stage}, path ${r.url}, admin content visible: ${onAdmin}`);
  // The enrolment screen shows a secret, so no screenshot is taken here.
});
for (const [k, label] of [["support", "support"], ["auditor", "auditor"]]) if (!K[k]) K[k] = await enrolViaApi(A[k], label);

// ---- Sessions through the real UI
const ui = {};
for (const k of ["owner", "owner2", "support", "auditor"]) { ui[k] = await open(k); }
const stage = {};
for (const k of ["owner", "owner2", "support", "auditor"]) stage[k] = await signInThroughUi(ui[k], { ...A[k], label: k, secret: K[k] });
const signedInAt = Date.now();

await guarded("BR-04b", "wrong two-step code is refused on screen, correct code signs in", async () => {
  const s = await open("mfa-wrong");
  await s.page.goto(`${WEB}/login`, { waitUntil: "domcontentloaded" });
  await s.page.locator("input[name=email]").fill(A.owner2.email); await s.page.locator("input[name=password]").fill(A.owner2.password);
  await s.page.getByRole("button", { name: /^login$/i }).click();
  const code = s.page.locator("input[name=one-time-code]"); await code.waitFor();
  await code.fill("000000"); await s.page.getByRole("button", { name: /verify and continue/i }).click(); await s.page.waitForTimeout(2500);
  const stillLogin = new URL(s.page.url()).pathname.startsWith("/login");
  await code.fill(await freshCode("owner2", K.owner2)); await s.page.getByRole("button", { name: /verify and continue/i }).click(); await s.page.waitForTimeout(3500);
  const reached = !new URL(s.page.url()).pathname.startsWith("/login");
  rec.check("BR-04b", "wrong two-step code is refused on screen, correct code signs in", stillLogin && reached, `refused-and-stayed ${stillLogin}, then signed in ${reached}`);
});
for (const k of ["owner", "owner2", "support", "auditor"]) rec.check(`BR-04c-${k}`, `${k}: two-step screen then sign-in through the real UI`, stage[k].stage === "signed-in", `stage ${stage[k].stage}, path ${stage[k].url}`);

const tok = Object.fromEntries(Object.entries(ui).map(([k, s]) => [k, s.token]));
// Tenant facts via the owner's API session.
const tenantList = await adminApi(tok.owner, "GET", "/tenants");
const tenants = Array.isArray(tenantList.json) ? tenantList.json : tenantList.json.businesses || tenantList.json.restaurants || tenantList.json.tenants || [];
const nameOf = (id) => { const t = tenants.find((x) => x.id === id); return t ? (t.businessName || t.name) : ""; };
const statusOf = async (id) => { const l = await adminApi(tok.owner, "GET", "/tenants"); const a = Array.isArray(l.json) ? l.json : l.json.businesses || l.json.restaurants || l.json.tenants || []; return a.find((x) => x.id === id)?.status || "?"; };
const nameA = nameOf(tenantA.restaurantId), nameB = nameOf(tenantB.restaurantId);

// ---- BR-02/03 deployment identity and data origin
await guarded("BR-02", "frontend and backend deployment identities are recorded", async () => {
  const page = ui.owner.page;
  const fe = await page.evaluate(async () => { try { const r = await fetch("/version.json", { cache: "no-store" }); return await r.json(); } catch { return null; } });
  const be = await apiCall("GET", "/health");
  const feSha = String(fe?.commit || fe?.commitSha || fe?.sha || "").slice(0, 40);
  const beSha = String(be.json.deployment?.commitSha || "").slice(0, 40);
  rec.check("BR-02", "frontend and backend deployment identities are recorded", Boolean(feSha) && Boolean(beSha), `frontend ${feSha || "not reported"}; backend ${beSha || "not reported"} (${be.json.deployment?.serviceName}, ${be.json.deployment?.environment})`);
});
await guarded("BR-03", "all displayed data comes from the staging API and database", async () => {
  const hosts = [...ui.owner.hosts].filter((h) => !/vercel/.test(h));
  const prod = hosts.filter((h) => /(^|\.)loohar\.com$/.test(h) && h !== "staging.loohar.com" || /loohar-api\.onrender\.com/.test(h));
  const health = await ui.owner.page.evaluate(async () => { try { const r = await fetch("/health"); return await r.json(); } catch { return null; } });
  const staging = health?.deployment?.environment === "staging" && /staging/.test(health?.deployment?.serviceName || "");
  const slugs = tenants.filter((t) => /pilot-cert|staging-e2e/.test(t.slug || "")).length;
  rec.check("BR-03", "all displayed data comes from the staging API and database", prod.length === 0 && staging && slugs > 0, `page hosts [${hosts.join(", ")}]; production hosts requested ${prod.length}; /health via staging site reports ${health?.deployment?.serviceName}/${health?.deployment?.environment}; staging fixture tenants in list ${slugs}`);
});

// ---- BR-05 role permissions (UI and backend)
const permOf = {};
for (const k of ["owner", "support", "auditor"]) permOf[k] = (await adminApi(tok[k], "GET", "/me/permissions")).json;
await guarded("BR-05", "Platform Owner, Technical Support and Auditor have separate permissions", async () => {
  const has = (k, p) => (permOf[k].permissions || []).includes(p);
  const ok = permOf.owner.role === "PLATFORM_OWNER" && permOf.support.role === "TECHNICAL_SUPPORT" && permOf.auditor.role === "AUDITOR"
    && !has("support", "restaurants.delete") && !has("support", "admin.manage") && !has("auditor", "restaurants.suspend") && !has("auditor", "support.open") && (permOf.owner.permissions || []).length > (permOf.support.permissions || []).length && has("support", "support.open") && !has("auditor", "support.open") && has("auditor", "audit.read");
  rec.check("BR-05", "Platform Owner, Technical Support and Auditor have separate permissions", ok, `owner ${permOf.owner.permissions?.length}, support ${permOf.support.permissions?.length}, auditor ${permOf.auditor.permissions?.length} permissions`);
});
for (const k of ["owner", "support", "auditor"]) {
  await guarded(`BR-05-ui-${k}`, `${k}: Admin Center loads and shows the signed-in role`, async () => {
    const page = ui[k].page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3500);
    const t = await bodyText(page);
    rec.check(`BR-05-ui-${k}`, `${k}: Admin Center loads and shows the signed-in role`, /Loohar Admin Center/.test(t) && new RegExp(permOf[k].role.replace("_", " "), "i").test(t), `role label shown: ${new RegExp(permOf[k].role.replace("_", " "), "i").test(t)}`);
    await shot(rec, page, `admin-${k}-desktop`);
  });
}

// ---- BR-06 inventory, search, filter
await guarded("BR-06", "restaurant inventory, search and filtering work", async () => {
  const page = ui.owner.page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3500);
  const total = await page.locator("tbody tr").count();
  const search = page.getByPlaceholder("Search businesses");
  await search.fill(nameA); await page.waitForTimeout(1200);
  const rowsA = await page.locator("tbody tr").count(); const textA = await bodyText(page);
  await search.fill("zzz-no-such-business-zzz"); await page.waitForTimeout(1200);
  const rowsNone = await page.locator("tbody tr").count();
  await search.fill(""); await page.waitForTimeout(800);
  const select = page.locator("select").first(); const options = await select.locator("option").count();
  rec.check("BR-06", "restaurant inventory, search and filtering work", total > 1 && rowsA >= 1 && rowsA < total && textA.includes(nameA) && rowsNone <= 1 && options > 1, `rows ${total}; search for tenant A -> ${rowsA}; nonsense -> ${rowsNone}; type filter options ${options}`);
  await shot(rec, page, "inventory-owner");
});

// ---- BR-07 suspension and reactivation through the screen
async function rowAction(page, businessName, actionText) {
  await page.getByPlaceholder("Search businesses").fill(businessName); await page.waitForTimeout(1200);
  const row = page.locator("tbody tr", { hasText: businessName }).first();
  await row.locator("summary", { hasText: "Actions" }).click();
  await row.getByRole("button", { name: actionText }).click();
}
await guarded("BR-07", "an owner suspends and reactivates a restaurant from the Admin Center; the tenant is refused while suspended", async () => {
  const page = ui.owner.page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000);
  await rowAction(page, nameB, /^Suspend/); await page.waitForTimeout(3000);
  const afterSuspend = await statusOf(tenantB.restaurantId);
  const ownerLogin = await apiCall("POST", "/api/auth/login", { body: { email: tenantB.email, password: tenantB.password } });
  let refused = ownerLogin.status === 403;
  if (ownerLogin.json.mfaToken) { const v = await apiCall("POST", "/api/auth/mfa/verify", { body: { mfaToken: ownerLogin.json.mfaToken, code: await freshCode("tenant-b", tenantB.secret) } }); refused = v.status === 403 || (v.status === 200 && false); }
  await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000);
  await rowAction(page, nameB, /^Activate/); await page.waitForTimeout(3000);
  const afterActivate = await statusOf(tenantB.restaurantId);
  rec.check("BR-07", "an owner suspends and reactivates a restaurant from the Admin Center; the tenant is refused while suspended", afterSuspend === "SUSPENDED" && refused && afterActivate === "ACTIVE", `after Suspend ${afterSuspend}; tenant owner refused while suspended ${refused}; after Activate ${afterActivate}`);
  await shot(rec, page, "reactivated-owner");
});

// ---- BR-08 support and auditor cannot suspend (screen shows the refusal; state does not change; backend refuses directly)
for (const k of ["support", "auditor"]) {
  await guarded(`BR-08-${k}`, `${k}: Suspend from the screen is refused and nothing changes`, async () => {
    const page = ui[k].page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000);
    const before = await statusOf(tenantA.restaurantId);
    await rowAction(page, nameA, /^Suspend/); await page.waitForTimeout(2500);
    const after = await statusOf(tenantA.restaurantId);
    const direct = await adminApi(tok[k], "PATCH", `/tenants/${tenantA.restaurantId}/status`, { status: "SUSPENDED" });
    const shown = await bodyText(page);
    rec.check(`BR-08-${k}`, `${k}: Suspend from the screen is refused and nothing changes`, before === "ACTIVE" && after === "ACTIVE" && direct.status === 403, `status before/after ${before}/${after}; direct API ${direct.status} ${direct.code}; screen shows a message: ${/permission|not allowed|denied|forbidden|required/i.test(shown)}`);
    await shot(rec, page, `refused-${k}`);
  });
}

// ---- BR-09 support session: open, banner, end
await guarded("BR-09", "support session: opens with a reason, shows the banner, ends from the banner, token dies", async () => {
  // Ending or losing a support session signs the administrator out of that browser (by design), so each support-session scenario uses its own browser session.
  const s = await open("support-session"); await signInThroughUi(s, { ...A.support, label: "support", secret: K.support }); const page = s.page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000);
  s.dialogs.length = 0;
  await rowAction(page, nameA, /^Open support session/); await page.waitForTimeout(4500);
  const banner = page.getByText("End support session"); const visible = await banner.count() > 0;
  const text = await bodyText(page);
  if (visible) await shot(rec, page, "support-session-banner");
  const live = s.supportToken ? (await apiCall("GET", "/api/auth/me", { token: s.supportToken })).status : 0;
  if (visible) await banner.click(); await page.waitForTimeout(3000);
  const gone = (await page.getByText("End support session").count()) === 0;
  const dead = s.supportToken ? (await apiCall("GET", "/api/auth/me", { token: s.supportToken })).status : 0;
  const prompted = s.dialogs.some((d) => d.startsWith("prompt"));
  rec.check("BR-09", "support session: opens with a reason, shows the banner, ends from the banner, token dies", visible && prompted && live === 200 && gone && dead === 401, `reason prompt shown ${prompted}; banner shown ${visible}; session token ${live} then ${dead}; banner removed ${gone}; reason text visible in banner ${/Browser certification/.test(text)}`);
});
await guarded("BR-09b", "support session expires on its own in the browser (banner goes, token dies)", async () => {
  // Ending or losing a support session signs the administrator out of that browser (by design), so each support-session scenario uses its own browser session.
  const s = await open("support-session"); await signInThroughUi(s, { ...A.support, label: "support", secret: K.support }); const page = s.page; await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000);
  s.supportToken = ""; s.dialogs.length = 0;
  await rowAction(page, nameA, /^Open support session/); await page.waitForTimeout(4500);
  const opened = await page.getByText("End support session").count() > 0; const token = s.supportToken;
  const t0 = Date.now(); let deadAt = 0;
  while (token && Date.now() - t0 < 8 * 60 * 1000) { await sleep(10000); if ((await apiCall("GET", "/api/auth/me", { token })).status === 401) { deadAt = Date.now(); break; } }
  await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(4000);
  const bannerGone = await page.getByText("End support session").count() === 0;
  rec.check("BR-09b", "support session expires on its own in the browser (banner goes, token dies)", opened && Boolean(token) && deadAt > 0 && bannerGone, `opened ${opened}; session token refused after ${deadAt ? Math.round((deadAt - t0) / 1000) : "never"} s (limit 480 s); banner gone after reload ${bannerGone}`);
});

// ---- BR-10..12 screens that the Admin Center does not have yet
async function pageHas(page, path, pattern) { await page.goto(`${WEB}${path}`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(2500); const t = await bodyText(page); return pattern.test(t); }
// BR-10 and BR-12 run together after BR-11 (they need an owner session older than the 10 minute step-up window).
await guarded("BR-11", "approval: a requester cannot approve their own request (backend, using the signed-in browser session)", async () => {
  const targetId = (await apiCall("GET", "/api/auth/me", { token: tok.auditor })).json.user?.id;
  const req = await adminApi(tok.owner, "POST", "/approvals", { action: "admin.role.change", targetId, reason: "Browser certification: self approval check", detail: { role: "SECURITY_ADMIN" } });
  const id = req.json.approval?.id;
  if (!id) { rec.fail("BR-11", "approval: a requester cannot approve their own request", `could not create a request: ${req.status} ${req.code}`); return; }
  const self = await adminApi(tok.owner, "POST", `/approvals/${id}/approve`, {});
  const other = await adminApi(tok.support, "POST", `/approvals/${id}/approve`, {});
  rec.check("BR-11", "approval: a requester cannot approve their own request, and a role without admin.manage cannot approve (backend, signed-in browser sessions)", self.status === 403 && self.code === "APPROVAL_SELF_FORBIDDEN" && other.status === 403, `request ${req.status}; self-approve ${self.status} ${self.code}; support approve ${other.status} ${other.code}`);
});

// ---- BR-13 audit history
await guarded("BR-13a", "per-restaurant audit history opens, names the administrator, shows no secrets", async () => {
  for (const k of ["owner", "auditor"]) {
    const p = ui[k].page; await p.goto(`${WEB}/admin/business/${tenantA.restaurantId}/audit`, { waitUntil: "domcontentloaded" }); await p.waitForTimeout(3500);
    const t = await bodyText(p);
    const rows = (t.match(/\b(login|admin|device|support|order|tenant)\.[a-z_.]+/g) || []).length;
    rec.check(`BR-13a-${k}`, `${k}: per-restaurant audit history opens, has events, shows no secrets`, !/No audit events/.test(t) && rows > 0 && !/passwordHash|mfaSecret|refreshToken/i.test(t), `rows/items ${rows}; secrets visible ${/passwordHash|mfaSecret|refreshToken/i.test(t)}`);
    if (k === "owner") await shot(rec, p, "audit-owner");
  }
});
// BR-13b runs with the Security Center scenarios.

// ---- BR-14 devices


// ---- Security Center on hosted staging: BR-10 approvals, BR-12 step-up, BR-13b platform audit, BR-14 device fleet
const SEC = `${WEB}/admin/security`;
const waitMs = Math.max(0, 10.5 * 60 * 1000 - (Date.now() - signedInAt));
if (waitMs > 0) { console.log(`waiting ${Math.round(waitMs / 1000)} s so the owner sessions are older than the 10 minute step-up window`); await sleep(waitMs); }
const reasonText = `Browser certification approval check ${Date.now().toString(36)}`;
let auditorId = "";
await guarded("BR-10", "two-person approval centre: request, other administrator approves, requester cannot", async () => {
  auditorId = (await apiCall("GET", "/api/auth/me", { token: tok.auditor })).json.user?.id;
  const o = ui.owner.page; await o.goto(`${SEC}/approvals`, { waitUntil: "domcontentloaded" }); await o.waitForTimeout(3500);
  const present = await o.getByTestId("approvals-center").count() === 1;
  await o.getByLabel("Action").selectOption("admin.role.change"); await o.getByLabel(/Target/).fill(auditorId);
  await o.getByRole("form", { name: "Request an approval" }).getByLabel("Role", { exact: true }).selectOption("SECURITY_ADMIN"); await o.getByLabel(/Reason/).fill(reasonText);
  await o.getByRole("button", { name: "Request approval" }).click(); await o.waitForTimeout(3500);
  const sent = await o.getByText("A different administrator must approve it.").count() === 1;
  const myRow = o.locator("tr", { hasText: reasonText }).first();
  const selfBlocked = await myRow.getByRole("button", { name: "Approve" }).isDisabled();
  await shot(rec, o, "approvals-owner-requested");
  const aud = ui.auditor.page; await aud.goto(`${SEC}/approvals`, { waitUntil: "domcontentloaded" }); await aud.waitForTimeout(3500);
  const audNoForm = await aud.getByRole("button", { name: "Request approval" }).count() === 0;
  const audRowBtn = aud.locator("tr", { hasText: reasonText }).first().getByRole("button", { name: "Approve" });
  const audBlocked = await audRowBtn.isDisabled().catch(() => true);
  const o2 = ui.owner2.page; await o2.goto(`${SEC}/approvals`, { waitUntil: "domcontentloaded" }); await o2.waitForTimeout(3500);
  const row2 = o2.locator("tr", { hasText: reasonText }).first();
  const canApprove = await row2.getByRole("button", { name: "Approve" }).isEnabled();
  // BR-12: this session is older than the step-up window, so the first approval must ask for a fresh code.
  await row2.getByRole("button", { name: "Approve" }).click(); await o2.waitForTimeout(2500);
  const dialog = o2.getByTestId("step-up-dialog"); const asked = await dialog.count() === 1;
  await shot(rec, o2, "step-up-dialog");
  let wrongRefused = false, stillSignedIn = false, approved = false;
  if (asked) {
    await o2.getByLabel("Authenticator code").fill("000000"); await o2.getByRole("button", { name: "Confirm" }).click(); await o2.waitForTimeout(2500);
    wrongRefused = await o2.getByRole("alert").filter({ hasText: "not accepted" }).count() === 1;
    stillSignedIn = (await apiCall("GET", "/api/admin/me/permissions", { token: ui.owner2.token })).status === 200;
    await o2.getByLabel("Authenticator code").fill(await freshCode("owner2", K.owner2)); await o2.getByRole("button", { name: "Confirm" }).click(); await o2.waitForTimeout(4500);
    approved = await o2.getByText("Request approved.").count() === 1;
  }
  const list = await adminApi(tok.owner2, "GET", "/approvals"); const rec1 = (list.json.approvals || []).find((x) => x.reason === reasonText);
  rec.check("BR-10", "two-person approval centre: request, other administrator approves, requester cannot", present && sent && selfBlocked && audNoForm && audBlocked && canApprove && approved && rec1?.status === "APPROVED" && rec1?.decidedByUserId && rec1.decidedByUserId !== rec1.requestedByUserId, `screen ${present}; request sent ${sent}; requester's Approve disabled ${selfBlocked}; auditor has no request form ${audNoForm} and cannot approve ${audBlocked}; second owner can approve ${canApprove}; final status ${rec1?.status} decided by a different administrator ${Boolean(rec1?.decidedByUserId && rec1.decidedByUserId !== rec1.requestedByUserId)}`);
  rec.check("BR-12", "step-up: a fresh two-step code is requested; a wrong code is refused without ending the session; the action then completes", asked && wrongRefused && stillSignedIn && approved, `dialog shown ${asked}; wrong code refused on the dialog ${wrongRefused}; session still valid after the wrong code ${stillSignedIn}; correct code, then approval repeated and succeeded ${approved}`);
});
await guarded("BR-13b", "platform-wide audit history shows events with the administrator's identity; roles can read it", async () => {
  const res = {};
  for (const k of ["owner", "support", "auditor"]) {
    const p = ui[k].page; await p.goto(`${SEC}/audit`, { waitUntil: "domcontentloaded" }); await p.waitForTimeout(4000);
    const present = await p.getByTestId("audit-center").count() === 1; const rows = await p.locator("tbody tr").count();
    const text = await bodyText(p);
    res[k] = { present, rows, secrets: /passwordHash|mfaSecret|\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|\$2[aby]\$\d{2}\$/.test(text) };
    if (k === "owner") {
      await p.getByPlaceholder("Search audit history").fill("approval"); await p.waitForTimeout(800);
      const filtered = await p.locator("tbody tr").count(); res.owner.filtered = filtered; res.owner.named = /admin\.approval\.(requested|approved)/.test(await bodyText(p)) && /Staging auto-owner/.test(await bodyText(p));
      await shot(rec, p, "platform-audit-owner");
    }
  }
  rec.check("BR-13b", "platform-wide audit history shows events with the administrator's identity; roles can read it", Object.values(res).every((r) => r.present && r.rows > 0 && !r.secrets) && res.owner.filtered > 0 && res.owner.named, JSON.stringify(res));
});
await guarded("BR-14", "device fleet: inventory, filter, role-based revoke control, reason required", async () => {
  const o = ui.owner.page; await o.goto(`${SEC}/devices`, { waitUntil: "domcontentloaded" }); await o.waitForTimeout(4000);
  const present = await o.getByTestId("device-fleet").count() === 1; const rows = await o.locator("tbody tr").count();
  const apiN = ((await adminApi(tok.owner, "GET", "/devices")).json.devices || []).length;
  const secrets = /fingerprint|registrationHash|pinHash/i.test(await bodyText(o));
  await o.getByRole("button", { name: /^never seen:/ }).click(); await o.waitForTimeout(600); const filtered = await o.locator("tbody tr").count();
  await o.getByRole("button", { name: /^never seen:/ }).click(); await o.waitForTimeout(400);
  const revokeBtn = o.getByRole("button", { name: "Revoke" }).first(); const ownerHasRevoke = await revokeBtn.count() > 0;
  let reasonRequired = false;
  if (ownerHasRevoke) { await revokeBtn.click(); await o.getByRole("button", { name: "Confirm revoke" }).click(); await o.waitForTimeout(800); reasonRequired = await o.getByRole("alert").filter({ hasText: "10 to 300" }).count() === 1; }
  await shot(rec, o, "device-fleet-owner");
  const a = ui.auditor.page; await a.goto(`${SEC}/devices`, { waitUntil: "domcontentloaded" }); await a.waitForTimeout(4000);
  const audRows = await a.locator("tbody tr").count(); const audNoRevoke = await a.getByRole("button", { name: "Revoke" }).count() === 0;
  rec.check("BR-14", "device fleet: inventory, filter, role-based revoke control, reason required", present && rows === Math.min(apiN, rows) && rows > 0 && !secrets && ownerHasRevoke && reasonRequired && audRows > 0 && audNoRevoke, `screen ${present}; ${rows} devices shown, API lists ${apiN}; no hash fields on screen ${!secrets}; never-seen filter -> ${filtered}; owner has Revoke ${ownerHasRevoke} and it asks for a reason ${reasonRequired}; auditor sees ${audRows} devices and no Revoke ${audNoRevoke}. A revocation is not executed here: it would disable a real staging device; execution is certified at the API (FU-22..26)`);
});

// ---- BR-15 tenant isolation in the browser
await guarded("BR-15", "a restaurant owner signed in on screen cannot open another restaurant", async () => {
  const s = await open("tenant-a");
  const r = await signInThroughUi(s, { email: tenantA.email, password: tenantA.password, secret: tenantA.secret, label: "tenant-a" });
  const own = await apiCall("GET", `/api/restaurants/${tenantA.restaurantId}/employees`, { token: s.token });
  const other = await apiCall("GET", `/api/restaurants/${tenantB.restaurantId}/employees`, { token: s.token });
  const adminApiTry = await apiCall("GET", "/api/admin/tenants", { token: s.token });
  await s.page.goto(`${WEB}/restaurant/${tenantB.slug}`, { waitUntil: "domcontentloaded" }); await s.page.waitForTimeout(3500);
  const t = await bodyText(s.page);
  const leaked = nameB && t.includes(nameB) && /orders|menu|reports/i.test(t) && !/sign in|denied|not found|no access|not allowed/i.test(t);
  rec.check("BR-15", "a restaurant owner signed in on screen cannot open another restaurant", r.stage === "signed-in" && own.status === 200 && [403, 404].includes(other.status) && adminApiTry.status === 403 && !leaked, `sign-in ${r.stage}; own ${own.status}; other restaurant API ${other.status}; platform admin API ${adminApiTry.status}; other restaurant page leaks its data ${Boolean(leaked)}`);
  await shot(rec, s.page, "tenant-isolation-other-restaurant");
});

// ---- BR-21 staging banner on the hosted site: every authenticated page checked shows it, unobstructed
await guarded("BR-21", "the STAGING ENVIRONMENT - TEST DATA ONLY banner shows on authenticated administrator and restaurant pages without covering the header", async () => {
  const text = "STAGING ENVIRONMENT — TEST DATA ONLY";
  const pages = [];
  const check = async (page, path, who) => {
    await page.goto(`${WEB}${path}`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3500);
    const banner = page.getByTestId("staging-banner"); const shown = await banner.count() === 1;
    const exact = shown && (await banner.innerText()).trim() === text;
    const geo = await page.evaluate(() => { const b = document.querySelector("[data-testid=staging-banner]"); if (!b) return null; const br = b.getBoundingClientRect(); const els = [...document.querySelectorAll("header, nav, [class*=topbar], [class*=app-header]")].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 200 && r.height > 20 && r.top < 200); return { top: br.top, bottom: br.bottom, overlaps: els.some((r) => r.top < br.bottom - 1 && r.bottom > br.top + 1 && r.top >= 0 && r.top < br.bottom - 1) }; });
    pages.push({ who, path: path.replace(/[0-9a-f]{20,}/g, ":id"), shown, exact, covers: Boolean(geo?.overlaps) });
  };
  for (const [k, path] of [["owner", "/admin"], ["owner", "/admin/security/approvals"], ["owner", "/admin/security/devices"], ["owner", "/admin/security/audit"], ["owner", `/admin/business/${tenantA.restaurantId}/audit`], ["owner", "/admin/financials"], ["support", "/admin"], ["auditor", "/admin/security/audit"]]) await check(ui[k].page, path, k);
  const ts = await open("tenant-banner"); await signInThroughUi(ts, { email: tenantA.email, password: tenantA.password, secret: tenantA.secret, label: "tenant-a" });
  for (const path of ["/restaurant", "/restaurant/dashboard", "/pos"]) await check(ts.page, path, "restaurant owner");
  await shot(rec, ui.owner.page, "banner-admin"); await shot(rec, ts.page, "banner-restaurant");
  const allShown = pages.every((p) => p.shown && p.exact && !p.covers);
  rec.check("BR-21", "the STAGING ENVIRONMENT - TEST DATA ONLY banner shows on authenticated administrator and restaurant pages without covering the header", allShown, `${pages.length} authenticated pages: ${pages.filter((p) => p.shown && p.exact && !p.covers).length} show the exact banner text with no header overlap; ${JSON.stringify(pages.filter((p) => !(p.shown && p.exact && !p.covers)))}`);
});

// ---- BR-16 direct URLs and BR-17 direct API
await guarded("BR-16", "direct URLs: visitors and wrong roles do not get administrator screens", async () => {
  const anon = await open("anonymous"); await anon.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await anon.page.waitForTimeout(3000);
  const anonT = await bodyText(anon.page); const anonOk = !/FOOD BUSINESSES|Loohar Admin Center/.test(anonT);
  const tenant = sessions.find((x) => x.label === "tenant-a"); await tenant.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await tenant.page.waitForTimeout(3000);
  const tenantT = await bodyText(tenant.page); const tenantOk = !/FOOD BUSINESSES|Loohar Admin Center/.test(tenantT);
  rec.check("BR-16", "direct URLs: visitors and restaurant owners do not get the Admin Center", anonOk && tenantOk, `visitor sees admin content ${!anonOk}; restaurant owner sees admin content ${!tenantOk ? false : true} (inverse shown: owner blocked ${tenantOk})`);
});
await guarded("BR-17", "direct API bypass: roles and visitors are refused by the backend", async () => {
  const tenant = sessions.find((x) => x.label === "tenant-a");
  const checks = [
    ["visitor, no token", await apiCall("GET", "/api/admin/tenants"), [401]],
    ["restaurant owner token on admin API", await apiCall("GET", "/api/admin/tenants", { token: tenant.token }), [403]],
    ["support deletes a restaurant", await adminApi(tok.support, "PATCH", `/tenants/${tenantA.restaurantId}/status`, { status: "DELETED" }), [403]],
    ["auditor creates an administrator", await adminApi(tok.auditor, "POST", "/admins", { email: "x@example.test", role: "AUDITOR" }), [403, 404]],
    ["auditor opens a support session", await adminApi(tok.auditor, "POST", `/restaurants/${tenantA.restaurantId}/support-sessions`, { reason: "should be refused for auditors" }), [403]],
    ["forged token", await apiCall("GET", "/api/admin/me/permissions", { token: "eyJhbGciOiJIUzI1NiJ9.e30.invalid" }), [401]]
  ];
  const bad = checks.filter(([, r, ok]) => !ok.includes(r.status));
  rec.check("BR-17", "direct API bypass: roles and visitors are refused by the backend", bad.length === 0, checks.map(([n, r]) => `${n}: ${r.status}`).join("; "));
});

// ---- BR-18 logout and revocation (uses the temporary browser auditor; it is disabled here on purpose)
await guarded("BR-18a", "logout ends the session on screen and on the server", async () => {
  const s = ui.auditor, page = s.page; const old = s.token;
  await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(2500);
  await page.getByRole("button", { name: /^logout$/i }).click(); await page.waitForTimeout(3000);
  const onLogin = new URL(page.url()).pathname.startsWith("/login") || /Login/.test(await bodyText(page));
  const serverSide = (await apiCall("GET", "/api/admin/me/permissions", { token: old })).status;
  await page.goBack().catch(() => {}); await page.waitForTimeout(2500);
  const afterBack = await bodyText(page);
  rec.check("BR-18a", "logout ends the session on screen and on the server", [401, 403].includes(serverSide) && !/FOOD BUSINESSES|Loohar Admin Center/.test(await bodyText(page).catch(() => "")) && !/FOOD BUSINESSES|Loohar Admin Center/.test(afterBack), `landing page after logout is the sign-in screen: ${onLogin}; old token now ${serverSide}; admin visible after Back ${/FOOD BUSINESSES/.test(afterBack)}`);
});
if (stable) rec.skip("BR-18b", "revoking an administrator ends their open browser session", "single-use account already disabled by an earlier run; its result is recorded there");
else await guarded("BR-18b", "revoking an administrator ends their open browser session", async () => {
  const s = await open("auditor-revoke");
  const r = await signInThroughUi(s, { ...A.auditor, label: "auditor", secret: K.auditor });
  await s.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await s.page.waitForTimeout(2500);
  const before = /FOOD BUSINESSES|Loohar Admin Center/.test(await bodyText(s.page));
  const me = await adminApi(s.token, "GET", "/me/permissions"); const id = (await apiCall("GET", "/api/auth/me", { token: s.token })).json.user?.id;
  const stepped = await stepUp(tok.owner2, "owner2", K.owner2);
  const disable = await adminApi(tok.owner2, "PATCH", `/users/${id}/status`, { status: "DISABLED" });
  const token = s.token; const apiAfter = (await adminApi(token, "GET", "/me/permissions")).status;
  await s.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await s.page.waitForTimeout(3500);
  const after = /FOOD BUSINESSES/.test(await bodyText(s.page));
  const relogin = await apiCall("POST", "/api/auth/login", { body: A.auditor });
  rec.check("BR-18b", "revoking an administrator ends their open browser session", r.stage === "signed-in" && before && stepped && disable.status === 200 && [401, 403].includes(apiAfter) && !after && relogin.status === 403, `signed in ${before}; owner step-up ${stepped}; disable ${disable.status}; their token then ${apiAfter}; screen still shows admin data ${after}; new sign-in ${relogin.status}`);
});
const expiryFile = arg("expiry-file"), expiryAt = arg("expiry-at");
if (!expiryFile || !expiryAt) rec.unverified("BR-18c", "access-token expiry (15 minutes) and administrator account expiry observed in the browser", "not run: needs --expiry-file and --expiry-at (see STAGING_EXPIRY_ACCOUNTS.sql, account exp-ui)");
else await guarded("BR-18c", "access-token expiry (15 minutes) and administrator account expiry observed in the browser", async () => {
  const acct = readBlocks(expiryFile, "exp-")["exp-ui"]; if (!acct) throw new Error("exp-ui account missing");
  const secret = await (async () => { const login = await apiCall("POST", "/api/auth/login", { body: acct }); const limited = login.json.accessToken || login.json.token; const st = await apiCall("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} }); const sec = st.json.enrollment?.secret; const done = await apiCall("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: codeNow(sec), currentPassword: acct.password } }); if (done.status !== 200) throw new Error(`enrolment ${done.status}`); return sec; })();
  const s = await open("expiry"); const r = await signInThroughUi(s, { ...acct, label: "exp-ui", secret });
  const signedAtMs = Date.now(); const firstToken = s.token; const expiresMs = new Date(expiryAt.endsWith("Z") ? expiryAt : `${expiryAt}Z`).getTime();
  const showsAdmin = async () => /Loohar Admin Center|FOOD BUSINESSES/.test(await bodyText(s.page));
  const start = r.stage === "signed-in" && await showsAdmin();
  // Phase 1: past the 15 minute access token life the screen must keep working by refreshing silently.
  const t1 = signedAtMs + 16.5 * 60 * 1000; if (Date.now() < t1) await sleep(t1 - Date.now());
  const oldTokenStatus = (await apiCall("GET", "/api/admin/me/permissions", { token: firstToken })).status;
  await s.page.getByRole("button", { name: /^refresh$/i }).first().click().catch(() => {}); await s.page.waitForTimeout(5000);
  const stillWorks = await showsAdmin(); const rotated = Boolean(s.token) && s.token !== firstToken;
  const liveToken = s.token; const liveStatus = (await apiCall("GET", "/api/admin/me/permissions", { token: liveToken })).status;
  // Phase 2: after the account's expiry the same open screen must lose access.
  const t2 = expiresMs + 20 * 1000; if (Date.now() < t2) await sleep(t2 - Date.now());
  await s.page.getByRole("button", { name: /^refresh$/i }).first().click().catch(() => {}); await s.page.waitForTimeout(6000);
  await s.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }).catch(() => {}); await s.page.waitForTimeout(4000);
  const afterApi = (await apiCall("GET", "/api/admin/me/permissions", { token: s.token || liveToken })).status;
  const afterUi = await showsAdmin();
  const relogin = await apiCall("POST", "/api/auth/login", { body: acct });
  rec.check("BR-18c", "access-token expiry (15 minutes) and administrator account expiry observed in the browser", start && oldTokenStatus === 401 && stillWorks && rotated && liveStatus === 200 && [401, 403].includes(afterApi) && !afterUi && relogin.status === 403, `signed in ${start}; after 16.5 min the original access token is refused (${oldTokenStatus}) yet the screen still works through a silent refresh (${stillWorks}, new token ${rotated}, valid ${liveStatus}); after account expiry the API refuses (${afterApi}), the screen no longer shows admin data (${!afterUi}) and sign-in is refused (${relogin.status})`);
});

// ---- BR-19 responsive layouts
for (const [name, vp] of Object.entries(VIEWPORTS)) {
  await guarded(`BR-19-${name}`, `${name} layout: Admin Center fits the screen`, async () => {
    const page = ui.owner.page; await page.setViewportSize(vp); await page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3500);
    const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    const logout = await page.getByRole("button", { name: /^logout$/i }).isVisible().catch(() => false);
    const menuOrNav = (await page.getByText("Dashboard").count()) > 0;
    rec.check(`BR-19-${name}`, `${name} layout (${vp.width}x${vp.height}): Admin Center fits the screen`, m.sw <= m.cw + 1 && menuOrNav, `scrollWidth ${m.sw} vs ${m.cw}; logout button visible ${logout}`);
    await shot(rec, page, `responsive-${name}`);
  });
}

// ---- BR-20 console and network health across every session (expected 401/403 from negative tests are listed, not hidden)
await guarded("BR-20", "no page errors or server errors across all sessions", async () => {
  const errs = sessions.flatMap((s) => s.consoleErrors.filter((e) => !/status of 40[13]|Failed to load resource: the server responded with a status of 40[134]/.test(e)));
  const serverErrors = sessions.flatMap((s) => s.badResponses.filter((r) => /^5\d\d /.test(r)));
  const failed = sessions.flatMap((s) => s.failed).filter((f) => !/ERR_ABORTED/.test(f));
  const expected = sessions.flatMap((s) => s.badResponses.filter((r) => /^40[134] /.test(r))).length;
  rec.check("BR-20", "no page errors, 5xx responses or failed requests across all browser sessions", errs.length === 0 && serverErrors.length === 0 && failed.length === 0, `unexpected console errors ${errs.length}; 5xx ${serverErrors.length}; failed requests ${failed.length}; expected 401/403/404 responses (negative tests) ${expected}${errs[0] ? `; first: ${errs[0].slice(0, 100)}` : ""}`);
});

await browser.close();
const file = rec.write({ target: WEB, backend: (await apiCall("GET", "/health")).json.deployment?.commitSha || "" });
const c = rec.counts();
console.log(`\n${rec.rows.length} scenarios: ${c.PASS} passed, ${c.FAIL} failed, ${c.SKIP} skipped, ${c.UNVERIFIED} unverified\nsanitized evidence: ${file}`);
process.exit(c.FAIL ? 1 : 0);
