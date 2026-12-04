// Read-only probes of the hosted STAGING site and API: response security headers, search-engine exclusion and deployment identity.
// Sanitized output only. The Vercel access link is used to pass the protection page and is never printed or stored.
//   node scripts/browser-cert/staging-isolation-probe.mjs
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright";
import { API, WEB, Recorder, apiCall, arg, openSession } from "./lib.mjs";
const share = readFileSync(arg("share-file", `${homedir()}/.loohar/staging-accounts/vercel-share-link.txt`), "utf8").trim();
const rec = new Recorder(arg("out", `${homedir()}/Documents/Loohar/Evidence/super-admin-certification-2026-12-03/browser`));
const browser = await chromium.launch({ channel: "chrome" });
const s = await openSession(browser, { share, label: "isolation" });
const get = async (path, follow = false) => { const r = await s.context.request.get(`${WEB}${path}`, follow ? {} : { maxRedirects: 0 }); return { status: r.status(), headers: r.headers(), body: (await r.text()).slice(0, 4000) }; };
const home = await get("/"); const robots = await get("/robots.txt", true); const sitemap = await get("/sitemap.xml");
const h = home.headers;
rec.check("ISO-01", "staging web asks search engines not to index (robots.txt disallows everything; no sitemap of tenants)", /^Disallow:\s*\/\s*$/im.test(robots.body) && !/^Allow:\s*\/\s*$/im.test(robots.body) && (sitemap.status === 404 || !/<loc>/i.test(sitemap.body) || /robots-staging|noindex/i.test(JSON.stringify(sitemap.headers))), `robots ${robots.status} (${(robots.body.match(/^Disallow:[^\n]*/im) || ["none"])[0].trim()}); sitemap ${sitemap.status}${/<loc>/i.test(sitemap.body) ? " WITH URLS" : ""}`);
rec.check("ISO-02", "staging web sends a noindex signal (X-Robots-Tag or meta robots)", /noindex/i.test(h["x-robots-tag"] || "") || /<meta[^>]+name=["']robots["'][^>]+noindex/i.test(home.body), `x-robots-tag: ${h["x-robots-tag"] || "absent"}; meta noindex ${/noindex/i.test(home.body)}`);
rec.check("ISO-03", "staging web sends clickjacking and content-type protections", Boolean(h["x-frame-options"] || /frame-ancestors/i.test(h["content-security-policy"] || "")) && /nosniff/i.test(h["x-content-type-options"] || ""), `x-frame-options: ${h["x-frame-options"] || "absent"}; x-content-type-options: ${h["x-content-type-options"] || "absent"}; frame-ancestors in CSP ${/frame-ancestors/i.test(h["content-security-policy"] || "")}`);
const csp = h["content-security-policy"] || "";
rec.check("ISO-04", "staging web sends a Content-Security-Policy that restricts scripts (default-src or script-src), without unsafe-eval or production hosts", /(default-src|script-src)/i.test(csp) && !/unsafe-eval/i.test(csp) && !/(^|[\s'"/])(app|admin)\.loohar\.com|loohar-api\.onrender\.com/i.test(csp), csp ? `CSP present (${csp.split(";").length} directives); unsafe-eval ${/unsafe-eval/i.test(csp)}; production hosts ${/(app|admin)\.loohar\.com|loohar-api\.onrender\.com/i.test(csp)}` : "no Content-Security-Policy header on the staging web");
rec.check("ISO-05", "transport security header on staging web", /max-age=\d{6,}/i.test(h["strict-transport-security"] || ""), `strict-transport-security: ${h["strict-transport-security"] || "absent"}`);
const health = await apiCall("GET", "/health");
rec.check("ISO-06", "staging API identifies itself as staging with a healthy schema", health.json.deployment?.environment === "staging" && health.json.deployment?.serviceName === "loohar-api-staging" && health.json.schema?.ok === true, `service ${health.json.deployment?.serviceName}; environment ${health.json.deployment?.environment}; commit ${health.json.deployment?.commitSha}; schema ok ${health.json.schema?.ok}`);
const ar = await fetch(`${API}/health`); const ah = Object.fromEntries(ar.headers);
rec.check("ISO-07", "staging API does not advertise its framework and sets nosniff", !ah["x-powered-by"] && /nosniff/i.test(ah["x-content-type-options"] || ""), `x-powered-by: ${ah["x-powered-by"] || "absent"}; x-content-type-options: ${ah["x-content-type-options"] || "absent"}`);
const prod = await fetch("https://loohar-api.onrender.com/version").then((r) => r.json()).catch(() => ({}));
rec.check("ISO-08", "production is a different service at a different commit than staging", prod.environment !== "staging" && prod.commitSha && prod.commitSha !== health.json.deployment?.commitSha, `production commit ${String(prod.commitSha || "").slice(0, 12)}; staging commit ${String(health.json.deployment?.commitSha || "").slice(0, 12)}`);
await browser.close();
const file = rec.write({ target: WEB });
for (const r of rec.rows) console.log(`${r.status} ${r.id} ${r.name} (${r.evidence || r.ev || ""})`.slice(0, 420));
console.log(file); process.exit(rec.counts().FAIL ? 1 : 0);
