// Presentation helpers for the restaurant device dashboard. State is decided by the server; this only labels it.
export const CONNECTIVITY_LABELS = { online: "Online", stale: "Delayed", offline: "Offline", never_seen: "Never connected", inactive: "Inactive" };
export const CONNECTIVITY_TONES = { online: "good", stale: "warn", offline: "bad", never_seen: "neutral", inactive: "neutral" };

export function connectivityLabel(state) { return CONNECTIVITY_LABELS[state] || "Unknown"; }

export function lastSeenText(value, now = Date.now()) {
  if (!value) return "Never";
  const minutes = Math.max(0, Math.round((now - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} hr ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

export function assignmentPayload(form) {
  const clean = (v) => { const t = String(v ?? "").trim(); return t === "" ? null : t; };
  return { locationId: clean(form.locationId), stationName: clean(form.stationName), assignedStaffId: clean(form.assignedStaffId), assetTag: clean(form.assetTag) };
}
