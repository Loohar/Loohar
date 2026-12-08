// Wires the shared printer queue into the web/POS app. Everything here is behind
// VITE_PRINTER_QUEUE_ENABLED (default off); with it off, none of this runs.
import { registerPlugin } from "@capacitor/core";
import { buildDriversFromConfig, createIndexedDbPrintStore, createPrintQueue, dispatchPrint, escposFromText, isPrinterQueueEnabled, readPrintingConfig } from "../../../shared/printing/index.js";
import { isNativeApp } from "./nativeApp.js";

export const printQueueEnabled = isPrinterQueueEnabled(import.meta.env);

const MANAGER_ROLES = new Set(["TENANT_OWNER", "RESTAURANT_ADMIN", "RESTAURANT_OWNER", "RESTAURANT_MANAGER"]);
export const canAuthorizeReprint = async ({ actorRole }) => MANAGER_ROLES.has(actorRole);

function nativeBridges() {
  if (!isNativeApp()) return { sunmiBridge: null, tcpTransport: null };
  const sunmi = registerPlugin("LooharSunmiPrinter");
  const tcp = registerPlugin("LooharEscposTcp");
  return {
    sunmiBridge: {
      getStatus: async () => (await sunmi.getStatus()).status,
      printBytes: (bytes) => sunmi.printBytes({ bytes }),
      printText: (text) => sunmi.printBytes({ bytes: escposFromText(text) })
    },
    tcpTransport: {
      probe: async (host, port) => (await tcp.probe({ host, port })).reachable === true,
      send: async (host, port, bytes) => {
        try { await tcp.send({ host, port, bytes }); } catch (error) {
          throw Object.assign(new Error(error?.message || "Printer error"), { phase: error?.data?.phase || "write" });
        }
      }
    }
  };
}

const registry = {}; // stable object the queue reads drivers from
let queue = null;
let recovered = false;

export function getPrintQueue(settings) {
  const cfg = readPrintingConfig(settings);
  for (const key of Object.keys(registry)) delete registry[key];
  if (cfg) Object.assign(registry, buildDriversFromConfig(cfg.printers, { ...nativeBridges(), browserPrint: null }));
  if (!queue) {
    queue = createPrintQueue({ store: createIndexedDbPrintStore(), drivers: registry, authorizeReprint: canAuthorizeReprint });
  }
  return { queue, drivers: registry };
}

export async function dispatchThroughQueue(args) {
  if (!printQueueEnabled) return { handled: false, reason: "flag_off" };
  const { queue: q, drivers } = getPrintQueue(args.settings);
  // Jobs left PRINTING by a previous page load become UNCERTAIN, once per load.
  if (!recovered) { await q.recover(); recovered = true; }
  return dispatchPrint({ ...args, enabled: true, queue: q, drivers });
}
