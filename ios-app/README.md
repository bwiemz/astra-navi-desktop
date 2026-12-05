# Astra Station for iOS

Two ways to use Astra Station from an iPhone or iPad on your home network:

1. **Installable PWA (Zero App Store / Zero Xcode Required):**
   - Open the paired Astra Station HTTPS URL in iOS Safari (`Add to Home Screen`).
   - Served with `/manifest.webmanifest`, `/apple-touch-icon.png`, iOS standalone meta tags, safe-area inset styling, and a pass-through Service Worker (`/sw.js`) that never caches credentials or API responses.

2. **Thin Native SwiftUI Wrapper (`ios-app/Sources/`):** a Swift package of two targets.

   **`AstraStationCore`** (`Sources/AstraStationCore/`) is everything that talks to the Station without a screen. It uses Foundation, Security and CryptoKit only, so it also builds on macOS, where its tests run:
   - `StationPin.swift`, `PinnedSessionDelegate.swift` — the pin is the full 64-hex SHA-256 of the Station's leaf certificate, stored at pairing. A connection is trusted only when the certificate it presents has that fingerprint; anything else is cancelled, with no fall-back to the system's trust, and redirects are not followed.
   - `StationCredentials.swift`, `StationCredentialStore.swift`, `SecretStore.swift` — what a request to the Station needs: its `https` address on the local network, the pin, this device's token, and a signed-in session. The device token is kept in the Keychain (this device only, readable while unlocked); the session is held in memory only and is gone when the app closes. Nothing here signs in: the password is typed on the Station page and never reaches native code.
   - `StationPageBridge.swift` — the script put into the Station page in the web view. When the page signs in it hands the app the session and the device token, and when the session ends it says so. That is how the outbox comes by a session: the same one the page uses, never a second sign-in (the Station keeps one session a device).
   - `StationRequests.swift` — the requests the outbox makes (`POST /say`, `POST /api/command`, with `Authorization: Bearer <device token>` and `X-Session`), and the pinned `URLSession` they go through.
   - `OfflineOutboxQueue.swift` — Bounded offline queue (up to 25 items), sent over the pinned session when the paired station can be reached and someone is signed in. With no pairing, no pin or no session it sends nothing and says why. An item the station refuses for good (a `4xx` other than `401`, `408`, `429` or a `403` naming what the device needs, or `501`) is dropped and the app says which and why; one it may take later (no answer, `408`, `429`, another `5xx`) waits for the next try. When the station says the session is over (`401` asking for a sign-in) the outbox asks once for a newer session, waiting a little longer each time for the page to hand one over, and tries that item once more; a second refusal, a `401` that says the device is not paired, or a `403` with a `need`, keeps the whole queue, with the reason shown. An item is removed only once the station has answered for it, so one whose answer was lost on the way is sent again on the next try and can arrive twice.

   **`AstraStation`** (`Sources/AstraStation/`) is the app itself (SwiftUI, WebKit, AVFoundation; iOS only), mirroring `phone-app/` (Android):
   - `AstraStationApp.swift` — App entry point with `LAContext` Face ID / Touch ID unlock gate before opening the paired station. Sends what is queued once the page has signed in.
   - `StationDiscovery.swift` — Local LAN discovery via `Network.NWBrowser` (`_astranavi._tcp.`) with private-network host guards.
   - `StationWebView.swift` — Non-persistent `WKWebsiteDataStore.nonPersistent()` web view, held to the same pin, that takes the page's hand-over only from the main frame of the paired Station's own origin.
   - Phone approvals of a mission step are answered on the Station page in the web view: what authorizes one is the paired device's token and a signed-in Station session (`POST /approve`). No approval token is signed on the phone or read by the Station.
   - `CameraBorrowBridge.swift` — Scoped, user-confirmed `AVCaptureSession` bridge for document scans and 2FA QR codes (`/api/camera/*`). Nothing on the desktop reaches it yet: the `borrow_phone_camera` tool has no camera transport and takes no picture.
   - `AstraAppIntents.swift` — Siri / Shortcuts / Action Button / Apple Watch AppIntents hooks. A command given while nobody is signed in is queued and waits until the app is opened and signed in.

## What is checked, and what is not

- **On every push (Linux):** `tests/iosOutboxProtocol.test.ts` plays the outbox's exact requests against a real Station started on loopback, and requires the Station's answers to be the ones written in `Tests/AstraStationCoreTests/Fixtures/station-outbox-protocol.json`. `tests/stationPageScript.test.ts` runs the bridge script inside the Station page. These prove the protocol the Swift is written to; they do not compile or run any Swift.
- **On a Mac in CI (`verify-ios-core`):** `swift build` and `swift test` build `AstraStationCore` and run its XCTests: the pin check, the request shapes, and the queue's keep/drop decisions, answered by a `URLProtocol` stub from the same fixture file.
- **Not checked by any test:** the app on a device or a simulator. The `verify-ios-app-build` job tries to compile the app target for the iOS simulator and is allowed to fail. The Keychain itself, the web view's bridge inside a real `WKWebView`, Face ID, discovery and the App Intents have only been read, never run.
- **Known limit:** the web view keeps no site data between launches, so the page may ask to be paired again each time the app starts. Not verified on a device.

## Building on macOS

The core builds and tests from the command line (Swift 5.9+, macOS 13+):

```bash
cd ios-app
swift build
swift test
```

Building the app itself requires Xcode 15+ on macOS:

```bash
cd ios-app
swift package resolve
open Package.swift
```

Select an iOS 16+ simulator or device target in Xcode and run.
