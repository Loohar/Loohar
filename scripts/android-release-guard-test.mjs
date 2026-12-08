// node --test scripts/android-release-guard-test.mjs
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { APPS, checkEnvironmentHosts, checkProject, checkRepoSecrets, scanTarget } from "./android-release-guard.mjs";

const root = resolve(import.meta.dirname, "..");

function bundle(host) {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets/index.js"), `const api="https://${host}/api";fetch(api)`);
  return dir;
}

for (const app of Object.keys(APPS)) {
  test(`${app}: committed Android project passes the release checks`, () => {
    assert.deepEqual(checkProject(app), []);
  });
}

test("no signing material is tracked by git", () => {
  assert.deepEqual(checkRepoSecrets(), []);
});

test("a staging bundle with only the staging host passes", () => {
  assert.deepEqual(checkEnvironmentHosts(bundle("loohar-api-staging.onrender.com"), "staging"), []);
});

test("a staging bundle containing the production host fails", () => {
  const problems = checkEnvironmentHosts(bundle("loohar-api.onrender.com"), "staging");
  assert.ok(problems.some((p) => p.includes("foreign API host loohar-api.onrender.com")));
});

test("a staging bundle containing both hosts fails", () => {
  const dir = bundle("loohar-api-staging.onrender.com");
  writeFileSync(join(dir, "assets/other.js"), "x='https://api.loohar.com'");
  assert.ok(checkEnvironmentHosts(dir, "staging").some((p) => p.includes("api.loohar.com")));
});

test("a production bundle containing the staging host fails, and its own host passes", () => {
  assert.ok(checkEnvironmentHosts(bundle("loohar-api-staging.onrender.com"), "production").length > 0);
  assert.deepEqual(checkEnvironmentHosts(bundle("loohar-api.onrender.com"), "production"), []);
});

test("a bundle with no API host at all fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  writeFileSync(join(dir, "a.js"), "nothing");
  assert.ok(checkEnvironmentHosts(dir, "staging").length > 0);
});

test("unsafe manifest changes are caught", () => {
  const base = mkdtempSync(join(tmpdir(), "guard-proj-"));
  cpSync(join(root, "apps/mobile/pos"), join(base, "apps/mobile/pos"), { recursive: true, filter: (s) => !/\/(build|www|node_modules)(\/|$)/.test(s) });
  const manifest = join(base, "apps/mobile/pos/android/app/src/main/AndroidManifest.xml");
  const original = readFileSync(manifest, "utf8");
  const mutate = (from, to) => { writeFileSync(manifest, original.replace(from, to)); return checkProject("pos", base).join("\n"); };
  assert.match(mutate('allowBackup="false"', 'allowBackup="true"'), /allowBackup/);
  assert.match(mutate('usesCleartextTraffic="false"', 'usesCleartextTraffic="true"'), /usesCleartextTraffic/);
  assert.match(mutate("</manifest>", '<uses-permission android:name="android.permission.CAMERA" /></manifest>'), /CAMERA/);
  assert.match(mutate('android:name="androidx.core.content.FileProvider"\n            android:authorities="${applicationId}.fileprovider"\n            android:exported="false"', 'android:name="androidx.core.content.FileProvider"\n            android:authorities="${applicationId}.fileprovider"\n            android:exported="true"'), /exported/);
  writeFileSync(manifest, original);
  assert.deepEqual(checkProject("pos", base), []);
});

// Real artifacts from earlier owner-acceptance builds, when present on this machine.
const earlier = join(homedir(), "Documents/Loohar/Builds/owner-acceptance/v1.0.236-e9acf9a/android/pos/loohar-pos-staging-1.0.236-release.apk");
test("the earlier staging POS APK carries no production host", { skip: !existsSync(earlier) }, () => {
  assert.deepEqual(scanTarget(earlier, "staging"), []);
});
