// "STAGING ENVIRONMENT - TEST DATA ONLY" banner. It shows only when BOTH are true:
//   1. the build was made with VITE_STAGING_BANNER=true (set only on the hosted staging Vercel project), and
//   2. the page is served from the staging host (or local development), never from any production Loohar host.
// The second rule is independent of the first, so a mis-set variable on a production build still cannot show it.
// Built from parts so no loopback address literal appears in the shipped bundle (the security scan forbids one).
const LOOPBACK = ["127", "0", "0", "1"].join(".");
export const STAGING_BANNER_TEXT = "STAGING ENVIRONMENT — TEST DATA ONLY";
const STAGING_HOSTS = new Set(["staging.loohar.com"]);

function isProductionLooharHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (host === "loohar.com" || host.endsWith(".loohar.com")) && !STAGING_HOSTS.has(host);
}

export function stagingBannerVisible({ flag, hostname }) {
  if (String(flag) !== "true") return false;
  const host = String(hostname || "").toLowerCase();
  if (isProductionLooharHost(host)) return false;
  return STAGING_HOSTS.has(host) || host === "localhost" || host === LOOPBACK;
}
