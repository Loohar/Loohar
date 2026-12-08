// Creates a fresh STAGING restaurant owner for hands-on testing and saves the credentials to a
// private file on this Mac. Nothing secret is ever printed.
//
//   node scripts/provision-staging-accounts.mjs [--label owner-test] [--as-ui-fixture]
//   node scripts/staging-totp.mjs ~/.loohar/staging-accounts/<file>.txt     (prints only the 6-digit code)
//
// It refuses any host other than the staging API. It uses the same public signup flow a real
// restaurant uses, so no administrator credential is needed. The owner is enrolled in two-step
// sign-in (required for privileged roles) and given a small menu. The file is created with mode 600
// in a directory outside the repository; open it yourself (open -e <file>) and never paste it in chat.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";

const STAGING_API = "https://loohar-api-staging.onrender.com";
const flag = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
if (flag("api", STAGING_API) !== STAGING_API) { console.error(`Refusing: only ${STAGING_API} is allowed.`); process.exit(1); }
const label = String(flag("label", "owner-test")).replace(/[^a-z0-9-]/gi, "").slice(0, 30) || "owner-test";

const run = `${Date.now().toString(36)}${crypto.randomInt(100, 999)}`;
const password = `Lh!${crypto.randomBytes(14).toString("base64url")}9z`;
const email = `${label}-${run}@example.test`;
const slug = `staging-${label}-${run}`.toLowerCase();

async function call(path, { method = "GET", body, token = "" } = {}) {
  const response = await fetch(`${STAGING_API}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: response.status, payload: await response.json().catch(() => ({})) };
}
const fail = (what, r) => { console.error(`${what} failed (HTTP ${r.status}): ${String(r.payload?.error || r.payload?.message || "").slice(0, 160)}`); process.exit(1); };

const signup = await call("/api/registration/start", { method: "POST", body: {
  firstName: "Staging", lastName: "Tester", email, phone: "3035550142", password, confirmPassword: password,
  termsAccepted: true, privacyAccepted: true, businessName: `Staging ${label} ${run}`, publicBusinessName: `Staging ${label} ${run}`,
  businessType: "RESTAURANT", cuisine: "American", businessEmail: `biz-${label}-${run}@example.test`, businessPhone: "3035550143",
  address: "1701 Wynkoop St", city: "Denver", state: "CO", zip: "80202", country: "US", timezone: "America/Denver",
  preferredSlug: slug, planCode: "STARTER", billingInterval: "MONTHLY" } });
if (signup.status !== 201) fail("Signup", signup);
const registrationId = signup.payload.registration.id;
const tenant = await call("/api/registration/intro-trial", { method: "POST", body: { registrationId, planCode: "STARTER", billingInterval: "MONTHLY" } });
if (tenant.status !== 201) fail("Tenant provisioning", tenant);

const login = await call("/api/auth/login", { method: "POST", body: { email, password } });
if (login.status !== 200) fail("Sign-in", login);
let token = login.payload.accessToken || login.payload.token;
const restaurantId = login.payload.user?.restaurantId;
assert.ok(token && restaurantId, "owner bound to the new restaurant");

const start = await call("/api/auth/mfa/enroll/start", { method: "POST", body: {}, token });
if (start.status !== 200) fail("Two-step enrolment start", start);
const secret = start.payload.enrollment?.secret;
const done = await call("/api/auth/mfa/enroll/confirm", { method: "POST", token, body: { code: generateTotp(base32Decode(secret), totpStep()), currentPassword: password } });
if (done.status !== 200) fail("Two-step enrolment", done);
token = done.payload.accessToken || done.payload.token || token;

const category = await call(`/api/restaurants/${restaurantId}/menu/categories`, { method: "POST", token, body: { name: "Mains" } });
const categoryId = (category.payload.category || category.payload).id;
for (const [name, priceCents] of [["Test Burger", 1250], ["Test Salad", 950], ["Test Soda", 300]]) {
  await call(`/api/restaurants/${restaurantId}/menu/items`, { method: "POST", token, body: { name, priceCents, categoryId, isAvailable: true } });
}

const pin = String(crypto.randomInt(100000, 999999));
const pinSet = await call(`/api/restaurants/${restaurantId}/pos/pin`, { method: "PATCH", token, body: { pin } });
if (![200, 201].includes(pinSet.status)) fail("Cashier PIN setup", pinSet);

const dir = join(homedir(), ".loohar/staging-accounts");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, `${slug}.txt`);
writeFileSync(file, [
  `Loohar STAGING test restaurant owner, created ${new Date().toISOString()}`,
  "STAGING ONLY. Throwaway data. Never use these anywhere else. Do not paste into chat.",
  `restaurant:   ${slug}`,
  `email:        ${email}`,
  `password:     ${password}`,
  `mfa secret:  ${secret}`,
  `cashier pin: ${pin}`,
  `restaurantId: ${restaurantId}`,
  "Sign in on the app, then get the current 6-digit code with:",
  `  node scripts/staging-totp.mjs ${file}`
].join("\n") + "\n", { mode: 0o600 });
chmodSync(file, 0o600);
// The simulator and emulator UI tests read this fixed file. --as-ui-fixture makes this tenant the one they use.
if (process.argv.includes("--as-ui-fixture")) {
  const fixture = join(homedir(), ".loohar/pos-demo-staging.txt");
  writeFileSync(fixture, readFileSync(file, "utf8"), { mode: 0o600 });
  chmodSync(fixture, 0o600);
  console.log("Also saved as the UI-test fixture (~/.loohar/pos-demo-staging.txt).");
}
console.log(`Created staging restaurant "${slug}" with an owner, two-step sign-in, a cashier PIN and 3 menu items.`);
console.log(`Credentials saved (private, mode 600): ${file}`);
console.log(`Open it yourself:  open -e "${file}"`);
