-- Append-only financial correction ledger, correction approvals, per-restaurant policy, business-day close.
-- Expand-only: existing "FinancialCorrection" and "RestaurantRefund" are untouched and keep being written.
-- No foreign keys to other tables on purpose: restaurants can be removed by platform process while
-- financial history must remain readable, and this keeps the change independent of other branches.

CREATE TABLE "FinancialCorrectionEntry" (
  "id"                   TEXT NOT NULL,
  "restaurantId"         TEXT NOT NULL,
  "locationId"           TEXT,
  "kind"                 TEXT NOT NULL,
  "orderId"              TEXT,
  "orderPaymentId"       TEXT,
  "legacyPaymentId"      TEXT,
  "orderLineId"          TEXT,
  "supersedesEntryId"    TEXT,
  "legacyCorrectionId"   TEXT,
  "refundId"             TEXT,
  "cashLedgerEntryId"    TEXT,
  "cashDrawerSessionId"  TEXT,
  "shiftId"              TEXT,
  "deviceId"             TEXT,
  "provider"             TEXT,
  "providerReference"    TEXT,
  "idempotencyKeyHash"   TEXT NOT NULL,
  "requestHash"          TEXT NOT NULL,
  "reasonCode"           TEXT NOT NULL,
  "reasonNote"           TEXT,
  "amountCents"          INTEGER NOT NULL,
  "taxDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "tipDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "feeDeltaCents"        INTEGER NOT NULL DEFAULT 0,
  "beforeJson"           JSONB NOT NULL,
  "afterJson"            JSONB NOT NULL,
  "tender"               TEXT,
  "refundTender"         TEXT,
  "status"               TEXT NOT NULL DEFAULT 'COMPLETED',
  "policyVersion"        TEXT NOT NULL,
  "policySnapshotJson"   JSONB,
  "approvalIdsJson"      JSONB,
  "businessDate"         DATE NOT NULL,
  "postedBusinessDate"   DATE NOT NULL,
  "periodClosedAtCreate" BOOLEAN NOT NULL DEFAULT false,
  "actorType"            TEXT NOT NULL DEFAULT 'STAFF',
  "actorRole"            TEXT,
  "createdByUserId"      TEXT,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt"          TIMESTAMP(3),
  CONSTRAINT "FinancialCorrectionEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FinancialCorrectionEntry_kind_check" CHECK ("kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','CHARGEBACK_ADJUSTMENT','NOTE')),
  CONSTRAINT "FinancialCorrectionEntry_status_check" CHECK ("status" IN ('PENDING_APPROVAL','APPROVED','PROCESSING','COMPLETED','FAILED','REJECTED','EXPIRED')),
  CONSTRAINT "FinancialCorrectionEntry_actorType_check" CHECK ("actorType" IN ('STAFF','CUSTOMER_TOKEN','SYSTEM')),
  CONSTRAINT "FinancialCorrectionEntry_sign_check" CHECK (
    ("kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT') AND "amountCents" < 0)
    OR "kind" IN ('TIP_ADJUSTMENT','CASH_CORRECTION','PAYMENT_METHOD_CORRECTION','NOTE')),
  CONSTRAINT "FinancialCorrectionEntry_note_check" CHECK ("kind" <> 'NOTE' OR "amountCents" = 0),
  CONSTRAINT "FinancialCorrectionEntry_staff_actor_check" CHECK ("actorType" <> 'STAFF' OR "createdByUserId" IS NOT NULL)
);
CREATE UNIQUE INDEX "FinancialCorrectionEntry_idempotencyKeyHash_key" ON "FinancialCorrectionEntry"("idempotencyKeyHash");
CREATE UNIQUE INDEX "FinancialCorrectionEntry_legacyCorrectionId_key" ON "FinancialCorrectionEntry"("legacyCorrectionId");
CREATE INDEX "FinancialCorrectionEntry_orderPaymentId_createdAt_idx" ON "FinancialCorrectionEntry"("orderPaymentId", "createdAt");
CREATE INDEX "FinancialCorrectionEntry_orderId_createdAt_idx" ON "FinancialCorrectionEntry"("orderId", "createdAt");
CREATE INDEX "FinancialCorrectionEntry_restaurantId_postedBusinessDate_idx" ON "FinancialCorrectionEntry"("restaurantId", "postedBusinessDate");
CREATE INDEX "FinancialCorrectionEntry_cashDrawerSessionId_idx" ON "FinancialCorrectionEntry"("cashDrawerSessionId");

-- An approver's sign-off, bound to the exact request (kind, payment, amount) by requestHash.
CREATE TABLE "FinancialCorrectionApproval" (
  "id"                TEXT NOT NULL,
  "restaurantId"      TEXT NOT NULL,
  "requestHash"       TEXT NOT NULL,
  "kind"              TEXT NOT NULL,
  "orderPaymentId"    TEXT,
  "orderId"           TEXT,
  "amountCents"       INTEGER NOT NULL,
  "requestedByUserId" TEXT NOT NULL,
  "approverUserId"    TEXT NOT NULL,
  "approverRole"      TEXT NOT NULL,
  "stepUpVerified"    BOOLEAN NOT NULL DEFAULT false,
  "deviceId"          TEXT,
  "note"              TEXT,
  "expiresAt"         TIMESTAMP(3) NOT NULL,
  "consumedByEntryId" TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinancialCorrectionApproval_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FinancialCorrectionApproval_distinct_check" CHECK ("approverUserId" <> "requestedByUserId")
);
CREATE UNIQUE INDEX "FinancialCorrectionApproval_requestHash_approverUserId_key" ON "FinancialCorrectionApproval"("requestHash", "approverUserId");
CREATE INDEX "FinancialCorrectionApproval_restaurantId_createdAt_idx" ON "FinancialCorrectionApproval"("restaurantId", "createdAt");

-- Versioned policy per restaurant; the highest effective version wins. No row means the built-in defaults.
CREATE TABLE "FinancialCorrectionPolicy" (
  "id"              TEXT NOT NULL,
  "restaurantId"    TEXT NOT NULL,
  "version"         INTEGER NOT NULL,
  "policyJson"      JSONB NOT NULL,
  "effectiveFrom"   TIMESTAMP(3) NOT NULL,
  "createdByUserId" TEXT NOT NULL,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinancialCorrectionPolicy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FinancialCorrectionPolicy_restaurantId_version_key" ON "FinancialCorrectionPolicy"("restaurantId", "version");

-- A closed business day. Never reopened; later corrections post to a later day.
CREATE TABLE "BusinessDayClose" (
  "id"                 TEXT NOT NULL,
  "restaurantId"       TEXT NOT NULL,
  "locationKey"        TEXT NOT NULL DEFAULT '',
  "locationId"         TEXT,
  "businessDate"       DATE NOT NULL,
  "timeZone"           TEXT NOT NULL,
  "closedByUserId"     TEXT NOT NULL,
  "closedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "totalsJson"         JSONB NOT NULL,
  "reconciliationJson" JSONB NOT NULL,
  "discrepancyCents"   INTEGER NOT NULL DEFAULT 0,
  "discrepancyNote"    TEXT,
  "acknowledgedByUserId" TEXT,
  "totalsHash"         TEXT NOT NULL,
  CONSTRAINT "BusinessDayClose_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BusinessDayClose_discrepancy_check" CHECK ("discrepancyCents" = 0 OR ("acknowledgedByUserId" IS NOT NULL AND "discrepancyNote" IS NOT NULL))
);
CREATE UNIQUE INDEX "BusinessDayClose_restaurantId_locationKey_businessDate_key" ON "BusinessDayClose"("restaurantId", "locationKey", "businessDate");
CREATE INDEX "BusinessDayClose_restaurantId_businessDate_idx" ON "BusinessDayClose"("restaurantId", "businessDate");

-- Immutability. Entries: only status progression and provider linkage may change, and a final status is final.
CREATE FUNCTION loohar_finance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE strip TEXT[];
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN
    RAISE EXCEPTION 'financial records cannot be deleted (%)', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_TABLE_NAME = 'FinancialCorrectionEntry' THEN
    strip := ARRAY['status','completedAt','providerReference','refundId','cashLedgerEntryId'];
  ELSIF TG_TABLE_NAME = 'FinancialCorrectionApproval' THEN
    IF OLD."consumedByEntryId" IS NOT NULL THEN
      RAISE EXCEPTION 'approval already used' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    strip := ARRAY['consumedByEntryId'];
  ELSE
    RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (to_jsonb(NEW) - strip) IS DISTINCT FROM (to_jsonb(OLD) - strip) THEN
    RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_TABLE_NAME = 'FinancialCorrectionEntry' THEN
    IF OLD."status" IN ('COMPLETED','FAILED','REJECTED','EXPIRED') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'financial correction status is final' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "FinancialCorrectionEntry_guard" BEFORE UPDATE OR DELETE ON "FinancialCorrectionEntry" FOR EACH ROW EXECUTE FUNCTION loohar_finance_guard();
CREATE TRIGGER "FinancialCorrectionEntry_truncate_guard" BEFORE TRUNCATE ON "FinancialCorrectionEntry" FOR EACH STATEMENT EXECUTE FUNCTION loohar_finance_guard();
CREATE TRIGGER "FinancialCorrectionApproval_guard" BEFORE UPDATE OR DELETE ON "FinancialCorrectionApproval" FOR EACH ROW EXECUTE FUNCTION loohar_finance_guard();
CREATE TRIGGER "FinancialCorrectionPolicy_guard" BEFORE UPDATE OR DELETE ON "FinancialCorrectionPolicy" FOR EACH ROW EXECUTE FUNCTION loohar_finance_guard();
CREATE TRIGGER "BusinessDayClose_guard" BEFORE UPDATE OR DELETE ON "BusinessDayClose" FOR EACH ROW EXECUTE FUNCTION loohar_finance_guard();

-- Over-correction backstop, checked on every insert. It takes the payment row lock first so that two
-- concurrent corrections are serialised and the second sees the first. It is deliberately NOT deferred:
-- Prisma 5.22 did not surface a failure of a deferred trigger at COMMIT in an interactive transaction.
CREATE FUNCTION loohar_finance_check_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE captured INTEGER; reduced INTEGER;
BEGIN
  IF NEW."orderPaymentId" IS NULL THEN RETURN NULL; END IF;
  SELECT "totalCents" INTO captured FROM "RestaurantOrderPayment" WHERE "id" = NEW."orderPaymentId" FOR UPDATE;
  IF captured IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(-SUM("amountCents"), 0) INTO reduced FROM "FinancialCorrectionEntry"
   WHERE "orderPaymentId" = NEW."orderPaymentId"
     AND "status" IN ('PENDING_APPROVAL','APPROVED','PROCESSING','COMPLETED')
     AND "kind" IN ('VOID','REFUND_FULL','REFUND_PARTIAL','CHARGEBACK_ADJUSTMENT');
  IF reduced > captured THEN
    RAISE EXCEPTION 'corrections (% cents) exceed the captured amount (% cents)', reduced, captured USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "FinancialCorrectionEntry_total_check" AFTER INSERT ON "FinancialCorrectionEntry"
  FOR EACH ROW EXECUTE FUNCTION loohar_finance_check_total();
