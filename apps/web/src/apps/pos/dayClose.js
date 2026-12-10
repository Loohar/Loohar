// Pure helpers for the end-of-day screen and the cashier limit panel. Nothing here talks to the server or
// decides policy: the server's totals, blockers and refusal sentences are shown as it sent them.

export const DAY_CLOSE_ROLES = Object.freeze(["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_MANAGER", "RESTAURANT_ADMIN"]);
export const CASHIER_LIMIT_EDIT_ROLES = Object.freeze(["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_ADMIN"]);
export const DEFAULT_CASHIER_LIMIT_CENTS = 5000;

export const BLOCKER_LABELS = Object.freeze({
  DRAWER_SESSIONS_OPEN: "Cash drawer sessions still open",
  SHIFTS_OPEN: "Shifts still open",
  REFUNDS_PENDING: "Refunds still pending at the payment provider"
});

export const canCloseBusinessDay = (role) => DAY_CLOSE_ROLES.includes(role);
export const canEditCashierLimit = (role) => CASHIER_LIMIT_EDIT_ROLES.includes(role);

export function money(cents = 0) {
  const value = Number.isFinite(cents) ? cents : 0;
  return `${value < 0 ? "-" : ""}$${(Math.abs(value) / 100).toFixed(2)}`;
}

// The day before `now`, as YYYY-MM-DD in the device's calendar. The server decides whether that day has
// really ended in the restaurant's time zone.
export function previousBusinessDate(now = new Date()) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const pad = (n) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

export const isBusinessDateText = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

// Whole dollars and cents only; anything else is rejected rather than rounded.
export function dollarsToCents(text) {
  const value = String(text ?? "").trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(value)) return null;
  return Math.round(Number(value) * 100);
}

// What the manager is shown before confirming, straight from the server's preview.
export function summarizeDay(preview) {
  if (!preview?.totals) return null;
  const { totals, reconciliation = {} } = preview;
  const blockers = (reconciliation.blockers || []).map((b) => ({ code: b.code, count: b.count, label: BLOCKER_LABELS[b.code] || b.code }));
  return {
    closed: Boolean(preview.closed),
    closedAt: preview.closedAt || null,
    rows: [
      ["Sales", `${totals.sales?.count ?? 0} sales, ${money(totals.sales?.capturedCents)}`],
      ["Cash", money(totals.sales?.byTender?.CASH)],
      ["Card", money(totals.sales?.byTender?.CARD)],
      ["Corrections", `${totals.corrections?.count ?? 0}, ${money(totals.corrections?.amountCents)}`],
      ["Net collected", money(totals.netCollectedCents)],
      // Cancelled before anyone paid: no money moved, so it is not part of the totals above.
      ...(totals.unpaidVoids?.count ? [["Unpaid orders voided", `${totals.unpaidVoids.count}, ${money(totals.unpaidVoids.originalValueCents)} never collected`]] : [])
    ],
    blockers,
    discrepancyCents: reconciliation.discrepancyCents || 0,
    unledgeredRefundCount: reconciliation.unledgeredRefundCount || 0,
    balanced: Boolean(reconciliation.balanced),
    // A blocker can never be closed over; a difference needs an owner's note.
    canTryClose: !preview.closed && blockers.length === 0
  };
}

export function closeBody({ locationId = null, discrepancyCents = 0, note = "", acknowledged = false }) {
  const body = { locationId: locationId || null };
  if (discrepancyCents !== 0) {
    body.acknowledgeDiscrepancy = acknowledged === true;
    body.discrepancyNote = String(note || "").trim().slice(0, 500);
  }
  return body;
}

// Only the limit that was typed is sent. Anything typed but unreadable stops the whole save.
export function limitUpdateBody({ cashierDollars = "", managerDollars = "", mfaCode = "" }) {
  const body = {};
  for (const [field, text] of [["cashierLimitCents", cashierDollars], ["managerLimitCents", managerDollars]]) {
    if (!String(text).trim()) continue;
    const cents = dollarsToCents(text);
    if (cents === null) return null;
    body[field] = cents;
  }
  if (!Object.keys(body).length) return null;
  const code = String(mfaCode || "").replace(/\s/g, "");
  return { ...body, ...(code ? { mfaCode: code } : {}) };
}
