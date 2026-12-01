// Fails the build when a tracked file contains something shaped like a live credential.
// It reports the file, line and kind only: the matched text is never printed.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|host|db|postgres)$/i;
const PLACEHOLDER = /example|placeholder|changeme|change_me|your[_-]|xxxx|\.\.\.|<|\$\{|\.invalid|\.test\b|redacted|dummy|fake|sample|PROJECT_REF|aws-REGION/i;

export const RULES = [
  { name: "private key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----\s*[A-Za-z0-9+/]{20}/g },
  { name: "Stripe live key", pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g },
  { name: "Stripe test secret key", pattern: /\bsk_test_[A-Za-z0-9]{24,}/g },
  { name: "Stripe webhook secret", pattern: /\bwhsec_[A-Za-z0-9]{24,}/g },
  { name: "Supabase secret key", pattern: /\bsb_secret_[A-Za-z0-9_-]{20,}/g },
  { name: "Supabase access token", pattern: /\bsbp_[a-f0-9]{40}\b/g },
  { name: "signed service role token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, accept: (value) => {
    try {
      return JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).role === "service_role";
    } catch {
      return false;
    }
  } },
  { name: "database address with password", pattern: /\bpostgres(?:ql)?:\/\/[^\s:/@"'`]+:[^\s@"'`]+@[^\s/:"'`?]+/g, accept: (value) => !LOCAL_HOST.test(value.split("@").pop()) },
  { name: "Render deploy hook", pattern: /https:\/\/api\.render\.com\/deploy\/srv-[a-z0-9]+\?key=[A-Za-z0-9_-]{8,}/g },
  { name: "GitHub token", pattern: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}/g },
  { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "email service key", pattern: /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{30,}|\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}/g }
];

export function scanText(text) {
  const findings = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      if (PLACEHOLDER.test(match[0]) || (rule.accept && !rule.accept(match[0]))) continue;
      findings.push({ rule: rule.name, line: text.slice(0, match.index).split("\n").length });
    }
  }
  return findings;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  let count = 0;
  let scanned = 0;
  for (const file of files) {
    let text;
    try {
      if (statSync(file).size > 5 * 1024 * 1024) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    scanned += 1;
    for (const finding of scanText(text)) {
      count += 1;
      console.error(`${file}:${finding.line} ${finding.rule}`);
    }
  }
  console.log(`Secret scan: ${scanned} files, ${count} finding${count === 1 ? "" : "s"}.`);
  process.exit(count ? 1 : 0);
}
