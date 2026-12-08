#if os(watchOS)
import AstraWatchStation
import SwiftUI

/// XcodeGen watchOS App entrypoint hosting `WatchStationView` and activating
/// `WatchConnectivityBridge`. Kept outside `Sources/AstraWatchStation/` so SwiftPM's
/// `.library` product never contains an unconditional `@main`.
@main
struct AstraWatchAppEntry: App {
    init() {
        #if canImport(WatchConnectivity)
        WatchConnectivityBridge.shared.activate()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                WatchStationView()
            }
        }
    }
}
#endif
