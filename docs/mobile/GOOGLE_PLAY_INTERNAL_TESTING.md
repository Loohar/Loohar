# Google Play internal testing: worksheet and checklist

Internal testing only. Never promote to closed, open or production from this checklist.
Facts about Play policy are from Play Console Help (see `ANDROID_RELEASE_READINESS.md` section 6).

## A. Data safety worksheet (inputs, for the owner to confirm)

Play states apps active only on the internal testing track do not need to complete the Data safety form,
but it is required before any closed/open/production track, so fill it in now from this draft.
Answers below come from reading the code and docs; items marked CONFIRM need a person who knows the
backend and policy text.

| Question | Draft answer | Basis |
| --- | --- | --- |
| Does the app collect or share required user data? | Yes, collects | App signs users in and sends orders to the Loohar API |
| Is all data encrypted in transit? | Yes | HTTPS only; cleartext disabled in manifest and network security config |
| Can users request data deletion? | CONFIRM | Needs a documented deletion route (support email or in-app). Not verified in the code |
| Privacy policy URL | `https://loohar.com/privacy` (CONFIRM live and accurate) | Route exists in the web app; not fetched |

Data types (collected = sent off the device; shared = given to a third party other than a service
provider acting for Loohar):

| Play category | Collected | Shared | Purpose | Notes |
| --- | --- | --- | --- | --- |
| Personal info: name, email, phone | Yes (staff, owner, driver accounts; customer name/phone on orders) | No (CONFIRM for any SMS/email vendors, these are usually processors) | App functionality, account management | Required for the service |
| Personal info: user IDs | Yes | No | App functionality | Account and device-session IDs |
| Financial info: purchase history / payment info | Purchase history: Yes (orders, totals, tips). Card numbers: CONFIRM, card entry is handled by the payment provider (Stripe) | Payment data goes to the payment provider: CONFIRM whether this counts as shared or processor | App functionality | POS cash and card; server computes amounts |
| App activity: in-app actions, orders | Yes | No | App functionality, analytics: CONFIRM none | |
| Location | No (no location permission; driver navigation opens the maps app by link) | No | n/a | Becomes Yes if native location is added |
| Photos/videos, files, contacts, audio, calendar, health | No | No | n/a | No such permissions or plugins |
| Device or other IDs | CONFIRM (device-session identifiers used by auth) | No | Security, fraud prevention | |
| App info and performance (crash logs) | CONFIRM (no crash SDK found in the apps, server logs only) | No | n/a | |

Security practices: data encrypted in transit yes; tokens stored in Android Keystore via
`@aparajita/capacitor-secure-storage`; backup disabled; deletion mechanism CONFIRM.
Ads: none found. No third-party analytics SDK found in the app dependencies (only the secure-storage plugin).

## B. Permissions justification (for the Play permissions review, if asked)

| Permission | Justification |
| --- | --- |
| `android.permission.INTERNET` | The apps call the Loohar API over HTTPS. This is a normal (non-dangerous) permission. No dangerous permissions are requested. |

## C. App content and listing inputs

- Privacy policy URL (required before Data safety can be completed).
- App category: Business (POS, Restaurant), Maps & Navigation or Business (Driver): owner choice.
- Contact email: support@loohar.com is configured for the product (CONFIRM it is the Play contact).
- Target audience: business users 18+; content rating questionnaire (owner).
- Test credentials and a note that accounts are staging if the build points at staging.
- Store screenshots from real builds (owner).

## D. Internal testing checklist

Before upload
- [ ] Owner decisions in `ANDROID_RELEASE_READINESS.md` section 9 made.
- [ ] `npm run android:guard` and `npm run test:android-release-guard` pass.
- [ ] Build with a full-history checkout; each app's versionCode is higher than any prior upload.
- [ ] Signed AAB per app built with `--bundle` (script verifies signature and host scan).
- [ ] Signed APK per app built with `--release`; `apksigner verify --print-certs` shows the expected certificate.
- [ ] `node scripts/android-release-guard.mjs scan --env <env>` run on each AAB/APK.
- [ ] `npm run test:android-ui -- --app all --env staging` passed on an emulator with the debug build (does not use release APK).

In Play Console (owner; not done by this review)
- [ ] App records created for `com.loohar.pos`, `com.loohar.restaurant`, `com.loohar.driver` (ids cannot change later).
- [ ] Play App Signing enrolled; upload key decided.
- [ ] Privacy policy URL entered; Data safety drafted from section A.
- [ ] Testers: email list or Google Group (internal track allows up to 100 testers per app).
- [ ] Create release on the Internal testing track only; upload the AAB; release notes; review and roll out.
- [ ] Share the opt-in link with testers; confirm install from Play and a sign-in against the intended API.
- [ ] Do not promote to closed/open/production. For a personal developer account, read Play's testing requirements before any production plan.

After rollout
- [ ] Each tester confirms: install, launch, sign-in, health indicator shows Connected, one real flow per app.
- [ ] Record versionCode, AAB sha256 and certificate fingerprint in the release notes.
