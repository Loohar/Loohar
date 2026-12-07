# Loohar Customer App (com.loohar.customer): architecture

Status: **compiled for iOS Simulator and Android (debug and unsigned release), run on the iOS Simulator
against staging, and payment authentication exercised against Stripe test mode on staging**. It has
**not** run on a physical device, **not** been signed, and **not** been submitted to any store. Nothing
here is a store-readiness claim. Section 5 onward separates what is verified from what is not.
Base: branch `loohar-staging-rc-1` at `d9772ff`.

## 1. What already existed

| Area | What is there | Where |
| --- | --- | --- |
| Native apps | POS, Driver and Restaurant: Capacitor 8.5.2 shells that package the **same web build** as loohar.com. No second implementation. | `apps/mobile/{pos,driver,restaurant}`, `docs/mobile/NATIVE_APPS.md` |
| Build | `scripts/build-native-apps.mjs --app <app> --env staging\|production` runs the web build with `VITE_NATIVE_APP=<app>` and absolute `VITE_API_URL`/health/realtime, then `cap sync`. | `scripts/build-native-apps.mjs` |
| Native switch | `shared/nativeApp.js`: `VITE_NATIVE_APP` plus a real Capacitor runtime selects the start path. The website is unaffected. | `apps/web/src/shared/nativeApp.js`, `main.jsx` |
| Secure storage | Access and refresh tokens live in Keychain / Keystore through `@aparajita/capacitor-secure-storage` 8.0.0 (prefix `loohar_`), loaded before first render. Old WebView-stored tokens are migrated once and deleted. If the keystore cannot open, tokens stay in memory only (fail closed). | `main.jsx`, `shared/browserStorage.js`, `shared/auth.js` |
| CORS | The API allows exactly `capacitor://localhost` and `https://localhost`, only when `ALLOW_NATIVE_APP_ORIGINS=true`. Set on staging; **not** on production. | `apps/api/src/config/corsPolicy.js` |
| Customer web flows | Discovery (`/discover`), storefront and menu (`/sites/:slug`, `/:slug`), cart and checkout (`CustomerApp`, `/order/:slug`), order tracking (`/app/order/:id?token=`), order history (`/customer`), login and password reset. | `apps/web/src/App.jsx` |
| Customer APIs | Public: `GET /api/public/discover`, `/restaurants/:slug`, `/menu`, `/order-config`. Customer: `GET /api/customer/restaurants/:slug`, `POST /api/customer/sites/:slug/orders`, `GET .../orders/:id/status`, and (CUSTOMER role) `/me/orders`, `/me/loyalty`, `/me/favorites`, `/orders/:id/reorder`. Payments: `POST /api/order-payments/{quote,create,confirm}`. Auth: `/api/auth/{register,login,refresh,logout,me,forgot-password,reset-password}`. | `apps/api/src/routes/{public,customer,orderPayments,auth}.js` |
| Payment | Stripe **Payment Element** mounted from `js.stripe.com/v3`, with a client secret created by the API against the restaurant's Connect account. The page never has a card-number field. | `CustomerApp` in `App.jsx`, `orderPaymentService.js` |

## 2. What is reused unchanged

All of the above. The customer app has no screens, API client, cart, price or payment code of its own.
Prices, taxes, tips limits, fulfilment availability and order amounts are computed or re-derived by the
API; the device only displays them.

Tenant isolation is the existing one:

- A restaurant is selected by **slug** in the URL. Public routes resolve the slug to an `ACTIVE` restaurant
  on the server; `attachRestaurantIdBySlug` then overwrites any `restaurantId` the client sent on
  `/sites/:slug/orders`.
- Order status needs either a per-order tracking token (and the token's order must match the slug) or a
  bearer token whose customer owns the order. Customer order history is filtered by the signed-in
  user, never by a client id.
- The CORS origin for the app grants a browser page nothing (no browser can present `capacitor://`);
  credentials are bearer-header only and the API sets no cookies.

## 3. What this change adds

1. **App project** `apps/mobile/customer` (bundle/application id `com.loohar.customer`, display name
   `Loohar Customer`, Loohar mark as icon and splash), cloned from the Restaurant app's generated Capacitor project with identifiers renamed. Same
   plugin set, no extra permissions: Android requests only `INTERNET`; iOS has no usage descriptions.
   Registered as an npm workspace; lockfile updated by hand to match (no `npm install` was run).
2. **`VITE_NATIVE_APP=customer`**, start path `/discover` (`shared/nativeApp.js`).
3. **Screen boundary** `shared/customerAppRoutes.js`: the web bundle also contains the dashboard, POS,
   driver and platform admin, so in the customer app any path outside the customer surface is replaced by
   `/discover`. Storefront slugs are checked with the same `validatePublicSlug` / reserved-word list the
   platform already uses, so `admin`, `restaurant`, `driver`, `kitchen` and others cannot be mistaken for a
   restaurant. This is a navigation guard only; roles and tenants are still enforced by the API.
4. **Native host fix**. Inside the app the page host is `localhost`. In a production web build
   `localhost` is not a reserved host, so `tenantHostRouteInfo()` treated it as a restaurant's custom
   domain and `/discover` would have rendered a site looked up by host. In native apps it now never does.
   (POS, Driver and Restaurant start on paths that were already excluded, so they never hit this.)
5. **Customer sign-in and sign-up** in the app: `/login` becomes a customer-only screen with
   "Create an account". It calls the existing `POST /api/auth/register`, which can only create `CUSTOMER`
   accounts (the client sends no role and no tenant). A staff/driver/admin login on this screen is
   rejected and cleared. Before this, the web had no customer sign-up screen at all.
6. **No demo data**. The website falls back to a built-in demo restaurant when the API is unreachable.
   The customer app shows an "offline, try again" screen instead, so a customer is never shown a fake
   menu.
7. **Build script**: `--app customer`. It is excluded from `--app all` (the operator set), and
   `--env production` is refused unless `LOOHAR_ALLOW_PRODUCTION_CUSTOMER_APP=true`, so a production
   build needs an explicit owner decision. The environment is fixed at build time; a staging build holds
   only the staging API host (verified in the built bundle).
8. **Tests** `scripts/customer-app-test.mjs`, `npm run test:customer-app`.

Build and run:

```
npm run build:native -- --app customer --env staging
cd apps/mobile/customer/ios/App && xcodebuild ...   # as in NATIVE_APPS.md section 3
cd apps/mobile/customer/android && ./gradlew assembleDebug
```

## 4. Required flows: how each is met

| Flow | How |
| --- | --- |
| Restaurant discovery | `/discover` (start screen) on `GET /api/public/discover`. |
| Menu browsing | `/:slug` or `/sites/:slug` on `GET /api/public/restaurants/:slug` and `/menu`. |
| Cart | `CustomerApp` state; the API re-prices on quote and create. |
| Checkout | Existing quote then create flow; card entry only in the Stripe Payment Element. No card number, CVC or expiry is read, held, logged or stored by Loohar code (asserted by a source check). |
| Order tracking | `/app/order/:id?token=` and the post-checkout status poll, both token- or owner-gated by the API. |
| Customer authentication | Email and password sign-in and sign-up, refresh tokens, password reset; tokens in Keychain/Keystore. |
| Order history | `/customer` on `GET /api/customer/me/orders`. |

## 5. Account deletion (added 2026-12)

Entry points: in the app, Customer > **Delete account**; on the web, `/customer/delete-account` (signed in).
Both use `POST /api/customer/me/delete-account` with `{ password, confirm: "DELETE" }`.

- **Identity verification**: the current password, re-entered. Rate limited (5 per 15 min), refused inside a
  support session, customer role only. A wrong password deletes nothing and is audited. (A fresh emailed code
  was the alternative; password re-entry was chosen because every customer account has a password and it needs
  no email delivery.)
- **Blocked while an order is open** (pending to on-the-way): 409 `ACCOUNT_DELETE_OPEN_ORDERS`.
- **Erased / anonymised**: user email, name, phone, password hash (replaced by an unusable one), MFA secrets,
  reset tokens; every linked customer profile (name, email, phone, address, notes, birthday, favourites;
  unlinked from the user); `deliveryAddress` and `notes` on those orders and the drop-off address on their
  deliveries. All sessions revoked and `sessionVersion` incremented, so access and refresh tokens stop working
  on every device. User status becomes `DELETED`.
- **Retained (retention rule)**: orders, line items, totals, tax, tips, payments, refunds, receipts, the
  loyalty ledger and the audit trail. Restaurants must keep financial records for tax and accounting, and
  Stripe keeps its own. They stay linked to the anonymised profile and identify nobody. The user row itself is
  kept (status `DELETED`, no personal fields) because audit entries reference it. **The retention period is not
  enforced by code: there is no purge job. The owner must set the period with counsel.**
- **Not covered**: guest orders and guest profiles that merely share the email are not linked to the account and
  are untouched. Registration does not verify the email, so email match is not proof of ownership. Guests ask
  the restaurant. Any Supabase auth mirror of the account (see `supabaseAuthService.js`) is not deleted by
  this code; whether one exists for customers is unverified.
- **Audit**: `customer.account_deleted` (counts and method only, no personal data) and
  `customer.account_deletion.rejected`.
- **Migration** `20261211090000_customer_account_deletion`: adds nullable `User.deletedAt` and
  `Customer.anonymizedAt`. **Written only. It has been applied to a disposable local database for the tests and
  never to a hosted database.** Staging and production need it applied before the endpoint is deployed.

## 6. Verified

Commands and results from this branch (head recorded in the report).

- `node --test scripts/customer-app-test.mjs`: 20 of 20 pass (route boundary, project identity, name,
  permissions, staging-only, keystore, no card fields, sign-up, deletion wiring, additive migration, tracking
  links).
- `node --test scripts/customer-account-deletion-db-test.mjs` against a disposable local PostgreSQL 16 with all
  42 migrations applied: 5 of 5 pass (auth/role, wrong or missing password, open order, full deletion including
  anonymisation, kept financial amounts, other customers untouched, tokens dead on every device, refresh
  rejected, audit with no personal data, re-registration with the same email).
- `package-lock.json` regenerated by `npm install` in the worktree with its own `node_modules`: the lockfile
  diff against the base commit is exactly the new workspace (workspaces list, `apps/mobile/customer`,
  `node_modules/@loohar/mobile-customer`), and identical to the earlier hand edit.
- iOS: `xcodebuild ... -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO build`: BUILD SUCCEEDED. Installed on an
  iPhone 17 simulator (iOS 26.2), launched `com.loohar.customer`; the screen shows "Loohar Discover", "Live
  discovery API" and "2 results" read from the staging API.
- Android: `./gradlew assembleDebug assembleRelease`: BUILD SUCCESSFUL. `aapt2 dump badging` on both APKs:
  package `com.loohar.customer`, label `Loohar Customer`, only the INTERNET permission. The release APK is
  **unsigned**.
- Stripe 3-D Secure on STAGING, Stripe test mode: the staging-built customer bundle was loaded in Chromium with
  the origin `https://localhost` and the native flag (the API's allowed native origin), restaurant
  `loohar-restaurant`. Added an item with required options, quote (200), create (201), Stripe Payment Element
  mounted, card `4000002500003155` entered in Stripe's iframe (per docs.stripe.com/testing, "Authenticate unless
  set up": on-session payments always require authentication). Stripe's 3DS2 challenge frame appeared. Clicking
  Complete: order status `RECEIVED`, payment `PAID`. Clicking Fail: payment `REQUIRES_PAYMENT_METHOD`, not paid.
  Three staging test orders were created (one paid, one failed-auth, one unpaid). Card data never touched
  Loohar code.
- Privacy and support URLs: https://loohar.com/privacy, /support, /terms and www.loohar.com/privacy all return
  HTTP 200. **A 200 is not evidence**: the site is a single-page app and a nonsense path also returns 200. Their
  text comes from `publicPageContent` in `App.jsx`. Before this change the privacy page said legal language
  "should be reviewed before broad public launch", said nothing about customer accounts, the app, deletion
  or retention, and the support page addressed restaurant teams only. They did not match the app. This change
  adds factual cards (customer app support contact `support@loohar.com`, how to delete an account and what is
  kept, card handling) but they are **not deployed** and are not legal review. No URL was invented.
- Another bug found: the order "Track order" link is an absolute web URL and would have loaded the website
  inside the app. In the app it is now rewritten to the in-app path.

## 7. Not verified

- No physical device. No signing, no TestFlight or Play upload.
- Android: the debug and release APKs compiled and their manifests were inspected, but **neither was run**. The
  shared emulator already had `com.loohar.customer` (versionCode 303) installed with a different signature, so
  this build could not be installed without removing someone else's install, and a second emulator cannot start
  from the same virtual device while the first is not read-only. What was seen running there is not this build.
- The 3DS test ran in desktop Chromium emulating the app's origin and Capacitor flag, **not** inside iOS
  WKWebView or Android WebView. Whether the 3DS iframe and any bank redirect behave inside those WebViews is
  unproven. Apple Pay and Google Pay are not implemented.
- The sign-up screen, delete-account screen and sign-in were not driven through a real UI on a device or
  simulator. The deletion API is tested end to end at HTTP level only; the screen is covered by source checks.
- The deletion migration has not been applied to staging or production, and the staging API does not yet have
  the endpoint, so the in-app deletion button would fail against the current staging deployment.
- Retention period, legal text, Supabase auth mirror, guest-record erasure process.
- The staging restaurant `khaja-ghar` cannot take orders (quote returns `ORDER_TAX_CONFIGURATION_REQUIRED`).

## 8. Decisions and blockers for the owner

1. Apply the migration to staging and deploy the API change before a staging build can use deletion.
2. Set the financial-record retention period and review the privacy and terms wording with counsel; deploy the
   web text.
3. Apple Developer and Google Play accounts, signing, upload keystore, app records for `com.loohar.customer`.
4. Production: `ALLOW_NATIVE_APP_ORIGINS=true` on the production API, and
   `LOOHAR_ALLOW_PRODUCTION_CUSTOMER_APP=true` for the build, are owner decisions at release.
5. Guest checkout stays available; confirm that is intended for the store listing.
6. Digital wallets are out of scope until decided.
