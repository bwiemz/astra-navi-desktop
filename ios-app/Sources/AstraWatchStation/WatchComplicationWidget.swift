#if os(watchOS) && canImport(WidgetKit)
import AstraStationCore
import SwiftUI
import WidgetKit

/// Timeline entry for the Apple Watch Smart Stack & Watch Face Complication.
public struct WatchComplicationEntry: TimelineEntry {
    public let date: Date
    public let snapshot: CompanionWidgetSnapshot

    public init(date: Date = Date(), snapshot: CompanionWidgetSnapshot) {
        self.date = date
        self.snapshot = snapshot
    }
}

/// Refreshes watch complication state via `GET /api/companion/state` (Bearer-only, pinned TLS),
/// falling back to the App Group `CompanionWidgetSnapshot` when offline.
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
            let snapshot: CompanionWidgetSnapshot
            if case let .ok(state) = outcome {
                snapshot = CompanionWidgetSnapshot(from: state)
                snapshot.save()
            } else {
                snapshot = CompanionWidgetSnapshot.load()
            }
            let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
            let timeline = Timeline(
                entries: [WatchComplicationEntry(date: Date(), snapshot: snapshot)],
                policy: .after(nextRefresh)
            )
            completion(timeline)
        }
    }
}

/// Smart Stack & Complication view rendering Astra's mood face and status across watchOS families.
public struct WatchComplicationEntryView: View {
    @Environment(\.widgetFamily) private var family
    public let entry: WatchComplicationEntry

    public init(entry: WatchComplicationEntry) {
        self.entry = entry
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
                if entry.snapshot.pendingApprovalsCount > 0 {
                    Text("\(min(9, entry.snapshot.pendingApprovalsCount))")
                        .font(.system(size: 10, weight: .bold))
                        .padding(3)
                        .background(Color.pink, in: Circle())
                        .foregroundStyle(.white)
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
                    } else if let title = entry.snapshot.activeMissionTitle {
                        Text("\(title) \(entry.snapshot.activeMissionDoneSteps)/\(entry.snapshot.activeMissionTotalSteps)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else {
                        Text("Astra · \(entry.snapshot.mood.displayLabel)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
        case .accessoryInline:
            if entry.snapshot.pendingApprovalsCount > 0 {
                Text("Astra: \(entry.snapshot.pendingApprovalsCount) approval")
            } else {
                Text("Astra: \(entry.snapshot.displayStatus.rawValue)")
            }
        case .accessoryCorner:
            WatchMoodFaceView(
                mood: entry.snapshot.mood,
                status: entry.snapshot.displayStatus,
                size: 28
            )
            .widgetLabel {
                Text(entry.snapshot.displayStatus.rawValue)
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
        .description("Shows Astra's live mood, active mission, and pending approvals.")
        .supportedFamilies([
            .accessoryCircular,
            .accessoryRectangular,
            .accessoryInline,
            .accessoryCorner,
        ])
    }
}
#endif
