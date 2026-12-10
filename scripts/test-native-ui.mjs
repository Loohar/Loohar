// Drives the installed Loohar apps through their real interface on an iOS Simulator.
//
//   node scripts/test-native-ui.mjs --app pos|driver|restaurant|all [--env local|staging|production]
//
// The default is "local": an API on this machine (LOOHAR_LOCAL_API_ORIGIN, default
// http://127.0.0.1:5731, started with ALLOW_NATIVE_APP_ORIGINS=true). A hosted environment is only
// used when it is named. LOOHAR_SIMULATOR_UDID picks a particular simulator.
//
// A launch screenshot proves only that a process started. This builds the app, installs it on a
// simulator, and runs XCUITest against the live view hierarchy: the sign-in screen the app routes
// to, the fields a person types into, and the app's own live-API indicator, which it fills in from a
// real request to the environment it was built for.
//
// The tests live in apps/mobile/uitests, deliberately outside the Capacitor projects, because
// `npx cap add ios` regenerates those from a template and would discard a target added there. The
// Xcode project is generated from project.yml by XcodeGen, so it is a build artifact, not source.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const APPS = { pos: "com.loohar.pos", driver: "com.loohar.driver", restaurant: "com.loohar.restaurant" };
const root = resolve(import.meta.dirname, "..");
const uiTestDir = join(root, "apps/mobile/uitests");
// Build output stays inside this checkout. It used to be a fixed folder in the system temp directory,
// shared by every checkout: macOS deletes old files there, which emptied the cached Swift packages but
// left Xcode's record of them, and every later build stopped with exit 74 ("Could not resolve package
// dependencies").
const buildDir = join(root, ".native-build");

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const environment = argument("env", "local");
const selected = argument("app", "all");
const apps = selected === "all" ? Object.keys(APPS) : [selected];
if (!apps.every((app) => APPS[app])) {
  console.error(`Unknown --app ${selected}. Use ${Object.keys(APPS).join(", ")} or all.`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) process.exit(result.status || 1);
}
function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", ...options }).trim();
}
// Long builds write to a log file. On failure the errors are shown, never discarded.
function runLogged(logName, command, args, options = {}) {
  mkdirSync(join(buildDir, "logs"), { recursive: true });
  const logFile = join(buildDir, "logs", logName);
  const log = openSync(logFile, "w");
  const result = spawnSync(command, args, { ...options, stdio: ["ignore", log, log] });
  closeSync(log);
  if (result.status !== 0) {
    const lines = readFileSync(logFile, "utf8").split("\n");
    const errors = lines.filter((line) => /error:|Could not resolve|BUILD FAILED/i.test(line)).slice(0, 15);
    console.error(`${command} exited with ${result.status}. Full log: ${logFile}`);
    console.error((errors.length ? errors : lines.slice(-30)).join("\n"));
    process.exit(result.status || 1);
  }
}

if (environment === "local") {
  const origin = process.env.LOOHAR_LOCAL_API_ORIGIN || "http://127.0.0.1:5731";
  const healthy = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false);
  if (!healthy) {
    console.error(`No API is answering at ${origin}/health. Start a local API (with ALLOW_NATIVE_APP_ORIGINS=true) first.`);
    process.exit(2);
  }
}

if (!existsSync("/Applications/Xcode.app")) {
  console.error("Xcode is required to drive the apps. Install it, or run the network-contract certification instead:");
  console.error("  node scripts/certify-pilot-staging.mjs --as-native-app capacitor://localhost");
  process.exit(2);
}
try {
  capture("which", ["xcodegen"]);
} catch {
  console.error("XcodeGen is required to generate the UI test project: brew install xcodegen");
  process.exit(2);
}

// Reuse a booted simulator when there is one, so a person watching can see the run.
function simulatorUdid() {
  const devices = JSON.parse(capture("xcrun", ["simctl", "list", "devices", "available", "-j"])).devices;
  const all = Object.entries(devices).filter(([runtime]) => runtime.includes("iOS")).flatMap(([, list]) => list);
  const wanted = process.env.LOOHAR_SIMULATOR_UDID;
  const chosen = all.find((device) => (wanted ? device.udid === wanted : device.state === "Booted"));
  if (chosen?.state === "Booted") return chosen.udid;
  const iphone = wanted ? chosen : all.find((device) => device.name.startsWith("iPhone"));
  if (!iphone) {
    console.error("No iOS Simulator is available. Install an iOS runtime in Xcode.");
    process.exit(2);
  }
  run("xcrun", ["simctl", "boot", iphone.udid]);
  spawnSync("xcrun", ["simctl", "bootstatus", iphone.udid, "-b"], { stdio: "ignore" });
  return iphone.udid;
}

const udid = simulatorUdid();

// The bundle identifier reaches the tests through the scheme, regenerated per app. The documented
// TEST_RUNNER_<NAME> build setting silently does nothing here — nothing with that prefix arrives in
// the runner — and because the tests fall back to a default bundle id, that failure looked like a
// pass. Asking for an app that is not installed must fail, and now does.
function generateProject(bundleId) {
  run("xcodegen", ["generate"], { cwd: uiTestDir, env: { ...process.env, LOOHAR_APP_BUNDLE_ID: bundleId } });
}

// The signed-in test is not fed any account. XcodeGen would write the password, two-step key and PIN into the
// generated scheme, and XCUITest records typed text in its logs, so there is no safe way to hand them over yet.
console.log("The signed-in UI test will skip: this harness does not pass account secrets to Xcode.");

const failures = [];
for (const app of apps) {
  const bundleId = APPS[app];
  console.log(`\n== Loohar ${app} (${bundleId}, ${environment}) ==`);
  run("node", ["scripts/build-native-apps.mjs", "--app", app, "--env", environment], { cwd: root });

  const derivedData = join(buildDir, `ios-${app}`);
  runLogged(`ios-${app}-build.log`, "xcodebuild", [
    "-project", "App.xcodeproj", "-scheme", "App", "-configuration", "Debug",
    "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator",
    "-derivedDataPath", derivedData,
    // Without this, a non-interactive xcodebuild waits silently on a Keychain prompt.
    "-packageAuthorizationProvider", "netrc",
    "-skipPackagePluginValidation", "-skipMacroValidation",
    // Ad-hoc signature ("Sign to Run Locally"): no certificate or team, simulator only. An app built
    // with signing switched off cannot use the Keychain, so it forgets the register's activation as
    // soon as it restarts.
    "CODE_SIGN_IDENTITY=-", "build"
  ], { cwd: join(root, "apps/mobile", app, "ios/App") });

  const appBundle = join(derivedData, "Build/Products/Debug-iphonesimulator/App.app");
  run("xcrun", ["simctl", "install", udid, appBundle]);

  generateProject(bundleId);
  const test = spawnSync("xcodebuild", [
    "test", "-project", "LooharUITests.xcodeproj", "-scheme", "LooharUITests",
    "-destination", `platform=iOS Simulator,id=${udid}`,
    "-derivedDataPath", join(buildDir, "ios-uitest-runner"),
    "CODE_SIGNING_ALLOWED=NO"
  ], { cwd: uiTestDir, encoding: "utf8", maxBuffer: 100 * 1024 * 1024 });
  writeFileSync(join(buildDir, "logs", `ios-${app}-uitest.log`), `${test.stdout}\n${test.stderr}`);

  const passed = [...String(test.stdout).matchAll(/Test Case '-\[\S+ (\w+)\]' passed/g)].map((match) => match[1]);
  const skipped = [...String(test.stdout).matchAll(/Test Case '-\[\S+ (\w+)\]' skipped/g)].map((match) => match[1]);
  const failed = [...String(test.stdout).matchAll(/Test Case '-\[\S+ (\w+)\]' failed/g)].map((match) => match[1]);
  for (const name of passed) console.log(`  PASS  ${name}`);
  for (const name of skipped) console.log(`  SKIP  ${name}`);
  for (const name of failed) console.log(`  FAIL  ${name}`);
  if (test.status !== 0 || failed.length) {
    failures.push(app);
    console.error(`  ${app}: UI tests failed. Full log follows.\n${String(test.stdout).slice(-4000)}`);
  }
}

if (failures.length) {
  console.error(`\nUI certification failed for: ${failures.join(", ")}`);
  process.exit(1);
}
console.log(`\nUI certification passed for: ${apps.join(", ")}`);
