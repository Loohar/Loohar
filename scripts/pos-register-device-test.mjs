// The native register's device credential: kept apart from employee sessions and never sent with one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attachSecureStore, authStorage, memoryOnlySecureStore } from "../apps/web/src/shared/browserStorage.js";
import { posRegisterDrawer } from "../apps/web/src/apps/pos/registerDrawer.js";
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

test("manager setup creates, tags and activates a register, then signs the manager out", async () => {
  calls.length = 0;
  replies["/api/restaurants/r1/pos/devices"] = { device: { id: "d2" } };
  replies["/api/restaurants/r1/pos/devices/d2/assignment"] = {};
  replies["/api/restaurants/r1/pos/devices/d2/enrolment-code"] = { code: "ABCD-EFGH-JKLM" };
  replies["/api/auth/logout"] = {};
  keystore.set("accessToken", "manager-token");
  await client.setUp({ token: "manager-token", refreshToken: "manager-refresh", restaurantId: "r1", fingerprint: "browser-x", name: "Front", locationId: "l1", assetTag: " A-7 ", deviceType: "MAIN_TERMINAL" });
  assert.deepEqual(calls.map((c) => c.path), [
    "/api/restaurants/r1/pos/devices",
    "/api/restaurants/r1/pos/devices/d2/assignment",
    "/api/restaurants/r1/pos/devices/d2/enrolment-code",
    "/api/auth/logout",
    "/api/device/enrol"
  ]);
  assert.equal(calls[0].headers["x-loohar-device-fingerprint"], "browser-x");
  assert.equal(calls.at(-1).headers.Authorization, undefined);
  assert.equal(keystore.has("accessToken"), false);
  assert.equal(keystore.get("deviceCredential"), "device-secret");
});

test("activation says when the keystore did not keep the credential", async () => {
  const works = { get: async () => "", set: async () => {}, remove: async () => {} };
  await attachSecureStore(works, null);
  assert.deepEqual(await client.activate("code"), { saved: true });
  for (const broken of [{ ...works, set: async () => { throw new Error("keystore write failed"); } }, memoryOnlySecureStore]) {
    await attachSecureStore(broken, null);
    assert.deepEqual(await client.activate("code"), { saved: false });
    assert.equal(authStorage.getItem("deviceCredential"), "device-secret", "the register still works until it is closed");
  }
});

test("a register only ever shows its own cash drawer", () => {
  const cashDrawers = [{ id: "other", status: "OPEN" }, { id: "mine", status: "CLOSED" }];
  assert.equal(posRegisterDrawer({ cashDrawers, device: {} }), null);
  assert.equal(posRegisterDrawer({ cashDrawers, device: { cashDrawerId: "mine" } }).id, "mine");
  assert.equal(posRegisterDrawer({ cashDrawers, device: { cashDrawerId: "mine" }, shift: { cashDrawerId: null } }), null);
});
