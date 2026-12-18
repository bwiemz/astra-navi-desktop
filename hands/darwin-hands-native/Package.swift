// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "DarwinHands",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .executable(
            name: "darwin-hands",
            targets: ["DarwinHands"]
        ),
        .library(
            name: "DarwinHandsCore",
            targets: ["DarwinHandsCore"]
        ),
    ],
    targets: [
        .target(
            name: "DarwinHandsCore",
            path: "Sources/DarwinHandsCore",
            linkerSettings: [
                .linkedFramework("CoreAudio", .when(platforms: [.macOS])),
                .linkedFramework("AudioToolbox", .when(platforms: [.macOS])),
                .linkedFramework("AVFoundation", .when(platforms: [.macOS])),
                .linkedFramework("ApplicationServices", .when(platforms: [.macOS])),
                .linkedFramework("CoreGraphics", .when(platforms: [.macOS])),
                .linkedFramework("CoreVideo", .when(platforms: [.macOS])),
                .linkedFramework("IOSurface", .when(platforms: [.macOS])),
                .linkedFramework("ScreenCaptureKit", .when(platforms: [.macOS])),
            ]
        ),
        .executableTarget(
            name: "DarwinHands",
            dependencies: ["DarwinHandsCore"],
            path: "Sources/DarwinHands"
        ),
        .testTarget(
            name: "DarwinHandsTests",
            dependencies: ["DarwinHandsCore"],
            path: "Tests/DarwinHandsTests"
        ),
    ]
)
