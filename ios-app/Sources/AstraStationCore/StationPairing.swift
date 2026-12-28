import Foundation

/// Why a scanned or opened pairing code was not used.
public enum StationPairingLinkError: Error, Equatable, Sendable {
    /// Not one of the PC's codes, or a part of it is missing.
    case notAPairingCode
    /// It names an address that is not on a home network or a private mesh.
    case addressNotPrivate
    /// A private-mesh code the strict validator refused, with its reason.
    case refused(String)

    /// What the person is told.
    public var words: String {
        switch self {
        case .notAPairingCode:
            return "That isn't a pairing code from Astra Navi. On your PC, open Settings, then Phone & devices, and choose Show a pairing code."
        case .addressNotPrivate:
            return "That code points outside your home network, so it isn't used."
        case let .refused(reason):
            return reason
        }
    }
}

/// What a pairing code from the PC holds: where it is, the certificate it must show, and
/// the code that pairs one phone, once, for a few minutes.
///
/// Two forms are read, both made by the desktop: `astranavi://station?at=&fp=&code=` (home
/// network, `buildPairingUri` in `src/core/qrCode.ts`) and `astranavi://pair-mesh?...`
/// (Tailscale or WireGuard, checked by `PrivateMeshValidator`). Reading one changes nothing:
/// the person is always asked first.
public struct StationPairingLink: Equatable, Identifiable, Sendable {
    public let address: StationAddress
    public let pin: StationPin
    /// Six digits, or another short-lived code. Never a device token.
    public let code: String
    /// Set only by a private-mesh code.
    public let mesh: PrivateMeshKind?

    public var id: String { "\(addressText) \(pin.hex) \(code)" }

    /// The address as it is stored and loaded.
    public var addressText: String {
        address.url(path: "/")?.absoluteString ?? ""
    }

    /// The first and last eight digits of the fingerprint, to compare with the PC.
    public var shortFingerprint: String {
        "\(pin.hex.prefix(8))\u{2026}\(pin.hex.suffix(8))".uppercased()
    }

    init(address: StationAddress, pin: StationPin, code: String, mesh: PrivateMeshKind?) {
        self.address = address
        self.pin = pin
        self.code = code
        self.mesh = mesh
    }

    public static func parse(_ raw: String) -> Result<StationPairingLink, StationPairingLinkError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 2048,
              let parts = URLComponents(string: trimmed),
              parts.scheme?.lowercased() == "astranavi"
        else {
            return .failure(.notAPairingCode)
        }
        switch parts.host?.lowercased() {
        case "station":
            return parseHome(parts)
        case "pair-mesh":
            return parseMesh(trimmed)
        default:
            return .failure(.notAPairingCode)
        }
    }

    private static func parseMesh(_ text: String) -> Result<StationPairingLink, StationPairingLinkError> {
        switch PrivateMeshValidator.parsePairMeshDeepLink(text) {
        case let .failure(error):
            return .failure(.refused(error.reason))
        case let .success(target):
            guard let address = StationAddress(target.normalizedAddr),
                  let pin = StationPin(target.certFingerprintSha256),
                  let code = target.token
            else {
                return .failure(.notAPairingCode)
            }
            return .success(StationPairingLink(address: address, pin: pin, code: code, mesh: target.mesh))
        }
    }

    private static func parseHome(_ parts: URLComponents) -> Result<StationPairingLink, StationPairingLinkError> {
        guard parts.user == nil,
              parts.password == nil,
              parts.port == nil,
              parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/"
        else {
            return .failure(.notAPairingCode)
        }
        let items: [URLQueryItem] = parts.queryItems ?? []
        guard let at = single("at", in: items),
              let fingerprint = single("fp", in: items),
              let code = single("code", in: items),
              let pin = StationPin(fingerprint),
              StationSecretShape.isURLSafe(code, length: 6 ... 64)
        else {
            return .failure(.notAPairingCode)
        }
        guard isIPv4WithPort(at) else {
            return .failure(.notAPairingCode)
        }
        guard let address = StationAddress("https://\(at)/") else {
            return .failure(.addressNotPrivate)
        }
        return .success(StationPairingLink(address: address, pin: pin, code: code, mesh: nil))
    }

    /// The value of a parameter given exactly once. Twice is not a code the PC makes.
    private static func single(_ name: String, in items: [URLQueryItem]) -> String? {
        let found = items.filter { $0.name == name }
        guard found.count == 1, let value = found.first?.value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// `a.b.c.d:port` and nothing around it: no scheme, name, path or credentials.
    static func isIPv4WithPort(_ text: String) -> Bool {
        let halves = text.split(separator: ":", omittingEmptySubsequences: false)
        guard halves.count == 2, let port = decimal(halves[1], digits: 5), (1 ... 65535).contains(port) else {
            return false
        }
        let octets = halves[0].split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4 else { return false }
        return octets.allSatisfy { (octet: Substring) -> Bool in
            guard let value = decimal(octet, digits: 3) else { return false }
            return value <= 255
        }
    }

    private static func decimal(_ text: Substring, digits: Int) -> Int? {
        guard !text.isEmpty, text.utf8.count <= digits else { return nil }
        guard text.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
        return Int(text)
    }
}

/// What is being typed into the set-up form. Nothing typed here is stored or used until it
/// is a whole, valid address and fingerprint and the person says so.
public struct StationSetupDraft: Equatable, Sendable {
    /// `devices.stationPort` in the desktop's settings, unless changed there.
    public static let defaultPort = 47821

    public var addressText: String
    public var pinText: String

    public init(addressText: String = "", pinText: String = "") {
        self.addressText = addressText
        self.pinText = pinText
    }

    /// `192.168.1.10`, `192.168.1.10:47821` and `https://...` all name a PC. Without a
    /// scheme the usual port is filled in.
    public var address: StationAddress? {
        let typed = addressText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return nil }
        if typed.contains("://") { return StationAddress(typed) }
        guard let named = StationAddress("https://\(typed)") else { return nil }
        if named.port != nil { return named }
        return StationAddress("https://\(named.host):\(Self.defaultPort)/")
    }

    public var pin: StationPin? { StationPin(pinText) }

    public var isComplete: Bool { address != nil && pin != nil }

    /// The address as it is stored, or nil while what is typed is not one.
    public var addressToStore: String? {
        address?.url(path: "/")?.absoluteString
    }

    /// What is wrong with the address, or nil when it is empty or fine.
    public var addressProblem: String? {
        let typed = addressText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty, address == nil else { return nil }
        if typed.lowercased().hasPrefix("http://") {
            return "Use the address that starts with https, as your PC shows it."
        }
        return "Type the address your PC shows, like 192.168.1.10:47821. Only addresses in your home or private network work."
    }

    /// What is wrong with the fingerprint, or nil when it is empty or fine.
    public var pinProblem: String? {
        let typed = pinText.filter { $0 != ":" && !$0.isWhitespace }
        guard !typed.isEmpty, pin == nil else { return nil }
        if !typed.allSatisfy({ $0.isASCII && $0.isHexDigit }) {
            return "A fingerprint has only the digits 0 to 9 and the letters A to F."
        }
        return "A fingerprint has 64 characters. This one has \(typed.count)."
    }
}

/// The two things the phone asks of a PC it is not paired with yet. Both go over the same
/// pinned connection as everything else, so a PC with another certificate learns nothing.
public struct StationPairingClient: Sendable {
    /// Served to anyone on the network: it says nothing about her or the person.
    static let checkPath = "/manifest.webmanifest"
    static let pairPath = "/pair"

    public enum Check: Equatable, Sendable {
        case answers
        /// Something is there, with another certificate.
        case otherCertificate
        case unreachable
        case unexpected(status: Int)
    }

    public enum Pairing: Equatable, Sendable {
        case paired(deviceToken: String)
        /// The PC said no, in its own words: a wrong or used code, too many devices.
        case refused(String)
        case otherCertificate
        case unreachable
    }

    private let transport: StationTransport

    public init(transport: StationTransport = .pinned) {
        self.transport = transport
    }

    /// Is the PC there, and is it the one with this certificate?
    public func check(address: StationAddress, pin: StationPin) async -> Check {
        guard let request = Self.request(method: "GET", path: Self.checkPath, address: address, body: nil) else {
            return .unreachable
        }
        switch await send(request, pin: pin) {
        case .otherCertificate:
            return .otherCertificate
        case .unreachable:
            return .unreachable
        case let .answered(status, _):
            return status == 200 ? .answers : .unexpected(status: status)
        }
    }

    /// Hands in the one-time code and gets this phone's token for it.
    public func pair(
        address: StationAddress,
        pin: StationPin,
        code: String,
        deviceName: String
    ) async -> Pairing {
        guard StationSecretShape.isURLSafe(code, length: 6 ... 64),
              let body = try? JSONSerialization.data(withJSONObject: ["code": code, "name": deviceName]),
              let request = Self.request(method: "POST", path: Self.pairPath, address: address, body: body)
        else {
            return .refused(Self.unreadable)
        }
        switch await send(request, pin: pin) {
        case .otherCertificate:
            return .otherCertificate
        case .unreachable:
            return .unreachable
        case let .answered(status, data):
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if status == 200, let token = json?["token"] as? String, StationSecretShape.isDeviceToken(token) {
                return .paired(deviceToken: token)
            }
            if status != 200, let said = json?["error"] as? String, !said.isEmpty {
                return .refused(String(said.prefix(300)))
            }
            return .refused(Self.unreadable)
        }
    }

    private static let unreadable = "Your PC didn't accept the code. Show a new one and scan it again."

    private enum Answer {
        case answered(status: Int, body: Data)
        case otherCertificate
        case unreachable
    }

    private func send(_ request: URLRequest, pin: StationPin) async -> Answer {
        let session = transport.makeSession(pin)
        defer { session.finishTasksAndInvalidate() }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return .unreachable }
            return .answered(status: http.statusCode, body: data)
        } catch let error as URLError where error.code == .cancelled && !Task.isCancelled {
            // `PinnedSessionDelegate` ends the connection itself when the certificate is not
            // the pinned one, which the system reports as cancelled.
            return .otherCertificate
        } catch {
            return .unreachable
        }
    }

    /// Carries no token and no session: there are none before pairing.
    static func request(method: String, path: String, address: StationAddress, body: Data?) -> URLRequest? {
        guard let url = address.url(path: path) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = StationRequests.timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        return request
    }
}
