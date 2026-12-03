-- Granular platform administrator roles and dual-approval requests.
-- NULL adminRole on a SUPER_ADMIN user means a legacy administrator and keeps full (owner) access, so
-- this migration cannot lock anyone out. Assign real roles afterwards.
CREATE TYPE "AdminRole" AS ENUM ('PLATFORM_OWNER', 'PLATFORM_ADMIN', 'TECHNICAL_SUPPORT', 'SECURITY_ADMIN', 'FINANCIAL_OPERATIONS', 'DEVICE_ADMIN', 'ONBOARDING', 'AUDITOR');
ALTER TABLE "User" ADD COLUMN "adminRole" "AdminRole";

CREATE TABLE "AdminApproval" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "detailHash" TEXT NOT NULL,
    "detailJson" JSONB,
    "reason" TEXT NOT NULL,
    "requestedByUserId" TEXT NOT NULL,
    "decidedByUserId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    CONSTRAINT "AdminApproval_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdminApproval_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED')),
    CONSTRAINT "AdminApproval_reason_check" CHECK (char_length("reason") >= 10),
    CONSTRAINT "AdminApproval_two_people_check" CHECK ("decidedByUserId" IS NULL OR "decidedByUserId" <> "requestedByUserId")
);
CREATE INDEX "AdminApproval_status_createdAt_idx" ON "AdminApproval"("status", "createdAt");
CREATE INDEX "AdminApproval_requestedByUserId_idx" ON "AdminApproval"("requestedByUserId");
ALTER TABLE "AdminApproval" ENABLE ROW LEVEL SECURITY;

-- A decision and a use can each happen once; rows are never deleted.
CREATE OR REPLACE FUNCTION loohar_admin_approval_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'AdminApproval rows cannot be deleted'; END IF;
  IF NEW."action" <> OLD."action" OR NEW."targetId" <> OLD."targetId" OR NEW."detailHash" <> OLD."detailHash"
     OR NEW."requestedByUserId" <> OLD."requestedByUserId" OR NEW."reason" <> OLD."reason" OR NEW."expiresAt" <> OLD."expiresAt" THEN
    RAISE EXCEPTION 'AdminApproval request fields cannot be changed';
  END IF;
  IF OLD."status" <> 'PENDING' AND NEW."status" <> OLD."status" THEN RAISE EXCEPTION 'AdminApproval already decided'; END IF;
  IF OLD."usedAt" IS NOT NULL THEN RAISE EXCEPTION 'AdminApproval already used'; END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER "AdminApproval_guard" BEFORE UPDATE OR DELETE ON "AdminApproval" FOR EACH ROW EXECUTE FUNCTION loohar_admin_approval_guard();
