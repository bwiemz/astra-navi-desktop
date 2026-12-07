import Foundation

/// Canonical Apple Notification Center Service (ANCS) BLE UUIDs and pairing instructions
/// matching desktop `src/core/ancs.ts`.
///
/// iOS sandboxes third-party apps from reading system notifications directly. Instead, iOS
/// natively exposes system notifications to paired Bluetooth LE peripherals that advertise
/// the ANCS service solicitation UUID (`7905F431-B5CE-4E99-A40F-4B1E122D00D0`) once the user
/// enables "Share System Notifications" in iOS Settings -> Bluetooth.
public enum ANCSProtocol {
    /// Primary ANCS Service & Solicitation UUID advertised by Astra Navi Desktop (`src/core/ancs.ts`).
    public static let serviceUUID = "7905F431-B5CE-4E99-A40F-4B1E122D00D0"
    /// Notification Source characteristic (notifiable).
    public static let notificationSourceUUID = "9FBF120D-6301-42D9-8C58-25E699A21DBD"
    /// Control Point characteristic (writable with response).
    public static let controlPointUUID = "69D1D8F3-45E1-49A8-9821-9BBDFDAAD9D9"
    /// Data Source characteristic (notifiable TLV stream).
    public static let dataSourceUUID = "22EAC6E9-24D6-4BB5-BE44-B36ACE7C7BFB"

    /// Guided setup steps shown in the iOS ANCS Companion Status screen.
    public struct PairingStep: Identifiable, Equatable, Sendable {
        public let id: Int
        public let title: String
        public let detail: String

        public init(id: Int, title: String, detail: String) {
            self.id = id
            self.title = title
            self.detail = detail
        }
    }

    public static let pairingSteps: [PairingStep] = [
        PairingStep(
            id: 1,
            title: "Enable Bluetooth ANCS on your PC",
            detail: "Open Astra Navi Desktop -> Settings -> Devices and turn on iOS Bluetooth Notification Forwarding (ANCS)."
        ),
        PairingStep(
            id: 2,
            title: "Pair your PC in iOS Bluetooth Settings",
            detail: "Open iPhone Settings -> Bluetooth, select your Astra Navi PC, and confirm the passkey."
        ),
        PairingStep(
            id: 3,
            title: "Turn on Share System Notifications",
            detail: "Tap the (i) info icon next to your paired PC in iOS Bluetooth Settings and enable \"Share System Notifications\"."
        ),
        PairingStep(
            id: 4,
            title: "DND & Game Mode stay in sync",
            detail: "Astra routes ANCS notifications through the exact same Do-Not-Disturb and Game Mode queue—holding them during a match and summarizing them when you're free."
        ),
    ]

    public static let privacyExplanation =
        "iOS prevents third-party apps from reading notifications from other apps. Pairing your PC over Apple's native Bluetooth ANCS protocol lets iOS forward notifications directly to your local PC over encrypted BLE—never through cloud servers."
}
