// Writes to the append-only financial correction ledger (FinancialCorrectionEntry).
//
// The original sale, payment and refund rows are never rewritten by a correction. Each correction is a
// new row linked to the original with who, why, before/after, approvers and the policy used. The
// database refuses updates and deletes (migration 20261209090000_financial_correction_ledger).
import crypto from "node:crypto";
import { prisma } from "../config/prisma.js";
import { localDay } from "./reportTime.js";
import { DEFAULT_POLICY } from "./financialCorrectionPolicy.js";
import { httpError } from "./posService.js";

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const correctionKeyHash = (restaurantId, key) =>
  crypto.createHash("sha256").update(`loohar:correction:v1|${restaurantId}|${key}`).digest("hex");

export const correctionRequestHash = (parts) => crypto.createHash("sha256").update(stableJson(parts)).digest("hex");

export function businessDateFor(instant, timeZone) {
  return new Date(`${localDay(instant, timeZone)}T00:00:00Z`);
}

export async function resolveTimeZone(client, restaurantId, locationId) {
  if (locationId) {
    const location = await client.restaurantLocation.findFirst({ where: { id: locationId, restaurantId }, select: { timezone: true } });
    if (location?.timezone) return location.timezone;
  }
  const restaurant = await client.restaurant.findUnique({ where: { id: restaurantId }, select: { timezone: true } });
  return restaurant?.timezone || "America/Denver";
}

// The restaurant's active policy: latest effective version merged over the built-in defaults, so a
// restaurant can override only what it needs.
export async function loadPolicy(client, restaurantId, now = new Date()) {
  const row = await client.financialCorrectionPolicy.findFirst({
    where: { restaurantId, effectiveFrom: { lte: now } },
    orderBy: { version: "desc" }
  });
  if (!row) return DEFAULT_POLICY;
  const custom = row.policyJson || {};
  return {
    ...DEFAULT_POLICY,
    ...custom,
    version: `${restaurantId}:v${row.version}`,
    closedPeriod: { ...DEFAULT_POLICY.closedPeriod, ...(custom.closedPeriod || {}) },
    notify: { ...DEFAULT_POLICY.notify, ...(custom.notify || {}) },
    tip: { ...DEFAULT_POLICY.tip, ...(custom.tip || {}) },
    kinds: { ...DEFAULT_POLICY.kinds, ...(custom.kinds || {}) }
  };
}

export async function dayCloseFor(client, { restaurantId, locationId, businessDate }) {
  return client.businessDayClose.findFirst({
    where: { restaurantId, businessDate, locationKey: { in: ["", locationId || ""] } },
    orderBy: { closedAt: "asc" }
  });
}

// Inserts one correction row and its audit record inside the caller's transaction. The same key with
// the same request replays the stored row; the same key with a different request is a conflict.
export async function appendCorrection(tx, input) {
  const { restaurantId, kind, idempotencyKey, request } = input;
  const keyHash = correctionKeyHash(restaurantId, idempotencyKey);
  const requestHash = correctionRequestHash(request);
  const existing = await tx.financialCorrectionEntry.findUnique({ where: { idempotencyKeyHash: keyHash } });
  if (existing) {
    if (existing.requestHash !== requestHash) throw httpError("This Idempotency-Key was already used for a different correction.", 409, { code: "CORRECTION_IDEMPOTENCY_KEY_REUSED" });
    return { entry: existing, replayed: true };
  }
  const now = input.now || new Date();
  const entry = await tx.financialCorrectionEntry.create({
    data: {
      ...(input.id ? { id: input.id } : {}),
      restaurantId,
      locationId: input.locationId || null,
      kind,
      orderId: input.orderId || null,
      orderPaymentId: input.orderPaymentId || null,
      legacyPaymentId: input.legacyPaymentId || null,
      supersedesEntryId: input.supersedesEntryId || null,
      refundId: input.refundId || null,
      cashLedgerEntryId: input.cashLedgerEntryId || null,
      cashDrawerSessionId: input.cashDrawerSessionId || null,
      shiftId: input.shiftId || null,
      deviceId: input.deviceId || null,
      provider: input.provider || null,
      providerReference: input.providerReference || null,
      idempotencyKeyHash: keyHash,
      requestHash,
      reasonCode: input.reasonCode,
      reasonNote: input.reasonNote || null,
      amountCents: input.amountCents,
      taxDeltaCents: input.taxDeltaCents || 0,
      tipDeltaCents: input.tipDeltaCents || 0,
      feeDeltaCents: input.feeDeltaCents || 0,
      beforeJson: input.before,
      afterJson: input.after,
      tender: input.tender || null,
      refundTender: input.refundTender || null,
      status: input.status || "COMPLETED",
      policyVersion: input.policyVersion || DEFAULT_POLICY.version,
      policySnapshotJson: input.policySnapshot || null,
      approvalIdsJson: input.approvalIds || null,
      businessDate: input.businessDate,
      postedBusinessDate: input.postedBusinessDate,
      periodClosedAtCreate: Boolean(input.periodClosedAtCreate),
      actorType: input.actorType || "STAFF",
      actorRole: input.actorRole || null,
      createdByUserId: input.createdByUserId || null,
      completedAt: (input.status || "COMPLETED") === "COMPLETED" ? now : null
    }
  });
  await tx.auditLog.create({
    data: {
      restaurantId,
      actorUserId: input.createdByUserId || null,
      action: `finance.correction.${kind.toLowerCase()}`,
      entityType: "FinancialCorrectionEntry",
      entityId: entry.id,
      metadataJson: {
        orderId: input.orderId || null,
        orderPaymentId: input.orderPaymentId || null,
        amountCents: input.amountCents,
        reasonCode: input.reasonCode,
        actorType: input.actorType || "STAFF",
        approvalIds: input.approvalIds || [],
        deviceId: input.deviceId || null,
        periodClosedAtCreate: Boolean(input.periodClosedAtCreate)
      }
    }
  });
  return { entry, replayed: false };
}

// A provider refund moves from pending to a final state later (response, webhook or sweep). The ledger row
// follows: PROCESSING becomes COMPLETED or FAILED, once. Never throws; a failed sync is logged and the
// reconciliation report shows any refund whose ledger row is still PROCESSING.
export async function settleCorrectionForRefund(client, refundId, refundStatus) {
  const status = refundStatus === "SUCCEEDED" ? "COMPLETED" : ["FAILED", "CANCELED"].includes(refundStatus) ? "FAILED" : null;
  if (!status || !refundId) return 0;
  try {
    const result = await client.financialCorrectionEntry.updateMany({ where: { refundId, status: "PROCESSING" }, data: { status, completedAt: new Date() } });
    return result.count;
  } catch (error) {
    console.error("Correction ledger status sync failed", error?.message || error);
    return 0;
  }
}

// Corrections that reduce what was collected, summed for one payment (positive cents).
export async function reducedCentsForPayment(tx, orderPaymentId) {
  const rows = await tx.financialCorrectionEntry.findMany({
    where: { orderPaymentId, status: { in: ["PENDING_APPROVAL", "APPROVED", "PROCESSING", "COMPLETED"] }, kind: { in: ["VOID", "REFUND_FULL", "REFUND_PARTIAL", "CHARGEBACK_ADJUSTMENT"] } },
    select: { kind: true, amountCents: true }
  });
  return rows.reduce((sum, row) => sum - row.amountCents, 0);
}

export { prisma };
