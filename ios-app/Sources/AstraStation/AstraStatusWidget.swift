#if os(iOS)
#if canImport(AppIntents)
import AppIntents
#endif
import AstraStationCore
import SwiftUI
#if canImport(WidgetKit)
import WidgetKit
#endif

#if canImport(WidgetKit)
/// Timeline entry backing the iOS Home-Screen and Lock-Screen WidgetKit widget.
public struct AstraStatusWidgetEntry: TimelineEntry {
    public let date: Date
    public let snapshot: CompanionWidgetSnapshot

    /// False: there is no PC yet that could have news.
    public let isPaired: Bool

    /// Half an hour without an answer from the PC: what the widget knows is no longer news.
    static let staleAfter: TimeInterval = 1800

    public init(date: Date = Date(), snapshot: CompanionWidgetSnapshot, isPaired: Bool = true) {
        self.date = date
        self.snapshot = snapshot
        self.isPaired = isPaired
    }

    var isStale: Bool {
        isPaired && date.timeIntervalSince(snapshot.updatedAt) > Self.staleAfter
    }
}

/// Refreshes the iOS Home-Screen Widget from the paired Station (`GET /api/companion/state`
/// over SHA-256 pinned TLS with Bearer-only background-safe auth) or the App Group cache.
public struct AstraStatusWidgetProvider: TimelineProvider {
    public init() {}

    public func placeholder(in context: Context) -> AstraStatusWidgetEntry {
        AstraStatusWidgetEntry(
            snapshot: CompanionWidgetSnapshot(
                mood: .happy,
                displayStatus: .ready
            )
        )
    }

    public func getSnapshot(in context: Context, completion: @escaping (AstraStatusWidgetEntry) -> Void) {
        completion(AstraStatusWidgetEntry(snapshot: CompanionWidgetSnapshot.load()))
    }

    public func getTimeline(in context: Context, completion: @escaping (Timeline<AstraStatusWidgetEntry>) -> Void) {
        Task {
            let defaults = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite) ?? .standard
            let address = defaults.string(forKey: "astra_station_url") ?? ""
            let pinHex = defaults.string(forKey: "astra_station_cert_sha256") ?? ""
            if !address.isEmpty, !pinHex.isEmpty {
                await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
            }

            let station = await StationCredentialStore.shared.paired
            let client = WatchApprovalClient()
            let outcome = await client.fetchCompanionState(requireSession: false, using: station)
            let pendingHandoff: PendingHandoffCard?
            if case let .ok(handoffResp) = await client.fetchPendingHandoff(using: station) {
                pendingHandoff = handoffResp.pending
            } else {
                pendingHandoff = nil
            }

            let snapshot: CompanionWidgetSnapshot
            // The app may have another PC by now. This runs beside it and learns it from here only.
            let isStill = (defaults.string(forKey: "astra_station_cert_sha256") ?? "") == pinHex
            if case let .ok(state) = outcome, isStill {
                snapshot = CompanionWidgetSnapshot(from: state, pendingHandoff: pendingHandoff)
                snapshot.save()
            } else {
                // The last thing known, with its own time: the view says how old it is.
                snapshot = CompanionWidgetSnapshot.load()
            }

            let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
            let now = Date()
            let isPaired = !address.isEmpty && !pinHex.isEmpty
            var entries = [AstraStatusWidgetEntry(date: now, snapshot: snapshot, isPaired: isPaired)]
            // iOS may refresh much later than asked: from here on the same news is old news.
            let turnsOld = snapshot.updatedAt.addingTimeInterval(AstraStatusWidgetEntry.staleAfter + 1)
            if isPaired, turnsOld > now {
                entries.append(AstraStatusWidgetEntry(date: turnsOld, snapshot: snapshot))
            }
            completion(Timeline(entries: entries, policy: .after(nextRefresh)))
        }
    }
}

/// Her ring and face, and one line that says what matters most. Never the words of a
/// question or a command: anybody can see a Lock Screen.
public struct AstraStatusWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    public let entry: AstraStatusWidgetEntry

    public init(entry: AstraStatusWidgetEntry) {
        self.entry = entry
    }

    public var body: some View {
        switch family {
        case .systemMedium:
            mediumCard
                .astraWidgetGround(Color.astraCard)
        case .accessoryRectangular:
            HStack(spacing: 8) {
                face(34)
                VStack(alignment: .leading, spacing: 0) {
                    Text("Astra")
                        .font(AstraType.metaStrong)
                    Text(line)
                        .font(AstraType.meta)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .astraWidgetGround(Color.clear)
        case .accessoryCircular:
            face(44)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Astra. \(line)")
                .astraWidgetGround(Color.clear)
        default:
            smallCard
                .astraWidgetGround(Color.astraCard)
        }
    }

    private func face(_ size: CGFloat) -> some View {
        AstraMoodFaceView(
            mood: entry.snapshot.mood,
            status: entry.isStale ? .offline : entry.snapshot.displayStatus,
            size: size
        )
    }

    private var smallCard: some View {
        VStack(alignment: .leading, spacing: 4) {
            face(56)
            Spacer(minLength: 0)
            Text(line)
                .font(AstraType.bodyStrong)
                .foregroundStyle(asks ? Color.astraAsk : Color.astraText)
                .lineLimit(3)
                .minimumScaleFactor(0.8)
            if entry.isStale { age }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .widgetURL(URL(string: "astrastation://open"))
    }

    private var mediumCard: some View {
        HStack(spacing: 16) {
            face(72)
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(line)
                        .font(AstraType.bodyStrong)
                        .foregroundStyle(asks ? Color.astraAsk : Color.astraText)
                        .lineLimit(2)
                        .minimumScaleFactor(0.8)
                    if entry.isStale {
                        age
                    } else if entry.snapshot.activeMissionTotalSteps > 0 {
                        ProgressView(
                            value: Double(entry.snapshot.activeMissionDoneSteps),
                            total: Double(entry.snapshot.activeMissionTotalSteps)
                        )
                        .tint(Color.astraFill)
                        .accessibilityHidden(true)
                    }
                }
                .accessibilityElement(children: .combine)
                Spacer(minLength: 0)
                buttons
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(URL(string: "astrastation://open"))
    }

    /// When the news is from. An hour alone, "14:30", would read as today's.
    private var age: some View {
        HStack(spacing: 4) {
            Text("Last heard from:")
            Text(entry.snapshot.updatedAt, style: .relative)
        }
        .font(AstraType.meta)
        .foregroundStyle(Color.astraSoft)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }

    @ViewBuilder
    private var buttons: some View {
        #if canImport(AppIntents)
        if #available(iOS 17.0, *) {
            HStack(spacing: 8) {
                Button(intent: StartVoicePttIntent()) {
                    Label("Talk", systemImage: "mic.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(Color.astraFill)
                .foregroundStyle(Color.astraOnFill)

                Button(intent: QuickMissionStatusIntent()) {
                    Label("Look again", systemImage: "arrow.clockwise")
                        .labelStyle(.iconOnly)
                }
                .buttonStyle(.bordered)
                .tint(Color.astraAccent)

                Button(intent: ToggleHandsOffPauseIntent()) {
                    Label(
                        entry.snapshot.dndActive ? "Let her speak up again" : "Quiet, please",
                        systemImage: entry.snapshot.dndActive ? "bell.fill" : "moon.fill"
                    )
                    .labelStyle(.iconOnly)
                }
                .buttonStyle(.bordered)
                .tint(Color.astraAccent)
            }
            .font(AstraType.metaStrong)
        }
        #endif
    }

    private var asks: Bool {
        entry.isPaired && !entry.isStale && entry.snapshot.pendingApprovalsCount > 0
    }

    private var line: String {
        let news = entry.snapshot
        if !entry.isPaired { return "Open Astra to find your PC" }
        if entry.isStale { return "Open Astra to hear the latest" }
        if news.displayStatus == .offline { return "Can't reach your PC" }
        if news.pendingApprovalsCount > 0 { return "Astra needs your OK" }
        if news.pendingRecoveryCount > 0 {
            return news.pendingRecoveryPcOnly ? "She found a way on. Answer this at your PC" : "She found a way on"
        }
        if let title = news.pendingHandoffTitle, !title.isEmpty { return "Go on where you left your PC" }
        if let title = news.activeMissionTitle {
            return "\(title): \(news.activeMissionDoneSteps) of \(news.activeMissionTotalSteps)"
        }
        if news.dndActive { return "She keeps quiet for now" }
        return "She's here"
    }
}

/// The widget for the Home Screen and the Lock Screen.
public struct AstraStatusWidget: Widget {
    public let kind = "app.astranavi.ios.status"

    public init() {}

    public var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: AstraStatusWidgetProvider()) { entry in
            AstraStatusWidgetEntryView(entry: entry)
        }
        .configurationDisplayName("Astra")
        .description("How she is, what she is working on, and whether she needs your OK.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .accessoryRectangular,
            .accessoryCircular,
        ])
    }
}

#if canImport(AppIntents)
/// iOS 18 Control Center, Lock Screen, and Action Button control that opens the app to talk to her.
/// Never performs `pcOnly` approvals from the Lock Screen.
@available(iOS 18.0, *)
public struct AstraQuickVoiceControl: ControlWidget {
    public static let kind: String = "app.astranavi.ios.control.voice"

    public init() {}

    public var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: StartVoicePttIntent()) {
                Label("Talk to Astra", systemImage: "mic.fill")
            }
        }
        .displayName("Talk to Astra")
        .description("Opens Astra, where you can talk to her once you are signed in.")
    }
}

/// iOS 18 Control Center & Lock Screen button toggling Astra's Hands-Off Pause (Manual DND).
/// Strictly never executes `pcOnly` approvals.
@available(iOS 18.0, *)
public struct AstraHandsOffPauseControl: ControlWidget {
    public static let kind: String = "app.astranavi.ios.control.handsoff"

    public init() {}

    public var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: ToggleHandsOffPauseIntent()) {
                Label("Quiet, please", systemImage: "moon.fill")
            }
        }
        .displayName("Quiet, please")
        .description("Astra doesn't speak up by herself until you switch this off again.")
    }
}
#endif
#endif
#endif
