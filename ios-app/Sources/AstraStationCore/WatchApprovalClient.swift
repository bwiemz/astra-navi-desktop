import Foundation

/// Outcome of polling `GET /api/companion/state`.
public enum CompanionStateFetchOutcome: Equatable, Sendable {
    case ok(CompanionState)
    case unpaired
    case signInRequired(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Outcome of submitting a one-tap Approve / Deny decision to `POST /api/companion/approve`.
public enum ApprovalSubmitOutcome: Equatable, Sendable {
    case settled(id: String, allow: Bool)
    case alreadySettled(String)
    case inFlight
    case queuedOffline(OfflineOutboxQueue.OutboxItem)
    case invalidApprovalId
    case unpaired
    case signInRequired(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Outcome of syncing offline turns to `POST /api/sync/offline-turns`.
public enum OfflineTurnSyncOutcome: Equatable, Sendable {
    case empty
    case synced(OfflineTurnsSyncResponse)
    case unpaired
    case signInRequired(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Cross-platform Station companion client for Apple Watch and iOS Widgets/Sheets.
///
/// Every request travels over `StationTransport.pinned` (SHA-256 leaf-certificate pinning
/// via `PinnedSessionDelegate`), never over the unpinned system `URLSession.shared`.
public actor WatchApprovalClient {
    private static let maxSettledCacheSize = 64

    private var inFlightApprovalIds: Set<String> = []
    private var settledDecisions: [String: Bool] = [:]
    private var settledOrder: [String] = []

    public init() {}

    /// Clears local idempotency cache (e.g. when re-pairing with another Station).
    public func resetCache() {
        inFlightApprovalIds.removeAll()
        settledDecisions.removeAll()
        settledOrder.removeAll()
    }

    private func recordSettled(_ id: String, allow: Bool) {
        if settledDecisions[id] == nil {
            settledOrder.append(id)
        }
        settledDecisions[id] = allow
        while settledOrder.count > Self.maxSettledCacheSize {
            let evicted = settledOrder.removeFirst()
            settledDecisions.removeValue(forKey: evicted)
        }
    }

    /// Locally cached decision for `id`, if already settled during this session.
    public func cachedDecision(for id: String) -> Bool? {
        settledDecisions[id]
    }

    /// Polls `GET /api/companion/state`.
    ///
    /// With `requireSession == false`, widgets and watch complications can refresh mood,
    /// active mission summary, DND status, and `pendingApprovalsCount` using `Bearer` alone.
    /// When a valid `X-Session` is available it is attached automatically so full
    /// `pendingApprovals` cards and `welcomeBack` briefings are returned.
    public func fetchCompanionState(
        requireSession: Bool = false,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> CompanionStateFetchOutcome {
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        if requireSession, credentials.session == nil {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.get(
                path: StationRequests.companionStatePath,
                credentials: credentials,
                requireSession: requireSession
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
                guard let state = try? JSONDecoder().decode(CompanionState.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode companion state.")
                }
                return .ok(state)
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

    /// Submits a one-tap Approve / Deny decision to `POST /api/companion/approve` with
    /// client-side idempotency, renew-once session recovery, and optional offline outbox fallback.
    public func submitApproval(
        id: String,
        allow: Bool,
        title: String = "Mission approval",
        using source: any StationSessionSource,
        transport: StationTransport = .pinned,
        fallbackOutbox: OfflineOutboxQueue? = nil
    ) async -> ApprovalSubmitOutcome {
        guard ApprovalCard.isValidApprovalId(id) else {
            return .invalidApprovalId
        }
        if inFlightApprovalIds.contains(id) {
            return .inFlight
        }
        if settledDecisions[id] != nil {
            return .alreadySettled("That question has already been answered.")
        }

        inFlightApprovalIds.insert(id)
        defer { inFlightApprovalIds.remove(id) }

        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        if credentials.session == nil {
            if let fallbackOutbox,
               let queued = await fallbackOutbox.enqueueApproval(id: id, allow: allow, title: title)
            {
                return .queuedOffline(queued)
            }
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.post(
                path: StationRequests.companionApprovePath,
                json: ["id": id, "allow": allow],
                credentials: credentials
            ) else {
                return .signInRequired(OfflineOutboxQueue.signInNotice)
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    if let fallbackOutbox,
                       let queued = await fallbackOutbox.enqueueApproval(id: id, allow: allow, title: title)
                    {
                        return .queuedOffline(queued)
                    }
                    return .unreachable("Invalid HTTP response from Station.")
                }
                data = body
                http = answered
            } catch {
                if let fallbackOutbox,
                   let queued = await fallbackOutbox.enqueueApproval(id: id, allow: allow, title: title)
                {
                    return .queuedOffline(queued)
                }
                return .unreachable(error.localizedDescription)
            }

            if (200 ..< 300).contains(http.statusCode) {
                recordSettled(id, allow: allow)
                return .settled(id: id, allow: allow)
            }

            if http.statusCode == 409 {
                recordSettled(id, allow: allow)
                let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
                return .alreadySettled(reason)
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
                if let fallbackOutbox,
                   let queued = await fallbackOutbox.enqueueApproval(id: id, allow: allow, title: title)
                {
                    return .queuedOffline(queued)
                }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            let answer = OfflineOutboxQueue.answer(forStatus: http.statusCode, need: need)
            if answer == .later {
                if let fallbackOutbox,
                   let queued = await fallbackOutbox.enqueueApproval(id: id, allow: allow, title: title)
                {
                    return .queuedOffline(queued)
                }
                if http.statusCode == 401 || need != nil {
                    return .signInRequired(reason)
                }
                return .unreachable(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        }
    }

    /// Syncs a batch of offline phone/watch conversation turns via `POST /api/sync/offline-turns`.
    /// Idempotent on the Station side by turn `id`.
    public func syncOfflineTurns(
        _ turns: [OfflineTurnPayload],
        deviceId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> OfflineTurnSyncOutcome {
        guard !turns.isEmpty else { return .empty }
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        guard credentials.session != nil else {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        var payload: [String: Any] = [
            "turns": turns.map { $0.toJSONObject() },
        ]
        if let deviceId = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines), !deviceId.isEmpty {
            payload["deviceId"] = deviceId
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.post(
                path: StationRequests.offlineTurnsSyncPath,
                json: payload,
                credentials: credentials,
                timeout: 15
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
                guard let decoded = try? JSONDecoder().decode(OfflineTurnsSyncResponse.self, from: data) else {
                    return .refused(status: http.statusCode, reason: "Could not decode offline sync response.")
                }
                return .synced(decoded)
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

    /// Batch-flushes all queued `.offlineTurn` items from `outbox` and removes acknowledged IDs.
    public func flushOfflineTurns(
        from outbox: OfflineOutboxQueue,
        deviceId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> OfflineTurnSyncOutcome {
        let pending = await outbox.pendingOfflineTurns()
        guard !pending.isEmpty else { return .empty }
        let outcome = await syncOfflineTurns(pending, deviceId: deviceId, using: source, transport: transport)
        if case let .synced(response) = outcome, !response.syncedTurnIds.isEmpty {
            await outbox.removeOfflineTurns(ids: Set(response.syncedTurnIds))
        }
        return outcome
    }
}
