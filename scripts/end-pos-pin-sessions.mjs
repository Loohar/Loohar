// Ends every register PIN session. Run during a rollback so none can resume if PIN sign-in returns.
//   DATABASE_URL=... node scripts/end-pos-pin-sessions.mjs      (prints counts only)
import { createRequire } from "node:module";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must name the database to act on.");
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
try {
  const ended = await prisma.$executeRaw`UPDATE "AuthSession" SET "revokedAt" = now(), "revokedReason" = 'pin_rollback' WHERE "revokedAt" IS NULL AND "metadata"::jsonb -> 'posPin' IS NOT NULL`;
  const [{ open }] = await prisma.$queryRaw`SELECT count(*)::int AS open FROM "AuthSession" WHERE "revokedAt" IS NULL AND "metadata"::jsonb -> 'posPin' IS NOT NULL`;
  console.log(`PIN sessions ended: ${ended}. Still open: ${open}.`);
  if (open !== 0) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
