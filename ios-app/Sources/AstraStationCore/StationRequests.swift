import Foundation

/// The requests the phone makes of the Station, built in one place. Their shapes are the
/// ones in `Tests/AstraStationCoreTests/Fixtures/station-outbox-protocol.json`, which the
/// desktop's own test plays against a real Station (`tests/iosOutboxProtocol.test.ts`).
public enum StationRequests {
    /// The header the sign-in session travels in, beside the device's token.
    public static let sessionHeader = "X-Session"
    public static let waitReplyHeader = "X-Wait-Reply-Ms"
    public static let sayPath = "/say"
    public static let commandPath = "/api/command"
    public static let approvePath = "/approve"
    public static let companionStatePath = "/api/companion/state"
    public static let moodStreamPath = "/api/mood/stream"
    public static let companionApprovePath = "/api/companion/approve"
    public static let companionPttPath = "/api/companion/ptt"
    public static let companionDndPath = "/api/companion/dnd"
    public static let phonePresencePath = "/api/phone/presence"
    public static let offlineTurnsSyncPath = "/api/sync/offline-turns"
    public static let timeout: TimeInterval = 8
    /// Longer timeout for Push-to-Talk turns that wait for Astra's reply (`waitForReplyMs`).
    public static let pttTimeout: TimeInterval = 25
    /// Matches `MAX_VOICE_BYTES` in desktop `src/core/voiceWav.ts` (2 MiB).
    public static let maxVoiceBytes = 2 * 1024 * 1024

    /// Where a queued item is sent.
    public static func path(for item: OfflineOutboxQueue.OutboxItem) -> String {
        switch item.kind {
        case .say, .note:
            return sayPath
        case .command:
            return commandPath
        case .approval:
            return companionApprovePath
        case .offlineTurn:
            return offlineTurnsSyncPath
        }
    }

    /// The JSON a queued item is sent as.
    public static func body(for item: OfflineOutboxQueue.OutboxItem) -> [String: Any] {
        switch item.kind {
        case .say, .note:
            return ["text": item.text]
        case .command:
            return [
                "command": item.commandName ?? item.text,
                "args": item.commandArgs ?? ["text": item.text],
            ]
        case .approval:
            return [
                "id": item.approvalId ?? "",
                "allow": item.approvalAllow ?? false,
            ]
        case .offlineTurn:
            if let turn = item.offlineTurn {
                return ["turns": [turn.toJSONObject()]]
            }
            return ["turns": []]
        }
    }

    /// The request that sends one queued item, or nil when nobody is signed in or the item
    /// payload is malformed.
    public static func request(
        sending item: OfflineOutboxQueue.OutboxItem,
        with credentials: StationCredentials
    ) -> URLRequest? {
        if item.kind == .approval {
            guard let id = item.approvalId,
                  ApprovalCard.isValidApprovalId(id),
                  item.approvalAllow != nil
            else {
                return nil
            }
        }
        if item.kind == .offlineTurn, item.offlineTurn == nil {
            return nil
        }
        return post(path: path(for: item), json: body(for: item), credentials: credentials)
    }

    /// A `GET` request to the paired Station.
    ///
    /// When `requireSession` is `false` (for background-safe routes such as
    /// `GET /api/companion/state`), `X-Session` is included when signed in and omitted when
    /// signed out. When `requireSession` is `true`, returns nil unless signed in.
    public static func get(
        path: String,
        credentials: StationCredentials,
        requireSession: Bool = true,
        timeout: TimeInterval = StationRequests.timeout
    ) -> URLRequest? {
        if requireSession, credentials.session == nil {
            return nil
        }
        guard let url = credentials.address.url(path: path) else {
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(credentials.deviceToken)", forHTTPHeaderField: "Authorization")
        if let session = credentials.session {
            request.setValue(session, forHTTPHeaderField: sessionHeader)
        }
        return request
    }

    /// A signed-in `POST` of JSON. Nil when there is no session (the Station would answer
    /// 401), or when `json` is not JSON.
    public static func post(
        path: String,
        json: [String: Any],
        credentials: StationCredentials,
        timeout: TimeInterval = StationRequests.timeout
    ) -> URLRequest? {
        post(
            path: path,
            json: json,
            credentials: credentials,
            requireSession: true,
            timeout: timeout,
            extraHeaders: [:]
        )
    }

    /// A `POST` of JSON to the paired Station, with optional session enforcement for
    /// Bearer-only background routes (e.g. `POST /api/phone/presence`).
    public static func post(
        path: String,
        json: [String: Any],
        credentials: StationCredentials,
        requireSession: Bool,
        timeout: TimeInterval = StationRequests.timeout,
        extraHeaders: [String: String] = [:]
    ) -> URLRequest? {
        if requireSession, credentials.session == nil {
            return nil
        }
        guard let url = credentials.address.url(path: path),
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
        if let session = credentials.session {
            request.setValue(session, forHTTPHeaderField: sessionHeader)
        }
        for (header, value) in extraHeaders {
            request.setValue(value, forHTTPHeaderField: header)
        }
        request.httpBody = body
        return request
    }

    /// A signed-in binary `POST` (e.g. raw `audio/wav` to `POST /api/companion/ptt`).
    /// Enforces `maxVoiceBytes` so oversized uploads are rejected before touching the wire.
    public static func postBinary(
        path: String,
        data: Data,
        contentType: String,
        credentials: StationCredentials,
        timeout: TimeInterval = StationRequests.pttTimeout,
        extraHeaders: [String: String] = [:]
    ) -> URLRequest? {
        guard let session = credentials.session,
              !data.isEmpty,
              data.count <= maxVoiceBytes,
              let url = credentials.address.url(path: path)
        else {
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(credentials.deviceToken)", forHTTPHeaderField: "Authorization")
        request.setValue(session, forHTTPHeaderField: sessionHeader)
        for (header, value) in extraHeaders {
            request.setValue(value, forHTTPHeaderField: header)
        }
        request.httpBody = data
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
