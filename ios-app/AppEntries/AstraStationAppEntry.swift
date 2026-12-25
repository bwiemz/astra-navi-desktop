#if os(iOS)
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
#endif
