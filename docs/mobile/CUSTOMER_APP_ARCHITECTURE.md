# Loohar Customer App (com.loohar.customer): architecture

Status: **built and checked at the repository level only**. The web bundle builds for staging and the
focused tests pass. The app has **not** been compiled with Xcode or Gradle, **not** run on a
simulator, emulator or device, and **not** submitted to any store. Nothing here is a readiness claim.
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
   `Loohar`), cloned from the Restaurant app's generated Capacitor project with identifiers renamed. Same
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

## 5. Verified (repository level)

- `node --test scripts/customer-app-test.mjs`: 17 of 17 pass. Covers the route boundary (customer pages
  allowed; admin, restaurant, POS, driver, kitchen, operator marketing and sign-up pages refused),
  bundle id in Capacitor, Gradle, MainActivity and every Xcode build configuration, minimal permissions,
  no production host anywhere in the project, the build script's staging-only rule, tokens moving to the
  keystore and never to WebView storage, no card fields in checkout, and customer-only sign-up.
- `node --test scripts/native-app-update-test.mjs`: 14 of 14 pass (existing, unaffected).
- `vite build` of the web bundle with `VITE_NATIVE_APP=customer` and the staging URLs succeeds; the output
  contains `loohar-api-staging.onrender.com` and **no** `loohar-api.onrender.com`.
- `npm --workspace apps/web run lint`: clean.

## 6. Not verified

- No Xcode, Gradle, simulator, emulator or device run. `cap sync` for this app was not run.
- The Stripe Payment Element inside the iOS WKWebView / Android WebView, including 3-D Secure
  redirects, is untested. Stripe.js is loaded from `js.stripe.com` at run time, so card entry needs the
  network (correct for cards) but it is unproven in these WebViews.
- The new sign-up screen has no browser or UI test; it is covered by source checks only.
- A signed-in customer session, order history and tracking inside the app have not been exercised
  against staging.
- Apple Pay / Google Pay, push notifications, deep links and universal links do not exist.
- Icons and splash are the Capacitor defaults copied from the other apps (placeholder).
- Update notices: the customer app is store-distributed, so it has no APK manifest and the in-app
  update check stays silent for it (unknown package).
- Cart and the signed-in user's name/email are held by the web layer as in the website; only the two
  tokens are in the keystore. Order tracking tokens travel in the URL, as on the web.

## 7. Decisions and blockers for the owner

1. **Store identity.** Display name `Loohar` is a placeholder (the operator apps are "Loohar POS" etc.).
   Confirm the consumer name, icon, and privacy and support URLs.
2. **Apple Developer and Google Play accounts**, signing team, upload keystore; app records for
   `com.loohar.customer`. Owner steps, as in NATIVE_APPS.md section 9.
3. **Production.** `ALLOW_NATIVE_APP_ORIGINS=true` is not set on the production API, and the build script
   refuses production for this app until `LOOHAR_ALLOW_PRODUCTION_CUSTOMER_APP=true`. Both are owner
   decisions at release.
4. **Guest checkout in a consumer app.** The API allows guest orders with an emailed/tracked token.
   Decide whether the store build keeps guest checkout, and whether app-store rules (account deletion,
   Sign in with Apple if other social logins are ever added) need an in-app account deletion flow. No
   deletion endpoint exists today.
5. **Tenant visibility.** `/discover` lists whatever the public API lists. Confirm that is the intended
   consumer catalogue for a store listing.
6. **Digital wallets** (Apple Pay needs merchant-domain setup per connected account) are out of scope until
   decided.
