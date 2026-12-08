#if os(iOS)
import AstraStationCore
import AVFoundation
import Foundation
import SwiftUI
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

#if canImport(ActivityKit)
/// ActivityKit attributes for Astra Station's honest local-first Live Activity.
///
/// Live updates run ONLY during active `AVAudioSession` voice sessions or foreground/docked
/// mission monitoring. When backgrounded without an active voice session, `ContentState`
/// transitions immediately to `.snapshotSuspended` with an explicit `snapshotTimestamp`
/// (`isLiveStreamActive == false`) instead of faking background ticking without cloud APNs.
@available(iOS 16.2, *)
public struct AstraLiveActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var phase: AstraLiveActivityPhase
        public var mood: AstraMood
        public var headline: String
        public var progress: Double
        public var snapshotTimestamp: Date
        public var isLiveStreamActive: Bool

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
            self.headline = headline
            self.progress = min(1.0, max(0.0, progress.isFinite ? progress : 0.0))
            self.snapshotTimestamp = snapshotTimestamp
            self.isLiveStreamActive = isLiveStreamActive
        }

        public init(from snapshot: AstraLiveActivitySnapshotState) {
            self.phase = snapshot.phase
            self.mood = snapshot.mood
            self.headline = snapshot.headline
            self.progress = snapshot.progress
            self.snapshotTimestamp = snapshot.snapshotTimestamp
            self.isLiveStreamActive = snapshot.isLiveStreamActive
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

        public var snapshotState: AstraLiveActivitySnapshotState {
            AstraLiveActivitySnapshotState(
                phase: phase,
                mood: mood,
                headline: headline,
                progress: progress,
                snapshotTimestamp: snapshotTimestamp,
                isLiveStreamActive: isLiveStreamActive
            )
        }
    }

    public var stationName: String
    public var sessionIdentifier: String

    public init(stationName: String = "Astra Station", sessionIdentifier: String = UUID().uuidString) {
        self.stationName = stationName
        self.sessionIdentifier = sessionIdentifier
    }
}

/// Coordinates local-first ActivityKit Live Activities without cloud APNs push tokens.
@available(iOS 16.2, *)
@MainActor
public final class AstraLiveActivityManager: ObservableObject {
    public static let shared = AstraLiveActivityManager()

    @Published public private(set) var currentState: AstraLiveActivitySnapshotState?
    @Published public private(set) var isActivityRunning = false
    @Published public private(set) var lastNotice: String?

    private var currentActivity: Activity<AstraLiveActivityAttributes>?

    public init() {}

    /// True when the user has enabled Live Activities for Astra Station in iOS Settings.
    public var areActivitiesEnabled: Bool {
        ActivityAuthorizationInfo().areActivitiesEnabled
    }

    /// Evaluates `AstraLiveActivityPolicy` and starts, updates, suspends-to-snapshot, or ends
    /// the Live Activity honestly based on `AVAudioSession` and foreground/docked lifecycle.
    public func syncLifecycle(
        scene: AstraLiveActivityPolicy.SceneLifecycle,
        hasActiveAudioSession: Bool,
        isDockedMonitoring: Bool,
        hasActiveMission: Bool,
        mood: AstraMood,
        headline: String,
        progress: Double,
        stationName: String = "Astra Station",
        now: Date = Date()
    ) async {
        let decision = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: scene,
                hasActiveAudioSession: hasActiveAudioSession,
                isDockedMonitoring: isDockedMonitoring,
                hasActiveMission: hasActiveMission,
                hasRunningActivity: currentActivity != nil || isActivityRunning,
                mood: mood,
                headline: headline,
                progress: progress,
                now: now
            )
        )

        switch decision {
        case let .live(snapshot):
            await startOrUpdate(snapshot: snapshot, stationName: stationName, staleDate: nil)
        case let .suspendWithSnapshot(snapshot):
            // Mark the activity stale at `now` with an explicit snapshot timestamp so iOS / Watch
            // never pretends a background stream is still live without APNs.
            await updateExistingOnly(snapshot: snapshot, staleDate: now)
        case .endActivity:
            await endCurrentActivity()
        }
    }

    /// Convenience entrypoint for SwiftUI `.onChange(of: scenePhase)` in `AstraStationApp`.
    public func handleScenePhaseChange(
        _ scenePhase: ScenePhase,
        isVoiceSessionActive: Bool,
        isDockedMonitoring: Bool,
        activeMission: CompanionActiveMission?,
        mood: AstraMood
    ) async {
        let mapped: AstraLiveActivityPolicy.SceneLifecycle
        switch scenePhase {
        case .active:
            mapped = .active
        case .inactive:
            mapped = .inactive
        case .background:
            mapped = .background
        @unknown default:
            mapped = .inactive
        }

        let isMissionRunning: Bool
        if let mission = activeMission {
            isMissionRunning =
                mission.state != "completed"
                && mission.state != "stopped"
                && mission.state != "failed"
        } else {
            isMissionRunning = false
        }

        let headline: String
        if isVoiceSessionActive {
            headline = "Voice session active"
        } else if let mission = activeMission, isMissionRunning {
            headline = "\(mission.title) (\(mission.doneSteps)/\(mission.totalSteps))"
        } else if isDockedMonitoring {
            headline = "Docked Station monitor"
        } else {
            headline = currentState?.headline ?? "Astra Station"
        }

        await syncLifecycle(
            scene: mapped,
            hasActiveAudioSession: isVoiceSessionActive,
            isDockedMonitoring: isDockedMonitoring,
            hasActiveMission: isMissionRunning,
            mood: mood,
            headline: headline,
            progress: activeMission?.progress ?? currentState?.progress ?? 0.0
        )
    }

    /// Starts or updates the Live Activity for an active `AVAudioSession` voice call.
    public func startVoiceCallActivity(
        mood: AstraMood = .neutral,
        headline: String = "Voice call with Astra",
        audioSessionActive: Bool? = nil
    ) async {
        let isAudioActive = audioSessionActive ?? (AVAudioSession.sharedInstance().category == .playAndRecord)
        guard isAudioActive else {
            await syncLifecycle(
                scene: .background,
                hasActiveAudioSession: false,
                isDockedMonitoring: false,
                hasActiveMission: false,
                mood: mood,
                headline: headline,
                progress: currentState?.progress ?? 0.0
            )
            return
        }
        let state = AstraLiveActivitySnapshotState(
            phase: .voiceCall,
            mood: mood,
            headline: headline,
            progress: 0.0,
            snapshotTimestamp: Date(),
            isLiveStreamActive: true
        )
        await startOrUpdate(snapshot: state, stationName: "Astra Station", staleDate: nil)
    }

    /// Ends the active Live Activity and clears the App Group snapshot.
    public func endCurrentActivity() async {
        if let activity = currentActivity {
            let finalSnapshot = AstraLiveActivitySnapshotState(
                phase: .snapshotSuspended,
                mood: currentState?.mood ?? .neutral,
                headline: "Session ended",
                progress: currentState?.progress ?? 0.0,
                snapshotTimestamp: Date(),
                isLiveStreamActive: false
            )
            let finalContent = ActivityContent(
                state: AstraLiveActivityAttributes.ContentState(from: finalSnapshot),
                staleDate: nil
            )
            await activity.end(finalContent, dismissalPolicy: .default)
        }
        currentActivity = nil
        currentState = nil
        isActivityRunning = false
        AstraLiveActivitySnapshotState.clear()
    }

    private func startOrUpdate(
        snapshot: AstraLiveActivitySnapshotState,
        stationName: String,
        staleDate: Date?
    ) async {
        currentState = snapshot
        snapshot.save()

        guard areActivitiesEnabled else {
            isActivityRunning = false
            lastNotice = "Live Activities are disabled in iOS Settings."
            return
        }

        let contentState = AstraLiveActivityAttributes.ContentState(from: snapshot)
        let content = ActivityContent(state: contentState, staleDate: staleDate)

        if let existing = currentActivity {
            await existing.update(content)
            isActivityRunning = true
            lastNotice = nil
            return
        }

        let attributes = AstraLiveActivityAttributes(stationName: stationName)
        do {
            // pushType: nil — honest local-first Live Activity with zero cloud APNs relay.
            let activity = try Activity<AstraLiveActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            currentActivity = activity
            isActivityRunning = true
            lastNotice = nil
        } catch {
            isActivityRunning = false
            lastNotice = error.localizedDescription
        }
    }

    private func updateExistingOnly(
        snapshot: AstraLiveActivitySnapshotState,
        staleDate: Date?
    ) async {
        currentState = snapshot
        snapshot.save()
        guard let existing = currentActivity else { return }
        let content = ActivityContent(
            state: AstraLiveActivityAttributes.ContentState(from: snapshot),
            staleDate: staleDate
        )
        await existing.update(content)
    }
}

#if canImport(WidgetKit)
/// Lock Screen & StandBy Live Activity view displaying honest live vs suspended snapshot state.
@available(iOS 16.2, *)
public struct AstraLiveActivityLockScreenView: View {
    public let state: AstraLiveActivityAttributes.ContentState
    public let stationName: String

    public init(state: AstraLiveActivityAttributes.ContentState, stationName: String) {
        self.state = state
        self.stationName = stationName
    }

    public var body: some View {
        HStack(spacing: 12) {
            AstraMoodFaceView(
                mood: state.mood,
                status: state.isLiveStreamActive ? .missionRunning : .ready,
                size: 46
            )
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(stationName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Label(
                        state.snapshotState.badgeTitle,
                        systemImage: badgeIconName
                    )
                    .font(.caption2.bold())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(badgeTint.opacity(0.22), in: Capsule())
                    .foregroundStyle(badgeTint)
                }

                Text(state.headline)
                    .font(.subheadline.bold())
                    .lineLimit(2)

                if state.progress > 0 {
                    ProgressView(value: state.progress, total: 1.0)
                        .tint(Color(red: 0.349, green: 0.784, blue: 0.961))
                }

                if state.phase == .snapshotSuspended || !state.isLiveStreamActive {
                    HStack(spacing: 4) {
                        Image(systemName: "clock")
                        Text("Snapshot at")
                        Text(state.snapshotTimestamp, style: .time)
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
    }

    private var badgeIconName: String {
        switch state.phase {
        case .voiceCall: return "waveform"
        case .missionActive: return "bolt.fill"
        case .dockedMonitoring: return "desktopcomputer"
        case .snapshotSuspended: return "pause.circle.fill"
        }
    }

    private var badgeTint: Color {
        switch state.phase {
        case .voiceCall: return .pink
        case .missionActive: return .cyan
        case .dockedMonitoring: return .green
        case .snapshotSuspended: return .orange
        }
    }
}

/// iOS 16.2+ ActivityKit Widget rendering Lock Screen & Dynamic Island Live Activities.
@available(iOS 16.2, *)
public struct AstraLiveActivityWidget: Widget {
    public init() {}

    public var body: some WidgetConfiguration {
        ActivityConfiguration(for: AstraLiveActivityAttributes.self) { context in
            AstraLiveActivityLockScreenView(
                state: context.state,
                stationName: context.attributes.stationName
            )
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AstraMoodFaceView(
                        mood: context.state.mood,
                        status: context.state.isLiveStreamActive ? .missionRunning : .ready,
                        size: 38
                    )
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.snapshotState.badgeTitle)
                        .font(.caption2.bold())
                        .foregroundStyle(context.state.isLiveStreamActive ? .cyan : .orange)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(context.state.headline)
                            .font(.caption.bold())
                            .lineLimit(1)
                        if context.state.progress > 0 {
                            ProgressView(value: context.state.progress, total: 1.0)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.phase == .voiceCall ? "waveform" : "sparkles")
                    .foregroundStyle(context.state.isLiveStreamActive ? .cyan : .orange)
            } compactTrailing: {
                Text(context.state.phase == .snapshotSuspended ? "Paused" : context.state.mood.displayLabel)
                    .font(.caption2.bold())
            } minimal: {
                Image(systemName: context.state.phase == .voiceCall ? "waveform" : "sparkles")
            }
        }
    }
}

/// Adaptive Live Activity view for iOS 18+ supporting watchOS 11 Smart Stack (`.small`)
/// alongside iPhone Lock Screen layouts.
@available(iOS 18.0, *)
public struct AstraSmartStackAdaptiveLiveActivityView: View {
    @Environment(\.activityFamily) private var activityFamily
    public let state: AstraLiveActivityAttributes.ContentState
    public let stationName: String

    public init(state: AstraLiveActivityAttributes.ContentState, stationName: String) {
        self.state = state
        self.stationName = stationName
    }

    public var body: some View {
        switch activityFamily {
        case .small:
            // Compact layout tailored for watchOS 11 Smart Stack Live Activity mirroring.
            HStack(spacing: 8) {
                AstraMoodFaceView(
                    mood: state.mood,
                    status: state.isLiveStreamActive ? .missionRunning : .ready,
                    size: 32
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text(state.snapshotState.badgeTitle)
                        .font(.caption2.bold())
                        .foregroundStyle(state.isLiveStreamActive ? .cyan : .orange)
                    Text(state.headline)
                        .font(.caption)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(8)
        default:
            AstraLiveActivityLockScreenView(state: state, stationName: stationName)
        }
    }
}

/// iOS 18+ Live Activity widget declaring `.supplementalActivityFamilies([.small])` so
/// active voice/docked Live Activities mirror natively into the watchOS 11 Smart Stack.
@available(iOS 18.0, *)
public struct AstraSmartStackLiveActivityWidget: Widget {
    public init() {}

    public var body: some WidgetConfiguration {
        ActivityConfiguration(for: AstraLiveActivityAttributes.self) { context in
            AstraSmartStackAdaptiveLiveActivityView(
                state: context.state,
                stationName: context.attributes.stationName
            )
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AstraMoodFaceView(
                        mood: context.state.mood,
                        status: context.state.isLiveStreamActive ? .missionRunning : .ready,
                        size: 38
                    )
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.snapshotState.badgeTitle)
                        .font(.caption2.bold())
                        .foregroundStyle(context.state.isLiveStreamActive ? .cyan : .orange)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(context.state.headline)
                            .font(.caption.bold())
                            .lineLimit(1)
                        if context.state.progress > 0 {
                            ProgressView(value: context.state.progress, total: 1.0)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.phase == .voiceCall ? "waveform" : "sparkles")
                    .foregroundStyle(context.state.isLiveStreamActive ? .cyan : .orange)
            } compactTrailing: {
                Text(context.state.phase == .snapshotSuspended ? "Paused" : context.state.mood.displayLabel)
                    .font(.caption2.bold())
            } minimal: {
                Image(systemName: context.state.phase == .voiceCall ? "waveform" : "sparkles")
            }
        }
        .supplementalActivityFamilies([.small])
    }
}
#endif
#endif
#endif
