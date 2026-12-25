#if os(iOS)
import AppIntents
import AstraStation
import SwiftUI

/// XcodeGen iOS app entrypoint. Kept outside `Sources/AstraStation/`, whose library is also
/// linked into the widget extension: that has an entrypoint of its own.
@main
enum AstraStationMain {
    @MainActor
    static func main() {
        AstraStationApp.main()
    }
}

@available(iOS 17.0, *)
struct AstraAppIntentsPackage: AppIntentsPackage {
    static var includedPackages: [any AppIntentsPackage.Type] {
        [AstraStationIntents.self]
    }
}
#endif
