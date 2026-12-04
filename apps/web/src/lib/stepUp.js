// A sensitive administrator action needs a fresh authenticator code (the API answers 403 ADMIN_STEP_UP_REQUIRED).
// The dialog registers itself here; the API client asks it for a code and then repeats the request once.
let handler = null;
let pending = null;
export const STEP_UP_REQUIRED = "ADMIN_STEP_UP_REQUIRED";
export function setStepUpHandler(fn) { handler = fn; return () => { if (handler === fn) handler = null; }; }
export function hasStepUpHandler() { return typeof handler === "function"; }
// One dialog at a time: simultaneous requests share the same answer.
export function requestStepUp() {
  if (!handler) return Promise.resolve(false);
  if (!pending) pending = Promise.resolve(handler()).catch(() => false).finally(() => { pending = null; });
  return pending;
}
