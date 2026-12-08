import { PRINT_TICKET_KIND } from "./constants.js";

const KINDS = new Set(Object.values(PRINT_TICKET_KIND));

// Job key = order id + ticket kind + revision. The same key is never printed twice
// automatically. A reprint is an explicit, audited job with its own reprint sequence.
export function buildJobKey({ orderId, kind, revision = 1, printerId = null } = {}) {
  if (!orderId) throw new Error("A print job needs an order id.");
  if (!KINDS.has(kind)) throw new Error(`Unknown ticket kind: ${kind}`);
  const rev = Number(revision);
  if (!Number.isInteger(rev) || rev < 1) throw new Error("Revision must be a positive integer.");
  const base = `${orderId}:${kind}:${rev}`;
  return printerId ? `${base}@${printerId}` : base;
}

export function buildReprintKey(baseKey, reprintSeq) {
  const seq = Number(reprintSeq);
  if (!baseKey || !Number.isInteger(seq) || seq < 1) throw new Error("Reprint needs a base key and a sequence of 1 or more.");
  return `${baseKey}#reprint-${seq}`;
}
