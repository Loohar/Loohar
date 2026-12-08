-- Adds the ledger kind for money returned when a dispute is won. Widens two checks; no row changes.
ALTER TABLE "FinancialCorrectionEntry" DROP CONSTRAINT "FinancialCorrectionEntry_kind_check";
ALTER TABLE "FinancialCorrectionEntry" ADD CONSTRAINT "FinancialCorrectionEntry_kind_check" CHECK ("kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','CHARGEBACK_ADJUSTMENT','CHARGEBACK_REVERSAL','NOTE'));
ALTER TABLE "FinancialCorrectionEntry" DROP CONSTRAINT "FinancialCorrectionEntry_sign_check";
ALTER TABLE "FinancialCorrectionEntry" ADD CONSTRAINT "FinancialCorrectionEntry_sign_check" CHECK (
  ("kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT') AND "amountCents" < 0)
  OR ("kind" = 'CHARGEBACK_REVERSAL' AND "amountCents" > 0)
  OR "kind" IN ('TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','NOTE'));
