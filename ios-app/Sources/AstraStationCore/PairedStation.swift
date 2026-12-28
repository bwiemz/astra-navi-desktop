import Foundation

/// One pairing: which PC, and which of the pairings this phone has had (`pairingNumber`).
///
/// What is asked, said or answered is so under one pairing, and it may still be on its way when
/// that one ends. So it goes through this and not through the store: this signs in at that PC, and
/// only as long as that pairing lasts. Whoever waits for something asks `isCurrent` before it is
/// shown, kept or handed on.
public struct PairedStation: StationSessionSource {
    let number: Int
    /// The certificate of the PC. Nil when no PC is known yet.
    public let pin: StationPin?
    private let store: StationCredentialStore

    init(number: Int, pin: StationPin?, in store: StationCredentialStore) {
        self.number = number
        self.pin = pin
        self.store = store
    }

    /// False once another PC has taken its place, or none has.
    public var isCurrent: Bool {
        get async { await store.pairingNumber == number }
    }

    /// A later pairing than `other`. The number only ever goes up.
    public func isLater(than other: PairedStation) -> Bool {
        number > other.number
    }

    public func credentials() async -> StationCredentials? {
        await store.credentials(under: number)
    }

    public func renew(after rejected: StationCredentials) async -> StationCredentials? {
        await store.renew(after: rejected, under: number)
    }

    /// That PC opened a session for this phone.
    public func take(_ handOver: StationPageBridge.HandOver) async {
        await store.take(handOver, under: number)
    }
}
