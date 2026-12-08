// Generates SQL for the STAGING accounts the browser certification suite needs and does not already have:
// a Technical Support administrator (the earlier one was disabled by the support-revocation test). The file on disk lists addresses and roles only; passwords go to the macOS Keychain.
//   node scripts/generate-staging-browser-accounts-sql.mjs [--hours 8] [--out <dir>]   (--dry-store skips the Keychain, for tests)
// Ids start stgauto and e-mails start staging-auto-, so STAGING_SUPER_ADMINS_CLEANUP.sql removes them with the others.
import bcrypt from "bcrypt";
import crypto from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keychainBackend, memoryBackend, secretName, writeManifest } from "./lib/credential-store.mjs";

const flag = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const hours = Math.min(Math.max(Number(flag("hours", 8)) || 8, 1), 48);
const outDir = flag("out", join(homedir(), "Documents/Loohar/Release"));
const run = crypto.randomBytes(3).toString("hex");
const store = process.argv.includes("--dry-store") ? memoryBackend() : keychainBackend();
const manifest = [];
const accounts = [{ label: "auto-browser-support", role: "TECHNICAL_SUPPORT" }, { label: "auto-browser-auditor", role: "AUDITOR" }];
let sql = `-- LOOHAR STAGING ONLY: Supabase project ilazzxrscfoccvholchi. Do NOT run on production (project mgqeamdtcqhhcqqnyinb).
-- Administrators for the browser certification suite (run ${run}): Technical Support and Auditor, each expiring ${hours} hours after this runs.
-- Only bcrypt (cost 12) hashes are in this file. Two-step is enrolled by the suite through the normal screens (never bypassed).
-- Safe to re-run (on conflict do nothing). Removed by STAGING_SUPER_ADMINS_CLEANUP.sql.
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
  const id = `stgauto${crypto.randomBytes(8).toString("hex")}`;
  const hash = await bcrypt.hash(password, 12);
  sql += `with created as (
  insert into "User" (id,email,name,role,"adminRole",status,"passwordHash","passwordChangedAt","accessExpiresAt","updatedAt")
  values ('${id}','${email}','Staging ${a.label}','SUPER_ADMIN','${a.role}','ACTIVE','${hash}',now(), now() + interval '${hours} hours', now())
  on conflict do nothing
  returning id
)
insert into "AuditLog" (id, action, "entityType", "entityId", "metadataJson", "createdAt")
select 'audbrw' || substr(md5(created.id), 1, 16), 'admin.provisioned.staging', 'User', created.id,
       jsonb_build_object('environment','staging','purpose','browser certification','adminRole','${a.role}','expiresInHours', ${hours}), now()
from created;
`;
  store.set(secretName(run, a.label, "password"), password);
  manifest.push({ label: a.label, email, role: a.role, id });
}
sql += `commit;
select regexp_replace(email, '-[0-9a-f]{6}@', '-xxxx@') as account, "adminRole", status, "accessExpiresAt" from "User" where email like 'staging-auto-browser-%-${run}@example.test' order by email;
`;
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "STAGING_BROWSER_ACCOUNTS.sql"), sql);
const dir = join(homedir(), ".loohar/staging-accounts");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const manifestFile = join(dir, `staging-browser-${run}.json`);
writeManifest(manifestFile, { run, accounts: manifest });
console.log(`SQL: ${join(outDir, "STAGING_BROWSER_ACCOUNTS.sql")}\nAccount list (no secrets): ${manifestFile}\nPasswords: macOS Keychain\nRun id: ${run}`);
