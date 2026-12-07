-- Device management: heartbeat telemetry, assignment, connectivity alert state and the restricted remote command record.
ALTER TABLE "PosDevice"
  ADD COLUMN "batteryPercent" INTEGER,
  ADD COLUMN "batteryCharging" BOOLEAN,
  ADD COLUMN "printerStatus" TEXT,
  ADD COLUMN "stationName" TEXT,
  ADD COLUMN "assignedStaffId" TEXT,
  ADD COLUMN "connectivityAlert" TEXT,
  ADD COLUMN "connectivityAlertAt" TIMESTAMP(3);
ALTER TABLE "PosDevice" ADD CONSTRAINT "PosDevice_batteryPercent_check" CHECK ("batteryPercent" IS NULL OR ("batteryPercent" >= 0 AND "batteryPercent" <= 100));
ALTER TABLE "PosDevice" ADD CONSTRAINT "PosDevice_connectivityAlert_check" CHECK ("connectivityAlert" IS NULL OR "connectivityAlert" IN ('stale', 'offline'));

CREATE TABLE "PosDeviceCommand" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "commandType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "idempotencyKey" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "paramsJson" JSONB,
  "signature" TEXT NOT NULL,
  "requestedByUserId" TEXT NOT NULL,
  "approvedByUserId" TEXT,
  "approvedAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "acknowledgedAt" TIMESTAMP(3),
  "resultCode" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PosDeviceCommand_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PosDeviceCommand_status_check" CHECK ("status" IN ('PENDING_APPROVAL', 'PENDING', 'DELIVERED', 'ACKNOWLEDGED', 'FAILED', 'EXPIRED', 'CANCELLED', 'REJECTED')),
  CONSTRAINT "PosDeviceCommand_approver_differs_check" CHECK ("approvedByUserId" IS NULL OR "approvedByUserId" <> "requestedByUserId")
);
CREATE UNIQUE INDEX "PosDeviceCommand_restaurantId_idempotencyKey_key" ON "PosDeviceCommand"("restaurantId", "idempotencyKey");
CREATE INDEX "PosDeviceCommand_restaurantId_deviceId_status_idx" ON "PosDeviceCommand"("restaurantId", "deviceId", "status");
CREATE INDEX "PosDeviceCommand_status_expiresAt_idx" ON "PosDeviceCommand"("status", "expiresAt");
ALTER TABLE "PosDeviceCommand" ADD CONSTRAINT "PosDeviceCommand_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "PosDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
