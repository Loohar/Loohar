// One rule decides whether a restaurant's public pages may appear in search results. The sitemap, the
// per-restaurant robots/sitemap routes and the page's own robots tag all use it, so they cannot disagree.
//
// A restaurant is indexable only when ALL of these hold:
//  - this is the production environment (staging and previews are never indexed);
//  - the restaurant is ACTIVE and classified STANDARD (demo, internal and private-beta tenants never are);
//  - its website has been published and is enabled;
//  - the owner has not switched indexing off for the site.
// A new tenant is therefore excluded until it publishes; nothing needs listing by name.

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

export function isRestaurantIndexable({ restaurant, website }, env = process.env) {
  if (!searchIndexingAllowedHere(env)) return false;
  if (!restaurant || restaurant.status !== "ACTIVE") return false;
  if (restaurant.tenantClassification !== "STANDARD") return false;
  if (!restaurant.websitePublishedAt) return false;
  if (website?.websiteEnabled === false) return false;
  if (website?.indexingEnabled === false) return false;
  return true;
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
