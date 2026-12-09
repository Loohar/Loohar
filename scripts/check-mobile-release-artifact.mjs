// Fails when a mobile build that is meant for release could talk plain HTTP, carries a debug or
// local-server override, or contains test accounts.
//   node scripts/check-mobile-release-artifact.mjs <app.apk | App.app>
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const target = process.argv[2];
if (!target || !existsSync(target)) throw new Error("Give an .apk or a built .app folder.");
const android = target.endsWith(".apk");
let root = target;
if (android) {
  root = mkdtempSync(join(tmpdir(), "loohar-artifact-"));
  execFileSync("unzip", ["-q", "-o", target, "-d", root]);
}
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed += 1; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`); };
const files = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});

const assets = android ? join(root, "assets") : root;
const config = JSON.parse(readFileSync(join(assets, "capacitor.config.json"), "utf8"));
check("no development server override", !config.server?.url && !config.server?.cleartext, config.server?.url);
check("web view debugging not forced on", config.android?.webContentsDebuggingEnabled !== true);

if (android) {
  const sdk = process.env.ANDROID_HOME || "/opt/homebrew/share/android-commandlinetools";
  const aapt = join(sdk, "build-tools", readdirSync(join(sdk, "build-tools")).sort().pop(), "aapt2");
  const dump = (file) => execFileSync(aapt, ["dump", "xmltree", "--file", file, target], { encoding: "utf8" });
  const manifest = dump("AndroidManifest.xml");
  check("manifest refuses cleartext traffic", /usesCleartextTraffic\(0x[0-9a-f]+\)=false/.test(manifest));
  check("not debuggable", !/android:debuggable\(0x[0-9a-f]+\)=true/.test(manifest));
  // Release builds shorten resource file names, so ask the resource table where the policy file is.
  const table = execFileSync(aapt, ["dump", "resources", target], { encoding: "utf8", maxBuffer: 5e7 });
  const policyFile = /xml\/network_security_config\s*\n\s*\(\)\s+\(file\)\s+(\S+)/.exec(table)?.[1];
  const network = policyFile ? dump(policyFile) : "";
  check("network policy refuses cleartext with no exceptions", /cleartextTrafficPermitted="?false/.test(network) && !/cleartextTrafficPermitted="?true/.test(network) && !network.includes("domain-config"));
} else {
  const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", join(root, "Info.plist")], { encoding: "utf8" }));
  const ats = plist.NSAppTransportSecurity || {};
  check("no App Transport Security exception", !ats.NSAllowsArbitraryLoads && !ats.NSAllowsArbitraryLoadsInWebContent && !ats.NSExceptionDomains);
}

const web = files(join(assets, "public")).filter((f) => /\.(js|json|html|css)$/.test(f));
const text = web.map((f) => readFileSync(f, "utf8")).join("\n");
check("web bundle present", web.length > 0 && text.length > 100_000, `${web.length} files`);
const local = text.match(/(http|ws):\/\/(127\.0\.0\.1|10\.0\.2\.2|localhost):\d+/g);
check("no local server address", !local, [...new Set(local || [])].join(" "));
check("no test accounts", !/@(demo\.)?example\.test/.test(text));
check("no secret key material", !/sk_(live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY/.test(text));
if (config.appId === "com.loohar.pos") {
  const plugins = android ? readFileSync(join(assets, "capacitor.plugins.json"), "utf8") : JSON.stringify(config);
  check("secure storage plugin is built in", /aparajita|SecureStorage/i.test(plugins));
  check("register credential code is in the bundle", text.includes("deviceCredential"));
}
if (android) rmSync(root, { recursive: true, force: true });
console.log(failed ? `${failed} check(s) failed` : "release artifact checks passed");
process.exit(failed ? 1 : 0);
