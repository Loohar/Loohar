// Owner notifications for financial corrections: high-value refunds, closed-day corrections, chargeback
// adjustments and unusual refund activity. Sent through the existing notification service, so staging
// uses the console provider. A notification failure never fails or rolls back the correction. Messages carry
// the order number, amount, kind, reason code and who acted; never card data or customer details.
import { prisma } from "../config/prisma.js";
import { sendEmail } from "./notificationService.js";
import { loadPolicy } from "./correctionLedgerService.js";

export const NOTIFY_LABELS = {
  HIGH_VALUE_REFUND: "High-value refund or void",
  CLOSED_DAY_CORRECTION: "Correction to a closed business day",
  CHARGEBACK_ADJUSTMENT: "Chargeback adjustment",
  CHARGEBACK_REVERSAL: "Chargeback reversal",
  UNUSUAL_REFUND_RATE: "Unusual number of refunds by one employee",
  DAY_CLOSE_DISCREPANCY: "Business day closed with an acknowledged difference"
};
const REDUCING = ["VOID", "REFUND_FULL", "REFUND_PARTIAL", "CHARGEBACK_ADJUSTMENT"];
const dollars = (cents) => `$${(Math.abs(cents) / 100).toFixed(2)}`;

export async function ownersToNotify(client, restaurantId) {
  return client.user.findMany({
    where: { restaurantId, role: { in: ["RESTAURANT_OWNER", "TENANT_OWNER"] } },
    select: { id: true, email: true }
  });
}

export async function notifyCorrectionEvents({ restaurantId, kind, amountCents, actorUserId, orderNumber, events = [], correctionId, reasonCode, approverIds = [], unpaid = false, client = prisma, send = sendEmail, now = new Date() }) {
  try {
    const policy = await loadPolicy(client, restaurantId, now);
    const all = new Set(events);
    const limit = policy.notify?.refundsPerActorPerDay;
    if (limit && REDUCING.includes(kind) && actorUserId) {
      const count = await client.financialCorrectionEntry.count({
        where: { restaurantId, createdByUserId: actorUserId, kind: { in: REDUCING }, createdAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }
      });
      if (count >= limit) all.add("UNUSUAL_REFUND_RATE");
    }
    if (!all.size) return { sent: 0, events: [] };
    const owners = (await ownersToNotify(client, restaurantId)).filter((o) => o.email);
    const labels = [...all].map((e) => NOTIFY_LABELS[e] || e);
    const lines = [
      `Kind: ${kind}`, unpaid ? `Order value: ${dollars(amountCents)} (unpaid order cancelled; no money was returned)` : `Amount: ${dollars(amountCents)}`, `Order: ${orderNumber || "n/a"}`, `Reason code: ${reasonCode}`,
      `Done by user id: ${actorUserId}`, `Approved by user ids: ${approverIds.join(", ") || "none"}`, `Record id: ${correctionId}`, `Events: ${labels.join("; ")}`
    ];
    let sent = 0;
    for (const owner of owners) {
      await send({ to: owner.email, subject: `Loohar finance alert: ${labels[0]}`, template: "finance_alert", data: { headline: "A financial correction needs your attention.", lines } });
      sent += 1;
    }
    return { sent, events: [...all] };
  } catch (error) {
    console.error("Finance notification failed", error?.message || error);
    return { sent: 0, events: [], error: true };
  }
}
