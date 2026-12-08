// Puts the staging web access link into the macOS Keychain. The link is read from standard input, so it is
// never a process argument or a file.
//   pbpaste | node scripts/store-staging-share-link.mjs
import { readFileSync } from "node:fs";
import { saveShareLink } from "./lib/credential-store.mjs";

if (process.stdin.isTTY) { console.error("usage: pbpaste | node scripts/store-staging-share-link.mjs"); process.exit(2); }
saveShareLink(readFileSync(0, "utf8").trim());
console.log("Staging access link stored in the Keychain.");
