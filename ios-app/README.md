# Astra Station for iOS & Apple Watch

Two ways to use Astra Station from an iPhone, iPad, or Apple Watch on your home network or private mesh (Tailscale / WireGuard):

1. **Installable PWA (Zero App Store / Zero Xcode Required):**
   - Open the paired Astra Station HTTPS URL in iOS Safari (`Add to Home Screen`).
   - Served with `/manifest.webmanifest`, `/apple-touch-icon.png`, iOS standalone meta tags, safe-area inset styling, and a pass-through Service Worker (`/sw.js`) that never caches credentials or API responses.

2. **Native SwiftUI Package (`ios-app/Sources/`) & XcodeGen App Spec (`ios-app/project.yml`):**

   **`AstraStationCore`** (`Sources/AstraStationCore/`) is cross-platform companion logic (Foundation, Security, CryptoKit only — zero UIKit/SwiftUI/WebKit/AVFoundation/WidgetKit/ActivityKit/FoundationModels/AppIntents), shared across iOS 16+, watchOS 9+, and macOS 13+ (for `swift test`):
   - `StationPin.swift`, `PinnedSessionDelegate.swift` — SHA-256 leaf-certificate pinning (full 64-hex DER digest). Rejects mismatches and redirects fail-closed with no fallback to system trust.
   - `StationCredentials.swift`, `StationCredentialStore.swift`, `SecretStore.swift` — private-LAN / Tailscale / WireGuard HTTPS address validation, Keychain-only device token (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`), in-memory-only sign-in session (`X-Session`).
   - `StationPageBridge.swift` — main-frame-only `WKWebView` sign-in session hand-over script.
   - `StationRequests.swift` — typed builders for `/say`, `/api/command`, `/api/companion/state`, `/api/companion/approve`, `/api/companion/ptt` (JSON & binary `audio/wav` with 2 MiB cap), `/api/companion/dnd`, `/api/voice/stream`, `/api/phone/presence`, `/api/sync/offline-turns`, `/api/handoff/*`, and `/api/mission/inbox/*` over `StationTransport.pinned`.
   - `OfflineOutboxQueue.swift` — disk-backed capped offline outbox supporting `.say`, `.command`, `.note`, deduplicated `.approval` decisions, and deduplicated `.offlineTurn` sync batches with renew-once `401` handling.
   - `OfflineEdgeRouter.swift` — **3-tier iOS offline brain router** (`EdgeModelCatalog` with 100% Apache-2.0 / MIT `qwen3.5-0.8b`, `qwen3.5-2b`, `gemma-4-e2b`, explicitly rejecting `Qwen2.5-Omni-3B` & `Gemma 3n`), hardware RAM/thermal/battery tier selector (`>= 7.5 GB` / `>= 8 GB` RAM gate for Tier 2, Tier 0 outbox fallback on 6 GB iPhones), streaming SHA-256 weight verification, and deterministic `ContextWindowRollover` enforcing Apple `FoundationModels`'s 4,096-token context ceiling.
   - `AstraLiveActivityPolicy.swift` — pure-Foundation state machine enforcing honest local-first Live Activity scoping (`voiceCall`, `missionActive`, `dockedMonitoring`, and timestamped `snapshotSuspended` whenever backgrounded without an active `AVAudioSession`).
   - `WatchRelayProtocol.swift` — typed bidirectional WatchConnectivity proxy envelope (`WatchRelayRequest`: `status | ptt | approve | deny | decideRecovery | handoffClaim`, `WatchRelayResponse`), fail-closed `pcOnly` refusal, `<= 64 KiB` payload cap, secret-free log redaction, and pinned-TLS `WatchRelayExecutor`.
   - `CompanionModels.swift`, `WatchApprovalClient.swift`, `WatchPTTController.swift`, `WatchHapticEngine.swift`, `PresenceClient.swift`, `ANCSGuideModel.swift`, `HandoffContinuityClient.swift`, `HybridRecoveryClient.swift`, `BiometricStepUpPolicy.swift`, `PrivateMeshValidator.swift`, `VoiceStreamClient.swift`.

   **`AstraStation`** (`Sources/AstraStation/`, `#if os(iOS)`):
   - `AstraStationApp.swift` — Face ID / Touch ID unlock gate, Station WebView shell, companion tools menu, `scenePhase` honest Live Activity lifecycle sync, widget/voice deep-link handling (`astrastation://`, `astranavi://pair-mesh`), and upgraded bidirectional `PhoneWatchRelay` executing pinned-TLS Station requests on the Apple Watch's behalf via `session(_:didReceiveMessage:replyHandler:)`.
   - Phone and Watch approvals of a mission step (`POST /approve`, `POST /api/companion/approve`) are authorized by the paired device's token and a signed-in Station session. No approval token is signed on the phone or watch, or read by the Station.
   - `AppleFoundationModelEngine.swift` — Tier 1 iOS 26 Apple Intelligence `FoundationModels` wrapper (`#if canImport(FoundationModels)` + `@available(iOS 26.0, *)`) with automatic 4,096-token rollover on `.exceededContextWindowSize`, plus clean unavailable fallback on Xcode 16 / iOS 16–18 SDKs.
   - `EdgeMlxModelManager.swift` — Tier 2 `>= 8 GB` RAM (`>= 7_500_000_000` bytes) open-weight MLX manager with protocol-abstracted runtime backend (zero external SwiftPM dependencies in CI), streaming SHA-256 weight verification, automatic `unloadModel()` (`cacheLimit = 0`) on `UIApplication.didReceiveMemoryWarningNotification`, and `OfflineEdgeRouter` integration.
   - `AstraLiveActivityManager.swift` — honest local-first `ActivityKit` Live Activities (`#if canImport(ActivityKit)` + `@available(iOS 16.2, *)`) and iOS 18+ `AstraSmartStackLiveActivityWidget` with `.supplementalActivityFamilies([.small])` for watchOS 11 Smart Stack mirroring.
   - `AstraStatusWidget.swift` & `AstraAppIntents.swift` — interactive iOS 17+ WidgetKit `Button(intent:)` controls (`StartVoicePttIntent`, `QuickMissionStatusIntent`, `ToggleHandsOffPauseIntent` — strictly NEVER `pcOnly` approvals from Lock Screen) plus iOS 18 `ControlWidget` controls (`AstraQuickVoiceControl`, `AstraHandsOffPauseControl`).
   - `StationWebView.swift`, `OpusAudioEngine.swift`, `QrMeshScannerView.swift`, `PrivateMeshSetupView.swift`, `BiometricStepUpManager.swift`, `HandoffBannerView.swift`, `HybridRecoveryCardView.swift`, `ARDeskBridge.swift`, `PresenceReporter.swift`, `ANCSCompanionView.swift`, `StationDiscovery.swift`, `CameraBorrowBridge.swift`.

   **`AstraWatchStation`** (`Sources/AstraWatchStation/`, `#if os(watchOS)`):
   - `WatchStationView.swift` — Apple Watch SwiftUI Watch Station with Astra's mood face, one-tap Approve/Deny & Hybrid Recovery cards, Push-to-Talk voice/dictation, watchOS 11 Double Tap (`.handGestureShortcut(.primaryAction)` strictly disabled on `pcOnly` cards), and automatic bidirectional `WatchConnectivityBridge.sendRelayRequest(_:)` fallback when the Watch lacks direct Wi-Fi/Tailscale.
   - `WatchComplicationWidget.swift` — watchOS Smart Stack & Watch Face Complication widget (`.accessoryCircular`, `.accessoryRectangular`, `.accessoryInline`, `.accessoryCorner`) plus watchOS 11 Smart Stack mirrored Live Activity view (`WatchSmartStackLiveActivityView` and SDK-guarded `.supplementalActivityFamilies([.small])`).
   - `WatchMoodFaceView.swift`, `WatchAudioBridge.swift`.

   **XcodeGen App & Extension Entrypoints (`ios-app/AppEntries/`, `ios-app/Entitlements/`, `ios-app/project.yml`):**
   - Kept outside `Sources/` so SwiftPM `.library` builds (`swift build`, `swift test`, `xcodebuild -scheme AstraStation`) stay clean and never emit conflicting `@main` symbols.
   - `Entitlements/AstraStationApp.entitlements` declares `group.app.astranavi.station` and `com.apple.developer.kernel.increased-memory-limit` (for `>= 8 GB` Tier 2 MLX headroom).

## Building & Testing on macOS

### 1. SwiftPM Core Tests & Unsigned iOS Simulator Build (CI Gates)

```bash
cd ios-app
swift build
swift test
xcodebuild build -scheme AstraStation -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
```

### 2. Full iOS + WidgetKit + watchOS Xcode Project via XcodeGen

```bash
brew install xcodegen
cd ios-app
xcodegen generate
open AstraStation.xcodeproj
```

## Signing & Distribution Options

1. **TestFlight / Apple Developer Program (Recommended for Personal & Family Devices):**
   - Open `AstraStation.xcodeproj`, set `DEVELOPMENT_TEAM` to your Apple Developer Team ID across `AstraStationApp`, `AstraStatusWidgetExtension`, `AstraWatchApp`, and `AstraWatchWidgetExtension`.
   - Keep `group.app.astranavi.station` enabled on all targets and `com.apple.developer.kernel.increased-memory-limit` enabled on `AstraStationApp` (requires a paid Apple Developer profile for `increased-memory-limit` provisioning).
   - Archive (`Product -> Archive`) and upload to App Store Connect / Internal TestFlight for 90-day builds across your iPhone, iPad, and paired Apple Watch without cables.

2. **AltStore / SideStore (Free Personal Apple ID Sideloading — No Paid Developer Account):**
   - Generate `AstraStation.xcodeproj` with `xcodegen generate`, export an unsigned or ad-hoc `.ipa` of `AstraStationApp` (removing or disabling `AstraWatchApp` / `com.apple.developer.kernel.increased-memory-limit` if your free Apple ID hits the 3-App-ID or paid-entitlement limit).
   - Install via **AltStore** (Mac/Windows AltServer over Wi-Fi) or **SideStore** (on-device Wi-Fi/WireGuard refresh every 7 days).
   - Note: Free Apple ID signing profiles automatically rewrite App Group IDs to include your Team prefix and do not grant `com.apple.developer.kernel.increased-memory-limit`; Tier 1 (`FoundationModels` on iOS 26+) and Tier 0 (offline outbox) continue working with zero increased-memory entitlement, while Tier 2 MLX recommends `qwen3.5-0.8b` under free-profile memory caps.

## What Is Verified on Linux vs. macOS CI

- **Verified on Linux (no `swift` compiler installed locally):**
  - `tests/iosOutboxProtocol.test.ts` replays `Fixtures/station-outbox-protocol.json` against a live loopback Station server over SHA-256-pinned TLS.
  - `tests/phoneOutboxRefusals.test.ts` enforces Swift CI discipline (pure `AstraStationCore`, `#if os(iOS)` / `#if os(watchOS)`, SDK guards, `CodingKeys`, Keychain-only secrets, pinned TLS, Phase 4 voice/QR & Phase 5 C-4/C-5 invariants).
  - `ios-app/Tests/AstraStationCoreTests/verify-companion-protocol.mjs` verifies static contracts + live SHA-256 TLS-pinned Station conformance across all Companion & Phase 1–5 contracts.
- **Hard-Gated on macOS CI (`macos-latest` in `.github/workflows/ci.yml`):**
  - `verify-ios-core`: `swift build` + `swift test` (including `Phase5EdgePresenceTests.swift`).
  - `verify-ios-app-build`: `xcodebuild build -scheme AstraStation -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO`.
