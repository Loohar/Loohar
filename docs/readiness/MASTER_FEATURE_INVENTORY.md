# Loohar master feature inventory

Snapshot 2026-12-03. Production runs commit f34e71f (web and API). Branch loohar-admin-recovery (commit 1f2d055) is ahead of production with support sessions, administrator roles, financial admin reports and account expiry; those are on staging only.

Status scale: Not implemented, Partial, Implemented (untested), Tested locally, Verified on staging, Deployed to production, Verified on production, Hardware certified, Commercially ready, Blocked.
Evidence basis: code read by two read-only audits plus spot checks (grep) by the release engineer; staging certification (28 steps) and local suites run on named commits. "Verified on production" has not been reached by any signed-in workflow: no production test account exists and creating one needs owner approval (see OWNER_ACCEPTANCE_GUIDE.md). No module is Hardware certified or Commercially ready.
Test caveat: database suites (names ending -db) skip unless pointed at a local database; GitHub CI runs them. Several `*-page` and `pos-release` tests are source-text checks, not behavior tests.

| Module | Status | Source | Evidence | Outstanding |
|---|---|---|---|---|
| POS order processing | Verified on staging, deployed | routes/pos.js:305-446; services/posService.js; apps/pos/PosWorkflowScreens.jsx | test:pos-quotes, pos-orders; staging certification | no item void/comp/discount; no edit after submit; App.jsx is a 16k-line file |
| Cash payments and drawer | Verified on staging, deployed | pos.js:487; posService.js cashPayment, settleCashOrderTransaction | test:pos-cash-lifecycle-db (24 tests), pos-closed-shift-cash-db, pos-drawer-race-db; cert 28/28 | production sign-in verification; paid-in/out and no-sale events |
| Cash refunds and corrections | Verified on staging, deployed | pos.js:515,534,551; cashRefundService.js; financialCorrectionService.js; migration 20261202090000 | cash lifecycle suite; cert | corrections are linked records that do not move money; accounting decision on tips/discounts/payment method pending |
| Shift close and reconciliation | Verified on staging, deployed | posService.js closeShift, expectedDrawerCashCents; restaurant.js reporting/daily | cash lifecycle suite | no Z/X report, safe drop, multi-shift day close |
| Card payments, online | Tested locally | modules/orderPayments, paymentProviders/stripeRest.js, routes/webhooks.js | test:stripe-webhook-hardening-db, refund-idempotency-db | not enabled as production-ready; Stripe account onboarding, disputes and payouts unhandled |
| Card payments, POS (Terminal) | Partial | modules/posTerminal; pos.js:593-652; POS card route pos.js:578 is a stub | test:pos-terminal-db | physical reader acceptance manual only; no offline card |
| Card refunds | Tested locally | orderPaymentService.js:1047, refundSweep.js | refund-idempotency(-db), refund-reconciliation-db | no POS-side card refund; disputes absent |
| Tips | Partial | posService.js:1067; orders.js:47 | pos-tips-db | no tip adjustment after capture, no tip pool; offline rejects tips |
| Split payments | Not implemented | none | none | one payment per order today |
| Table management | Not implemented (free-text table number only) | App.jsx:8539 | none | no table model |
| Menu modifiers | Tested locally | restaurant.js:1930-1947; modifierValidationService.js | test:menu-modifiers, modifier-* | linked library update semantics unverified |
| Inventory | Partial (CRUD only) | restaurant.js:2580-2633 | none specific | no depletion, counts, recipes |
| Employees and timekeeping | Partial | restaurant.js:2141-2258; pos PIN | test:pos-permissions, pos-shifts | no scheduling, hours, payroll export |
| Kitchen display | Verified on staging (software, browser) | realtimeService.js; kitchen.js; App.jsx KitchenApp | test:realtime-kds | no stations, bump timers; no physical screen test |
| Online ordering | Tested locally | customer.js, public.js, order-payments routes | storefront-checkout-db, checkout-idempotency-db | blocked for restaurants without a verified tax profile; not exercised on production |
| Delivery and drivers | Partial | driver.js, restaurant.js:1995-2090, mapsService.js (8-line stub) | driver-claim-race-db | no routing or ETA, no driver payout |
| Reporting and analytics | Partial | restaurant.js:2647-2706; basicReportingService.js | basic-reporting-db | no export; no labor or inventory reports |
| Multi-location | Partial | restaurant.js:2727,2735 | tenant-isolation suites | no location create endpoint, no rollups |
| Digital menu displays | Not implemented | none | none | |
| Offline operation | Partial (cash sales only) | apps/pos/offline*.js; pos.js:559 | test:pos-offline | no card, tips, discounts, refunds offline; no browser queue test |
| Financial reconciliation | Partial | basicReportingService.js:210; PaymentReconciliationRecord unused | refund-reconciliation-db | no payout or bank matching, no accountant export |
| Tax | Partial, gated | taxDomain.js, taxProfileService.js, temporaryTestTax.js | test:tax-* | Colorado needs API key; test tax is not verified tax; other states unsupported; no remittance reports |
| Tenant TEST/LIVE and search indexing | Deployed to production | routes/superAdmin.js purpose routes; searchIndexPolicy.js; migration 20261203090000 | test:search-index-db; production sitemap 2 URLs | production owner decision to promote a restaurant to LIVE |
| Support sessions | Verified on staging (deploy only), not on production | supportSessionService.js; migration 20261204090000 | test:support-session-db 7 tests | end-to-end as real administrator pending; banner not seen in a browser |
| Owner support-access history | Implemented, built | restaurant.js GET /:restaurantId/support-access; App.jsx SupportAccessHistory | lint, render gate | not exercised in a browser |
| Administrator roles, step-up, approvals | Verified on staging (deploy only) | adminAccess.js; migration 20261205090000 | test:admin-roles-db 7 tests | no UI to manage roles/approvals; legacy admins keep owner access |
| Temporary account expiry | Tested locally, deployed to staging | middleware/auth.js; routes/auth.js; migration 20261206090000 | test:account-expiry-db 4 tests | not on production |
| Admin financial reports | Verified on staging | routes/adminFinancials.js | admin tests | read-only; no admin correction endpoints (finance.correct unused) |
| Device inventory (platform) | Not implemented | per-restaurant routes only: pos.js:660-715, PosDevice model | test:pos-devices | no platform-wide list; devices.* permissions have no routes |
| Device heartbeat and connectivity | Partial | posService.js touchDevice (lastSeenAt passive) | none | no heartbeat endpoint, online status or alerts |
| Remote device commands | Not implemented | none | none | needs signed expiring commands with replay protection and audit |
| Receipt and kitchen printing | Partial (browser print only) | restaurant.js:2407-2495; App.jsx window.print | test:receipt-* | no printer SDK, queue, or duplicate-print prevention |
| Cash drawer hardware | Partial (audit stub) | posHardwareService.js | test:pos-cash-drawer-setup | never opens a drawer; NOT_CONFIGURED always |
| SUNMI, barcode, customer display | Not implemented | none | none | |
| iOS apps (POS, Restaurant, Driver) | Built, signed, not uploaded | apps/mobile/*/ios | simulator UI certification; manifest | App Store Connect records, privacy manifests, TestFlight |
| Android apps (POS, Restaurant, Driver) | Built, signed, emulator tested | apps/mobile/*/android | test-android-ui | Play records, internal testing upload |
| Customer native app | Not implemented | none (web ordering exists: App.jsx /order/:slug) | n/a | |
| Production monitoring and alerts | Partial | /health; uptime.yml workflow (now on main) | n/a | no error reporting service; alert routing to contact@loohar.com not configured |
| Backups and recovery | Partial | Supabase daily physical backups (owner-confirmed) | restore never drilled | PITR off; storage objects not backed up |
