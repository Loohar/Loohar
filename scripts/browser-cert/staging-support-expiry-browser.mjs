// BR-09b through the real browser on hosted staging, with the genuine 30 minute support session (nothing shortened, no control weakened):
// a Technical Support administrator opens a support session from the Admin Center, the session works on the tenant's data, and when its
// own expiry time passes the same browser must lose the tenant access and leave the privileged support context.
//   node scripts/browser-cert/staging-support-expiry-browser.mjs --browser <staging-browser-RUN.txt> --tenant <staging-e2e owner file>
// Uses its own tenant so it cannot disturb other scenarios. Sanitized evidence only. Staging only.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright";
import { WEB, Recorder, apiCall, arg, bodyText, codeNow, freshCode, openSession, readBlocks, readKeys, readOwner, saveKeys, shot, signInThroughUi, sleep } from "./lib.mjs";
const share = readFileSync(arg("share-file", `${homedir()}/.loohar/staging-accounts/vercel-share-link.txt`), "utf8").trim();
const browserFile = arg("browser"), tenantFile = arg("tenant"), adminsFile = arg("admins");
if ((!browserFile && !adminsFile) || !tenantFile) { console.error("usage: (--browser F | --admins F) --tenant F"); process.exit(2); }
// --admins uses the Technical Support account from the owners file (so it can run beside the main browser suite, which uses the browser support account).
const rec = new Recorder(arg("out", `${homedir()}/Documents/Loohar/Evidence/super-admin-certification-2026-12-03/browser`));
const sourceFile = adminsFile || browserFile; const keyFile = sourceFile.replace(".txt", "-mfa.txt"); const keys = readKeys(keyFile);
const acct = readBlocks(sourceFile, "auto-")[adminsFile ? "auto-support" : "auto-browser-support"]; const tenant = readOwner(tenantFile);
const browser = await chromium.launch({ channel: "chrome" });
const ID = "BR-09b", NAME = "support session expires on its own in the browser at its real 30 minute limit (tenant access refused, privileged context left)";
try {
  if (!keys.support) {   // enrol through the normal API (never bypassed); keys are re-read just before saving so other runs' keys are kept
    const login = await apiCall("POST", "/api/auth/login", { body: acct }); const limited = login.json.accessToken || login.json.token;
    const st = await apiCall("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} }); const sec = st.json.enrollment?.secret;
    const done = await apiCall("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: codeNow(sec), currentPassword: acct.password } });
    if (done.status !== 200) throw new Error(`enrolment ${done.status}`);
    const latest = readKeys(keyFile); latest.support = sec; saveKeys(keyFile, latest); keys.support = sec; await sleep(31000);
  }
  const s = await openSession(browser, { share, label: "support-expiry" });
  await signInThroughUi(s, { ...acct, label: "support", secret: keys.support });
  const adminToken = s.token;
  const tenants = (await apiCall("GET", "/api/admin/tenants", { token: adminToken })).json; const list = Array.isArray(tenants) ? tenants : tenants.businesses || tenants.restaurants || tenants.tenants || [];
  const found = list.find((x) => x.id === tenant.restaurantId); const name = found?.businessName || found?.name; if (!name) throw new Error("test tenant not visible to support");
  await s.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }); await s.page.waitForTimeout(3000);
  await s.page.getByPlaceholder("Search businesses").fill(name); await s.page.waitForTimeout(1200);
  const row = s.page.locator("tbody tr", { hasText: name }).first();
  await row.locator("summary", { hasText: "Actions" }).click(); await row.getByRole("button", { name: /^Open support session/ }).click(); await s.page.waitForTimeout(5000);
  const opened = (await s.page.getByText("End support session").count()) > 0; const token = s.supportToken || "";
  // The session's own expiry time as the API reports it (the DB clock is authoritative); the request used the default length, 30 minutes.
  const sessions = (await apiCall("GET", `/api/admin/support-sessions?restaurantId=${tenant.restaurantId}`, { token: adminToken })).json.supportSessions || [];
  const live = sessions.find((x) => !x.endedAt) || sessions[0]; const startedMs = new Date(live?.startedAt).getTime(), expiresMs = new Date(live?.expiresAt).getTime();
  const lengthMin = Math.round((expiresMs - startedMs) / 60000);
  const tenantProbe = (t) => apiCall("GET", `/api/restaurants/${tenant.restaurantId}/dashboard`, { token: t }).then((r) => r.status);
  const before = token ? await tenantProbe(token) : 0; await shot(rec, s.page, "support-expiry-before");
  console.log(`support session open; length ${lengthMin} min; waiting for expiry`);
  let refusedAt = 0; while (Date.now() < expiresMs + 6 * 60 * 1000) { if (Date.now() >= expiresMs - 5000 && token && (await tenantProbe(token)) === 401) { refusedAt = Date.now(); break; } await sleep(Date.now() < expiresMs - 60000 ? 30000 : 3000); }
  const afterMs = refusedAt ? Math.round((refusedAt - expiresMs) / 1000) : null;
  // The open screen: interact so it notices, then reload; it must no longer be in the support context.
  await s.page.getByRole("button", { name: /^refresh$/i }).first().click().catch(() => {}); await s.page.waitForTimeout(6000);
  await s.page.goto(`${WEB}/admin`, { waitUntil: "domcontentloaded" }).catch(() => {}); await s.page.waitForTimeout(4000);
  const bannerGone = (await s.page.getByText("End support session").count()) === 0; const path = new URL(s.page.url()).pathname; const body = await bodyText(s.page);
  const tenantAfter = token ? await tenantProbe(token) : 0; const adminTokenAfter = (await apiCall("GET", "/api/admin/me/permissions", { token: s.token || adminToken })).status;
  await shot(rec, s.page, "support-expiry-after");
  rec.check(ID, NAME, opened && Boolean(token) && lengthMin === 30 && before === 200 && refusedAt > 0 && tenantAfter === 401 && bannerGone,
    `opened ${opened}; session length ${lengthMin} min; tenant data ${before} while active, ${tenantAfter} after; token refused ${afterMs === null ? "never" : `${afterMs} s after the stated expiry`}; support banner gone ${bannerGone}; browser now at ${path} (${/Login|Sign in/i.test(body) ? "sign-in screen" : "admin screen"}); administrator token afterwards ${adminTokenAfter}`);
} catch (e) { rec.fail(ID, NAME, `exception: ${String(e.message).split("\n")[0].slice(0, 200)}`); }
await browser.close();
const file = rec.write({ target: WEB }); const c = rec.counts();
console.log(`BR-09b: ${c.PASS} passed, ${c.FAIL} failed; evidence ${file}`);
console.log(rec.rows.map((r) => `${r.status} ${r.id} ${r.evidence || ""}`).join("\n").slice(0, 1200));
process.exit(c.FAIL ? 1 : 0);
