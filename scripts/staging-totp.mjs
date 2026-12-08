// Prints the current 6-digit two-step code for a staging account. Prints only the code, never the password or key.
//   node scripts/staging-totp.mjs <manifest.json> [label]     (label defaults to the restaurant owner)
import { base32Decode, generateTotp, totpStep } from "../apps/api/src/services/mfaService.js";
import { openAccounts } from "./lib/credential-store.mjs";
const [file, label = "owner"] = process.argv.slice(2);
if (!file) { console.error("usage: node scripts/staging-totp.mjs <manifest.json> [label]"); process.exit(2); }
const set = openAccounts(file);
const key = set.mfa(set.accounts[label.replace("auto-", "")]);
if (!key) { console.error("No two-step key in the Keychain for that account."); process.exit(1); }
console.log(generateTotp(base32Decode(key.reveal()), totpStep()));
