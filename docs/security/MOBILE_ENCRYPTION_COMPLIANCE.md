# Mobile encryption and export compliance

Applies to: Loohar POS (`com.loohar.pos`), Loohar Restaurant (`com.loohar.restaurant`), Loohar Driver (`com.loohar.driver`), iOS 1.0 build 243, commit `e4c5e0d`.
Reviewed: 2026-12-03. Reviewer: Loohar engineering. This is an engineering assessment, not legal advice; the owner makes the final legal declaration.

## Decision

App Store Connect option for all three apps: **4. None of the algorithms mentioned above.**
`ITSAppUsesNonExemptEncryption = false` is set in each app's `Info.plist` for future builds.

## Evidence

Method: inspected the three build-243 archives (binaries, linked libraries, embedded frameworks, bundled JavaScript) and the native and web source and dependencies.

| Area | Finding |
|---|---|
| Embedded frameworks | Only `Capacitor.framework` and `Cordova.framework`. No OpenSSL, libsodium, CryptoSwift or other crypto framework. |
| Linked libraries | Only Apple system libraries plus the two frameworks above. |
| Transport | HTTPS through Apple `NSURLSession` and WKWebView (TLS). No `NSAppTransportSecurity` exceptions. No non-local `http://` references in the bundle. No custom TLS stack and no certificate pinning code. |
| Credential storage | `@aparajita/capacitor-secure-storage` 8.0.0 on `KeychainSwift`. Imports only `SecItemAdd`, `SecItemCopyMatching`, `SecItemDelete`: Apple Keychain. It does not implement encryption itself. |
| Hashing in native code | Capacitor `AppUUID.swift` calls `CC_SHA256` from Apple CommonCrypto, to derive an identifier. Apple-provided, not authentication or data protection. |
| JavaScript bundles | Only `crypto.randomUUID()` (idempotency and line keys) and `TextEncoder`. Both are WKWebView platform APIs. No bundled crypto library, no `crypto.subtle`, no HMAC, JWT, AES, RSA or custom cipher. |
| Web dependencies | `qrcode`, `socket.io-client`, `react`, `lucide-react`, Capacitor. None implements encryption; `socket.io-client` uses the platform WebSocket over TLS. |
| App-level encryption | None: no encrypt or decrypt of stored files, databases or payloads in the apps. |

## Client versus server

Server-side cryptography (not in the apps, not part of this declaration): bcrypt password hashing and JWT signing (`jsonwebtoken`) in the API, plus MFA and token handling in the API (not individually audited for this review). These run on Render and never ship in the mobile binaries.

## Why option 4

The apps use only Apple's built-in encryption (TLS and Keychain) and Apple CommonCrypto, and carry no proprietary or additional standard algorithms of their own. That is what option 4 describes. Using only the operating system's encryption, including HTTPS, falls under the exemption, so no export compliance documentation is uploaded.

## Remaining obligations

- Answer the App Store Connect prompt for each of the three builds with option 4. The owner makes this legal declaration.
- Build 243 was uploaded without the key, so Apple will ask once for it. The plist key applies to builds made after this change; no rebuild or upload was done for it.
- Re-run this review before any release that adds cryptography, such as end-to-end encryption, a crypto library, a pinned or custom TLS stack, or encrypted local storage.
- The Android apps and the Customer app need the same review. Google Play has no equivalent question, but US export rules apply the same way.
- Some countries (for example France) have their own encryption rules for distribution. Counsel should confirm before distribution beyond the US.
- Not verified: Apple's own acceptance of the answer. Apple's wording can change.
