// BR-18c through the real browser on hosted staging: a short-lived administrator is signed in on screen, the access token passes its 15 minute life
// (the screen must keep working through a silent refresh), then the account expires (the same open screen must lose access).
//   node scripts/browser-cert/staging-expiry-browser.mjs --expiry-file <exp-ui credentials> --expiry-at <accessExpiresAt UTC from the database>
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright";
import { WEB, Recorder, apiCall, arg, bodyText, codeNow, openSession, readBlocks, signInThroughUi, sleep } from "./lib.mjs";
const share = readFileSync(arg("share-file", `${homedir()}/.loohar/staging-accounts/vercel-share-link.txt`), "utf8").trim();
const expiryFile = arg("expiry-file"), expiryAt = arg("expiry-at");
if (!expiryFile || !expiryAt) { console.error("usage: --expiry-file F --expiry-at ISO"); process.exit(2); }
const rec = new Recorder(arg("out", `${homedir()}/Documents/Loohar/Evidence/super-admin-certification-2026-12-03/browser`));
const browser = await chromium.launch({ channel: "chrome" });
const open = async (label) => openSession(browser, { share, label });
const guarded = async (id, name, fn) => { try { await fn(); } catch (e) { rec.fail(id, name, `exception: ${String(e.message).split("\n")[0].slice(0, 160)}`); } };
await guarded("BR-18c", "access-token expiry (15 minutes) and administrator account expiry observed in the browser", async () => {

  const acct = readBlocks(expiryFile, "exp-")["exp-ui"]; if (!acct) throw new Error("exp-ui account missing");
  const secret = await (async () => { const login = await apiCall("POST", "/api/auth/login", { body: acct }); const limited = login.json.accessToken || login.json.token; const st = await apiCall("POST", "/api/auth/mfa/enroll/start", { token: limited, body: {} }); const sec = st.json.enrollment?.secret; const done = await apiCall("POST", "/api/auth/mfa/enroll/confirm", { token: limited, body: { code: codeNow(sec), currentPassword: acct.password } }); if (done.status !== 200) throw new Error(`enrolment ${done.status}`); await sleep(31000); return sec; })();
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
await browser.close();
const file = rec.write({ target: WEB });
const c = rec.counts();
console.log(`BR-18c: ${c.PASS} passed, ${c.FAIL} failed; evidence ${file}`);
console.log(rec.rows.map((r) => `${r.status} ${r.id} ${r.evidence || r.detail || ""}`).join("\n").slice(0, 1200));
process.exit(c.FAIL ? 1 : 0);
