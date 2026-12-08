import Foundation

/// Where the paired Station answers: an `https` address on the home network or a private
/// mesh. Anything else (plain `http`, a public host, an address carrying a user name) is
/// not a Station address, and nothing is sent to it.
public struct StationAddress: Equatable, Sendable {
    public let host: String
    /// Nil when the address names no port (then 443).
    public let port: Int?

    public init?(_ text: String) {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return nil
        }
        self.init(url: url)
    }

    public init?(url: URL) {
        // Only `https`: a plain connection has no certificate to pin, and would carry the
        // device's token in the clear.
        guard url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              OfflineOutboxQueue.isPrivateLanURL(url),
              let host = url.host?.lowercased()
        else {
            return nil
        }
        self.host = host
        port = url.port
    }

    /// The address of one of the Station's paths (`/say`), with optional query parameters.
    /// Whatever path or query the stored address had is not carried over.
    public func url(path: String, queryItems: [URLQueryItem]? = nil) -> URL? {
        var parts: URLComponents
        if host.contains(":") {
            let bare = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
            let portSuffix = port.map { ":\($0)" } ?? ""
            guard let base = URLComponents(string: "https://[\(bare)]\(portSuffix)") else {
                return nil
            }
            parts = base
        } else {
            parts = URLComponents()
            parts.scheme = "https"
            parts.host = host
            parts.port = port
        }
        parts.path = path
        if let queryItems, !queryItems.isEmpty {
            parts.queryItems = queryItems
        }
        return parts.url
    }

    /// True when a page's origin (as the web view reports it, port 0 meaning the default)
    /// is this Station.
    public func isOrigin(scheme: String, host otherHost: String, port otherPort: Int) -> Bool {
        scheme.lowercased() == "https"
            && otherHost.lowercased() == host
            && (otherPort == 0 ? 443 : otherPort) == (port ?? 443)
    }
}

/// What the Station's two secrets look like. Both are long random values in the URL-safe
/// base64 alphabet; anything else is not one, and is never put in a header.
public enum StationSecretShape {
    /// The paired device's token: `^[A-Za-z0-9_-]{20,100}$`.
    public static let deviceTokenLength = 20 ... 100
    /// A sign-in session: `^[A-Za-z0-9_-]{40,50}$`.
    public static let sessionLength = 40 ... 50

    public static func isDeviceToken(_ text: String) -> Bool {
        isURLSafe(text, length: deviceTokenLength)
    }

    public static func isSession(_ text: String) -> Bool {
        isURLSafe(text, length: sessionLength)
    }

    static func isURLSafe(_ text: String, length: ClosedRange<Int>) -> Bool {
        let bytes = Array(text.utf8)
        guard length.contains(bytes.count) else { return false }
        return bytes.allSatisfy { (byte: UInt8) -> Bool in
            switch byte {
            // 0-9, A-Z, a-z, "-", "_"
            case 0x30 ... 0x39, 0x41 ... 0x5A, 0x61 ... 0x7A, 0x2D, 0x5F:
                return true
            default:
                return false
            }
        }
    }
}

/// Everything one request to the Station needs: where it is, which certificate it must
/// show, which paired device is asking, and (once someone has signed in) under which
/// session.
public struct StationCredentials: Equatable, Sendable {
    public let address: StationAddress
    public let pin: StationPin
    /// The token given at pairing: sent as `Authorization: Bearer ...`.
    public let deviceToken: String
    /// The session given at sign-in: sent as `X-Session`. Nil when nobody is signed in.
    public let session: String?

    /// Nil when `deviceToken` is not a device token. A `session` that is not shaped like
    /// one is dropped, which leaves the device not signed in.
    public init?(address: StationAddress, pin: StationPin, deviceToken: String, session: String?) {
        guard StationSecretShape.isDeviceToken(deviceToken) else { return nil }
        self.address = address
        self.pin = pin
        self.deviceToken = deviceToken
        if let session, StationSecretShape.isSession(session) {
            self.session = session
        } else {
            self.session = nil
        }
    }
}

/// Where the outbox gets what it sends with, and whom it asks when the Station says the
/// session is over.
public protocol StationSessionSource: Sendable {
    /// What to reach the Station with, or nil when this phone is not paired (no address, no
    /// certificate pin, or no device token). With nil, nothing is sent.
    func credentials() async -> StationCredentials?

    /// The Station refused `rejected.session` (401, "sign in"). Returns credentials with a
    /// different, newer session when signing in again produced one, or nil when it did not.
    func renew(after rejected: StationCredentials) async -> StationCredentials?
}

/// How long to wait, and how often, for something that may come right by itself.
public struct Backoff: Sendable {
    /// The waits between tries, in seconds, in order.
    public let delays: [TimeInterval]
    public let sleep: @Sendable (TimeInterval) async -> Void

    public init(delays: [TimeInterval], sleep: @escaping @Sendable (TimeInterval) async -> Void) {
        self.delays = delays
        self.sleep = sleep
    }

    /// Half a second, one, then two: three and a half seconds in all.
    public static let standard = Backoff(delays: [0.5, 1, 2]) { seconds in
        // Cancelled sleep: the wait is simply over sooner.
        _ = try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
    }
}
