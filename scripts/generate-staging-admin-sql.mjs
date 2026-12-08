// Generates SQL that creates short-lived STAGING platform administrators for automated security tests, and a
// manifest with addresses and roles only. Passwords go to the macOS Keychain; the SQL holds only bcrypt hashes.
// --dry-store skips the Keychain (tests).
//   node scripts/generate-staging-admin-sql.mjs [--hours 48] [--out <dir>]
// Run the SQL in the STAGING Supabase SQL editor only. It refuses to run elsewhere (see the guard in the SQL).
import bcrypt from "bcrypt";
import crypto from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keychainBackend, secretName, writeManifest } from "./lib/credential-store.mjs";

const flag = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const hours = Math.min(Math.max(Number(flag("hours", 48)) || 48, 1), 168);
const outDir = flag("out", join(homedir(), "Documents/Loohar/Release"));
const run = crypto.randomBytes(3).toString("hex");
const accounts = [
  { label: "auto-owner-a", role: "PLATFORM_OWNER", minutes: hours * 60 },
  { label: "auto-owner-b", role: "PLATFORM_OWNER", minutes: hours * 60 },
  { label: "auto-support", role: "TECHNICAL_SUPPORT", minutes: hours * 60 },
  { label: "auto-auditor", role: "AUDITOR", minutes: hours * 60 },
  { label: "auto-short", role: "AUDITOR", minutes: 45 }
];
let sql = `-- LOOHAR STAGING ONLY: Supabase project ilazzxrscfoccvholchi. Do NOT run on production (project mgqeamdtcqhhcqqnyinb).
-- Short-lived platform administrators for automated security tests. Only bcrypt (cost 12) hashes are in this file.
-- Guards: aborts unless the database holds the staging certification restaurants and migration 20261206090000_account_access_expiry.
-- Roles are least privilege per test purpose. Each account expires on its own (accessExpiresAt); auto-short expires 45 minutes after this runs.
-- Two-step sign-in is enrolled by the test automation through the normal enrolment API (it is never bypassed).
-- Re-running is safe (on conflict do nothing). Cleanup: STAGING_SUPER_ADMINS_CLEANUP.sql.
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
const store = process.argv.includes("--dry-store") ? { set() {} } : keychainBackend();
const manifest = [];
for (const a of accounts) {
  const email = `staging-auto-${a.label.replace("auto-", "")}-${run}@example.test`;
  const password = `Lh!${crypto.randomBytes(14).toString("base64url")}9z`;
  const id = `stgauto${crypto.randomBytes(8).toString("hex")}`;
  const hash = await bcrypt.hash(password, 12);
  sql += `with created as (
  insert into "User" (id,email,name,role,"adminRole",status,"passwordHash","passwordChangedAt","accessExpiresAt","updatedAt")
  values ('${id}','${email}','Staging ${a.label}','SUPER_ADMIN','${a.role}','ACTIVE','${hash}',now(), now() + interval '${a.minutes} minutes', now())
  on conflict do nothing
  returning id, "adminRole"
)
insert into "AuditLog" (id, action, "entityType", "entityId", "metadataJson", "createdAt")
select 'audprov' || substr(md5(created.id), 1, 16), 'admin.provisioned.staging', 'User', created.id,
       jsonb_build_object('environment','staging','purpose','automated tests','adminRole', created."adminRole", 'expiresInMinutes', ${a.minutes}), now()
from created;
`;
  store.set(secretName(run, a.label, "password"), password);
  manifest.push({ label: a.label, email, role: a.role, id });
}
sql += `commit;
select regexp_replace(email, '-[0-9a-f]{6}@', '-xxxx@') as account, "adminRole", status, "accessExpiresAt" from "User" where email like 'staging-auto-%-${run}@example.test' order by email;
`;
mkdirSync(outDir, { recursive: true });
const sqlFile = join(outDir, "STAGING_AUTOMATION_ADMINS.sql");
writeFileSync(sqlFile, sql);
const dir = join(homedir(), ".loohar/staging-accounts");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const credFile = join(dir, `staging-auto-admins-${run}.json`);
writeManifest(credFile, { run, accounts: manifest });
console.log(`SQL: ${sqlFile}\nAccount list (no secrets): ${credFile}\nPasswords: macOS Keychain\nRun id: ${run}`);
