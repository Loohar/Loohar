// Loohar environment discovery. READ-ONLY: it looks, it never installs, writes, signs in, or changes a
// resource, and it prints paths and versions but never environment values or credentials.
//
// Why it exists: an agent once reported "no Android SDK" after checking one default folder, although
// the SDK was installed elsewhere and the repository named it. The rule enforced here is that a
// "missing" verdict needs EVERY discovery channel checked without error; anything less is NOT VERIFIED.
//
//   node scripts/env-discover.mjs            human summary
//   node scripts/env-discover.mjs --json     machine-readable
//   node scripts/env-discover.mjs --strict   exit 1 if a required item is not VERIFIED
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const STATUS = Object.freeze({
  VERIFIED: "VERIFIED",
  NOT_VERIFIED: "NOT VERIFIED",
  ACCESS_BLOCKED: "ACCESS BLOCKED",
  MISSING: "MISSING",
  NOT_APPLICABLE: "NOT APPLICABLE"
});
const INVENTORY_STATUSES = new Set(["VERIFIED", "IMPLEMENTED", "PARTIALLY IMPLEMENTED", "NOT VERIFIED", "ACCESS BLOCKED", "MISSING", "FAILED", "NOT APPLICABLE"]);

// Real filesystem access, replaceable in tests. Every call reports an error instead of throwing, so a
// channel that could not be read is distinguishable from a channel that was read and found empty.
export function realFs() {
  return {
    exists: (path) => existsSync(path),
    list: (path) => { try { return { ok: true, entries: readdirSync(path) }; } catch (error) { return { ok: false, error: error.code || "ERROR" }; } },
    read: (path) => { try { return { ok: true, text: readFileSync(path, "utf8") }; } catch (error) { return { ok: false, error: error.code || "ERROR" }; } },
    isDir: (path) => { try { return statSync(path).isDirectory(); } catch { return false; } }
  };
}

function pathsMentionedIn(text) {
  // Absolute paths ending in an SDK-looking directory name, as written in repository documentation.
  return [...String(text).matchAll(/(\/[A-Za-z0-9._@+\-/]*?(?:android-commandlinetools|android-sdk|Android\/sdk|Android\/Sdk))/g)].map((match) => match[1]);
}

// ---- Android -----------------------------------------------------------------------------------
export function discoverAndroidSdk({ env = process.env, fs = realFs(), home = homedir(), repoRoot = ".", pathDirs = (env.PATH || "").split(":") } = {}) {
  const channels = [];
  const candidates = new Map(); // path -> where it was named
  const note = (name, ok, detail) => channels.push({ name, ok, detail });
  const add = (path, source) => { if (path && !candidates.has(path)) candidates.set(path, source); };

  for (const key of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    if (env[key]) add(env[key], `env ${key}`);
    note(`env ${key}`, true, env[key] ? "set" : "not set");
  }

  for (const dir of pathDirs.filter(Boolean)) {
    for (const tool of ["adb", "sdkmanager", "emulator"]) {
      if (fs.exists(join(dir, tool))) add(dir.replace(/\/(platform-tools|emulator|cmdline-tools\/[^/]+\/bin)$/, ""), `PATH has ${tool}`);
    }
  }
  note("PATH tools", true, "scanned");

  // Gradle configuration: local.properties files in the native projects.
  const mobileDir = join(repoRoot, "apps/mobile");
  const mobile = fs.list(mobileDir);
  if (mobile.ok) {
    for (const app of mobile.entries) {
      const file = fs.read(join(mobileDir, app, "android/local.properties"));
      const sdkDir = file.ok && /^sdk\.dir\s*=\s*(.+)$/m.exec(file.text);
      if (sdkDir) add(sdkDir[1].trim(), `local.properties (${app})`);
    }
    note("Gradle local.properties", true, `${mobile.entries.length} native projects read`);
  } else {
    note("Gradle local.properties", mobile.error === "ENOENT", mobile.error === "ENOENT" ? "no native projects folder" : `could not read: ${mobile.error}`);
  }

  // Repository build scripts and documentation: any SDK path they name is a candidate.
  let docsRead = 0;
  let docsOk = true;
  for (const rel of ["docs/mobile/NATIVE_APPS.md", "scripts/build-android-apps.mjs", "scripts/test-android-ui.mjs", "docs/releases/LOOHAR_BUILD_AND_INSTALL_STATUS.md"]) {
    const file = fs.read(join(repoRoot, rel));
    if (file.ok) { docsRead += 1; pathsMentionedIn(file.text).forEach((path) => add(path, `named in ${rel}`)); }
    else if (file.error !== "ENOENT") docsOk = false;
  }
  note("Repository docs and build scripts", docsOk && docsRead > 0, `${docsRead} files read`);

  // Well-known install locations: Homebrew (Apple silicon and Intel), Android Studio, manual installs.
  for (const path of ["/opt/homebrew/share/android-commandlinetools", "/usr/local/share/android-commandlinetools", "/opt/homebrew/share/android-sdk", join(home, "Library/Android/sdk"), join(home, "Android/Sdk"), "/usr/local/lib/android/sdk"]) add(path, "well-known location");
  note("Well-known locations", true, "checked");

  const found = [];
  for (const [path, source] of candidates) {
    if (!fs.isDir(path)) continue;
    const platforms = fs.list(join(path, "platforms"));
    const buildTools = fs.list(join(path, "build-tools"));
    const licenses = fs.list(join(path, "licenses"));
    found.push({
      path,
      namedBy: source,
      platforms: platforms.ok ? platforms.entries.filter((name) => name.startsWith("android-")).sort() : [],
      buildTools: buildTools.ok ? buildTools.entries.sort() : [],
      adb: fs.exists(join(path, "platform-tools/adb")),
      emulator: fs.exists(join(path, "emulator/emulator")),
      licensesAccepted: licenses.ok && licenses.entries.some((name) => name === "android-sdk-license"),
      avds: undefined
    });
  }
  const usable = found.find((sdk) => sdk.platforms.length && sdk.buildTools.length) || found[0] || null;
  const everyChannelRead = channels.every((channel) => channel.ok);
  let status;
  if (usable) status = STATUS.VERIFIED;
  else if (everyChannelRead) status = STATUS.MISSING;
  else status = STATUS.NOT_VERIFIED;
  return {
    item: "Android SDK",
    status,
    path: usable?.path || null,
    detail: usable,
    otherInstallations: found.filter((sdk) => sdk !== usable).map((sdk) => sdk.path),
    channelsChecked: channels,
    conclusive: status === STATUS.VERIFIED || status === STATUS.MISSING,
    note: status === STATUS.MISSING ? "Every discovery channel was read and none names an SDK." : status === STATUS.NOT_VERIFIED ? "At least one discovery channel could not be read; this is not proof the SDK is absent." : undefined,
    environmentVariablesSet: { ANDROID_HOME: Boolean(env.ANDROID_HOME), ANDROID_SDK_ROOT: Boolean(env.ANDROID_SDK_ROOT) }
  };
}

// ---- Java --------------------------------------------------------------------------------------
export function discoverJdks({ env = process.env, fs = realFs(), required = 21, javaHomeOutput = "" } = {}) {
  const homes = new Map();
  const add = (path, source) => { if (path && fs.isDir(path) && !homes.has(path)) homes.set(path, source); };
  if (env.JAVA_HOME) add(env.JAVA_HOME, "env JAVA_HOME");
  for (const line of String(javaHomeOutput).split("\n")) {
    const match = /(\/Library\/Java\/JavaVirtualMachines\/[^\s]+\/Contents\/Home)/.exec(line);
    if (match) add(match[1], "java_home registry");
  }
  const jvmDir = "/Library/Java/JavaVirtualMachines";
  const jvms = fs.list(jvmDir);
  if (jvms.ok) jvms.entries.forEach((name) => add(join(jvmDir, name, "Contents/Home"), "JavaVirtualMachines"));
  for (const brew of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    const entries = fs.list(brew);
    if (entries.ok) entries.entries.filter((name) => /^openjdk(@\d+)?$/.test(name)).forEach((name) => add(join(brew, name, "libexec/openjdk.jdk/Contents/Home"), "Homebrew"));
  }
  const all = [...homes].map(([path, source]) => {
    const release = fs.read(join(path, "release"));
    const version = release.ok && /JAVA_VERSION="?([\d.]+)/.exec(release.text);
    return { path, source, version: version ? version[1] : null, major: version ? Number(version[1].split(".")[0]) : null };
  });
  const match = all.find((jdk) => jdk.major === required);
  return {
    item: `JDK ${required}`,
    status: match ? STATUS.VERIFIED : all.length ? STATUS.MISSING : STATUS.NOT_VERIFIED,
    path: match?.path || null,
    installations: all,
    note: all.length > 1 ? "Several JDKs are installed; builds must pass the matching JAVA_HOME explicitly (the system default may be a different one)." : undefined,
    conclusive: Boolean(match)
  };
}

// ---- Infrastructure inventory ------------------------------------------------------------------
// The inventory records what was actually inspected. A plan or limit may be stated only when the entry
// names the exact resource and says how the plan was verified.
export function checkInventory(inventory, { now = new Date(), staleDays = 45 } = {}) {
  const problems = [];
  const resources = Array.isArray(inventory?.resources) ? inventory.resources : [];
  const prodByDomain = new Map();
  for (const entry of resources) {
    const id = `${entry.provider}/${entry.name || entry.id}`;
    for (const key of ["provider", "environment", "name", "status", "verifiedAt", "verifiedBy"]) if (!entry[key]) problems.push(`${id}: missing "${key}"`);
    if (entry.status && !INVENTORY_STATUSES.has(entry.status)) problems.push(`${id}: unknown status "${entry.status}"`);
    if (entry.status === "VERIFIED" && !entry.evidence) problems.push(`${id}: VERIFIED needs evidence`);
    if (entry.plan && !(entry.planVerified === true && entry.planEvidence)) problems.push(`${id}: a plan is stated without planVerified and planEvidence`);
    if (entry.plan && entry.accountScope === "personal" && entry.environment === "production") problems.push(`${id}: a personal account's plan cannot describe a production resource`);
    if (entry.status === "ACCESS BLOCKED" && entry.plan) problems.push(`${id}: ACCESS BLOCKED resources must not state a plan`);
    const age = entry.verifiedAt ? (now - new Date(entry.verifiedAt)) / 86400000 : Infinity;
    if (age > staleDays) problems.push(`${id}: verification is ${Number.isFinite(age) ? Math.floor(age) + " days" : "undated"} old (limit ${staleDays})`);
    if (entry.environment === "production" && entry.domain) {
      // The same provider must not claim one production domain for two resources. Different providers
      // legitimately share a domain (DNS, mail, website).
      const key = `${entry.provider}|${entry.domain}`;
      if (prodByDomain.has(key) && prodByDomain.get(key) !== id) problems.push(`${id}: ${entry.provider} maps production domain ${entry.domain} to two resources (also ${prodByDomain.get(key)})`);
      prodByDomain.set(key, id);
    }
    if (entry.environment === "staging" && entry.resourceId && resources.some((other) => other !== entry && other.environment === "production" && other.resourceId === entry.resourceId)) problems.push(`${id}: staging and production share resource id ${entry.resourceId}`);
  }
  return { item: "Infrastructure inventory", status: problems.length ? "FAILED" : STATUS.VERIFIED, problems, resources: resources.length };
}

// A claim about a plan, limit or capability must come from a resource the inventory has VERIFIED.
export function mayStateInfrastructureClaim(inventory, { provider, name }) {
  const entry = (inventory?.resources || []).find((item) => item.provider === provider && item.name === name);
  if (!entry) return { allowed: false, status: STATUS.NOT_VERIFIED, reason: "Resource is not in the inventory." };
  if (entry.status !== "VERIFIED" || !entry.planVerified) return { allowed: false, status: entry.status === "ACCESS BLOCKED" ? STATUS.ACCESS_BLOCKED : STATUS.NOT_VERIFIED, reason: "The resource's plan has not been verified." };
  return { allowed: true, status: STATUS.VERIFIED, plan: entry.plan };
}

// ---- Command-line tools ------------------------------------------------------------------------
function run(command, args) {
  try { return execFileSync(command, args, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch { return null; }
}

export function discoverTools() {
  const first = (text) => (text ? text.split("\n")[0].slice(0, 80) : null);
  const tool = (item, version) => ({ item, status: version ? STATUS.VERIFIED : STATUS.NOT_VERIFIED, version });
  const xcodeSelect = run("xcode-select", ["-p"]);
  const simulators = run("xcrun", ["simctl", "list", "devices", "available"]);
  const identities = run("security", ["find-identity", "-v", "-p", "codesigning"]);
  return [
    tool("Node.js", first(run("node", ["-v"]))),
    tool("npm", first(run("npm", ["-v"]))),
    tool("Git", first(run("git", ["--version"]))),
    tool("PostgreSQL client", first(run("psql", ["--version"]))),
    tool("Docker CLI", first(run("docker", ["--version"]))),
    { item: "Xcode", status: xcodeSelect ? STATUS.VERIFIED : STATUS.NOT_VERIFIED, activeDeveloperDirectory: xcodeSelect, version: first(run("xcodebuild", ["-version"])) },
    { item: "iOS simulators", status: simulators ? STATUS.VERIFIED : STATUS.NOT_VERIFIED, availableDevices: simulators ? simulators.split("\n").filter((line) => /\(([0-9A-F-]{36})\)/.test(line)).length : null },
    { item: "Apple code-signing identities on this Mac", status: identities === null ? STATUS.NOT_VERIFIED : STATUS.VERIFIED, count: identities === null ? null : Number((/(\d+) valid identities found/.exec(identities) || [0, 0])[1]), note: "Count only. Having a developer account does not mean this Mac holds its certificates." }
  ];
}

export function discoverEnvironment({ repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), ".."), env = process.env, fs = realFs() } = {}) {
  const inventoryFile = join(repoRoot, "docs/infrastructure/INFRASTRUCTURE_INVENTORY.json");
  const raw = fs.read(inventoryFile);
  let inventory = null;
  try { inventory = raw.ok ? JSON.parse(raw.text) : null; } catch { inventory = null; }
  const report = [
    discoverAndroidSdk({ env, fs, repoRoot }),
    discoverJdks({ env, fs, javaHomeOutput: run("/usr/libexec/java_home", ["-V"]) || "" }),
    ...discoverTools(),
    inventory ? checkInventory(inventory) : { item: "Infrastructure inventory", status: STATUS.NOT_VERIFIED, note: "docs/infrastructure/INFRASTRUCTURE_INVENTORY.json could not be read." }
  ];
  return { generatedAt: new Date().toISOString(), repoRoot, items: report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = discoverEnvironment();
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    for (const item of report.items) {
      const where = item.path || item.version || item.activeDeveloperDirectory || "";
      console.log(`${String(item.status).padEnd(15)} ${item.item}${where ? `  ${where}` : ""}`);
      if (item.note) console.log(`                ${item.note}`);
      for (const problem of item.problems || []) console.log(`                problem: ${problem}`);
    }
  }
  if (process.argv.includes("--strict") && report.items.some((item) => ["Android SDK", "JDK 21", "Node.js"].includes(item.item) && item.status !== STATUS.VERIFIED)) process.exit(1);
}
