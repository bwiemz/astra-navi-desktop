import Foundation

/// The one place the app keeps what it reaches the Station with, shared by the web view
/// (which is where the user pairs and signs in) and by everything native that sends: the
/// offline outbox, Shortcuts.
///
/// - The address and the certificate fingerprint come from pairing. They are not secrets.
/// - The device token is kept in the Keychain.
/// - The sign-in session is held in memory only, as the Station's page holds it: closing
///   the app ends it here, and the Station ends it after half an hour without use. Nothing
///   here can sign in by itself: the name and password are typed on the Station's page and
///   are never stored, so a new session only ever arrives from that page.
public actor StationCredentialStore: StationSessionSource {
    /// The Keychain item the device token is kept under.
    public static let deviceTokenName = "device-token"

    /// The app's own: backed by the Keychain.
    public static let shared = StationCredentialStore(secrets: KeychainSecretStore())

    private let secrets: any SecretStore
    private let backoff: Backoff
    private var address: StationAddress?
    private var pin: StationPin?
    private var session: String?

    public init(secrets: any SecretStore, backoff: Backoff = .standard) {
        self.secrets = secrets
        self.backoff = backoff
    }

    /// Says where the paired Station is and which certificate it must show, as stored at
    /// pairing. An address that is not a Station address, or a fingerprint that is not a
    /// whole one, leaves the phone unpaired as far as sending goes. A session belongs to
    /// one Station: it is dropped when either changes.
    public func setStation(address text: String, pinHex: String) {
        let newAddress = StationAddress(text)
        let newPin = StationPin(pinHex)
        if newAddress != address || newPin != pin {
            session = nil
        }
        address = newAddress
        pin = newPin
    }

    /// What the Station's page hands over when its user signs in or out (see
    /// `StationPageBridge`). A session is taken only together with the device token it was
    /// opened under; signing out drops the session and keeps the pairing.
    public func take(_ handOver: StationPageBridge.HandOver) {
        guard let newSession = handOver.session, let token = handOver.deviceToken else {
            session = nil
            return
        }
        guard StationSecretShape.isSession(newSession), StationSecretShape.isDeviceToken(token) else {
            session = nil
            return
        }
        guard keep(token) else {
            // Without the token the session is no use: stay signed out.
            session = nil
            return
        }
        session = newSession
    }

    /// The page is paired with `token`, before anybody has signed in. A session opened under
    /// another token is over.
    @discardableResult
    public func takeDeviceToken(_ token: String) -> Bool {
        guard StationSecretShape.isDeviceToken(token) else { return false }
        if secrets.read(Self.deviceTokenName) != token { session = nil }
        return keep(token)
    }

    /// A PC accepted this phone's pairing code and gave it `deviceToken`: from here on that
    /// is the paired PC. Whatever was kept for the one before it is replaced or dropped.
    /// False, and nothing changed, when a part is not what it should be.
    public func adopt(address newAddress: StationAddress, pin newPin: StationPin, deviceToken: String) -> Bool {
        guard StationSecretShape.isDeviceToken(deviceToken), keep(deviceToken) else { return false }
        address = newAddress
        pin = newPin
        session = nil
        return true
    }

    private func keep(_ token: String) -> Bool {
        if secrets.read(Self.deviceTokenName) == token { return true }
        return secrets.write(token, for: Self.deviceTokenName)
    }

    /// Forgets the pairing: the device token and whatever session there was.
    public func forget() {
        session = nil
        secrets.remove(Self.deviceTokenName)
    }

    public func credentials() -> StationCredentials? {
        guard let address, let pin, let token = secrets.read(Self.deviceTokenName) else {
            return nil
        }
        return StationCredentials(address: address, pin: pin, deviceToken: token, session: session)
    }

    /// The Station said `rejected.session` is over. That session is dropped at once, so
    /// nothing else sends with it. Then, for a few seconds at most (the backoff), this waits
    /// for the Station's page to hand over a new one: the person signing in again there is
    /// the only way one comes about.
    public func renew(after rejected: StationCredentials) async -> StationCredentials? {
        if session == rejected.session { session = nil }
        for delay in backoff.delays {
            if let fresh = newer(than: rejected) { return fresh }
            await backoff.sleep(delay)
        }
        return newer(than: rejected)
    }

    private func newer(than rejected: StationCredentials) -> StationCredentials? {
        guard let now = credentials(), let current = now.session, current != rejected.session else {
            return nil
        }
        return now
    }
}
