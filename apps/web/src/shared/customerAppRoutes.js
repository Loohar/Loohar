// Which screens the Loohar customer app may open.
//
// The customer app is the same web build as loohar.com inside a Capacitor shell (see
// docs/mobile/CUSTOMER_APP_ARCHITECTURE.md). That build also contains the restaurant dashboard, the
// POS, the driver app and the platform admin. A customer app must not offer any of them, so every
// path is checked here and anything outside the customer surface is sent back to restaurant
// discovery. This is a navigation guard, not an access control: the API still enforces roles and
// tenants on every request.
//
// Pure module with no Vite or browser dependency so scripts/customer-app-test.mjs can import it.
import { validatePublicSlug } from "../../../shared/reservedSlugs.js";

export const CUSTOMER_APP_START_PATH = "/discover";

// Public pages the app stores and users expect to find. Nothing here exposes tenant data.
const EXACT_PATHS = new Set([
  "/discover",
  "/login",
  "/forgot-password",
  "/customer",
  "/privacy",
  "/terms",
  "/support"
]);

// Marketing and operator pages that are not reserved restaurant slugs, so the slug rule alone would
// let them through as if they were a restaurant.
const BLOCKED_FIRST_SEGMENTS = new Set(["about", "security", "resources", "driver-app", "pricing", "features", "register"]);

function cleanPath(path) {
  const text = String(path || "/").split(/[?#]/)[0];
  return text.length > 1 ? text.replace(/\/+$/, "") : text;
}

// Returns { allowed: true } or { allowed: false, redirectTo }.
export function customerAppRouteDecision(path) {
  const clean = cleanPath(path);
  if (clean === "/" || clean === "/index.html") return { allowed: false, redirectTo: CUSTOMER_APP_START_PATH };
  if (EXACT_PATHS.has(clean)) return { allowed: true };
  const segments = clean.split("/").filter(Boolean);
  const [first, second] = segments;
  if (BLOCKED_FIRST_SEGMENTS.has(first)) return { allowed: false, redirectTo: CUSTOMER_APP_START_PATH };
  if (first === "reset-password" && segments.length === 2) return { allowed: true };
  if (first === "customer" && segments.length >= 2) return { allowed: true };
  // Order tracking: /app/order/:orderId?token=...
  if (first === "app" && second === "order" && segments.length === 3) return { allowed: true };
  // Restaurant storefronts: /sites/:slug[/page] and /order/:slug
  if (first === "sites" && segments.length >= 2 && validatePublicSlug(second).ok) return { allowed: true };
  if (first === "order" && segments.length === 2 && validatePublicSlug(second).ok) return { allowed: true };
  // Path-based storefront: /:slug[/page]. Reserved platform words (admin, restaurant, driver, kitchen,
  // api, ...) never validate as a slug.
  if (first && validatePublicSlug(first).ok) return { allowed: true };
  return { allowed: false, redirectTo: CUSTOMER_APP_START_PATH };
}

// The API returns order tracking links as absolute web URLs. Inside the app, following one would
// load the website in the app's window and strand the customer there, so keep only the in-app path
// and token. Returns "" for anything that is not an order tracking link.
export function nativeTrackingPath(webUrl) {
  try {
    const url = new globalThis.URL(String(webUrl || ""), "https://app.invalid");
    return /^\/app\/order\/[^/]+\/?$/.test(url.pathname) ? `${url.pathname}${url.search}` : "";
  } catch {
    return "";
  }
}
