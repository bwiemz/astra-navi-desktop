#if os(iOS) && canImport(WidgetKit)
import AstraStation
import SwiftUI
import WidgetKit

/// XcodeGen WidgetKit extension entrypoint bundling Astra's interactive Home/Lock Screen widget,
/// honest local-first Live Activity (with watchOS 11 Smart Stack mirroring on iOS 18+), and
/// iOS 18 Control Center / Lock Screen controls. Kept outside `Sources/` so SwiftPM library
/// builds remain spotless.
@main
struct AstraStatusWidgetBundle: WidgetBundle {
    @WidgetBundleBuilder
    var body: some Widget {
        AstraStatusWidget()
        #if canImport(ActivityKit)
        if #available(iOSApplicationExtension 18.0, *) {
            AstraSmartStackLiveActivityWidget()
        } else if #available(iOSApplicationExtension 16.2, *) {
            AstraLiveActivityWidget()
        }
        #endif
        #if canImport(AppIntents)
        if #available(iOSApplicationExtension 18.0, *) {
            AstraQuickVoiceControl()
            AstraHandsOffPauseControl()
        }
        #endif
    }
}
#endif
