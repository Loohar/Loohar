// Regression tests for the environment discovery rules, using an in-memory filesystem so they run the
// same on every machine and in CI. Each case is a way an incomplete check once produced a false
// "missing" report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS, checkInventory, discoverAndroidSdk, discoverJdks, mayStateInfrastructureClaim } from "./env-discover.mjs";

function memoryFs(tree, { unreadable = [] } = {}) {
  const dirs = new Set();
  for (const path of Object.keys(tree)) { const parts = path.split("/"); for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/") || "/"); }
  const blocked = (path) => unreadable.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  return {
    exists: (path) => path in tree || dirs.has(path),
    isDir: (path) => dirs.has(path),
    read: (path) => (blocked(path) ? { ok: false, error: "EACCES" } : path in tree ? { ok: true, text: tree[path] } : { ok: false, error: "ENOENT" }),
    list: (path) => {
      if (blocked(path)) return { ok: false, error: "EACCES" };
      const names = new Set();
      for (const key of Object.keys(tree)) if (key.startsWith(`${path}/`)) names.add(key.slice(path.length + 1).split("/")[0]);
      return names.size ? { ok: true, entries: [...names] } : { ok: false, error: "ENOENT" };
    }
  };
}
const sdkFiles = (root) => ({
  [`${root}/platforms/android-36/android.jar`]: "", [`${root}/build-tools/36.0.0/aapt`]: "", [`${root}/platform-tools/adb`]: "", [`${root}/licenses/android-sdk-license`]: "x"
});
const noEnv = { PATH: "/usr/bin" };

test("an SDK outside the default folder is found when an environment variable names it", () => {
  const result = discoverAndroidSdk({ env: { ...noEnv, ANDROID_HOME: "/data/sdk" }, fs: memoryFs(sdkFiles("/data/sdk")), home: "/Users/x", repoRoot: "/repo" });
  assert.deepEqual([result.status, result.path, result.detail.licensesAccepted], [STATUS.VERIFIED, "/data/sdk", true]);
});

test("an SDK outside the default folder is found when the repository documentation names it", () => {
  const fs = memoryFs({ ...sdkFiles("/opt/custom/android-commandlinetools"), "/repo/docs/mobile/NATIVE_APPS.md": "export ANDROID_HOME=/opt/custom/android-commandlinetools" });
  const result = discoverAndroidSdk({ env: noEnv, fs, home: "/Users/x", repoRoot: "/repo" });
  assert.equal(result.status, STATUS.VERIFIED);
  assert.match(result.detail.namedBy, /NATIVE_APPS/);
});

test("an SDK is found through Gradle's local.properties", () => {
  const fs = memoryFs({ ...sdkFiles("/somewhere/else"), "/repo/apps/mobile/pos/android/local.properties": "sdk.dir=/somewhere/else\n" });
  assert.equal(discoverAndroidSdk({ env: noEnv, fs, home: "/Users/x", repoRoot: "/repo" }).path, "/somewhere/else");
});

test("an SDK is found through a tool on the PATH", () => {
  const result = discoverAndroidSdk({ env: { PATH: "/opt/tools/platform-tools:/usr/bin" }, fs: memoryFs(sdkFiles("/opt/tools")), home: "/Users/x", repoRoot: "/repo" });
  assert.equal(result.path, "/opt/tools");
});

test("the default folder being empty does not make the SDK missing when another install exists", () => {
  const result = discoverAndroidSdk({ env: noEnv, fs: memoryFs(sdkFiles("/opt/homebrew/share/android-commandlinetools")), home: "/Users/x", repoRoot: "/repo" });
  assert.equal(result.status, STATUS.VERIFIED);
});

test("MISSING needs every channel read; an unreadable channel gives NOT VERIFIED", () => {
  const readable = discoverAndroidSdk({ env: noEnv, fs: memoryFs({ "/repo/docs/mobile/NATIVE_APPS.md": "nothing here", "/repo/apps/mobile/pos/android/local.properties": "" }), home: "/Users/x", repoRoot: "/repo" });
  assert.equal(readable.status, STATUS.MISSING, "all channels read, none names an SDK");
  const blocked = discoverAndroidSdk({ env: noEnv, fs: memoryFs({ "/repo/docs/mobile/NATIVE_APPS.md": "x", "/repo/apps/mobile/pos/android/local.properties": "" }, { unreadable: ["/repo/apps/mobile"] }), home: "/Users/x", repoRoot: "/repo" });
  assert.equal(blocked.status, STATUS.NOT_VERIFIED, "a channel that could not be read must not become MISSING");
  assert.equal(blocked.conclusive, false);
});

test("an SDK with no accepted licence is reported as found, with the licence state", () => {
  const files = sdkFiles("/data/sdk"); delete files["/data/sdk/licenses/android-sdk-license"];
  const result = discoverAndroidSdk({ env: { ...noEnv, ANDROID_HOME: "/data/sdk" }, fs: memoryFs(files), repoRoot: "/repo", home: "/Users/x" });
  assert.deepEqual([result.status, result.detail.licensesAccepted], [STATUS.VERIFIED, false]);
});

test("several JDKs: the required major version is found even when the default is another", () => {
  const fs = memoryFs({ "/Library/Java/JavaVirtualMachines/jdk-27.jdk/Contents/Home/release": 'JAVA_VERSION="27"', "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home/release": 'JAVA_VERSION="21.0.8"' });
  const result = discoverJdks({ env: { JAVA_HOME: "/Library/Java/JavaVirtualMachines/jdk-27.jdk/Contents/Home" }, fs, required: 21 });
  assert.deepEqual([result.status, result.installations.length, result.path], [STATUS.VERIFIED, 2, "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home"]);
  assert.match(result.note, /Several JDKs/);
});

const entry = (extra = {}) => ({ provider: "vercel", name: "site", environment: "production", status: "VERIFIED", evidence: "x", verifiedAt: "2026-12-01", verifiedBy: "t", ...extra });
const now = new Date("2026-12-10");

test("a personal account's plan cannot be attributed to a production resource", () => {
  const result = checkInventory({ resources: [entry({ plan: "hobby", planVerified: true, planEvidence: "personal account", accountScope: "personal" })] }, { now });
  assert.ok(result.problems.some((problem) => /personal account's plan/.test(problem)));
});

test("a plan needs verification evidence, and an inaccessible resource cannot state one", () => {
  assert.ok(checkInventory({ resources: [entry({ plan: "pro" })] }, { now }).problems.some((problem) => /without planVerified/.test(problem)));
  assert.ok(checkInventory({ resources: [entry({ status: "ACCESS BLOCKED", plan: "pro", planVerified: true, planEvidence: "?" })] }, { now }).problems.some((problem) => /ACCESS BLOCKED/.test(problem)));
});

test("an inaccessible production project yields ACCESS BLOCKED, never a plan claim", () => {
  const inventory = { resources: [entry({ status: "ACCESS BLOCKED" })] };
  const verdict = mayStateInfrastructureClaim(inventory, { provider: "vercel", name: "site" });
  assert.deepEqual([verdict.allowed, verdict.status], [false, STATUS.ACCESS_BLOCKED]);
  assert.equal(mayStateInfrastructureClaim(inventory, { provider: "vercel", name: "unknown" }).status, STATUS.NOT_VERIFIED, "an unlisted resource is NOT VERIFIED, not absent");
});

test("a verified plan may be stated", () => {
  const verdict = mayStateInfrastructureClaim({ resources: [entry({ plan: "pro", planVerified: true, planEvidence: "dashboard 2026-12-01" })] }, { provider: "vercel", name: "site" });
  assert.deepEqual([verdict.allowed, verdict.plan], [true, "pro"]);
});

test("staging and production resources cannot be confused or share an id", () => {
  const result = checkInventory({ resources: [entry({ provider: "supabase", name: "p", resourceId: "abc" }), entry({ provider: "supabase", name: "s", environment: "staging", resourceId: "abc" })] }, { now });
  assert.ok(result.problems.some((problem) => /share resource id/.test(problem)));
});

test("conflicting production mappings and stale or undated verification are flagged", () => {
  const conflict = checkInventory({ resources: [entry({ name: "a", domain: "loohar.com" }), entry({ name: "b", domain: "loohar.com" })] }, { now });
  assert.ok(conflict.problems.some((problem) => /two resources/.test(problem)));
  assert.ok(checkInventory({ resources: [entry({ verifiedAt: "2026-01-01" })] }, { now }).problems.some((problem) => /old/.test(problem)));
  assert.ok(checkInventory({ resources: [{ ...entry(), verifiedAt: undefined }] }, { now }).problems.some((problem) => /missing "verifiedAt"/.test(problem)));
});

test("a read-only database connection is recorded as a connection setting, not a database capability", () => {
  const inventory = JSON.parse(readInventory());
  const database = inventory.resources.find((item) => item.name === "production database");
  assert.match(database.evidence, /configured read-only; that says nothing about what the database supports/);
});

import { readFileSync } from "node:fs";
function readInventory() { return readFileSync(new URL("../docs/infrastructure/INFRASTRUCTURE_INVENTORY.json", import.meta.url), "utf8"); }

test("the committed inventory passes its own rules", () => {
  const result = checkInventory(JSON.parse(readInventory()), { now: new Date("2026-12-20") });
  assert.deepEqual(result.problems, []);
});
