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
            path: "Sources/DarwinHandsCore"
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
