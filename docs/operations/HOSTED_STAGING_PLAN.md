# Hosted staging: staging.loohar.com

Status: designed and configuration prepared. Nothing has been created in Vercel, DNS or Render.

## What was reviewed (read-only, 2026-12-03)
- Vercel team `loohar` (`team_3UarI1385VOerIeOPW8kWaLe`) owns one project, `loohar` (Vite), and the domain `loohar.com` (Vercel nameservers).
- The project serves `loohar.com`, `www`, `app`, `admin`, `driver` and the wildcard `*.loohar.com`. Production deployment: `f34e71f`.
- Single Vercel Authentication (SSO) protects previews and `.vercel.app` URLs. Custom domains are public.
- DNS has a wildcard ALIAS to Vercel, plus Google Workspace mail, Resend (`send`, `resend._domainkey`) and DMARC records.
- Environment variables (names only; values are marked sensitive): `VITE_API_URL`, `VITE_API_HEALTH_URL`, `VITE_REALTIME_URL`, `VITE_APP_DOMAIN`, `VITE_PUBLIC_SITE_DOMAIN`, `VITE_TENANT_ROOT_DOMAIN`.
- Production web rewrites send `/api`, `/health` and sitemaps to `https://loohar-api.onrender.com`.

## Findings that shape the design
1. **`staging.loohar.com` already resolves, to the production site.** The `*.loohar.com` wildcard on the production project answers for it (HTTP 200 observed). It serves production code and the production API. Anything labelled staging there would be production.
2. **`staging` is not a reserved tenant slug.** A restaurant could register the slug `staging` (none exists today; checked read-only against production). Add `staging` to the reserved list in the next production hardening release.
3. **Production web config cannot be reused.** Its rewrites point at the production API. `scripts/generate-staging-web-config.mjs` derives `apps/web/vercel.staging.json` with the staging API, `X-Robots-Tag: noindex, nofollow, noarchive` on every response and `robots-staging.txt` (`Disallow: /`).
4. **CSP is weak.** The only policy header is `frame-ancestors 'self'`. A script-restricting CSP needs testing against the 16k-line app; tracked as a gap for production and staging.
5. **The staging API does not allow the origin yet.** `EXTRA_CORS_ORIGINS` on the Render staging service needs `https://staging.loohar.com`. Render only; no production effect.

## Design
- A **separate Vercel project** `loohar-staging` in the same team, with no Git auto-deploys, so a branch push cannot change it. Deploys are explicit: build with staging env values, then deploy the prebuilt output from the staging config.
- Domain `staging.loohar.com` assigned to that project only. An explicit domain takes precedence over the production wildcard; production domains are not edited.
- Staging env values: API `https://loohar-api-staging.onrender.com`, no demo login, no realtime URL, tenant root domain left as `loohar.com` (staging tenants are path-based).
- Access protection: Vercel deployment protection on all deployments including the custom domain (Pro plan feature "Standard Protection for custom domains" or password protection) so the public cannot browse it. The API stays reachable by the iOS and Android staging apps because they call it directly.
- Staging Supabase project (`ilazzxrscfoccvholchi`) and staging Render API only. No production credentials in the project.
- Deployment identity: `/version` returns the commit SHA and environment; the certification script compares it with the SHA it deployed.
- Monitoring: Vercel runtime logs and Render logs now; error monitoring service is a separate decision (Priority 7).

## Commercial use and cost
- Vercel Hobby is for non-commercial personal use ([fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)). A commercial SaaS needs Pro or Enterprise.
- The team's current plan could not be read through the API. The Vercel billing page shows it: https://vercel.com/teams/loohar/settings/billing
- Pro is about $20 per seat per month. A second project costs nothing extra; usage beyond included allowances is metered.
- Nothing has been purchased or upgraded.

## Actions that need approval (write access)
1. Create project `loohar-staging` in team `loohar`.
2. Add `staging.loohar.com` to it.
3. Set its environment variables (staging values only).
4. Turn on deployment protection for it.
5. Add `https://staging.loohar.com` to `EXTRA_CORS_ORIGINS` on the Render staging service.
Production project, production domains and production environment variables are untouched by all five.
