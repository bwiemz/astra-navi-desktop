# Astra Station for iOS & Apple Watch

Two ways to use Astra Station from an iPhone, iPad, or Apple Watch on your home network:

1. **Installable PWA (Zero App Store / Zero Xcode Required):**
   - Open the paired Astra Station HTTPS URL in iOS Safari (`Add to Home Screen`).
   - Served with `/manifest.webmanifest`, `/apple-touch-icon.png`, iOS standalone meta tags, safe-area inset styling, and a pass-through Service Worker (`/sw.js`) that never caches credentials or API responses.

2. **Native SwiftUI Package (`ios-app/Sources/`):** a Swift package of three targets:

   **`AstraStationCore`** (`Sources/AstraStationCore/`) is cross-platform companion logic (Foundation, Security, CryptoKit only), shared across iOS 16+, watchOS 9+, and macOS 13+ (for `swift test`):
   - `StationPin.swift`, `PinnedSessionDelegate.swift` — SHA-256 leaf-certificate pinning (full 64-hex DER digest). Rejects mismatches and redirects fail-closed with no fallback to system trust.
   - `StationCredentials.swift`, `StationCredentialStore.swift`, `SecretStore.swift` — private-LAN HTTPS address validation, Keychain-only device token (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`), in-memory-only sign-in session (`X-Session`).
   - `StationPageBridge.swift` — main-frame-only `WKWebView` sign-in session hand-over script.
   - `StationRequests.swift` — typed builders for `/say`, `/api/command`, `/api/companion/state`, `/api/companion/approve`, `/api/companion/ptt` (JSON & binary `audio/wav` with 2 MiB cap), `/api/phone/presence`, and `/api/sync/offline-turns` over `StationTransport.pinned`.
   - `OfflineOutboxQueue.swift` — disk-backed capped offline outbox supporting `.say`, `.command`, `.note`, deduplicated `.approval` decisions, and deduplicated `.offlineTurn` sync batches with renew-once `401` handling.
   - `CompanionModels.swift` — wire models (`CompanionState`, `ApprovalCard`, `AstraMood`, `OfflineTurnPayload`, non-secret App Group `CompanionWidgetSnapshot`).
   - `WatchApprovalClient.swift` — Station state polling (Bearer-only background-safe for widgets/complications; full approval cards with `X-Session`), one-tap Approve/Deny with client-side idempotency + offline outbox fallback, and offline turn sync (`POST /api/sync/offline-turns`).
   - `WatchPTTController.swift` — Push-to-Talk text & audio upload controller (`POST /api/companion/ptt`, `200 replied` / `202 accepted`, offline text fallback).
   - `WatchHapticEngine.swift` — maps Station alert kinds (`approval_waiting`, `mission_complete`, `urgent`, `acknowledged`) to watchOS `WKHapticType` patterns with Do-Not-Disturb & local quiet mode respect.
   - `PresenceClient.swift` — Home/Away presence reporter (`POST /api/phone/presence`, Bearer-only) with local SHA-256 Wi-Fi BSSID hashing (raw SSID/BSSID never transmitted) and duplicate suppression.
   - `ANCSGuideModel.swift` — canonical Apple Notification Center Service (ANCS) BLE UUIDs (`7905F431-B5CE-4E99-A40F-4B1E122D00D0`, Notification Source, Control Point, Data Source) matching desktop `src/core/ancs.ts`.

   **`AstraStation`** (`Sources/AstraStation/`, `#if os(iOS)`):
   - `AstraStationApp.swift` — Face ID / Touch ID unlock gate, Station WebView shell, companion tools menu, widget deep-link handling (`astrastation://`), WatchConnectivity relay (public pairing metadata in applicationContext; live session hand-over in-memory only via `sendMessage`).
   - `StationWebView.swift` — non-persistent `WKWebView` with SHA-256 TLS pinning, `WKUIDelegate` origin-scoped camera/microphone capture permissions for AR Desk Mode & PTT, and `ARDeskBridge`.
   - Phone and Watch approvals of a mission step (`POST /approve`, `POST /api/companion/approve`) are authorized by the paired device's token and a signed-in Station session. No approval token is signed on the phone or watch, or read by the Station.
   - `AstraStatusWidget.swift` — Home-Screen & Lock-Screen WidgetKit widget displaying Astra's mood-driven face and live status (`Approval waiting`, `Mission running`, `Thinking`, `Ready`, `Offline`).
   - `ARDeskBridge.swift` — native ARKit / RealityKit horizontal desk-plane placement sheet + origin-pinned JS bridge (`window.AstraNativeAR`).
   - `PresenceReporter.swift` — opt-in Wi-Fi (`NWPathMonitor` + SHA-256 hashed `NEHotspotNetwork` BSSID) and Bluetooth proximity presence reporter calling `POST /api/phone/presence`.
   - `ANCSCompanionView.swift` — CoreBluetooth ANCS peripheral scanner and 4-step iOS Settings pairing guide explaining iOS's third-party notification sandbox.
   - `StationDiscovery.swift`, `CameraBorrowBridge.swift`, `AstraAppIntents.swift` — Bonjour LAN discovery, scoped camera borrow, and Siri / Action Button AppIntents.

   **`AstraWatchStation`** (`Sources/AstraWatchStation/`, `#if os(watchOS)`):
   - `WatchStationView.swift` — Apple Watch SwiftUI Watch Station with Astra's mood face, one-tap Approve/Deny cards, Push-to-Talk voice & dictation controls, offline sync button, Watch Quiet toggle, and WatchConnectivity receiver.
   - `WatchMoodFaceView.swift` — vector Astra face matching desktop `STATION_STYLE` mood colors.
   - `WatchAudioBridge.swift` — 16 kHz mono 16-bit PCM WAV recorder (60s / 2 MiB cap) and `AVSpeechSynthesizer` reply output.
   - `WatchComplicationWidget.swift` — watchOS Smart Stack & Watch Face Complication widget (`.accessoryCircular`, `.accessoryRectangular`, `.accessoryInline`, `.accessoryCorner`).

## What Is Verified vs. What Requires macOS / Xcode

- **Verified on Linux (this environment — no `swift` compiler installed):**
  - `tests/iosOutboxProtocol.test.ts` replays `Fixtures/station-outbox-protocol.json` against a live loopback Station server over SHA-256-pinned TLS.
  - `ios-app/Tests/AstraStationCoreTests/verify-companion-protocol.mjs` verifies BOTH `Fixtures/station-outbox-protocol.json` (including `offlineSync`) and `Fixtures/watch-companion-protocol.json` (state poll Bearer-only & authenticated, one-tap approve/deny + 409 + 401, PTT text & binary WAV, Home/Away presence + BSSID SHA-256 hash vector, offline-turns sync + duplicate idempotency, haptic patterns, and ANCS UUID alignment with `src/core/ancs.ts`) against a live Station HTTPS server!
- **Requires macOS + Swift 5.9+ / Xcode 15+ (NOT compiled or run on Linux):**
  - `swift build` and `swift test` for `AstraStationCore` (`AstraStationCoreTests`, including `WatchCompanionClientTests.swift`).
  - Xcode compilation and simulator/device execution of iOS (`AstraStation`: WidgetKit, ARKit/RealityKit, `WKWebView`, `NEHotspotNetwork`, CoreBluetooth, Face ID) and watchOS (`AstraWatchStation`: `WatchKit` haptics, `AVAudioRecorder`, `WatchConnectivity`, Smart Stack complications).

## Building on macOS

```bash
cd ios-app
swift build
swift test
```

For the iOS and watchOS app targets, open `ios-app/Package.swift` in Xcode 15+ on macOS and select an iOS 16+ or watchOS 9+ simulator/device target.
