# Astra Station for iOS & Apple Watch

Two ways to use Astra Station from an iPhone, iPad, or Apple Watch on your home network or private mesh (Tailscale / WireGuard):

1. **Installable PWA (Zero App Store / Zero Xcode Required):**
   - Open the paired Astra Station HTTPS URL in iOS Safari (`Add to Home Screen`).
   - Served with `/manifest.webmanifest`, `/apple-touch-icon.png`, iOS standalone meta tags, safe-area inset styling, and a pass-through Service Worker (`/sw.js`) that never caches credentials or API responses.

2. **Native SwiftUI Package (`ios-app/Sources/`) & XcodeGen App Spec (`ios-app/project.yml`):**

   *Set-up:* on the PC open **Settings**, choose **Phone & devices** and press **Show a pairing code**, then scan it in the app. The app asks before it pairs, checks the PC's certificate against the code, and hands the one-time code in itself. Address and fingerprint can be typed in as well, with a button that tests the connection. The pairing is kept in the Keychain and survives a restart; you still sign in with your password each time.

   *Settings:* the Station page's own settings open the app's (**This phone**). Technical details are folded away there, and **Unpair this phone** removes the pairing, the waiting messages and what the widgets show from this phone and its watch. Pairing with another PC and **Forget this pairing** on the page do the same. What was said, answered or allowed for one PC is never sent to another, also when the pairing changes while it is on its way: it is dropped, on the phone and on the watch. Only a watch that has not heard of any PC yet, as in its first moments after a start, keeps the words you began by then for the PC it hears of.

   *Every message* you write on the phone or the watch, say to the watch or tell Siri gets a random number, and keeps it on every way and every try. The PC takes one number once: an answer that gets lost on the way never has her hear your words twice. What you say on the page on the iPhone has no number: when its answer gets lost, the page asks you to say it again. Siri needs the phone unlocked and says what became of the words: sent, waiting on the phone, refused, or not sent because the pairing ended.

   *Talking on the iPhone* happens on the PC's page inside the app. She stops listening, and stops speaking, when you leave the page, and she is quiet as soon as you talk. What you hear there is her answer to a quick command such as a timer. Every other answer is written in the conversation: the PC doesn't send its sound to a phone yet.

   *On the watch* her short answers are read aloud with the watch's own voice; **Read answers aloud** on the last page turns that off. It is quiet in Silent Mode, when you talk and when you leave the app.

   *Home and away* is off until switched on, and off again after pairing with another PC. The PC is then told **home** or **away**, when, whether Wi-Fi or Bluetooth showed it, and the phone's name; a report you send by hand also asks to count at once. Without a home Wi-Fi chosen, any Wi-Fi counts as home. With **This Wi-Fi is my home** the phone keeps a hash of that router and compares it itself: nothing about any router or Wi-Fi is sent, at home or elsewhere, and when iOS doesn't name the router nothing is sent at all. iOS names it only with the `wifi-info` entitlement and the exact location allowed, which the app asks for at that button. A PC that still gets a router's hash from another or an older app neither keeps it nor gives it out.

   *When the PC can't be reached* the app says so, says why, and tries again by itself after 5, 10, 20 and then every 30 seconds, and as soon as the network is back. Messages kept on the phone go out while the app is open, unlocked and somebody is signed in; after a restart that takes a new sign-in. It locks after 5 minutes in the background and is covered in the app switcher. Locking closes the settings and any question that is open; a message about something you wrote waits until the app is unlocked. Once a PC is paired, pairing another one and unpairing need the app unlocked.

   **`AstraStationCore`** (`Sources/AstraStationCore/`) is cross-platform companion logic (Foundation, Security, CryptoKit only — zero UIKit/SwiftUI/WebKit/AVFoundation/WidgetKit/ActivityKit/FoundationModels/AppIntents), shared across iOS 16+, watchOS 9+, and macOS 13+ (for `swift test`):
   - `StationPin.swift`, `PinnedSessionDelegate.swift` — SHA-256 leaf-certificate pinning (full 64-hex DER digest). Rejects mismatches and redirects fail-closed with no fallback to system trust.
   - `StationCredentials.swift`, `StationCredentialStore.swift`, `SecretStore.swift` — private-LAN / Tailscale / WireGuard HTTPS address validation, Keychain-only device token (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, in one item with the fingerprint of the PC that gave it, and given out for that PC only), in-memory-only sign-in session (`X-Session`).
   - `PairedStation.swift` — one pairing, by the number the credential store gives it. Whatever is sent, renewed or kept is asked of it, and it gives nothing once the pairing is over.
   - `WatchPairing.swift` — what the phone tells its watch about the pairing, and how the watch follows it: at once, before anybody signs in.
   - `StationPageBridge.swift` — main-frame-only `WKWebView` sign-in session hand-over script.
   - `StationCompanionBridge.swift` — puts the device token back into the paired Station's page at document start (that origin only), and lets the page open the app's settings.
   - `StationPairing.swift`, `StationReconnect.swift` — reads pairing codes (private addresses and full fingerprints only), hands a code in once over the pinned certificate, and says how long to wait before the next try.
   - `WatchQuestion.swift` — where a question may be answered: on the watch, on the phone when its command needs more than two watch pages or there is too much to read about it, or only at the PC.
   - `QuestionFacts.swift` — what the PC has checked about a question, read from its card. A card without all three answers has none, and the app says so.
   - `StationRequests.swift` — typed builders for `/say`, `/api/command`, `/api/companion/state`, `/api/companion/approve`, `/api/companion/ptt` (JSON & binary `audio/wav` with 2 MiB cap), `/api/companion/dnd`, `/api/voice/stream`, `/api/phone/presence`, `/api/sync/offline-turns`, `/api/handoff/*`, and `/api/mission/inbox/*` over `StationTransport.pinned`.
   - `OfflineOutboxQueue.swift` — disk-backed capped offline outbox supporting `.say`, `.command`, `.note`, deduplicated `.approval` decisions, and deduplicated `.offlineTurn` sync batches with renew-once `401` handling. Every item names the PC it is for and is dropped for any other.
   - `OfflineEdgeRouter.swift` — **3-tier iOS offline brain router** (`EdgeModelCatalog` with 100% Apache-2.0 / MIT `qwen3.5-0.8b`, `qwen3.5-2b`, `gemma-4-e2b`, explicitly rejecting `Qwen2.5-Omni-3B` & `Gemma 3n`), hardware RAM/thermal/battery tier selector (`>= 7.5 GB` / `>= 8 GB` RAM gate for Tier 2, Tier 0 outbox fallback on 6 GB iPhones), streaming SHA-256 weight verification, and deterministic `ContextWindowRollover` enforcing Apple `FoundationModels`'s 4,096-token context ceiling.
   - `AstraLiveActivityPolicy.swift` — pure-Foundation state machine enforcing honest local-first Live Activity scoping (`voiceCall`, `missionActive`, `dockedMonitoring`, and timestamped `snapshotSuspended` whenever backgrounded without an active `AVAudioSession`).
   - `WatchRelayProtocol.swift` — typed bidirectional WatchConnectivity proxy envelope (`WatchRelayRequest`: `status | ptt | approve | deny | decideRecovery | handoffClaim`, `WatchRelayResponse`), fail-closed `pcOnly` refusal, the fingerprint of the PC a request is for (the phone does nothing when it is paired with another one), `<= 64 KiB` payload cap, secret-free log redaction, and pinned-TLS `WatchRelayExecutor`.
   - `CompanionModels.swift`, `WatchApprovalClient.swift`, `WatchPTTController.swift`, `WatchHapticEngine.swift`, `PresenceClient.swift`, `ANCSGuideModel.swift`, `HandoffContinuityClient.swift`, `HybridRecoveryClient.swift`, `BiometricStepUpPolicy.swift`, `PrivateMeshValidator.swift`, `VoiceStreamClient.swift`.

   **`AstraStation`** (`Sources/AstraStation/`, `#if os(iOS)`):
   - `AstraStationApp.swift` — Face ID / Touch ID unlock gate, Station WebView shell (nothing is drawn over the page), `scenePhase` honest Live Activity lifecycle sync, widget/voice deep-link handling (`astrastation://`, `astranavi://pair-mesh`), and upgraded bidirectional `PhoneWatchRelay` executing pinned-TLS Station requests on the Apple Watch's behalf via `session(_:didReceiveMessage:replyHandler:)`.
   - Phone and Watch approvals of a mission step (`POST /approve`, `POST /api/companion/approve`) are authorized by the paired device's token and a signed-in Station session. No approval token is signed on the phone or watch, or read by the Station.
   - `AppleFoundationModelEngine.swift` — Tier 1 iOS 26 Apple Intelligence `FoundationModels` wrapper (`#if canImport(FoundationModels)` + `@available(iOS 26.0, *)`) with automatic 4,096-token rollover on `.exceededContextWindowSize`, plus clean unavailable fallback on Xcode 16 / iOS 16–18 SDKs.
   - `EdgeMlxModelManager.swift` — Tier 2 `>= 8 GB` RAM (`>= 7_500_000_000` bytes) open-weight MLX manager with protocol-abstracted runtime backend (zero external SwiftPM dependencies in CI), streaming SHA-256 weight verification, automatic `unloadModel()` (`cacheLimit = 0`) on `UIApplication.didReceiveMemoryWarningNotification`, and `OfflineEdgeRouter` integration.
   - `AstraLiveActivityManager.swift` — honest local-first `ActivityKit` Live Activities (`#if canImport(ActivityKit)` + `@available(iOS 16.2, *)`) and iOS 18+ `AstraSmartStackLiveActivityWidget` with `.supplementalActivityFamilies([.small])` for watchOS 11 Smart Stack mirroring.
   - `AstraStatusWidget.swift` & `AstraAppIntents.swift` — interactive iOS 17+ WidgetKit `Button(intent:)` controls (`StartVoicePttIntent`, `QuickMissionStatusIntent`, `ToggleHandsOffPauseIntent` — strictly NEVER `pcOnly` approvals from Lock Screen) plus iOS 18 `ControlWidget` controls (`AstraQuickVoiceControl`, `AstraHandsOffPauseControl`).
   - `StationSetupView.swift`, `StationPairingModel.swift`, `StationStateViews.swift`, `CompanionSettingsView.swift` — set-up, waiting, unreachable, locked and settings screens. `AstraTheme.swift` holds the shared colours, type and buttons for light and dark.
   - `StationWebView.swift`, `StationPageModel.swift`, `QrMeshScannerView.swift`, `PrivateMeshSetupView.swift`, `BiometricStepUpManager.swift`, `HandoffBannerView.swift`, `HybridRecoveryCardView.swift`, `ARDeskBridge.swift`, `PresenceReporter.swift`, `ANCSCompanionView.swift`, `StationDiscovery.swift`, `CameraBorrowBridge.swift`.
   - `OpusAudioEngine.swift` — records and plays for `VoiceStreamClient.swift` without a page. No screen uses the two yet.

   **`AstraWatchStation`** (`Sources/AstraWatchStation/`, `#if os(watchOS)`):
   - `WatchStationView.swift` — Apple Watch SwiftUI Watch Station with Astra's mood face, one page for each question with the whole command (**Don't allow** first, then **Allow once**), Push-to-Talk voice/dictation, watchOS 11 Double Tap (`.handGestureShortcut(.primaryAction)` only talks or goes on from the PC, and never answers a question), the result of an answer on the page it was given on, and automatic bidirectional `WatchConnectivityBridge.sendRelayRequest(_:)` fallback when the Watch lacks direct Wi-Fi/Tailscale.
   - `WatchComplicationWidget.swift` — watchOS Smart Stack & Watch Face Complication widget (`.accessoryCircular`, `.accessoryRectangular`, `.accessoryInline`, `.accessoryCorner`). The phone's Live Activity reaches the watchOS 11 Smart Stack by itself.
   - `WatchTheme.swift`, `WatchMoodFaceView.swift`, `WatchAudioBridge.swift`.

   **XcodeGen App & Extension Entrypoints (`ios-app/AppEntries/`, `ios-app/Entitlements/`, `ios-app/project.yml`):**
   - Kept outside `Sources/` so SwiftPM `.library` builds (`swift build`, `swift test`, `xcodebuild -scheme AstraStation`) stay clean and never emit conflicting `@main` symbols.
   - `Entitlements/AstraStationApp.entitlements` declares `group.app.astranavi.station`, `com.apple.developer.kernel.increased-memory-limit` (for `>= 8 GB` Tier 2 MLX headroom) and `com.apple.developer.networking.wifi-info` (so that the phone can tell its home router from others).

## Building & Testing on macOS

### 1. SwiftPM Core Tests & Unsigned iOS and watchOS Builds (CI Gates)

```bash
cd ios-app
swift build
swift test
xcodebuild build -scheme AstraStation -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
xcodebuild build -scheme AstraStation -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO
xcodebuild build -scheme AstraWatchStation -destination 'generic/platform=watchOS Simulator' CODE_SIGNING_ALLOWED=NO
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
   - Keep `group.app.astranavi.station` enabled on all targets, and `com.apple.developer.kernel.increased-memory-limit` and `com.apple.developer.networking.wifi-info` on `AstraStationApp` (both require a paid Apple Developer profile).
   - Archive (`Product -> Archive`) and upload to App Store Connect / Internal TestFlight for 90-day builds across your iPhone, iPad, and paired Apple Watch without cables.

2. **AltStore / SideStore (Free Personal Apple ID Sideloading — No Paid Developer Account):**
   - Generate `AstraStation.xcodeproj` with `xcodegen generate`, export an unsigned or ad-hoc `.ipa` of `AstraStationApp` (removing `com.apple.developer.kernel.increased-memory-limit` and `com.apple.developer.networking.wifi-info`, which a free Apple ID can't sign, and disabling `AstraWatchApp` if you hit the 3-App-ID limit).
   - Install via **AltStore** (Mac/Windows AltServer over Wi-Fi) or **SideStore** (on-device Wi-Fi/WireGuard refresh every 7 days).
   - Note: Free Apple ID signing profiles automatically rewrite App Group IDs to include your Team prefix and do not grant the two entitlements above. Without `wifi-info`, **This Wi-Fi is my home** can't read the router, so any Wi-Fi counts as home. Tier 1 (`FoundationModels` on iOS 26+) and Tier 0 (offline outbox) continue working with zero increased-memory entitlement, while Tier 2 MLX recommends `qwen3.5-0.8b` under free-profile memory caps.

## What Is Verified on Linux vs. macOS CI

- **Verified on Linux (no `swift` compiler installed locally):**
  - `tests/iosOutboxProtocol.test.ts` replays `Fixtures/station-outbox-protocol.json` against a live loopback Station server over SHA-256-pinned TLS.
  - `tests/phoneOutboxRefusals.test.ts` enforces Swift CI discipline (pure `AstraStationCore`, `#if os(iOS)` / `#if os(watchOS)`, SDK guards, `CodingKeys`, Keychain-only secrets, pinned TLS, Phase 4 voice/QR & Phase 5 C-4/C-5 invariants).
  - `tests/iosCompanionShell.test.ts` runs the scripts the app puts into the Station's page, holds the pairing codes against the desktop that makes them, and pins the entry points, build steps and what Double Tap may do.
  - `ios-app/Tests/AstraStationCoreTests/verify-companion-protocol.mjs` (also a CI step on Linux) verifies static contracts + live SHA-256 TLS-pinned Station conformance across all Companion & Phase 1–5 contracts.
- **Hard-Gated on macOS CI (`macos-latest` in `.github/workflows/ci.yml`):**
  - `verify-ios-core`: `swift build` + `swift test` (including `Phase5EdgePresenceTests.swift`).
  - `verify-ios-app-build`: the three unsigned `xcodebuild` builds above (the one for a real iPhone holds the camera and ARKit code) and a type-check of `AppEntries/`. Any delegate method that only nearly matches its protocol fails the job.
