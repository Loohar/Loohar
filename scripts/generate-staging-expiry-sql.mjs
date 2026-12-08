// Generates SQL that creates dedicated, short-lived STAGING accounts for the account-expiry and revocation certification
// (EXP-03 boundary tests, EXP-05 unused refresh token, revocation), plus a manifest with addresses and roles only (passwords go to the macOS Keychain).
//   node scripts/generate-staging-expiry-sql.mjs [--out <dir>]   (--dry-store skips the Keychain, for tests)
// Run the SQL in the STAGING Supabase SQL editor only (project ilazzxrscfoccvholchi). The SQL holds only bcrypt hashes.
// Expiry times are relative to when the SQL runs; the test reads each account's accessExpiresAt from the API, so no clock is assumed.
import bcrypt from "bcrypt";
import crypto from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keychainBackend, memoryBackend, secretName, writeManifest } from "./lib/credential-store.mjs";

const flag = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const outDir = flag("out", join(homedir(), "Documents/Loohar/Release"));
const run = crypto.randomBytes(3).toString("hex");
const store = process.argv.includes("--dry-store") ? memoryBackend() : keychainBackend();
const manifest = [];
// --accounts "exp-ui=35" creates only the named accounts (label=minutes), for the browser expiry test.
const custom = flag("accounts", "");
const accounts = custom ? custom.split(",").map((x) => { const [label, minutes] = x.split("="); return { label, minutes: Number(minutes) }; }) : [
  { label: "exp-b1", minutes: 20 }, { label: "exp-b2", minutes: 22 }, { label: "exp-b3", minutes: 24 },   // boundary, repeated three times
  { label: "exp-r1", minutes: 21 }, { label: "exp-r2", minutes: 23 },                                       // unused refresh token after expiry
  { label: "exp-v1", minutes: 180 }, { label: "exp-v2", minutes: 180 }                                      // revocation by an owner
];
if (accounts.some((a) => !/^exp-[a-z0-9-]+$/.test(a.label || "") || !Number.isInteger(a.minutes) || a.minutes < 1)) {
  console.error("--accounts takes exp-<name>=<minutes>[,...]");
  process.exit(2);
}
let sql = `-- LOOHAR STAGING ONLY: Supabase project ilazzxrscfoccvholchi. Do NOT run on production (project mgqeamdtcqhhcqqnyinb).
-- Dedicated temporary AUDITOR-role administrators for the account expiry and revocation certification (run ${run}).
-- Only bcrypt (cost 12) hashes are in this file. Two-step is enrolled by the test through the normal API (never bypassed).
-- Expiry: exp-b1..b3 20-24 minutes and exp-r1..r2 21-23 minutes after this SQL runs; run the test within 5 minutes of running it.
-- Safe to re-run (on conflict do nothing). Remove with STAGING_SUPER_ADMINS_CLEANUP.sql (see its exp-% section).
begin;
do $$
begin
  if not exists (select 1 from "Restaurant" where slug like 'pilot-cert-%') then
    raise exception 'Refusing to run: this does not look like the staging database.';
  end if;
  if not exists (select 1 from _prisma_migrations where migration_name = '20261206090000_account_access_expiry' and finished_at is not null) then
    raise exception 'Refusing to run: migration 20261206090000_account_access_expiry is missing.';
  end if;
end $$;
`;
for (const a of accounts) {
  const email = `staging-${a.label}-${run}@example.test`;
  const password = `Lh!${crypto.randomBytes(14).toString("base64url")}9z`;
  const id = `stgexp${crypto.randomBytes(8).toString("hex")}`;
  const hash = await bcrypt.hash(password, 12);
  sql += `with created as (
  insert into "User" (id,email,name,role,"adminRole",status,"passwordHash","passwordChangedAt","accessExpiresAt","updatedAt")
  values ('${id}','${email}','Staging ${a.label}','SUPER_ADMIN','AUDITOR','ACTIVE','${hash}',now(), now() + interval '${a.minutes} minutes', now())
  on conflict do nothing
  returning id
)
insert into "AuditLog" (id, action, "entityType", "entityId", "metadataJson", "createdAt")
select 'audexp' || substr(md5(created.id), 1, 16), 'admin.provisioned.staging', 'User', created.id,
       jsonb_build_object('environment','staging','purpose','expiry certification','adminRole','AUDITOR','expiresInMinutes', ${a.minutes}), now()
from created;
`;
  store.set(secretName(run, a.label, "password"), password);
  manifest.push({ label: a.label, email, role: "AUDITOR", id });
}
sql += `commit;
select regexp_replace(email, '-[0-9a-f]{6}@', '-xxxx@') as account, "adminRole", status, "accessExpiresAt", now() as database_now
from "User" where email like 'staging-exp-%-${run}@example.test' order by "accessExpiresAt";
`;
mkdirSync(outDir, { recursive: true });
const sqlFile = join(outDir, "STAGING_EXPIRY_ACCOUNTS.sql");
writeFileSync(sqlFile, sql);
const dir = join(homedir(), ".loohar/staging-accounts");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const manifestFile = join(dir, `staging-expiry-${run}.json`);
writeManifest(manifestFile, { run, accounts: manifest });
console.log(`SQL: ${sqlFile}\nAccount list (no secrets): ${manifestFile}\nPasswords: macOS Keychain\nRun id: ${run}`);
