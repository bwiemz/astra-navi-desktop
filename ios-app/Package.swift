// swift-tools-version: 5.9
import PackageDescription

// Two targets, because the app itself is UIKit and cannot be built or tested on a Mac:
//
// - `AstraStationCore`: what decides whether and how the phone talks to the Station (the
//   certificate pin, the requests, the sign-in session, the offline outbox). Foundation,
//   Security and CryptoKit only, so `swift build` and `swift test` run it on macOS (CI).
// - `AstraStation`: the SwiftUI app, its web view, discovery and Shortcuts. Its sources are
//   compiled for iOS only (`#if os(iOS)`); on macOS the target is empty.
let package = Package(
    name: "AstraStation",
    platforms: [
        .iOS(.v16),
        // Only so the core's tests can run on a Mac. The app is not a Mac app.
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "AstraStation",
            targets: ["AstraStation"]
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
        .testTarget(
            name: "AstraStationCoreTests",
            dependencies: ["AstraStationCore"],
            path: "Tests/AstraStationCoreTests",
            // Read from disk by path (also by tests/iosOutboxProtocol.test.ts), not bundled.
            exclude: ["Fixtures"]
        ),
    ]
)
