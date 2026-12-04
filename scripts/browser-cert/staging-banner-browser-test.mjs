// Verifies the STAGING banner in a real browser WITHOUT touching any live site: every request to https://<host>/ is answered from a local
// build (dist) by the browser itself, and every API call is answered with a 503. Nothing reaches production or staging.
//   node scripts/browser-cert/staging-banner-browser-test.mjs --dist-on <build made with VITE_STAGING_BANNER=true> --dist-off <build made without it> [--out dir]
import { createReadStream, existsSync, readFileSync, statSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const arg = (n, d = "") => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const distOn = arg("dist-on"), distOff = arg("dist-off"), out = arg("out", "/tmp/banner-shots");
if (!distOn || !distOff) { console.error("usage: --dist-on D --dist-off D"); process.exit(2); }
mkdirSync(out, { recursive: true });
const TEXT = "STAGING ENVIRONMENT — TEST DATA ONLY";
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".txt": "text/plain" };
const VIEWPORTS = { desktop: { width: 1366, height: 900 }, tablet: { width: 820, height: 1180 }, mobile: { width: 390, height: 844 } };
const HOSTS = [
  { host: "staging.loohar.com", expectOn: true }, { host: "localhost", expectOn: true },
  { host: "loohar.com", expectOn: false }, { host: "www.loohar.com", expectOn: false }, { host: "app.loohar.com", expectOn: false }, { host: "admin.loohar.com", expectOn: false },
  { host: "driver.loohar.com", expectOn: false }, { host: "demo-restaurant.loohar.com", expectOn: false }, { host: "evil.staging.loohar.com", expectOn: false }
];
const PAGES = ["/", "/login", "/pos", "/restaurant/login", "/admin"];
const results = [];
const record = (ok, name, ev) => { results.push({ ok, name, ev }); console.log(`${ok ? "PASS" : "FAIL"} ${name}  (${ev})`); };

function serve(dist, url) {
  const path = decodeURIComponent(url.pathname);
  let file = join(dist, path);
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, "index.html"); // single-page app fallback
  return { body: readFileSync(file), type: types[extname(file)] || "application/octet-stream" };
}
async function visit(browser, { dist, host, path, viewport }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  let leaked = 0;
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.host === host || (host === "localhost" && u.hostname === "localhost")) {
      if (u.pathname.startsWith("/api/") || u.pathname === "/health") return route.fulfill({ status: 503, contentType: "application/json", body: "{\"code\":\"OFFLINE_TEST\"}" });
      const f = serve(dist, u); return route.fulfill({ status: 200, contentType: f.type, body: f.body });
    }
    leaked += 1; return route.abort();   // nothing leaves the sandbox
  });
  await page.goto(`https://${host}${path}`, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForTimeout(1800);
  const banner = page.locator("[data-testid=staging-banner]");
  const present = (await banner.count()) > 0;
  const info = present ? await banner.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, h: r.height, w: r.width, vw: window.innerWidth, text: el.textContent }; }) : null;
  const overlap = await page.evaluate((limit) => [...document.querySelectorAll("a[href],button,input,select,textarea,[role=button]")].filter((e) => {
    if (e.closest("[data-testid=staging-banner]")) return false; const s = getComputedStyle(e); if (s.visibility === "hidden" || s.display === "none") return false;
    const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < limit && r.bottom > 0;
  }).length, 28);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const padTop = await page.evaluate(() => getComputedStyle(document.body).paddingTop);
  return { context, page, present, info, overlap, overflow, padTop, leaked };
}

const browser = await chromium.launch({ channel: "chrome" });
for (const { host, expectOn } of HOSTS) {
  // Build WITH the flag: only the staging host (and localhost) may show it.
  for (const path of ["/", "/admin"]) {
    const v = await visit(browser, { dist: distOn, host, path, viewport: VIEWPORTS.desktop });
    record(v.present === expectOn, `flag on, host ${host}, ${path}: banner ${expectOn ? "shown" : "absent"}`, `present ${v.present}; requests to other hosts aborted by the sandbox (never sent): ${v.leaked}`);
    await v.context.close();
  }
  // Build WITHOUT the flag: never shown anywhere.
  const off = await visit(browser, { dist: distOff, host, path: "/", viewport: VIEWPORTS.desktop });
  record(!off.present, `flag off, host ${host}: banner absent`, `present ${off.present}`);
  await off.context.close();
}
for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
  for (const path of PAGES) {
    const on = await visit(browser, { dist: distOn, host: "staging.loohar.com", path, viewport });
    const wording = on.info?.text === TEXT;
    const geometry = on.info && on.info.top === 0 && on.info.h <= 28 && Math.abs(on.info.w - on.info.vw) <= 1;
    const off = await visit(browser, { dist: distOff, host: "staging.loohar.com", path, viewport });
    const extra = on.overflow - off.overflow;
    record(on.present && wording && geometry && on.overlap === 0 && extra <= 0, `staging host, ${vpName}, ${path}: banner exact, at the top, full width, covers no control, adds no sideways scroll`,
      `text ok ${wording}; top ${on.info?.top}, height ${on.info?.h}; controls under the banner ${on.overlap} (without banner ${off.overlap}); extra overflow ${extra}px; body padding ${on.padTop}`);
    if (path === "/login" || path === "/pos") await on.page.screenshot({ path: join(out, `banner-${vpName}-${path.replace(/\W/g, "") || "home"}.png`) });
    await on.context.close(); await off.context.close();
  }
}
await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed (${results.length} checks); screenshots in ${out}`);
process.exit(failed ? 1 : 0);
