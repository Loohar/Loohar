// A cash request that got no definite answer may still have been recorded by the server. Until that is
// checked online, the same sale must not be taken again offline, where it would get a new identity.
export function cashOutcomeUnknown(error) {
  const status = Number(error?.status || 0);
  return status === 0 || status >= 500;
}

export function cashSaleSignature({ cart, orderType, tableNumber }) {
  return JSON.stringify([orderType || "", tableNumber || "", cart || []]);
}
