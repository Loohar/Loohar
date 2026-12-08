-- DRAFT. Not applied anywhere (not local, not staging, not production).
-- Lives under prisma/drafts so `prisma migrate deploy` ignores it. To adopt: review, add matching
-- models to schema.prisma, move this directory to prisma/migrations, and run the schema checks.
-- Design: docs/operations/PRINT_COORDINATION_DESIGN.md

CREATE TYPE "PrintJobState" AS ENUM ('PENDING', 'CLAIMED', 'SENDING', 'PRINTED', 'FAILED', 'UNCERTAIN', 'SUPERSEDED', 'CANCELLED');

CREATE TABLE "PrintJob" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "locationId" TEXT,
  "printerId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "payload" JSONB,
  "state" "PrintJobState" NOT NULL DEFAULT 'PENDING',
  "seq" BIGSERIAL NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3),
  "claimedByDeviceId" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "sendStartedAt" TIMESTAMP(3),
  "printedAt" TIMESTAMP(3),
  "uncertainReason" TEXT,
  "lastError" TEXT,
  "isReprint" BOOLEAN NOT NULL DEFAULT false,
  "reprintOfId" TEXT,
  "reprintReason" TEXT,
  "reprintByUserId" TEXT,
  "resolution" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PrintJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PrintJob_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PrintJob_orderId_fkey" FOREIGN KEY ("orderId", "restaurantId") REFERENCES "Order"("id", "restaurantId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PrintJob_reprintOfId_fkey" FOREIGN KEY ("reprintOfId") REFERENCES "PrintJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PrintJob_reprint_requires_reason" CHECK ("isReprint" = false OR ("reprintReason" IS NOT NULL AND "reprintByUserId" IS NOT NULL AND "reprintOfId" IS NOT NULL))
);

-- Exactly-once enqueue per tenant.
CREATE UNIQUE INDEX "PrintJob_restaurantId_idempotencyKey_key" ON "PrintJob"("restaurantId", "idempotencyKey");
-- Claim query: next pending job per printer in order.
CREATE INDEX "PrintJob_restaurantId_printerId_state_seq_idx" ON "PrintJob"("restaurantId", "printerId", "state", "seq");
-- Lease sweeper.
CREATE INDEX "PrintJob_state_leaseExpiresAt_idx" ON "PrintJob"("state", "leaseExpiresAt");
-- Manager screen for jobs needing a person.
CREATE INDEX "PrintJob_restaurantId_state_idx" ON "PrintJob"("restaurantId", "state");

-- Append-only audit history.
CREATE TABLE "PrintJobEvent" (
  "id" TEXT NOT NULL,
  "printJobId" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "deviceId" TEXT,
  "actorUserId" TEXT,
  "reason" TEXT,
  "detail" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PrintJobEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PrintJobEvent_printJobId_fkey" FOREIGN KEY ("printJobId") REFERENCES "PrintJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PrintJobEvent_printJobId_createdAt_idx" ON "PrintJobEvent"("printJobId", "createdAt");
CREATE INDEX "PrintJobEvent_restaurantId_createdAt_idx" ON "PrintJobEvent"("restaurantId", "createdAt");

-- Events are never updated or deleted.
CREATE FUNCTION "PrintJobEvent_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'PrintJobEvent rows are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "PrintJobEvent_no_update" BEFORE UPDATE OR DELETE ON "PrintJobEvent"
  FOR EACH ROW EXECUTE FUNCTION "PrintJobEvent_immutable"();
