# SUNMI and printer routing integration

Status: software layer built and unit tested; **no hardware has been tested**. Every compatibility statement below is **unverified until tested on the device**.

## 1. Current state in the repo (inspected)
- Printing today is browser printing: the web receipt page calls the API (`POST /api/restaurants/:id/orders/:orderId/print-kitchen-ticket | print-customer-receipt | print-guest-check | print-driver-slip`), which records an audit entry and returns a `printJob` with `provider: "browser_print"`, then the page calls `window.print()` (`apps/web/src/App.jsx`, `apps/api/src/routes/restaurant.js`). Reprints are flagged (`isReprint`, audit action `receipt.reprinted`).
- Settings: `RestaurantPrinterSettings` (kitchen and front-counter printer names, enabled flags, auto-print flags, `provider`, `settingsJson`). Printer targets offered are placeholders (`star_micronics_future`, `epson_future`, `thermal_printer_future`). No per-location or per-station routing exists.
- Native shell: `apps/mobile/pos` is Capacitor 8 with only the secure-storage plugin; no printer plugin. `docs/mobile/NATIVE_APPS.md` states printer integration is not verified. `docs/readiness/MOBILE_INVENTORY_AND_HARDWARE_MATRIX.md` lists SUNMI printer, external printers and the print queue as "not implemented", no physical certification.
- Offline data uses IndexedDB (`apps/web/src/apps/pos/offlineStorage.js`); the new durable queue store uses the same mechanism in a separate database.

## 2. What was built (not wired into live flows)
`apps/shared/printing/` (pure ES modules, no I/O unless a bridge is injected):
- `constants.js`: job states `QUEUED, PRINTING, RETRY_WAIT, PRINTED, FAILED, CANCELLED`; ticket kinds; printer statuses; feature flag `VITE_PRINTER_QUEUE_ENABLED` (default off; only "1"/"true" enables).
- `jobKey.js`: key = `orderId:kind:revision[@printerId]`; reprint keys `...#reprint-N`.
- `drivers.js`: PrinterDriver contract (`capabilities`, `getStatus()`, `print(job)`) and adapters `sunmi-inner`, `escpos-network`, `browser`, `mock`. The SUNMI and network adapters work over an injected bridge/transport that does not exist yet; they are adapters, not integrations.
- `routing.js`: receipt/guest/driver go to the receipt printer; kitchen tickets split per target printer by menu category and order type per station, default kitchen printer, fallback printer when a target is unavailable; per-location config.
- `storage.js`: async store interface, in-memory implementation (tests) and IndexedDB implementation (`loohar-print-queue-v1`).
- `queue.js`: persistent queue, per-printer strict ordering, exponential backoff (1s doubling, 30s cap), max attempts (default 5) then `FAILED` (audited, manager retry), permanent errors fail at once, duplicate prevention, explicit audited reprint (actor and reason required), restart recovery (jobs left `PRINTING` are re-queued and flagged `possiblyPrinted` so a person can check for a double ticket), reconnect resume by calling `processAll()`.
- Tests: `scripts/printer-queue-test.mjs` (`npm run test:printer-queue`), 17 tests.

Not done on purpose: no call sites in `App.jsx`, no schema change, no native plugin, no API change. Wiring should come later behind `VITE_PRINTER_QUEUE_ENABLED`.

Known design limits: `browser` driver cannot confirm paper came out (returns `unconfirmed`); crash during `PRINTING` can double print once (flagged, not prevented); job state lives per device, so two registers do not share a queue; no cross-device dedupe.

## 3. SUNMI research (web search and page fetches, 2026-12-07)
Official pages were partly JavaScript rendered, so some page bodies could not be read; statements below come from search result summaries plus what fetched pages returned. Re-verify each on the live portal before relying on it.

Sources consulted:
- SUNMI developer portal: https://developer.sunmi.com/en-US/ (lists a Cloud Open API section)
- Built-in Print Service: https://developer.sunmi.com/en-US/ability/print-service/ (page body not retrievable; a "Models Supported" section is reported to exist; **not read**)
- SUNMI Printing SDK Overview: https://docs.sunmi.com/en-US/cdixeghjk491/xdzceghjk502 (fetched: title and navigation only, updated 2026-06-24; body not read). Search summary reported an example dependency `com.sunmi:printerx:1.0.20` and "basically applicable to all SUNMI devices ... for some models APIs may not be supported since the system version is too old".
- SDK versions of devices with built-in printers: https://docs.sunmi.com/en-US/cdixeghjk491/xdifeghjk535 (changelog reported by search: QBao H1 in 1.0.19, X30TR in 1.0.20, V3 MIX in 1.0.21, D3 MINI in 1.0.22; **not read directly**)
- Get Started (InnerPrinterManager, SunmiPrinterService, async bind): https://docs.sunmi.com/en-US/cdixeghjk491/xmafeghjk535 (fetched: heading only, updated 2026-05-29; content from search summary)
- Cloud printer on web: https://developer.sunmi.com/docs/en-US/cdixeghjk491/xffieghjk579 and the docs.sunmi.com Cloud Printer section (Device-to-Cloud and Cloud-to-Cloud APIs; endpoints and auth **not read**)
- Legacy printer developer PDFs (AIDL `woyou.aidlservice.jiuiv5`, `IWoyouService`): https://file.cdn.sunmi.com/SUNMIDOCS/SunmiPrinter-Developer-Docs-1-1.pdf , https://cdn.sunmi.com/public/generalfile/mgt-document/841c6680d673447ba9c5d9b1e1131d01.pdf (not opened)
- Sample repo: https://github.com/shangmisunmi/SunmiPrinterDemo (fetched: uses `com.sunmi:printerlibrary:1.0.18`; README says it replaces earlier AIDL and suits any SUNMI device; no license file visible; BLE printing path mentioned)

Integration options found (all unverified on devices):
| Option | What it is | Notes |
|---|---|---|
| Built-in print service (InnerPrinter / SunmiPrinterService) | Android service on SUNMI OS devices with built-in printers; app binds asynchronously | Requires Android native code; a Capacitor plugin would be needed |
| `com.sunmi:printerlibrary` (1.0.13, 1.0.15, 1.0.18 seen) | Older Gradle wrapper over the same service | Check portal for current status |
| PrinterX SDK `com.sunmi:printerx` (1.0.20 seen in example) | Newer SDK, remote Maven dependency | Exact model coverage not confirmed |
| Legacy AIDL | Add AIDL files by device family; keep package names | Superseded per demo README |
| Cloud printer APIs | Device-to-Cloud, Cloud-to-Cloud for SUNMI cloud printers | Applies to cloud printer hardware, not the V2/T2 built-in printer |
| Generic ESC/POS | SUNMI docs mention an ESC/POS command set page | Needed for external network printers |

NOT confirmed (must be answered from official documents before building native code):
1. SDK license terms and redistribution rights (no license text found; the sample repo shows none). Owner/legal must read the SUNMI developer agreement.
2. Whether a Maven artifact can be used in a Play-distributed app without a SUNMI developer account, and its repository URL.
3. Supported model list per SDK version, and which of V2, V2s, V2 Pro, T2, T3, D3, V3 are supported by PrinterX vs printerlibrary.
4. Whether `printerlibrary` is deprecated in favor of PrinterX.
5. Minimum Sunmi OS / Android version, required manifest permissions or queries, and behavior on non-SUNMI devices (must fail safe).
6. Cloud printer API auth, rate limits, and cost.
7. Cash drawer kick support on each model.

No SDK binary was downloaded into the repo.

## 4. Physical-device acceptance test plan
Hardware needed (owner to supply; all must be real devices; nothing purchased by this work):
1. One SUNMI handheld or desktop POS with a built-in printer from the family the owner intends to sell (candidates to confirm with SUNMI/reseller: V2, V2s/V2 Pro, T2, T3, D3 class). Record exact model, Sunmi OS version, Android version, paper width.
2. A second SUNMI model if more than one is supported (separate run per model).
3. One external ESC/POS **network** thermal printer (80 mm), on the same LAN, TCP 9100 reachable. Record make and model.
4. One kitchen printer (network, may be the same make) placed at a station, to test receipt vs kitchen routing and fallback.
5. A non-SUNMI Android tablet or phone, and an iPhone, to prove the app fails safe with no SUNMI service.
6. A router where Wi-Fi can be switched off, to test offline recovery.
7. Spare thermal paper (58 mm and 80 mm).

Status of each result starts at "unverified until tested on the device".

| # | Test | Pass criteria | Result |
|---|---|---|---|
| 1 | SUNMI service binds on a clean boot | status READY reported, app does not crash | unverified |
| 2 | Print receipt, kitchen ticket, guest check, driver slip on SUNMI | all readable, correct totals, width correct, cut or feed correct | unverified |
| 3 | Out of paper and cover open | status reported; job waits, then prints after fix; no loss | unverified |
| 4 | Non-SUNMI device | no crash, clear "printer unavailable", falls back or fails visibly | unverified |
| 5 | Network ESC/POS receipt printer | prints; accented/long item names OK; QR readable | unverified |
| 6 | Printer unplugged mid-shift | job moves to retry then prints in order after reconnect; nothing printed twice | unverified |
| 7 | Kill app mid-print, relaunch | queued jobs resume; possibly-printed job flagged for staff | unverified |
| 8 | Duplicate tap on Send/Print 5 times | exactly one ticket per order revision | unverified |
| 9 | Reprint | extra ticket marked REPRINT; audit entry has actor and reason | unverified |
| 10 | Kitchen routing by category | drinks to bar printer, food to kitchen printer from one order | unverified |
| 11 | Kitchen routing by order type | delivery tickets go to the packing printer | unverified |
| 12 | Fallback | kitchen printer off: tickets go to fallback printer and are marked | unverified |
| 13 | 50 orders burst, then network drop | order preserved per printer; no gaps; FAILED jobs visible and retryable | unverified |
| 14 | Cash drawer kick (if drawer supplied) | opens only on cash tender | unverified |
| 15 | Battery, long run (4 h) | no memory growth or stuck queue | unverified |

## 5. Owner decisions needed
1. Which SUNMI models to support first and supply for testing.
2. Approve reading and accepting SUNMI developer/SDK license terms (legal) before any SDK is added.
3. SDK choice after license review: PrinterX vs printerlibrary vs cloud printers.
4. Whether external network printing is in scope (needs native socket plugin or local relay because browsers cannot open raw TCP).
5. Where routing configuration is stored (extend `settingsJson` vs new tables per location/station) and who may edit it.
6. Policy for `possiblyPrinted` jobs after restart (auto skip vs ask staff) and who may reprint.
7. Whether to enable `VITE_PRINTER_QUEUE_ENABLED` on staging after wiring.

## 6. Update: owner-approved direction, T3 PRO and V3 MIX (2026-12-07)
Approved architecture (owner, subject to production acceptance): external Ethernet receipt and kitchen printers are supported; SUNMI T3 PRO and V3 MIX are the candidate devices to evaluate. **No physical compatibility is claimed.**

### Candidate device findings
No page on sunmi.com itself was retrievable in this session; findings come from search results and third-party resellers, except where marked. Everything is **unverified until tested on the device** and must be re-checked on the official SUNMI product page or datasheet.

| Item | T3 PRO | V3 MIX |
|---|---|---|
| Form | 15.6 inch desktop Android terminal (reseller listings) | 10.1 inch Android tablet POS with built-in printer (SUNMI HK and CZ regional pages) |
| Built-in printer | **Conflicting.** Most reseller listings say the standard T3 PRO has none and the T3 PRO MAX has an 80 mm Seiko-class printer with cutter. Printer on T3 PRO: unconfirmed | Yes. Thermal, 58 mm or 80 mm option (CZ page); 70 mm/s, 80 mm roll (HK page) |
| OS | Android 13 / SUNMI OS 4.0 (resellers) | SUNMI OS 4.0 on Android 13 (HK page) |
| SoC / memory | Qualcomm QCM6490, 6 GB / 128 GB (resellers) | hexa-core Qualcomm, 4 GB / 32 GB (HK page) |
| Network | Gigabit Ethernet / RJ45 listed by resellers; Wi-Fi generation inconsistent | 4G, Wi-Fi, BT; variants differ (resellers) |
| NFC | listed by one reseller | NFC Type A/B, Mifare, FeliCa; the CZ page says SoftPOS payment apps are possible |
| Payments | **Unconfirmed** whether Stripe Terminal / Tap to Pay on Android is supported on either (needs Stripe's supported-device list and a test; do not assume) | same |
| Printer SDK | Same SUNMI built-in print service family, if the unit has a printer. Exact SDK/version for this model: unconfirmed | same; changelog snippets mention V3 MIX added in a PrinterX SDK version (1.0.21 per search summary), not read from the page |

Sources: https://sunmi.com.hk/eng/products/sunmi-v3-mix/ , https://www.sunmi.cz/en/v3-mix.html , https://www.orderpin.co/hardware/sunmi-v3-mix/ , https://www.orderpin.co/hardware/sunmi-t3/ , https://blog.rospertech.com/sunmi-t3-pro-specs-guide-2026/ , https://allstarterminals.com/products/sunmi-t3-pro-high-performance-pos-system , https://docs.sunmi.com/en-US/cdixeghjk491/xdifeghjk535 (SDK versions, body not read). Resellers are not authoritative.

Still not confirmed from official SUNMI sources: printer on T3 PRO vs T3 PRO MAX; PrinterX supported-model list and minimum OS; SDK licence and redistribution; Stripe/other payment-processor certification for T3 PRO and V3 MIX; Ethernet behaviour with Capacitor WebView (should work as ordinary network, but unverified).

### What the owner must supply (no SUNMI binary is in this repo)
The SUNMI plugin is written against `SunmiPrinterBackend` (`apps/mobile/pos/android/app/src/main/java/com/loohar/pos/printing/`). Until `SunmiPrinterBackendImpl` exists it reports `UNAVAILABLE` and never prints. After the licence is confirmed redistributable, supply **one** of:
1. The official AIDL file `IWoyouService.aidl` (package `woyou.aidlservice.jiuiv5`, file path `app/src/main/aidl/woyou/aidlservice/jiuiv5/IWoyouService.aidl`, plus `ICallback.aidl`), and a `SunmiPrinterBackendImpl(Context)` that binds action `woyou.aidlservice.jiuiv5.IWoyouService` in package `woyou.aidlservice.jiuiv5` and forwards `status()` and `printBytes(byte[])` (`sendRAWData`).
2. Or the official Maven dependency chosen after licence review (`com.sunmi:printerx` or `com.sunmi:printerlibrary`; versions seen: 1.0.20 and 1.0.18) added to `apps/mobile/pos/android/app/build.gradle`, with the same `SunmiPrinterBackendImpl`.
Do not commit SUNMI binaries unless the licence allows redistribution.

### Device-specific acceptance plan (T3 PRO and V3 MIX)
Run the generic table in section 4 on each device with these additions. Record exact model code, SUNMI OS and Android versions, printer width, and whether a printer is fitted.
| # | Test | Applies | Pass criteria | Result |
|---|---|---|---|---|
| D1 | Identify the exact T3 PRO variant (with or without printer) | T3 PRO | Written down from the device label and About screen | unverified |
| D2 | Built-in printer via SUNMI service, all four ticket kinds | V3 MIX, T3 PRO if fitted | Correct width (58 vs 80 mm), cut/feed, accents replaced by "?" not garbage | unverified |
| D3 | Ethernet printer over wired LAN from the device on RJ45 and on Wi-Fi | T3 PRO, V3 MIX (Wi-Fi) | prints on TCP 9100; unplug cable mid job gives UNCERTAIN, not a silent retry | unverified |
| D4 | Kitchen printer routing by category and order type | both | as plan tests 10 to 12 | unverified |
| D5 | Power loss and app kill during a print | both | job shows UNCERTAIN after restart; only a manager can resolve; no automatic reprint | unverified |
| D6 | Two registers, one kitchen printer | both | needs server coordination (design only today); until then document one print host per printer | unverified |
| D7 | Card payment on the device | both | per owner's chosen processor; confirm device is on its supported list first | unverified |
| D8 | Plugin safety | both | non-private IPs rejected; oversize job rejected; timeouts honoured (3 s connect, 5 s write by default) | unverified |
| D9 | Flag off | both | with `VITE_PRINTER_QUEUE_ENABLED` unset the app behaves exactly as before (browser print) | unverified |

## 7. Implementation status (see report for commit ids)
- Implemented and unit tested (pure JS): queue, UNCERTAIN state and authorized reprint, routing, dispatch, ESC/POS encoder, coordination functions.
- Compiled: the POS Android app, including the two printing plugins and `MainActivity`, builds as an unsigned debug APK (`assembleDebug`, offline, JDK 21, Android SDK 36; the APK's dex contains both plugin classes). Command: `cd apps/mobile/pos/android && JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home ANDROID_HOME=/opt/homebrew/share/android-commandlinetools ./gradlew --offline :app:assembleDebug`. Compiling is not testing: the plugins have never run on a device or against a printer. The build needed the generated `capacitor-cordova-android-plugins` module (gitignored, normally created by `cap sync`); a minimal stand-in was used and removed, and `cap sync` was not run.
- Integrated: `RestaurantReceiptPreviewPage` print path, behind `VITE_PRINTER_QUEUE_ENABLED` (default off), needs `settingsJson.printing` configured; otherwise unchanged browser print.
- Not done: a settings screen for printers and routing, a UI for UNCERTAIN jobs (managers), iOS plugins (not applicable to SUNMI; Ethernet printing on iOS is not implemented), server endpoints for coordination.
