import Foundation
import Security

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
    public static let accountPath = "/account"
    public static let signInPath = "/sign-in"
    public static let unlockPath = "/unlock"
    public static let unlockKeyPath = "/unlock-key"
    public static let unlockKeyForgetPath = "/unlock-key/forget"
    public static let eventsPath = "/events"
    public static let companionStatePath = "/api/companion/state"
    public static let moodStreamPath = "/api/mood/stream"
    public static let companionApprovePath = "/api/companion/approve"
    public static let companionPttPath = "/api/companion/ptt"
    public static let voiceStreamPath = "/api/voice/stream"
    public static let companionDndPath = "/api/companion/dnd"
    public static let phonePresencePath = "/api/phone/presence"
    public static let offlineTurnsSyncPath = "/api/sync/offline-turns"
    public static let handoffPendingPath = "/api/handoff/pending"
    public static let handoffPath = "/api/handoff"
    public static let handoffThreadPath = "/api/handoff/thread"
    public static let missionInboxPath = "/api/mission/inbox"
    public static let missionInboxActPath = "/api/mission/inbox/act"
    /// The PC takes a message with the same id once. It is made when the words are written or
    /// spoken, and stays with them on every way and every try: straight, through the iPhone, from
    /// the queue. An answer that is lost on its way then never has her hear them twice.
    public static let messageIdKey = "id"
    /// The same beside a body that is not JSON.
    public static let messageIdHeader = "X-Message-Id"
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
            return ["text": item.text, messageIdKey: item.id.uuidString]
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
        timeout: TimeInterval = StationRequests.timeout,
        queryItems: [URLQueryItem]? = nil
    ) -> URLRequest? {
        if requireSession, credentials.session == nil {
            return nil
        }
        guard let url = credentials.address.url(path: path, queryItems: queryItems) else {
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

    /// Bearer-only `GET /api/handoff/pending` request for PC-lock handoff notification polling.
    public static func pendingHandoffRequest(credentials: StationCredentials) -> URLRequest? {
        get(path: handoffPendingPath, credentials: credentials, requireSession: false)
    }

    /// Signed-in `POST /api/handoff { action: "claim", ticketId, endpoint }` request.
    public static func claimHandoffRequest(
        ticketId: String,
        endpoint: HandoffEndpoint = .mobile,
        credentials: StationCredentials
    ) -> URLRequest? {
        let cleanId = ticketId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return nil }
        return post(
            path: handoffPath,
            json: ["action": "claim", "ticketId": cleanId, "endpoint": endpoint.rawValue],
            credentials: credentials
        )
    }

    /// Signed-in `GET /api/handoff/thread` request for the scrubbed mirrored thread.
    public static func handoffThreadRequest(credentials: StationCredentials) -> URLRequest? {
        get(path: handoffThreadPath, credentials: credentials, requireSession: true)
    }

    /// Signed-in `GET /api/mission/inbox` request for the owner's unified Mission Inbox.
    public static func missionInboxRequest(
        taskId: String? = nil,
        credentials: StationCredentials
    ) -> URLRequest? {
        let items: [URLQueryItem]?
        if let cleanTask = taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanTask.isEmpty {
            items = [URLQueryItem(name: "taskId", value: cleanTask)]
        } else {
            items = nil
        }
        return get(path: missionInboxPath, credentials: credentials, requireSession: true, queryItems: items)
    }

    /// Signed-in `POST /api/mission/inbox/act { action: "decide_recovery", proposalId, allow }` request.
    public static func decideRecoveryRequest(
        proposalId: String,
        allow: Bool,
        taskId: String? = nil,
        credentials: StationCredentials
    ) -> URLRequest? {
        let cleanProposal = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanProposal.isEmpty else { return nil }
        var body: [String: Any] = [
            "action": "decide_recovery",
            "proposalId": cleanProposal,
            "allow": allow,
        ]
        if let cleanTask = taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanTask.isEmpty {
            body["taskId"] = cleanTask
        }
        return post(path: missionInboxActPath, json: body, credentials: credentials)
    }

    /// `POST /unlock { key }` request for biometric session open or `<= 5m` step-up refresh.
    /// Includes `X-Session` automatically when a live session is active so the Station refreshes
    /// `freshAuthAt` in place.
    public static func unlockRequest(
        key: String,
        credentials: StationCredentials
    ) -> URLRequest? {
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard BiometricStepUpPolicy.isValidUnlockKey(cleanKey) else { return nil }
        return post(
            path: unlockPath,
            json: ["key": cleanKey],
            credentials: credentials,
            requireSession: false
        )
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

    /// Builds an authenticated `wss://.../api/voice/stream` WebSocket upgrade request carrying
    /// `Authorization: Bearer` and `X-Session` strictly in HTTP headers (never in URL query).
    public static func voiceStreamRequest(
        credentials: StationCredentials,
        timeout: TimeInterval = StationRequests.pttTimeout
    ) -> URLRequest? {
        guard let session = credentials.session,
              let httpsURL = credentials.address.url(path: voiceStreamPath),
              var comps = URLComponents(url: httpsURL, resolvingAgainstBaseURL: false)
        else {
            return nil
        }
        comps.scheme = "wss"
        comps.query = nil
        comps.fragment = nil
        guard let wssURL = comps.url else { return nil }
        var request = URLRequest(url: wssURL)
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(credentials.deviceToken)", forHTTPHeaderField: "Authorization")
        request.setValue(session, forHTTPHeaderField: sessionHeader)
        return request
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
        configuration.tlsMinimumSupportedProtocolVersion = .TLSv13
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
