// Builds installable Android artifacts for the Loohar apps.
//
//   node scripts/build-android-apps.mjs --app pos|driver|restaurant|all --env staging|production|local [--release]
//
// "local" is a debug-only build against an API on this machine. Android refuses plain http, so for
// that build alone a debug-only network rule for loopback is written, and removed again afterwards.
//
// Debug builds produce an APK for an emulator or a device with USB debugging.
//
// --release produces a SIGNED APK that a restaurant can download and install directly. This is the
// downloadable POS: it needs no Google Play account and no licence, only a signing key, because
// Android installs any correctly signed APK once the device allows installs from that source.
//
// --bundle produces an AAB instead, which is the format Google Play requires and is useless outside
// it. That path additionally needs a Play developer account, which is an owner action.
//
// Signing comes from LOOHAR_ANDROID_KEYSTORE_PROPERTIES (see scripts/android-keystore.mjs). A
// release build without it is refused rather than shipped unsigned, because an unsigned artifact
// looks like a real one and cannot be installed.
//
// Everything this script needs is installed except the Android SDK licence, which must be accepted
// by a person. The script checks for it first and prints the exact command rather than failing deep
// inside Gradle.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkProject, scanTarget } from "./android-release-guard.mjs";

const APPS = ["pos", "driver", "restaurant", "customer"];
const root = resolve(import.meta.dirname, "..");

// Android compares versionCode to decide what is an update, so it must only ever increase. The
// number of commits reachable from HEAD does exactly that and needs nothing stored anywhere. Every
// build before this one shipped versionCode 1, which meant "newer version" had no meaning at all.
function versionFromHistory() {
  try {
    const count = Number(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8" }).trim());
    if (!Number.isFinite(count) || count <= 0) throw new Error("no history");
    return { code: String(count), name: `1.0.${count}` };
  } catch {
    // Without history there is no safe increasing number, and shipping 1 again would make the next
    // real build look like a downgrade to Android.
    console.error("Cannot read the commit count, so no version can be assigned. Build from a git checkout.");
    process.exit(2);
  }
}
const version = versionFromHistory();

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const release = process.argv.includes("--release");
const bundle = process.argv.includes("--bundle");
const environment = argument("env", "staging");
const selected = argument("app", "all");
const apps = selected === "all" ? APPS : [selected];
if (!apps.every((app) => APPS.includes(app))) {
  console.error(`Unknown --app ${selected}. Use ${APPS.join(", ")} or all.`);
  process.exit(1);
}

function firstExisting(paths) {
  return paths.find((candidate) => candidate && existsSync(candidate)) || "";
}

const javaHome = process.env.JAVA_HOME || firstExisting([
  "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
  "/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home"
]);
const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || firstExisting([
  "/opt/homebrew/share/android-commandlinetools",
  join(process.env.HOME || "", "Library/Android/sdk")
]);

// The newest installed build-tools, so apksigner can be found without hard-coding a version.
function buildToolsVersion(sdkRoot) {
  try {
    return readdirSync(join(sdkRoot, "build-tools")).sort().pop() || "";
  } catch {
    return "";
  }
}

const problems = [];
if (!javaHome) problems.push("JDK 21 not found. Install it with: brew install openjdk@21");
if ((release || bundle) && !process.env.LOOHAR_ANDROID_KEYSTORE_PROPERTIES) {
  problems.push([
    "A release build must be signed, or it cannot be installed.",
    "Create the signing key once:",
    "",
    "  node scripts/android-keystore.mjs",
    "",
    "then point the build at it:",
    "",
    "  export LOOHAR_ANDROID_KEYSTORE_PROPERTIES=$HOME/.loohar/android/keystore.properties"
  ].join("\n"));
}
if ((release || bundle) && process.env.LOOHAR_ANDROID_KEYSTORE_PROPERTIES && !existsSync(process.env.LOOHAR_ANDROID_KEYSTORE_PROPERTIES)) {
  // Gradle would otherwise skip signing silently and produce an unsigned artifact.
  problems.push("LOOHAR_ANDROID_KEYSTORE_PROPERTIES points at a file that does not exist.");
}
for (const app of apps) problems.push(...checkProject(app));
if (!androidHome) problems.push("Android SDK not found. Install it with: brew install --cask android-commandlinetools");

// The licence is recorded as files under <sdk>/licenses. Only a person may accept it.
const licenceDir = androidHome ? join(androidHome, "licenses") : "";
const licencesAccepted = licenceDir && existsSync(licenceDir) && readdirSync(licenceDir).length > 0;
if (androidHome && !licencesAccepted) {
  problems.push([
    "The Android SDK licence has not been accepted. This is an owner action: Loohar will not accept a",
    "licence agreement on the owner's behalf. Run this once, read it, and accept:",
    "",
    `  yes | ${join(androidHome, "cmdline-tools/latest/bin/sdkmanager")} --licenses`,
    "",
    "then install the build packages:",
    "",
    `  ${join(androidHome, "cmdline-tools/latest/bin/sdkmanager")} "platform-tools" "platforms;android-36" "build-tools;36.0.0"`
  ].join("\n"));
}

if (problems.length) {
  console.error("Android builds are not ready yet:\n");
  for (const problem of problems) console.error(`- ${problem}\n`);
  console.error("Everything else is prepared: once the above is done, this same command builds the APKs.");
  process.exit(2);
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) process.exit(result.status || 1);
}

if (environment === "local" && (release || bundle)) {
  console.error("A local build is for testing only and cannot be a release build.");
  process.exit(1);
}

// Cleartext to loopback, in the debug source set only. The committed configuration stays https-only.
const LOOPBACK_RULE = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain>127.0.0.1</domain>
        <domain>localhost</domain>
    </domain-config>
</network-security-config>
`;
function allowLoopback(appDir) {
  const debugSources = join(appDir, "android/app/src/debug");
  if (existsSync(debugSources)) {
    console.error(`${debugSources} already exists; remove it before a local build.`);
    process.exit(1);
  }
  mkdirSync(join(debugSources, "res/xml"), { recursive: true });
  writeFileSync(join(debugSources, "res/xml/network_security_config.xml"), LOOPBACK_RULE);
  const remove = () => rmSync(debugSources, { recursive: true, force: true });
  // "exit" also covers a failed build, which leaves through process.exit.
  process.once("exit", remove);
  return remove;
}

for (const app of apps) {
  const appDir = join(root, "apps/mobile", app);
  console.log(`\n== Loohar ${app} (Android, ${environment}) version ${version.name} (${version.code}) ==`);
  run("node", ["scripts/build-native-apps.mjs", "--app", app, "--env", environment], {
    cwd: root,
    env: {
      ...process.env,
      LOOHAR_APP_PACKAGE: `com.loohar.${app}`,
      LOOHAR_VERSION_CODE: version.code,
      LOOHAR_VERSION_NAME: version.name
    }
  });

  // The bundle just written must carry only this environment's API host.
  const hostProblems = scanTarget(join(appDir, "www"), environment);
  if (hostProblems.length) {
    console.error(`Refusing to build ${app}: ${hostProblems.join("; ")}`);
    process.exit(1);
  }

  const task = bundle ? "bundleRelease" : (release ? "assembleRelease" : "assembleDebug");
  const removeLoopbackRule = environment === "local" ? allowLoopback(appDir) : null;
  run("./gradlew", [task, "--no-daemon"], {
    cwd: join(appDir, "android"),
    env: {
      ...process.env,
      JAVA_HOME: javaHome,
      ANDROID_HOME: androidHome,
      ANDROID_SDK_ROOT: androidHome,
      LOOHAR_VERSION_CODE: version.code,
      LOOHAR_VERSION_NAME: version.name
    }
  });
  removeLoopbackRule?.();

  const outputs = bundle
    ? join(appDir, "android/app/build/outputs/bundle/release")
    : join(appDir, "android/app/build/outputs/apk", release ? "release" : "debug");
  const artifacts = existsSync(outputs) ? readdirSync(outputs).filter((name) => /\.(apk|aab)$/.test(name)) : [];
  let sha = "";
  try {
    sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim().slice(0, 12);
  } catch {
    sha = "unknown";
  }
  for (const artifact of artifacts) {
    const path = join(outputs, artifact);
    const artifactProblems = scanTarget(path, environment);
    if (artifactProblems.length) {
      console.error(`Refusing to report ${artifact} as built: ${artifactProblems.join("; ")}`);
      process.exit(1);
    }
    // An unsigned artifact cannot be installed, so verify rather than trust the build.
    if (release || bundle) {
      // apksigner verifies APKs only; an AAB is a signed jar and is checked with the JDK's jarsigner.
      const isBundle = artifact.endsWith(".aab");
      const verified = isBundle
        ? spawnSync(join(javaHome, "bin/jarsigner"), ["-verify", "-certs", path], { encoding: "utf8" })
        : spawnSync(join(androidHome, `build-tools/${buildToolsVersion(androidHome)}/apksigner`), ["verify", "--print-certs", path], { encoding: "utf8" });
      const okBundle = isBundle && /jar verified/.test(String(verified.stdout));
      if (isBundle ? !okBundle : verified.status !== 0) {
        console.error(`Refusing to report ${artifact} as built: it is not correctly signed.`);
        console.error(String(verified.stderr || verified.stdout).slice(0, 400));
        process.exit(1);
      }
      let digest = (String(verified.stdout).match(/SHA-256 digest: (\S+)/) || [])[1] || "";
      if (!digest && isBundle) {
        const cert = spawnSync(join(javaHome, "bin/keytool"), ["-printcert", "-jarfile", path], { encoding: "utf8" });
        digest = (String(cert.stdout).match(/SHA256: ([0-9A-F:]+)/) || [])[1] || "unknown";
      }
      digest = digest || "unknown";
      console.log(`Built ${path}  (${environment}, ${sha})`);
      console.log(`      signed, certificate SHA-256 ${digest}`);
    } else {
      console.log(`Built ${path}  (${environment}, ${sha})`);
    }
  }
  if (!artifacts.length) console.warn(`No artifact found in ${outputs}.`);
}
