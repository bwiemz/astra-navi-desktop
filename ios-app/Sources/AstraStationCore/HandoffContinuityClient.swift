import Foundation

/// Endpoint side participating in a desktop <-> mobile session handoff.
public enum HandoffEndpoint: String, Codable, Equatable, Sendable {
    case desktop
    case mobile
}

/// Minimal non-prose handoff notification card safe for Bearer-only polling
/// (`GET /api/handoff/pending`) and `handoff-ready` SSE frames.
/// Matches `PendingHandoffCard` in desktop `src/core/continuity.ts`.
public struct PendingHandoffCard: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let missionTitle: String?
    public let missionId: String?
    public let from: HandoffEndpoint
    public let to: HandoffEndpoint
    public let createdAt: Int64
    public let expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case missionTitle
        case missionId
        case from
        case to
        case createdAt
        case expiresAt
    }

    public init(
        id: String,
        title: String,
        missionTitle: String? = nil,
        missionId: String? = nil,
        from: HandoffEndpoint = .desktop,
        to: HandoffEndpoint = .mobile,
        createdAt: Int64,
        expiresAt: Int64
    ) {
        self.id = id
        self.title = title
        self.missionTitle = missionTitle
        self.missionId = missionId
        self.from = from
        self.to = to
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "Continue with Astra"
        missionTitle = try c.decodeIfPresent(String.self, forKey: .missionTitle)
        missionId = try c.decodeIfPresent(String.self, forKey: .missionId)
        from = try c.decodeIfPresent(HandoffEndpoint.self, forKey: .from) ?? .desktop
        to = try c.decodeIfPresent(HandoffEndpoint.self, forKey: .to) ?? .mobile
        createdAt = try Self.decodeEpochMs(c, forKey: .createdAt) ?? 0
        expiresAt = try Self.decodeEpochMs(c, forKey: .expiresAt) ?? 0
    }

    public func isExpired(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        expiresAt > 0 && nowMs >= expiresAt
    }

    private static func decodeEpochMs(
        _ container: KeyedDecodingContainer<CodingKeys>,
        forKey key: CodingKeys
    ) throws -> Int64? {
        if let intVal = try? container.decodeIfPresent(Int64.self, forKey: key) {
            return intVal
        }
        if let doubleVal = try? container.decodeIfPresent(Double.self, forKey: key) {
            return Int64(doubleVal)
        }
        return nil
    }
}

/// Full single-use handoff ticket returned by `POST /api/handoff` (`create` and `claim`).
/// Matches `HandoffTicket` in desktop `src/core/continuity.ts`.
public struct HandoffTicket: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let from: HandoffEndpoint
    public let to: HandoffEndpoint
    public let title: String?
    public let summary: String
    public let missionId: String?
    public let missionTitle: String?
    public let minimalPinnedOnly: Bool?
    public let createdAt: Int64
    public let expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case id
        case from
        case to
        case title
        case summary
        case missionId
        case missionTitle
        case minimalPinnedOnly
        case createdAt
        case expiresAt
    }

    public init(
        id: String,
        from: HandoffEndpoint,
        to: HandoffEndpoint,
        title: String? = nil,
        summary: String,
        missionId: String? = nil,
        missionTitle: String? = nil,
        minimalPinnedOnly: Bool? = nil,
        createdAt: Int64,
        expiresAt: Int64
    ) {
        self.id = id
        self.from = from
        self.to = to
        self.title = title
        self.summary = summary
        self.missionId = missionId
        self.missionTitle = missionTitle
        self.minimalPinnedOnly = minimalPinnedOnly
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        from = try c.decodeIfPresent(HandoffEndpoint.self, forKey: .from) ?? .desktop
        to = try c.decodeIfPresent(HandoffEndpoint.self, forKey: .to) ?? .mobile
        title = try c.decodeIfPresent(String.self, forKey: .title)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        missionId = try c.decodeIfPresent(String.self, forKey: .missionId)
        missionTitle = try c.decodeIfPresent(String.self, forKey: .missionTitle)
        minimalPinnedOnly = try c.decodeIfPresent(Bool.self, forKey: .minimalPinnedOnly)
        if let v = try? c.decodeIfPresent(Int64.self, forKey: .createdAt) {
            createdAt = v
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .createdAt) {
            createdAt = Int64(d)
        } else {
            createdAt = 0
        }
        if let v = try? c.decodeIfPresent(Int64.self, forKey: .expiresAt) {
            expiresAt = v
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .expiresAt) {
            expiresAt = Int64(d)
        } else {
            expiresAt = 0
        }
    }
}

/// Scrubbed desktop <-> phone mirrored conversation turn matching `MirroredThreadTurn` in
/// desktop `src/core/handoffContinuity.ts`.
public struct MirroredThreadTurn: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let role: String
    public let source: String
    public let from: String
    public let text: String
    public let at: String

    public init(
        id: String,
        role: String,
        source: String,
        from: String,
        text: String,
        at: String
    ) {
        self.id = id
        self.role = role
        self.source = source
        self.from = from
        self.text = text
        self.at = at
    }
}

/// Compact representation of a step inside a pinned mission returned alongside handoff claims
/// and thread snapshots (`PinnedMissionStepView` in desktop `src/core/missionPlan.ts`).
public struct HandoffPinnedMissionStep: Codable, Equatable, Sendable {
    public let title: String
    public let whereLocation: String?
    public let state: String
    public let command: String?

    enum CodingKeys: String, CodingKey {
        case title
        case whereLocation = "where"
        case state
        case command
    }

    public init(
        title: String,
        whereLocation: String? = nil,
        state: String,
        command: String? = nil
    ) {
        self.title = title
        self.whereLocation = whereLocation
        self.state = state
        self.command = command
    }
}

/// Pinned mission view attached to `POST /api/handoff` (`claim`), `GET /api/handoff/thread`,
/// and `thread-mirror` SSE frames (`PinnedMissionView` in desktop `src/core/missionPlan.ts`).
public struct HandoffPinnedMission: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let goal: String?
    public let state: String
    public let wake: String?
    public let steps: [HandoffPinnedMissionStep]

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case goal
        case state
        case wake
        case steps
    }

    public init(
        id: String,
        title: String,
        goal: String? = nil,
        state: String,
        wake: String? = nil,
        steps: [HandoffPinnedMissionStep] = []
    ) {
        self.id = id
        self.title = title
        self.goal = goal
        self.state = state
        self.wake = wake
        self.steps = steps
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        goal = try c.decodeIfPresent(String.self, forKey: .goal)
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "planned"
        wake = try c.decodeIfPresent(String.self, forKey: .wake)
        steps = try c.decodeIfPresent([HandoffPinnedMissionStep].self, forKey: .steps) ?? []
    }
}

/// Wire payload of `GET /api/handoff/pending`.
public struct HandoffPendingResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let pending: PendingHandoffCard?
    public let tickets: [PendingHandoffCard]

    enum CodingKeys: String, CodingKey {
        case ok
        case pending
        case tickets
    }

    public init(
        ok: Bool = true,
        pending: PendingHandoffCard? = nil,
        tickets: [PendingHandoffCard] = []
    ) {
        self.ok = ok
        self.pending = pending
        self.tickets = tickets
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        pending = try c.decodeIfPresent(PendingHandoffCard.self, forKey: .pending)
        tickets = try c.decodeIfPresent([PendingHandoffCard].self, forKey: .tickets) ?? []
    }
}

/// Wire payload of `POST /api/handoff` with `action: "create"`.
public struct HandoffCreateResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let ticket: HandoffTicket
    public let ticketId: String

    enum CodingKeys: String, CodingKey {
        case ok
        case ticket
        case ticketId
    }

    public init(ok: Bool = true, ticket: HandoffTicket, ticketId: String? = nil) {
        self.ok = ok
        self.ticket = ticket
        self.ticketId = ticketId ?? ticket.id
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        ticket = try c.decode(HandoffTicket.self, forKey: .ticket)
        ticketId = try c.decodeIfPresent(String.self, forKey: .ticketId) ?? ticket.id
    }
}

/// Wire payload of `POST /api/handoff` with `action: "claim"`.
public struct HandoffClaimResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let ticket: HandoffTicket
    public let pinnedMission: HandoffPinnedMission?
    public let thread: [MirroredThreadTurn]

    enum CodingKeys: String, CodingKey {
        case ok
        case ticket
        case pinnedMission
        case thread
    }

    public init(
        ok: Bool = true,
        ticket: HandoffTicket,
        pinnedMission: HandoffPinnedMission? = nil,
        thread: [MirroredThreadTurn] = []
    ) {
        self.ok = ok
        self.ticket = ticket
        self.pinnedMission = pinnedMission
        self.thread = thread
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        ticket = try c.decode(HandoffTicket.self, forKey: .ticket)
        pinnedMission = try c.decodeIfPresent(HandoffPinnedMission.self, forKey: .pinnedMission)
        thread = try c.decodeIfPresent([MirroredThreadTurn].self, forKey: .thread) ?? []
    }
}

/// Wire payload of `GET /api/handoff/thread`.
public struct HandoffThreadResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let turns: [MirroredThreadTurn]
    public let pinnedMission: HandoffPinnedMission?
    public let pendingHandoff: PendingHandoffCard?

    enum CodingKeys: String, CodingKey {
        case ok
        case turns
        case pinnedMission
        case pendingHandoff
    }

    public init(
        ok: Bool = true,
        turns: [MirroredThreadTurn] = [],
        pinnedMission: HandoffPinnedMission? = nil,
        pendingHandoff: PendingHandoffCard? = nil
    ) {
        self.ok = ok
        self.turns = turns
        self.pinnedMission = pinnedMission
        self.pendingHandoff = pendingHandoff
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        turns = try c.decodeIfPresent([MirroredThreadTurn].self, forKey: .turns) ?? []
        pinnedMission = try c.decodeIfPresent(HandoffPinnedMission.self, forKey: .pinnedMission)
        pendingHandoff = try c.decodeIfPresent(PendingHandoffCard.self, forKey: .pendingHandoff)
    }
}

/// Parsed continuity SSE frames emitted by `GET /events` and `GET /api/mood/stream`.
public enum HandoffSSEEvent: Equatable, Sendable {
    case handoffReady(PendingHandoffCard)
    case threadMirror(turn: MirroredThreadTurn, pinnedMission: HandoffPinnedMission?)
}

/// Outcome of polling `GET /api/handoff/pending` (Bearer-only, owner device).
public enum HandoffPendingOutcome: Equatable, Sendable {
    case ok(HandoffPendingResponse)
    case unpaired
    case ownerOnlyForbidden(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Outcome of creating a handoff ticket via `POST /api/handoff { action: "create" }`.
public enum HandoffCreateOutcome: Equatable, Sendable {
    case created(HandoffCreateResponse)
    case blocked(reason: String, message: String)
    case unpaired
    case signInRequired(String)
    case ownerOnlyForbidden(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Outcome of claiming a single-use handoff ticket via `POST /api/handoff { action: "claim" }`.
public enum HandoffClaimOutcome: Equatable, Sendable {
    case claimed(HandoffClaimResponse)
    case alreadyClaimedOrExpired(String)
    case blocked(reason: String, message: String)
    case unpaired
    case signInRequired(String)
    case ownerOnlyForbidden(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Outcome of reading the scrubbed mirrored thread via `GET /api/handoff/thread`.
public enum HandoffThreadOutcome: Equatable, Sendable {
    case ok(HandoffThreadResponse)
    case blocked(reason: String, message: String)
    case unpaired
    case signInRequired(String)
    case ownerOnlyForbidden(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Cross-platform client for Phase 1 PC-lock `"Continue with Astra"` handoff & live thread mirror.
///
/// Every request travels over `StationTransport.pinned` (SHA-256 leaf-certificate pinning) and
/// handles fail-closed taint/local-only `403 local-only-or-tainted-session`, `409` single-use
/// replay, household `member` `403`, and renew-once `401 sign-in` recovery.
public actor HandoffContinuityClient {
    public static let blockedReasonLocalOnlyOrTainted = "local-only-or-tainted-session"

    public init() {}

    // MARK: - SSE Frame Parsing (`handoff-ready` & `thread-mirror`)

    private struct SSERawEnvelope: Decodable {
        let type: String
        let ticket: PendingHandoffCard?
        let turn: MirroredThreadTurn?
        let pinnedMission: HandoffPinnedMission?
    }

    /// Parses a single SSE frame or `data:` line into a `HandoffSSEEvent`, returning `nil` for
    /// heartbeats (`: still here`), malformed payloads, or unrelated event types.
    public static func parseSSEFrame(_ rawFrame: String) -> HandoffSSEEvent? {
        let normalized = rawFrame.replacingOccurrences(of: "\r\n", with: "\n")
        var dataLines: [String] = []
        for rawLine in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine)
            if line.hasPrefix(":") { continue }
            if line.hasPrefix("data:") {
                var payload = String(line.dropFirst(5))
                if payload.hasPrefix(" ") {
                    payload.removeFirst()
                }
                dataLines.append(payload)
            }
        }
        guard !dataLines.isEmpty else { return nil }
        let jsonText = dataLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !jsonText.isEmpty,
              let jsonData = jsonText.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(SSERawEnvelope.self, from: jsonData)
        else {
            return nil
        }
        switch envelope.type {
        case "handoff-ready":
            guard let ticket = envelope.ticket else { return nil }
            return .handoffReady(ticket)
        case "thread-mirror":
            guard let turn = envelope.turn else { return nil }
            return .threadMirror(turn: turn, pinnedMission: envelope.pinnedMission)
        default:
            return nil
        }
    }

    /// Parses a multi-frame SSE payload (frames separated by blank lines) and returns all
    /// `handoff-ready` and `thread-mirror` events in arrival order.
    public static func parseSSEStream(_ rawStream: String) -> [HandoffSSEEvent] {
        let normalized = rawStream.replacingOccurrences(of: "\r\n", with: "\n")
        let frames = normalized.components(separatedBy: "\n\n")
        return frames.compactMap { parseSSEFrame($0) }
    }

    // MARK: - HTTP Endpoints

    /// Polls `GET /api/handoff/pending` using Bearer-only authentication (no `X-Session` required),
    /// returning minimal non-prose handoff metadata safe for background polling and complications.
    public func fetchPendingHandoff(
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffPendingOutcome {
        guard let credentials = await source.credentials() else {
            return .unpaired
        }
        guard let request = StationRequests.get(
            path: StationRequests.handoffPendingPath,
            credentials: credentials,
            requireSession: false
        ) else {
            return .unpaired
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await pinnedSession.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .unreachable("Invalid HTTP response from Station.")
            }
            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(HandoffPendingResponse.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode pending handoff response.")
                }
                return .ok(decoded)
            }
            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 403 {
                return .ownerOnlyForbidden(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }

    /// Creates a handoff ticket via `POST /api/handoff` (`action: "create"`), requiring Bearer + `X-Session`.
    public func createHandoff(
        from: HandoffEndpoint = .desktop,
        to: HandoffEndpoint = .mobile,
        summary: String,
        title: String? = nil,
        missionId: String? = nil,
        missionTitle: String? = nil,
        allowMinimalPinnedMissionOnly: Bool = false,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffCreateOutcome {
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        guard credentials.session != nil else {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        var payload: [String: Any] = [
            "action": "create",
            "from": from.rawValue,
            "to": to.rawValue,
            "summary": summary,
        ]
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["title"] = title
        }
        if let missionId, !missionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["missionId"] = missionId
        }
        if let missionTitle, !missionTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["missionTitle"] = missionTitle
        }
        if allowMinimalPinnedMissionOnly {
            payload["allowMinimalPinnedMissionOnly"] = true
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.post(
                path: StationRequests.handoffPath,
                json: payload,
                credentials: credentials
            ) else {
                return .signInRequired(OfflineOutboxQueue.signInNotice)
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return .unreachable("Invalid HTTP response from Station.")
                }
                data = body
                http = answered
            } catch {
                return .unreachable(error.localizedDescription)
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(HandoffCreateResponse.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode handoff create response.")
                }
                return .created(decoded)
            }

            if http.statusCode == 403 {
                if let blockedReason = Self.parseBlockedReason(from: data) {
                    let message = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
                    return .blocked(reason: blockedReason, message: message)
                }
                return .ownerOnlyForbidden(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let need = OfflineOutboxQueue.need(in: data)
            if http.statusCode == 401, need == OfflineOutboxQueue.needsSignIn, !askedToRenew {
                askedToRenew = true
                if let fresh = await source.renew(after: credentials),
                   fresh.session != nil,
                   fresh.session != credentials.session,
                   fresh.pin == credentials.pin,
                   fresh.address == credentials.address
                {
                    credentials = fresh
                    continue
                }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                return .signInRequired(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        }
    }

    /// Claims a single-use handoff ticket via `POST /api/handoff` (`action: "claim"`),
    /// requiring Bearer + `X-Session`. Explicitly distinguishes `409` replay/expired and
    /// `403 local-only-or-tainted-session` fail-closed blocks.
    public func claimHandoff(
        ticketId: String,
        endpoint: HandoffEndpoint = .mobile,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffClaimOutcome {
        let cleanId = ticketId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else {
            return .refused(status: 400, reason: "Handoff ticketId is required.")
        }
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        guard credentials.session != nil else {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        let payload: [String: Any] = [
            "action": "claim",
            "ticketId": cleanId,
            "endpoint": endpoint.rawValue,
        ]

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.post(
                path: StationRequests.handoffPath,
                json: payload,
                credentials: credentials
            ) else {
                return .signInRequired(OfflineOutboxQueue.signInNotice)
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return .unreachable("Invalid HTTP response from Station.")
                }
                data = body
                http = answered
            } catch {
                return .unreachable(error.localizedDescription)
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(HandoffClaimResponse.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode handoff claim response.")
                }
                return .claimed(decoded)
            }

            if http.statusCode == 409 {
                let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
                return .alreadyClaimedOrExpired(reason)
            }

            if http.statusCode == 403 {
                if let blockedReason = Self.parseBlockedReason(from: data) {
                    let message = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
                    return .blocked(reason: blockedReason, message: message)
                }
                return .ownerOnlyForbidden(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let need = OfflineOutboxQueue.need(in: data)
            if http.statusCode == 401, need == OfflineOutboxQueue.needsSignIn, !askedToRenew {
                askedToRenew = true
                if let fresh = await source.renew(after: credentials),
                   fresh.session != nil,
                   fresh.session != credentials.session,
                   fresh.pin == credentials.pin,
                   fresh.address == credentials.address
                {
                    credentials = fresh
                    continue
                }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                return .signInRequired(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        }
    }

    /// Fetches the scrubbed live desktop <-> phone thread snapshot via `GET /api/handoff/thread`
    /// (Bearer + `X-Session`, owner-only). Fails closed with `.blocked` on local-only/tainted sessions.
    public func fetchThread(
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffThreadOutcome {
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        guard credentials.session != nil else {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.get(
                path: StationRequests.handoffThreadPath,
                credentials: credentials,
                requireSession: true
            ) else {
                return .signInRequired(OfflineOutboxQueue.signInNotice)
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return .unreachable("Invalid HTTP response from Station.")
                }
                data = body
                http = answered
            } catch {
                return .unreachable(error.localizedDescription)
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(HandoffThreadResponse.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode handoff thread response.")
                }
                return .ok(decoded)
            }

            if http.statusCode == 403 {
                if let blockedReason = Self.parseBlockedReason(from: data) {
                    let message = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
                    return .blocked(reason: blockedReason, message: message)
                }
                return .ownerOnlyForbidden(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let need = OfflineOutboxQueue.need(in: data)
            if http.statusCode == 401, need == OfflineOutboxQueue.needsSignIn, !askedToRenew {
                askedToRenew = true
                if let fresh = await source.renew(after: credentials),
                   fresh.session != nil,
                   fresh.session != credentials.session,
                   fresh.pin == credentials.pin,
                   fresh.address == credentials.address
                {
                    credentials = fresh
                    continue
                }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                return .signInRequired(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        }
    }

    private static func parseBlockedReason(from data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let isBlocked = (obj["blocked"] as? Bool) == true
        let reason = obj["reason"] as? String
        if isBlocked || reason == blockedReasonLocalOnlyOrTainted {
            return reason ?? blockedReasonLocalOnlyOrTainted
        }
        return nil
    }
}
