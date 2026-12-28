#if os(watchOS) && canImport(WidgetKit)
import AstraStationCore
import SwiftUI
import WidgetKit

/// What the watch app last heard from the PC, for the watch face and the Smart Stack.
public struct WatchComplicationEntry: TimelineEntry {
    /// Half an hour without news from the PC: what is shown is no longer how things stand.
    static let staleAfter: TimeInterval = 1800

    public let date: Date
    public let snapshot: CompanionWidgetSnapshot

    public init(date: Date = Date(), snapshot: CompanionWidgetSnapshot) {
        self.date = date
        self.snapshot = snapshot
    }

    var isStale: Bool {
        date.timeIntervalSince(snapshot.updatedAt) > Self.staleAfter
    }
}

/// Reads the App Group snapshot the watch app keeps, and nothing else: the device token stays
/// in the app's Keychain, so this process could not ask the PC. The app has the widget drawn
/// again whenever there is news.
///
/// The iPhone's Live Activity needs nothing here: watchOS 11 shows it in the Smart Stack by
/// itself, in the layout the phone's widget has for it.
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
        let now = Date()
        let snapshot = CompanionWidgetSnapshot.load()
        var entries = [WatchComplicationEntry(date: now, snapshot: snapshot)]
        let turnsOld = snapshot.updatedAt.addingTimeInterval(WatchComplicationEntry.staleAfter + 1)
        if turnsOld > now {
            entries.append(WatchComplicationEntry(date: turnsOld, snapshot: snapshot))
        }
        completion(Timeline(entries: entries, policy: .never))
    }
}

/// Her ring and one line. Never the words of a question: a watch face is seen by others.
public struct WatchComplicationEntryView: View {
    @Environment(\.widgetFamily) private var family
    public let entry: WatchComplicationEntry

    public init(entry: WatchComplicationEntry) {
        self.entry = entry
    }

    public var body: some View {
        content
            .watchWidgetGround()
    }

    @ViewBuilder
    private var content: some View {
        switch family {
        case .accessoryRectangular:
            HStack(spacing: 8) {
                face(38)
                VStack(alignment: .leading, spacing: 0) {
                    Text("Astra")
                        .font(WatchType.title)
                    Text(line)
                        .font(WatchType.small)
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
        case .accessoryInline:
            Text("Astra: \(shortLine)")
        case .accessoryCorner:
            face(28)
                .widgetLabel {
                    Text(shortLine)
                }
        default:
            face(42)
                .overlay(alignment: .topTrailing) {
                    if asks {
                        Circle()
                            .fill(Color.watchSun)
                            .frame(width: 10, height: 10)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Astra. \(line)")
        }
    }

    private func face(_ size: CGFloat) -> some View {
        WatchMoodFaceView(
            mood: entry.snapshot.mood,
            status: entry.isStale ? .offline : entry.snapshot.displayStatus,
            size: size
        )
    }

    private var asks: Bool {
        !entry.isStale && (entry.snapshot.pendingApprovalsCount > 0 || entry.snapshot.pendingRecoveryCount > 0)
    }

    private var hasHandoff: Bool {
        if let title = entry.snapshot.pendingHandoffTitle, !title.isEmpty { return true }
        return entry.snapshot.pendingHandoffTicketId != nil
    }

    private var line: String {
        let news = entry.snapshot
        if entry.isStale { return "Open to hear the latest" }
        if news.displayStatus == .offline { return "Can't reach your PC" }
        if news.pendingApprovalsCount > 0 { return "Needs your OK" }
        if news.pendingRecoveryCount > 0 {
            return news.pendingRecoveryPcOnly ? "Answer this at your PC" : "She found a way on"
        }
        if hasHandoff { return "Go on from the PC" }
        if let title = news.activeMissionTitle {
            return "\(title): \(news.activeMissionDoneSteps) of \(news.activeMissionTotalSteps)"
        }
        return news.dndActive ? "She keeps quiet for now" : "She's here"
    }

    /// For the one line of a watch face, which has room for two or three words.
    private var shortLine: String {
        if entry.isStale { return "open me" }
        if entry.snapshot.displayStatus == .offline { return "PC away" }
        if asks { return "needs your OK" }
        if hasHandoff { return "go on" }
        return entry.snapshot.activeMissionTitle == nil ? "here" : "working"
    }
}

private extension View {
    /// watchOS 10 draws no widget that doesn't say what its background is.
    @ViewBuilder
    func watchWidgetGround() -> some View {
        if #available(watchOS 10.0, *) {
            self.containerBackground(Color.clear, for: .widget)
        } else {
            self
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
        .configurationDisplayName("Astra")
        .description("How she is, and whether she needs your OK.")
        .supportedFamilies([
            .accessoryCircular,
            .accessoryRectangular,
            .accessoryInline,
            .accessoryCorner,
        ])
    }
}
#endif
