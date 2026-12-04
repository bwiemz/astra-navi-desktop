# Astra Station for iOS

Two ways to use Astra Station from an iPhone or iPad on your home network:

1. **Installable PWA (Zero App Store / Zero Xcode Required):**
   - Open the paired Astra Station HTTPS URL in iOS Safari (`Add to Home Screen`).
   - Served with `/manifest.webmanifest`, `/apple-touch-icon.png`, iOS standalone meta tags, safe-area inset styling, and a pass-through Service Worker (`/sw.js`) that never caches credentials or API responses.

2. **Thin Native SwiftUI Wrapper (`ios-app/Sources/`):**
   - Mirrors the security posture and R5 cross-device capabilities of `phone-app/` (Android):
     - `AstraStationApp.swift` — App entry point with `LAContext` Face ID / Touch ID unlock gate before opening the paired station.
     - `StationDiscovery.swift` — Local LAN discovery via `Network.NWBrowser` (`_astranavi._tcp.`) with private-network host guards.
     - `PinnedSessionDelegate.swift` — Strict 64-hex SHA-256 TLS leaf certificate pinning on every HTTPS request.
     - `StationWebView.swift` — Non-persistent `WKWebsiteDataStore.nonPersistent()` web view.
     - Phone approvals of a mission step are answered on the Station page in the web view: what authorizes one is the paired device's token and a signed-in Station session (`POST /approve`). No approval token is signed on the phone or read by the Station.
     - `CameraBorrowBridge.swift` — Scoped, user-confirmed `AVCaptureSession` bridge for document scans and 2FA QR codes (`/api/camera/*`). Nothing on the desktop reaches it yet: the `borrow_phone_camera` tool has no camera transport and takes no picture.
     - `OfflineOutboxQueue.swift` — Bounded offline queue (up to 25 items), sent when the paired station can be reached. An item the station refuses for good (a `4xx` other than `401`, `408`, `429` or a `403` naming what the device needs, or `501`) is dropped and the app says which and why; one it may take later (no answer, `408`, `429`, another `5xx`) waits for the next try, and so does the whole queue when the station turns the device away (`401`, or `403` with a `need`), with its reason shown. It cannot deliver to a real station yet: it sends over `URLSession.shared` rather than the pinned session, so the station's self-signed certificate is refused (the item waits), and it carries no Station sign-in session, which the station answers with `401`, so the items stay queued.
     - `AstraAppIntents.swift` — Siri / Shortcuts / Action Button / Apple Watch AppIntents hooks.

## Building on macOS

Building the native iOS app requires Xcode 15+ on macOS (not available on Linux/Windows CI runners):

```bash
cd ios-app
swift package resolve
open Package.swift
```

Select an iOS 16+ simulator or device target in Xcode and run.
