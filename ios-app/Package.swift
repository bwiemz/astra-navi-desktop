// swift-tools-version: 5.9
import PackageDescription

// Three targets, because the UIKit/SwiftUI/WatchKit apps cannot be built or tested on macOS:
//
// - `AstraStationCore`: everything that talks to the Station without a screen (certificate
//   pin, requests, sign-in session, offline outbox, Watch approval/PTT/haptic/presence clients,
//   ANCS BLE constants). Foundation, Security and CryptoKit only, so `swift build` and
//   `swift test` run it on macOS (CI) and share it across iOS and watchOS.
// - `AstraStation`: the iOS SwiftUI app, WidgetKit status widget, ARKit Desk Mode bridge,
//   WebView camera/mic capture delegate, Home/Away presence reporter, ANCS guide, discovery
//   and Shortcuts. Compiled for iOS only (`#if os(iOS)`); empty on macOS/watchOS.
// - `AstraWatchStation`: the watchOS SwiftUI Watch Station app, WatchKit haptic & audio
//   bridges, and Smart Stack / Complication widget. Compiled for watchOS only (`#if os(watchOS)`).
let package = Package(
    name: "AstraStation",
    platforms: [
        .iOS(.v16),
        .watchOS(.v9),
        // Only so the core's tests can run on a Mac. The app is not a Mac app.
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "AstraStation",
            targets: ["AstraStation"]
        ),
        .library(
            name: "AstraWatchStation",
            targets: ["AstraWatchStation"]
        ),
        .library(
            name: "AstraStationCore",
            targets: ["AstraStationCore"]
        ),
    ],
    targets: [
        .target(
            name: "AstraStationCore",
            path: "Sources/AstraStationCore"
        ),
        .target(
            name: "AstraStation",
            dependencies: ["AstraStationCore"],
            path: "Sources/AstraStation"
        ),
        .target(
            name: "AstraWatchStation",
            dependencies: ["AstraStationCore"],
            path: "Sources/AstraWatchStation"
        ),
        .testTarget(
            name: "AstraStationCoreTests",
            dependencies: ["AstraStationCore"],
            path: "Tests/AstraStationCoreTests",
            // Read from disk by path (also by tests/iosOutboxProtocol.test.ts and the
            // companion protocol conformance verifier), not bundled.
            exclude: ["Fixtures", "verify-companion-protocol.mjs"]
        ),
    ]
)
