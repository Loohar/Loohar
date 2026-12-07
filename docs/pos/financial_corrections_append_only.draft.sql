-- DRAFT ONLY. NOT APPLIED. NOT IN prisma/migrations. Needs owner decisions and review before use.
-- Purpose: append-only financial correction ledger linked to the original payment.
-- Expand-only: creates new objects, leaves "FinancialCorrection" and "RestaurantRefund" untouched.

BEGIN;

CREATE TYPE "CorrectionKind" AS ENUM ('VOID','REFUND_FULL','REFUND_PARTIAL','TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','CHARGEBACK_ADJUSTMENT','NOTE');
CREATE TYPE "CorrectionStatus" AS ENUM ('PENDING_APPROVAL','APPROVED','PROCESSING','COMPLETED','FAILED','REJECTED','EXPIRED');

-- One row per correction request. Immutable except status progression (see trigger below).
CREATE TABLE "FinancialCorrectionEntry" (
  "id"                   TEXT PRIMARY KEY,
  "restaurantId"         TEXT NOT NULL REFERENCES "Restaurant"("id"),
  "locationId"           TEXT,
  "kind"                 "CorrectionKind" NOT NULL,
  "orderId"              TEXT,
  "orderPaymentId"       TEXT REFERENCES "RestaurantOrderPayment"("id"),
  "orderLineId"          TEXT,                       -- optional line-level link
  "supersedesEntryId"    TEXT REFERENCES "FinancialCorrectionEntry"("id"), -- reversal of a mistaken correction is a NEW row
  "legacyCorrectionId"   TEXT UNIQUE,                -- set by backfill from "FinancialCorrection"
  "refundId"             TEXT REFERENCES "RestaurantRefund"("id"),
  "cashLedgerEntryId"    TEXT REFERENCES "CashLedgerEntry"("id"),
  "cashDrawerSessionId"  TEXT REFERENCES "CashDrawerSession"("id"),
  "shiftId"              TEXT REFERENCES "EmployeeShift"("id"),
  "deviceId"             TEXT,
  "provider"             "PaymentProvider",
  "providerReference"    TEXT,                       -- refund id, void txn id, adjust id
  "idempotencyKeyHash"   TEXT NOT NULL UNIQUE,
  "requestHash"          TEXT NOT NULL,              -- detects key reuse with different content
  "reasonCode"           TEXT NOT NULL,
  "reasonNote"           TEXT,
  -- Signed delta against the original: negative reduces what the restaurant keeps.
  "amountCents"          INTEGER NOT NULL,
  "taxDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "tipDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "feeDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "beforeJson"           JSONB NOT NULL,             -- snapshot of the original amounts/tender/status
  "afterJson"            JSONB NOT NULL,
  "tender"               TEXT,                       -- CASH | CARD | OTHER (original tender)
  "refundTender"         TEXT,
  "status"               "CorrectionStatus" NOT NULL DEFAULT 'COMPLETED',
  "policyVersion"        TEXT NOT NULL,
  "policySnapshotJson"   JSONB,
  "businessDate"         DATE NOT NULL,              -- restaurant-local date the correction affects (original's date)
  "postedBusinessDate"   DATE NOT NULL,              -- date the correction was made; reports for closed days use this
  "periodClosedAtCreate" BOOLEAN NOT NULL DEFAULT false,
  "createdByUserId"      TEXT NOT NULL,
  "createdAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
  "completedAt"          TIMESTAMPTZ,
  CONSTRAINT "fce_amount_sign" CHECK (
    ("kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT') AND "amountCents" < 0)
    OR "kind" IN ('TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','NOTE')),
  CONSTRAINT "fce_note_zero" CHECK ("kind" <> 'NOTE' OR "amountCents" = 0)
);
CREATE INDEX "fce_payment_idx" ON "FinancialCorrectionEntry"("orderPaymentId", "createdAt");
CREATE INDEX "fce_restaurant_date_idx" ON "FinancialCorrectionEntry"("restaurantId", "postedBusinessDate");
CREATE INDEX "fce_session_idx" ON "FinancialCorrectionEntry"("cashDrawerSessionId");

-- Approvals are separate append-only rows, so one correction can carry several approvers.
CREATE TABLE "FinancialCorrectionApproval" (
  "id"             TEXT PRIMARY KEY,
  "entryId"        TEXT NOT NULL REFERENCES "FinancialCorrectionEntry"("id"),
  "approverUserId" TEXT NOT NULL,
  "approverRole"   TEXT NOT NULL,
  "decision"       TEXT NOT NULL CHECK ("decision" IN ('APPROVED','REJECTED')),
  "note"           TEXT,
  "deviceId"       TEXT,
  "createdAt"      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("entryId","approverUserId")
);

-- Per-restaurant policy, versioned; the active row is the latest effective one.
CREATE TABLE "FinancialCorrectionPolicy" (
  "id"            TEXT PRIMARY KEY,
  "restaurantId"  TEXT NOT NULL REFERENCES "Restaurant"("id"),
  "version"       INTEGER NOT NULL,
  "policyJson"    JSONB NOT NULL,   -- shape as in financialCorrectionPolicy.js
  "effectiveFrom" TIMESTAMPTZ NOT NULL,
  "createdByUserId" TEXT NOT NULL,
  "createdAt"     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("restaurantId","version")
);

-- Immutability: block UPDATE of everything except status progression; block DELETE and TRUNCATE.
CREATE FUNCTION fce_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'financial corrections cannot be deleted'; END IF;
  IF TG_TABLE_NAME = 'FinancialCorrectionEntry' THEN
    IF (to_jsonb(NEW) - 'status' - 'completedAt' - 'providerReference' - 'refundId' - 'cashLedgerEntryId')
       IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'completedAt' - 'providerReference' - 'refundId' - 'cashLedgerEntryId') THEN
      RAISE EXCEPTION 'financial correction rows are append-only';
    END IF;
    IF OLD."status" IN ('COMPLETED','FAILED','REJECTED','EXPIRED') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'financial correction already final';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER fce_no_change BEFORE UPDATE OR DELETE ON "FinancialCorrectionEntry" FOR EACH ROW EXECUTE FUNCTION fce_guard();
CREATE TRIGGER fca_no_change BEFORE UPDATE OR DELETE ON "FinancialCorrectionApproval" FOR EACH ROW EXECUTE FUNCTION fce_guard();
CREATE TRIGGER fcp_no_change BEFORE UPDATE OR DELETE ON "FinancialCorrectionPolicy" FOR EACH ROW EXECUTE FUNCTION fce_guard();
CREATE TRIGGER fce_no_truncate BEFORE TRUNCATE ON "FinancialCorrectionEntry" FOR EACH STATEMENT EXECUTE FUNCTION fce_guard();

-- Over-correction guard (deferred so a transaction may insert several rows, checked at commit).
-- The application still locks the payment row FOR UPDATE; this is the backstop.
CREATE FUNCTION fce_check_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE captured INTEGER; reduced INTEGER;
BEGIN
  IF NEW."orderPaymentId" IS NULL OR NEW."kind" NOT IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT') THEN RETURN NULL; END IF;
  SELECT "totalCents" INTO captured FROM "RestaurantOrderPayment" WHERE "id" = NEW."orderPaymentId";
  SELECT COALESCE(-SUM("amountCents"),0) INTO reduced FROM "FinancialCorrectionEntry"
    WHERE "orderPaymentId" = NEW."orderPaymentId" AND "status" IN ('PENDING_APPROVAL','APPROVED','PROCESSING','COMPLETED')
      AND "kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT');
  IF reduced > captured THEN RAISE EXCEPTION 'corrections (% cents) exceed captured amount (% cents)', reduced, captured; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fce_total_check AFTER INSERT ON "FinancialCorrectionEntry"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fce_check_total();

-- Application role should have INSERT and SELECT only; UPDATE limited to the status columns:
--   REVOKE UPDATE, DELETE, TRUNCATE ON "FinancialCorrectionEntry" FROM <app_role>;
--   GRANT UPDATE ("status","completedAt","providerReference","refundId","cashLedgerEntryId") ON "FinancialCorrectionEntry" TO <app_role>;

-- Backfill (run as a separate reviewed step, not here):
--   INSERT INTO "FinancialCorrectionEntry" (...) SELECT ... FROM "FinancialCorrection" WHERE kind IN ('VOID_ENTERED_IN_ERROR','DUPLICATE_PAYMENT','NOTE','DRAWER_DISCREPANCY_EXPLANATION');
--   mapping: VOID_ENTERED_IN_ERROR->VOID, DUPLICATE_PAYMENT->REFUND_FULL (reason ENTERED_IN_ERROR / DUPLICATE_PAYMENT),
--   NOTE and DRAWER_DISCREPANCY_EXPLANATION->NOTE (explanation kept in reasonNote, kind stored in beforeJson).

COMMIT;
