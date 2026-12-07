// Derives the hosted staging web configuration from the production one, so the two cannot drift apart.
// Differences: API rewrites point at the staging API, every response carries noindex, and robots.txt
// disallows crawling. Nothing here can reach the production API.
import { readFileSync, writeFileSync } from "node:fs";

const PRODUCTION_API = "https://loohar-api.onrender.com";
const STAGING_API = process.env.STAGING_API_URL || "https://loohar-api-staging.onrender.com";
if (STAGING_API === PRODUCTION_API || !/^https:\/\/[a-z0-9.-]+$/.test(STAGING_API)) throw new Error("STAGING_API_URL must be an https staging origin.");

const source = readFileSync(new URL("../apps/web/vercel.json", import.meta.url), "utf8");
const PRODUCTION_HOST = new URL(PRODUCTION_API).host;
const STAGING_HOST = new URL(STAGING_API).host;
// The https origin and the websocket origin of the production API are both replaced (the Content-Security-Policy names both).
const config = JSON.parse(source.replaceAll(PRODUCTION_API, STAGING_API).replaceAll(`wss://${PRODUCTION_HOST}`, `wss://${STAGING_HOST}`));
if (JSON.stringify(config).includes(PRODUCTION_HOST)) throw new Error("Production API reference remains.");

const noindex = { source: "/(.*)", headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }] };
config.headers = [noindex, ...config.headers];
// A static public/robots.txt is served before any rewrite, so a rewrite alone left the PRODUCTION robots.txt (Allow: /, production sitemap)
// on staging. A redirect runs before the filesystem, so the staging file is what crawlers actually get.
config.redirects = [{ source: "/robots.txt", destination: "/robots-staging.txt", permanent: false }, ...(config.redirects || [])];
config.rewrites = [{ source: "/robots.txt", destination: "/robots-staging.txt" }, ...config.rewrites];

writeFileSync(new URL("../apps/web-staging/vercel.json", import.meta.url), `${JSON.stringify(config, null, 2)}\n`);
writeFileSync(new URL("../apps/web/public/robots-staging.txt", import.meta.url), "User-agent: *\nDisallow: /\n");
console.log(`staging web config written; API ${STAGING_API}`);
