-- Support sessions: a Loohar administrator acting inside one restaurant, with a stated reason,
-- a hard expiry, and an end record. The row is the owner-visible proof that support access happened.
CREATE TABLE "SupportSession" (
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "adminUserId" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "authSessionId" TEXT,
    "reason" TEXT NOT NULL,
    "ticketRef" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endedByUserId" TEXT,
    "endReason" TEXT,
    CONSTRAINT "SupportSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupportSession_reason_check" CHECK (char_length("reason") >= 10),
    CONSTRAINT "SupportSession_window_check" CHECK ("expiresAt" > "startedAt" AND "expiresAt" <= "startedAt" + interval '4 hours')
);
CREATE INDEX "SupportSession_restaurantId_startedAt_idx" ON "SupportSession"("restaurantId", "startedAt");
CREATE INDEX "SupportSession_adminUserId_startedAt_idx" ON "SupportSession"("adminUserId", "startedAt");
ALTER TABLE "SupportSession" ADD CONSTRAINT "SupportSession_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupportSession" ENABLE ROW LEVEL SECURITY;

-- Never deletable; only the end fields may be set once.
CREATE OR REPLACE FUNCTION loohar_support_session_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'SupportSession rows cannot be deleted'; END IF;
  IF NEW."restaurantId" <> OLD."restaurantId" OR NEW."adminUserId" <> OLD."adminUserId" OR NEW."targetUserId" <> OLD."targetUserId"
     OR NEW."reason" <> OLD."reason" OR NEW."startedAt" <> OLD."startedAt" OR NEW."expiresAt" <> OLD."expiresAt"
     OR NEW."ticketRef" IS DISTINCT FROM OLD."ticketRef" THEN
    RAISE EXCEPTION 'SupportSession start fields cannot be changed';
  END IF;
  IF OLD."endedAt" IS NOT NULL THEN RAISE EXCEPTION 'SupportSession already ended'; END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER "SupportSession_guard" BEFORE UPDATE OR DELETE ON "SupportSession" FOR EACH ROW EXECUTE FUNCTION loohar_support_session_guard();
