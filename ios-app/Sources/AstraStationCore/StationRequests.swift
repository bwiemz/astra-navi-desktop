import Foundation

/// The requests the phone makes of the Station, built in one place. Their shapes are the
/// ones in `Tests/AstraStationCoreTests/Fixtures/station-outbox-protocol.json`, which the
/// desktop's own test plays against a real Station (`tests/iosOutboxProtocol.test.ts`).
public enum StationRequests {
    /// The header the sign-in session travels in, beside the device's token.
    public static let sessionHeader = "X-Session"
    public static let sayPath = "/say"
    public static let commandPath = "/api/command"
    public static let timeout: TimeInterval = 8

    /// Where a queued item is sent: a command to `/api/command`, anything said to `/say`.
    public static func path(for item: OfflineOutboxQueue.OutboxItem) -> String {
        item.kind == .command ? commandPath : sayPath
    }

    /// The JSON a queued item is sent as.
    public static func body(for item: OfflineOutboxQueue.OutboxItem) -> [String: Any] {
        guard item.kind == .command else { return ["text": item.text] }
        return [
            "command": item.commandName ?? item.text,
            "args": item.commandArgs ?? ["text": item.text],
        ]
    }

    /// The request that sends one queued item, or nil when nobody is signed in.
    public static func request(
        sending item: OfflineOutboxQueue.OutboxItem,
        with credentials: StationCredentials
    ) -> URLRequest? {
        post(path: path(for: item), json: body(for: item), credentials: credentials)
    }

    /// A signed-in `POST` of JSON. Nil when there is no session (the Station would answer
    /// 401), or when `json` is not JSON.
    public static func post(
        path: String,
        json: [String: Any],
        credentials: StationCredentials,
        timeout: TimeInterval = StationRequests.timeout
    ) -> URLRequest? {
        guard let session = credentials.session,
              let url = credentials.address.url(path: path),
              JSONSerialization.isValidJSONObject(json),
              let body = try? JSONSerialization.data(withJSONObject: json)
        else {
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(credentials.deviceToken)", forHTTPHeaderField: "Authorization")
        request.setValue(session, forHTTPHeaderField: sessionHeader)
        request.httpBody = body
        return request
    }
}

/// How the phone connects to the Station: always through a `URLSession` whose delegate is a
/// `PinnedSessionDelegate` for the paired certificate. There is no unpinned way: the
/// system's shared session, which trusts whatever the system trusts, is never used.
public struct StationTransport: Sendable {
    public let makeSession: @Sendable (StationPin) -> URLSession

    public init(makeSession: @escaping @Sendable (StationPin) -> URLSession) {
        self.makeSession = makeSession
    }

    /// Keeps nothing: no cookies, no cache, no stored credentials.
    public static func configuration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = StationRequests.timeout
        return configuration
    }

    /// A session of its own for each use, pinned to `pin`. The caller invalidates it.
    public static let pinned = StationTransport { pin in
        URLSession(
            configuration: StationTransport.configuration(),
            delegate: PinnedSessionDelegate(pin: pin),
            delegateQueue: nil
        )
    }
}
