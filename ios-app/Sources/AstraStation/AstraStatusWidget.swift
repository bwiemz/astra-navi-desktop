#if os(iOS)
#if canImport(AppIntents)
import AppIntents
#endif
import AstraStationCore
import SwiftUI
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Expressive vector Astra mood face for iOS Home-Screen Widgets, AR Desk cards, and companion sheets.
/// Palette matches desktop `STATION_STYLE` (`--sky`, `--paper`, `--ink`, `--blush`, `--lemon`, `--haze`).
public struct AstraMoodFaceView: View {
    public let mood: AstraMood
    public let status: CompanionDisplayStatus
    public let size: CGFloat

    public init(mood: AstraMood, status: CompanionDisplayStatus = .ready, size: CGFloat = 64) {
        self.mood = mood
        self.status = status
        self.size = size
    }

    public var body: some View {
        ZStack {
            Circle()
                .fill(accentColor.opacity(status == .offline ? 0.30 : 0.96))
                .overlay(
                    Circle()
                        .stroke(inkColor, lineWidth: max(2.0, size * 0.048))
                )
                .shadow(color: inkColor.opacity(0.28), radius: 0, x: 2, y: 2)

            Canvas { context, canvasSize in
                let w = canvasSize.width
                let h = canvasSize.height
                let strokeW = max(1.6, w * 0.048)

                // Hair silhouette fringe
                var hair = Path()
                hair.addArc(
                    center: CGPoint(x: w * 0.5, y: h * 0.48),
                    radius: w * 0.44,
                    startAngle: .degrees(195),
                    endAngle: .degrees(345),
                    clockwise: false
                )
                hair.addLine(to: CGPoint(x: w * 0.78, y: h * 0.34))
                hair.addQuadCurve(
                    to: CGPoint(x: w * 0.50, y: h * 0.27),
                    control: CGPoint(x: w * 0.64, y: h * 0.21)
                )
                hair.addQuadCurve(
                    to: CGPoint(x: w * 0.22, y: h * 0.34),
                    control: CGPoint(x: w * 0.36, y: h * 0.21)
                )
                hair.closeSubpath()
                context.fill(hair, with: .color(inkColor.opacity(0.92)))

                // Cheek blush for happy / excited / smug
                if mood == .happy || mood == .excited || mood == .smug {
                    let blush = Color(red: 1.0, green: 0.435, blue: 0.639).opacity(0.45)
                    context.fill(
                        Path(ellipseIn: CGRect(x: w * 0.18, y: h * 0.56, width: w * 0.14, height: h * 0.08)),
                        with: .color(blush)
                    )
                    context.fill(
                        Path(ellipseIn: CGRect(x: w * 0.68, y: h * 0.56, width: w * 0.14, height: h * 0.08)),
                        with: .color(blush)
                    )
                }

                drawEyes(in: context, w: w, h: h, strokeW: strokeW)
                drawBrows(in: context, w: w, h: h, strokeW: strokeW * 0.85)
                drawMouth(in: context, w: w, h: h, strokeW: strokeW)
            }
            .clipShape(Circle())
            .opacity(status == .offline ? 0.55 : 1.0)
        }
        .frame(width: size, height: size)
        .accessibilityLabel("Astra is \(mood.displayLabel), \(status.rawValue)")
    }

    private var accentColor: Color {
        let hex = mood.accentHex
        return Color(
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0
        )
    }

    private var inkColor: Color {
        Color(red: 0.106, green: 0.122, blue: 0.231) // #1b1f3b
    }

    private func drawEyes(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let leftX = w * 0.35
        let rightX = w * 0.65
        let eyeY = h * 0.49
        let eyeR = w * 0.068

        switch mood {
        case .happy, .excited:
            for cx in [leftX, rightX] {
                var arc = Path()
                arc.move(to: CGPoint(x: cx - eyeR, y: eyeY + eyeR * 0.25))
                arc.addQuadCurve(
                    to: CGPoint(x: cx + eyeR, y: eyeY + eyeR * 0.25),
                    control: CGPoint(x: cx, y: eyeY - eyeR * 1.1)
                )
                context.stroke(arc, with: .color(inkColor), style: StrokeStyle(lineWidth: strokeW, lineCap: .round))
            }
        case .smug:
            for cx in [leftX, rightX] {
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - eyeR, y: eyeY - eyeR * 0.45, width: eyeR * 2, height: eyeR * 1.1)),
                    with: .color(inkColor)
                )
                var lid = Path()
                lid.move(to: CGPoint(x: cx - eyeR * 1.25, y: eyeY - eyeR * 0.45))
                lid.addLine(to: CGPoint(x: cx + eyeR * 1.25, y: eyeY - eyeR * 0.2))
                context.stroke(lid, with: .color(inkColor), style: StrokeStyle(lineWidth: strokeW, lineCap: .round))
            }
        case .surprised:
            for cx in [leftX, rightX] {
                let r = eyeR * 1.2
                context.fill(Path(ellipseIn: CGRect(x: cx - r, y: eyeY - r, width: r * 2, height: r * 2)), with: .color(inkColor))
                let hi = r * 0.38
                context.fill(Path(ellipseIn: CGRect(x: cx - r * 0.45, y: eyeY - r * 0.45, width: hi, height: hi)), with: .color(.white))
            }
        case .neutral, .thinking, .worried, .sad:
            for cx in [leftX, rightX] {
                let offsetY = mood == .thinking ? -eyeR * 0.35 : (mood == .sad ? eyeR * 0.2 : 0)
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - eyeR, y: eyeY + offsetY - eyeR, width: eyeR * 2, height: eyeR * 2)),
                    with: .color(inkColor)
                )
                let hi = eyeR * 0.48
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - eyeR * 0.45, y: eyeY + offsetY - eyeR * 0.5, width: hi, height: hi)),
                    with: .color(.white)
                )
            }
        }
    }

    private func drawBrows(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let browY = h * 0.36
        let style = StrokeStyle(lineWidth: strokeW, lineCap: .round)
        var left = Path()
        var right = Path()

        switch mood {
        case .worried, .sad:
            left.move(to: CGPoint(x: w * 0.26, y: browY + h * 0.03))
            left.addLine(to: CGPoint(x: w * 0.41, y: browY - h * 0.02))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.02))
            right.addLine(to: CGPoint(x: w * 0.74, y: browY + h * 0.03))
        case .thinking:
            left.move(to: CGPoint(x: w * 0.26, y: browY))
            left.addLine(to: CGPoint(x: w * 0.41, y: browY))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.04))
            right.addLine(to: CGPoint(x: w * 0.74, y: browY - h * 0.01))
        case .surprised, .excited:
            left.move(to: CGPoint(x: w * 0.27, y: browY - h * 0.02))
            left.addQuadCurve(to: CGPoint(x: w * 0.41, y: browY - h * 0.02), control: CGPoint(x: w * 0.34, y: browY - h * 0.06))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.02))
            right.addQuadCurve(to: CGPoint(x: w * 0.73, y: browY - h * 0.02), control: CGPoint(x: w * 0.66, y: browY - h * 0.06))
        default:
            return
        }
        context.stroke(left, with: .color(inkColor), style: style)
        context.stroke(right, with: .color(inkColor), style: style)
    }

    private func drawMouth(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let mouthY = h * 0.67
        let style = StrokeStyle(lineWidth: strokeW, lineCap: .round)
        var mouth = Path()

        switch mood {
        case .happy:
            mouth.move(to: CGPoint(x: w * 0.38, y: mouthY - h * 0.02))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.62, y: mouthY - h * 0.02), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.11))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .excited:
            mouth.move(to: CGPoint(x: w * 0.37, y: mouthY - h * 0.03))
            mouth.addLine(to: CGPoint(x: w * 0.63, y: mouthY - h * 0.03))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.37, y: mouthY - h * 0.03), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.15))
            context.fill(mouth, with: .color(inkColor))
        case .smug:
            mouth.move(to: CGPoint(x: w * 0.40, y: mouthY + h * 0.01))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.63, y: mouthY - h * 0.04), control: CGPoint(x: w * 0.53, y: mouthY + h * 0.04))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .surprised:
            let r = w * 0.065
            context.stroke(
                Path(ellipseIn: CGRect(x: w * 0.50 - r, y: mouthY - r * 0.8, width: r * 2, height: r * 2.1)),
                with: .color(inkColor),
                style: style
            )
        case .worried, .sad:
            mouth.move(to: CGPoint(x: w * 0.40, y: mouthY + h * 0.05))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.60, y: mouthY + h * 0.05), control: CGPoint(x: w * 0.50, y: mouthY - h * 0.05))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .thinking:
            mouth.move(to: CGPoint(x: w * 0.43, y: mouthY + h * 0.01))
            mouth.addLine(to: CGPoint(x: w * 0.57, y: mouthY - h * 0.01))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .neutral:
            mouth.move(to: CGPoint(x: w * 0.42, y: mouthY))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.58, y: mouthY), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.05))
            context.stroke(mouth, with: .color(inkColor), style: style)
        }
    }
}

#if canImport(WidgetKit)
/// Timeline entry backing the iOS Home-Screen and Lock-Screen WidgetKit widget.
public struct AstraStatusWidgetEntry: TimelineEntry {
    public let date: Date
    public let snapshot: CompanionWidgetSnapshot

    public init(date: Date = Date(), snapshot: CompanionWidgetSnapshot) {
        self.date = date
        self.snapshot = snapshot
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
                let cached = CompanionWidgetSnapshot.load()
                let isStale = Date().timeIntervalSince(cached.updatedAt) > 1800
                snapshot = isStale
                    ? CompanionWidgetSnapshot(mood: cached.mood, displayStatus: .offline, updatedAt: cached.updatedAt)
                    : cached
            }

            let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
            completion(Timeline(entries: [AstraStatusWidgetEntry(date: Date(), snapshot: snapshot)], policy: .after(nextRefresh)))
        }
    }
}

/// Home-Screen & Lock-Screen widget view rendering Astra's mood face and live status.
public struct AstraStatusWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    public let entry: AstraStatusWidgetEntry

    public init(entry: AstraStatusWidgetEntry) {
        self.entry = entry
    }

    public var body: some View {
        switch family {
        case .systemSmall:
            smallCard
        case .systemMedium:
            mediumCard
        case .accessoryRectangular:
            HStack(spacing: 8) {
                AstraMoodFaceView(mood: entry.snapshot.mood, status: entry.snapshot.displayStatus, size: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.snapshot.displayStatus.rawValue)
                        .font(.headline)
                        .lineLimit(1)
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        case .accessoryCircular:
            AstraMoodFaceView(mood: entry.snapshot.mood, status: entry.snapshot.displayStatus, size: 42)
        default:
            smallCard
        }
    }

    private var smallCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                AstraMoodFaceView(mood: entry.snapshot.mood, status: entry.snapshot.displayStatus, size: 48)
                Spacer()
                if entry.snapshot.dndActive {
                    Image(systemName: "moon.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }
            Spacer(minLength: 0)
            Text("Pocket Astra")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            Text(entry.snapshot.displayStatus.rawValue)
                .font(.subheadline.bold())
                .lineLimit(1)
            Text(subtitle)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(12)
        .widgetURL(URL(string: "astrastation://open"))
    }

    private var mediumCard: some View {
        HStack(spacing: 14) {
            AstraMoodFaceView(mood: entry.snapshot.mood, status: entry.snapshot.displayStatus, size: 68)

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(entry.snapshot.displayStatus.rawValue)
                        .font(.headline)
                        .lineLimit(1)
                    Spacer()
                    if entry.snapshot.dndActive {
                        Label(entry.snapshot.gameName ?? "DND", systemImage: "moon.fill")
                            .font(.caption2.bold())
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.orange.opacity(0.2), in: Capsule())
                    }
                }

                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)

                if let mission = entry.snapshot.activeMissionTitle, entry.snapshot.activeMissionTotalSteps > 0 {
                    ProgressView(
                        value: Double(entry.snapshot.activeMissionDoneSteps),
                        total: Double(entry.snapshot.activeMissionTotalSteps)
                    )
                    .tint(Color(red: 0.349, green: 0.784, blue: 0.961))
                }

                HStack(spacing: 8) {
                    #if canImport(AppIntents)
                    if #available(iOS 17.0, *) {
                        Button(intent: StartVoicePttIntent()) {
                            Label("Talk", systemImage: "mic.fill")
                                .font(.caption2.bold())
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.pink)

                        Button(intent: QuickMissionStatusIntent()) {
                            Label("Status", systemImage: "arrow.clockwise")
                                .font(.caption2.bold())
                        }
                        .buttonStyle(.bordered)

                        Button(intent: ToggleHandsOffPauseIntent()) {
                            Label(
                                entry.snapshot.dndActive ? "Resume" : "Pause",
                                systemImage: entry.snapshot.dndActive ? "play.fill" : "pause.fill"
                            )
                            .font(.caption2.bold())
                        }
                        .buttonStyle(.bordered)
                    } else {
                        if let openURL = URL(string: "astrastation://open") {
                            Link(destination: openURL) {
                                Label("Open", systemImage: "bubble.left.fill")
                                    .font(.caption2.bold())
                            }
                        }
                    }
                    #else
                    if let openURL = URL(string: "astrastation://open") {
                        Link(destination: openURL) {
                            Label("Open", systemImage: "bubble.left.fill")
                                .font(.caption2.bold())
                        }
                    }
                    #endif
                    Spacer()
                    if entry.snapshot.queuedNotifications > 0 {
                        Text("\(entry.snapshot.queuedNotifications) held")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(14)
    }

    private var subtitle: String {
        if entry.snapshot.displayStatus == .offline {
            return "PC Station unreachable"
        }
        if entry.snapshot.pendingApprovalsCount > 0 {
            return "\(entry.snapshot.pendingApprovalsCount) mission step(s) waiting"
        }
        if entry.snapshot.pendingRecoveryCount > 0 {
            if entry.snapshot.pendingRecoveryPcOnly {
                return "Step \(entry.snapshot.pendingRecoveryStepNumber ?? 1) recovery \u{2014} Approve on PC only"
            }
            if let step = entry.snapshot.pendingRecoveryStepNumber,
               let attempt = entry.snapshot.pendingRecoveryAttempt
            {
                return "Step \(step) failed (Attempt \(attempt)/\(entry.snapshot.pendingRecoveryMaxAttempts))"
            }
            return "\(entry.snapshot.pendingRecoveryCount) recovery proposal(s) waiting"
        }
        if let handoffTitle = entry.snapshot.pendingHandoffTitle, !handoffTitle.isEmpty {
            return "Continue: \(handoffTitle)"
        }
        if let title = entry.snapshot.activeMissionTitle {
            return "\(title) (\(entry.snapshot.activeMissionDoneSteps)/\(entry.snapshot.activeMissionTotalSteps))"
        }
        return "Mood: \(entry.snapshot.mood.displayLabel)"
    }
}

/// iOS Home-Screen & Lock-Screen WidgetKit Widget for Pocket Astra.
public struct AstraStatusWidget: Widget {
    public let kind = "app.astranavi.ios.status"

    public init() {}

    public var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: AstraStatusWidgetProvider()) { entry in
            AstraStatusWidgetEntryView(entry: entry)
        }
        .configurationDisplayName("Pocket Astra Status")
        .description("Shows Astra's live mood, active mission, and pending approvals from your paired PC.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .accessoryRectangular,
            .accessoryCircular,
        ])
    }
}

#if canImport(AppIntents)
/// iOS 18 Control Center, Lock Screen, and Action Button control launching local voice Push-to-Talk.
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
        .description("Open Astra Station for local voice Push-to-Talk.")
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
                Label("Hands-Off Pause", systemImage: "pause.circle.fill")
            }
        }
        .displayName("Astra Hands-Off Pause")
        .description("Pause or resume Astra companion alerts on your paired PC.")
    }
}
#endif
#endif
#endif
