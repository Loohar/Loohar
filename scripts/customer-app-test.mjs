// Loohar customer app (com.loohar.customer): navigation boundary, native project identity,
// staging-only configuration, and where credentials are kept.
//
//   node --test scripts/customer-app-test.mjs
//
// Lightweight by design: no browser, database, Xcode or Gradle. It proves the repository state, not
// behaviour on a device. See docs/mobile/CUSTOMER_APP_ARCHITECTURE.md for what is and is not verified.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const appDir = join(root, "apps/mobile/customer");
const read = (path) => readFileSync(join(root, path), "utf8");

const { customerAppRouteDecision, CUSTOMER_APP_START_PATH } = await import("../apps/web/src/shared/customerAppRoutes.js");

function filesUnder(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    if (["www", "node_modules", "build", "Pods", "DerivedData", "public", ".gradle"].includes(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...filesUnder(path));
    else found.push(path);
  }
  return found;
}

// ---- navigation boundary -------------------------------------------------------------------

test("the app starts on restaurant discovery", () => {
  assert.equal(CUSTOMER_APP_START_PATH, "/discover");
  assert.deepEqual(customerAppRouteDecision("/"), { allowed: false, redirectTo: "/discover" });
});

test("customer screens are reachable", () => {
  for (const path of [
    "/discover", "/login", "/forgot-password", "/customer", "/customer/orders",
    "/reset-password/abc123", "/app/order/ord_1?token=t", "/sites/demo-bistro", "/sites/demo-bistro/menu",
    "/order/demo-bistro", "/demo-bistro", "/demo-bistro/menu", "/discover/", "/privacy", "/terms", "/support"
  ]) {
    assert.equal(customerAppRouteDecision(path).allowed, true, path);
  }
});

test("staff, driver, kitchen, POS and platform admin screens are not reachable", () => {
  for (const path of [
    "/admin", "/admin/login", "/admin/financials", "/admin/security/devices",
    "/restaurant", "/restaurant/login", "/restaurant/demo-bistro/pos", "/restaurant/demo-bistro/dashboard",
    "/driver", "/driver/orders", "/kitchen", "/kitchen/demo-bistro"
  ]) {
    const decision = customerAppRouteDecision(path);
    assert.equal(decision.allowed, false, path);
    assert.equal(decision.redirectTo, "/discover", path);
  }
});

test("operator marketing and sign-up pages are not part of the customer app", () => {
  for (const path of ["/register", "/register/success", "/pricing", "/features", "/features/pos", "/about", "/security", "/resources", "/driver-app", "/api/auth/me", "/uploads/x"]) {
    assert.equal(customerAppRouteDecision(path).allowed, false, path);
  }
});

test("a query string or trailing slash cannot smuggle a blocked path through", () => {
  assert.equal(customerAppRouteDecision("/admin/?next=/discover").allowed, false);
  assert.equal(customerAppRouteDecision("/restaurant/#/discover").allowed, false);
  assert.equal(customerAppRouteDecision("/discover?x=/admin").allowed, true);
});

test("garbage paths fall back to discovery, never to a screen", () => {
  for (const path of ["", undefined, null, "//", "/A_B", "/-x", "/a--b/menu"]) {
    assert.equal(customerAppRouteDecision(path).allowed, false, String(path));
  }
});

// ---- native project identity ---------------------------------------------------------------

test("capacitor identity is com.loohar.customer", () => {
  const config = JSON.parse(read("apps/mobile/customer/capacitor.config.json"));
  assert.equal(config.appId, "com.loohar.customer");
  assert.equal(config.appName, "Loohar Customer");
  assert.match(read("apps/mobile/customer/ios/App/App/Info.plist"), /<string>Loohar Customer<\/string>/);
  assert.match(read("apps/mobile/customer/android/app/src/main/res/values/strings.xml"), /<string name="app_name">Loohar Customer<\/string>/);
  assert.equal(config.webDir, "www");
  assert.equal(config.android.webContentsDebuggingEnabled, false);
  assert.equal(config.server.hostname, "localhost");
  assert.equal(config.server.androidScheme, "https");
  assert.equal(config.server.url, undefined, "the app must serve its bundled build, never a remote URL");
});

test("iOS and Android projects carry the same bundle id and no other app's id", () => {
  assert.match(read("apps/mobile/customer/android/app/build.gradle"), /applicationId "com\.loohar\.customer"/);
  assert.match(read("apps/mobile/customer/android/app/build.gradle"), /namespace = "com\.loohar\.customer"/);
  assert.ok(existsSync(join(appDir, "android/app/src/main/java/com/loohar/customer/MainActivity.java")));
  assert.match(read("apps/mobile/customer/android/app/src/main/java/com/loohar/customer/MainActivity.java"), /package com\.loohar\.customer;/);
  const ios = read("apps/mobile/customer/ios/App/App.xcodeproj/project.pbxproj");
  const ids = [...ios.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)].map((m) => m[1]);
  assert.ok(ids.length >= 2);
  assert.ok(ids.every((id) => id === "com.loohar.customer"), ids.join(","));
  for (const file of filesUnder(appDir)) {
    if (/\.(png|jar|storyboard)$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /com\.loohar\.(pos|driver|restaurant)\b/, file);
  }
});

test("the manifest and Info.plist add no permissions or cleartext traffic beyond the other apps", () => {
  const manifest = read("apps/mobile/customer/android/app/src/main/AndroidManifest.xml");
  const permissions = [...manifest.matchAll(/uses-permission android:name="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(permissions, ["android.permission.INTERNET"]);
  assert.doesNotMatch(manifest, /usesCleartextTraffic="true"/);
  const plist = read("apps/mobile/customer/ios/App/App/Info.plist");
  assert.doesNotMatch(plist, /NSAllowsArbitraryLoads/);
  assert.doesNotMatch(plist, /UsageDescription/, "no camera, location or tracking permission is requested");
});

test("the app is a workspace and has a root test script", () => {
  const rootPackage = JSON.parse(read("package.json"));
  assert.ok(rootPackage.workspaces.includes("apps/mobile/customer"));
  assert.equal(rootPackage.scripts["test:customer-app"], "node --test scripts/customer-app-test.mjs");
  const appPackage = JSON.parse(read("apps/mobile/customer/package.json"));
  assert.equal(appPackage.name, "@loohar/mobile-customer");
  assert.equal(appPackage.dependencies["@aparajita/capacitor-secure-storage"], "8.0.0");
});

// ---- environments --------------------------------------------------------------------------

test("no file in the customer app project names the production API host", () => {
  for (const file of filesUnder(appDir)) {
    if (/\.(png|jar)$/.test(file)) continue;
    assert.doesNotMatch(readFileSync(file, "utf8"), /loohar-api\.onrender\.com/, file);
  }
});

test("the build script keeps the customer app staging-only and out of the operator 'all' set", () => {
  const script = read("scripts/build-native-apps.mjs");
  assert.match(script, /staging: "https:\/\/loohar-api-staging\.onrender\.com"/);
  assert.match(script, /APPS\.filter\(\(app\) => app !== "customer"\)/);
  const env = { ...process.env };
  delete env.LOOHAR_ALLOW_PRODUCTION_CUSTOMER_APP;
  const refused = spawnSync(process.execPath, ["scripts/build-native-apps.mjs", "--app", "customer", "--env", "production"], { cwd: root, env, encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /staging-only/);
  const unknown = spawnSync(process.execPath, ["scripts/build-native-apps.mjs", "--app", "nope", "--env", "staging"], { cwd: root, encoding: "utf8" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /customer/);
});

// ---- credentials and card data -------------------------------------------------------------

const storage = new Map();
globalThis.window = { localStorage: undefined, sessionStorage: undefined };
globalThis.localStorage = undefined;
afterEach(() => storage.clear());

test("customer tokens go to the platform keystore and never to WebView storage", async () => {
  const webViewWrites = [];
  const webView = new Map([["accessToken", "old-access"], ["refreshToken", "old-refresh"]]);
  globalThis.window.localStorage = {
    getItem: (key) => (webView.has(key) ? webView.get(key) : null),
    setItem: (key, value) => { webViewWrites.push(key); webView.set(key, String(value)); },
    removeItem: (key) => webView.delete(key)
  };
  const { attachSecureStore, authStorage } = await import("../apps/web/src/shared/browserStorage.js");
  const keystore = new Map();
  await attachSecureStore({
    get: async (key) => keystore.get(key) ?? null,
    set: async (key, value) => { keystore.set(key, value); },
    remove: async (key) => { keystore.delete(key); }
  });
  assert.equal(keystore.get("accessToken"), "old-access", "a token an older build left in WebView storage moves into the keystore");
  assert.equal(webView.has("accessToken"), false, "and is deleted from WebView storage");
  authStorage.setItem("accessToken", "new-access");
  authStorage.setItem("refreshToken", "new-refresh");
  await new Promise((done) => setImmediate(done));
  assert.equal(keystore.get("accessToken"), "new-access");
  assert.equal(keystore.get("refreshToken"), "new-refresh");
  assert.equal(webViewWrites.includes("accessToken") || webViewWrites.includes("refreshToken"), false);
  authStorage.removeItem("accessToken");
  await new Promise((done) => setImmediate(done));
  assert.equal(keystore.has("accessToken"), false);
});

test("the keystore is opened with the shared loohar_ prefix for the customer app too", () => {
  const main = read("apps/web/src/main.jsx");
  assert.match(main, /setKeyPrefix\("loohar_"\)/);
  assert.match(main, /attachSecureStore\(memoryOnlySecureStore\)/, "fails closed to memory when the keystore cannot open");
  assert.match(read("apps/web/src/shared/nativeApp.js"), /customer: "\/discover"/);
});

test("the customer checkout never collects card data itself", () => {
  const app = read("apps/web/src/App.jsx");
  const start = app.indexOf("function CustomerApp(");
  const end = app.indexOf("function CustomerOrderTrackingPage(");
  assert.ok(start > 0 && end > start);
  const checkout = app.slice(start, end);
  assert.match(checkout, /js\.stripe\.com\/v3\//);
  assert.match(checkout, /elements\.create\("payment"|createPaymentElement|mount\(stripeElementMountRef/);
  assert.doesNotMatch(checkout, /cardNumber|card_number|\bcvc\b|\bcvv\b|autoComplete="cc-/i);
  assert.doesNotMatch(checkout, /localStorage|sessionStorage/);
});

test("customer sign-up in the app can only create customer accounts", () => {
  const app = read("apps/web/src/App.jsx");
  const register = app.slice(app.indexOf("async function submitRegister"), app.indexOf("async function submitDemoLogin"));
  assert.match(register, /\/api\/auth\/register/);
  assert.doesNotMatch(register, /role|restaurantId/i, "the client sends no role or tenant");
  assert.match(app, /customer: \{ title: "Sign in to Loohar"[^}]*allowed: \["CUSTOMER"\]/);
  const authApi = read("apps/api/src/routes/auth.js");
  assert.match(authApi, /AUTH_REGISTRATION_ROLE_FORBIDDEN/);
});

test("inside a native app the page host is never treated as a restaurant domain", () => {
  const app = read("apps/web/src/App.jsx");
  const body = app.slice(app.indexOf("function tenantHostRouteInfo()"), app.indexOf("function routeBaseForPublicSite"));
  assert.match(body, /if \(isNativeAppShell\(\)\) return \{ isTenantHost: false/);
});

// ---- account deletion and in-app links -----------------------------------------------------

const { nativeTrackingPath } = await import("../apps/web/src/shared/customerAppRoutes.js");

test("order tracking links stay inside the app", () => {
  assert.equal(nativeTrackingPath("https://loohar-web-staging.example/app/order/ord_1?token=a%20b"), "/app/order/ord_1?token=a%20b");
  assert.equal(nativeTrackingPath("https://evil.example/phish"), "");
  assert.equal(nativeTrackingPath("https://x.example/app/order/a/b"), "");
  assert.equal(nativeTrackingPath(""), "");
});

test("the delete-account screen is reachable in the app and asks for the password", () => {
  assert.equal(customerAppRouteDecision("/customer/delete-account").allowed, true);
  const page = read("apps/web/src/apps/customer/AccountDeletePage.jsx");
  assert.match(page, /\/api\/customer\/me\/delete-account/);
  assert.match(page, /type="password"/);
  assert.match(page, /confirm: "DELETE"/);
  const app = read("apps/web/src/App.jsx");
  assert.match(app, /href="\/customer\/delete-account"/);
  assert.match(app, /\/\^\\\/customer\\\/delete-account/);
});

test("the deletion API verifies the password, is throttled, and its migration is additive", () => {
  const route = read("apps/api/src/routes/customer.js");
  assert.match(route, /me\/delete-account", accountDeletionLimiter, forbidInSupportSession/);
  const service = read("apps/api/src/services/customerAccountDeletionService.js");
  assert.match(service, /bcrypt\.compare/);
  assert.match(service, /revokeAllUserSessions/);
  assert.match(service, /customer\.account_deleted/);
  const migration = read("apps/api/prisma/migrations/20261211090000_customer_account_deletion/migration.sql");
  const statements = migration.split("\n").filter((line) => line && !line.startsWith("--"));
  assert.ok(statements.length > 0 && statements.every((line) => /^ALTER TABLE "(User|Customer)" ADD COLUMN "\w+" TIMESTAMP\(3\);$/.test(line)), "only nullable ADD COLUMN statements");
  assert.doesNotMatch(statements.join("\n"), /\b(DROP|DELETE|UPDATE)\b/i);
});
