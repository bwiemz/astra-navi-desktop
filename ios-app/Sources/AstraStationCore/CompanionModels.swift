import Foundation

/// Astra's canonical moods matching `MOODS` in desktop `src/shared/ipc.ts`.
public enum AstraMood: String, Codable, CaseIterable, Sendable {
    case neutral
    case happy
    case excited
    case thinking
    case surprised
    case worried
    case smug
    case sad

    /// Parses a wire mood string, falling back to `.neutral` for unknown values.
    public init(lossy raw: String?) {
        guard let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              let matched = AstraMood(rawValue: cleaned)
        else {
            self = .neutral
            return
        }
        self = matched
    }

    /// Accent hex matching `STATION_STYLE` in desktop `src/core/stationPageStyle.ts`.
    public var accentHex: UInt32 {
        switch self {
        case .neutral: return 0xFFFDF6 // --paper
        case .happy, .excited: return 0xFFE27A // --lemon
        case .thinking: return 0x59C8F5 // --sky
        case .smug, .surprised: return 0xFF6FA3 // --blush
        case .worried, .sad: return 0xC9CBE0 // --haze
        }
    }

    /// Plain-language mood label for widgets and VoiceOver.
    public var displayLabel: String {
        switch self {
        case .neutral: return "Calm"
        case .happy: return "Happy"
        case .excited: return "Excited"
        case .thinking: return "Thinking"
        case .surprised: return "Surprised"
        case .worried: return "Worried"
        case .smug: return "Playful"
        case .sad: return "Quiet"
        }
    }
}

/// High-level companion status shown on iOS Home-Screen Widgets and Apple Watch Complications.
public enum CompanionDisplayStatus: String, Codable, Equatable, Sendable {
    case approvalWaiting = "Approval waiting"
    case recoveryWaiting = "Recovery waiting"
    case handoffReady = "Continue with Astra"
    case missionRunning = "Mission running"
    case thinking = "Thinking"
    case ready = "Ready"
    case offline = "Offline"
}

/// Active pinned mission summary returned by `GET /api/companion/state`.
public struct CompanionActiveMission: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let state: String
    public let doneSteps: Int
    public let totalSteps: Int
    public let wake: String?

    public init(
        id: String,
        title: String,
        state: String,
        doneSteps: Int,
        totalSteps: Int,
        wake: String? = nil
    ) {
        self.id = id
        self.title = title
        self.state = state
        self.doneSteps = doneSteps
        self.totalSteps = totalSteps
        self.wake = wake
    }

    /// Fractional progress in `0...1`.
    public var progress: Double {
        guard totalSteps > 0 else { return 0 }
        return min(1.0, max(0.0, Double(doneSteps) / Double(totalSteps)))
    }
}

/// Mission approval card matching `StationApprovalCard` in desktop `src/core/station.ts`.
public struct ApprovalCard: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let mission: String
    public let missionId: String
    public let step: Int
    public let steps: Int
    public let title: String
    public let whereLocation: String
    public let command: String
    public let reason: String
    public let askedAt: String
    public let pcOnly: Bool?
    public let sensitive: Bool?
    public let missionResume: Bool?
    public let kind: String?
    public let category: String?
    /// What the PC has checked about it; nil from a PC that does not say.
    public let facts: QuestionFacts?

    enum CodingKeys: String, CodingKey {
        case id
        case mission
        case missionId
        case step
        case steps
        case title
        case whereLocation = "where"
        case command
        case reason
        case askedAt
        case pcOnly
        case sensitive
        case missionResume
        case kind
        case category
        case facts
    }

    public init(
        id: String,
        mission: String,
        missionId: String,
        step: Int,
        steps: Int,
        title: String,
        whereLocation: String,
        command: String,
        reason: String,
        askedAt: String,
        pcOnly: Bool? = nil,
        sensitive: Bool? = nil,
        missionResume: Bool? = nil,
        kind: String? = nil,
        category: String? = nil,
        facts: QuestionFacts? = nil
    ) {
        self.id = id
        self.mission = mission
        self.missionId = missionId
        self.step = step
        self.steps = steps
        self.title = title
        self.whereLocation = whereLocation
        self.command = command
        self.reason = reason
        self.askedAt = askedAt
        self.pcOnly = pcOnly
        self.sensitive = sensitive
        self.missionResume = missionResume
        self.kind = kind
        self.category = category
        self.facts = facts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let checked = QuestionFacts.on(c, forKey: .facts)
        id = try c.decode(String.self, forKey: .id)
        mission = try c.decode(String.self, forKey: .mission)
        missionId = try c.decode(String.self, forKey: .missionId)
        step = try c.decode(Int.self, forKey: .step)
        steps = try c.decode(Int.self, forKey: .steps)
        title = try c.decode(String.self, forKey: .title)
        whereLocation = try c.decode(String.self, forKey: .whereLocation)
        command = try c.decode(String.self, forKey: .command)
        reason = try c.decode(String.self, forKey: .reason)
        askedAt = try c.decode(String.self, forKey: .askedAt)
        let marked = try c.decodeIfPresent(Bool.self, forKey: .pcOnly)
        pcOnly = checked.onlyAtPC ? true : marked
        sensitive = try c.decodeIfPresent(Bool.self, forKey: .sensitive)
        missionResume = try c.decodeIfPresent(Bool.self, forKey: .missionResume)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        category = try c.decodeIfPresent(String.self, forKey: .category)
        facts = checked.facts
    }

    /// Fail-closed PC-only classification matching desktop `isPcOnlyApprovalCard`.
    public var effectivePcOnly: Bool {
        if pcOnly == true || sensitive == true || missionResume == true {
            return true
        }
        return HybridRecoveryProposal.matchesPcOnlyText([
            kind ?? "",
            category ?? "",
            reason,
            title,
        ])
    }

    /// Matches the Station's approval ID validator (`^[A-Za-z0-9_-]{16,40}$`).
    public static func isValidApprovalId(_ id: String) -> Bool {
        StationSecretShape.isURLSafe(id, length: 16 ... 40)
    }
}

/// Home/Away presence state reported to and returned by the Station.
public enum PresenceState: String, Codable, Equatable, Sendable {
    case home
    case away
    case unknown
}

/// Presence source matching `POST /api/phone/presence`.
public enum PresenceSource: String, Codable, Equatable, Sendable {
    case wifi
    case bluetooth
    case combined
}

/// Presence snapshot nested in `GET /api/companion/state`.
public struct CompanionPresenceSnapshot: Codable, Equatable, Sendable {
    public let state: PresenceState
    public let source: String?
    public let deviceName: String?
    public let updatedAt: String?

    public init(
        state: PresenceState = .unknown,
        source: String? = nil,
        deviceName: String? = nil,
        updatedAt: String? = nil
    ) {
        self.state = state
        self.source = source
        self.deviceName = deviceName
        self.updatedAt = updatedAt
    }
}

/// Compact pending approval preview nested inside `WelcomeBackSummary`.
public struct WelcomeBackApprovalItem: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let mission: String

    public init(id: String, title: String, mission: String) {
        self.id = id
        self.title = title
        self.mission = mission
    }
}

/// Welcome-back briefing emitted when returning home with a signed-in session
/// (matches `WelcomeBackBriefing` in desktop `src/core/companionSenses.ts`).
public struct WelcomeBackSummary: Codable, Equatable, Sendable {
    public let summary: String?
    public let deviceName: String?
    public let deliveredCount: Int?
    public let unreadNotifications: Int?
    public let completedMissions: [String]?
    public let waitingMissions: [String]?
    public let waitingApprovals: [WelcomeBackApprovalItem]
    public let waitingApprovalsCount: Int
    public let mood: String?
    public let posture: String?
    public let at: String?

    enum CodingKeys: String, CodingKey {
        case summary
        case deviceName
        case deliveredCount
        case unreadNotifications
        case completedMissions
        case waitingMissions
        case waitingApprovals
        case mood
        case posture
        case at
    }

    public init(
        summary: String? = nil,
        deviceName: String? = nil,
        deliveredCount: Int? = nil,
        unreadNotifications: Int? = nil,
        completedMissions: [String]? = nil,
        waitingMissions: [String]? = nil,
        waitingApprovals: [WelcomeBackApprovalItem] = [],
        waitingApprovalsCount: Int? = nil,
        mood: String? = nil,
        posture: String? = nil,
        at: String? = nil
    ) {
        self.summary = summary
        self.deviceName = deviceName
        self.deliveredCount = deliveredCount
        self.unreadNotifications = unreadNotifications
        self.completedMissions = completedMissions
        self.waitingMissions = waitingMissions
        self.waitingApprovals = waitingApprovals
        self.waitingApprovalsCount = waitingApprovalsCount ?? waitingApprovals.count
        self.mood = mood
        self.posture = posture
        self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        deviceName = try c.decodeIfPresent(String.self, forKey: .deviceName)
        deliveredCount = try c.decodeIfPresent(Int.self, forKey: .deliveredCount)
        unreadNotifications = try c.decodeIfPresent(Int.self, forKey: .unreadNotifications)
        completedMissions = try c.decodeIfPresent([String].self, forKey: .completedMissions)
        waitingMissions = try c.decodeIfPresent([String].self, forKey: .waitingMissions)
        if let list = try? c.decode([WelcomeBackApprovalItem].self, forKey: .waitingApprovals) {
            waitingApprovals = list
            waitingApprovalsCount = list.count
        } else if let count = try? c.decode(Int.self, forKey: .waitingApprovals) {
            waitingApprovals = []
            waitingApprovalsCount = count
        } else {
            waitingApprovals = []
            waitingApprovalsCount = 0
        }
        mood = try c.decodeIfPresent(String.self, forKey: .mood)
        posture = try c.decodeIfPresent(String.self, forKey: .posture)
        at = try c.decodeIfPresent(String.self, forKey: .at)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(deviceName, forKey: .deviceName)
        try c.encodeIfPresent(deliveredCount, forKey: .deliveredCount)
        try c.encodeIfPresent(unreadNotifications, forKey: .unreadNotifications)
        try c.encodeIfPresent(completedMissions, forKey: .completedMissions)
        try c.encodeIfPresent(waitingMissions, forKey: .waitingMissions)
        try c.encode(waitingApprovals, forKey: .waitingApprovals)
        try c.encodeIfPresent(mood, forKey: .mood)
        try c.encodeIfPresent(posture, forKey: .posture)
        try c.encodeIfPresent(at, forKey: .at)
    }
}

/// Wire payload of `GET /api/companion/state` matching the Companion API Contract.
///
/// With `Bearer` auth alone (widget/watch background refresh), `authenticatedSession` is `false`
/// and `pendingApprovals` is empty while `pendingApprovalsCount` still indicates waiting cards.
/// With `Bearer` + `X-Session`, full `pendingApprovals` and `welcomeBack` are populated.
public struct CompanionState: Codable, Equatable, Sendable {
    public let mood: String
    public let expression: String
    public let posture: String?
    public let status: String
    public let activeMission: CompanionActiveMission?
    public let pendingApprovalsCount: Int
    public let pendingApprovals: [ApprovalCard]
    public let pendingRecoveryCount: Int
    public let pendingRecoverySummary: HybridRecoverySummary?
    public let recoveryProposals: [HybridRecoveryProposal]
    public let dndActive: Bool
    public let dndReasons: [String]
    public let gameActive: Bool
    public let gameName: String?
    public let presence: CompanionPresenceSnapshot
    public let unreadNotifications: Int
    public let queuedNotifications: Int
    public let vrmAvailable: Bool
    public let vrmUrl: String?
    public let authenticatedSession: Bool
    public let welcomeBack: WelcomeBackSummary?
    public let protocolVersion: Int?
    public let minCompanionProtocolVersion: Int?
    public let capabilities: [String]?
    public let timestamp: String

    enum CodingKeys: String, CodingKey {
        case mood
        case expression
        case posture
        case status
        case activeMission
        case pendingApprovalsCount
        case pendingApprovals
        case pendingRecoveryCount
        case pendingRecoverySummary
        case recoveryProposals
        case dndActive
        case dndReasons
        case gameActive
        case gameName
        case presence
        case unreadNotifications
        case queuedNotifications
        case vrmAvailable
        case vrmUrl
        case authenticatedSession
        case welcomeBack
        case protocolVersion
        case minCompanionProtocolVersion
        case capabilities
        case timestamp
    }

    public init(
        mood: String = "neutral",
        expression: String = "neutral",
        posture: String? = nil,
        status: String = "idle",
        activeMission: CompanionActiveMission? = nil,
        pendingApprovalsCount: Int = 0,
        pendingApprovals: [ApprovalCard] = [],
        pendingRecoveryCount: Int = 0,
        pendingRecoverySummary: HybridRecoverySummary? = nil,
        recoveryProposals: [HybridRecoveryProposal] = [],
        dndActive: Bool = false,
        dndReasons: [String] = [],
        gameActive: Bool = false,
        gameName: String? = nil,
        presence: CompanionPresenceSnapshot = CompanionPresenceSnapshot(),
        unreadNotifications: Int = 0,
        queuedNotifications: Int = 0,
        vrmAvailable: Bool = false,
        vrmUrl: String? = nil,
        authenticatedSession: Bool = false,
        welcomeBack: WelcomeBackSummary? = nil,
        protocolVersion: Int? = nil,
        minCompanionProtocolVersion: Int? = nil,
        capabilities: [String]? = nil,
        timestamp: String = ""
    ) {
        self.mood = mood
        self.expression = expression
        self.posture = posture
        self.status = status
        self.activeMission = activeMission
        self.pendingApprovalsCount = pendingApprovalsCount
        self.pendingApprovals = pendingApprovals
        self.pendingRecoveryCount = pendingRecoveryCount
        self.pendingRecoverySummary = pendingRecoverySummary
        self.recoveryProposals = recoveryProposals
        self.dndActive = dndActive
        self.dndReasons = dndReasons
        self.gameActive = gameActive
        self.gameName = gameName
        self.presence = presence
        self.unreadNotifications = unreadNotifications
        self.queuedNotifications = queuedNotifications
        self.vrmAvailable = vrmAvailable
        self.vrmUrl = vrmUrl
        self.authenticatedSession = authenticatedSession
        self.welcomeBack = welcomeBack
        self.protocolVersion = protocolVersion
        self.minCompanionProtocolVersion = minCompanionProtocolVersion
        self.capabilities = capabilities
        self.timestamp = timestamp
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mood = try c.decodeIfPresent(String.self, forKey: .mood) ?? "neutral"
        expression = try c.decodeIfPresent(String.self, forKey: .expression) ?? mood
        posture = try c.decodeIfPresent(String.self, forKey: .posture)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        activeMission = try c.decodeIfPresent(CompanionActiveMission.self, forKey: .activeMission)
        pendingApprovals = try c.decodeIfPresent([ApprovalCard].self, forKey: .pendingApprovals) ?? []
        pendingApprovalsCount =
            try c.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount) ?? pendingApprovals.count
        recoveryProposals =
            try c.decodeIfPresent([HybridRecoveryProposal].self, forKey: .recoveryProposals) ?? []
        pendingRecoverySummary =
            try c.decodeIfPresent(HybridRecoverySummary.self, forKey: .pendingRecoverySummary)
        pendingRecoveryCount =
            try c.decodeIfPresent(Int.self, forKey: .pendingRecoveryCount) ?? recoveryProposals.count
        dndActive = try c.decodeIfPresent(Bool.self, forKey: .dndActive) ?? false
        dndReasons = try c.decodeIfPresent([String].self, forKey: .dndReasons) ?? []
        gameActive = try c.decodeIfPresent(Bool.self, forKey: .gameActive) ?? false
        gameName = try c.decodeIfPresent(String.self, forKey: .gameName)
        presence =
            try c.decodeIfPresent(CompanionPresenceSnapshot.self, forKey: .presence)
            ?? CompanionPresenceSnapshot()
        unreadNotifications = try c.decodeIfPresent(Int.self, forKey: .unreadNotifications) ?? 0
        queuedNotifications = try c.decodeIfPresent(Int.self, forKey: .queuedNotifications) ?? 0
        vrmAvailable = try c.decodeIfPresent(Bool.self, forKey: .vrmAvailable) ?? false
        vrmUrl = try c.decodeIfPresent(String.self, forKey: .vrmUrl)
        authenticatedSession = try c.decodeIfPresent(Bool.self, forKey: .authenticatedSession) ?? false
        welcomeBack = try c.decodeIfPresent(WelcomeBackSummary.self, forKey: .welcomeBack)
        protocolVersion = try c.decodeIfPresent(Int.self, forKey: .protocolVersion)
        minCompanionProtocolVersion = try c.decodeIfPresent(Int.self, forKey: .minCompanionProtocolVersion)
        capabilities = try c.decodeIfPresent([String].self, forKey: .capabilities)
        timestamp = try c.decodeIfPresent(String.self, forKey: .timestamp) ?? ""
    }

    public var astraMood: AstraMood {
        AstraMood(lossy: mood)
    }

    /// Derived high-level status for widgets and watch faces.
    public var displayStatus: CompanionDisplayStatus {
        if pendingApprovalsCount > 0 || !pendingApprovals.isEmpty {
            return .approvalWaiting
        }
        if pendingRecoveryCount > 0 || !recoveryProposals.isEmpty {
            return .recoveryWaiting
        }
        if let mission = activeMission,
           mission.state != "completed" && mission.state != "stopped" && mission.state != "failed"
        {
            return .missionRunning
        }
        if status == "thinking" {
            return .thinking
        }
        return .ready
    }
}

/// Optional memory extracted during an offline phone/watch turn (`POST /api/sync/offline-turns`).
public struct OfflineTurnMemory: Codable, Equatable, Sendable {
    public let id: String?
    public let kind: String?
    public let text: String
    public let tags: [String]?

    public init(id: String? = nil, kind: String? = nil, text: String, tags: [String]? = nil) {
        self.id = id
        self.kind = kind
        self.text = text
        self.tags = tags
    }
}

/// One offline conversation turn queued for `POST /api/sync/offline-turns`.
public struct OfflineTurnPayload: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let said: String
    public let reply: String
    public let at: String
    public let mood: String?
    public let model: String?
    public let memories: [OfflineTurnMemory]?

    public init(
        id: String,
        said: String,
        reply: String,
        at: String,
        mood: String? = nil,
        model: String? = nil,
        memories: [OfflineTurnMemory]? = nil
    ) {
        self.id = id
        self.said = said
        self.reply = reply
        self.at = at
        self.mood = mood
        self.model = model
        self.memories = memories
    }

    /// JSON dictionary representation matching `POST /api/sync/offline-turns`.
    public func toJSONObject() -> [String: Any] {
        var obj: [String: Any] = [
            "id": id,
            "said": said,
            "reply": reply,
            "at": at,
        ]
        if let mood { obj["mood"] = mood }
        if let model { obj["model"] = model }
        if let memories, !memories.isEmpty {
            obj["memories"] = memories.map { mem -> [String: Any] in
                var entry: [String: Any] = ["text": mem.text]
                if let memId = mem.id { entry["id"] = memId }
                if let kind = mem.kind { entry["kind"] = kind }
                if let tags = mem.tags { entry["tags"] = tags }
                return entry
            }
        }
        return obj
    }
}

/// Issue reported per rejected record by `POST /api/sync/offline-turns`
/// (matches `SyncRecordIssue` in desktop `src/core/sync/memorySyncBridge.ts`).
public struct OfflineSyncIssue: Codable, Equatable, Sendable {
    public let key: String?
    public let originNodeId: String?
    public let id: String?
    public let reason: String

    public init(key: String? = nil, originNodeId: String? = nil, id: String? = nil, reason: String) {
        self.key = key
        self.originNodeId = originNodeId
        self.id = id
        self.reason = reason
    }
}

/// Response payload from `POST /api/sync/offline-turns`.
public struct OfflineTurnsSyncResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let accepted: Int
    public let duplicates: Int
    public let rejected: Int
    public let memoriesSynced: Int
    public let episodesSynced: Int
    public let issues: [OfflineSyncIssue]
    public let syncedTurnIds: [String]

    enum CodingKeys: String, CodingKey {
        case ok
        case accepted
        case duplicates
        case rejected
        case memoriesSynced
        case episodesSynced
        case issues
        case syncedTurnIds
    }

    public init(
        ok: Bool,
        accepted: Int,
        duplicates: Int,
        rejected: Int,
        memoriesSynced: Int,
        episodesSynced: Int,
        issues: [OfflineSyncIssue] = [],
        syncedTurnIds: [String] = []
    ) {
        self.ok = ok
        self.accepted = accepted
        self.duplicates = duplicates
        self.rejected = rejected
        self.memoriesSynced = memoriesSynced
        self.episodesSynced = episodesSynced
        self.issues = issues
        self.syncedTurnIds = syncedTurnIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        accepted = try c.decodeIfPresent(Int.self, forKey: .accepted) ?? 0
        duplicates = try c.decodeIfPresent(Int.self, forKey: .duplicates) ?? 0
        rejected = try c.decodeIfPresent(Int.self, forKey: .rejected) ?? 0
        memoriesSynced = try c.decodeIfPresent(Int.self, forKey: .memoriesSynced) ?? 0
        episodesSynced = try c.decodeIfPresent(Int.self, forKey: .episodesSynced) ?? 0
        issues = try c.decodeIfPresent([OfflineSyncIssue].self, forKey: .issues) ?? []
        syncedTurnIds = try c.decodeIfPresent([String].self, forKey: .syncedTurnIds) ?? []
    }
}

/// Non-secret companion snapshot persisted in the shared App Group so WidgetKit and watchOS
/// Complications can render Astra's latest mood, handoff, & hybrid recovery status without
/// ever touching secrets or private thread prose.
public struct CompanionWidgetSnapshot: Codable, Equatable, Sendable {
    public static let appGroupSuite = "group.app.astranavi.station"
    public static let storageKey = "astra_companion_widget_snapshot_v1"

    public let mood: AstraMood
    public let displayStatus: CompanionDisplayStatus
    public let activeMissionTitle: String?
    public let activeMissionDoneSteps: Int
    public let activeMissionTotalSteps: Int
    public let pendingApprovalsCount: Int
    public let pendingRecoveryCount: Int
    public let pendingRecoveryPcOnly: Bool
    public let pendingRecoveryStepNumber: Int?
    public let pendingRecoveryAttempt: Int?
    public let pendingRecoveryMaxAttempts: Int
    public let pendingHandoffTitle: String?
    public let pendingHandoffTicketId: String?
    public let dndActive: Bool
    public let gameName: String?
    public let unreadNotifications: Int
    public let queuedNotifications: Int
    public let presenceState: PresenceState
    public let updatedAt: Date
    /// On the watch: the certificate fingerprint of the PC all of this is from. Public pairing
    /// metadata, never a secret.
    public var station: String?

    enum CodingKeys: String, CodingKey {
        case mood
        case displayStatus
        case activeMissionTitle
        case activeMissionDoneSteps
        case activeMissionTotalSteps
        case pendingApprovalsCount
        case pendingRecoveryCount
        case pendingRecoveryPcOnly
        case pendingRecoveryStepNumber
        case pendingRecoveryAttempt
        case pendingRecoveryMaxAttempts
        case pendingHandoffTitle
        case pendingHandoffTicketId
        case dndActive
        case gameName
        case unreadNotifications
        case queuedNotifications
        case presenceState
        case updatedAt
        case station
    }

    public init(
        mood: AstraMood = .neutral,
        displayStatus: CompanionDisplayStatus = .offline,
        activeMissionTitle: String? = nil,
        activeMissionDoneSteps: Int = 0,
        activeMissionTotalSteps: Int = 0,
        pendingApprovalsCount: Int = 0,
        pendingRecoveryCount: Int = 0,
        pendingRecoveryPcOnly: Bool = false,
        pendingRecoveryStepNumber: Int? = nil,
        pendingRecoveryAttempt: Int? = nil,
        pendingRecoveryMaxAttempts: Int = HybridRecoveryProposal.hardMaxAttempts,
        pendingHandoffTitle: String? = nil,
        pendingHandoffTicketId: String? = nil,
        dndActive: Bool = false,
        gameName: String? = nil,
        unreadNotifications: Int = 0,
        queuedNotifications: Int = 0,
        presenceState: PresenceState = .unknown,
        updatedAt: Date = Date()
    ) {
        self.mood = mood
        self.displayStatus = displayStatus
        self.activeMissionTitle = activeMissionTitle
        self.activeMissionDoneSteps = activeMissionDoneSteps
        self.activeMissionTotalSteps = activeMissionTotalSteps
        self.pendingApprovalsCount = pendingApprovalsCount
        self.pendingRecoveryCount = pendingRecoveryCount
        self.pendingRecoveryPcOnly = pendingRecoveryPcOnly
        self.pendingRecoveryStepNumber = pendingRecoveryStepNumber
        self.pendingRecoveryAttempt = pendingRecoveryAttempt
        self.pendingRecoveryMaxAttempts = max(1, min(pendingRecoveryMaxAttempts, HybridRecoveryProposal.hardMaxAttempts))
        self.pendingHandoffTitle = pendingHandoffTitle
        self.pendingHandoffTicketId = pendingHandoffTicketId
        self.dndActive = dndActive
        self.gameName = gameName
        self.unreadNotifications = unreadNotifications
        self.queuedNotifications = queuedNotifications
        self.presenceState = presenceState
        self.updatedAt = updatedAt
    }

    public init(
        from state: CompanionState,
        pendingHandoff: PendingHandoffCard? = nil,
        updatedAt: Date = Date()
    ) {
        self.mood = state.astraMood
        if state.pendingApprovalsCount > 0 || !state.pendingApprovals.isEmpty {
            self.displayStatus = .approvalWaiting
        } else if state.pendingRecoveryCount > 0 || !state.recoveryProposals.isEmpty {
            self.displayStatus = .recoveryWaiting
        } else if pendingHandoff != nil {
            self.displayStatus = .handoffReady
        } else {
            self.displayStatus = state.displayStatus
        }
        self.activeMissionTitle = state.activeMission?.title
        self.activeMissionDoneSteps = state.activeMission?.doneSteps ?? 0
        self.activeMissionTotalSteps = state.activeMission?.totalSteps ?? 0
        self.pendingApprovalsCount = state.pendingApprovalsCount
        self.pendingRecoveryCount = state.pendingRecoveryCount
        if let summary = state.pendingRecoverySummary {
            self.pendingRecoveryPcOnly = summary.effectivePcOnly
            self.pendingRecoveryStepNumber = summary.stepNumber
            self.pendingRecoveryAttempt = summary.recoveryAttempt
            self.pendingRecoveryMaxAttempts = max(1, min(summary.maxAttempts, HybridRecoveryProposal.hardMaxAttempts))
        } else if let firstProposal = state.recoveryProposals.first(where: { $0.status == .pending }) {
            self.pendingRecoveryPcOnly = firstProposal.effectivePcOnly
            self.pendingRecoveryStepNumber = firstProposal.stepNumber
            self.pendingRecoveryAttempt = firstProposal.recoveryAttempt
            self.pendingRecoveryMaxAttempts = firstProposal.boundedMaxAttempts
        } else {
            self.pendingRecoveryPcOnly = false
            self.pendingRecoveryStepNumber = nil
            self.pendingRecoveryAttempt = nil
            self.pendingRecoveryMaxAttempts = HybridRecoveryProposal.hardMaxAttempts
        }
        self.pendingHandoffTitle = pendingHandoff?.missionTitle ?? pendingHandoff?.title
        self.pendingHandoffTicketId = pendingHandoff?.id
        self.dndActive = state.dndActive
        self.gameName = state.gameActive ? state.gameName : nil
        self.unreadNotifications = state.unreadNotifications
        self.queuedNotifications = state.queuedNotifications
        self.presenceState = state.presence.state
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mood = try c.decodeIfPresent(AstraMood.self, forKey: .mood) ?? .neutral
        displayStatus = try c.decodeIfPresent(CompanionDisplayStatus.self, forKey: .displayStatus) ?? .offline
        activeMissionTitle = try c.decodeIfPresent(String.self, forKey: .activeMissionTitle)
        activeMissionDoneSteps = try c.decodeIfPresent(Int.self, forKey: .activeMissionDoneSteps) ?? 0
        activeMissionTotalSteps = try c.decodeIfPresent(Int.self, forKey: .activeMissionTotalSteps) ?? 0
        pendingApprovalsCount = try c.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount) ?? 0
        pendingRecoveryCount = try c.decodeIfPresent(Int.self, forKey: .pendingRecoveryCount) ?? 0
        pendingRecoveryPcOnly = try c.decodeIfPresent(Bool.self, forKey: .pendingRecoveryPcOnly) ?? false
        pendingRecoveryStepNumber = try c.decodeIfPresent(Int.self, forKey: .pendingRecoveryStepNumber)
        pendingRecoveryAttempt = try c.decodeIfPresent(Int.self, forKey: .pendingRecoveryAttempt)
        pendingRecoveryMaxAttempts =
            try c.decodeIfPresent(Int.self, forKey: .pendingRecoveryMaxAttempts)
            ?? HybridRecoveryProposal.hardMaxAttempts
        pendingHandoffTitle = try c.decodeIfPresent(String.self, forKey: .pendingHandoffTitle)
        pendingHandoffTicketId = try c.decodeIfPresent(String.self, forKey: .pendingHandoffTicketId)
        dndActive = try c.decodeIfPresent(Bool.self, forKey: .dndActive) ?? false
        gameName = try c.decodeIfPresent(String.self, forKey: .gameName)
        unreadNotifications = try c.decodeIfPresent(Int.self, forKey: .unreadNotifications) ?? 0
        queuedNotifications = try c.decodeIfPresent(Int.self, forKey: .queuedNotifications) ?? 0
        presenceState = try c.decodeIfPresent(PresenceState.self, forKey: .presenceState) ?? .unknown
        updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? Date()
        station = try c.decodeIfPresent(String.self, forKey: .station)
    }

    /// Reads the last non-secret widget snapshot from the given `UserDefaults` suite.
    public static func load(from defaults: UserDefaults? = UserDefaults(suiteName: appGroupSuite)) -> CompanionWidgetSnapshot {
        guard let data = defaults?.data(forKey: storageKey),
              let decoded = try? JSONDecoder().decode(CompanionWidgetSnapshot.self, from: data)
        else {
            return CompanionWidgetSnapshot(displayStatus: .offline)
        }
        return decoded
    }

    /// The same news with another time.
    public func at(_ date: Date) -> CompanionWidgetSnapshot {
        var same = CompanionWidgetSnapshot(
            mood: mood,
            displayStatus: displayStatus,
            activeMissionTitle: activeMissionTitle,
            activeMissionDoneSteps: activeMissionDoneSteps,
            activeMissionTotalSteps: activeMissionTotalSteps,
            pendingApprovalsCount: pendingApprovalsCount,
            pendingRecoveryCount: pendingRecoveryCount,
            pendingRecoveryPcOnly: pendingRecoveryPcOnly,
            pendingRecoveryStepNumber: pendingRecoveryStepNumber,
            pendingRecoveryAttempt: pendingRecoveryAttempt,
            pendingRecoveryMaxAttempts: pendingRecoveryMaxAttempts,
            pendingHandoffTitle: pendingHandoffTitle,
            pendingHandoffTicketId: pendingHandoffTicketId,
            dndActive: dndActive,
            gameName: gameName,
            unreadNotifications: unreadNotifications,
            queuedNotifications: queuedNotifications,
            presenceState: presenceState,
            updatedAt: date
        )
        same.station = station
        return same
    }

    /// Whether a widget has something else to show than for `other`. The system allows a widget
    /// only so many reloads a day; the same news again is not worth one.
    public func isNews(after other: CompanionWidgetSnapshot) -> Bool {
        at(other.updatedAt) != other
    }

    /// Persists the non-secret snapshot (never contains tokens, sessions, or approval commands).
    public func save(to defaults: UserDefaults? = UserDefaults(suiteName: appGroupSuite)) {
        guard let data = try? JSONEncoder().encode(self) else { return }
        defaults?.set(data, forKey: Self.storageKey)
    }
}
