// How the server presents its storage key, checked against a stand-in storage service. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeStorageKey, uploadImageToSupabaseStorage } from "../apps/api/src/services/uploadService.js";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWMjWwAAAABJRU5ErkJggg==";
const upload = () => uploadImageToSupabaseStorage({ restaurantId: "r1", kind: "menu-item", menuItemId: "m1", fileName: "a.png", dataUrl: PNG });

// Behaves like the real service: anything sent as a Bearer token must be a signed token.
function standIn(calls) {
  return async (url, options = {}) => {
    const headers = options.headers || {};
    calls.push(headers);
    const bearer = headers.Authorization?.slice(7);
    if (bearer && bearer.split(".").length !== 3) {
      return new Response(JSON.stringify({ statusCode: "403", error: "Unauthorized", message: "Invalid Compact JWS", code: "AccessDenied" }), { status: 400 });
    }
    return new Response(JSON.stringify({ public: true }), { status: 200 });
  };
}

async function withKey(key, run) {
  const saved = { ...process.env }, realFetch = globalThis.fetch, realError = console.error;
  const calls = [], logged = [];
  Object.assign(process.env, { SUPABASE_URL: "https://storage.invalid", SUPABASE_SERVICE_ROLE_KEY: key, SUPABASE_STORAGE_BUCKET: "test-bucket" });
  globalThis.fetch = standIn(calls);
  console.error = (...args) => logged.push(JSON.stringify(args));
  try {
    await run({ calls, logged });
  } finally {
    process.env = saved; globalThis.fetch = realFetch; console.error = realError;
  }
}

test("a new-style secret key is sent in the apikey header only", () => withKey("sb_secret_example_only", async ({ calls }) => {
  await upload();
  assert.equal(calls.length, 2);
  for (const headers of calls) {
    assert.equal(headers.apikey, "sb_secret_example_only");
    assert.equal(headers.Authorization, undefined);
  }
}));

test("a token-style key is still sent in both headers", () => withKey("aaa.bbb.ccc", async ({ calls }) => {
  await upload();
  for (const headers of calls) assert.equal(headers.Authorization, "Bearer aaa.bbb.ccc");
}));

test("a refused key gives a plain message and never exposes the key", () => withKey("not-a-real-key", async ({ logged }) => {
  await assert.rejects(upload(), (error) => {
    assert.equal(error.status, 503);
    assert.match(error.message, /storage key was not accepted/);
    assert.doesNotMatch(error.message, /JWS|not-a-real-key|statusCode/);
    return true;
  });
  assert.ok(logged.some((line) => line.includes("Invalid Compact JWS")), "the cause is logged");
  assert.ok(logged.every((line) => !line.includes("not-a-real-key")), "the key is not logged");
  assert.ok(logged.some((line) => line.includes("SUPABASE_SERVICE_ROLE_KEY") && line.includes("storage.invalid")), "the setting and storage host are logged");
}));

test("a publishable key is refused before any request", () => withKey("sb_publishable_example", async ({ calls }) => {
  await assert.rejects(upload(), (error) => error.status === 503);
  assert.equal(calls.length, 0);
}));

test("the key description reports shape without any of the key", () => {
  const described = describeStorageKey({ SUPABASE_URL: "https://project.example", SUPABASE_SECRET_KEY: "  sb_secret_Zq9Wm4... " });
  assert.deepEqual(described, { setting: "SUPABASE_SECRET_KEY", format: "secret", length: 19, hasSurroundingSpace: true, hasUnexpectedCharacters: false, looksShortened: true, storageHost: "project.example" });
  assert.doesNotMatch(JSON.stringify(described), /Zq9Wm4/);
});
