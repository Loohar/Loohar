import { readFileSync, existsSync } from "node:fs";
import { indexingBlockers, isRestaurantIndexable, platformSitemapXml, publicListingWhere, searchIndexingAllowedHere } from "../apps/api/src/services/searchIndexPolicy.js";

const publicRoutes = readFileSync("apps/api/src/routes/public.js", "utf8");
const app = readFileSync("apps/web/src/App.jsx", "utf8");
const domainService = readFileSync("apps/api/src/services/domainService.js", "utf8");
const robots = readFileSync("apps/web/public/robots.txt", "utf8");
const vercel = JSON.parse(readFileSync("apps/web/vercel.json", "utf8"));

const checks = [];

function assertCheck(name, condition, detail = "") {
  checks.push({ name, ok: Boolean(condition), detail });
}

const seoSurface = `${publicRoutes}\n${app}`;
assertCheck("No fake aggregate rating structured data", !seoSurface.includes("aggregateRating"));
assertCheck("No hard-coded fake rating value", !/rating\s*:\s*4\.8|ratingValue\s*:\s*["']4\.8/.test(seoSurface));
assertCheck("No hard-coded fake review count", !/reviewCount\s*:\s*128|reviewCount\s*:\s*["']128/.test(seoSurface));

assertCheck("No static sitemap file (it would list restaurants by hand)", !existsSync("apps/web/public/sitemap.xml"));
assertCheck("Production sitemap comes from the API", vercel.rewrites.some((rule) => rule.source === "/sitemap.xml" && rule.destination.endsWith("/api/public/sitemap.xml")));
assertCheck("robots.txt blocks nothing, so noindex stays readable", !/^\s*Disallow:\s*\S/m.test(robots) && robots.includes("Sitemap: https://loohar.com/sitemap.xml"));
assertCheck("Private paths carry a noindex header", vercel.headers.some((rule) => /admin/.test(rule.source) && rule.headers.some((h) => h.key === "X-Robots-Tag" && /noindex/.test(h.value))));
assertCheck("Page robots fails closed", app.includes("setRobots(bundle.seo?.indexable === true)"));

const prod = { NODE_ENV: "production" };
const live = { status: "ACTIVE", tenantPurpose: "LIVE", websitePublishedAt: new Date() };
assertCheck("A published standard restaurant is indexable in production", isRestaurantIndexable({ restaurant: live, website: { websiteEnabled: true } }, prod));
assertCheck("Never outside production", ["staging", "preview", "development", "test"].every((name) => !isRestaurantIndexable({ restaurant: live, website: {} }, { APP_ENV: name, NODE_ENV: "production" })));
assertCheck("Staging is refused even though NODE_ENV says production", !searchIndexingAllowedHere({ APP_ENV: "staging", NODE_ENV: "production" }));
for (const [name, restaurant, website] of [
  ["test-purpose", { ...live, tenantPurpose: "TEST" }, {}],
  ["demo", { ...live, tenantPurpose: "DEMO" }, {}],
  ["internal", { ...live, tenantPurpose: "INTERNAL" }, {}],
  ["unclassified (no purpose)", { ...live, tenantPurpose: undefined }, {}],
  ["pilot without authorization", { ...live, tenantPurpose: "PILOT", searchIndexingAuthorized: false }, {}],
  ["unpublished", { ...live, websitePublishedAt: null }, {}],
  ["deleted", { ...live, status: "DELETED" }, {}],
  ["suspended", { ...live, status: "SUSPENDED" }, {}],
  ["site disabled", live, { websiteEnabled: false }],
  ["owner opted out", live, { indexingEnabled: false }]
]) assertCheck(`A ${name} restaurant is not indexable`, !isRestaurantIndexable({ restaurant, website }, prod));
assertCheck("An authorized pilot restaurant is indexable", isRestaurantIndexable({ restaurant: { ...live, tenantPurpose: "PILOT", searchIndexingAuthorized: true }, website: {} }, prod));
assertCheck("The entitlement classification does not decide indexing", isRestaurantIndexable({ restaurant: { ...live, tenantClassification: "INTERNAL_DEVELOPMENT" }, website: {} }, prod) && !isRestaurantIndexable({ restaurant: { ...live, tenantPurpose: "TEST", tenantClassification: "STANDARD" }, website: {} }, prod));
assertCheck("Blockers explain why", indexingBlockers({ restaurant: { ...live, tenantPurpose: "TEST", websitePublishedAt: null }, website: {} }, prod).length === 2);
assertCheck("Listing in production is LIVE or authorized PILOT; staging adds no purpose filter", JSON.stringify(publicListingWhere(prod)).includes("searchIndexingAuthorized") && Object.keys(publicListingWhere({ APP_ENV: "staging" })).length === 0);
const xml = platformSitemapXml({ origin: "https://loohar.com", restaurants: [{ slug: "real-cafe", updatedAt: new Date("2026-12-01T00:00:00Z") }] });
assertCheck("Sitemap lists the platform pages and only the given restaurants", xml.includes("https://loohar.com/discover") && xml.includes("https://loohar.com/real-cafe/menu") && !xml.includes("demo-bistro") && !xml.includes("northside"));
assertCheck("Per-restaurant sitemap endpoint exists", publicRoutes.includes("router.get(\"/restaurants/:slug/sitemap.xml\""));
assertCheck("Per-restaurant robots endpoint exists", publicRoutes.includes("router.get(\"/restaurants/:slug/robots.txt\""));
assertCheck("Public API routes include canonical route map", publicRoutes.includes("routes: {") && publicRoutes.includes("menu: `${domainInfo.canonicalUrl}/menu`"));
assertCheck("Canonical fallback is Loohar path URL", domainService.includes("function defaultTenantUrl") && domainService.includes("https://${tenantRootDomain()}/${slug}"));
assertCheck("Public SEO applies canonical link", app.includes("setLinkTag(\"canonical\", canonicalUrl)") && app.includes("property: \"og:url\""));

for (const check of checks) {
  console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` - ${check.detail}` : ""}`);
}

const failed = checks.filter((check) => !check.ok);
console.log(`SEO test: ${checks.length - failed.length}/${checks.length} passed`);
if (failed.length) process.exit(1);
