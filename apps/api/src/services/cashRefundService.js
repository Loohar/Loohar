// Cash refunds at the register.
//
// The original sale is never edited. A refund is a new RestaurantRefund row linked to the original
// payment, a negative entry in the cash ledger, a drawer movement and an audit record, all written in
// one transaction. Loohar records that cash was handed back; it cannot verify that it was, so the
// record names who did it, on which register and shift, and why.
import crypto from "crypto";
import { prisma } from "../config/prisma.js";
import { normalizeRefundIdempotencyKey, refundIdempotencyKeyHash } from "../modules/orderPayments/checkoutIdempotency.js";
import { appendCorrection } from "./correctionLedgerService.js";
import { authorizeCorrection, consumeApprovals, stepUpOwner } from "./correctionAuthorizationService.js";
import { notifyCorrectionEvents } from "./correctionNotificationService.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError, requireCashRegisterAccess } from "./posService.js";

const REFUNDABLE_STATUSES = ["PAID", "PARTIALLY_REFUNDED"];
export const FULL_REFUND_CORRECTIONS = ["VOID_ENTERED_IN_ERROR", "DUPLICATE_PAYMENT"];

export function isCashSalePayment(orderPayment) {
  return orderPayment?.provider === "MANUAL" && orderPayment?.quoteJson?.source === "POS_CASH";
}

// The share of the order's tax carried by each refund. Computed from running totals so that the
// shares of any series of partial refunds add up to exactly the tax collected once fully refunded.
export function refundTaxShareCents({ taxCents, totalCents, refundedBeforeCents, refundCents }) {
  if (!totalCents) return 0;
  const upTo = (amount) => Math.round((taxCents * amount) / totalCents);
  return upTo(refundedBeforeCents + refundCents) - upTo(refundedBeforeCents);
}

function refundResult(refund, extra = {}) {
  return {
    refund: {
      id: refund.id,
      status: refund.status,
      provider: refund.provider,
      amountCents: refund.amountCents,
      reason: refund.reason,
      createdAt: refund.createdAt
    },
    ...extra
  };
}

export async function refundCashPayment({
  restaurantId,
  user,
  orderId,
  amountCents,
  reason,
  idempotencyKey,
  deviceId,
  fingerprint,
  sessionDevice = null,
  correctionKind = null,
  reasonCode = null,
  approvalIds = [],
  mfaCode = null
}) {
  await assertPosFeature(restaurantId, "POST");
  // A cashier needs no standing refund permission: every cashier refund requires a manager's sign-off below.
  await assertPosPermission(user, restaurantId, user.role === "CASHIER" ? POS_PERMISSION.ACCESS : POS_PERMISSION.REFUND_CASH);
  const key = normalizeRefundIdempotencyKey(idempotencyKey);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw httpError("Enter a refund amount greater than zero, in whole cents.", 400, { code: "POS_CASH_REFUND_AMOUNT_INVALID" });
  }
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3 || cleanReason.length > 500) {
    throw httpError("Enter the reason for this refund (3 to 500 characters).", 400, { code: "POS_CASH_REFUND_REASON_REQUIRED" });
  }
  if (!reasonCode) throw httpError("Choose a reason code for this refund.", 400, { code: "POS_CORRECTION_REASON_CODE_REQUIRED" });
  if (!orderId) throw httpError("orderId is required.", 400, { code: "POS_CASH_ORDER_REQUIRED" });
  // A void or duplicate-payment correction is a full refund that is also recorded as a correction.
  if (correctionKind != null && !FULL_REFUND_CORRECTIONS.includes(correctionKind)) {
    throw httpError("Unknown correction type.", 400, { code: "POS_CORRECTION_KIND_INVALID" });
  }

  const { device, shift, cashDrawer } = await requireCashRegisterAccess({ restaurantId, user, deviceId, fingerprint, verifiedDevice: sessionDevice });
  const locationId = shift.locationId || device.locationId || null;
  const order = await prisma.order.findFirst({
    where: { id: orderId, restaurantId, locationId },
    include: { payment: true, restaurantOrderPayment: true }
  });
  if (!order) throw httpError("Order not found for this register location.", 404, { code: "POS_CASH_ORDER_NOT_FOUND" });
  const original = order.restaurantOrderPayment;
  if (!original || !isCashSalePayment(original)) {
    throw httpError("Only a sale paid in cash at the register can be refunded in cash.", 409, { code: "POS_CASH_REFUND_NOT_CASH_SALE" });
  }
  const keyHash = refundIdempotencyKeyHash({ orderPaymentId: original.id, idempotencyKey: key });
  const actor = await stepUpOwner(user, mfaCode);

  let pendingNotify = null;
  const outcome = await prisma.$transaction(async (tx) => {
    // Lock the payment so concurrent refunds see each other, then the drawer so a shift close
    // cannot count the drawer while cash is leaving it.
    await tx.$queryRaw`SELECT id FROM "RestaurantOrderPayment" WHERE id = ${original.id} FOR UPDATE`;
    const replay = await tx.restaurantRefund.findUnique({ where: { idempotencyKey: keyHash } });
    if (replay) {
      if (replay.amountCents !== amountCents) {
        throw httpError("This Idempotency-Key was already used for a different refund.", 409, { code: "REFUND_IDEMPOTENCY_KEY_REUSED" });
      }
      return refundResult(replay, { replayed: true });
    }
    const payment = await tx.restaurantOrderPayment.findUnique({ where: { id: original.id } });
    if (!REFUNDABLE_STATUSES.includes(payment.status)) {
      throw httpError("This sale has nothing left to refund.", 409, { code: "POS_CASH_REFUND_NOT_REFUNDABLE" });
    }
    const prior = await tx.restaurantRefund.aggregate({
      where: { orderPaymentId: payment.id, status: { in: ["PENDING", "SUCCEEDED"] } },
      _sum: { amountCents: true }
    });
    const refundedBeforeCents = prior._sum.amountCents || 0;
    const remainingCents = payment.totalCents - refundedBeforeCents;
    if (amountCents > remainingCents) {
      throw httpError("The refund is larger than the amount still refundable on this sale.", 409, { code: "POS_CASH_REFUND_EXCEEDS_BALANCE", remainingCents });
    }

    if (correctionKind && (refundedBeforeCents !== 0 || amountCents !== payment.totalCents)) {
      throw httpError("A void or duplicate-payment correction must return the whole sale, with nothing refunded before.", 409, { code: "POS_CORRECTION_NOT_FULL_SALE", remainingCents });
    }

    await tx.$queryRaw`SELECT id FROM "CashDrawer" WHERE id = ${cashDrawer.id} FOR UPDATE`;
    const [drawer, openShiftRow] = await Promise.all([
      tx.cashDrawer.findUnique({ where: { id: cashDrawer.id } }),
      tx.employeeShift.findFirst({ where: { id: shift.id, restaurantId, status: "OPEN" }, select: { id: true } })
    ]);
    if (!openShiftRow || drawer?.status !== "OPEN") {
      throw httpError("Open a shift with an open cash drawer before refunding cash.", 409, { code: "POS_CASH_REFUND_DRAWER_CLOSED" });
    }
    if (drawer.currentBalanceCents < amountCents) {
      throw httpError("The drawer does not hold enough cash for this refund.", 409, { code: "POS_CASH_REFUND_DRAWER_SHORT", drawerBalanceCents: drawer.currentBalanceCents });
    }

    const now = new Date();
    // Policy gate: role, amount tier, owner step-up, independent approvals, closed-day rule. Throws 403
    // with CORRECTION_DENIED or CORRECTION_APPROVAL_REQUIRED before anything is written.
    const ledgerKind = correctionKind === "VOID_ENTERED_IN_ERROR" ? "VOID" : amountCents === payment.totalCents && refundedBeforeCents === 0 ? "REFUND_FULL" : "REFUND_PARTIAL";
    const authz = await authorizeCorrection({
      tx, restaurantId, locationId, user: actor, kind: ledgerKind, amountCents, orderPaymentId: payment.id, orderId: order.id,
      original: { capturedAt: payment.paidAt || payment.createdAt }, approvalIds, now, shiftClosedAt: null, deviceId: device.id, reasonCode, reasonCodeErrorCode: "POS_CORRECTION_REASON_CODE_INVALID"
    });
    const refundedAfterCents = refundedBeforeCents + amountCents;
    const fullyRefunded = refundedAfterCents === payment.totalCents;
    const taxShareCents = refundTaxShareCents({ taxCents: payment.taxCents, totalCents: payment.totalCents, refundedBeforeCents, refundCents: amountCents });
    const refund = await tx.restaurantRefund.create({
      data: {
        restaurantId,
        orderPaymentId: payment.id,
        provider: "MANUAL",
        idempotencyKey: keyHash,
        status: "SUCCEEDED",
        amountCents,
        reason: cleanReason,
        requestedByUserId: user.id,
        processedAt: now,
        completedAt: now
      }
    });
    const ledger = await tx.cashLedgerEntry.create({
      data: {
        restaurantId,
        locationId: shift.locationId,
        cashDrawerId: drawer.id,
        shiftId: shift.id,
        orderId: order.id,
        paymentId: order.payment?.id || null,
        actorUserId: user.id,
        amountCents: -amountCents,
        entryType: "REFUND_CASH",
        note: `Cash refund for ${order.orderNumber}: ${cleanReason}`.slice(0, 500)
      }
    });
    await tx.cashDrawer.update({ where: { id: drawer.id }, data: { currentBalanceCents: { decrement: amountCents } } });
    const status = fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED";
    await tx.restaurantOrderPayment.update({ where: { id: payment.id }, data: { status } });
    // The older Payment table has no partial state; it changes only once nothing is left.
    if (fullyRefunded && order.payment) {
      await tx.payment.update({ where: { id: order.payment.id }, data: { status: "REFUNDED", refundedAt: now } });
    }
    let correction = null;
    if (correctionKind) {
      correction = await tx.financialCorrection.create({
        data: {
          restaurantId,
          locationId: shift.locationId,
          kind: correctionKind,
          orderId: order.id,
          orderPaymentId: payment.id,
          refundId: refund.id,
          amountCents,
          reason: cleanReason,
          createdByUserId: user.id,
          idempotencyKey: keyHash,
          metadataJson: { ledgerId: ledger.id, shiftId: shift.id, cashDrawerId: drawer.id, originalStatus: payment.status }
        }
      });
    }
    const tipTotalCents = (payment.restaurantTipCents || 0) + (payment.driverTipCents || 0);
    const tipShareCents = refundTaxShareCents({ taxCents: tipTotalCents, totalCents: payment.totalCents, refundedBeforeCents, refundCents: amountCents });
    const openSession = await tx.cashDrawerSession.findFirst({ where: { cashDrawerId: drawer.id, closedAt: null }, select: { id: true } });
    const appended = await appendCorrection(tx, {
      restaurantId, locationId: shift.locationId, kind: ledgerKind, orderId: order.id, orderPaymentId: payment.id, refundId: refund.id,
      cashLedgerEntryId: ledger.id, cashDrawerSessionId: openSession?.id || null, shiftId: shift.id, deviceId: device.id,
      provider: "MANUAL", idempotencyKey: keyHash, request: { orderPaymentId: payment.id, kind: ledgerKind, amountCents },
      reasonCode, reasonNote: cleanReason, amountCents: -amountCents, taxDeltaCents: -taxShareCents, tipDeltaCents: -tipShareCents,
      before: { status: payment.status, totalCents: payment.totalCents, refundedCents: refundedBeforeCents, drawerBalanceCents: drawer.currentBalanceCents },
      after: { status, totalCents: payment.totalCents, refundedCents: refundedAfterCents, drawerBalanceCents: drawer.currentBalanceCents - amountCents },
      tender: "CASH", refundTender: "CASH", policyVersion: authz.policy.version, policySnapshot: { tiers: authz.decision.approval?.tier ?? null, notify: authz.notify },
      approvalIds: authz.approvalRows.map((r) => r.id), businessDate: authz.businessDate, postedBusinessDate: authz.postedBusinessDate,
      periodClosedAtCreate: authz.periodClosedAtCreate, actorRole: user.role, createdByUserId: user.id, now
    });
    await consumeApprovals(tx, authz.approvalRows, appended.entry.id);
    pendingNotify = { restaurantId, kind: ledgerKind, amountCents, actorUserId: user.id, orderNumber: order.orderNumber, events: authz.notify, correctionId: appended.entry.id, reasonCode, approverIds: authz.approvalRows.map((r) => r.approverUserId) };
    const receipt = await tx.posReceipt.create({
      data: {
        restaurantId,
        locationId: shift.locationId,
        deviceId: device.id,
        orderId: order.id,
        receiptNumber: `REFUND-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        kind: "CUSTOMER_RECEIPT",
        payloadJson: {
          documentType: "CASH_REFUND",
          orderId: order.id,
          orderNumber: order.orderNumber,
          refundId: refund.id,
          refundCents: amountCents,
          refundTaxShareCents: taxShareCents,
          originalTotalCents: payment.totalCents,
          refundedToDateCents: refundedAfterCents,
          totalCents: -amountCents,
          paymentStatus: status,
          reason: cleanReason,
          createdAt: now.toISOString()
        },
        createdByUserId: user.id
      }
    });
    await tx.auditLog.create({
      data: {
        actorUserId: user.id,
        restaurantId,
        action: "pos.cash.refunded",
        entityType: "RestaurantOrderPayment",
        entityId: payment.id,
        metadataJson: {
          orderId: order.id,
          refundId: refund.id,
          correctionId: correction?.id || null,
          ledgerId: ledger.id,
          receiptId: receipt.id,
          reason: cleanReason,
          originalTotalCents: payment.totalCents,
          originalTaxCents: payment.taxCents,
          originalTipCents: (payment.restaurantTipCents || 0) + (payment.driverTipCents || 0),
          refundCents: amountCents,
          refundTaxShareCents: taxShareCents,
          refundedBeforeCents,
          refundedAfterCents,
          reasonCode,
          requestedByUserId: user.id,
          approverUserIds: authz.approvalRows.map((r) => r.approverUserId),
          statusBefore: payment.status,
          statusAfter: status,
          shiftId: shift.id,
          deviceId: device.id,
          cashDrawerId: drawer.id
        }
      }
    });
    return refundResult(refund, {
      correctionId: appended.entry.id,
      replayed: false,
      paymentStatus: status,
      originalTotalCents: payment.totalCents,
      refundedToDateCents: refundedAfterCents,
      remainingCents: payment.totalCents - refundedAfterCents,
      refundTaxShareCents: taxShareCents,
      drawerBalanceCents: drawer.currentBalanceCents - amountCents,
      receiptNumber: receipt.receiptNumber
    });
  });
  if (pendingNotify) await notifyCorrectionEvents(pendingNotify);
  return outcome;
}
