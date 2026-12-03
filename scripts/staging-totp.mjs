// Prints the current 6-digit two-step code for a staging account file made by
// provision-staging-accounts.mjs. Prints only the code, never the password or key.
import { readFileSync } from "node:fs";
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";
const file = process.argv[2];
if (!file) { console.error("usage: node scripts/staging-totp.mjs <account file>"); process.exit(2); }
const key = (readFileSync(file, "utf8").match(/^(?:two-step key|mfa secret):\s+(\S+)/m) || [])[1];
if (!key) { console.error("No two-step key in that file."); process.exit(1); }
console.log(generateTotp(base32Decode(key), totpStep()));
