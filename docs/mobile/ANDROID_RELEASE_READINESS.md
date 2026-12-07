# Android release readiness (POS, Restaurant, Driver)

Branch `loohar-android-release`, from `loohar-staging-rc-1` at `d9772ff`. Review date 2026-12-07.
Nothing was pushed, uploaded to Google Play, or run against production. No keystore, password or
`~/.loohar` content was read.

## 1. What was built in this review

One Gradle build, **POS only**, staging, **unsigned** (no signing material is available to this
session without reading secrets):

| Item | Result |
| --- | --- |
| Web bundle | `node scripts/build-native-apps.mjs --app pos --env staging` succeeded |
| Gradle | `./gradlew assembleRelease bundleRelease --no-daemon` with JDK 21 and SDK `/opt/homebrew/share/android-commandlinetools`: BUILD SUCCESSFUL in 15s |
| APK | `app-release-unsigned.apk`, 5,172,116 bytes, sha256 `4615d9a5...e9d6bf` (full: `4615d9a50e703eb3631cfeaed4ab5a05482171173cd418d5d2ea56a253d9e6bf`) |
| AAB | `app-release.aab`, 4,991,026 bytes, sha256 `9708d38be8fc57254c9e0ceed93c7be20a3d5872aacbbc9e028026809577619c`, `jarsigner -verify`: "jar is unsigned" |
| Identity | `aapt2 dump badging`: `com.loohar.pos`, versionCode 297, versionName 1.0.297, compileSdk/targetSdk 36 |
| Merged manifest | allowBackup=false, usesCleartextTraffic=false, networkSecurityConfig and dataExtractionRules present; permissions: INTERNET plus the app-signature-only `com.loohar.pos.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` added by AndroidX |
| Host scan | staging scan of the APK/AAB passed; the same APK scanned as `production` FAILED (negative control) |

**Not built:** Restaurant and Driver (identical project layout, differ only by id; covered by the static
guard but not compiled), any signed APK/AAB, any production build. The unsigned artifacts are not
installable or uploadable; they live under `apps/mobile/pos/android/app/build` (git-ignored).

Note: the build used `node_modules` symlinked from the rc1 worktree, so `cap sync` rewrote
`capacitor.settings.gradle` and `Package.swift` with relative paths into that worktree. Those two
generated changes were reverted and must never be committed. Real release builds should run from a
checkout with its own `node_modules`.

## 2. Findings and fixes

| # | Finding | Severity | Status |
| --- | --- | --- | --- |
| 1 | `android:allowBackup="true"` (template default): app data (WebView storage, cached restaurant data) could be restored from cloud backup | Medium | Fixed: `allowBackup=false`, `fullBackupContent=false`, `data_extraction_rules.xml` excludes cloud-backup and device-transfer |
| 2 | No `networkSecurityConfig`; cleartext relied on platform default | Low | Fixed: explicit `usesCleartextTraffic=false` and `network_security_config.xml` (cleartext off, system CAs only, no debug overrides, no user CAs) |
| 3 | `file_paths.xml` exposed the whole external storage (`<external-path path=".">`) through the FileProvider (not exported, but a broad grant) | Low | Fixed: cache-path only. No plugin in the apps shares external files |
| 4 | Nothing proved a staging build had no production host | High (release risk) | Fixed: `scripts/android-release-guard.mjs scan` plus tests; build script runs it on `www` and on every APK/AAB |
| 5 | A keystore path that did not exist silently produced an unsigned artifact | Medium | Fixed in `build-android-apps.mjs` (refuses) |
| 6 | Permissions: only INTERNET. No camera, location, storage, notifications | OK | Locked by guard allow-list |
| 7 | Exported components: only `MainActivity` (launcher). Merged manifest also has the AndroidX `ProfileInstallReceiver`, which is exported but protected by the system DUMP permission | OK | Documented |
| 8 | `webContentsDebuggingEnabled=false` in all three Capacitor configs; `server.url` not set | OK | Locked by guard |
| 9 | `minifyEnabled false` (no R8) | Info | The app is a WebView shell with a bundled web app; low value, some risk. Owner/engineering choice, not changed |
| 10 | The web bundle contains a public-site `navigator.geolocation` use (restaurant discovery page). Native apps declare no location permission, so it fails gracefully | Info | Do not declare location in Data safety unless a native location feature is added |

## 3. Identifiers and versions

| App | applicationId | namespace | capacitor appId |
| --- | --- | --- | --- |
| POS | com.loohar.pos | com.loohar.pos | com.loohar.pos |
| Restaurant | com.loohar.restaurant | same | same |
| Driver | com.loohar.driver | same | same |

`versionCode` = `git rev-list --count HEAD` (monotonic), `versionName` = `1.0.<count>`, passed through
`LOOHAR_VERSION_CODE` / `LOOHAR_VERSION_NAME` by `scripts/build-android-apps.mjs`. Previous owner build:
236. This branch is at 296 commits plus the guard commits, so the next build is above 236. Play requires
each upload to have a higher versionCode than any earlier upload for that app. Build from a full-history
checkout; a shallow clone would give a lower number and the script cannot detect that.

## 4. Signing

- Gradle reads `LOOHAR_ANDROID_KEYSTORE_PROPERTIES` (a properties file outside the repo, created by
  `scripts/android-keystore.mjs` in `~/.loohar/android`). No password appears in `build.gradle`;
  the guard fails if one is added, and fails if any `.jks/.keystore/.p12/keystore.properties` is tracked.
- Earlier owner-acceptance builds (v1.0.236) were signed by "Loohar release key", certificate SHA-256
  `7c4dac2c6a3a0745aa6776268d6a1e88e5a17d21fcd587f8864e28e77602df42` (from that build's `manifest.json`).
  A new signed build should show the same certificate; compare after signing.
- **Decision for the owner:** that key currently signs directly-distributed APKs. For Play, enrol in Play
  App Signing and decide whether this key becomes the *upload* key (script comments assume so) or a new
  upload key is generated. Once the app is published to an open track, the app-signing key is fixed
  (Play help: "Once you publish an app to an open track, its signing key is fixed").
  Changing it on a first release is allowed only before publishing and forces reinstall for existing
  internal/closed testers.
- Sideloaded v1.0.236 installs signed with the Loohar key can update to Play-delivered builds only if Play
  re-signs with the same key (by uploading that key to Play App Signing). Otherwise testers must uninstall.

## 5. Staging versus production endpoints

| Environment | API host | Where set |
| --- | --- | --- |
| staging | `loohar-api-staging.onrender.com` | `ENVIRONMENTS` in `scripts/build-native-apps.mjs` |
| production | `loohar-api.onrender.com` | same |

Guard: `node scripts/android-release-guard.mjs scan --env staging|production <dir|apk|aab>` lists every
`*.onrender.com` and `api.loohar.com` host in the artifact. It fails on any host that is not the
environment's own and on a missing own host. Tests (`npm run test:android-release-guard`) cover: staging
with production host, staging with `api.loohar.com`, production with staging host, no host, and the real
v1.0.236 staging POS APK (skipped if absent; it passes). The build script now runs the scan on the web
bundle before Gradle and on every artifact after.

Production prerequisite (unchanged, owner action): `ALLOW_NATIVE_APP_ORIGINS=true` on the production API
(`docs/mobile/NATIVE_APPS.md` section 4). Not touched here.

## 6. Google Play requirements (from official docs)

| Requirement | Source and finding | Status |
| --- | --- | --- |
| Target API level | developer.android.com/google/play/requirements/target-sdk: "Starting August 31 2026: New apps and app updates must target Android 16 (API level 36) or higher" (extension to Nov 1, 2026 on request). Apps target 36 (verified in the built merged manifest) | Verified |
| compile/min SDK | compileSdk 36, minSdk 24 (Android 7.0). Play sets no minimum minSdk requirement beyond target | Verified (config); minSdk policy not separately sourced |
| Data safety form | support.google.com/googleplay/android-developer/answer/10787469: required for apps on closed, open or production tracks; "apps exclusively active on [internal testing] do not need to complete the Data safety form"; privacy policy required to complete it; must state encryption in transit and deletion mechanism | Verified (doc); form not filled |
| Internal testing | support.google.com/googleplay/android-developer/answer/9845334: up to 100 testers per app, testers by email list, an app bundle is uploaded to the internal track, available within minutes, "might not be subject to standard Play policy or security reviews". Personal accounts created after 2023-11-13 have extra testing requirements before production (details in article 14151465, not fetched) | Verified (doc) |
| AAB | Play help (answer/9859348): apps created after Aug 2021 manage Android App Bundles; the build script's `--bundle` produces one | Verified (doc) |
| Play App Signing | enrolment is a Play Console step; not verifiable here | Unverified |

## 7. Checks table

| Check | Result |
| --- | --- |
| applicationId/namespace/capacitor id per app | Verified (guard, test, `aapt2 badging` for POS) |
| versionCode/versionName from build env | Verified (297 / 1.0.297 in POS APK) |
| Permissions (INTERNET only) | Verified, all three manifests (guard); merged manifest POS |
| allowBackup false, dataExtractionRules | Verified (source + POS merged manifest) |
| Cleartext off, network security config | Verified (source + POS merged manifest) |
| Exported components | Verified (source, POS merged manifest). Restaurant/Driver merged manifests not dumped |
| target/min SDK vs Play | Verified |
| Staging POS build has only staging host | Verified (scan of www, APK, AAB) |
| Production build has only production host | Unverified (no production build made; scan logic tested synthetically) |
| Restaurant and Driver compile | Unverified (not built) |
| Signed APK/AAB, certificate matches v1.0.236 | Unverified (no signing material used) |
| APK installs and launches on a device/emulator | Unverified (`npm run test:android-ui` not run; needs signed/debug APK and an emulator) |
| Privacy policy live at https://loohar.com/privacy with accurate content | Unverified (route exists in `apps/web/src/App.jsx`; page content and live URL not fetched or reviewed) |
| Play Console access, app records, Play App Signing | Unverified (owner) |
| `npm test` full suite | Not run (instructed) |

## 8. Exact commands

Run from a checkout with its own `node_modules` and full git history:

```
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export LOOHAR_ANDROID_KEYSTORE_PROPERTIES=$HOME/.loohar/android/keystore.properties   # path only

npm run android:guard                       # static checks on all three apps
npm run test:android-release-guard          # guard tests

# Signed APK + AAB for internal testing, one app at a time (the script builds apps sequentially)
node scripts/build-android-apps.mjs --app pos --env staging --release
node scripts/build-android-apps.mjs --app pos --env staging --bundle
# repeat with --app restaurant and --app driver

# Re-verify any artifact
node scripts/android-release-guard.mjs scan --env staging <file.apk> <file.aab>
$ANDROID_HOME/build-tools/36.0.0/apksigner verify --print-certs <file.apk>
```

Use `--env production` only after the owner approves a production internal-testing build and
`ALLOW_NATIVE_APP_ORIGINS=true` is set on the production API.

## 9. Owner decisions needed

1. Which backend the Play internal track should point at (staging recommended for testers; production
   build only with approval and the CORS flag).
2. Upload key: reuse the Loohar release key or create a new one; Play App Signing enrolment.
3. Play Console access and app records for the three package names; account type (personal accounts
   created after 2023-11-13 face extra pre-production testing rules).
4. Confirm the privacy policy URL and that its text matches the Data safety worksheet.
5. Whether to enable R8 minification (finding 9).

## 10. Update: signed staging builds (2026-12-07, owner-approved direction)

Signed with the existing Loohar release configuration through `scripts/build-android-apps.mjs`
(it reads the signing file itself; no secret was read, printed or copied). Every APK and AAB reports
certificate SHA-256 `7c4dac2c6a3a0745aa6776268d6a1e88e5a17d21fcd587f8864e28e77602df42`, identical to the
fingerprint recorded for the v1.0.236 builds. That confirms the same key; it does not by itself prove
who holds the Play account.

Location: `~/Documents/Loohar/Builds/android-staging-000d262/` (outside the repo) with `SHA256SUMS.txt`
and `manifest.json`. Built from `000d262` (POS, Restaurant, Driver; versionCode 298). Customer
(`com.loohar.customer`, versionCode 303) was built from a throwaway checkout of `loohar-customer-app`
(`7a3505f`) with the same manifest hardening and customer entries added to the android scripts there;
that was not merged, so the customer app needs the same hardening on its own branch.

Checks run: static guard, staging host scan of web bundle, APK and AAB (all passed), permission list
(INTERNET only), merged manifest, install and cold launch of all four signed release APKs on the
`loohar-cert` arm64 emulator (Android 16): all start, show their sign-in or discovery screen, and POS,
Restaurant and Driver show "Live API: Connected" (staging).

Not tested: sign-in, MFA, secure-storage write/read, offline cash sale, printing, push, the Play
install path, network isolation by traffic capture (only configuration and host scan), and the AABs
(built and signature-checked, not installed via bundletool).

Customer finding: "Use my location" in the discovery screen calls `navigator.geolocation`, but no
location permission is declared, so it cannot work in the app. Adding `ACCESS_COARSE_LOCATION` would
change the Data safety answers; owner decision.

R8: branch `loohar-android-r8-experiment` (`9bf8478`) enables `minifyEnabled true` with keep rules for
Capacitor, the secure-storage plugin and app classes. POS signed APK built (3,186,743 bytes), installs,
launches, shows Connected, no fatal log lines. It is NOT the default: authentication, secure storage,
offline sale and Restaurant/Driver minified builds were not regression-tested. Merge only after those pass.
