// Pure connectivity rules for POS devices. No database or clock access: callers pass the device row and "now".

// Heartbeat cadence is configurable (default 60 s). A device is delayed ("stale", warning) after 3 missed heartbeats and
// offline (critical) after 5 minutes without contact.
export const DEFAULT_HEARTBEAT_SECONDS = 60;
export const MISSED_HEARTBEATS_FOR_WARNING = 3;
export const CRITICAL_AFTER_MS = 5 * 60_000;

export function heartbeatIntervalSeconds(env = process.env) {
  const n = Number(env.DEVICE_HEARTBEAT_INTERVAL_SECONDS);
  return Number.isFinite(n) && n >= 15 && n <= 300 ? Math.round(n) : DEFAULT_HEARTBEAT_SECONDS;
}

export function deviceThresholds(env = process.env) {
  const onlineMs = heartbeatIntervalSeconds(env) * MISSED_HEARTBEATS_FOR_WARNING * 1000;
  return { onlineMs, staleMs: Math.max(CRITICAL_AFTER_MS, onlineMs + heartbeatIntervalSeconds(env) * 1000) };
}

export const DEVICE_ONLINE_MS = deviceThresholds({}).onlineMs;
export const DEVICE_STALE_MS = deviceThresholds({}).staleMs;

export const CONNECTIVITY = Object.freeze({ ONLINE: "online", STALE: "stale", OFFLINE: "offline", NEVER_SEEN: "never_seen", INACTIVE: "inactive" });

export function lastContactMs(device) {
  return Math.max(new Date(device?.lastHeartbeatAt || 0).getTime() || 0, new Date(device?.lastSeenAt || 0).getTime() || 0);
}

// Server-side state from heartbeat age. A non-active device (pending, suspended, revoked) is never "offline".
export function connectivityState(device, now = Date.now(), thresholds = {}) {
  const defaults = deviceThresholds();
  const online = thresholds.onlineMs ?? defaults.onlineMs;
  const stale = thresholds.staleMs ?? defaults.staleMs;
  if (!device || device.status !== "ACTIVE") return CONNECTIVITY.INACTIVE;
  const last = lastContactMs(device);
  if (!last) return CONNECTIVITY.NEVER_SEEN;
  const age = now - last;
  if (age <= online) return CONNECTIVITY.ONLINE;
  if (age <= stale) return CONNECTIVITY.STALE;
  return CONNECTIVITY.OFFLINE;
}

// What was last notified for a device: null (nothing outstanding), "stale" or "offline".
// Returns { action: "alert" | "recover" | "none", level, next } where next is the value to persist.
// One alert per level; going stale then offline is one escalation; coming back online sends one recovery notice.
export function evaluateConnectivityAlert({ state, lastNotified = null }) {
  const notified = lastNotified === "stale" || lastNotified === "offline" ? lastNotified : null;
  if (state === CONNECTIVITY.ONLINE) {
    return notified ? { action: "recover", level: notified, next: null } : { action: "none", level: null, next: null };
  }
  if (state === CONNECTIVITY.STALE) {
    if (notified) return { action: "none", level: notified, next: notified };
    return { action: "alert", level: "stale", next: "stale" };
  }
  if (state === CONNECTIVITY.OFFLINE) {
    if (notified === "offline") return { action: "none", level: "offline", next: "offline" };
    return { action: "alert", level: "offline", next: "offline" };
  }
  // never_seen carries nothing to alert on; a deactivated device drops any outstanding alert without a notice.
  return { action: "none", level: null, next: state === CONNECTIVITY.INACTIVE ? null : notified };
}

const PRINTER_STATUSES = ["ok", "paper_low", "paper_out", "offline", "error", "none"];
export const PRINTER_STATUS_VALUES = PRINTER_STATUSES;

function bad(message) { const e = new Error(message); e.status = 400; e.code = "HEARTBEAT_INVALID"; return e; }

// Telemetry only. Anything outside this allowlist is ignored, so a device cannot push free text or personal data.
export function parseTelemetry(body = {}) {
  const out = {};
  if (body.batteryPercent !== undefined && body.batteryPercent !== null) {
    const n = Number(body.batteryPercent);
    if (!Number.isInteger(n) || n < 0 || n > 100) throw bad("batteryPercent must be a whole number from 0 to 100.");
    out.batteryPercent = n;
  }
  if (body.batteryCharging !== undefined && body.batteryCharging !== null) {
    if (typeof body.batteryCharging !== "boolean") throw bad("batteryCharging must be true or false.");
    out.batteryCharging = body.batteryCharging;
  }
  if (body.printerStatus !== undefined && body.printerStatus !== null) {
    const s = String(body.printerStatus).trim().toLowerCase();
    if (!PRINTER_STATUSES.includes(s)) throw bad(`printerStatus must be one of ${PRINTER_STATUSES.join(", ")}.`);
    out.printerStatus = s;
  }
  return out;
}
