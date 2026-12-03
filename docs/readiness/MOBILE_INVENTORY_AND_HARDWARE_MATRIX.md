# Mobile application inventory and hardware matrix

Snapshot 2026-12-03. Nothing here has been uploaded to a store or tested on a physical device. Internal builds use staging only.

## Applications
| App | OS | Version / build | Identifier | Source | Signing | Upload | Testing | Store record | Link | Blockers |
|---|---|---|---|---|---|---|---|---|---|---|
| Loohar POS | iOS | 1.0.242 / 242 | com.loohar.pos | apps/mobile/pos | Apple Distribution via Xcode managed signing, Team BWRCD237A5; verified | Not uploaded: upload failed, no App Store Connect record | simulator UI certification (sign-in, 2FA, PIN, register home) | None found by upload test | none | create record |
| Loohar Restaurant | iOS | 1.0.242 / 242 | com.loohar.restaurant | apps/mobile/restaurant | same | Not uploaded | simulator launch and sign-in screen | None | none | create record |
| Loohar Driver | iOS | 1.0.242 / 242 | com.loohar.driver | apps/mobile/driver | same | Not uploaded | simulator launch and sign-in screen | None | none | create record |
| Loohar POS, Restaurant, Driver | Android | 1.0.236 / 236 (signed APK and AAB, staging) | com.loohar.pos / .restaurant / .driver | apps/mobile/*/android | release keystore outside repo; jarsigner verified | Not uploaded | emulator (login screen, POS release start) | not inspected: Play Console not yet reviewed | none | Play records, Play App Signing choice, internal testing |
| Loohar Customer | iOS, Android | none | none | does not exist; customer ordering is web only (/order/:slug, /customer) | n/a | n/a | n/a | none | n/a | design and build |

Shared facts: Capacitor 8 shells around the web build; secure storage plugin @aparajita/capacitor-secure-storage (Keychain and Keystore), POS session token kept in memory; Android permission INTERNET only. Gaps found: no PrivacyInfo.xcprivacy in any iOS project (likely required for App Store submission), no Info.plist usage strings (none needed today), iOS version numbers are set per build rather than automated, icon and launch image content not reviewed for final branding.

## Hardware compatibility matrix
No device has been tested. Software support is as follows.
| Capability | Software state | Physical certification |
|---|---|---|
| SUNMI integrated printer | no SDK integration | none |
| External and kitchen thermal printers | browser print (window.print) only; vendor options are placeholders | none |
| Print queue, retry, duplicate-print prevention | not implemented | none |
| Cash drawer | audit record only; never opens a drawer (NOT_CONFIGURED) | none |
| Barcode scanner | not implemented | none |
| Customer-facing display | not implemented | none |
| Handheld POS (web in Capacitor shell) | runs as the POS app | none |
| KDS | web screen with socket updates | none |
| Device registration | implemented (registration token, fingerprint hash, kiosk PIN) | none |
| Heartbeat and connectivity | passive last-seen only | none |
| Remote commands | not implemented | none |
| Stripe Terminal readers | implemented through Stripe API; simulated readers only in tests | manual acceptance doc exists, not performed |
| Tap to Pay / integrated card payment | not claimed | none |
Rows to be added per tested device: manufacturer, model, Android version, SDK version, peripherals, test date, tester, result.
