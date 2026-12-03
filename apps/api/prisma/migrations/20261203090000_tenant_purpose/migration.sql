-- Tenant purpose: what a restaurant is FOR (test, demo, internal, pilot, live). Independent of the
-- existing TenantClassification (which drives entitlements and test tax), plans, payments and
-- publication. Additive. Every existing restaurant becomes TEST, which is never indexed; promotion
-- to PILOT or LIVE is a deliberate Super Admin action recorded in TenantPurposeChange.
-- Rollback: older code ignores the new columns and table.
CREATE TYPE "TenantPurpose" AS ENUM ('TEST', 'DEMO', 'INTERNAL', 'PILOT', 'LIVE');
ALTER TABLE "Restaurant"
  ADD COLUMN "tenantPurpose" "TenantPurpose" NOT NULL DEFAULT 'TEST',
  ADD COLUMN "searchIndexingAuthorized" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "TenantPurposeChange" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "fromPurpose" "TenantPurpose" NOT NULL,
  "toPurpose" "TenantPurpose" NOT NULL,
  "indexingAuthorizedBefore" BOOLEAN NOT NULL,
  "indexingAuthorizedAfter" BOOLEAN NOT NULL,
  "changedByUserId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TenantPurposeChange_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TenantPurposeChange_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "TenantPurposeChange_restaurantId_createdAt_idx" ON "TenantPurposeChange"("restaurantId", "createdAt");

CREATE FUNCTION loohar_tenant_purpose_change_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'TenantPurposeChange rows cannot be changed or deleted; record a new change instead.';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "TenantPurposeChange_append_only" BEFORE UPDATE OR DELETE ON "TenantPurposeChange"
  FOR EACH ROW EXECUTE FUNCTION loohar_tenant_purpose_change_append_only();
ALTER TABLE "TenantPurposeChange" ENABLE ROW LEVEL SECURITY;
