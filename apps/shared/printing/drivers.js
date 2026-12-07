import { PRINTER_DRIVER_TYPE, PRINTER_STATUS } from "./constants.js";

// PrinterDriver contract:
//   { id, type, capabilities: { paperWidthMm, cut, drawerKick, graphics, qr, statusQuery },
//     getStatus(): Promise<PRINTER_STATUS value>,
//     print(job): Promise<{ ok: true } | throws PrintDriverError> }
// job = { jobId, kind, printerId, payload: { text?, escposBytes?, html? } }
// The drivers below are adapters over an injected bridge/transport. None talks to hardware
// by itself, and none is verified on a device. See docs/operations/SUNMI_PRINTER_INTEGRATION.md.

export class PrintDriverError extends Error {
  // uncertain = bytes may already have reached the printer. Such a job must never be retried automatically.
  constructor(message, { retryable = true, status = null, uncertain = false } = {}) {
    super(message);
    this.name = "PrintDriverError";
    this.retryable = retryable && !uncertain;
    this.status = status;
    this.uncertain = Boolean(uncertain);
  }
}

export function assertPrinterDriver(driver) {
  for (const field of ["id", "type"]) {
    if (!driver?.[field]) throw new Error(`Printer driver is missing ${field}.`);
  }
  if (!Object.values(PRINTER_DRIVER_TYPE).includes(driver.type)) throw new Error(`Unknown printer driver type: ${driver.type}`);
  if (typeof driver.print !== "function" || typeof driver.getStatus !== "function") {
    throw new Error("Printer driver must implement getStatus() and print(job).");
  }
  if (!driver.capabilities || typeof driver.capabilities !== "object") throw new Error("Printer driver must declare capabilities.");
  return driver;
}

const CAPS = (over = {}) => Object.freeze({ paperWidthMm: 58, cut: false, drawerKick: false, graphics: false, qr: false, statusQuery: false, ...over });

export function createMockDriver({ id = "mock", type = PRINTER_DRIVER_TYPE.MOCK, capabilities = {}, script = [] } = {}) {
  const printed = [];
  const attempts = [];
  let status = PRINTER_STATUS.READY;
  const queue = [...script]; // each entry: "ok" | Error | { retryable:false } error-like
  return assertPrinterDriver({
    id, type, capabilities: CAPS(capabilities), printed, attempts,
    setStatus(next) { status = next; },
    async getStatus() { return status; },
    async print(job) {
      attempts.push(job.jobId);
      const next = queue.length ? queue.shift() : "ok";
      if (next !== "ok") throw next;
      printed.push(job);
      return { ok: true };
    }
  });
}

// SUNMI built-in printer adapter. `bridge` is a native plugin object (to be written later in
// apps/mobile/pos) exposing: getStatus(), printText(text), printBytes(bytes), cut().
export function createSunmiInnerDriver({ id, bridge, paperWidthMm = 58 } = {}) {
  const STATUS_MAP = { READY: PRINTER_STATUS.READY, OUT_OF_PAPER: PRINTER_STATUS.OUT_OF_PAPER, COVER_OPEN: PRINTER_STATUS.COVER_OPEN, OFFLINE: PRINTER_STATUS.OFFLINE };
  return assertPrinterDriver({
    id, type: PRINTER_DRIVER_TYPE.SUNMI_INNER,
    capabilities: CAPS({ paperWidthMm, statusQuery: true, qr: true }),
    async getStatus() {
      if (!bridge?.getStatus) return PRINTER_STATUS.UNKNOWN;
      try { return STATUS_MAP[await bridge.getStatus()] || PRINTER_STATUS.ERROR; } catch { return PRINTER_STATUS.OFFLINE; }
    },
    async print(job) {
      if (!bridge) throw new PrintDriverError("SUNMI bridge is not available on this device.", { retryable: false });
      const status = await this.getStatus();
      if (status === PRINTER_STATUS.OUT_OF_PAPER || status === PRINTER_STATUS.COVER_OPEN) {
        throw new PrintDriverError(`Printer needs attention: ${status}`, { retryable: true, status });
      }
      try {
        if (job.payload?.escposBytes) await bridge.printBytes(job.payload.escposBytes);
        else await bridge.printText(String(job.payload?.text ?? ""));
        return { ok: true };
      } catch (error) {
        // The service accepted a call and then failed: paper may have moved.
        throw new PrintDriverError(error?.message || "SUNMI print failed.", { uncertain: true });
      }
    }
  });
}

// ESC/POS over a network socket (typically TCP 9100). `transport.send(host, port, bytes)` is
// injected; a browser cannot open raw sockets, so this needs a native plugin or a local relay.
export function createEscposNetworkDriver({ id, host, port = 9100, transport, paperWidthMm = 80 } = {}) {
  return assertPrinterDriver({
    id, type: PRINTER_DRIVER_TYPE.ESCPOS_NETWORK,
    capabilities: CAPS({ paperWidthMm, cut: true, drawerKick: true, qr: true }),
    async getStatus() {
      if (!transport?.probe) return PRINTER_STATUS.UNKNOWN;
      try { return (await transport.probe(host, port)) ? PRINTER_STATUS.READY : PRINTER_STATUS.OFFLINE; } catch { return PRINTER_STATUS.OFFLINE; }
    },
    async print(job) {
      if (!transport?.send) throw new PrintDriverError("No network transport is configured.", { retryable: false });
      if (!job.payload?.escposBytes) throw new PrintDriverError("ESC/POS printer needs escposBytes.", { retryable: false });
      try {
        await transport.send(host, port, job.payload.escposBytes);
        return { ok: true };
      } catch (error) {
        // transport errors carry phase: "connect" means no bytes were sent, so a retry is safe.
        // Any other phase (write, flush, timeout after send) is uncertain.
        const safe = error?.phase === "connect";
        throw new PrintDriverError(error?.message || "Network printer unreachable.", { retryable: safe, uncertain: !safe });
      }
    }
  });
}

// Browser / system print dialog. Today's behavior (window.print). It cannot confirm that paper came out.
export function createBrowserPrintDriver({ id = "browser", printFn } = {}) {
  return assertPrinterDriver({
    id, type: PRINTER_DRIVER_TYPE.BROWSER,
    capabilities: CAPS({ paperWidthMm: 80, graphics: true, qr: true }),
    async getStatus() { return typeof printFn === "function" ? PRINTER_STATUS.UNKNOWN : PRINTER_STATUS.OFFLINE; },
    async print(job) {
      if (typeof printFn !== "function") throw new PrintDriverError("Browser print is unavailable.", { retryable: false });
      await printFn(job);
      return { ok: true, unconfirmed: true };
    }
  });
}
