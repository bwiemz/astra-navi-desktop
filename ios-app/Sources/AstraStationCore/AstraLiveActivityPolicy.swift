import Foundation

/// Lifecycle phase of Astra Station's honest local-first Live Activity.
public enum AstraLiveActivityPhase: String, Codable, Hashable, Equatable, Sendable {
    /// Active full-duplex or push-to-talk voice session backed by `AVAudioSession`.
    case voiceCall
    /// Foreground monitoring of an active desktop mission.
    case missionActive
    /// Foreground / docked nightstand or desk monitoring mode.
    case dockedMonitoring
    /// Backgrounded without an active audio session: frozen timestamped snapshot (no fake ticking).
    case snapshotSuspended
}

/// Platform-independent snapshot state shared across `AstraLiveActivityManager` (iOS),
/// `WatchComplicationWidget` (watchOS Smart Stack), and macOS unit tests.
public struct AstraLiveActivitySnapshotState: Codable, Hashable, Equatable, Sendable {
    public static let storageKey = "astra_live_activity_snapshot_v1"

    public let phase: AstraLiveActivityPhase
    public let mood: AstraMood
    public let headline: String
    public let progress: Double
    public let snapshotTimestamp: Date
    public let isLiveStreamActive: Bool

    private enum CodingKeys: String, CodingKey {
        case phase
        case mood
        case headline
        case progress
        case snapshotTimestamp
        case isLiveStreamActive
    }

    public init(
        phase: AstraLiveActivityPhase,
        mood: AstraMood,
        headline: String,
        progress: Double,
        snapshotTimestamp: Date = Date(),
        isLiveStreamActive: Bool
    ) {
        self.phase = phase
        self.mood = mood
        self.headline = headline.trimmingCharacters(in: .whitespacesAndNewlines)
        self.progress = min(1.0, max(0.0, progress.isFinite ? progress : 0.0))
        self.snapshotTimestamp = snapshotTimestamp
        self.isLiveStreamActive = isLiveStreamActive
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        phase = try c.decodeIfPresent(AstraLiveActivityPhase.self, forKey: .phase) ?? .snapshotSuspended
        mood = try c.decodeIfPresent(AstraMood.self, forKey: .mood) ?? .neutral
        headline = try c.decodeIfPresent(String.self, forKey: .headline) ?? "Astra Station"
        let rawProgress = try c.decodeIfPresent(Double.self, forKey: .progress) ?? 0.0
        progress = min(1.0, max(0.0, rawProgress.isFinite ? rawProgress : 0.0))
        snapshotTimestamp = try c.decodeIfPresent(Date.self, forKey: .snapshotTimestamp) ?? Date()
        isLiveStreamActive = try c.decodeIfPresent(Bool.self, forKey: .isLiveStreamActive) ?? false
    }

    /// Plain-language badge reflecting honest live vs suspended snapshot state.
    public var badgeTitle: String {
        switch phase {
        case .voiceCall:
            return "Live Voice"
        case .missionActive:
            return "Mission Live"
        case .dockedMonitoring:
            return "Docked Live"
        case .snapshotSuspended:
            return "Snapshot"
        }
    }

    /// Persists the non-secret Live Activity snapshot in the shared App Group so widgets and
    /// watch complications stay in sync without touching secrets.
    public func save(to suiteDefaults: UserDefaults? = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)) {
        guard let data = try? JSONEncoder().encode(self) else { return }
        suiteDefaults?.set(data, forKey: Self.storageKey)
    }

    /// Loads the latest non-secret Live Activity snapshot from the shared App Group, if present.
    public static func load(
        from suiteDefaults: UserDefaults? = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)
    ) -> AstraLiveActivitySnapshotState? {
        guard let data = suiteDefaults?.data(forKey: storageKey),
              let decoded = try? JSONDecoder().decode(AstraLiveActivitySnapshotState.self, from: data)
        else {
            return nil
        }
        return decoded
    }

    /// Clears the persisted non-secret Live Activity snapshot when the activity ends.
    public static func clear(
        from suiteDefaults: UserDefaults? = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)
    ) {
        suiteDefaults?.removeObject(forKey: storageKey)
    }
}

/// Pure-Foundation policy governing Astra Station's honest local-first Live Activities.
///
/// Rules:
/// 1. Starts/updates live streaming ONLY during active `AVAudioSession` voice sessions or
///    foreground/docked mission monitoring.
/// 2. When backgrounded WITHOUT an active audio session, transitions immediately to a clean
///    timestamped `.snapshotSuspended` state (`isLiveStreamActive == false`) — never faking
///    background ticking without cloud APNs push infrastructure.
/// 3. When foreground idle with no active voice session, mission, or docked monitor, ends the activity.
public enum AstraLiveActivityPolicy {
    public enum SceneLifecycle: String, Codable, Equatable, Sendable {
        case active
        case inactive
        case background
    }

    public struct Inputs: Equatable, Sendable {
        public let scene: SceneLifecycle
        public let hasActiveAudioSession: Bool
        public let isDockedMonitoring: Bool
        public let hasActiveMission: Bool
        public let hasRunningActivity: Bool
        public let mood: AstraMood
        public let headline: String
        public let progress: Double
        public let now: Date

        public init(
            scene: SceneLifecycle,
            hasActiveAudioSession: Bool,
            isDockedMonitoring: Bool,
            hasActiveMission: Bool,
            hasRunningActivity: Bool = false,
            mood: AstraMood = .neutral,
            headline: String = "Astra Station",
            progress: Double = 0.0,
            now: Date = Date()
        ) {
            self.scene = scene
            self.hasActiveAudioSession = hasActiveAudioSession
            self.isDockedMonitoring = isDockedMonitoring
            self.hasActiveMission = hasActiveMission
            self.hasRunningActivity = hasRunningActivity
            self.mood = mood
            self.headline = headline
            self.progress = progress
            self.now = now
        }
    }

    public enum Decision: Equatable, Sendable {
        case live(AstraLiveActivitySnapshotState)
        case suspendWithSnapshot(AstraLiveActivitySnapshotState)
        case endActivity
    }

    public static func evaluate(_ inputs: Inputs) -> Decision {
        let cleanHeadline = inputs.headline.trimmingCharacters(in: .whitespacesAndNewlines)

        // 1. Active AVAudioSession voice call legitimately keeps live audio active in foreground & background.
        if inputs.hasActiveAudioSession {
            return .live(
                AstraLiveActivitySnapshotState(
                    phase: .voiceCall,
                    mood: inputs.mood,
                    headline: cleanHeadline.isEmpty ? "Voice call with Astra" : cleanHeadline,
                    progress: inputs.progress,
                    snapshotTimestamp: inputs.now,
                    isLiveStreamActive: true
                )
            )
        }

        // 2. Background without active audio session: freeze cleanly as an honest timestamped snapshot.
        if inputs.scene == .background {
            if inputs.hasRunningActivity || inputs.hasActiveMission || inputs.isDockedMonitoring {
                return .suspendWithSnapshot(
                    AstraLiveActivitySnapshotState(
                        phase: .snapshotSuspended,
                        mood: inputs.mood,
                        headline: cleanHeadline.isEmpty ? "Paused snapshot (open app to refresh)" : cleanHeadline,
                        progress: inputs.progress,
                        snapshotTimestamp: inputs.now,
                        isLiveStreamActive: false
                    )
                )
            }
            return .endActivity
        }

        // 3. Foreground / inactive docked monitoring.
        if inputs.isDockedMonitoring {
            return .live(
                AstraLiveActivitySnapshotState(
                    phase: .dockedMonitoring,
                    mood: inputs.mood,
                    headline: cleanHeadline.isEmpty ? "Docked Station monitor" : cleanHeadline,
                    progress: inputs.progress,
                    snapshotTimestamp: inputs.now,
                    isLiveStreamActive: true
                )
            )
        }

        // 4. Foreground active mission monitoring.
        if inputs.hasActiveMission {
            return .live(
                AstraLiveActivitySnapshotState(
                    phase: .missionActive,
                    mood: inputs.mood,
                    headline: cleanHeadline.isEmpty ? "Mission in progress" : cleanHeadline,
                    progress: inputs.progress,
                    snapshotTimestamp: inputs.now,
                    isLiveStreamActive: true
                )
            )
        }

        return .endActivity
    }
}
