import Foundation

/// The one place the app keeps what it reaches the Station with, shared by the web view
/// (which is where the user pairs and signs in) and by everything native that sends: the
/// offline outbox, Shortcuts.
///
/// - The address and the certificate fingerprint come from pairing. They are not secrets.
/// - The device token is kept in the Keychain, with the fingerprint of the PC that gave it. It
///   is given out for that PC only: the Keychain outlives everything else the app knows, even
///   the app being deleted, so a token may meet a PC it does not belong to.
/// - The sign-in session is held in memory only, as the Station's page holds it: closing
///   the app ends it here, and the Station ends it after half an hour without use. Nothing
///   here can sign in by itself: the name and password are typed on the Station's page and
///   are never stored, so a new session only ever arrives from that page.
public actor StationCredentialStore: StationSessionSource {
    /// The Keychain item the device token is kept under.
    public static let deviceTokenName = "device-token"
    /// The Keychain item that says whose the device token is: that PC's certificate
    /// fingerprint. Not a secret, but kept where the token is, so that neither is there alone.
    public static let tokenOwnerName = "device-token-pc"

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

    /// The phone said, to its watch, which PC it is paired with now; an empty address is none.
    /// What was kept for another PC is dropped in the same step, so a token that is handed
    /// over right after is safe. True when something was over: what else was kept for that PC
    /// has to go too.
    public func follow(address text: String, pinHex: String) -> Bool {
        setStation(address: text, pinHex: pinHex)
        let owner = secrets.read(Self.tokenOwnerName)
        let isAnotherPCs = owner != nil && pin != nil && owner != pin?.hex
        guard text.isEmpty || isAnotherPCs else { return false }
        forget()
        return true
    }

    /// The device token, if the PC with this certificate gave it.
    public static func deviceToken(for pin: StationPin, in secrets: any SecretStore) -> String? {
        guard secrets.read(tokenOwnerName) == pin.hex else { return nil }
        return secrets.read(deviceTokenName)
    }

    /// What the Station's page hands over when its user signs in or out (see
    /// `StationPageBridge`). A session is taken only together with the device token it was
    /// opened under; signing out drops the session and keeps the pairing.
    ///
    /// `giver` is the PC whose page said it. A page may still speak while another PC is being
    /// paired: what it says then is about a pairing that is over, and changes nothing.
    public func take(_ handOver: StationPageBridge.HandOver, from giver: StationPin? = nil) {
        guard giver == nil || giver == pin else { return }
        guard let newSession = handOver.session, let token = handOver.deviceToken else {
            session = nil
            return
        }
        guard StationSecretShape.isSession(newSession), StationSecretShape.isDeviceToken(token) else {
            session = nil
            return
        }
        guard keep(token, for: pin) else {
            // Without the token the session is no use: stay signed out.
            session = nil
            return
        }
        session = newSession
    }

    /// The page is paired with `token`, before anybody has signed in. A session opened under
    /// another token is over. `giver` as in `take`.
    @discardableResult
    public func takeDeviceToken(_ token: String, from giver: StationPin? = nil) -> Bool {
        guard StationSecretShape.isDeviceToken(token), giver == nil || giver == pin else { return false }
        if credentials()?.deviceToken != token { session = nil }
        return keep(token, for: pin)
    }

    /// A PC accepted this phone's pairing code and gave it `deviceToken`: from here on that
    /// is the paired PC. Whatever was kept for the one before it is replaced or dropped.
    /// False, and nothing changed, when a part is not what it should be.
    public func adopt(address newAddress: StationAddress, pin newPin: StationPin, deviceToken: String) -> Bool {
        guard StationSecretShape.isDeviceToken(deviceToken), keep(deviceToken, for: newPin) else { return false }
        address = newAddress
        pin = newPin
        session = nil
        return true
    }

    private func keep(_ token: String, for owner: StationPin?) -> Bool {
        guard let owner else { return false }
        if Self.deviceToken(for: owner, in: secrets) == token { return true }
        // No owner while it is changed: a token is never there beside another PC's name.
        guard secrets.remove(Self.tokenOwnerName) else { return false }
        return secrets.write(token, for: Self.deviceTokenName)
            && secrets.write(owner.hex, for: Self.tokenOwnerName)
    }

    /// Forgets the pairing: the device token and whatever session there was. `giver` as in
    /// `take`.
    public func forget(from giver: StationPin? = nil) {
        guard giver == nil || giver == pin else { return }
        session = nil
        secrets.remove(Self.deviceTokenName)
        secrets.remove(Self.tokenOwnerName)
    }

    public func credentials() -> StationCredentials? {
        guard let address, let pin, let token = Self.deviceToken(for: pin, in: secrets) else {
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
