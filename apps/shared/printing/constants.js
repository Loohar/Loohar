// Printer abstraction layer: shared constants. Pure module, no I/O.

export const PRINT_JOB_STATE = Object.freeze({
  QUEUED: "QUEUED",
  PRINTING: "PRINTING",
  RETRY_WAIT: "RETRY_WAIT",
  PRINTED: "PRINTED",
  FAILED: "FAILED", // retries exhausted or permanent error; needs a person
  // The job may or may not have reached paper (crash mid-print, timeout after bytes were sent).
  // Never retried automatically. A manager must confirm it printed or authorize a reprint.
  UNCERTAIN: "UNCERTAIN",
  SUPERSEDED: "SUPERSEDED", // an uncertain job closed by an authorized reprint
  CANCELLED: "CANCELLED"
});

export const PRINT_JOB_ACTIVE_STATES = Object.freeze([
  PRINT_JOB_STATE.QUEUED,
  PRINT_JOB_STATE.PRINTING,
  PRINT_JOB_STATE.RETRY_WAIT
]);

export const PRINT_TICKET_KIND = Object.freeze({
  RECEIPT: "receipt",
  KITCHEN: "kitchen",
  GUEST: "guest",
  DRIVER: "driver"
});

export const PRINTER_DRIVER_TYPE = Object.freeze({
  SUNMI_INNER: "sunmi-inner",
  ESCPOS_NETWORK: "escpos-network",
  BROWSER: "browser",
  MOCK: "mock"
});

export const PRINTER_STATUS = Object.freeze({
  READY: "READY",
  OFFLINE: "OFFLINE",
  OUT_OF_PAPER: "OUT_OF_PAPER",
  COVER_OPEN: "COVER_OPEN",
  ERROR: "ERROR",
  UNKNOWN: "UNKNOWN"
});

// Statuses where a retry cannot succeed until a person acts.
export const PRINTER_STATUS_NEEDS_PERSON = Object.freeze([
  PRINTER_STATUS.OUT_OF_PAPER,
  PRINTER_STATUS.COVER_OPEN
]);

export const PRINT_FEATURE_FLAG = "VITE_PRINTER_QUEUE_ENABLED";

// Default off. Only the literal strings "1" or "true" enable it.
export function isPrinterQueueEnabled(env = {}) {
  const value = String(env?.[PRINT_FEATURE_FLAG] ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}
