#if os(watchOS) && canImport(WidgetKit)
#if canImport(ActivityKit)
import ActivityKit
#endif
import AstraStationCore
import SwiftUI
import WidgetKit

/// Timeline entry for the Apple Watch Smart Stack & Watch Face Complication.
public struct WatchComplicationEntry: TimelineEntry {
    public let date: Date
    public let snapshot: CompanionWidgetSnapshot
    public let mirroredLiveActivity: AstraLiveActivitySnapshotState?

    public init(
        date: Date = Date(),
        snapshot: CompanionWidgetSnapshot,
        mirroredLiveActivity: AstraLiveActivitySnapshotState? = AstraLiveActivitySnapshotState.load()
    ) {
        self.date = date
        self.snapshot = snapshot
        self.mirroredLiveActivity = mirroredLiveActivity
    }
}

/// Refreshes watch complication state via `GET /api/companion/state` and
/// `GET /api/handoff/pending` (Bearer-only, pinned TLS), falling back to the App Group
/// `CompanionWidgetSnapshot` when offline.
public struct WatchComplicationProvider: TimelineProvider {
    public init() {}

    public func placeholder(in context: Context) -> WatchComplicationEntry {
        WatchComplicationEntry(
            snapshot: CompanionWidgetSnapshot(
                mood: .happy,
                displayStatus: .ready
            )
        )
    }

    public func getSnapshot(in context: Context, completion: @escaping (WatchComplicationEntry) -> Void) {
        completion(WatchComplicationEntry(snapshot: CompanionWidgetSnapshot.load()))
    }

    public func getTimeline(in context: Context, completion: @escaping (Timeline<WatchComplicationEntry>) -> Void) {
        Task {
            let client = WatchApprovalClient()
            let outcome = await client.fetchCompanionState(
                requireSession: false,
                using: StationCredentialStore.shared
            )
            let pendingHandoff: PendingHandoffCard?
            if case let .ok(handoffResp) = await client.fetchPendingHandoff(using: StationCredentialStore.shared) {
                pendingHandoff = handoffResp.pending
            } else {
                pendingHandoff = nil
            }
            let snapshot: CompanionWidgetSnapshot
            if case let .ok(state) = outcome {
                snapshot = CompanionWidgetSnapshot(from: state, pendingHandoff: pendingHandoff)
                snapshot.save()
            } else {
                snapshot = CompanionWidgetSnapshot.load()
            }
            let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
            let timeline = Timeline(
                entries: [
                    WatchComplicationEntry(
                        date: Date(),
                        snapshot: snapshot,
                        mirroredLiveActivity: AstraLiveActivitySnapshotState.load()
                    ),
                ],
                policy: .after(nextRefresh)
            )
            completion(timeline)
        }
    }
}

/// Smart Stack & Complication view rendering Astra's mood face, pending approvals,
/// Phase 2 hybrid recovery status, and 1-tap PC-lock handoff readiness across watchOS families.
public struct WatchComplicationEntryView: View {
    @Environment(\.widgetFamily) private var family
    public let entry: WatchComplicationEntry

    public init(entry: WatchComplicationEntry) {
        self.entry = entry
    }

    private var totalPendingCount: Int {
        entry.snapshot.pendingApprovalsCount + entry.snapshot.pendingRecoveryCount
    }

    private var hasPendingHandoff: Bool {
        if let title = entry.snapshot.pendingHandoffTitle, !title.isEmpty {
            return true
        }
        return entry.snapshot.pendingHandoffTicketId != nil
    }

    private var recoverySubtitle: String {
        let step = entry.snapshot.pendingRecoveryStepNumber ?? 1
        let attempt = entry.snapshot.pendingRecoveryAttempt ?? 1
        let maxAttempts = entry.snapshot.pendingRecoveryMaxAttempts
        if entry.snapshot.pendingRecoveryPcOnly {
            return "Step \(step) \u{2014} Approve on PC only"
        }
        return "Step \(step) failed (\(attempt)/\(maxAttempts))"
    }

    private var inlineText: String {
        if entry.snapshot.pendingApprovalsCount > 0 {
            return "Astra: \(entry.snapshot.pendingApprovalsCount) approval"
        }
        if entry.snapshot.pendingRecoveryCount > 0 {
            return entry.snapshot.pendingRecoveryPcOnly
                ? "Astra: PC-only recovery"
                : "Astra: \(recoverySubtitle)"
        }
        if hasPendingHandoff {
            return "Astra: Continue handoff"
        }
        return "Astra: \(entry.snapshot.displayStatus.rawValue)"
    }

    private var cornerLabel: String {
        if entry.snapshot.pendingRecoveryCount > 0 {
            return entry.snapshot.pendingRecoveryPcOnly ? "PC Only" : "Recovery"
        }
        if hasPendingHandoff {
            return "Continue"
        }
        return entry.snapshot.displayStatus.rawValue
    }

    public var body: some View {
        switch family {
        case .accessoryCircular:
            ZStack(alignment: .topTrailing) {
                WatchMoodFaceView(
                    mood: entry.snapshot.mood,
                    status: entry.snapshot.displayStatus,
                    size: 40
                )
                if totalPendingCount > 0 {
                    Text("\(min(9, totalPendingCount))")
                        .font(.system(size: 10, weight: .bold))
                        .padding(3)
                        .background(
                            entry.snapshot.pendingRecoveryPcOnly ? Color.orange : Color.pink,
                            in: Circle()
                        )
                        .foregroundStyle(.white)
                } else if hasPendingHandoff {
                    Image(systemName: "arrow.forward")
                        .font(.system(size: 8, weight: .bold))
                        .padding(3)
                        .background(Color.cyan, in: Circle())
                        .foregroundStyle(.black)
                }
            }
        case .accessoryRectangular:
            HStack(spacing: 8) {
                WatchMoodFaceView(
                    mood: entry.snapshot.mood,
                    status: entry.snapshot.displayStatus,
                    size: 38
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.snapshot.displayStatus.rawValue)
                        .font(.headline)
                        .lineLimit(1)
                    if entry.snapshot.pendingApprovalsCount > 0 {
                        Text("\(entry.snapshot.pendingApprovalsCount) waiting for tap")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else if entry.snapshot.pendingRecoveryCount > 0 {
                        Text(recoverySubtitle)
                            .font(.caption2)
                            .foregroundStyle(entry.snapshot.pendingRecoveryPcOnly ? Color.orange : Color.pink)
                            .lineLimit(1)
                    } else if let handoffTitle = entry.snapshot.pendingHandoffTitle, !handoffTitle.isEmpty {
                        Text("Continue: \(handoffTitle)")
                            .font(.caption2)
                            .foregroundStyle(.cyan)
                            .lineLimit(1)
                    } else if let mirrored = entry.mirroredLiveActivity {
                        Text("\(mirrored.badgeTitle): \(mirrored.headline)")
                            .font(.caption2)
                            .foregroundStyle(mirrored.isLiveStreamActive ? Color.cyan : Color.orange)
                            .lineLimit(1)
                    } else if let title = entry.snapshot.activeMissionTitle {
                        Text("\(title) \(entry.snapshot.activeMissionDoneSteps)/\(entry.snapshot.activeMissionTotalSteps)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else {
                        Text("Astra \u{00B7} \(entry.snapshot.mood.displayLabel)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
        case .accessoryInline:
            Text(inlineText)
        case .accessoryCorner:
            WatchMoodFaceView(
                mood: entry.snapshot.mood,
                status: entry.snapshot.displayStatus,
                size: 28
            )
            .widgetLabel {
                Text(cornerLabel)
            }
        default:
            WatchMoodFaceView(
                mood: entry.snapshot.mood,
                status: entry.snapshot.displayStatus,
                size: 40
            )
        }
    }
}

/// WidgetKit configuration for Apple Watch Smart Stack & Watch Face Complications.
public struct WatchComplicationWidget: Widget {
    public let kind = "app.astranavi.watch.complication"

    public init() {}

    public var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: WatchComplicationProvider()) { entry in
            WatchComplicationEntryView(entry: entry)
        }
        .configurationDisplayName("Astra Watch Station")
        .description("Shows Astra's live mood, active mission, pending approvals, hybrid recovery, and PC handoff status.")
        .supportedFamilies([
            .accessoryCircular,
            .accessoryRectangular,
            .accessoryInline,
            .accessoryCorner,
        ])
    }
}

/// Compact watchOS 11 Smart Stack surface rendering a mirrored iPhone Live Activity snapshot
/// (`voiceCall`, `missionActive`, `dockedMonitoring`, or honest `snapshotSuspended`).
public struct WatchSmartStackLiveActivityView: View {
    public let state: AstraLiveActivitySnapshotState

    public init(state: AstraLiveActivitySnapshotState) {
        self.state = state
    }

    public var body: some View {
        HStack(spacing: 8) {
            WatchMoodFaceView(
                mood: state.mood,
                status: state.isLiveStreamActive ? .missionRunning : .ready,
                size: 34
            )
            VStack(alignment: .leading, spacing: 2) {
                Text(state.badgeTitle)
                    .font(.caption2.bold())
                    .foregroundStyle(state.isLiveStreamActive ? Color.cyan : Color.orange)
                    .lineLimit(1)
                Text(state.headline)
                    .font(.caption2)
                    .lineLimit(1)
                if state.progress > 0 {
                    ProgressView(value: state.progress, total: 1.0)
                        .tint(.cyan)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

#if canImport(ActivityKit)
/// watchOS 11+ Smart Stack Live Activity mirroring configuration using `.supplementalActivityFamilies([.small])`
/// when `ActivityKit` is available on the watchOS SDK (paired with iOS 18 `AstraSmartStackLiveActivityWidget`).
@available(watchOS 11.0, *)
public struct WatchMirroredLiveActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var snapshot: AstraLiveActivitySnapshotState

        private enum CodingKeys: String, CodingKey {
            case snapshot
        }

        public init(snapshot: AstraLiveActivitySnapshotState) {
            self.snapshot = snapshot
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            snapshot = try c.decode(AstraLiveActivitySnapshotState.self, forKey: .snapshot)
        }
    }

    public var stationName: String

    public init(stationName: String = "Astra Station") {
        self.stationName = stationName
    }
}

@available(watchOS 11.0, *)
public struct WatchSmartStackMirroredActivityWidget: Widget {
    public init() {}

    public var body: some WidgetConfiguration {
        ActivityConfiguration(for: WatchMirroredLiveActivityAttributes.self) { context in
            WatchSmartStackLiveActivityView(state: context.state.snapshot)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    WatchSmartStackLiveActivityView(state: context.state.snapshot)
                }
            } compactLeading: {
                Image(systemName: context.state.snapshot.phase == .voiceCall ? "waveform" : "sparkles")
            } compactTrailing: {
                Text(context.state.snapshot.badgeTitle)
                    .font(.caption2)
            } minimal: {
                Image(systemName: "sparkles")
            }
        }
        .supplementalActivityFamilies([.small])
    }
}
#endif
#endif
