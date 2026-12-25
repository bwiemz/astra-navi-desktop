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
    case pcOnlyApproval(String)
    case freshBiometricRequired(maxAgeMs: Int)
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
/// via `PinnedSessionDelegate`), never over the unpinned system shared session.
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

        /// The answer waits in the queue, if there is one and the PC it was given to is still
        /// the paired one.
        func kept(after sent: StationCredentials) async -> ApprovalSubmitOutcome? {
            guard let queued = await fallbackOutbox?.enqueueApproval(
                id: id, allow: allow, title: title, after: sent, from: source
            ) else {
                return nil
            }
            return .queuedOffline(queued)
        }

        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        if credentials.session == nil {
            if let waiting = await kept(after: credentials) { return waiting }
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
                    if let waiting = await kept(after: credentials) { return waiting }
                    return .unreachable("Invalid HTTP response from Station.")
                }
                data = body
                http = answered
            } catch {
                if let waiting = await kept(after: credentials) { return waiting }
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

            if http.statusCode == 403,
               let pcOnlyReason = HybridRecoveryClient.parsePcOnlyApprovalReason(from: data)
            {
                return .pcOnlyApproval(pcOnlyReason)
            }

            if let maxAgeMs = BiometricStepUpPolicy.parseFreshBiometricChallenge(
                status: http.statusCode,
                data: data
            ) {
                return .freshBiometricRequired(maxAgeMs: maxAgeMs)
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
                if let waiting = await kept(after: credentials) { return waiting }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            let answer = OfflineOutboxQueue.answer(forStatus: http.statusCode, need: need)
            if answer == .later {
                if let waiting = await kept(after: credentials) { return waiting }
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
        guard let credentials = await source.credentials() else {
            return .unpaired
        }
        return await sync(turns, deviceId: deviceId, with: credentials, renewedBy: source, transport: transport)
    }

    /// `turns` belong to the PC of `first`: they go there and nowhere else.
    private func sync(
        _ turns: [OfflineTurnPayload],
        deviceId: String?,
        with first: StationCredentials,
        renewedBy source: any StationSessionSource,
        transport: StationTransport
    ) async -> OfflineTurnSyncOutcome {
        guard first.session != nil else {
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }
        var credentials = first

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
        guard await !outbox.pendingOfflineTurns().isEmpty else { return .empty }
        guard let credentials = await source.credentials() else { return .unpaired }
        let pending = await outbox.pendingOfflineTurns(for: credentials.pin)
        guard !pending.isEmpty else { return .empty }
        let outcome = await sync(
            pending,
            deviceId: deviceId,
            with: credentials,
            renewedBy: source,
            transport: transport
        )
        if case let .synced(response) = outcome, !response.syncedTurnIds.isEmpty {
            await outbox.removeOfflineTurns(ids: Set(response.syncedTurnIds))
        }
        return outcome
    }

    // MARK: - Phase 1-2 Handoff, Hybrid Recovery & Biometric Step-Up Facade

    private let handoffClient = HandoffContinuityClient()
    private let recoveryClient = HybridRecoveryClient()

    /// Polls `GET /api/handoff/pending` (Bearer-only, pinned TLS) for pending PC-lock handoffs.
    public func fetchPendingHandoff(
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffPendingOutcome {
        await handoffClient.fetchPendingHandoff(using: source, transport: transport)
    }

    /// Claims a single-use `"Continue with Astra"` handoff ticket via `POST /api/handoff`.
    public func claimHandoff(
        ticketId: String,
        endpoint: HandoffEndpoint = .mobile,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffClaimOutcome {
        await handoffClient.claimHandoff(
            ticketId: ticketId,
            endpoint: endpoint,
            using: source,
            transport: transport
        )
    }

    /// Reads the scrubbed live mirrored thread via `GET /api/handoff/thread`.
    public func fetchHandoffThread(
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> HandoffThreadOutcome {
        await handoffClient.fetchThread(using: source, transport: transport)
    }

    /// Reads the owner's unified Mission Inbox (`GET /api/mission/inbox`).
    public func fetchMissionInbox(
        taskId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxResponse, HybridRecoveryError> {
        await recoveryClient.fetchMissionInbox(taskId: taskId, using: source, transport: transport)
    }

    /// Submits a Phase 2 Hybrid Recovery proposal decision (`decide_recovery`) enforcing
    /// client-side `<= 2` attempt cap and fail-closed `pcOnly` checks.
    public func decideRecovery(
        proposal: HybridRecoveryProposal,
        allow: Bool,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxActResponse, HybridRecoveryError> {
        await recoveryClient.decideRecovery(
            proposal: proposal,
            allow: allow,
            using: source,
            transport: transport
        )
    }

    /// Submits `POST /api/mission/inbox/act { action: "decide_recovery", proposalId, allow }`.
    public func decideRecovery(
        proposalId: String,
        allow: Bool,
        taskId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxActResponse, HybridRecoveryError> {
        await recoveryClient.decideRecovery(
            proposalId: proposalId,
            allow: allow,
            taskId: taskId,
            using: source,
            transport: transport
        )
    }

    /// Refreshes `<= 5m` fresh biometric verification via `POST /unlock { key }` using `policy`.
    public func refreshBiometricStepUp(
        policy: BiometricStepUpPolicy,
        unlockKey: String? = nil,
        using source: any StationSessionSource,
        onSessionUpdated: (@Sendable (StationPageBridge.HandOver) async -> Void)? = nil,
        transport: StationTransport = .pinned
    ) async -> BiometricStepUpOutcome {
        await policy.refreshFreshAuth(
            unlockKey: unlockKey,
            using: source,
            onSessionUpdated: onSessionUpdated,
            transport: transport
        )
    }
}

/// Companion client alias for cross-surface consistency across iOS & watchOS.
public typealias WatchCompanionClient = WatchApprovalClient
