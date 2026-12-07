# Hosted staging isolation

Staging web `https://staging.loohar.com` (Vercel project `loohar-staging`, branch `staging-web`) and API `https://loohar-api-staging.onrender.com` (Render `srv-d9n15gh42hec73emor9g`, `APP_ENV=staging`). Checked 2026-12-07 against release candidate `4c4f0fe0a33bdd2334b2149ce11f2028078b3794`. Production at `e554a2f96209a497b940ad878969409cecea12b6`, unchanged.

| Control | Result | Evidence |
|---|---|---|
| Database isolation | Verified | Render build runs `staging:db:identity` before and after migrations; `EXPECTED_SUPABASE_PROJECT_REF` is set. The API reports `loohar-api-staging` / `staging` and a healthy schema. Staging data marker (`pilot-cert-*` restaurants) present. |
| Access to the web | Verified | Vercel sign-in protection: visitors without the access link are redirected (BR-01). |
| CORS | Verified live | `https://staging.loohar.com` allowed (204). `app`, `admin`, `loohar.com`, a tenant subdomain, an unknown origin and a local dev origin refused (403). Native app origins (`capacitor://localhost`, `https://localhost`) are allowed on purpose. |
| Search engines | Verified live | robots.txt now a redirect to the disallow-all file (V-004 fixed); every response carries `X-Robots-Tag: noindex, nofollow, noarchive`; no sitemap. The search-indexing policy also allows indexing only when the environment is `production`. |
| Transport and framing | Verified | HSTS 2 years, `X-Frame-Options: SAMEORIGIN`, `nosniff`, no `X-Powered-By`. |
| Content-Security-Policy | **Not met (V-006)** | Only `frame-ancestors 'self'`. Applies to production as well. Needs a report-only rollout before enforcing. |
| Staging banner | Verified in browser | See the browser results section of the certification report. |
| Payments | Control in code, mode value unverified | Stripe live credentials are refused outside production (`stripeRest.js`). `STRIPE_CONNECT_SECRET_KEY` is set; the engineer cannot read its value, so test mode is inferred from the refusal rule, not read. Owner to confirm the key starts `sk_test_`. |
| E-mail and SMS | Control deployed, values unverified | Code forces provider `console` whenever the environment is staging (10258f5). Render holds `EMAIL_PROVIDER` and `SMS_PROVIDER` (values unreadable) but **no** `RESEND_API_KEY`, `SENDGRID_API_KEY` or SMS credentials, so a real send is impossible from this service even without the guard. Owner to confirm the two provider values. |
| Background jobs | Not verified | No scheduler or cron library found in the API (only the realtime service's timers). Not independently confirmed in the Render dashboard (cron jobs, workers). |
| Monitoring | Not verified | `.github/workflows/uptime.yml` exists; its staging coverage and alert routing were not inspected here. |
| Production unchanged | Verified | Production commit read before and after each staging deploy; unchanged. |

Owner actions that stay open: confirm `EMAIL_PROVIDER`, `SMS_PROVIDER` values; confirm the Stripe key is a test key; confirm no cron jobs or workers exist on staging in Render; decide the CSP rollout.
