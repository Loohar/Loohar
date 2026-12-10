// An open kitchen screen clears itself when the sign-in is really over, and never because the network
// dropped.   npm run test:kitchen-session-end
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// The real web API client, bundled for Node with a stand-in browser storage and network.
const bundled = await build({
  stdin: {
    contents: 'export { api } from "./apps/web/src/lib/api.js"; export * as auth from "./apps/web/src/shared/auth.js"; export * from "./apps/web/src/apps/kitchen/kitchenSession.js";',
    resolveDir: new URL("..", import.meta.url).pathname
  },
  bundle: true, write: false, format: "esm", platform: "neutral",
  define: { "import.meta.env": JSON.stringify({ VITE_API_URL: "https://api.example.test/api" }) }
});
const store = new Map();
globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } };
const { api, auth, kitchenSessionEnded } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const signIn = () => auth.storeSession({ accessToken: "access-1", refreshToken: "refresh-1", user: { id: "cook" } });
async function loadOrders(refresh) {
  globalThis.fetch = async (url) => (String(url).endsWith("/auth/refresh") ? refresh() : json(401, { error: "Session is no longer valid", code: "AUTH_SESSION_REVOKED" }));
  return api("/api/kitchen/orders", { token: "access-1", skipDedupe: true }).then(() => null, (error) => error);
}

test("a revoked sign-in that cannot be refreshed ends the kitchen session", async () => {
  signIn();
  const error = await loadOrders(() => json(401, { error: "Refresh token is not valid", code: "AUTH_REFRESH_TOKEN_INVALID" }));
  assert.equal(kitchenSessionEnded(error), true);
  assert.equal(auth.getAccessToken(), "", "the dead sign-in is removed");
});

test("signed out in another tab ends the kitchen session", async () => {
  store.clear();
  auth.clearSession("signed_out_elsewhere", { emit: false });
  const error = await loadOrders(() => assert.fail("there is nothing to refresh with"));
  assert.equal(kitchenSessionEnded(error), true);
});

test("a connection that drops while refreshing keeps the sign-in and the screen", async () => {
  for (const refresh of [() => { throw new TypeError("Failed to fetch"); }, () => json(503, { error: "Starting up" }), () => json(429, { error: "Slow down" })]) {
    signIn();
    const error = await loadOrders(refresh);
    assert.ok(error);
    assert.equal(kitchenSessionEnded(error), false, error.message);
    assert.equal(auth.getAccessToken(), "access-1", "still signed in");
  }
});

test("network failures and server errors are not a sign-out; a disabled account is", () => {
  for (const error of [new TypeError("Failed to fetch"), { code: "API_REQUEST_TIMEOUT" }, { status: 500 }, { status: 429 }, { status: 403, code: "KITCHEN_LOCATION_FORBIDDEN" }, { status: 409 }]) {
    assert.equal(kitchenSessionEnded(error), false);
  }
  assert.equal(kitchenSessionEnded({ status: 403, code: "AUTH_USER_INACTIVE" }), true);
});

test("the kitchen screen clears its orders on sign-out and keeps them while offline", () => {
  const app = read("apps/web/src/App.jsx");
  const kitchen = app.slice(app.indexOf("function KitchenApp("), app.indexOf("function CustomerApp("));
  const end = kitchen.slice(kitchen.indexOf("function endKitchenSession()"), kitchen.indexOf("async function loadKitchen("));
  assert.match(end, /setOrders\(\[\]\)/);
  assert.match(end, /setCancelledAlerts\(\[\]\)/);
  assert.match(kitchen, /if \(kitchenSessionEnded\(loadError\)\) \{\s*endKitchenSession\(\);/);
  assert.match(kitchen, /addEventListener\("storage", noticeSignOut\)/);
  assert.match(kitchen, /if \(signedOut\) \{\s*return <AccessDenied/);
  // While offline a signed-in screen returns before the sample orders are loaded.
  const start = kitchen.indexOf("async function loadKitchen(");
  const offline = kitchen.slice(kitchen.indexOf("if (!apiOnline) {", start), kitchen.indexOf("if (!token) {", start));
  assert.match(offline, /if \(token\) \{/);
  assert.ok(offline.indexOf("return false;") < offline.indexOf("setOrders(demoKitchenOrders)"));
});
