-- Append-only record of corrections made against completed sales and drawers. Additive: new table only.
-- The original payment, refund and ledger rows are never edited by a correction; a correction links to them.
-- Rollback note: older code ignores this table. Dropping it loses the explanations, not the money records.
CREATE TABLE "FinancialCorrection" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "locationId" TEXT,
  "kind" TEXT NOT NULL,
  "orderId" TEXT,
  "orderPaymentId" TEXT,
  "refundId" TEXT,
  "cashDrawerSessionId" TEXT,
  "amountCents" INTEGER NOT NULL DEFAULT 0,
  "reason" TEXT NOT NULL,
  "createdByUserId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "metadataJson" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinancialCorrection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FinancialCorrection_kind_check" CHECK ("kind" IN ('VOID_ENTERED_IN_ERROR','DUPLICATE_PAYMENT','NOTE','DRAWER_DISCREPANCY_EXPLANATION')),
  CONSTRAINT "FinancialCorrection_amount_check" CHECK ("amountCents" >= 0),
  CONSTRAINT "FinancialCorrection_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "FinancialCorrection_idempotencyKey_key" ON "FinancialCorrection"("idempotencyKey");
CREATE INDEX "FinancialCorrection_restaurantId_createdAt_idx" ON "FinancialCorrection"("restaurantId", "createdAt");
CREATE INDEX "FinancialCorrection_orderPaymentId_idx" ON "FinancialCorrection"("orderPaymentId");
CREATE INDEX "FinancialCorrection_cashDrawerSessionId_idx" ON "FinancialCorrection"("cashDrawerSessionId");

CREATE FUNCTION loohar_financial_correction_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'FinancialCorrection rows cannot be changed or deleted; record a new correction instead.';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "FinancialCorrection_append_only" BEFORE UPDATE OR DELETE ON "FinancialCorrection"
  FOR EACH ROW EXECUTE FUNCTION loohar_financial_correction_append_only();
-- Same closed-door posture as the other tables (see 20261127000000_lock_down_data_api_roles).
ALTER TABLE "FinancialCorrection" ENABLE ROW LEVEL SECURITY;
