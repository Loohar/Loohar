// Emergency platform administrator recovery. Disposable local database only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
let host = ""; try { host = new URL(databaseUrl).hostname; } catch {}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP super admin recovery DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test" });
const { prisma } = await import("../apps/api/src/config/prisma.js");
after(() => prisma.$disconnect());

const run = `rec${Date.now().toString(36)}`;
const secretHash = `hash-${randomBytes(12).toString("hex")}`;
const make = (label, role, status = "ACTIVE") => prisma.user.create({
  data: { email: `${label}-${run}@example.test`, name: label, role, status, passwordHash: secretHash, mfaEnabled: true, mfaSecret: "encrypted-placeholder", mfaSetupStatus: "ENABLED", mfaRecoveryCodes: { create: [{ codeHash: `${run}-${label}` }] } }
});
const script = fileURLToPath(new URL("../apps/api/prisma/recover-super-admin.js", import.meta.url));
const recover = (env) => new Promise((resolve) => execFile(process.execPath, [script], {
  env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, ...env }
}, (error, stdout, stderr) => resolve({ code: error?.code || 0, output: `${stdout}${stderr}` })));
const state = (id) => prisma.user.findUnique({ where: { id }, include: { mfaRecoveryCodes: true } });
const CONFIRM = "RESET_SUPER_ADMIN_TWO_STEP";

test("refuses without confirmation, for other roles, and for disabled administrators", async () => {
  const admin = await make("admin", "SUPER_ADMIN");
  const owner = await make("owner", "TENANT_OWNER");
  const disabled = await make("disabled", "SUPER_ADMIN", "DISABLED");
  for (const env of [
    { RECOVER_SUPER_ADMIN_EMAIL: admin.email },
    { RECOVER_SUPER_ADMIN_EMAIL: admin.email, RECOVER_CONFIRM: "yes" },
    { RECOVER_SUPER_ADMIN_EMAIL: owner.email, RECOVER_CONFIRM: CONFIRM },
    { RECOVER_SUPER_ADMIN_EMAIL: disabled.email, RECOVER_CONFIRM: CONFIRM },
    { RECOVER_CONFIRM: CONFIRM }
  ]) {
    assert.notEqual((await recover(env)).code, 0);
  }
  for (const user of [admin, owner, disabled]) assert.equal((await state(user.id)).mfaEnabled, true);
});

test("resets two-step sign-in only for the named administrator, leaves the password, and records it", async () => {
  const admin = await make("target", "SUPER_ADMIN");
  const bystander = await make("bystander", "SUPER_ADMIN");
  const result = await recover({ RECOVER_SUPER_ADMIN_EMAIL: admin.email.toUpperCase(), RECOVER_CONFIRM: CONFIRM });
  assert.equal(result.code, 0, result.output);
  assert.ok(!result.output.includes(secretHash) && !result.output.includes(admin.email), "output exposes no secret or full email");
  const changed = await state(admin.id);
  assert.deepEqual([changed.mfaEnabled, changed.mfaSecret, changed.mfaRecoveryCodes.length, changed.passwordHash, changed.sessionVersion], [false, null, 0, secretHash, 1]);
  assert.equal((await state(bystander.id)).mfaEnabled, true);
  assert.equal(await prisma.auditLog.count({ where: { actorUserId: admin.id, action: "auth.super_admin.emergency_recovery" } }), 1);
});
