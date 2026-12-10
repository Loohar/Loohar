-- A revoked or suspended device may only be reactivated explicitly. Remember when Loohar did the revoking,
-- and give each reactivation a new session generation. Additive: older application code ignores both.
ALTER TABLE "PosDevice" ADD COLUMN "platformRevokedAt" TIMESTAMP(3);
ALTER TABLE "PosDevice" ADD COLUMN "sessionGeneration" INTEGER NOT NULL DEFAULT 0;

-- Devices that are still shut off after a Loohar revocation keep that protection.
UPDATE "PosDevice" d
SET "platformRevokedAt" = COALESCE(d."revokedAt", CURRENT_TIMESTAMP)
WHERE d."status" <> 'ACTIVE'
  AND (
    EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."entityType" = 'PosDevice' AND a."entityId" = d."id" AND a."action" = 'device.revoked.by_admin')
    OR EXISTS (SELECT 1 FROM "PosDeviceCommand" c WHERE c."deviceId" = d."id" AND c."commandType" = 'revoke_credentials' AND c."status" = 'ACKNOWLEDGED')
  );
