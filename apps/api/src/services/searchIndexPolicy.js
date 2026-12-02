// One rule decides whether a restaurant's public pages may appear in search results. The sitemap, the
// public listing, the per-restaurant robots/sitemap routes, the page's own robots tag and the Super
// Admin "why" view all use it, so they cannot disagree.
//
// Indexable only when ALL hold:
//  - the environment is production (staging and previews are never indexed);
//  - the restaurant is ACTIVE;
//  - its website is published and enabled;
//  - the owner has not switched indexing off;
//  - its purpose allows it: LIVE, or PILOT with explicit platform authorization.
// TEST, DEMO and INTERNAL tenants are never indexable. A new tenant starts as TEST, so nothing is
// indexed until a Super Admin promotes it. The purpose is independent of TenantClassification
// (entitlements, test tax), plans, payments and publication.

export function currentEnvironmentName(env = process.env) {
  for (const key of ["APP_ENV", "LOOHAR_ENV", "DEPLOY_ENV", "VERCEL_ENV", "NODE_ENV"]) {
    const value = String(env[key] || "").trim().toLowerCase();
    if (value) return value;
  }
  return "";
}

export function searchIndexingAllowedHere(env = process.env) {
  return currentEnvironmentName(env) === "production";
}

export const INDEXABLE_PURPOSES = Object.freeze(["LIVE", "PILOT"]);

// Returns the list of reasons a restaurant is NOT indexable (empty means eligible).
export function indexingBlockers({ restaurant, website }, env = process.env) {
  const reasons = [];
  if (!searchIndexingAllowedHere(env)) reasons.push("Not the production environment");
  if (!restaurant) return [...reasons, "Restaurant not found"];
  if (restaurant.status !== "ACTIVE") reasons.push(`Restaurant status is ${restaurant.status}, not ACTIVE`);
  const purpose = restaurant.tenantPurpose || "TEST";
  if (purpose === "LIVE") { /* eligible by purpose */ }
  else if (purpose === "PILOT") { if (!restaurant.searchIndexingAuthorized) reasons.push("PILOT tenant without platform indexing authorization"); }
  else reasons.push(`Purpose is ${purpose}; only LIVE and authorized PILOT tenants are indexed`);
  if (!restaurant.websitePublishedAt) reasons.push("Website is not published");
  if (website?.websiteEnabled === false) reasons.push("Website is disabled");
  if (website?.indexingEnabled === false) reasons.push("Owner turned search indexing off");
  return reasons;
}

export function isRestaurantIndexable(input, env = process.env) {
  return indexingBlockers(input, env).length === 0;
}

// Public listing (discover): the same purpose rule, but not tied to the production environment, so
// discovery can still be exercised on staging. In production only LIVE tenants and PILOT tenants with
// platform authorization are listed. Returned as a Prisma `where` fragment.
export function publicListingWhere(env = process.env) {
  if (!searchIndexingAllowedHere(env)) return {};
  return { OR: [{ tenantPurpose: "LIVE" }, { tenantPurpose: "PILOT", searchIndexingAuthorized: true }] };
}

const ROUTES = [
  ["", "weekly"],
  ["/menu", "weekly"],
  ["/order", "daily"],
  ["/about", "monthly"],
  ["/gallery", "monthly"],
  ["/contact", "monthly"]
];

export function platformSitemapXml({ origin, restaurants }) {
  const url = (loc, changefreq, lastmod) => `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod.toISOString()}</lastmod>` : ""}<changefreq>${changefreq}</changefreq></url>`;
  const lines = [url(`${origin}/`, "weekly"), url(`${origin}/discover`, "daily")];
  for (const restaurant of restaurants) {
    for (const [route, changefreq] of ROUTES) lines.push(url(`${origin}/${encodeURIComponent(restaurant.slug)}${route}`, changefreq, restaurant.updatedAt));
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join("\n")}\n</urlset>\n`;
}
