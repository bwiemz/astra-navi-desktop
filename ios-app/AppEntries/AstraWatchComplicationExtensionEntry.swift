#if os(watchOS) && canImport(WidgetKit)
import AstraWatchStation
import SwiftUI
import WidgetKit

/// XcodeGen watchOS Smart Stack & Complication extension entrypoint.
@main
struct AstraWatchComplicationBundle: WidgetBundle {
    @WidgetBundleBuilder
    var body: some Widget {
        WatchComplicationWidget()
        #if canImport(ActivityKit)
        if #available(watchOSApplicationExtension 11.0, *) {
            WatchSmartStackMirroredActivityWidget()
        }
        #endif
    }
}
#endif
