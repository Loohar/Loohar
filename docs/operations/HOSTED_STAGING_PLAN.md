# Hosted staging: staging.loohar.com

Status: built 2026-12-03 under the owner's conditional approval. Evidence and rollback are at the end of this file.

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

## Outcome (2026-12-03)
- Plan: the team bills the Pro plan (about $21.5 USD from 2026-10-31 to 2026-12-03, almost all of it the Pro seat). Commercial use is permitted. The new project adds no seat cost; usage beyond allowances is metered and has been a few cents so far.
- Vercel project `loohar-staging` (`prj_c8xtssSe1LYxFsWcGq40Nr909HHL`), root directory `apps/web-staging`, staging environment variables only, Vercel Authentication on all deployments including custom domains.
- Builds skip every Git ref except `staging-web` (ignored build step), so pushes to `main` or feature branches cannot change staging. Deploys are explicit.
- `staging.loohar.com` is assigned to deployment `dpl_HN5HXDCDeTFtKu3s8nDb4vrsbish` (commit `c2065b9`, built from `staging-web`).
- Render staging API: `EXTRA_CORS_ORIGINS` set to `https://staging.loohar.com,https://loohar-kds-staging.vercel.app`. The previous value could not be read; the second origin was inferred from a live check, so any other origin that was in that variable is not allowed now.
- Staging API redeployed to the certified commit `5dae33d` (a Render env change redeploys the branch head, which briefly put the API on `16204cb`).

### Evidence
- `https://staging.loohar.com/` answers HTTP 302 to Vercel sign-in (no content without a team login). Before the change it answered 200 with the production site.
- CORS preflight from `https://staging.loohar.com` to the staging API: 204 with `access-control-allow-origin: https://staging.loohar.com`.
- Staging bundle contains the staging API host and no `loohar-api.onrender.com` reference.
- Production after the change: `loohar.com`, `www`, `app`, `admin`, `driver` return 200; `/version.json` reports `e554a2f`; production API health ok; MX and DMARC records unchanged.

### Rollback
1. Vercel dashboard, project `loohar-staging`, Domains: remove `staging.loohar.com` and its alias. The host then falls back to the production wildcard, exactly the state before this work.
2. Delete the project `loohar-staging` if no longer wanted. The production project was not edited.
3. Render `loohar-api-staging`: remove `https://staging.loohar.com` from `EXTRA_CORS_ORIGINS` (keep the KDS origin) and redeploy `5dae33d`.

### Open items
- Staging API still allows the production web origins (`loohar.com`, `app`, `admin`) through the code-defined allowlist. Credentials differ, so impact is low, but staging should allow only staging origins.
- Hardening branch `loohar-hardening-2` (`09021a1`) reserves `staging`, `stage`, `preview`, `sandbox`. CI and a production release approval are pending; it is not deployed to production.
- Content-Security-Policy improvements for the web app are not done (separate test).
- Staging email provider, payment test credentials and error monitoring isolation are not yet verified.
