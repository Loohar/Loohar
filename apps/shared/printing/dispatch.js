import { PRINTER_DRIVER_TYPE, PRINT_TICKET_KIND } from "./constants.js";
import { createBrowserPrintDriver, createEscposNetworkDriver, createSunmiInnerDriver } from "./drivers.js";
import { escposFromText } from "./escpos.js";
import { routePrintJob } from "./routing.js";

// Printer descriptors live in RestaurantPrinterSettings.settingsJson.printing:
//   { printers: [{ id, type: "sunmi-inner"|"escpos-network"|"browser", host?, port?, paperWidthMm? }],
//     routing: { receiptPrinterId, kitchenPrinterId, fallbackPrinterId, stations, locations } }
export function readPrintingConfig(settings) {
  const cfg = settings?.settingsJson?.printing;
  if (!cfg || !Array.isArray(cfg.printers) || !cfg.routing) return null;
  return cfg;
}

export function buildDriversFromConfig(printers, { sunmiBridge = null, tcpTransport = null, browserPrint = null } = {}) {
  const drivers = {};
  for (const p of printers || []) {
    if (!p?.id) continue;
    if (p.type === PRINTER_DRIVER_TYPE.SUNMI_INNER) drivers[p.id] = createSunmiInnerDriver({ id: p.id, bridge: sunmiBridge, paperWidthMm: p.paperWidthMm });
    else if (p.type === PRINTER_DRIVER_TYPE.ESCPOS_NETWORK) drivers[p.id] = createEscposNetworkDriver({ id: p.id, host: p.host, port: p.port || 9100, transport: tcpTransport, paperWidthMm: p.paperWidthMm });
    else if (p.type === PRINTER_DRIVER_TYPE.BROWSER) drivers[p.id] = createBrowserPrintDriver({ id: p.id, printFn: browserPrint });
  }
  return drivers;
}

// Decides whether the queue takes this print. Returns { handled:false, reason } whenever the caller
// must keep today's behaviour (window.print): flag off, no routing configured, nothing routable,
// a browser printer is the target, or a split kitchen ticket cannot be rendered per printer.
export async function dispatchPrint({
  enabled, queue, settings, order, kind, ticketText, orderType = null, items = [], revision = 1,
  locationId = null, isReprint = false, actor = null, reason = null, drivers = {}, renderTicket = null
}) {
  if (!enabled) return { handled: false, reason: "flag_off" };
  const cfg = readPrintingConfig(settings);
  if (!cfg) return { handled: false, reason: "no_routing" };
  const routes = routePrintJob({ config: cfg.routing, locationId, kind, orderType, items });
  if (!routes.length) return { handled: false, reason: "no_route" };
  if (routes.some((r) => drivers[r.printerId]?.type === PRINTER_DRIVER_TYPE.BROWSER || !drivers[r.printerId])) {
    return { handled: false, reason: "browser_or_unknown_printer" };
  }
  if (routes.length > 1 && kind === PRINT_TICKET_KIND.KITCHEN && typeof renderTicket !== "function") {
    return { handled: false, reason: "split_needs_renderer" };
  }
  const jobs = [];
  for (const route of routes) {
    const text = route.items && renderTicket ? renderTicket(route.items) : ticketText;
    const driver = drivers[route.printerId];
    const payload = { text, escposBytes: escposFromText(text, { cut: driver.capabilities.cut }) };
    const common = { orderId: order.id, kind, revision, printerId: route.printerId, payload, meta: { orderNumber: order.orderNumber ?? null, fellBack: route.fellBack } };
    const result = isReprint
      ? await queue.reprint({ ...common, actorId: actor?.id, actorRole: actor?.role, reason })
      : await queue.enqueue(common);
    jobs.push(result);
  }
  await queue.processAll();
  // Report what actually happened to each job, so the register never claims a ticket was sent when it was not.
  const stored = new Map((await queue.list()).map((job) => [job.key, job.state]));
  return { handled: true, jobs: jobs.map((j) => ({ key: j.job.key, duplicate: j.duplicate, state: stored.get(j.job.key) })) };
}

export function printOutcomeMessage(jobs = []) {
  if (jobs.some((job) => job.state === "UNCERTAIN")) return { ok: false, text: "The printer did not confirm the ticket. Check the paper before printing again." };
  if (jobs.some((job) => job.state === "FAILED")) return { ok: false, text: "The ticket was not printed. Check the printer." };
  if (jobs.length && jobs.every((job) => job.state === "PRINTED")) return { ok: true, text: "Sent to printer." };
  return { ok: false, text: "The ticket is waiting for the printer and has not printed yet." };
}
