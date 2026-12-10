// Release guard for the Loohar Android apps.
//
//   node scripts/android-release-guard.mjs static
//   node scripts/android-release-guard.mjs scan --env staging|production <directory|apk|aab> [...]
//
// "static" checks the committed Android projects (identifiers, permissions, backup, cleartext,
// exported components, SDK levels, signing stays outside the repo).
// "scan" checks a built bundle: a staging build must contain only the staging API host and a
// production build only the production one. The API a build talks to is fixed at build time, so a
// staging artifact carrying a production host (or the reverse) is a release blocker.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const APPS = { pos: "com.loohar.pos", restaurant: "com.loohar.restaurant", driver: "com.loohar.driver", customer: "com.loohar.customer" };
export const API_HOSTS = {
  staging: "loohar-api-staging.onrender.com",
  production: "loohar-api.onrender.com"
};
// Permissions the apps are allowed to declare. Anything else needs a recorded reason (see
// docs/mobile/GOOGLE_PLAY_INTERNAL_TESTING.md) and an edit here.
export const ALLOWED_PERMISSIONS = ["android.permission.INTERNET"];
export const MIN_TARGET_SDK = 36; // Google Play: new apps and updates must target API 36 from 2026-08-31.

const root = resolve(import.meta.dirname, "..");

function read(path) {
  return readFileSync(path, "utf8");
}

export function checkProject(app, base = root) {
  const problems = [];
  const id = APPS[app];
  const android = join(base, "apps/mobile", app, "android");
  const manifest = read(join(android, "app/src/main/AndroidManifest.xml"));
  const gradle = read(join(android, "app/build.gradle"));
  const variables = read(join(android, "variables.gradle"));
  const capacitor = JSON.parse(read(join(base, "apps/mobile", app, "capacitor.config.json")));
  const fail = (message) => problems.push(`${app}: ${message}`);

  if (capacitor.appId !== id) fail(`capacitor appId is ${capacitor.appId}, expected ${id}`);
  if (!gradle.includes(`applicationId "${id}"`)) fail(`gradle applicationId is not ${id}`);
  if (!gradle.includes(`namespace = "${id}"`)) fail(`gradle namespace is not ${id}`);
  if (capacitor.android?.webContentsDebuggingEnabled !== false) fail("webContentsDebuggingEnabled must be false");
  if (capacitor.server?.url) fail("capacitor server.url must not be set (it would load a remote site)");
  if (capacitor.server?.cleartext) fail("capacitor server.cleartext must not be enabled");

  const permissions = [...manifest.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]);
  for (const permission of permissions) {
    if (!ALLOWED_PERMISSIONS.includes(permission)) fail(`unapproved permission ${permission}`);
  }
  if (!permissions.includes("android.permission.INTERNET")) fail("INTERNET permission missing");

  if (!/android:allowBackup="false"/.test(manifest)) fail('android:allowBackup must be "false"');
  if (!/android:usesCleartextTraffic="false"/.test(manifest)) fail('android:usesCleartextTraffic must be "false"');
  if (!/android:networkSecurityConfig="@xml\/network_security_config"/.test(manifest)) fail("networkSecurityConfig missing");
  if (!/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(manifest)) fail("dataExtractionRules missing");
  if (/android:debuggable="true"/.test(manifest)) fail("manifest sets debuggable=true");

  const nsc = read(join(android, "app/src/main/res/xml/network_security_config.xml"));
  if (/cleartextTrafficPermitted="true"/.test(nsc)) fail("network security config permits cleartext");
  if (/<domain-config|<debug-overrides|src="user"/.test(nsc)) fail("network security config adds exceptions or user CAs");

  // Exported components: only the launcher activity may be exported.
  const components = [...manifest.matchAll(/<(activity|service|receiver|provider)\b[\s\S]*?>/g)];
  for (const [tag, kind] of components) {
    const name = (tag.match(/android:name="([^"]+)"/) || [])[1] || "?";
    const exported = (tag.match(/android:exported="([^"]+)"/) || [])[1];
    if (exported === undefined) fail(`${kind} ${name} does not declare android:exported`);
    if (exported === "true" && !(kind === "activity" && name === ".MainActivity")) fail(`${kind} ${name} is exported`);
  }
  const filters = (manifest.match(/<intent-filter/g) || []).length;
  if (filters !== 1) fail(`expected exactly one intent-filter (launcher), found ${filters}`);

  const paths = read(join(android, "app/src/main/res/xml/file_paths.xml"));
  if (/external-path|external-files-path|root-path/.test(paths)) fail("file_paths.xml shares external storage");

  const target = Number((variables.match(/targetSdkVersion\s*=\s*(\d+)/) || [])[1]);
  const compile = Number((variables.match(/compileSdkVersion\s*=\s*(\d+)/) || [])[1]);
  const minimum = Number((variables.match(/minSdkVersion\s*=\s*(\d+)/) || [])[1]);
  if (!(target >= MIN_TARGET_SDK)) fail(`targetSdkVersion ${target} is below Google Play's ${MIN_TARGET_SDK}`);
  if (!(compile >= target)) fail("compileSdkVersion is below targetSdkVersion");
  if (!(minimum >= 24)) fail(`minSdkVersion ${minimum} unexpected`);

  // Versions come from the build, never hard-coded; signing comes from outside the repo.
  if (!/versionCode looharVersionCode/.test(gradle)) fail("versionCode is not taken from LOOHAR_VERSION_CODE");
  if (!/versionName looharVersionName/.test(gradle)) fail("versionName is not taken from LOOHAR_VERSION_NAME");
  if (!gradle.includes("LOOHAR_ANDROID_KEYSTORE_PROPERTIES")) fail("signing is not read from LOOHAR_ANDROID_KEYSTORE_PROPERTIES");
  if (/storePassword\s+["'][^"']+["']|keyPassword\s+["'][^"']+["']/.test(gradle)) fail("a signing password is written in build.gradle");
  return problems;
}

export function checkRepoSecrets(base = root) {
  const problems = [];
  let files = [];
  try {
    files = execFileSync("git", ["ls-files"], { cwd: base, encoding: "utf8" }).split("\n");
  } catch {
    return ["could not list tracked files"];
  }
  for (const file of files) {
    if (/\.(jks|keystore|p12|pfx)$/i.test(file) || /keystore\.properties$/.test(file)) problems.push(`signing material is tracked: ${file}`);
  }
  return problems;
}

function walk(directory, visit) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) walk(path, visit);
    else visit(path);
  }
}

// Every onrender.com host in a built artifact, with the files it appears in.
export function findApiHosts(directory) {
  const found = new Map();
  const pattern = /[a-z0-9][a-z0-9-]*\.onrender\.com|api\.loohar\.com/gi;
  walk(directory, (file) => {
    if (statSync(file).size > 20 * 1024 * 1024) return;
    const text = readFileSync(file).toString("latin1");
    for (const match of text.matchAll(pattern)) {
      const host = match[0].toLowerCase();
      if (!found.has(host)) found.set(host, new Set());
      found.get(host).add(file);
    }
  });
  return found;
}

export function checkEnvironmentHosts(directory, environment) {
  // A local test build must not be able to reach any hosted API.
  if (environment === "local") return [...findApiHosts(directory).keys()].map((host) => `local build contains hosted API host ${host}`);
  if (!API_HOSTS[environment]) return [`unknown environment ${environment}`];
  const allowed = API_HOSTS[environment];
  const found = findApiHosts(directory);
  const problems = [];
  for (const host of found.keys()) {
    if (host !== allowed) problems.push(`${environment} build contains foreign API host ${host}`);
  }
  if (!found.has(allowed)) problems.push(`${environment} build does not contain its API host ${allowed}`);
  return problems;
}

export function scanTarget(target, environment) {
  if (statSync(target).isDirectory()) return checkEnvironmentHosts(target, environment);
  const out = mkdtempSync(join(tmpdir(), "loohar-scan-"));
  try {
    execFileSync("unzip", ["-q", "-o", target, "-d", out]);
    return checkEnvironmentHosts(out, environment);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [command, ...rest] = process.argv.slice(2);
  let problems = [];
  if (command === "static") {
    for (const app of Object.keys(APPS)) problems.push(...checkProject(app));
    problems.push(...checkRepoSecrets());
  } else if (command === "scan") {
    const envIndex = rest.indexOf("--env");
    const environment = envIndex >= 0 ? rest[envIndex + 1] : "";
    const targets = rest.filter((value, index) => index !== envIndex && index !== envIndex + 1);
    if (!targets.length) problems.push("no target given");
    for (const target of targets) {
      if (!existsSync(target)) problems.push(`${target} does not exist`);
      else problems.push(...scanTarget(target, environment).map((p) => `${target}: ${p}`));
    }
  } else {
    console.error("Usage: android-release-guard.mjs static | scan --env staging|production <path...>");
    process.exit(2);
  }
  if (problems.length) {
    console.error("Android release guard FAILED:");
    for (const problem of problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  console.log(`Android release guard passed (${command}).`);
}
