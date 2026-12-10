// What the kitchen is told. Each time something is sent, a KITCHEN_TICKET record is stored with only the
// lines that are new or changed, so a reprint or a retry says exactly what the first copy said. A
// cancellation is its own ticket. The register prints these through its configured printer routing.
const DOCUMENTS = Object.freeze({
  NEW: { documentType: "KITCHEN_TICKET", heading: "KITCHEN TICKET" },
  ADDITION: { documentType: "KITCHEN_ADDITION", heading: "ADD TO ORDER" },
  CHANGE: { documentType: "KITCHEN_CHANGE", heading: "CHANGE TO ORDER" },
  CANCELLATION: { documentType: "KITCHEN_CANCELLATION", heading: "*** CANCELLED - DO NOT MAKE ***" }
});
// A cancellation is printed once per order; this keeps its print job apart from the numbered sends.
export const CANCELLATION_REVISION = 100000;

function modifiersOf(item) {
  const options = item?.optionsJson;
  if (Array.isArray(options)) return options;
  return options?.modifiers || options?.options || item?.modifiers || item?.options || [];
}

export const goesToKitchen = (item) => (item?.optionsJson?.sendToKitchen ?? item?.sendToKitchen) !== false;

function ticketItem(item, categoryByMenuItemId) {
  return {
    menuItemId: item.menuItemId,
    categoryId: categoryByMenuItemId?.get(item.menuItemId) || null,
    name: item.name,
    quantity: item.quantity,
    modifiers: modifiersOf(item).map((modifier) => ({ name: modifier.name, group: modifier.group || null })),
    specialInstructions: item.optionsJson?.specialInstructions ?? item.specialInstructions ?? ""
  };
}

export function kitchenTicketText({ heading, orderNumber, orderType, tableNumber, items, note }) {
  const lines = [heading, `#${orderNumber}`, `${String(orderType || "").replaceAll("_", " ")}${tableNumber ? ` - Table ${tableNumber}` : ""}`, ""];
  for (const item of items) {
    lines.push(`${item.quantity}x ${item.name}`);
    for (const modifier of item.modifiers) lines.push(`  + ${modifier.group ? `${modifier.group}: ` : ""}${modifier.name}`);
    if (item.specialInstructions) lines.push(`  ! ${item.specialInstructions}`);
  }
  if (note) lines.push("", note);
  return lines.join("\n");
}

export async function menuCategories(client, restaurantId, items) {
  const ids = [...new Set((items || []).map((item) => item.menuItemId).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await client.menuItem.findMany({ where: { restaurantId, id: { in: ids } }, select: { id: true, categoryId: true } });
  return new Map(rows.map((row) => [row.id, row.categoryId]));
}

export function kitchenTicket({ type, order, items, revision, tableNumber = null, note = "", categories = null, createdAt = new Date() }) {
  const document = DOCUMENTS[type];
  const lines = items.filter(goesToKitchen).map((item) => ticketItem(item, categories));
  return {
    documentType: document.documentType,
    revision,
    orderId: order.id,
    orderNumber: order.orderNumber,
    type: order.type,
    tableNumber: tableNumber || null,
    items: lines,
    ticketText: kitchenTicketText({ heading: document.heading, orderNumber: order.orderNumber, orderType: order.type, tableNumber, items: lines, note }),
    createdAt: createdAt.toISOString()
  };
}
