-- Additive. No row is changed or removed.
--
-- 1. A cancelled order that nobody paid gets its own VOID record. It moves no money, so it carries zero
--    cents. Zero is allowed for that one case only: tied to an order, to no payment, refund, drawer,
--    provider or tender, with no tax, tip or fee change, already complete, and saying what it is. Every
--    other record keeps the rule it had: a VOID, refund or chargeback of money is negative, a chargeback
--    reversal is positive.
ALTER TABLE "FinancialCorrectionEntry" DROP CONSTRAINT "FinancialCorrectionEntry_sign_check";
ALTER TABLE "FinancialCorrectionEntry" ADD CONSTRAINT "FinancialCorrectionEntry_sign_check" CHECK (
  ("kind" IN ('VOID', 'REFUND_FULL', 'REFUND_PARTIAL', 'CHARGEBACK_ADJUSTMENT') AND "amountCents" < 0)
  OR (
    "kind" = 'VOID' AND "amountCents" = 0
    AND "orderId" IS NOT NULL
    AND "orderPaymentId" IS NULL AND "legacyPaymentId" IS NULL AND "refundId" IS NULL
    AND "cashLedgerEntryId" IS NULL AND "cashDrawerSessionId" IS NULL
    AND "provider" IS NULL AND "providerReference" IS NULL AND "tender" IS NULL AND "refundTender" IS NULL
    AND "taxDeltaCents" = 0 AND "tipDeltaCents" = 0 AND "feeDeltaCents" = 0
    AND "status" = 'COMPLETED'
    AND COALESCE("afterJson" ->> 'action', '') = 'UNPAID_ORDER_VOID'
    AND COALESCE("afterJson" ->> 'financialImpactCents', '') = '0'
    AND COALESCE(jsonb_typeof("afterJson" -> 'originalOrderValueCents'), '') = 'number'
  )
  OR ("kind" = 'CHARGEBACK_REVERSAL' AND "amountCents" > 0)
  OR "kind" IN ('TIP_ADJUSTMENT', 'CASH_CORRECTION', 'PAYMENT_METHOD_CORRECTION', 'NOTE')
);

-- An unpaid order can be cancelled once.
CREATE UNIQUE INDEX "FinancialCorrectionEntry_unpaid_void_order_key"
  ON "FinancialCorrectionEntry" ("orderId") WHERE "kind" = 'VOID' AND "amountCents" = 0;

-- 2. The cashier limit can never be above the manager limit. A policy row that leaves one out uses the
--    built-in default for it. NOT VALID: rows written before this migration are history and are not
--    rechecked (the application also caps the cashier limit at the manager limit when it reads them);
--    every new row must satisfy it.
ALTER TABLE "FinancialCorrectionPolicy" ADD CONSTRAINT "FinancialCorrectionPolicy_limit_order_check" CHECK (
  COALESCE(("policyJson" ->> 'cashierWithManagerLimitCents')::numeric, 5000)
    <= COALESCE(("policyJson" ->> 'managerLimitCents')::numeric, 25000)
) NOT VALID;
