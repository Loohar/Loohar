// Business-day close and reconciliation.
//
// A business day is a restaurant-local calendar day. Closing it freezes a totals snapshot and its
// hash; the day is never reopened. Corrections made later post to the later day and keep the original
// date, so a closed day's figures never change. Closing refuses while a drawer or shift is still open or
// a refund is still pending at the provider, and records any reconciliation difference with the owner's
// acknowledgement. The pure pieces (tender classification, reconciliation arithmetic) are exported for tests.
import { prisma } from "../config/prisma.js";
import { createHash } from "node:crypto";
import { httpError } from "./posService.js";
import { isReportDay, localDay, localRange } from "./reportTime.js";
import { businessDateFor, resolveTimeZone, stableJson } from "./correctionLedgerService.js";
import { policyRoleFor } from "./correctionAuthorizationService.js";
import { notifyCorrectionEvents } from "./correctionNotificationService.js";

const REDUCING = ["VOID", "REFUND_FULL", "REFUND_PARTIAL", "CHARGEBACK_ADJUSTMENT"];
const COUNTED_PAYMENT_STATUSES = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"];

export function tenderOf(payment) {
  if (payment.provider === "MANUAL" && payment.quoteJson?.source === "POS_CASH") return "CASH";
  if (payment.provider === "MANUAL") return "OTHER";
  return "CARD";
}

// Pure: turns collected facts into the reconciliation result.
export function reconcile({ unledgeredRefunds = [], cashRefundLedgerCents = 0, cashRefundCorrectionCents = 0, drawerDiscrepancyCents = 0, drawerAbsoluteCents = Math.abs(drawerDiscrepancyCents), openSessions = 0, openShifts = 0, pendingRefunds = 0 }) {
  const unledgeredRefundCents = unledgeredRefunds.reduce((sum, r) => sum + r.amountCents, 0);
  // Cash refunds come out of the drawer as negative ledger rows; the correction ledger records the same refund.
  const cashParityDiffCents = Math.abs(cashRefundLedgerCents) - Math.abs(cashRefundCorrectionCents);
  const blockers = [];
  if (openSessions) blockers.push({ code: "DRAWER_SESSIONS_OPEN", count: openSessions });
  if (openShifts) blockers.push({ code: "SHIFTS_OPEN", count: openShifts });
  if (pendingRefunds) blockers.push({ code: "REFUNDS_PENDING", count: pendingRefunds });
  // Gross size of every difference: a shortage must never cancel an overage or an unrecorded refund.
  const discrepancyCents = Math.abs(unledgeredRefundCents) + Math.abs(cashParityDiffCents) + drawerAbsoluteCents;
  // Drawer differences are counted minus expected, so shortages and overages follow from the gross size and the net.
  const drawerShortageCents = (drawerAbsoluteCents - drawerDiscrepancyCents) / 2;
  const drawerOverageCents = (drawerAbsoluteCents + drawerDiscrepancyCents) / 2;
  return { unledgeredRefundCount: unledgeredRefunds.length, unledgeredRefundCents, cashParityDiffCents, drawerDiscrepancyCents, drawerShortageCents, drawerOverageCents, discrepancyCents, blockers, balanced: discrepancyCents === 0 && blockers.length === 0 };
}

export function totalsHash(totals, reconciliation) {
  return createHash("sha256").update(stableJson({ totals, reconciliation })).digest("hex");
}

async function collect({ client, restaurantId, locationId, businessDate, timeZone }) {
  const { from, to } = localRange(businessDate, businessDate, timeZone);
  const orderScope = locationId ? { order: { locationId } } : {};
  const payments = await client.restaurantOrderPayment.findMany({
    where: { restaurantId, status: { in: COUNTED_PAYMENT_STATUSES }, paidAt: { gte: from, lt: to }, ...orderScope },
    select: { provider: true, quoteJson: true, totalCents: true, taxCents: true, restaurantTipCents: true, driverTipCents: true }
  });
  const sales = { count: payments.length, capturedCents: 0, taxCents: 0, tipCents: 0, byTender: { CASH: 0, CARD: 0, OTHER: 0 } };
  for (const p of payments) {
    sales.capturedCents += p.totalCents; sales.taxCents += p.taxCents || 0;
    sales.tipCents += (p.restaurantTipCents || 0) + (p.driverTipCents || 0);
    sales.byTender[tenderOf(p)] += p.totalCents;
  }
  const day = new Date(`${businessDate}T00:00:00Z`);
  const entries = await client.financialCorrectionEntry.findMany({
    where: { restaurantId, postedBusinessDate: day, status: { not: "FAILED" }, ...(locationId ? { locationId } : {}) },
    select: { kind: true, amountCents: true, taxDeltaCents: true, tipDeltaCents: true, businessDate: true, tender: true, cashLedgerEntryId: true, afterJson: true }
  });
  // A cancelled order nobody paid moved no money. It is listed by itself, never among the corrections or refunds.
  const isUnpaidVoid = (e) => e.kind === "VOID" && e.amountCents === 0;
  const cancelled = entries.filter(isUnpaidVoid);
  const unpaidVoids = { count: cancelled.length, originalValueCents: cancelled.reduce((sum, e) => sum + (e.afterJson?.originalOrderValueCents || 0), 0), financialImpactCents: 0 };
  const moneyEntries = entries.filter((e) => !isUnpaidVoid(e));
  const corrections = { count: moneyEntries.length, byKind: {}, amountCents: 0, taxDeltaCents: 0, tipDeltaCents: 0, priorPeriodCount: 0, priorPeriodAmountCents: 0, cashRefundCents: 0 };
  for (const e of moneyEntries) {
    const k = (corrections.byKind[e.kind] ||= { count: 0, amountCents: 0 });
    k.count += 1; k.amountCents += e.amountCents;
    corrections.amountCents += e.amountCents; corrections.taxDeltaCents += e.taxDeltaCents; corrections.tipDeltaCents += e.tipDeltaCents;
    if (e.businessDate.getTime() < day.getTime()) { corrections.priorPeriodCount += 1; corrections.priorPeriodAmountCents += e.amountCents; }
    if (REDUCING.includes(e.kind) && e.tender === "CASH" && e.cashLedgerEntryId) corrections.cashRefundCents += e.amountCents;
  }
  const refunds = await client.restaurantRefund.findMany({
    where: { restaurantId, createdAt: { gte: from, lt: to }, status: { in: ["PENDING", "SUCCEEDED"] } },
    select: { id: true, amountCents: true, status: true }
  });
  const ledgered = new Set((await client.financialCorrectionEntry.findMany({ where: { refundId: { in: refunds.map((r) => r.id) } }, select: { refundId: true } })).map((r) => r.refundId));
  const unledgeredRefunds = refunds.filter((r) => !ledgered.has(r.id));
  const pendingRefunds = refunds.filter((r) => r.status === "PENDING").length;
  const cashRows = await client.cashLedgerEntry.findMany({ where: { restaurantId, entryType: "REFUND_CASH", createdAt: { gte: from, lt: to }, ...(locationId ? { locationId } : {}) }, select: { amountCents: true } });
  const cashRefundLedgerCents = cashRows.reduce((sum, r) => sum + r.amountCents, 0);
  const sessionScope = { restaurantId, ...(locationId ? { locationId } : {}) };
  const closedSessions = await client.cashDrawerSession.findMany({ where: { ...sessionScope, closedAt: { gte: from, lt: to } }, select: { discrepancyCents: true } });
  const openSessions = await client.cashDrawerSession.count({ where: { ...sessionScope, closedAt: null, openedAt: { lt: to } } });
  const openShifts = await client.employeeShift.count({ where: { ...sessionScope, status: { in: ["OPEN", "PAUSED"] }, openedAt: { lt: to } } });
  const drawerDiscrepancyCents = closedSessions.reduce((sum, s) => sum + (s.discrepancyCents || 0), 0);
  const reconciliation = reconcile({ unledgeredRefunds, cashRefundLedgerCents, cashRefundCorrectionCents: corrections.cashRefundCents, drawerDiscrepancyCents, drawerAbsoluteCents: closedSessions.reduce((sum, s) => sum + Math.abs(s.discrepancyCents || 0), 0), openSessions, openShifts, pendingRefunds });
  // A tip chosen before payment is already part of the captured amount, so it is not added again.
  const netCollectedCents = sales.capturedCents + corrections.amountCents - (corrections.byKind.TIP_ADJUSTMENT?.amountCents || 0);
  const totals = { businessDate, timeZone, sales, corrections, unpaidVoids, netCollectedCents, closedDrawerSessions: closedSessions.length };
  return { totals, reconciliation, unledgeredRefundIds: unledgeredRefunds.map((r) => r.id) };
}

function assertDay(businessDate) {
  if (!isReportDay(businessDate)) throw httpError("Give the business date as YYYY-MM-DD.", 400, { code: "BUSINESS_DAY_INVALID" });
}
function assertManager(user) {
  const role = policyRoleFor(user?.role);
  if (role !== "MANAGER" && role !== "OWNER") throw httpError("Only a manager or owner can close or review a business day.", 403, { code: "BUSINESS_DAY_ROLE_DENIED" });
  return role;
}

export async function previewBusinessDay({ restaurantId, user, businessDate, locationId = null, client = prisma }) {
  assertDay(businessDate);
  assertManager(user);
  const timeZone = await resolveTimeZone(client, restaurantId, locationId);
  const existing = await client.businessDayClose.findFirst({ where: { restaurantId, businessDate: new Date(`${businessDate}T00:00:00Z`), locationKey: locationId || "" } });
  const data = await collect({ client, restaurantId, locationId, businessDate, timeZone });
  return { ...data, closed: Boolean(existing), closedAt: existing?.closedAt || null };
}

export async function closeBusinessDay({ restaurantId, user, businessDate, locationId = null, discrepancyNote = null, acknowledgeDiscrepancy = false, now = new Date(), client = prisma }) {
  assertDay(businessDate);
  const role = assertManager(user);
  const timeZone = await resolveTimeZone(client, restaurantId, locationId);
  if (localDay(now, timeZone) <= businessDate) throw httpError("A business day can be closed only after it has ended.", 409, { code: "BUSINESS_DAY_NOT_ENDED" });
  const day = new Date(`${businessDate}T00:00:00Z`);
  const locationKey = locationId || "";
  const existing = await client.businessDayClose.findFirst({ where: { restaurantId, businessDate: day, locationKey } });
  if (existing) return { close: existing, replayed: true };
  const { totals, reconciliation } = await collect({ client, restaurantId, locationId, businessDate, timeZone });
  if (reconciliation.blockers.length) throw httpError("Close the open drawers and shifts and settle pending refunds first.", 409, { code: "BUSINESS_DAY_BLOCKED", publicDetails: { blockers: reconciliation.blockers } });
  if (reconciliation.discrepancyCents !== 0) {
    if (role !== "OWNER") throw httpError("This day does not reconcile. An owner must review and acknowledge it.", 403, { code: "BUSINESS_DAY_DISCREPANCY_OWNER_REQUIRED", publicDetails: { reconciliation } });
    if (!acknowledgeDiscrepancy || !discrepancyNote || String(discrepancyNote).trim().length < 3) throw httpError("Acknowledge the difference and explain it.", 409, { code: "BUSINESS_DAY_DISCREPANCY_NOTE_REQUIRED", publicDetails: { reconciliation } });
  }
  const hash = totalsHash(totals, reconciliation);
  try {
    const close = await client.$transaction(async (tx) => {
      const row = await tx.businessDayClose.create({
        data: {
          restaurantId, locationKey, locationId, businessDate: day, timeZone, closedByUserId: user.id, closedAt: now,
          totalsJson: totals, reconciliationJson: reconciliation, discrepancyCents: reconciliation.discrepancyCents,
          discrepancyNote: reconciliation.discrepancyCents !== 0 ? String(discrepancyNote).trim().slice(0, 500) : null,
          acknowledgedByUserId: reconciliation.discrepancyCents !== 0 ? user.id : null, totalsHash: hash
        }
      });
      await tx.auditLog.create({ data: { restaurantId, actorUserId: user.id, action: "finance.business_day.closed", entityType: "BusinessDayClose", entityId: row.id, metadataJson: { businessDate, locationId, discrepancyCents: row.discrepancyCents, totalsHash: hash, netCollectedCents: totals.netCollectedCents } } });
      return row;
    });
    if (close.discrepancyCents !== 0) {
      await notifyCorrectionEvents({ restaurantId, kind: "DAY_CLOSE", amountCents: close.discrepancyCents, actorUserId: user.id, orderNumber: businessDate, events: ["DAY_CLOSE_DISCREPANCY"], correctionId: close.id, reasonCode: "DAY_CLOSE", client });
    }
    return { close, replayed: false };
  } catch (error) {
    if (error?.code === "P2002") return { close: await client.businessDayClose.findFirst({ where: { restaurantId, businessDate: day, locationKey } }), replayed: true };
    throw error;
  }
}

export { businessDateFor };
