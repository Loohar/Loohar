// Shared helpers for the Loohar staging browser certification suite. STAGING ONLY.
// Secrets (passwords, two-step keys, tokens, the Vercel access link) are read from private files outside the repository,
// held in memory, and never printed, written to evidence, or typed where a screenshot is taken.
import { chromium } from "playwright";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { base32Decode, generateTotp, totpStep } from "../../apps/api/src/services/mfaService.js";

export const WEB = "https://staging.loohar.com";
export const API = "https://loohar-api-staging.onrender.com";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const arg = (n, d = "") => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
export const flag = (n) => process.argv.includes(`--${n}`);

export function readBlocks(file, prefix) {
  const out = {};
  for (const block of readFileSync(file, "utf8").split(/\n(?=[a-z]+-)/)) {
    const label = (block.match(new RegExp(`^(${prefix}[a-z0-9-]*)`)) || [])[1];
    const email = (block.match(/email:\s*(\S+)/) || [])[1];
    const password = (block.match(/password:\s*(\S+)/) || [])[1];
    if (label && email && password) out[label] = { email, password };
  }
  return out;
}
export function readOwner(file) {
  const t = readFileSync(file, "utf8");
  const get = (k) => (t.match(new RegExp(`^${k}:\\s+(\\S+)`, "m")) || [])[1];
  return { email: get("email"), password: get("password"), secret: get("mfa secret"), restaurantId: get("restaurantId"), slug: get("restaurant") };
}
export function readKeys(file) {
  return existsSync(file) ? Object.fromEntries(readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => l.split(/\s+/))) : {};
}
export function saveKeys(file, keys) {
  writeFileSync(file, Object.entries(keys).map(([k, v]) => `${k} ${v}`).join("\n") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

const usedStep = new Map();
export async function freshCode(label, secret) {
  for (let i = 0; i < 75; i += 1) {
    const s = totpStep();
    if (usedStep.get(label) !== s) { usedStep.set(label, s); return generateTotp(base32Decode(secret), s); }
    await sleep(1000);
  }
  throw new Error("no fresh two-step window");
}
export const codeNow = (secret) => generateTotp(base32Decode(secret), totpStep());

export async function apiCall(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json: j, code: j.code || "" };
}

export const VIEWPORTS = { desktop: { width: 1366, height: 900 }, tablet: { width: 820, height: 1180 }, mobile: { width: 390, height: 844 } };

export class Recorder {
  constructor(outDir) { this.rows = []; this.outDir = outDir; mkdirSync(outDir, { recursive: true }); mkdirSync(join(outDir, "screens"), { recursive: true }); }
  add(id, status, name, evidence = "") { this.rows.push({ id, status, name, evidence: String(evidence) }); console.log(`${status.padEnd(10)} ${id} ${name}${evidence ? `  (${evidence})` : ""}`); }
  pass(id, name, ev) { this.add(id, "PASS", name, ev); }
  fail(id, name, ev) { this.add(id, "FAIL", name, ev); }
  skip(id, name, ev) { this.add(id, "SKIP", name, ev); }
  unverified(id, name, ev) { this.add(id, "UNVERIFIED", name, ev); }
  check(id, name, ok, ev) { this.add(id, ok ? "PASS" : "FAIL", name, ev); }
  counts() { const c = { PASS: 0, FAIL: 0, SKIP: 0, UNVERIFIED: 0 }; for (const r of this.rows) c[r.status] += 1; return c; }
  write(extra = {}) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(this.outDir, `browser-cert-${stamp}.json`);
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), counts: this.counts(), ...extra, results: this.rows }, null, 2));
    return file;
  }
}

// One browser session as one administrator. Records console errors and failed requests without bodies, headers or tokens.
export async function openSession(browser, { share, viewport = VIEWPORTS.desktop, label }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage(); page.setDefaultTimeout(30000);
  const session = { label, context, page, token: "", refresh: "", consoleErrors: [], failed: [], badResponses: [], hosts: new Set(), dialogs: [], expectErrors: false };
  page.on("console", (m) => { if (m.type() === "error") session.consoleErrors.push(m.text().slice(0, 200)); });
  page.on("pageerror", (e) => session.consoleErrors.push(`pageerror: ${String(e.message).slice(0, 200)}`));
  page.on("requestfailed", (r) => session.failed.push(`${r.method()} ${new URL(r.url()).host}${new URL(r.url()).pathname} ${r.failure()?.errorText || ""}`.slice(0, 200)));
  page.on("request", (r) => { try { session.hosts.add(new URL(r.url()).host); } catch { /* */ } });
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400) session.badResponses.push(`${r.status()} ${r.request().method()} ${u.pathname}`.slice(0, 160));
    if (r.request().method() === "POST" && /\/support-sessions$/.test(u.pathname) && r.status() === 201) {
      try { const j = await r.json(); session.supportToken = j.accessToken || ""; } catch { /* */ }
    }
    if (/\/api\/auth\/(login|mfa\/verify|refresh)$/.test(u.pathname) && r.status() === 200) {
      try { const j = await r.json(); if (j.accessToken) { session.token = j.accessToken; session.refresh = j.refreshToken || ""; } } catch { /* */ }
    }
  });
  page.on("dialog", async (d) => {
    session.dialogs.push(`${d.type()}: ${d.message().slice(0, 80)}`);
    if (d.type() === "prompt") await d.accept(/ticket/i.test(d.message()) ? "" : "Browser certification support access on staging test data");
    else await d.accept();
  });
  await page.goto(share, { waitUntil: "domcontentloaded" });   // sets the Vercel access cookie; the link itself is never stored or printed
  return session;
}

// Signs in through the real login screen. Returns what the screen showed next, never any secret.
export async function signInThroughUi(session, { email, password, secret, label }) {
  const { page } = session;
  await page.goto(`${WEB}/login`, { waitUntil: "domcontentloaded" });
  await page.locator("input[name=email]").fill(email);
  await page.locator("input[name=password]").fill(password);
  await page.getByRole("button", { name: /^login$/i }).click();
  const code = page.locator("input[name=one-time-code]");
  try { await code.waitFor({ timeout: 15000 }); } catch { return { stage: "no-mfa-screen", url: new URL(page.url()).pathname }; }
  if (!secret) return { stage: "mfa-screen", url: new URL(page.url()).pathname };
  await code.fill(await freshCode(label, secret));
  await page.getByRole("button", { name: /verify and continue/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return { stage: "signed-in", url: new URL(page.url()).pathname };
}

export const bodyText = async (page) => (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ");
export async function shot(rec, page, name) { await page.screenshot({ path: join(rec.outDir, "screens", `${name}.png`) }); }
