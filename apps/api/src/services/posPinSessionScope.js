// What a session created by an employee PIN may do. Deny by default: anything not listed here is refused,
// whatever the employee's role, so an owner's PIN never opens administration or configuration.
import { prisma } from "../config/prisma.js";

export const PIN_SESSION_MAX_MS = 12 * 60 * 60_000;
export const IDLE_LOCK_MINUTES = Object.freeze({ min: 1, max: 5, fallback: 2 });

export function idleLockMinutes(settingsJson) {
  const value = Number(settingsJson?.pos?.idleLockMinutes);
  return Number.isInteger(value) && value >= IDLE_LOCK_MINUTES.min && value <= IDLE_LOCK_MINUTES.max ? value : IDLE_LOCK_MINUTES.fallback;
}

const ALLOWED = {
  GET: ["bootstrap", "config", "menu", "held-orders", "open-orders", "recent-orders", "shifts/current", "orders/[^/]+/receipt", "orders/[^/]+/check", "printing",
    "terminal/readers", "payments/terminal/status", "business-day/[^/]+", "corrections", "corrections/cashier-limit", "corrections/approvers"],
  POST: ["quotes", "orders", "held-orders", "held-orders/[^/]+/(?:recall|submit)", "payments/cash", "payments/cash/refund", "payments/card/refund", "orders/[^/]+/void", "orders/[^/]+/items",
    "payments/card", "payments/terminal", "payments/terminal/cancel", "terminal/connection-token", "corrections/approvals", "corrections/manager-approvals",
    "corrections/note", "business-day/[^/]+/close", "offline/reconcile", "shifts/clock-in", "shifts/[^/]+/clock-out", "devices/heartbeat"],
  PATCH: ["orders/[^/]+/items/[^/]+", "orders/[^/]+/table"]
};
const patterns = Object.fromEntries(Object.entries(ALLOWED).map(([method, paths]) => [method, new RegExp(`^/api/restaurants?/([^/]+)/pos/(?:${paths.join("|")})/?$`)]));

export function pinSessionAllows({ method, path, restaurantId, restaurantSlug }) {
  if ((method === "GET" && path === "/api/auth/me") || (method === "POST" && path === "/api/auth/logout")) return true;
  const match = patterns[method]?.exec(path);
  return Boolean(match && (match[1] === restaurantId || (restaurantSlug && match[1] === restaurantSlug)));
}

const refuse = (message, status, code) => Object.assign(new Error(message), { status, code });

// Checked on every request: the route, the idle time, the register and the employee must all still be valid.
// Off unless explicitly switched on. Switching it off refuses new PIN sign-ins and existing PIN sessions.
export const pinSignInEnabled = () => process.env.POS_PIN_SIGNIN_ENABLED === "true";

export async function assertPinSession({ session, user, request, now = Date.now() }) {
  if (!pinSignInEnabled()) throw refuse("Register PIN sign-in is turned off.", 401, "AUTH_PIN_SIGN_IN_DISABLED");
  const pin = session.metadata.posPin;
  if (!request || !pinSessionAllows({ ...request, restaurantId: user.restaurantId, restaurantSlug: user.restaurant?.slug })) {
    throw refuse("This action needs a full sign-in, not a register PIN.", 403, "AUTH_PIN_SESSION_SCOPE");
  }
  if (session.restaurantId !== user.restaurantId) throw refuse("Session is no longer valid", 401, "AUTH_SESSION_REVOKED");
  if (now - new Date(session.lastSeenAt).getTime() > pin.idleMs) {
    await prisma.authSession.updateMany({ where: { id: session.id, revokedAt: null }, data: { revokedAt: new Date(now), revokedReason: "pin_idle_lock" } });
    throw refuse("The register locked after being idle. Enter your PIN.", 401, "AUTH_PIN_SESSION_LOCKED");
  }
  const [credential, device, staff] = await Promise.all([
    prisma.posDeviceCredential.findFirst({ where: { restaurantId: session.restaurantId, deviceId: pin.deviceId, status: "ACTIVE" }, select: { id: true } }),
    prisma.posDevice.findFirst({ where: { id: pin.deviceId, restaurantId: session.restaurantId, status: "ACTIVE" }, select: { id: true } }),
    prisma.restaurantStaff.findFirst({ where: { id: pin.staffId, restaurantId: session.restaurantId, userId: user.id, active: true }, select: { id: true } })
  ]);
  if (!credential || !device) throw refuse("This register is no longer activated.", 401, "AUTH_PIN_DEVICE_REVOKED");
  if (!staff) throw refuse("This employee no longer has access.", 403, "AUTH_USER_INACTIVE");
  await prisma.authSession.updateMany({ where: { id: session.id, revokedAt: null }, data: { lastSeenAt: new Date(now) } });
}
