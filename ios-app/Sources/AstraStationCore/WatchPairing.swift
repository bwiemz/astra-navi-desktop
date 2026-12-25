import Foundation

/// What the phone tells its watch: which PC it is paired with now, and at times a sign-in there.
/// The keys and what the watch does about it are here, so both sides mean the same.
///
/// The address and the certificate fingerprint are public pairing metadata and may be kept in the
/// WatchConnectivity context. A device token or a session never is: those travel in a live message.
public struct WatchPairing: Sendable {
    public static let addressKey = "stationAddress"
    public static let pinKey = "stationPinSha256"

    private let address: String?
    private let pinHex: String?
    private let handOver: StationPageBridge.HandOver?

    /// Reads a context or message of the phone. What is not one of either says nothing.
    public init(_ said: [String: Any]) {
        address = said[Self.addressKey] as? String
        pinHex = said[Self.pinKey] as? String
        handOver = StationPageBridge.handOver(from: said)
    }

    /// The phone is paired with this PC.
    public static func context(address: StationAddress, pin: StationPin) -> [String: String]? {
        guard let text = address.url(path: "/")?.absoluteString else { return nil }
        return [addressKey: text, pinKey: pin.hex]
    }

    /// The phone is paired with none.
    public static let none = [addressKey: "", pinKey: ""]

    /// On the watch: takes the pairing over. When another PC has taken the place of the one before,
    /// or none has, the watch keeps no way in to that one and nothing that was meant for it. True
    /// then: what else it shows of that PC goes too.
    @discardableResult
    public func apply(to store: StationCredentialStore, outbox: OfflineOutboxQueue) async -> Bool {
        var isOver = false
        if let address, let pinHex {
            isOver = await store.follow(address: address, pinHex: pinHex)
            if isOver {
                await outbox.removeAll()
            } else if let pin = StationPin(pinHex) {
                await outbox.drop(notFor: pin)
            }
        }
        if let handOver {
            await store.take(handOver, from: pinHex.flatMap { StationPin($0) })
        }
        return isOver
    }
}
