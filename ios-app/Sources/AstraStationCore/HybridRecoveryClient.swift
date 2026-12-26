import Foundation

/// Lifecycle state of a Phase 2 Hybrid `MissionBoard` recovery proposal.
/// Matches `HybridRecoveryStatus` in desktop `src/shared/missionInbox.ts`.
public enum HybridRecoveryStatus: String, Codable, Equatable, Sendable {
    case pending
    case approved
    case denied
    case expired
}

/// Structured Phase 2 MissionBoard recovery proposal emitted when a mission step fails and
/// a bounded revised step (`<= 2` attempts max) requires explicit human approval.
/// Matches `HybridRecoveryProposal` in desktop `src/shared/missionInbox.ts`.
public struct HybridRecoveryProposal: Codable, Identifiable, Equatable, Sendable {
    public static let hardMaxAttempts = 2
    public static let pcOnlyDefaultReason =
        "Approve sensitive, key, or mission-resume actions directly on your PC."

    public let proposalId: String
    public let missionId: String
    public let taskId: String
    public let stepNumber: Int
    public let totalSteps: Int
    public let failedStepTitle: String
    public let failureReason: String
    public let proposedStepTitle: String
    public let proposedToolName: String
    public let proposedCommandPreview: String
    public let recoveryAttempt: Int
    public let maxAttempts: Int
    public let sensitive: Bool
    public let pcOnly: Bool
    public let approvalId: String?
    public let status: HybridRecoveryStatus
    public let createdAt: String
    public let resolvedAt: String?
    public let resolvedVia: String?
    /// What the PC has checked about it; nil from a PC that does not say.
    public let facts: QuestionFacts?

    enum CodingKeys: String, CodingKey {
        case proposalId
        case missionId
        case taskId
        case stepNumber
        case totalSteps
        case failedStepTitle
        case failureReason
        case proposedStepTitle
        case proposedToolName
        case proposedCommandPreview
        case recoveryAttempt
        case maxAttempts
        case sensitive
        case pcOnly
        case approvalId
        case status
        case createdAt
        case resolvedAt
        case resolvedVia
        case facts
    }

    public var id: String { proposalId }

    public init(
        proposalId: String,
        missionId: String,
        taskId: String,
        stepNumber: Int,
        totalSteps: Int,
        failedStepTitle: String,
        failureReason: String,
        proposedStepTitle: String,
        proposedToolName: String,
        proposedCommandPreview: String,
        recoveryAttempt: Int,
        maxAttempts: Int = HybridRecoveryProposal.hardMaxAttempts,
        sensitive: Bool = false,
        pcOnly: Bool = false,
        approvalId: String? = nil,
        status: HybridRecoveryStatus = .pending,
        createdAt: String = "",
        resolvedAt: String? = nil,
        resolvedVia: String? = nil,
        facts: QuestionFacts? = nil
    ) {
        self.proposalId = proposalId
        self.missionId = missionId
        self.taskId = taskId
        self.stepNumber = stepNumber
        self.totalSteps = totalSteps
        self.failedStepTitle = failedStepTitle
        self.failureReason = failureReason
        self.proposedStepTitle = proposedStepTitle
        self.proposedToolName = proposedToolName
        self.proposedCommandPreview = proposedCommandPreview
        self.recoveryAttempt = recoveryAttempt
        self.maxAttempts = maxAttempts
        self.sensitive = sensitive
        self.pcOnly = pcOnly
        self.approvalId = approvalId
        self.status = status
        self.createdAt = createdAt
        self.resolvedAt = resolvedAt
        self.resolvedVia = resolvedVia
        self.facts = facts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let checked = QuestionFacts.on(c, forKey: .facts)
        proposalId = try c.decode(String.self, forKey: .proposalId)
        missionId = try c.decodeIfPresent(String.self, forKey: .missionId) ?? ""
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? ""
        stepNumber = try c.decodeIfPresent(Int.self, forKey: .stepNumber) ?? 1
        totalSteps = try c.decodeIfPresent(Int.self, forKey: .totalSteps) ?? max(1, stepNumber)
        failedStepTitle = try c.decodeIfPresent(String.self, forKey: .failedStepTitle) ?? ""
        failureReason = try c.decodeIfPresent(String.self, forKey: .failureReason) ?? ""
        proposedStepTitle = try c.decodeIfPresent(String.self, forKey: .proposedStepTitle) ?? ""
        proposedToolName = try c.decodeIfPresent(String.self, forKey: .proposedToolName) ?? ""
        proposedCommandPreview = try c.decodeIfPresent(String.self, forKey: .proposedCommandPreview) ?? ""
        recoveryAttempt = try c.decodeIfPresent(Int.self, forKey: .recoveryAttempt) ?? 1
        maxAttempts = try c.decodeIfPresent(Int.self, forKey: .maxAttempts) ?? Self.hardMaxAttempts
        sensitive = try c.decodeIfPresent(Bool.self, forKey: .sensitive) ?? false
        pcOnly = try c.decodeIfPresent(Bool.self, forKey: .pcOnly) ?? false || checked.onlyAtPC
        approvalId = try c.decodeIfPresent(String.self, forKey: .approvalId)
        status = try c.decodeIfPresent(HybridRecoveryStatus.self, forKey: .status) ?? .pending
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        resolvedAt = try c.decodeIfPresent(String.self, forKey: .resolvedAt)
        resolvedVia = try c.decodeIfPresent(String.self, forKey: .resolvedVia)
        facts = checked.facts
    }

    /// True iff `recoveryAttempt` and `maxAttempts` obey the hard `<= 2` attempt ceiling.
    public var isWithinAttemptCap: Bool {
        maxAttempts >= 1
            && maxAttempts <= Self.hardMaxAttempts
            && recoveryAttempt >= 1
            && recoveryAttempt <= min(maxAttempts, Self.hardMaxAttempts)
    }

    /// The longest preview the PC sends (`MAX_PREVIEW_CHARS` in `src/core/missionInbox.ts`). It
    /// cuts a longer one there without saying so.
    public static let previewLimit = 500

    /// True when the command may go on after what is shown. Nobody can agree to what they
    /// can't read, so such a step is answered at the PC.
    public var mayBeCutShort: Bool {
        proposedCommandPreview.utf16.count >= Self.previewLimit
    }

    /// Clamped display cap (`1...2`).
    public var boundedMaxAttempts: Int {
        max(1, min(maxAttempts, Self.hardMaxAttempts))
    }

    /// Fail-closed PC-only classification matching desktop `isPcOnlyRecoveryProposal` in
    /// `src/core/missionInbox.ts`. Any proposal marked `pcOnly` or `sensitive`, or mentioning
    /// keys, credentials, secrets, signing, keyring/keychain/keystore, `mission_resume`, or
    /// crash-recovery MUST remain PC-only (`effectivePcOnly == true`).
    public var effectivePcOnly: Bool {
        if pcOnly || sensitive { return true }
        return Self.matchesPcOnlyText([
            failedStepTitle,
            failureReason,
            proposedStepTitle,
            proposedToolName,
            proposedCommandPreview,
        ])
    }

    /// Standard iOS prompt heading matching desktop & PWA wording.
    public var promptHeadline: String {
        "Step \(stepNumber) failed \u{2014} Approve revised step? (Attempt \(recoveryAttempt)/\(boundedMaxAttempts))"
    }

    /// Compact Apple Watch heading.
    public var compactHeadline: String {
        "Step \(stepNumber) failed (Attempt \(recoveryAttempt)/\(boundedMaxAttempts))"
    }

    private static let pcOnlySingleTokens: Set<String> = [
        "key",
        "keys",
        "recovery",
        "secret",
        "secrets",
        "signing",
        "keyring",
        "credential",
        "credentials",
        "passphrase",
        "keychain",
        "keystore",
        "mission_resume",
        "crash_recovery",
    ]

    /// Tokenizes ASCII alphanumeric/underscore/hyphen spans and checks PC-only keywords
    /// with the same word-boundary semantics as `PC_ONLY_RECOVERY_RE` in `src/core/missionInbox.ts`.
    public static func matchesPcOnlyText(_ fields: [String]) -> Bool {
        for raw in fields where !raw.isEmpty {
            let lower = raw.lowercased()
            if lower.contains("mission_resume")
                || lower.contains("mission-resume")
                || lower.contains("mission resume")
                || lower.contains("crash_recovery")
                || lower.contains("crash-recovery")
                || lower.contains("crash recovery")
            {
                return true
            }
            var token = ""
            for scalar in lower.unicodeScalars {
                let v = scalar.value
                let isAlnum = (v >= 0x30 && v <= 0x39) || (v >= 0x61 && v <= 0x7A)
                if isAlnum {
                    token.unicodeScalars.append(scalar)
                } else {
                    if !token.isEmpty {
                        if pcOnlySingleTokens.contains(token) { return true }
                        token.removeAll(keepingCapacity: true)
                    }
                }
            }
            if !token.isEmpty, pcOnlySingleTokens.contains(token) {
                return true
            }
        }
        return false
    }
}

/// Minimal Bearer-safe owner recovery summary returned inside `GET /api/companion/state`.
/// Contains zero `failureReason`, tool name, or command prose when no `X-Session` is attached.
/// Matches `HybridRecoverySummary` in desktop `src/shared/missionInbox.ts`.
public struct HybridRecoverySummary: Codable, Identifiable, Equatable, Sendable {
    public let proposalId: String
    public let stepNumber: Int
    public let totalSteps: Int
    public let failedStepTitle: String
    public let proposedStepTitle: String
    public let recoveryAttempt: Int
    public let maxAttempts: Int
    public let pcOnly: Bool

    enum CodingKeys: String, CodingKey {
        case proposalId
        case stepNumber
        case totalSteps
        case failedStepTitle
        case proposedStepTitle
        case recoveryAttempt
        case maxAttempts
        case pcOnly
    }

    public var id: String { proposalId }

    public init(
        proposalId: String,
        stepNumber: Int,
        totalSteps: Int,
        failedStepTitle: String,
        proposedStepTitle: String,
        recoveryAttempt: Int,
        maxAttempts: Int = HybridRecoveryProposal.hardMaxAttempts,
        pcOnly: Bool = false
    ) {
        self.proposalId = proposalId
        self.stepNumber = stepNumber
        self.totalSteps = totalSteps
        self.failedStepTitle = failedStepTitle
        self.proposedStepTitle = proposedStepTitle
        self.recoveryAttempt = recoveryAttempt
        self.maxAttempts = maxAttempts
        self.pcOnly = pcOnly
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        proposalId = try c.decode(String.self, forKey: .proposalId)
        stepNumber = try c.decodeIfPresent(Int.self, forKey: .stepNumber) ?? 1
        totalSteps = try c.decodeIfPresent(Int.self, forKey: .totalSteps) ?? max(1, stepNumber)
        failedStepTitle = try c.decodeIfPresent(String.self, forKey: .failedStepTitle) ?? ""
        proposedStepTitle = try c.decodeIfPresent(String.self, forKey: .proposedStepTitle) ?? ""
        recoveryAttempt = try c.decodeIfPresent(Int.self, forKey: .recoveryAttempt) ?? 1
        maxAttempts = try c.decodeIfPresent(Int.self, forKey: .maxAttempts) ?? HybridRecoveryProposal.hardMaxAttempts
        pcOnly = try c.decodeIfPresent(Bool.self, forKey: .pcOnly) ?? false
    }

    public var effectivePcOnly: Bool {
        pcOnly || HybridRecoveryProposal.matchesPcOnlyText([failedStepTitle, proposedStepTitle])
    }

    public var compactHeadline: String {
        let cap = max(1, min(maxAttempts, HybridRecoveryProposal.hardMaxAttempts))
        return "Step \(stepNumber) failed (Attempt \(recoveryAttempt)/\(cap))"
    }
}

/// Active objective inside `MissionInboxSnapshot`.
public struct MissionInboxObjective: Codable, Equatable, Sendable {
    public let taskId: String
    public let missionId: String?
    public let title: String
    public let summary: String
    public let status: String
    public let progress: String
    public let updatedAt: String

    public init(
        taskId: String,
        missionId: String? = nil,
        title: String,
        summary: String = "",
        status: String = "running",
        progress: String = "",
        updatedAt: String = ""
    ) {
        self.taskId = taskId
        self.missionId = missionId
        self.title = title
        self.summary = summary
        self.status = status
        self.progress = progress
        self.updatedAt = updatedAt
    }
}

/// Explicitly verified outcome inside `MissionInboxSnapshot`.
public struct MissionInboxVerifiedOutcome: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let taskId: String
    public let label: String
    public let detail: String
    public let verifiedAt: String
    public let artifactPath: String?

    public init(
        id: String,
        taskId: String,
        label: String,
        detail: String,
        verifiedAt: String,
        artifactPath: String? = nil
    ) {
        self.id = id
        self.taskId = taskId
        self.label = label
        self.detail = detail
        self.verifiedAt = verifiedAt
        self.artifactPath = artifactPath
    }
}

/// Pending decision inside `MissionInboxSnapshot`.
public struct MissionInboxDecision: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let taskId: String
    public let kind: String
    public let prompt: String
    public let options: [String]
    public let approvalId: String?
    public let proposalId: String?
    public let pcOnly: Bool?
    public let sensitive: Bool?
    public let createdAt: String
    public let resolvedAt: String?
    public let resolution: String?

    public init(
        id: String,
        taskId: String,
        kind: String,
        prompt: String,
        options: [String] = [],
        approvalId: String? = nil,
        proposalId: String? = nil,
        pcOnly: Bool? = nil,
        sensitive: Bool? = nil,
        createdAt: String = "",
        resolvedAt: String? = nil,
        resolution: String? = nil
    ) {
        self.id = id
        self.taskId = taskId
        self.kind = kind
        self.prompt = prompt
        self.options = options
        self.approvalId = approvalId
        self.proposalId = proposalId
        self.pcOnly = pcOnly
        self.sensitive = sensitive
        self.createdAt = createdAt
        self.resolvedAt = resolvedAt
        self.resolution = resolution
    }
}

/// Unified Mission Inbox snapshot returned by `GET /api/mission/inbox` and `POST /api/mission/inbox/act`.
public struct MissionInboxSnapshot: Codable, Equatable, Sendable {
    public let version: Int
    public let activeObjective: MissionInboxObjective?
    public let verifiedOutcomes: [MissionInboxVerifiedOutcome]
    public let nextDecision: MissionInboxDecision?
    public let recoveryProposals: [HybridRecoveryProposal]
    public let lastActionableTaskId: String?
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case version
        case activeObjective
        case verifiedOutcomes
        case nextDecision
        case recoveryProposals
        case lastActionableTaskId
        case updatedAt
    }

    public init(
        version: Int = 1,
        activeObjective: MissionInboxObjective? = nil,
        verifiedOutcomes: [MissionInboxVerifiedOutcome] = [],
        nextDecision: MissionInboxDecision? = nil,
        recoveryProposals: [HybridRecoveryProposal] = [],
        lastActionableTaskId: String? = nil,
        updatedAt: String = ""
    ) {
        self.version = version
        self.activeObjective = activeObjective
        self.verifiedOutcomes = verifiedOutcomes
        self.nextDecision = nextDecision
        self.recoveryProposals = recoveryProposals
        self.lastActionableTaskId = lastActionableTaskId
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        activeObjective = try c.decodeIfPresent(MissionInboxObjective.self, forKey: .activeObjective)
        verifiedOutcomes = try c.decodeIfPresent([MissionInboxVerifiedOutcome].self, forKey: .verifiedOutcomes) ?? []
        nextDecision = try c.decodeIfPresent(MissionInboxDecision.self, forKey: .nextDecision)
        recoveryProposals = try c.decodeIfPresent([HybridRecoveryProposal].self, forKey: .recoveryProposals) ?? []
        lastActionableTaskId = try c.decodeIfPresent(String.self, forKey: .lastActionableTaskId)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    /// Pending hybrid recovery proposals still awaiting approval or denial.
    public var pendingRecoveryProposals: [HybridRecoveryProposal] {
        recoveryProposals.filter { $0.status == .pending }
    }
}

/// Spoken/visual summary returned beside `inbox` on `GET /api/mission/inbox`.
public struct WhereWereWeReport: Codable, Equatable, Sendable {
    public let taskId: String?
    public let objective: MissionInboxObjective?
    public let verified: [MissionInboxVerifiedOutcome]
    public let nextDecision: MissionInboxDecision?
    public let spokenSummary: String

    enum CodingKeys: String, CodingKey {
        case taskId
        case objective
        case verified
        case nextDecision
        case spokenSummary
    }

    public init(
        taskId: String? = nil,
        objective: MissionInboxObjective? = nil,
        verified: [MissionInboxVerifiedOutcome] = [],
        nextDecision: MissionInboxDecision? = nil,
        spokenSummary: String = ""
    ) {
        self.taskId = taskId
        self.objective = objective
        self.verified = verified
        self.nextDecision = nextDecision
        self.spokenSummary = spokenSummary
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        objective = try c.decodeIfPresent(MissionInboxObjective.self, forKey: .objective)
        verified = try c.decodeIfPresent([MissionInboxVerifiedOutcome].self, forKey: .verified) ?? []
        nextDecision = try c.decodeIfPresent(MissionInboxDecision.self, forKey: .nextDecision)
        spokenSummary = try c.decodeIfPresent(String.self, forKey: .spokenSummary) ?? ""
    }
}

/// Wire payload of `GET /api/mission/inbox`.
public struct MissionInboxResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let inbox: MissionInboxSnapshot
    public let whereWereWe: WhereWereWeReport?

    enum CodingKeys: String, CodingKey {
        case ok
        case inbox
        case whereWereWe
    }

    public init(ok: Bool = true, inbox: MissionInboxSnapshot, whereWereWe: WhereWereWeReport? = nil) {
        self.ok = ok
        self.inbox = inbox
        self.whereWereWe = whereWereWe
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        inbox = try c.decode(MissionInboxSnapshot.self, forKey: .inbox)
        whereWereWe = try c.decodeIfPresent(WhereWereWeReport.self, forKey: .whereWereWe)
    }
}

/// Resolution details returned when `POST /api/mission/inbox/act` resolves a recovery proposal.
public struct HybridRecoveryResolution: Codable, Equatable, Sendable {
    public let proposalId: String
    public let allowed: Bool
    public let status: HybridRecoveryStatus
    public let via: String?
    public let proposal: HybridRecoveryProposal

    public init(
        proposalId: String,
        allowed: Bool,
        status: HybridRecoveryStatus,
        via: String? = nil,
        proposal: HybridRecoveryProposal
    ) {
        self.proposalId = proposalId
        self.allowed = allowed
        self.status = status
        self.via = via
        self.proposal = proposal
    }
}

/// Wire payload of `POST /api/mission/inbox/act`.
public struct MissionInboxActResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let action: String
    public let taskId: String?
    public let message: String
    public let error: String?
    public let snapshot: MissionInboxSnapshot
    public let recoveryResolved: HybridRecoveryResolution?

    enum CodingKeys: String, CodingKey {
        case ok
        case action
        case taskId
        case message
        case error
        case snapshot
        case recoveryResolved
    }

    public init(
        ok: Bool,
        action: String,
        taskId: String? = nil,
        message: String,
        error: String? = nil,
        snapshot: MissionInboxSnapshot,
        recoveryResolved: HybridRecoveryResolution? = nil
    ) {
        self.ok = ok
        self.action = action
        self.taskId = taskId
        self.message = message
        self.error = error
        self.snapshot = snapshot
        self.recoveryResolved = recoveryResolved
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        action = try c.decodeIfPresent(String.self, forKey: .action) ?? "decide_recovery"
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        message = try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        error = try c.decodeIfPresent(String.self, forKey: .error)
        snapshot = try c.decodeIfPresent(MissionInboxSnapshot.self, forKey: .snapshot) ?? MissionInboxSnapshot()
        recoveryResolved = try c.decodeIfPresent(HybridRecoveryResolution.self, forKey: .recoveryResolved)
    }
}

/// Typed errors surfaced by `HybridRecoveryClient`.
public enum HybridRecoveryError: Error, Equatable, Sendable {
    /// Station returned `401 { need: "fresh-biometric", maxAgeMs }`: user must complete
    /// Face ID / Touch ID (`POST /unlock`) or re-authenticate within 5 minutes.
    case freshBiometricRequired(maxAgeMs: Int)
    /// Station returned `403 { error: "pc-only-approval", reason }` (or proposal classified as
    /// PC-only locally): sensitive, key, or mission-resume recovery MUST be approved on PC.
    case pcOnlyApproval(reason: String)
    /// Proposal exceeds the hard `<= 2` recovery attempts ceiling.
    case maxAttemptsExceeded(attempt: Int, maxAttempts: Int)
    /// Non-owner household `member` attempted an owner-only Mission Inbox route (`403`).
    case ownerOnlyForbidden(String)
    /// Session missing or expired (`401 { need: "sign-in" }`).
    case signInRequired(String)
    /// Device is not paired with a Station.
    case unpaired
    /// Proposal already resolved or no longer active (`409`).
    case conflict(String)
    /// Other Station refusal.
    case refused(status: Int, reason: String)
    /// Transport / TLS pinning / reachability failure.
    case unreachable(String)
}

/// Cross-platform client for Phase 2 Hybrid `MissionBoard` Recovery proposals (`GET /api/mission/inbox`
/// & `POST /api/mission/inbox/act { action: "decide_recovery", proposalId, allow }`).
///
/// Enforces pinned TLS (`StationTransport.pinned`), `maxAttempts <= 2`, fail-closed `pcOnly`
/// classification, household `member` `403` handling, and typed `401 fresh-biometric` /
/// `403 pc-only-approval` errors.
public actor HybridRecoveryClient {
    public static let pcOnlyErrorCode = "pc-only-approval"

    public init() {}

    /// Fetches the owner's unified Mission Inbox (`GET /api/mission/inbox`, Bearer + `X-Session`).
    public func fetchMissionInbox(
        taskId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxResponse, HybridRecoveryError> {
        guard var credentials = await source.credentials() else {
            return .failure(.unpaired)
        }
        guard credentials.session != nil else {
            return .failure(.signInRequired(OfflineOutboxQueue.signInNotice))
        }

        let queryItems: [URLQueryItem]?
        if let cleanTask = taskId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cleanTask.isEmpty
        {
            queryItems = [URLQueryItem(name: "taskId", value: cleanTask)]
        } else {
            queryItems = nil
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.get(
                path: StationRequests.missionInboxPath,
                credentials: credentials,
                requireSession: true,
                queryItems: queryItems
            ) else {
                return .failure(.signInRequired(OfflineOutboxQueue.signInNotice))
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return .failure(.unreachable("Invalid HTTP response from Station."))
                }
                data = body
                http = answered
            } catch {
                return .failure(.unreachable(error.localizedDescription))
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(MissionInboxResponse.self, from: data) else {
                    return .failure(.refused(status: http.statusCode, reason: "Could not decode Mission Inbox response."))
                }
                return .success(decoded)
            }

            if http.statusCode == 403 {
                return .failure(.ownerOnlyForbidden(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)))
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
                return .failure(.signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                return .failure(.signInRequired(reason))
            }
            return .failure(.refused(status: http.statusCode, reason: reason))
        }
    }

    /// Submits a recovery proposal decision using the full `HybridRecoveryProposal` struct,
    /// enforcing client-side `<= 2` attempt cap and fail-closed `pcOnly` blocking before sending.
    public func decideRecovery(
        proposal: HybridRecoveryProposal,
        allow: Bool,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxActResponse, HybridRecoveryError> {
        guard proposal.isWithinAttemptCap else {
            return .failure(
                .maxAttemptsExceeded(
                    attempt: proposal.recoveryAttempt,
                    maxAttempts: proposal.maxAttempts
                )
            )
        }
        if proposal.effectivePcOnly {
            return .failure(.pcOnlyApproval(reason: HybridRecoveryProposal.pcOnlyDefaultReason))
        }
        if allow, proposal.mayBeCutShort {
            return .failure(.pcOnlyApproval(reason: "The command is too long to be shown here whole."))
        }
        return await decideRecovery(
            proposalId: proposal.proposalId,
            allow: allow,
            taskId: proposal.taskId.isEmpty ? nil : proposal.taskId,
            using: source,
            transport: transport
        )
    }

    /// Submits `POST /api/mission/inbox/act { action: "decide_recovery", proposalId, allow }`
    /// over SHA-256 pinned TLS. Surfaces `.freshBiometricRequired(maxAgeMs:)` on `401 fresh-biometric`
    /// and `.pcOnlyApproval(reason:)` on `403 pc-only-approval`.
    public func decideRecovery(
        proposalId: String,
        allow: Bool,
        taskId: String? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxActResponse, HybridRecoveryError> {
        let cleanProposalId = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanProposalId.isEmpty else {
            return .failure(.refused(status: 400, reason: "Recovery proposalId is required."))
        }
        guard var credentials = await source.credentials() else {
            return .failure(.unpaired)
        }
        guard credentials.session != nil else {
            return .failure(.signInRequired(OfflineOutboxQueue.signInNotice))
        }

        var payload: [String: Any] = [
            "action": "decide_recovery",
            "proposalId": cleanProposalId,
            "allow": allow,
        ]
        if let cleanTask = taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanTask.isEmpty {
            payload["taskId"] = cleanTask
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = StationRequests.post(
                path: StationRequests.missionInboxActPath,
                json: payload,
                credentials: credentials
            ) else {
                return .failure(.signInRequired(OfflineOutboxQueue.signInNotice))
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return .failure(.unreachable("Invalid HTTP response from Station."))
                }
                data = body
                http = answered
            } catch {
                return .failure(.unreachable(error.localizedDescription))
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(MissionInboxActResponse.self, from: data) else {
                    return .failure(.refused(status: http.statusCode, reason: "Could not decode decide_recovery response."))
                }
                return .success(decoded)
            }

            if let maxAgeMs = BiometricStepUpPolicy.parseFreshBiometricChallenge(status: http.statusCode, data: data) {
                return .failure(.freshBiometricRequired(maxAgeMs: maxAgeMs))
            }

            if http.statusCode == 403 {
                if let pcReason = Self.parsePcOnlyApprovalReason(from: data) {
                    return .failure(.pcOnlyApproval(reason: pcReason))
                }
                return .failure(.ownerOnlyForbidden(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)))
            }

            if http.statusCode == 409 {
                return .failure(.conflict(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)))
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
                return .failure(.signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                return .failure(.signInRequired(reason))
            }
            return .failure(.refused(status: http.statusCode, reason: reason))
        }
    }

    /// Executes `decideRecovery` and, if the Station answers `401 { need: "fresh-biometric" }`,
    /// invokes `stepUpPolicy.refreshFreshAuth(...)` via `POST /unlock` and retries once.
    public func decideRecoveryWithStepUp(
        proposalId: String,
        allow: Bool,
        taskId: String? = nil,
        stepUpPolicy: BiometricStepUpPolicy,
        unlockKeyProvider: @Sendable () async -> String?,
        onSessionUpdated: (@Sendable (StationPageBridge.HandOver) async -> Void)? = nil,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> Result<MissionInboxActResponse, HybridRecoveryError> {
        let initial = await decideRecovery(
            proposalId: proposalId,
            allow: allow,
            taskId: taskId,
            using: source,
            transport: transport
        )
        guard case let .failure(.freshBiometricRequired(maxAgeMs)) = initial else {
            return initial
        }
        guard let key = await unlockKeyProvider() else {
            return .failure(.freshBiometricRequired(maxAgeMs: maxAgeMs))
        }
        let refreshed = await stepUpPolicy.refreshFreshAuth(
            unlockKey: key,
            using: source,
            onSessionUpdated: onSessionUpdated,
            transport: transport
        )
        switch refreshed {
        case .refreshed:
            return await decideRecovery(
                proposalId: proposalId,
                allow: allow,
                taskId: taskId,
                using: source,
                transport: transport
            )
        case let .revokedUnlockKey(reason):
            return .failure(.signInRequired(reason))
        case .missingUnlockKey:
            return .failure(.freshBiometricRequired(maxAgeMs: maxAgeMs))
        case .unpaired:
            return .failure(.unpaired)
        case let .rateLimited(reason):
            return .failure(.refused(status: 429, reason: reason))
        case let .refused(status, reason):
            return .failure(.refused(status: status, reason: reason))
        case let .unreachable(reason):
            return .failure(.unreachable(reason))
        }
    }

    /// Extracts the reason message when Station rejects a remote approval/recovery with
    /// `403 { error: "pc-only-approval", reason }`.
    public static func parsePcOnlyApprovalReason(from data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let err = obj["error"] as? String,
              err == pcOnlyErrorCode
        else {
            return nil
        }
        if let reason = obj["reason"] as? String, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return reason.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return HybridRecoveryProposal.pcOnlyDefaultReason
    }
}
