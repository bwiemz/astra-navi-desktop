#if os(iOS)
import AstraStationCore
import LocalAuthentication
import SwiftUI
#if canImport(WatchConnectivity)
import WatchConnectivity
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

/// The iPhone and iPad app: one page of one PC, and what a page can't do itself. Its `@main`
/// is in `AppEntries/`, outside of the library.
public struct AstraStationApp: App {
    public init() {
        // A token an earlier build may have left in UserDefaults moves to the Keychain.
        LegacyStationToken.moveOut(of: .standard, into: KeychainSecretStore())
        #if canImport(WatchConnectivity)
        PhoneWatchRelay.shared.activate()
        #endif
    }

    public var body: some Scene {
        WindowGroup {
            StationHomeView()
        }
    }
}

/// The screens over the page.
enum CompanionSheet: Int, Identifiable {
    case settings
    case awayFromHome
    case handoff
    case recovery
    case notifications
    case presence
    case desk

    var id: Int { rawValue }
}

@MainActor
struct StationHomeView: View {
    /// Behind another app for longer than this, the phone's owner is asked for again.
    private static let locksAfter: TimeInterval = 5 * 60

    @Environment(\.scenePhase) private var scenePhase
    /// The same, for what runs later: a closure keeps the environment of when it was made.
    @State private var currentPhase: ScenePhase = .inactive
    @StateObject private var presence = PresenceReporter()
    @StateObject private var page = StationPageModel()
    @StateObject private var pairing = StationPairingModel()
    @StateObject private var continuity = CompanionContinuityModel()

    // The address and the certificate fingerprint are not secrets. The device token is one:
    // it is kept in the Keychain (`StationCredentialStore`), never here.
    @AppStorage("astra_station_url") private var stationUrlString = ""
    @AppStorage("astra_station_cert_sha256") private var stationCertSha256 = ""
    @AppStorage("astra_station_mesh_kind") private var stationMeshKind = ""

    @State private var isUnlocked = false
    /// The page is loaded at the first unlocking and stays under a later lock: loading it
    /// again would end the sign-in.
    @State private var wasOpened = false
    @State private var isAskingForOwner = false
    @State private var lockProblem = ""
    @State private var leftAt: Date?

    @State private var sheet: CompanionSheet?
    @State private var nextSheet: CompanionSheet?
    /// A pairing link that came while something else was on the screen.
    @State private var heldLink: String?
    /// Counted up to get a new web view, whose storage holds nothing of the pairing before.
    @State private var pageNumber = 0

    /// Queued messages the station refused for good (dropped from the outbox), or why it
    /// kept them all for later: said here.
    @State private var outboxRefusals: String?
    @State private var waitingMessages = 0
    /// The next try to send what waits, and how many in a row didn't get through.
    @State private var nextTry: Task<Void, Never>?
    @State private var failedTries = 0
    @State private var hint: String?
    @State private var voice: StationCompanionBridge.VoiceState = .idle
    @State private var liveMood: AstraMood = .neutral
    @State private var mission: CompanionActiveMission?

    private let outbox = OfflineOutboxQueue.shared
    private let client = WatchApprovalClient()

    init() {}

    private var pairedURL: URL? {
        guard StationPin(stationCertSha256) != nil, let address = StationAddress(stationUrlString) else {
            return nil
        }
        return address.url(path: "/")
    }

    private var isPaired: Bool { pairedURL != nil }

    /// A paired app is open to its owner only: until then nothing is paired, replaced or forgotten.
    private var isOpen: Bool { isUnlocked || !isPaired }

    /// iOS draws an alert over everything, the lock and the cover for the app switcher too. So
    /// one is up only while the owner is in front of the open app, and waits otherwise.
    private var mayAsk: Bool { isOpen && currentPhase == .active }

    var body: some View {
        content
            .overlay { appSwitcherCover }
            .modifier(
                PairingQuestionAlert(
                    pairing: pairing,
                    isActive: mayAsk && sheet == nil && nextSheet == nil,
                    pairedAddress: isPaired ? stationUrlString : "",
                    pairedPinHex: stationCertSha256,
                    onConfirm: { question in pair(question) }
                )
            )
            .alert(
                "Outbox",
                isPresented: Binding(
                    get: { mayAsk && outboxRefusals != nil },
                    // Taken away by the lock it is not read yet: it comes back with the unlocking.
                    set: { shown in if !shown, mayAsk { outboxRefusals = nil } }
                )
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(outboxRefusals ?? "")
            }
            .sheet(item: $sheet, onDismiss: { sheetClosed() }) { which in
                sheetContent(which)
                    .overlay { appSwitcherCover }
                    .astraSheetCorners()
            }
            .onOpenURL { url in open(url) }
            .onAstraStartVoicePttRequested { talkIfAsked() }
            .onChange(of: scenePhase) { phase in sceneChanged(to: phase) }
            .onChange(of: page.phase) { _ in pageChanged() }
            .task { await start() }
    }

    /// iOS keeps a picture of the app for the app switcher. Nothing of hers is in it.
    @ViewBuilder
    private var appSwitcherCover: some View {
        if scenePhase != .active, isPaired {
            StationLockView(problem: "", isBehindOtherApp: true, onUnlock: {})
        }
    }

    @ViewBuilder
    private var content: some View {
        if let url = pairedURL {
            ZStack {
                if wasOpened {
                    station(url)
                        .allowsHitTesting(isUnlocked)
                        .accessibilityHidden(!isUnlocked)
                }
                if !isUnlocked {
                    StationLockView(
                        problem: lockProblem,
                        isBehindOtherApp: false,
                        onUnlock: { authenticateDevice() }
                    )
                    .onAppear { authenticateDevice() }
                }
            }
        } else {
            StationSetupView(pairing: pairing, onAwayFromHome: { show(.awayFromHome) })
        }
    }

    // MARK: - the page and what is beside it

    private func station(_ url: URL) -> some View {
        VStack(spacing: 0) {
            if let hint {
                StationHint(text: hint, onClose: { self.hint = nil })
            }
            if page.phase == .ready, let card = continuity.pendingHandoff {
                HandoffBannerView(
                    card: card,
                    isClaiming: continuity.isLoadingThread,
                    onClaim: { claim(card) },
                    onDismiss: { continuity.dismissHandoff() }
                )
            }
            ZStack {
                // What is queued goes out when the page's user has signed in: the outbox
                // sends under that session, and has none before.
                StationWebView(
                    url: url,
                    pinnedSha256Hex: stationCertSha256,
                    model: page,
                    onSignedIn: { sendQueued() },
                    onCompanionMessage: { message in pageSaid(message) },
                    onARCommand: { command in handleARCommand(command) }
                )
                .id(pageNumber)
                .accessibilityHidden(page.phase != .ready)
                .ignoresSafeArea(.container, edges: .bottom)

                overPage
            }
            if page.phase == .ready, !page.signedIn {
                StationFootBar(onSettings: { show(.settings) })
            }
        }
        .background(Color.astraPage.ignoresSafeArea())
        // The web view moves its own content above the keyboard.
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    @ViewBuilder
    private var overPage: some View {
        switch page.phase {
        case .ready:
            EmptyView()
        case .loading:
            StationLoadingView()
        case let .unreachable(reason):
            StationUnreachableView(
                reason: reason,
                retryAt: page.retryAt,
                waitingMessages: waitingMessages,
                onRetry: { page.tryNow() },
                onAwayFromHome: { show(.awayFromHome) },
                onSettings: { show(.settings) }
            )
            .background(Color.astraPage)
        }
    }

    // MARK: - sheets

    /// One sheet follows the other: iOS drops a sheet that is asked for while one leaves.
    private func show(_ next: CompanionSheet) {
        if isPaired, !isUnlocked {
            nextSheet = next
        } else if sheet == nil {
            sheet = next
        } else {
            nextSheet = next
            sheet = nil
        }
    }

    private func sheetClosed() {
        guard sheet == nil else { return }
        if let next = nextSheet, isUnlocked || !isPaired {
            nextSheet = nil
            sheet = next
        } else {
            readHeldLink()
        }
    }

    @ViewBuilder
    private func sheetContent(_ which: CompanionSheet) -> some View {
        switch which {
        case .settings:
            settingsSheet
        case .awayFromHome:
            PrivateMeshSetupView(pairing: pairing, onClose: { sheet = nil })
                .modifier(
                    PairingQuestionAlert(
                        pairing: pairing,
                        isActive: mayAsk,
                        pairedAddress: isPaired ? stationUrlString : "",
                        pairedPinHex: stationCertSha256,
                        onConfirm: { question in pair(question) }
                    )
                )
        case .handoff:
            HandoffThreadSheetView(
                pendingCard: continuity.pendingHandoff,
                claimedTicket: continuity.claimedTicket,
                pinnedMission: continuity.pinnedMission,
                turns: continuity.turns,
                isLoading: continuity.isLoadingThread,
                noticeMessage: continuity.threadNotice,
                isPrivacyBlocked: continuity.isThreadBlocked,
                onClaimPending: { card in claim(card) },
                onRefreshThread: { Task { await continuity.refreshThread() } },
                onClose: { sheet = nil }
            )
        case .recovery:
            HybridRecoverySheetView(
                proposals: continuity.proposals,
                isLoading: continuity.isLoadingProposals,
                busyProposalIds: continuity.busyProposals,
                statusNotes: continuity.proposalNotes,
                notice: continuity.proposalNotice,
                onRefresh: { Task { await continuity.refreshProposals() } },
                onDecide: { proposal, allow in
                    Task { await continuity.decide(proposal, allow: allow) }
                },
                onClose: { sheet = nil }
            )
        case .notifications:
            ANCSCompanionView(onClose: { sheet = nil })
        case .presence:
            PresenceSettingsView(presence: presence, onClose: { sheet = nil })
        case .desk:
            ARDeskView(mood: $liveMood, onClose: { sheet = nil })
        }
    }

    private var settingsSheet: some View {
        CompanionSettingsView(
            addressText: isPaired ? stationUrlString : "",
            pinHex: stationCertSha256,
            mesh: PrivateMeshKind(rawValue: stationMeshKind),
            isReachable: page.phase == .ready,
            isSignedIn: page.signedIn,
            hasHandoff: continuity.pendingHandoff != nil,
            recoveryCount: continuity.proposals.count,
            links: CompanionSettingsView.Links(
                handoff: { showHandoff() },
                recovery: { showRecovery() },
                awayFromHome: { show(.awayFromHome) },
                presence: { show(.presence) },
                notifications: { show(.notifications) },
                desk: { show(.desk) }
            ),
            onSendWaiting: {
                sheet = nil
                sendQueued()
            },
            onForget: { forgetThisPC() },
            onClose: { sheet = nil }
        )
    }

    private func showHandoff() {
        show(.handoff)
        Task { await continuity.refreshThread() }
    }

    private func showRecovery() {
        show(.recovery)
        Task { await continuity.refreshProposals() }
    }

    private func claim(_ card: PendingHandoffCard) {
        Task {
            let hasSomething = await continuity.claim(card)
            if hasSomething, sheet != .handoff { show(.handoff) }
        }
    }

    // MARK: - pairing and unpairing

    private func pair(_ question: StationPairingModel.Question) {
        guard isOpen else { return }
        let isAnother = StationPin(question.pinHex) != StationPin(stationCertSha256)
        // He switched "home and away" on for the PC of before: the next one is told nothing
        // unless he does so again.
        if isAnother { presence.stop() }
        Task { @MainActor in
            guard let paired = await pairing.confirm(question, replacing: stationCertSha256) else {
                if isAnother { presence.start() }
                // The set-up screen and the sheet say it themselves.
                if isPaired, sheet == nil { hint = pairing.notice?.text }
                return
            }
            if isAnother {
                presence.enabled = false
                dropWhatThePCSaid()
            }
            countWaiting()
            hint = nil
            stationCertSha256 = paired.pinHex
            stationUrlString = paired.addressText
            stationMeshKind = paired.mesh?.rawValue ?? ""
            syncNonSecretPairingToAppGroup()
            pageNumber += 1
            nextSheet = nil
            sheet = nil
            // A shortcut may have read the address of the PC before a moment ago.
            await StationCredentialStore.shared.setStation(
                address: paired.addressText,
                pinHex: paired.pinHex
            )
            tellTheWatch()
        }
    }

    /// The watch learns which PC is paired as soon as it is, not at the next sign-in.
    private func tellTheWatch() {
        #if canImport(WatchConnectivity)
        guard let address = StationAddress(stationUrlString), let pin = StationPin(stationCertSha256) else { return }
        PhoneWatchRelay.shared.pushPairing(address: address, pin: pin)
        #endif
    }

    private func forgetThisPC() {
        guard isOpen else { return }
        nextSheet = nil
        sheet = nil
        Task { @MainActor in
            await BiometricStepUpManager.shared.purgeUnlockKey()
            await StationCredentialStore.shared.forget()
            await StationCredentialStore.shared.setStation(address: "", pinHex: "")
            await outbox.removeAll()
            presence.enabled = false
            dropWhatThePCSaid()
            pairing.startOver()
            hint = nil
            waitingMessages = 0
            stationUrlString = ""
            stationCertSha256 = ""
            stationMeshKind = ""
            isUnlocked = false
            wasOpened = false
            pageNumber += 1
            syncNonSecretPairingToAppGroup()
            #if canImport(WatchConnectivity)
            PhoneWatchRelay.shared.pushForget()
            #endif
        }
    }

    /// What the app, the widget and the lock screen know of a PC goes with it. What was asked
    /// for before and is answered later is dropped by whoever asked (`PairedStation`).
    private func dropWhatThePCSaid() {
        nextTry?.cancel()
        nextTry = nil
        failedTries = 0
        outboxRefusals = nil
        continuity.forget()
        presence.forgetAnswers()
        mission = nil
        liveMood = .neutral
        voice = .idle
        CompanionWidgetSnapshot(displayStatus: .offline).save()
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            Task { await AstraLiveActivityManager.shared.endCurrentActivity() }
        }
        #endif
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }

    private func syncNonSecretPairingToAppGroup() {
        // Address & SHA-256 cert fingerprint are public pairing metadata (never tokens/sessions).
        guard let sharedDefaults = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite) else {
            return
        }
        sharedDefaults.set(stationUrlString, forKey: "astra_station_url")
        sharedDefaults.set(stationCertSha256, forKey: "astra_station_cert_sha256")
    }

    // MARK: - links

    private func open(_ url: URL) {
        switch url.scheme?.lowercased() ?? "" {
        case "astranavi":
            // A pairing link is only ever asked about, and only once the phone is unlocked.
            heldLink = url.absoluteString
            nextSheet = nil
            if sheet == nil { readHeldLink() } else { sheet = nil }
        case "astrastation":
            openPart(url.host?.lowercased() ?? "")
        default:
            break
        }
    }

    private func readHeldLink() {
        guard sheet == nil, isUnlocked || !isPaired, let link = heldLink else { return }
        heldLink = nil
        pairing.read(link)
        if isPaired, let notice = pairing.notice { hint = notice.text }
    }

    private func openPart(_ name: String) {
        switch name {
        case "mesh": show(.awayFromHome)
        case "ancs": show(.notifications)
        case "settings": show(.settings)
        case "presence" where isPaired: show(.presence)
        case "ar" where isPaired: show(.desk)
        case "handoff" where isPaired: showHandoff()
        case "recovery" where isPaired: showRecovery()
        case "voice" where isPaired:
            AstraTalkWish.pending.ask()
            talkIfAsked()
        default: break
        }
    }

    // MARK: - what the page says

    private func pageSaid(_ message: StationCompanionBridge.Message) {
        switch message {
        case .openSettings:
            show(.settings)
        case let .voice(state):
            voice = state
            syncLiveActivity()
        case .paired:
            break
        case .unpaired:
            // The page forgot its pairing, or the PC no longer knows this phone. The address
            // stays, so a new code can be typed there. What waited to be sent goes, as the page
            // drops its own and the watch does.
            dropWhatThePCSaid()
            Task { @MainActor in
                await outbox.removeAll()
                countWaiting()
            }
            #if canImport(WatchConnectivity)
            PhoneWatchRelay.shared.pushForget()
            #endif
        }
    }

    private func pageChanged() {
        switch page.phase {
        case .ready:
            // The PC answers.
            sendWaiting()
        case .loading, .unreachable:
            if voice != .idle {
                voice = .idle
                syncLiveActivity()
            }
            countWaiting()
        }
    }

    private func handleARCommand(_ command: ARDeskBridge.Command) {
        switch command {
        case let .launch(mood):
            liveMood = mood
            show(.desk)
        case .close:
            if sheet == .desk { sheet = nil }
        case let .updateMood(mood):
            liveMood = mood
        }
    }

    /// "Talk to Astra" from a widget, a control, a shortcut or a link. Only the page can
    /// listen, only for somebody who is signed in, and only if it knows how to start by itself:
    /// until then this says what is left to do.
    private func talkIfAsked() {
        guard isPaired, isUnlocked, AstraTalkWish.pending.isFresh() else { return }
        guard page.signedIn else {
            if page.phase == .ready { hint = "Sign in, then tap the microphone to talk to her." }
            return
        }
        guard AstraTalkWish.pending.take() else { return }
        hint = nil
        Task { @MainActor in
            // The page shows her a moment after it says that somebody signed in.
            for _ in 0 ..< 4 {
                if await page.startTalking() { return }
                try? await Task.sleep(nanoseconds: 400_000_000)
            }
            hint = "Tap the microphone to talk to her."
        }
    }

    // MARK: - the app comes and goes

    private func start() async {
        if currentPhase == .inactive { currentPhase = scenePhase }
        syncNonSecretPairingToAppGroup()
        await StationCredentialStore.shared.setStation(address: stationUrlString, pinHex: stationCertSha256)
        // It may have been out of reach when the pairing changed. Hearing the same again is nothing
        // to it. That there is no pairing is said only by whoever ends one.
        tellTheWatch()
        if isPaired, presence.enabled { presence.start() }
        waitingMessages = await outbox.list().count
        if isPaired { await continuity.refreshPending() }
    }

    private func sceneChanged(to phase: ScenePhase) {
        currentPhase = phase
        switch phase {
        case .background:
            if leftAt == nil { leftAt = Date() }
        case .active:
            if let left = leftAt, isPaired, isUnlocked, Date().timeIntervalSince(left) > Self.locksAfter {
                lock()
            }
            leftAt = nil
            page.cameToFront()
            talkIfAsked()
            sendWaiting()
        default:
            break
        }
        syncLiveActivity()
    }

    /// Whatever was open over the page closes, and what was asked is asked no more.
    private func lock() {
        nextSheet = nil
        sheet = nil
        pairing.question = nil
        isUnlocked = false
    }

    private func countWaiting() {
        Task { @MainActor in waitingMessages = await outbox.list().count }
    }

    /// The microphone is the page's and closes when the app is behind another one: a voice
    /// activity that went on there would claim something untrue.
    private func syncLiveActivity() {
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            let phase = currentPhase
            let isTalking = voice != .idle && phase != .background
            let mission = self.mission
            let mood = liveMood
            Task { @MainActor in
                await AstraLiveActivityManager.shared.handleScenePhaseChange(
                    phase,
                    isVoiceSessionActive: isTalking,
                    isDockedMonitoring: false,
                    activeMission: mission,
                    mood: mood
                )
            }
        }
        #endif
    }

    // MARK: - sending what waits

    /// Somebody signed in, or asked for it: sends what waits, then gets the news for the app and
    /// its widget and hands the sign-in on to the watch.
    private func sendQueued() {
        syncNonSecretPairingToAppGroup()
        talkIfAsked()
        let client = self.client
        Task { @MainActor in
            let station = await StationCredentialStore.shared.paired
            await sendOutbox(to: station, saysWhatHoldsItBack: true)
            guard await station.isCurrent else { return }

            let pendingCard = await continuity.refreshPending()
            let news = await client.fetchCompanionState(requireSession: false, using: station)
            guard await station.isCurrent else { return }
            if case let .ok(state) = news {
                CompanionWidgetSnapshot(from: state, pendingHandoff: pendingCard).save()
                liveMood = state.astraMood
                mission = state.activeMission
                continuity.take(state.recoveryProposals, of: station)
                syncLiveActivity()
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
            }
            await continuity.refreshProposals()

            #if canImport(WatchConnectivity)
            if let credentials = await station.credentials() {
                PhoneWatchRelay.shared.push(credentials)
            }
            #endif
        }
    }

    /// Sends what waits as soon as it can: somebody is signed in, the phone's owner is in front
    /// of the app, and the PC answers. While it doesn't, the app tries again by itself.
    private func sendWaiting() {
        nextTry?.cancel()
        nextTry = nil
        guard isPaired, isUnlocked, currentPhase == .active else { return }
        Task { @MainActor in
            let station = await StationCredentialStore.shared.paired
            let waiting = await outbox.list()
            guard !waiting.isEmpty, await station.credentials()?.session != nil else { return }
            // The person asked for nothing now. That they have to sign in again is the page's
            // to say, and what waits is sent then.
            await sendOutbox(to: station, saysWhatHoldsItBack: false)
        }
    }

    private func sendOutbox(to station: PairedStation, saysWhatHoldsItBack: Bool) async {
        let queue = outbox
        // Offline turns first, in one go, then the rest in the order it was kept.
        _ = await client.flushOfflineTurns(from: queue, using: station)
        let flushed = await queue.flush(using: station)
        let left = await queue.list().count
        waitingMessages = left
        guard await station.isCurrent else { return }
        let words = saysWhatHoldsItBack ? flushed.notice : flushed.refusalSummary
        if let notice = words {
            outboxRefusals = notice
        }
        // Held back for a sign-in or an account: trying again soon would change nothing.
        guard left > 0, flushed.heldBack == nil else {
            failedTries = 0
            return
        }
        failedTries += 1
        tryAgainLater()
    }

    private func tryAgainLater() {
        nextTry?.cancel()
        let seconds = StationReconnect.wait(afterFailures: failedTries)
        nextTry = Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
            guard !Task.isCancelled else { return }
            nextTry = nil
            sendWaiting()
        }
    }

    // MARK: - the phone's owner

    private func authenticateDevice() {
        guard !isUnlocked, !isAskingForOwner else { return }
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            lockProblem = "Set a passcode for this device first, in its Settings. Astra opens only where one is set."
            return
        }
        isAskingForOwner = true
        context.evaluatePolicy(
            .deviceOwnerAuthentication,
            localizedReason: "Open Astra on this device"
        ) { isOwner, problem in
            let code: LAError.Code? = (problem as? LAError)?.code
            let cancelled = code == .userCancel || code == .appCancel || code == .systemCancel
            let words = problem?.localizedDescription ?? ""
            Task { @MainActor in
                isAskingForOwner = false
                if isOwner {
                    lockProblem = ""
                    isUnlocked = true
                    wasOpened = true
                    unlocked()
                } else {
                    lockProblem = cancelled ? "" : words
                }
            }
        }
    }

    private func unlocked() {
        if let next = nextSheet, sheet == nil {
            nextSheet = nil
            sheet = next
        } else {
            readHeldLink()
        }
        talkIfAsked()
        sendWaiting()
    }
}

/// "Talk to Astra", asked for before there is a page that could listen: the app may just be
/// starting.
@MainActor
enum AstraTalkWish {
    static var pending = TalkRequest()
}

private extension View {
    @ViewBuilder
    func onAstraStartVoicePttRequested(_ action: @escaping () -> Void) -> some View {
        #if canImport(AppIntents)
        self.onReceive(NotificationCenter.default.publisher(for: .astraStartVoicePttRequested)) { _ in
            action()
        }
        #else
        self
        #endif
    }
}

#if canImport(WatchConnectivity)
/// Wrapper allowing Obj-C `WCSession` reply handlers to cross Swift structured concurrency boundaries cleanly.
private struct WatchReplyBox: @unchecked Sendable {
    let send: ([String: Any]) -> Void
}

/// Relays Station pairing context, active sign-in hand-overs, and bidirectional pinned-TLS HTTP/PTT
/// proxy requests between Apple Watch and the paired desktop Station when the Watch lacks direct
/// Wi-Fi or Tailscale reachability.
final class PhoneWatchRelay: NSObject, WCSessionDelegate, @unchecked Sendable {
    static let shared = PhoneWatchRelay()
    private let relayExecutor = WatchRelayExecutor()
    private let lock = NSLock()
    /// The last word on the pairing, until iOS takes it: it takes none before the session with
    /// the watch is open, which is a moment after the start and after a change of watches.
    private var untold: [String: String]?

    func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    /// Tells the watch which PC is paired now, before anybody has signed in there. A watch that
    /// knew another one drops everything of it.
    func pushPairing(address: StationAddress, pin: StationPin) {
        guard let context = WatchPairing.context(address: address, pin: pin) else { return }
        tell(context)
    }

    /// The pairing is over: a watch that was given it forgets it too, now or when it is near.
    func pushForget() {
        tell(WatchPairing.none)
    }

    /// Tells the watch which PC is paired and, while it is near, how to reach it. All of it is
    /// from one reading of the store: a token never travels with the name of another PC.
    func push(_ credentials: StationCredentials) {
        guard let context = WatchPairing.context(address: credentials.address, pin: credentials.pin) else { return }
        var signIn = ["session": credentials.session ?? ""]
        if credentials.session != nil {
            signIn["token"] = credentials.deviceToken
        }
        tell(context, handingOver: signIn)
    }

    private func tell(_ context: [String: String], handingOver signIn: [String: String] = [:]) {
        guard WCSession.isSupported() else { return }
        lock.lock()
        untold = context
        lock.unlock()
        tellWhatIsUntold(handingOver: signIn)
    }

    private func tellWhatIsUntold(handingOver signIn: [String: String] = [:]) {
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        lock.lock()
        let context = untold
        untold = nil
        lock.unlock()
        guard let context else { return }
        // Only non-secret pairing metadata is written to persistent applicationContext.
        try? session.updateApplicationContext(context)
        // Live sign-in hand-over travels ONLY in-memory via encrypted sendMessage while reachable.
        guard session.isReachable else { return }
        let live = context.merging(signIn) { _, new in new }
        session.sendMessage(live, replyHandler: nil, errorHandler: nil)
    }

    func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        tellWhatIsUntold()
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    /// Executes watch-originated `WatchRelayRequest` envelopes over pinned TLS (`StationTransport.pinned`)
    /// on the Watch's behalf, strictly enforcing `pcOnly` refusal and the 64 KiB payload ceiling.
    func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any],
        replyHandler: @escaping ([String: Any]) -> Void
    ) {
        guard let parsed = WatchRelayCodec.request(fromWatchMessage: message) else {
            replyHandler(
                WatchRelayCodec.toWatchReply(
                    WatchRelayResponse.failure(
                        requestId: "",
                        statusCode: 400,
                        errorCode: "unknown-message",
                        message: "Unsupported WatchConnectivity message."
                    )
                )
            )
            return
        }

        switch parsed {
        case let .failure(err):
            replyHandler(
                WatchRelayCodec.toWatchReply(
                    WatchRelayResponse.failure(requestId: "", error: err)
                )
            )
        case let .success(request):
            let replyBox = WatchReplyBox(send: replyHandler)
            let executor = relayExecutor
            Task {
                let response = await executor.execute(
                    request,
                    using: await StationCredentialStore.shared.paired,
                    transport: .pinned
                )
                replyBox.send(WatchRelayCodec.toWatchReply(response))
            }
        }
    }
}
#endif
#endif
