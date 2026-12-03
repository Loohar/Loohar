-- Device inventory and connectivity: asset identification, application and operating system versions, heartbeat time.
ALTER TABLE "PosDevice"
  ADD COLUMN "assetTag" TEXT,
  ADD COLUMN "appVersion" TEXT,
  ADD COLUMN "platform" TEXT,
  ADD COLUMN "osVersion" TEXT,
  ADD COLUMN "lastHeartbeatAt" TIMESTAMP(3);
ALTER TABLE "PosDevice" ADD CONSTRAINT "PosDevice_assetTag_check" CHECK ("assetTag" IS NULL OR "assetTag" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$');
CREATE UNIQUE INDEX "PosDevice_restaurantId_assetTag_key" ON "PosDevice"("restaurantId", "assetTag");
CREATE INDEX "PosDevice_lastHeartbeatAt_idx" ON "PosDevice"("lastHeartbeatAt");
