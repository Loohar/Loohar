// Open checks: orders that were sent to the kitchen and are not paid yet.
//
// There is no second order system. A check is an ordinary Order (with the register's PosOrderSession
// holding its table and party details), so it survives a cashier switch or an app restart. Items can be
// added to it and the kitchen is sent only what is new or changed. Taking something off, or cancelling the
// order, is a void and goes through the authority rules in orderVoidService.
//
// Every change takes the same per-order lock as the payment and void paths, so an order cannot gain items
// while it is being paid or voided, and a retried request is recognised by its Idempotency-Key.
import crypto from "node:crypto";
import { prisma } from "../config/prisma.js";
import { calculatePosPricingSnapshot } from "../../../shared/posOfflinePricing.js";
import { dayCloseFor, businessDateFor, resolveTimeZone } from "./correctionLedgerService.js";
import { CANCELLATION_REVISION, goesToKitchen, kitchenTicket, menuCategories } from "./kitchenTicketService.js";
import { emitKitchenUpdate, emitOrderUpdate } from "./realtimeService.js";
import { hasCollectedMoney, paymentStatusFor } from "./unpaidOrderState.js";
import { POS_PERMISSION, assertPosFeature, assertPosPermission, httpError, resolvePosLocationId } from "./posService.js";

// Statuses in which a check can still be added to. DELIVERED covers a table that was served and orders more.
export const ADDABLE_ORDER_STATUSES = Object.freeze(["PENDING", "ACCEPTED", "PREPARING", "READY", "DELIVERED"]);
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{15,127}$/;

const orderInclude = { restaurantOrderPayment: true, payment: true, taxSnapshot: true, customer: true, location: true, items: true, statusHistory: { orderBy: { createdAt: "asc" } } };

function requireKey(idempotencyKey) {
  const key = String(idempotencyKey || "");
  if (!KEY_PATTERN.test(key)) throw httpError("A valid Idempotency-Key header is required.", 400, { code: "POS_IDEMPOTENCY_KEY_REQUIRED" });
  return key;
}

const receiptNumberFor = (prefix, restaurantId, orderId, key) =>
  `${prefix}-${crypto.createHash("sha256").update(`${restaurantId}|${orderId}|${key}`).digest("hex").slice(0, 32).toUpperCase()}`;

async function registerContext({ restaurantId, user, sessionDevice, permission = POS_PERMISSION.SEND_TO_KITCHEN, method = "POST" }) {
  await assertPosFeature(restaurantId, method);
  await assertPosPermission(user, restaurantId, permission);
  if (!sessionDevice?.id) throw httpError("Unlock this register first.", 401, { code: "POS_SESSION_REQUIRED" });
  return { locationId: await resolvePosLocationId(restaurantId, sessionDevice.locationId) };
}

async function findCheck(client, { restaurantId, locationId, orderId }) {
  const order = await client.order.findFirst({ where: { id: String(orderId || ""), restaurantId, locationId }, include: orderInclude });
  if (!order) throw httpError("Order not found for this register location.", 404, { code: "POS_CHECK_NOT_FOUND" });
  return order;
}

async function lockOrder(tx, orderId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order-payment:${orderId}`}))`;
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${String(orderId)} FOR UPDATE`;
}

// An unpaid check, with no card attempt that could still charge the old total.
async function assertOpenForChanges(tx, order) {
  if (!ADDABLE_ORDER_STATUSES.includes(order.status)) throw httpError("This order is closed.", 409, { code: "POS_ORDER_CLOSED" });
  if (hasCollectedMoney(order)) throw httpError("This order is already paid. Ring the new items as a new order.", 409, { code: "POS_CHECK_ALREADY_PAID" });
  const payment = order.restaurantOrderPayment;
  if (payment?.checkoutIdempotencyKeyHash) throw httpError("This is an online order. Ring new items as a new order.", 409, { code: "POS_CHECK_ONLINE_ORDER" });
  if (payment && (["PROCESSING", "REQUIRES_CONFIRMATION"].includes(payment.status) || (payment.status === "REQUIRES_PAYMENT_METHOD" && payment.providerPaymentIntentId))) {
    throw httpError("A card payment is in progress for this order. Cancel it on the reader first.", 409, { code: "POS_CHECK_CARD_IN_PROGRESS" });
  }
  const timeZone = await resolveTimeZone(tx, order.restaurantId, order.locationId);
  if (await dayCloseFor(tx, { restaurantId: order.restaurantId, locationId: order.locationId, businessDate: businessDateFor(order.createdAt, timeZone) })) {
    throw httpError("This order belongs to a closed business day. Ring new items as a new order.", 409, { code: "POS_CHECK_PERIOD_CLOSED" });
  }
}

const sessionFor = (client, restaurantId, orderId) =>
  client.posOrderSession.findFirst({ where: { restaurantId, orderId }, orderBy: { createdAt: "asc" } });

async function nextRevision(tx, restaurantId, orderId) {
  const tickets = await tx.posReceipt.findMany({ where: { restaurantId, orderId, kind: "KITCHEN_TICKET" }, select: { payloadJson: true } });
  const sent = tickets.map((row) => Number(row.payloadJson?.revision || 1)).filter((revision) => revision < CANCELLATION_REVISION);
  return Math.max(1, ...sent) + 1;
}

// Totals are recomputed on the server from every line, at the tax rate the check was opened with.
function repriced(order, addedLines, quote) {
  const snapshot = order.taxSnapshot;
  const lines = [...order.items, ...addedLines].map((item) => ({ quantity: item.quantity, unitPriceCents: item.unitPriceCents }));
  if (snapshot) {
    return calculatePosPricingSnapshot({
      lineItems: lines, discountCents: order.discountCents, deliveryFeeCents: order.deliveryFeeCents,
      taxRateBps: snapshot.taxRateBps, taxInclusive: snapshot.jurisdictionJson?.taxInclusive === true, tipCents: order.tipCents
    });
  }
  const subtotalCents = order.subtotalCents + quote.subtotalCents;
  const taxCents = order.taxCents + quote.taxCents;
  return { subtotalCents, taxCents, taxableAmountCents: Math.max(0, subtotalCents - order.discountCents), totalCents: order.totalCents + quote.subtotalCents + quote.taxCents };
}

export async function addItemsToOpenOrder({ restaurantId, user, orderId, quoteId, idempotencyKey, sessionDevice }) {
  const { locationId } = await registerContext({ restaurantId, user, sessionDevice });
  const key = requireKey(idempotencyKey);
  if (!quoteId) throw httpError("quoteId is required.", 400, { code: "POS_QUOTE_REQUIRED" });
  const receiptNumber = receiptNumberFor("ADD", restaurantId, String(orderId), key);

  const result = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await findCheck(tx, { restaurantId, locationId, orderId });
    const earlier = await tx.posReceipt.findUnique({ where: { restaurantId_receiptNumber: { restaurantId, receiptNumber } } });
    if (earlier) {
      if (earlier.payloadJson?.quoteId !== quoteId) throw httpError("This Idempotency-Key was already used for different items.", 409, { code: "POS_IDEMPOTENCY_KEY_REUSED" });
      return { replayed: true, order, receipt: earlier };
    }
    await assertOpenForChanges(tx, order);
    const quote = await tx.orderQuote.findFirst({ where: { id: String(quoteId), restaurantId, locationId } });
    if (!quote || quote.voidedAt) throw httpError("POS quote not found.", 404, { code: "POS_QUOTE_NOT_FOUND" });
    if (quote.orderType !== order.type) throw httpError("Price the new items for this order type.", 409, { code: "POS_CHECK_ORDER_TYPE_MISMATCH" });
    if (quote.discountCents || quote.tipCents) throw httpError("Added items cannot carry a discount or tip.", 409, { code: "POS_CHECK_ADDITION_PRICING_INVALID" });
    const claimed = await tx.orderQuote.updateMany({ where: { id: quote.id, acceptedAt: null, voidedAt: null, expiresAt: { gt: new Date() } }, data: { acceptedAt: new Date() } });
    if (claimed.count !== 1) throw httpError("POS quote has already been submitted or expired.", 409, { code: "POS_QUOTE_UNAVAILABLE" });

    const now = new Date();
    const revision = await nextRevision(tx, restaurantId, order.id);
    const lines = quote.lineItemsJson;
    const added = [];
    for (const line of lines) {
      added.push(await tx.orderItem.create({
        data: {
          orderId: order.id, menuItemId: line.menuItemId, name: line.name, quantity: line.quantity, unitPriceCents: line.unitPriceCents,
          optionsJson: {
            options: line.options || [], modifiers: line.modifiers || line.options || [], optionIds: line.optionIds || line.modifierOptionIds || [],
            specialInstructions: line.specialInstructions || "", sendToKitchen: line.sendToKitchen !== false,
            kitchen: { revision, addedAt: now.toISOString(), addedByUserId: user.id }
          }
        }
      }));
    }
    const totals = repriced(order, added, quote);
    const forKitchen = added.filter(goesToKitchen);
    // New food puts a finished ticket back in the kitchen queue.
    const reopen = forKitchen.length > 0 && ["READY", "DELIVERED"].includes(order.status);
    const description = added.map((item) => `${item.quantity}x ${item.name}`).join(", ");
    await tx.order.update({
      where: { id: order.id },
      data: {
        subtotalCents: totals.subtotalCents, taxCents: totals.taxCents, totalCents: totals.totalCents,
        status: reopen ? "PENDING" : order.status,
        statusHistory: { create: { status: reopen ? "PENDING" : order.status, note: `Added: ${description}`.slice(0, 500), changedBy: user.id } }
      }
    });
    if (order.taxSnapshot) {
      await tx.orderTaxSnapshot.update({ where: { orderId: order.id }, data: { taxableAmountCents: totals.taxableAmountCents, taxCents: totals.taxCents } });
    }
    const session = await sessionFor(tx, restaurantId, order.id);
    const receipt = await tx.posReceipt.create({
      data: {
        restaurantId, locationId, deviceId: sessionDevice.id, sessionId: session?.id || null, orderId: order.id, receiptNumber, kind: "KITCHEN_TICKET", createdByUserId: user.id,
        payloadJson: {
          ...kitchenTicket({ type: "ADDITION", order, items: forKitchen, revision, tableNumber: session?.customerJson?.tableNumber, categories: await menuCategories(tx, restaurantId, forKitchen), createdAt: now }),
          quoteId: quote.id
        }
      }
    });
    await tx.auditLog.create({
      data: {
        restaurantId, actorUserId: user.id, action: "pos.order.items_added", entityType: "Order", entityId: order.id,
        metadataJson: { orderNumber: order.orderNumber, quoteId: quote.id, revision, items: added.map((item) => ({ id: item.id, name: item.name, quantity: item.quantity, unitPriceCents: item.unitPriceCents })), totalBeforeCents: order.totalCents, totalAfterCents: totals.totalCents, deviceId: sessionDevice.id }
      }
    });
    return { replayed: false, order: await findCheck(tx, { restaurantId, locationId, orderId }), receipt, kitchenItems: forKitchen.length };
  });

  if (!result.replayed) {
    if (result.kitchenItems) emitKitchenUpdate(result.order);
    emitOrderUpdate(result.order);
  }
  return { replayed: result.replayed, order: result.order, receipt: result.receipt };
}

// A change to how an already-sent item is made (no money changes). The kitchen is sent that item only.
export async function changeItemInstructions({ restaurantId, user, orderId, itemId, specialInstructions, idempotencyKey, sessionDevice }) {
  const { locationId } = await registerContext({ restaurantId, user, sessionDevice, permission: POS_PERMISSION.EDIT_ORDER });
  const key = requireKey(idempotencyKey);
  const text = String(specialInstructions ?? "").trim().slice(0, 500);
  const receiptNumber = receiptNumberFor("CHG", restaurantId, String(orderId), key);
  const result = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await findCheck(tx, { restaurantId, locationId, orderId });
    const earlier = await tx.posReceipt.findUnique({ where: { restaurantId_receiptNumber: { restaurantId, receiptNumber } } });
    if (earlier) return { replayed: true, order, receipt: earlier };
    await assertOpenForChanges(tx, order);
    const item = order.items.find((row) => row.id === itemId);
    if (!item) throw httpError("That item is not on this order.", 404, { code: "POS_CHECK_ITEM_NOT_FOUND" });
    const before = item.optionsJson?.specialInstructions || "";
    if (before === text) throw httpError("Nothing changed for this item.", 409, { code: "POS_CHECK_ITEM_UNCHANGED" });
    const revision = await nextRevision(tx, restaurantId, order.id);
    const now = new Date();
    const changed = await tx.orderItem.update({ where: { id: item.id }, data: { optionsJson: { ...(item.optionsJson || {}), specialInstructions: text, kitchen: { ...(item.optionsJson?.kitchen || {}), changedRevision: revision, changedAt: now.toISOString(), changedByUserId: user.id } } } });
    await tx.order.update({ where: { id: order.id }, data: { updatedAt: now, statusHistory: { create: { status: order.status, note: `Changed ${item.name}: ${text || "instructions removed"}`.slice(0, 500), changedBy: user.id } } } });
    const session = await sessionFor(tx, restaurantId, order.id);
    const receipt = await tx.posReceipt.create({
      data: {
        restaurantId, locationId, deviceId: sessionDevice.id, sessionId: session?.id || null, orderId: order.id, receiptNumber, kind: "KITCHEN_TICKET", createdByUserId: user.id,
        payloadJson: kitchenTicket({ type: "CHANGE", order, items: [changed], revision, tableNumber: session?.customerJson?.tableNumber, note: text ? "" : "Instructions removed", categories: await menuCategories(tx, restaurantId, [changed]), createdAt: now })
      }
    });
    await tx.auditLog.create({ data: { restaurantId, actorUserId: user.id, action: "pos.order.item_changed", entityType: "Order", entityId: order.id, metadataJson: { itemId: item.id, name: item.name, before, after: text, revision, deviceId: sessionDevice.id } } });
    return { replayed: false, order: await findCheck(tx, { restaurantId, locationId, orderId }), receipt };
  });
  if (!result.replayed) emitKitchenUpdate(result.order);
  return result;
}

export async function assignCheckTable({ restaurantId, user, orderId, tableNumber, sessionDevice }) {
  const { locationId } = await registerContext({ restaurantId, user, sessionDevice, permission: POS_PERMISSION.EDIT_ORDER });
  const table = String(tableNumber ?? "").trim();
  if (!table || table.length > 40) throw httpError("Enter the table number (up to 40 characters).", 400, { code: "POS_TABLE_INVALID" });
  const result = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await findCheck(tx, { restaurantId, locationId, orderId });
    if (order.type !== "DINE_IN") throw httpError("Only a dine-in order has a table.", 409, { code: "POS_TABLE_NOT_DINE_IN" });
    await assertOpenForChanges(tx, order);
    const session = await sessionFor(tx, restaurantId, order.id);
    const before = session?.customerJson?.tableNumber || null;
    if (before === table) return { changed: false, order };
    const customerJson = { ...(session?.customerJson || {}), tableNumber: table };
    if (session) await tx.posOrderSession.update({ where: { id: session.id }, data: { customerJson, updatedByUserId: user.id } });
    else await tx.posOrderSession.create({ data: { restaurantId, locationId, deviceId: sessionDevice.id, orderId: order.id, status: "SUBMITTED", orderType: order.type, cartJson: { lineItems: [] }, customerJson, submittedAt: new Date(), createdByUserId: user.id } });
    // The kitchen reads the table from the order notes.
    const otherNotes = String(order.notes || "").split("\n").filter((line) => line && !line.startsWith("Table: "));
    await tx.order.update({ where: { id: order.id }, data: { notes: [`Table: ${table}`, ...otherNotes].join("\n").slice(0, 1000), statusHistory: { create: { status: order.status, note: before ? `Moved from table ${before} to table ${table}` : `Assigned to table ${table}`, changedBy: user.id } } } });
    await tx.auditLog.create({ data: { restaurantId, actorUserId: user.id, action: "pos.order.table_assigned", entityType: "Order", entityId: order.id, metadataJson: { before, after: table, deviceId: sessionDevice.id } } });
    return { changed: true, order: await findCheck(tx, { restaurantId, locationId, orderId }) };
  });
  if (result.changed) emitKitchenUpdate(result.order);
  return { ...result, tableNumber: table };
}

// Order, kitchen and payment status are three separate things: an order can be ready and unpaid, or paid
// and still being made.
export function checkStatuses(order) {
  const paymentStatus = paymentStatusFor(order);
  const cancelled = ["CANCELLED", "REJECTED"].includes(order.status);
  const kitchenItems = (order.items || []).filter(goesToKitchen);
  const fulfillmentStatus = cancelled ? "CANCELLED"
    : !kitchenItems.length ? "NOT_REQUIRED"
      : ({ PENDING: "SENT", ACCEPTED: "ACCEPTED", PREPARING: "PREPARING", READY: "READY", PICKED_UP: "SERVED", ON_THE_WAY: "SERVED", DELIVERED: "SERVED" })[order.status] || order.status;
  const paid = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(paymentStatus);
  const orderState = cancelled ? "VOIDED" : paid ? (fulfillmentStatus === "SERVED" || fulfillmentStatus === "NOT_REQUIRED" ? "CLOSED" : "PAID_IN_PROGRESS") : "OPEN";
  return { orderState, fulfillmentStatus, paymentStatus };
}

// Adds table and party details and the three statuses to orders the register lists.
export async function describeChecks(restaurantId, orders) {
  if (!orders.length) return [];
  const sessions = await prisma.posOrderSession.findMany({
    where: { restaurantId, orderId: { in: orders.map((order) => order.id) } },
    select: { orderId: true, customerJson: true }, orderBy: { createdAt: "asc" }
  });
  const byOrder = new Map(sessions.map((session) => [session.orderId, session.customerJson || {}]));
  return orders.map((order) => {
    const details = byOrder.get(order.id) || {};
    return { ...order, ...checkStatuses(order), tableNumber: details.tableNumber || null, serverName: details.server || null, guestCount: details.guestCount || null };
  });
}

// One check with its kitchen tickets and who did what.
export async function getCheck({ restaurantId, user, orderId, sessionDevice }) {
  const { locationId } = await registerContext({ restaurantId, user, sessionDevice, permission: POS_PERMISSION.ACCESS, method: "GET" });
  const order = await findCheck(prisma, { restaurantId, locationId, orderId });
  const [described] = await describeChecks(restaurantId, [order]);
  const [tickets, audits] = await Promise.all([
    prisma.posReceipt.findMany({ where: { restaurantId, orderId: order.id, kind: "KITCHEN_TICKET" }, orderBy: { createdAt: "asc" } }),
    prisma.auditLog.findMany({ where: { restaurantId, entityType: "Order", entityId: order.id }, orderBy: { createdAt: "asc" }, select: { action: true, actorUserId: true, createdAt: true } })
  ]);
  const ids = [...new Set([...audits.map((row) => row.actorUserId), ...order.statusHistory.map((row) => row.changedBy), ...tickets.map((row) => row.createdByUserId)].filter(Boolean))];
  const people = new Map((await prisma.user.findMany({ where: { id: { in: ids }, restaurantId }, select: { id: true, name: true } })).map((row) => [row.id, row.name]));
  const by = (id) => (id ? { id, name: people.get(id) || null } : null);
  const history = [
    ...order.statusHistory.map((row) => ({ at: row.createdAt, type: "STATUS", status: row.status, note: row.note || null, by: by(row.changedBy) })),
    ...audits.map((row) => ({ at: row.createdAt, type: "EVENT", action: row.action, by: by(row.actorUserId) }))
  ].sort((a, b) => new Date(a.at) - new Date(b.at));
  const { restaurantOrderPayment, payment, taxSnapshot, ...rest } = described;
  return {
    order: { ...rest, restaurantOrderPayment: restaurantOrderPayment ? { provider: restaurantOrderPayment.provider, status: restaurantOrderPayment.status, totalCents: restaurantOrderPayment.totalCents } : null },
    kitchenTickets: tickets.map((row) => ({ id: row.id, ...row.payloadJson, sentBy: by(row.createdByUserId), createdAt: row.createdAt })),
    history
  };
}
