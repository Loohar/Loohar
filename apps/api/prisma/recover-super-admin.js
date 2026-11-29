// Emergency recovery for a platform administrator who has lost both the authenticator app and the
// recovery codes. The admin portal deliberately cannot reset another platform administrator, so this
// runs only for someone who already holds the database connection string.
//
//   RECOVER_SUPER_ADMIN_EMAIL=owner@example.com \
//   RECOVER_CONFIRM=RESET_SUPER_ADMIN_TWO_STEP \
//   npm run auth:recover-super-admin
//
// It removes two-step sign-in and its recovery codes and signs the account out everywhere. It does
// not read, set or print any password, code or token. In production the account must enrol two-step
// sign-in again at the next sign-in. If the password is also lost, use "Forgot password".
import { createPrismaClient, databaseSummary, maskEmail, normalizeEmail, recordScriptAudit, requiredEnv } from "./auth-script-utils.js";

const CONFIRMATION = "RESET_SUPER_ADMIN_TWO_STEP";
const prisma = createPrismaClient();

async function main() {
  const email = normalizeEmail(requiredEnv("RECOVER_SUPER_ADMIN_EMAIL"));
  if (process.env.RECOVER_CONFIRM !== CONFIRMATION) {
    throw new Error(`RECOVER_CONFIRM=${CONFIRMATION} is required.`);
  }
  const matches = await prisma.user.findMany({
    where: { email: { equals: email, mode: "insensitive" }, role: "SUPER_ADMIN", status: "ACTIVE" },
    select: { id: true, email: true, mfaEnabled: true }
  });
  if (matches.length !== 1) {
    throw new Error("No single active platform administrator matches that email. Nothing was changed.");
  }
  const [admin] = matches;
  const { clearMfa } = await import("../src/services/mfaService.js");
  // Recorded first: if the record cannot be written, the account is not touched.
  await recordScriptAudit(prisma, {
    actorUserId: admin.id,
    action: "auth.super_admin.emergency_recovery",
    entityId: admin.id,
    metadata: { maskedEmail: maskEmail(admin.email), hadTwoStep: admin.mfaEnabled, database: databaseSummary() }
  });
  await clearMfa({ userId: admin.id, reason: "super_admin_emergency_recovery" });
  const { prisma: serviceClient } = await import("../src/config/prisma.js");
  await serviceClient.$disconnect();
  console.log(JSON.stringify({ ok: true, maskedEmail: maskEmail(admin.email), database: databaseSummary(), next: "Sign in and set up two-step sign-in again immediately." }, null, 2));
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
