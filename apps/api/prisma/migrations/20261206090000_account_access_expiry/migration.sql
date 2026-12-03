-- Temporary accounts (staging administrators, short-term support staff) stop working at this time.
ALTER TABLE "User" ADD COLUMN "accessExpiresAt" TIMESTAMP(3);
