// Pure rules for open checks: orders sent to the kitchen and not paid yet. The server owns the orders and
// decides everything that matters; this only chooses what to offer and how to word it.

const ADDABLE_STATUSES = ["PENDING", "ACCEPTED", "PREPARING", "READY", "DELIVERED"];
const COLLECTED = ["PAID", "AUTHORIZED", "PARTIALLY_REFUNDED", "REFUNDED"];

export const isUnpaid = (order) => !COLLECTED.includes(order?.restaurantOrderPayment?.status) && !COLLECTED.includes(order?.payment?.status);

export const canAddToCheck = (order) => Boolean(order) && isUnpaid(order) && ADDABLE_STATUSES.includes(order.status) && !order.restaurantOrderPayment?.checkoutIdempotencyKeyHash;

export const canPayCheck = (order) => canAddToCheck(order);

const FULFILLMENT_LABELS = { SENT: "Sent to kitchen", ACCEPTED: "Accepted", PREPARING: "Preparing", READY: "Ready", SERVED: "Served", NOT_REQUIRED: "No kitchen items", CANCELLED: "Cancelled" };
const PAYMENT_LABELS = { UNPAID: "Not paid", CARD_PENDING: "Card started, not paid", PROCESSING: "Card processing", FAILED: "Card failed, not paid", AUTHORIZED: "Card authorized", PAID: "Paid", PARTIALLY_REFUNDED: "Partly refunded", REFUNDED: "Refunded" };

// Kitchen progress and payment are shown separately: a ready order can be unpaid, a paid one still cooking.
export function checkStatusLine(order) {
  if (!order?.fulfillmentStatus) return order?.status || "";
  return [order.tableNumber ? `Table ${order.tableNumber}` : null, `Kitchen: ${FULFILLMENT_LABELS[order.fulfillmentStatus] || order.fulfillmentStatus}`, `Payment: ${PAYMENT_LABELS[order.paymentStatus] || order.paymentStatus}`].filter(Boolean).join(" · ");
}

// The payment screen works from a quote; an existing check already has its server-computed totals.
export function quoteForCheck(order) {
  return {
    id: `check:${order.id}`,
    subtotalCents: order.subtotalCents,
    taxCents: order.taxCents,
    tipCents: order.tipCents || 0,
    deliveryFeeCents: order.deliveryFeeCents || 0,
    discountCents: order.discountCents || 0,
    totalCents: order.totalCents
  };
}

// What is being sent. The same content keeps the same Idempotency-Key, so a retry cannot send it twice.
export function kitchenSendSignature({ checkId = null, orderSequence = 0, orderType, tableNumber = "", cart = [] }) {
  return JSON.stringify([checkId, orderSequence, orderType, tableNumber, cart.map((line) => [line.menuItemId, line.quantity, line.modifierSignature || "", line.specialInstructions || ""])]);
}

export function createSendAttempts(newKey = () => globalThis.crypto.randomUUID()) {
  const attempts = new Map();
  return {
    for(signature) {
      if (!attempts.has(signature)) attempts.set(signature, { key: newKey(), quoteId: null });
      return attempts.get(signature);
    },
    finish(signature) {
      attempts.delete(signature);
    }
  };
}

// After a lost reply or a server fault the order may exist, so the retry must reuse the key. A clear refusal
// means nothing was created.
export function sendOutcomeUnknown(error) {
  const status = Number(error?.status || error?.payload?.status || 0);
  return !status || status >= 500 || status === 408;
}

function itemLines(item) {
  return [
    `${item.quantity}x ${item.name}`,
    ...(item.modifiers || []).map((modifier) => `  + ${modifier.group ? `${modifier.group}: ` : ""}${modifier.name}`),
    ...(item.specialInstructions ? [`  ! ${item.specialInstructions}`] : [])
  ];
}

// Arguments for the existing printer routing. When a ticket is split between stations each station gets the
// same heading and only its own lines. The ticket number keeps a retry from printing a second copy.
export function kitchenPrintRequest({ ticket, order, settings, locationId = null }) {
  const heading = String(ticket.ticketText || "").split("\n\n")[0];
  return {
    settings,
    order: { id: order.id, orderNumber: order.orderNumber },
    kind: "kitchen",
    orderType: order.type || ticket.type || null,
    items: ticket.items || [],
    revision: ticket.revision || 1,
    locationId: locationId || order.locationId || null,
    ticketText: ticket.ticketText,
    renderTicket: (items) => [heading, "", ...items.flatMap(itemLines)].join("\n")
  };
}

export function sentToKitchenMessage({ order, added = false }) {
  return added
    ? `New items were sent to the kitchen for ${order.orderNumber}.`
    : `${order.orderNumber} was sent to the kitchen. It is not paid yet; find it under Open orders.`;
}
