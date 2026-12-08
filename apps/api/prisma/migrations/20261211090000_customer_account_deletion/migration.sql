-- Customer account deletion: record when an account was closed and when a customer profile was anonymised.
-- Additive and nullable. Order, payment, tax and refund records are not changed by this migration.
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);
ALTER TABLE "Customer" ADD COLUMN "anonymizedAt" TIMESTAMP(3);
