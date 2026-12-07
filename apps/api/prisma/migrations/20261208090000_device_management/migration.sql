-- Device management: heartbeat telemetry, assignment, alert state, device credentials, enrolment codes and the restricted remote command record.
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

ALTER TABLE "RestaurantStaff" ADD COLUMN "receivesDeviceAlerts" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "PosDeviceCredential" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "secretHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "expiresAt" TIMESTAMP(3),
  "lastUsedAt" TIMESTAMP(3),
  "rotatedFromId" TEXT,
  "revokedAt" TIMESTAMP(3),
  "revokedReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PosDeviceCredential_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PosDeviceCredential_status_check" CHECK ("status" IN ('ACTIVE', 'REVOKED'))
);
CREATE INDEX "PosDeviceCredential_restaurantId_deviceId_status_idx" ON "PosDeviceCredential"("restaurantId", "deviceId", "status");
-- At most one active credential per device, enforced by the database.
CREATE UNIQUE INDEX "PosDeviceCredential_one_active_per_device" ON "PosDeviceCredential"("deviceId") WHERE "status" = 'ACTIVE';
ALTER TABLE "PosDeviceCredential" ADD CONSTRAINT "PosDeviceCredential_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "PosDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "PosDeviceEnrolment" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "createdByUserId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PosDeviceEnrolment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PosDeviceEnrolment_codeHash_key" ON "PosDeviceEnrolment"("codeHash");
CREATE INDEX "PosDeviceEnrolment_restaurantId_deviceId_idx" ON "PosDeviceEnrolment"("restaurantId", "deviceId");
ALTER TABLE "PosDeviceEnrolment" ADD CONSTRAINT "PosDeviceEnrolment_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "PosDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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
