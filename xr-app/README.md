# `xr-app/` — Thin 2D Android XR Glimmer & Projected Companion HUD

Thin 2D glanceable companion HUD targeting **Samsung Galaxy XR** (headset spatial 2D panels) and **XREAL Aura** (Android XR Projected smart glasses), built with **Jetpack Compose for XR**, **Jetpack Compose Glimmer**, and **Jetpack Projected**.

## Architectural & Security Invariants
- **Zero 3D Engine**: strictly thin 2D HUD surfaces — subtle peripheral status pill, live captions/transcript card, and 1-tap safe approval card. No 3D avatar, Filament, or volumetric renderer runs on glasses.
- **Strict Alpha Isolation**: `androidx.xr.glimmer:glimmer:1.0.0-alpha24` and `androidx.xr.projected:projected:1.0.0-alpha16` live exclusively inside `xr-app/` behind `XrProjectedGlassesHost.kt`. The shared `station-client-core/` library has **zero** `androidx.xr.*` dependencies so `phone-app/` and `wear-app/` are completely insulated from alpha XR API churn.
- **Exact Pinned Google Maven Coordinates (Verified Dec 17, 2026)**:
  - `androidx.xr.runtime:runtime:1.0.0`
  - `androidx.xr.scenecore:scenecore:1.0.1`
  - `androidx.xr.arcore:arcore:1.0.0`
  - `androidx.xr.compose:compose:1.0.0-rc02`
  - `androidx.xr.projected:projected:1.0.0-alpha16`
  - `androidx.xr.glimmer:glimmer:1.0.0-alpha24`
- **Pre-Transmit TLS Pinning & KeyStore Parity**: delegates all network I/O and token storage to `station-client-core` (`PinnedTls`, `TokenVault` with `DEFAULT_XR_KEY_ALIAS`, `PrivateMeshValidator`, `StationWireHelper`).
- **Fail-Closed `pcOnly` High-Impact Refusal**: `XrApprovalGuard` refuses shell, file-write, credential, payment, and server-flagged `pcOnly` approvals on XR glasses before enabling any 1-tap or silent gaze+pinch approve affordance, matching Station's fail-closed `403 PC_ONLY_ACTION_REJECTED` enforcement.
- **OpenXR Gaze/Pinch Ambient Micro-Gesture Bus (`v8.1` Track 2)**: `XrStationClient.submitAmbientGesture()` + `XrApprovalGuard.evaluateAmbientGesture()` + `XrProjectedGlassesHost.createAmbientGestureEvent()` dispatch silent `gaze_dwell` (`>= 250 ms`), `hand_pinch`, `double_pinch`, `head_nod_dismiss` (plus reserved `emg_pinch` / `emg_flick` wrist-sEMG tags) over pinned TLS (`POST /api/continuity/gesture` & WS `ambient_gesture`) for `< 300 ms` silent HUD dismiss/snooze/safe-confirm with monotonic sequence anti-replay and zero `pcOnly` bypasses.

## Build & Verification Status
- Pure-Java core client (`XrStationClient.java`, `XrApprovalGuard.java`, and `station-client-core/`) compiles locally with JDK 17 (`javac --release 17 -Xlint:all -Werror`) against `android-35/android.jar`.
- Full Gradle/Kotlin Compose Glimmer APK assembly and live Android XR Emulator / physical Galaxy XR & XREAL Aura hardware HIL require Gradle + Android XR SDK system images.
