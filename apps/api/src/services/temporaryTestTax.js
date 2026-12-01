// Temporary testing tax. NOT a tax calculation for real sales.
//
// It exists so that checkout, cash handling and reporting can be exercised before a tax service is
// connected. A restaurant may use it only when all of these hold, checked again at every sale:
//   1. the server has LOOHAR_TEST_TAX_ENABLED=true;
//   2. the restaurant's id is listed in LOOHAR_TEST_TAX_RESTAURANT_IDS (no wildcard);
//   3. the restaurant is classified as internal development or demo.
// If any of them stops being true, the location has no valid tax configuration and checkout is
// refused. Nothing ever falls back to this rate.
export const TEMPORARY_TEST_TAX_PROVIDER = "LOOHAR_TEMPORARY_TEST";
export const TEMPORARY_TEST_TAX_SOURCE = "TEMPORARY_TEST_TAX_NOT_FOR_COMMERCIAL_USE";
export const TEMPORARY_TEST_TAX_NOTICE = "TEST TAX RATE - not for real sales";
export const TEMPORARY_TEST_TAX_CLASSIFICATIONS = Object.freeze(["INTERNAL_DEVELOPMENT", "DEMO"]);
export const TEMPORARY_TEST_TAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_RATE_BPS = 800;
const MAX_RATE_BPS = 2000;

export function temporaryTestTaxEnabled(env = process.env) {
  return env.LOOHAR_TEST_TAX_ENABLED === "true";
}

export function temporaryTestTaxAllowedForRestaurantId(restaurantId, env = process.env) {
  if (!restaurantId || !temporaryTestTaxEnabled(env)) return false;
  return String(env.LOOHAR_TEST_TAX_RESTAURANT_IDS || "").split(",").map((id) => id.trim()).filter(Boolean).includes(restaurantId);
}

export function temporaryTestTaxAllowedForRestaurant(restaurant, env = process.env) {
  return temporaryTestTaxAllowedForRestaurantId(restaurant?.id, env)
    && TEMPORARY_TEST_TAX_CLASSIFICATIONS.includes(restaurant?.tenantClassification);
}

function allowedRate(rate) {
  return Number.isSafeInteger(rate) && rate >= 0 && rate <= MAX_RATE_BPS ? rate : null;
}

// A rate chosen for one location wins over the server default. Returns null for a rate outside the
// allowed range, so a bad value is refused instead of being replaced by another rate.
export function temporaryTestTaxRateBps(env = process.env, locationRateBps = null) {
  if (locationRateBps !== null && locationRateBps !== undefined) return allowedRate(locationRateBps);
  const configured = String(env.LOOHAR_TEST_TAX_RATE_BPS ?? "").trim();
  return configured ? allowedRate(Number(configured)) : DEFAULT_RATE_BPS;
}

export function temporaryTestTaxNotice(provider) {
  return provider === TEMPORARY_TEST_TAX_PROVIDER ? TEMPORARY_TEST_TAX_NOTICE : null;
}
