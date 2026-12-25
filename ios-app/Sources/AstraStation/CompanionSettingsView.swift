#if os(iOS)
import AstraStationCore
import SwiftUI

/// The app's own settings, opened from the page's ("This phone") or from a screen that has no
/// page. Plain words first; addresses and fingerprints folded away at the end.
struct CompanionSettingsView: View {
    struct Links {
        let handoff: () -> Void
        let recovery: () -> Void
        let awayFromHome: () -> Void
        let presence: () -> Void
        let notifications: () -> Void
        let desk: () -> Void
    }

    let addressText: String
    let pinHex: String
    let mesh: PrivateMeshKind?
    let isReachable: Bool
    let isSignedIn: Bool
    let hasHandoff: Bool
    let recoveryCount: Int
    let links: Links
    let onSendWaiting: () -> Void
    let onForget: () -> Void
    let onClose: () -> Void

    @State private var waiting: [OfflineOutboxQueue.OutboxItem] = []
    @State private var showsTechnical = false
    @State private var asksToForget = false

    init(
        addressText: String,
        pinHex: String,
        mesh: PrivateMeshKind?,
        isReachable: Bool,
        isSignedIn: Bool,
        hasHandoff: Bool,
        recoveryCount: Int,
        links: Links,
        onSendWaiting: @escaping () -> Void,
        onForget: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.addressText = addressText
        self.pinHex = pinHex
        self.mesh = mesh
        self.isReachable = isReachable
        self.isSignedIn = isSignedIn
        self.hasHandoff = hasHandoff
        self.recoveryCount = recoveryCount
        self.links = links
        self.onSendWaiting = onSendWaiting
        self.onForget = onForget
        self.onClose = onClose
    }

    private var isPaired: Bool { !addressText.isEmpty }

    var body: some View {
        AstraSheet(title: "This phone", onClose: onClose) {
            if isPaired { pcCard }
            if isPaired { workCard }
            phoneCard
            if !waiting.isEmpty { waitingCard }
            if isPaired {
                technicalCard
                forgetCard
            }
        }
        .task { waiting = await OfflineOutboxQueue.shared.list() }
        .confirmationDialog("Unpair this phone?", isPresented: $asksToForget, titleVisibility: .visible) {
            Button("Unpair this phone", role: .destructive, action: onForget)
            Button("Keep it", role: .cancel) {}
        } message: {
            Text("This phone forgets your PC. Messages still waiting here are deleted. To pair again you need a new code from the PC.")
        }
    }

    private var pcCard: some View {
        AstraCard {
            AstraHeading(text: "Your PC")
            AstraNote(
                text: isReachable
                    ? (isSignedIn ? "Connected and signed in." : "Connected. Nobody is signed in.")
                    : "Can't be reached at the moment.",
                tone: isReachable ? .good : .care
            )
            AstraDivider()
            AstraRow(
                icon: "location.north.line",
                title: "Use her away from home",
                detail: mesh.map { "Set up with \($0.displayName)" } ?? "With Tailscale or WireGuard",
                action: links.awayFromHome
            )
        }
    }

    private var workCard: some View {
        AstraCard {
            AstraRow(
                icon: "iphone.and.arrow.forward",
                title: "Go on where you left your PC",
                detail: hasHandoff ? "Something is waiting for you" : "The last things said there",
                action: links.handoff
            )
            AstraDivider()
            AstraRow(
                icon: "arrow.triangle.branch",
                title: "She found a way on",
                detail: recoveryCount == 0
                    ? "When a step fails, her new idea waits here"
                    : (recoveryCount == 1 ? "1 idea waits for your answer" : "\(recoveryCount) ideas wait for your answer"),
                action: links.recovery
            )
        }
    }

    private var phoneCard: some View {
        AstraCard {
            AstraRow(
                icon: "bell",
                title: "Show this phone's notifications on the PC",
                detail: "Over Bluetooth, only to your PC",
                action: links.notifications
            )
            AstraDivider()
            AstraRow(
                icon: "house",
                title: "Tell her when I'm home",
                detail: "Off unless you switch it on",
                action: links.presence
            )
            AstraDivider()
            AstraRow(
                icon: "arkit",
                title: "See her on your desk",
                detail: "Through the camera. An experiment.",
                action: links.desk
            )
        }
    }

    private var waitingCard: some View {
        AstraCard {
            AstraHeading(text: "Waiting to send")
            ForEach(waiting) { item in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(item.text)
                        .font(AstraType.small)
                        .foregroundStyle(Color.astraText)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Delete") { remove(item) }
                        .font(AstraType.small)
                        .foregroundStyle(Color.astraDanger)
                        .frame(minWidth: AstraShape.target, minHeight: AstraShape.target)
                        .accessibilityLabel("Delete: \(item.text)")
                }
                AstraDivider()
            }
            Button("Send now", action: onSendWaiting)
                .buttonStyle(.astraQuiet)
                .disabled(!isSignedIn)
            if !isSignedIn {
                Text("They go out by themselves when you are signed in.")
                    .font(AstraType.meta)
                    .foregroundStyle(Color.astraSoft)
            }
        }
    }

    private var technicalCard: some View {
        AstraCard {
            DisclosureGroup(isExpanded: $showsTechnical) {
                VStack(alignment: .leading, spacing: 12) {
                    AstraFact(name: "Address", value: addressText)
                    AstraFact(name: "Network", value: mesh?.displayName ?? "Home network")
                    Text("Fingerprint")
                        .font(AstraType.small)
                        .foregroundStyle(Color.astraSoft)
                    AstraCommandText(command: pinHex.uppercased())
                }
                .padding(.top, 12)
            } label: {
                Text("Technical details")
                    .font(AstraType.bodyStrong)
                    .foregroundStyle(Color.astraText)
                    .frame(minHeight: AstraShape.target)
            }
        }
    }

    private var forgetCard: some View {
        AstraCard {
            Text("Unpairing ends the connection to this PC on this phone, its widget and its watch.")
                .font(AstraType.small)
                .foregroundStyle(Color.astraSoft)
                .fixedSize(horizontal: false, vertical: true)
            Button("Unpair this phone") { asksToForget = true }
                .buttonStyle(.astraLoss)
        }
    }

    private func remove(_ item: OfflineOutboxQueue.OutboxItem) {
        Task { @MainActor in
            await OfflineOutboxQueue.shared.remove(id: item.id)
            waiting = await OfflineOutboxQueue.shared.list()
        }
    }
}

/// "Tell her when I'm home": off by default. The words here list all that is sent
/// (`PresenceReportPayload`) and nothing else.
struct PresenceSettingsView: View {
    @ObservedObject var presence: PresenceReporter
    let onClose: () -> Void

    var body: some View {
        AstraSheet(title: "Home and away", onClose: onClose) {
            AstraCard {
                Toggle(isOn: $presence.enabled) {
                    Text("Tell her when I'm home")
                        .font(AstraType.bodyStrong)
                        .foregroundStyle(Color.astraText)
                }
                .tint(Color.astraFill)
                .frame(minHeight: AstraShape.target)
                Text("Your PC is told \u{201C}home\u{201D} or \u{201C}away\u{201D}, when, whether Wi-Fi or Bluetooth showed it, and this phone's name. It is never told where you are.")
                    .font(AstraType.small)
                    .foregroundStyle(Color.astraSoft)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if presence.enabled {
                AstraCard {
                    AstraHeading(text: "How she knows")
                    AstraFact(name: "Now", value: stateWords)
                    AstraFact(name: "Wi-Fi", value: presence.isOnWifi ? "Connected" : "Not connected")
                    AstraFact(name: "Counts as home", value: presence.homeBssidHash == nil ? "Any Wi-Fi" : "The Wi-Fi you chose")
                    AstraFact(name: "PC in Bluetooth range", value: presence.pcBluetoothNearby ? "Yes" : "No")
                    Button("This Wi-Fi is my home") {
                        Task { await presence.registerCurrentWifiAsHome() }
                    }
                    .buttonStyle(.astraQuiet)
                    Text("This phone compares the Wi-Fi's router with your home one itself. It keeps a hash of that one and sends nothing about any Wi-Fi. iOS asks for the exact location to allow this; no location is stored or sent.")
                        .font(AstraType.meta)
                        .foregroundStyle(Color.astraSoft)
                        .fixedSize(horizontal: false, vertical: true)
                    if presence.lastAction != "Idle" {
                        AstraNote(text: presence.lastAction, tone: .plain)
                    }
                }
                AstraCard {
                    AstraHeading(text: "Try it")
                    Button("Say I'm home") {
                        Task { await presence.reportNow(state: .home, source: .wifi, immediate: true) }
                    }
                    .buttonStyle(.astraQuiet)
                    Button("Say I'm away") {
                        Task { await presence.reportNow(state: .away, source: .wifi, immediate: true) }
                    }
                    .buttonStyle(.astraQuiet)
                }
            }
            if let welcome = presence.welcomeBackSummary {
                AstraCard {
                    AstraHeading(text: "While you were away")
                    Text(welcome)
                        .font(AstraType.body)
                        .foregroundStyle(Color.astraText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var stateWords: String {
        switch presence.currentState {
        case .home: return "Home"
        case .away: return "Away"
        case .unknown: return "Not told yet"
        }
    }
}
#endif
