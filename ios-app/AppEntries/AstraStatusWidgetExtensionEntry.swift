#if os(iOS) && canImport(WidgetKit)
import AppIntents
import AstraStation
import SwiftUI
import WidgetKit

/// XcodeGen WidgetKit extension entrypoint bundling Astra's interactive Home/Lock Screen widget,
/// honest local-first Live Activity (with watchOS 11 Smart Stack mirroring on iOS 18+), and
/// iOS 18 Control Center / Lock Screen controls. Kept outside `Sources/` so SwiftPM library
/// builds remain spotless.
///
/// Both Live Activity widgets show the same attributes, so only one may be offered. The bundle
/// builder knows no `else`: the choice is made between two bundles.
@main
enum AstraWidgetExtensionMain {
    @MainActor
    static func main() {
        if #available(iOS 18.0, *) {
            AstraWidgetBundle.main()
        } else {
            AstraWidgetBundleBefore18.main()
        }
    }
}

@available(iOS 18.0, *)
struct AstraWidgetBundle: WidgetBundle {
    @WidgetBundleBuilder
    var body: some Widget {
        AstraStatusWidget()
        AstraSmartStackLiveActivityWidget()
        AstraQuickVoiceControl()
        AstraHandsOffPauseControl()
    }
}

struct AstraWidgetBundleBefore18: WidgetBundle {
    @WidgetBundleBuilder
    var body: some Widget {
        AstraStatusWidget()
        AstraLiveActivityWidget()
    }
}

@available(iOS 17.0, *)
struct AstraWidgetIntentsPackage: AppIntentsPackage {
    static var includedPackages: [any AppIntentsPackage.Type] {
        [AstraStationIntents.self]
    }
}
#endif
