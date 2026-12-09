// The native register's device credential: kept apart from employee sessions and never sent with one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attachSecureStore, authStorage } from "../apps/web/src/shared/browserStorage.js";
import { createRegisterClient } from "../apps/web/src/apps/pos/registerDevice.js";

const keystore = new Map();
const calls = [];
const replies = {
  "/api/device/enrol": { credential: "device-secret" },
  "/api/device/staff-session": { accessToken: "employee-token", posSessionToken: "register-token", employee: { id: "u1" }, device: { id: "d1" } },
  "/api/auth/me": { user: { id: "u1", name: "Casey", restaurantId: "r1" } },
  "/api/device/staff-session/lock": { ended: 1 }
};
const client = createRegisterClient({ apiUrl: "http://example.test/api/", fetchImpl: async (url, options) => {
  const path = new URL(url).pathname;
  calls.push({ path, headers: options.headers });
  return { ok: true, status: 200, json: async () => replies[path] };
} });

test("activation, PIN sign-in and lock keep the two credentials apart", async () => {
  await attachSecureStore({ get: async (k) => keystore.get(k) || "", set: async (k, v) => { keystore.set(k, v); }, remove: async (k) => { keystore.delete(k); } }, null);
  await client.activate(" code ");
  assert.equal(keystore.get("deviceCredential"), "device-secret");
  await client.signIn("s1", "482915");
  assert.equal(keystore.get("accessToken"), "employee-token");
  const me = calls.find((c) => c.path === "/api/auth/me").headers;
  assert.equal(me.Authorization, "Bearer employee-token");
  assert.equal(me["x-loohar-device-credential"], undefined);
  await client.lock();
  assert.equal(authStorage.getItem("accessToken"), "");
  assert.equal(keystore.has("accessToken"), false);
  assert.equal(keystore.get("deviceCredential"), "device-secret", "locking keeps the register activated");
  assert.equal(keystore.has("refreshToken"), false);
});
