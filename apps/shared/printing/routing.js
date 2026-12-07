import { PRINT_TICKET_KIND } from "./constants.js";

// Routing config (per location):
// {
//   receiptPrinterId, kitchenPrinterId, fallbackPrinterId,
//   stations: { [stationId]: { printerId, categoryIds?: [], orderTypes?: [] } },
//   stationByLocationDefault?: stationId
// }
// Receipts, guest checks and driver slips go to the receipt printer.
// Kitchen tickets split by menu category into one ticket per target printer. Station rules match
// on category (and optionally order type). Items with no station rule go to the kitchen printer.
// A printer that is not usable falls back to fallbackPrinterId.

function pick(config, locationId) {
  return config?.locations?.[locationId] || config || {};
}

function usable(printerId, availability) {
  if (!printerId) return false;
  return availability ? availability[printerId] !== false : true;
}

function withFallback(printerId, loc, availability) {
  if (usable(printerId, availability)) return { printerId, fellBack: false };
  if (usable(loc.fallbackPrinterId, availability)) return { printerId: loc.fallbackPrinterId, fellBack: true };
  return { printerId: null, fellBack: false };
}

export function routePrintJob({ config, locationId, kind, orderType = null, items = [], availability = null } = {}) {
  const loc = pick(config, locationId);
  if (kind !== PRINT_TICKET_KIND.KITCHEN) {
    const r = withFallback(loc.receiptPrinterId, loc, availability);
    return r.printerId ? [{ printerId: r.printerId, fellBack: r.fellBack, items: null }] : [];
  }
  const stations = Object.entries(loc.stations || {});
  const byPrinter = new Map();
  for (const item of items) {
    let target = null;
    for (const [, st] of stations) {
      const catOk = !st.categoryIds?.length || st.categoryIds.includes(item.categoryId);
      const typeOk = !st.orderTypes?.length || st.orderTypes.includes(orderType);
      // a rule with neither filter is a catch-all; a rule needs at least one filter to be specific
      const specific = Boolean(st.categoryIds?.length || st.orderTypes?.length);
      if (specific && catOk && typeOk) { target = st.printerId; break; }
    }
    if (!target) target = loc.kitchenPrinterId;
    const r = withFallback(target, loc, availability);
    if (!r.printerId) continue;
    const entry = byPrinter.get(r.printerId) || { printerId: r.printerId, fellBack: false, items: [] };
    entry.fellBack = entry.fellBack || r.fellBack;
    entry.items.push(item);
    byPrinter.set(r.printerId, entry);
  }
  // Order with no items: still send a whole ticket to the kitchen printer.
  if (!items.length) {
    const r = withFallback(loc.kitchenPrinterId, loc, availability);
    return r.printerId ? [{ printerId: r.printerId, fellBack: r.fellBack, items: null }] : [];
  }
  return [...byPrinter.values()];
}
