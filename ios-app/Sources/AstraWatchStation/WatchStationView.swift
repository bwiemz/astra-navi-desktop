#if os(watchOS)
import AstraStationCore
import Combine
import Foundation
import SwiftUI
#if canImport(WatchConnectivity)
import WatchConnectivity
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Observable state coordinator for the Apple Watch Station companion UI.
///
/// Asks `GET /api/companion/state` and `GET /api/handoff/pending` over SHA-256 pinned TLS
/// (`WatchApprovalClient`), triggers DND-aware WatchKit haptics (`WatchHapticEngine` including
/// `handoffReady`), executes one-tap Approve/Deny and Phase 2 Hybrid Recovery (`decide_recovery`,
/// strictly enforcing `pcOnly` & `<= 2` attempts), and drives Push-to-Talk (`WatchPTTController`).
@MainActor
public final class WatchStationViewModel: ObservableObject {
    @Published public private(set) var state: CompanionState?
    @Published public private(set) var pendingHandoff: PendingHandoffCard?
    @Published public private(set) var claimedHandoffSummary: String?
    @Published public private(set) var handoffBusy = false
    @Published public private(set) var isReachable = false
    @Published public private(set) var viaPhoneRelay = false
    @Published public private(set) var isRefreshing = false
    @Published public private(set) var busyApprovalIds: Set<String> = []
    @Published public private(set) var busyRecoveryIds: Set<String> = []
    @Published public private(set) var pttBusy = false
    @Published public private(set) var lastTranscript: String?
    @Published public private(set) var lastReply: String?
    /// What came of the last thing the person did. It stays until it is closed or the next
    /// thing is done; looking at the PC again does not take it away.
    @Published public private(set) var bannerMessage: String?
    /// The page that thing was done on.
    @Published private var resultPage = WatchStationViewModel.talkPage
    /// Why the PC can't be asked, or nil. Changes by itself.
    @Published public private(set) var reachNotice: String?
    @Published public private(set) var isRecording = false
    @Published public private(set) var isSpeaking = false
    @Published public private(set) var queuedOutboxCount = 0
    @Published private(set) var isSendingOutbox = false
    @Published public var localQuietMode: Bool {
        didSet { sharedDefaults?.set(localQuietMode, forKey: Self.quietKey) }
    }
    @Published public var speakRepliesAloud: Bool {
        didSet { sharedDefaults?.set(!speakRepliesAloud, forKey: Self.unreadKey) }
    }
    /// In the background she says nothing aloud. Her words are on the page.
    var isInBackground = false {
        didSet { if isInBackground { stopSpeaking() } }
    }
    @Published public var quickPrompt = ""

    public let audio = WatchAudioBridge()

    static let pcOnlyWords = "Approve on PC only: this touches something a watch may not decide."
    static let cutShortWords = "The command is too long to show here whole."
    private static let unreachableWords = "Your PC didn't answer."
    private static let answersThereWords = "She heard you and answers at your PC."
    private static let notPairedWords = "Open Astra on your iPhone and sign in there once."
    private static let isOverWords =
        "Your iPhone is no longer paired with that PC. What you did last may not have reached it."
    private static let notSentWords = "Your iPhone is no longer paired with that PC. Nothing was sent."
    /// Nothing here sends what waits by itself: that is a button on the last page.
    private static let answerWaitsWords =
        "Your PC didn't answer. Your answer waits here: send it on the last page when your PC is back."
    private static let wordsWaitWords =
        "Your PC didn't answer. What you said waits here: send it on the last page when your PC is back."

    static let talkPage = "talk"
    static let handoffPage = "handoff"
    static let statusPage = "status"
    private static let quietKey = "astra_watch_quiet"
    private static let unreadKey = "astra_watch_answers_not_read"

    private let sharedDefaults = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)
    private var shownNews: CompanionWidgetSnapshot?
    private let approvalClient: WatchApprovalClient
    private let pttController: WatchPTTController
    private let hapticEngine: WatchHapticEngine
    private let credentialStore: StationCredentialStore
    private let outbox: OfflineOutboxQueue
    private var previousApprovalIds: Set<String> = []
    private var previousRecoveryIds: Set<String> = []
    private var previousHandoffId: String?
    private var previousMissionState: String?
    /// The pairing all of the above is from. The pages hand it back with whatever the person does
    /// on them: that is meant for this PC and for no later one (`isStillMeant`, `goesOn`).
    private(set) var station: PairedStation
    private var pollTask: Task<Void, Never>?

    public init(
        approvalClient: WatchApprovalClient = WatchApprovalClient(),
        pttController: WatchPTTController = WatchPTTController(),
        credentialStore: StationCredentialStore = .shared,
        outbox: OfflineOutboxQueue = .shared
    ) {
        self.approvalClient = approvalClient
        self.pttController = pttController
        self.credentialStore = credentialStore
        self.station = credentialStore.beforeAny
        self.outbox = outbox
        self.localQuietMode = sharedDefaults?.bool(forKey: Self.quietKey) ?? false
        self.speakRepliesAloud = !(sharedDefaults?.bool(forKey: Self.unreadKey) ?? false)
        #if canImport(WatchKit)
        self.hapticEngine = WatchHapticEngine(driver: WatchKitHapticDriver())
        #else
        self.hapticEngine = WatchHapticEngine(driver: NoopWatchHapticDriver())
        #endif
        // A view that watches this model hears nothing of an object inside it.
        audio.$isRecording.assign(to: &$isRecording)
        audio.$isSpeaking.assign(to: &$isSpeaking)
        audio.onTimeUp = { [weak self] in
            guard let self else { return }
            Task { await self.sendRecording() }
        }
    }

    // MARK: - what the pages show

    public var questions: [WatchQuestion] {
        WatchQuestion.all(in: state)
    }

    var pages: [String] {
        questions.map(\.id) + (pendingHandoff == nil ? [] : [Self.handoffPage])
    }

    /// What came of the last thing done, for the page it was done on. Once that page is gone
    /// the first one says it, which is where the person is brought then.
    func result(on page: String) -> String? {
        let isThere = resultPage == Self.statusPage || pages.contains(resultPage)
        return page == (isThere ? resultPage : Self.talkPage) ? bannerMessage : nil
    }

    /// The next thing is being done: the last result is over.
    private func begin(on page: String) {
        bannerMessage = nil
        resultPage = page
    }

    func isBusy(_ question: WatchQuestion) -> Bool {
        switch question.source {
        case let .approval(card): return busyApprovalIds.contains(card.id)
        case let .recovery(proposal): return busyRecoveryIds.contains(proposal.proposalId)
        }
    }

    /// One line under her face: what matters most right now.
    var line: String {
        if isRecording { return "She's listening" }
        if pttBusy { return "She's thinking about it" }
        guard isReachable, let state else { return reachNotice ?? "Looking for your PC" }
        if !questions.isEmpty {
            return questions.count == 1 ? "Astra needs your OK" : "\(questions.count) questions for you"
        }
        if state.pendingApprovalsCount > 0 || state.pendingRecoveryCount > 0 {
            return "Astra needs your OK. Sign in on your phone to see it here."
        }
        if pendingHandoff != nil { return "Go on from the PC" }
        if let mission = state.activeMission { return mission.title }
        if state.dndActive { return "She keeps quiet for now" }
        return "She's here"
    }

    var reachWords: String {
        if let reachNotice { return reachNotice }
        if !isReachable { return "Looking for your PC" }
        return viaPhoneRelay ? "Connected through your iPhone." : "Connected to your PC."
    }

    func closeResult() {
        bannerMessage = nil
    }

    func stopSpeaking() {
        audio.stopSpeaking()
    }

    func answer(_ question: WatchQuestion, allow: Bool, for station: PairedStation) async {
        // The page offers no answer then; this keeps it so whatever the page does.
        guard question.place == .here else { return }
        begin(on: question.id)
        switch question.source {
        case let .approval(card): await decide(card: card, allow: allow, for: station)
        case let .recovery(proposal): await decideRecovery(proposal: proposal, allow: allow, for: station)
        }
    }

    /// Keeps what the watch face shows up to date, and has it drawn again only for news.
    private func keep(_ said: CompanionWidgetSnapshot, from station: PairedStation) {
        var news = said
        news.station = station.pin?.hex
        news.save()
        if let shown = shownNews, !news.isNews(after: shown) { return }
        shownNews = news
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }

    public var currentMood: AstraMood {
        state?.astraMood ?? .neutral
    }

    public var displayStatus: CompanionDisplayStatus {
        guard isReachable, let state else { return .offline }
        if state.pendingApprovalsCount == 0
            && state.pendingRecoveryCount == 0
            && pendingHandoff != nil
        {
            return .handoffReady
        }
        return state.displayStatus
    }

    public var pendingRecoveryProposals: [HybridRecoveryProposal] {
        (state?.recoveryProposals ?? []).filter { $0.status == .pending }
    }

    public func startPolling(intervalSeconds: TimeInterval = 12) {
        stopPolling()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                let nanos = UInt64(max(3, intervalSeconds) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: nanos)
            }
        }
    }

    public func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// Asks how things stand. Once more when the pairing changed meanwhile: what the PC before
    /// said is not shown.
    public func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        while !Task.isCancelled {
            await followPairing()
            let asked = station
            await ask(asked)
            if await lasts(asked) { return }
        }
    }

    /// The iPhone said something about the pairing or a sign-in.
    func pairingWasSaid() async {
        await followPairing()
        await refresh()
    }

    /// Takes the pairing as it is now. Nothing of one PC stays when the phone has another one, or
    /// none, and what is being said or answered at that moment was for the one before.
    private func followPairing() async {
        let now = await credentialStore.paired
        guard now.isLater(than: station) else { return }
        let before = station
        station = now
        // The face may have been cleared for it, so what comes next is news there.
        shownNews = nil
        // Also when the watch knew no PC: the iPhone asked for it then, maybe one it has left.
        forgetWhatThePCSaid()
        // After a start the watch hears which PC it is a moment later. What he began by then,
        // a recording above all, was for no other one.
        guard before.pin != nil else { return }
        let wasDoing = audio.isRecording || pttBusy || handoffBusy || isSendingOutbox
            || !busyApprovalIds.isEmpty || !busyRecoveryIds.isEmpty
        WatchFaceNews.forget()
        bannerMessage = nil
        quickPrompt = ""
        if audio.isRecording { _ = audio.stopRecording() }
        if wasDoing {
            begin(on: Self.talkPage)
            bannerMessage = Self.isOverWords
        }
        queuedOutboxCount = await outbox.list().count
    }

    /// The answer of the store takes a moment, in which the next pairing may have been taken over
    /// here already: so both are asked.
    private func lasts(_ station: PairedStation) async -> Bool {
        let isCurrent = await station.isCurrent
        return isCurrent && !self.station.isLater(than: station)
    }

    /// Whether what the person just did may be done. The work of a button starts a moment after the
    /// finger, and the iPhone may have another PC by then, or none.
    private func isStillMeant(for shown: PairedStation) async -> Bool {
        // Before the watch hears of any PC nothing is meant for another one.
        guard shown.pin != nil else { return true }
        if await lasts(shown) { return true }
        await followPairing()
        begin(on: Self.talkPage)
        bannerMessage = Self.notSentWords
        return false
    }

    /// False once `station` is no longer the paired one: then nothing of what was done for it is
    /// sent on, kept or shown.
    private func goesOn(_ station: PairedStation) async -> Bool {
        if await lasts(station) { return true }
        await followPairing()
        if station.pin == nil { bannerMessage = Self.notPairedWords }
        return false
    }

    private func ask(_ station: PairedStation) async {
        let outcome = await approvalClient.fetchCompanionState(
            requireSession: false,
            using: station
        )
        let handoffOutcome = await approvalClient.fetchPendingHandoff(using: station)
        queuedOutboxCount = await outbox.list().count
        guard await lasts(station) else { return }

        let nextHandoff: PendingHandoffCard?
        if case let .ok(handoffResp) = handoffOutcome {
            nextHandoff = handoffResp.pending
        } else {
            nextHandoff = nil
        }

        switch outcome {
        case let .ok(newState):
            viaPhoneRelay = false
            isReachable = true
            state = newState
            pendingHandoff = nextHandoff
            reachNotice = nil
            keep(CompanionWidgetSnapshot(from: newState, pendingHandoff: nextHandoff), from: station)
            await triggerTransitionHaptics(newState, pendingHandoff: nextHandoff)
        case .unpaired:
            if await askThroughPhone(for: station) { return }
            viaPhoneRelay = false
            isReachable = false
            pendingHandoff = nil
            state = nil
            reachNotice = Self.notPairedWords
        case let .signInRequired(reason):
            viaPhoneRelay = false
            isReachable = false
            reachNotice = reason
        case let .refused(_, reason):
            viaPhoneRelay = false
            isReachable = false
            reachNotice = reason
        case .unreachable:
            if await askThroughPhone(for: station) { return }
            viaPhoneRelay = false
            isReachable = false
            reachNotice = "Can't reach your PC"
        }
    }

    private func forgetWhatThePCSaid() {
        state = nil
        pendingHandoff = nil
        claimedHandoffSummary = nil
        lastTranscript = nil
        lastReply = nil
        isReachable = false
        viaPhoneRelay = false
        reachNotice = nil
        audio.stopSpeaking()
        previousApprovalIds = []
        previousRecoveryIds = []
        previousHandoffId = nil
        previousMissionState = nil
    }

    #if canImport(WatchConnectivity)
    /// Has the iPhone do it, when the watch can't reach the PC itself. The request names the PC:
    /// an iPhone that has another one by now does nothing.
    private func relay(_ request: WatchRelayRequest) async -> WatchRelayResponse? {
        guard case let .success(answer) = await WatchConnectivityBridge.shared.sendRelayRequest(request) else {
            return nil
        }
        return answer
    }
    #endif

    /// False when the iPhone can't tell either.
    private func askThroughPhone(for station: PairedStation) async -> Bool {
        #if canImport(WatchConnectivity)
        let answer = await relay(WatchRelayRequest(action: .status, station: station.pin?.hex))
        // Nothing to show then: there is another PC to ask.
        guard await lasts(station) else { return true }
        guard let answer, answer.ok, let relayedState = answer.companionState else { return false }
        viaPhoneRelay = true
        isReachable = true
        state = relayedState
        pendingHandoff = answer.pendingHandoff
        reachNotice = nil
        if let mirroredActivity = answer.liveActivityState {
            mirroredActivity.save()
        }
        keep(CompanionWidgetSnapshot(from: relayedState, pendingHandoff: answer.pendingHandoff), from: station)
        await triggerTransitionHaptics(relayedState, pendingHandoff: answer.pendingHandoff)
        return true
        #else
        return false
        #endif
    }

    /// 1-tap *"Continue with Astra"* handoff claim (`POST /api/handoff { action: "claim" }`).
    public func claimHandoff(_ card: PendingHandoffCard, for station: PairedStation) async {
        guard await isStillMeant(for: station), !handoffBusy else { return }
        begin(on: Self.handoffPage)
        handoffBusy = true
        defer { handoffBusy = false }

        _ = await hapticEngine.trigger(
            .acknowledged,
            dndActive: state?.dndActive ?? false,
            localQuietMode: localQuietMode,
            userInitiated: true
        )

        let outcome = await approvalClient.claimHandoff(
            ticketId: card.id,
            endpoint: .mobile,
            using: station
        )
        guard await goesOn(station) else { return }
        switch outcome {
        case let .claimed(resp):
            pendingHandoff = nil
            let summaryText = resp.ticket.summary.isEmpty
                ? (resp.ticket.missionTitle ?? resp.ticket.title ?? "")
                : resp.ticket.summary
            claimedHandoffSummary = summaryText
            if let lastTurn = resp.thread.last {
                lastReply = "\(lastTurn.from): \(lastTurn.text)"
            }
            bannerMessage = "You go on from here: \(resp.ticket.missionTitle ?? resp.ticket.title ?? "with Astra")"
            await refresh()
        case let .alreadyClaimedOrExpired(reason):
            pendingHandoff = nil
            bannerMessage = reason
        case let .blocked(_, message):
            bannerMessage = message
        case let .signInRequired(reason):
            bannerMessage = reason
        case let .ownerOnlyForbidden(reason):
            bannerMessage = reason
        case .unpaired:
            bannerMessage = Self.notPairedWords
        case let .refused(_, reason):
            bannerMessage = reason
        case .unreachable:
            let reason = Self.unreachableWords
            #if canImport(WatchConnectivity)
            let answer = await relay(
                WatchRelayRequest(action: .handoffClaim, station: station.pin?.hex, ticketId: card.id)
            )
            guard await goesOn(station) else { return }
            if let resp = answer {
                if resp.ok, let claimed = resp.handoffClaim {
                    viaPhoneRelay = true
                    pendingHandoff = nil
                    let summaryText = claimed.ticket.summary.isEmpty
                        ? (claimed.ticket.missionTitle ?? claimed.ticket.title ?? "")
                        : claimed.ticket.summary
                    claimedHandoffSummary = summaryText
                    if let lastTurn = claimed.thread.last {
                        lastReply = "\(lastTurn.from): \(lastTurn.text)"
                    }
                    bannerMessage = "You go on from here."
                    await refresh()
                    return
                }
                bannerMessage = resp.message ?? reason
                return
            }
            #endif
            bannerMessage = reason
        }
    }

    /// One-tap Approve / Deny with immediate tactile click, PC-only guard, idempotency, and offline fallback.
    public func decide(card: ApprovalCard, allow: Bool, for station: PairedStation) async {
        if card.effectivePcOnly {
            bannerMessage = Self.pcOnlyWords
            return
        }
        guard await isStillMeant(for: station), !busyApprovalIds.contains(card.id) else { return }
        busyApprovalIds.insert(card.id)
        defer { busyApprovalIds.remove(card.id) }

        _ = await hapticEngine.trigger(
            .acknowledged,
            dndActive: state?.dndActive ?? false,
            localQuietMode: localQuietMode,
            userInitiated: true
        )

        let outcome = await approvalClient.submitApproval(
            id: card.id,
            allow: allow,
            title: card.title,
            using: station,
            fallbackOutbox: nil
        )
        guard await goesOn(station) else { return }

        switch outcome {
        case .settled:
            viaPhoneRelay = false
            bannerMessage = allow ? "Allowed once: \(card.title)" : "Not allowed: \(card.title)"
            await refresh()
        case let .alreadySettled(reason):
            bannerMessage = reason
            await refresh()
        case .inFlight:
            break
        case .queuedOffline:
            bannerMessage = Self.answerWaitsWords
        case .invalidApprovalId:
            bannerMessage = "This question can't be answered here."
        case let .pcOnlyApproval(reason):
            bannerMessage = "Approve on PC only. \(reason)"
        case .freshBiometricRequired:
            bannerMessage = "Confirm on your iPhone that it's you, then answer again."
        case .unpaired:
            bannerMessage = Self.notPairedWords
        case let .signInRequired(reason):
            bannerMessage = reason
        case let .refused(_, reason):
            bannerMessage = reason
        case .unreachable:
            let reason = Self.unreachableWords
            #if canImport(WatchConnectivity)
            // Automatic bidirectional WatchConnectivity relay fallback (never relays pcOnly!).
            let relayReq = WatchRelayRequest(
                action: allow ? .approve : .deny,
                station: station.pin?.hex,
                approvalId: card.id,
                allow: allow,
                pcOnly: card.effectivePcOnly,
                sensitive: card.sensitive ?? false,
                metadataText: "\(card.title) \(card.command) \(card.reason)"
            )
            let answer = await relay(relayReq)
            guard await goesOn(station) else { return }
            if let resp = answer {
                if resp.ok {
                    viaPhoneRelay = true
                    bannerMessage = allow ? "Allowed once: \(card.title)" : "Not allowed: \(card.title)"
                    await refresh()
                    queuedOutboxCount = await outbox.list().count
                    return
                }
                if resp.errorCode == HybridRecoveryClient.pcOnlyErrorCode {
                    bannerMessage = Self.pcOnlyWords
                    queuedOutboxCount = await outbox.list().count
                    return
                }
                if resp.statusCode != 503 {
                    bannerMessage = resp.message ?? reason
                    queuedOutboxCount = await outbox.list().count
                    return
                }
            }
            #endif
            let waiting = await outbox.enqueueApproval(id: card.id, allow: allow, title: card.title, for: station)
            guard await goesOn(station) else { return }
            bannerMessage = waiting == nil ? reason : Self.answerWaitsWords
        }
        queuedOutboxCount = await outbox.list().count
    }

    /// Phase 2 Hybrid Recovery Approve / Deny (`POST /api/mission/inbox/act { action: "decide_recovery" }`).
    /// Strictly refuses `pcOnly` proposals locally and surfaces `403 pc-only-approval` / `401 fresh-biometric`.
    public func decideRecovery(
        proposal: HybridRecoveryProposal,
        allow: Bool,
        for station: PairedStation
    ) async {
        if proposal.effectivePcOnly {
            bannerMessage = Self.pcOnlyWords
            return
        }
        guard proposal.isWithinAttemptCap else {
            bannerMessage = "She tried twice and stopped."
            return
        }
        guard await isStillMeant(for: station), !busyRecoveryIds.contains(proposal.proposalId) else { return }
        busyRecoveryIds.insert(proposal.proposalId)
        defer { busyRecoveryIds.remove(proposal.proposalId) }

        _ = await hapticEngine.trigger(
            .acknowledged,
            dndActive: state?.dndActive ?? false,
            localQuietMode: localQuietMode,
            userInitiated: true
        )

        let result = await approvalClient.decideRecovery(
            proposal: proposal,
            allow: allow,
            using: station
        )
        guard await goesOn(station) else { return }
        switch result {
        case let .success(actResp):
            bannerMessage = allow
                ? "Allowed once: \(proposal.proposedStepTitle)"
                : "Not allowed: \(proposal.proposedStepTitle)"
            if !actResp.message.isEmpty {
                bannerMessage = actResp.message
            }
            await refresh()
        case let .failure(.pcOnlyApproval(reason)):
            bannerMessage = "Approve on PC only. \(reason)"
        case .failure(.freshBiometricRequired):
            bannerMessage = "Confirm on your iPhone that it's you, then answer again."
        case .failure(.maxAttemptsExceeded):
            bannerMessage = "She tried twice and stopped."
        case let .failure(.ownerOnlyForbidden(reason)):
            bannerMessage = reason
        case let .failure(.signInRequired(reason)):
            bannerMessage = reason
        case let .failure(.conflict(reason)):
            bannerMessage = reason
            await refresh()
        case .failure(.unpaired):
            bannerMessage = Self.notPairedWords
        case let .failure(.refused(_, reason)):
            bannerMessage = reason
        case .failure(.unreachable):
            let reason = Self.unreachableWords
            #if canImport(WatchConnectivity)
            let relayReq = WatchRelayRequest(
                action: .decideRecovery,
                station: station.pin?.hex,
                proposalId: proposal.proposalId,
                taskId: proposal.taskId.isEmpty ? nil : proposal.taskId,
                allow: allow,
                pcOnly: proposal.effectivePcOnly,
                sensitive: proposal.sensitive,
                metadataText: "\(proposal.proposedStepTitle) \(proposal.proposedCommandPreview)"
            )
            let answer = await relay(relayReq)
            guard await goesOn(station) else { return }
            if let resp = answer {
                if resp.ok {
                    viaPhoneRelay = true
                    bannerMessage = resp.message ?? (allow ? "Allowed once." : "Not allowed.")
                    await refresh()
                    return
                }
                if resp.errorCode == HybridRecoveryClient.pcOnlyErrorCode {
                    bannerMessage = Self.pcOnlyWords
                    return
                }
                bannerMessage = resp.message ?? reason
                return
            }
            #endif
            bannerMessage = reason
        }
    }

    /// Toggles voice Push-to-Talk recording and uploads the clip on stop.
    public func toggleVoicePushToTalk(for shown: PairedStation) async {
        // A recording for the PC before is over by then, and "Send" must not start another one.
        guard await isStillMeant(for: shown) else { return }
        begin(on: Self.talkPage)
        if audio.isRecording {
            await sendRecording()
        } else {
            _ = await hapticEngine.trigger(
                .acknowledged,
                dndActive: state?.dndActive ?? false,
                localQuietMode: localQuietMode,
                userInitiated: true
            )
            let started = await audio.startRecording()
            if !started {
                bannerMessage = audio.lastError ?? "The microphone didn't start. Try again."
            }
        }
    }

    /// Also when the longest time is over: what was said until then is sent, not lost.
    private func sendRecording() async {
        begin(on: Self.talkPage)
        guard let wav = audio.stopRecording() else {
            bannerMessage = audio.lastError ?? "Nothing was heard. Try again."
            return
        }
        await sendVoiceClip(wav)
    }

    /// Sends dictated/typed Push-to-Talk text to `POST /api/companion/ptt` with automatic
    /// WatchConnectivity iPhone relay fallback before queueing offline.
    public func sendTextPushToTalk(for shown: PairedStation) async {
        guard await isStillMeant(for: shown) else { return }
        let prompt = quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !pttBusy else { return }
        let station = self.station
        let message = UUID()
        quickPrompt = ""
        begin(on: Self.talkPage)
        pttBusy = true
        defer { pttBusy = false }

        let outcome = await pttController.sendText(
            prompt,
            id: message,
            using: station,
            fallbackOutbox: nil
        )
        guard await goesOn(station) else { return }
        if case .unreachable = outcome {
            #if canImport(WatchConnectivity)
            let answer = await relay(
                WatchRelayRequest(
                    requestId: message.uuidString,
                    action: .ptt,
                    station: station.pin?.hex,
                    text: prompt,
                    waitForReplyMs: WatchPTTController.defaultWaitForReplyMs
                )
            )
            guard await goesOn(station) else { return }
            if let answer, answer.ok, let ptt = answer.pttResponse {
                viaPhoneRelay = true
                await handlePTTOutcome(ptt.status == "accepted" ? .accepted(ptt) : .replied(ptt))
                return
            }
            #endif
            let waiting = await outbox.enqueue(prompt, id: message, for: station)
            guard await goesOn(station) else { return }
            if let waiting {
                await handlePTTOutcome(.queuedOffline(waiting))
                return
            }
        }
        await handlePTTOutcome(outcome)
    }

    private func sendVoiceClip(_ wav: Data) async {
        let station = self.station
        let message = UUID()
        pttBusy = true
        defer { pttBusy = false }

        let outcome = await pttController.sendAudio(
            wav,
            id: message,
            mimeType: "audio/wav",
            mode: .binaryWav,
            using: station
        )
        guard await goesOn(station) else { return }
        if case .unreachable = outcome {
            #if canImport(WatchConnectivity)
            // Keep base64 voice clips strictly within the 64 KiB WatchConnectivity relay ceiling.
            if wav.count <= 44 * 1024 {
                let answer = await relay(
                    WatchRelayRequest(
                        requestId: message.uuidString,
                        action: .ptt,
                        station: station.pin?.hex,
                        audioBase64: wav.base64EncodedString(),
                        mimeType: "audio/wav",
                        waitForReplyMs: WatchPTTController.defaultWaitForReplyMs
                    )
                )
                guard await goesOn(station) else { return }
                if let answer, answer.ok, let ptt = answer.pttResponse {
                    viaPhoneRelay = true
                    await handlePTTOutcome(ptt.status == "accepted" ? .accepted(ptt) : .replied(ptt))
                    return
                }
            }
            #endif
        }
        await handlePTTOutcome(outcome)
    }

    private func handlePTTOutcome(_ outcome: PTTOutcome) async {
        switch outcome {
        case let .replied(response):
            lastTranscript = response.transcript
            lastReply = response.words ?? Self.answersThereWords
            bannerMessage = nil
            if speakRepliesAloud, !isInBackground, let words = response.words {
                audio.speakReply(words)
            }
            await refresh()
        case let .accepted(response):
            lastTranscript = response.transcript
            lastReply = response.words ?? Self.answersThereWords
            bannerMessage = nil
        case .queuedOffline:
            bannerMessage = Self.wordsWaitWords
        case .unpaired:
            bannerMessage = Self.notPairedWords
        case let .signInRequired(reason):
            bannerMessage = reason
        case let .payloadInvalid(reason):
            bannerMessage = reason
        case let .refused(_, reason):
            bannerMessage = reason
        case .unreachable:
            bannerMessage = Self.unreachableWords
        }
        queuedOutboxCount = await outbox.list().count
    }

    /// Flushes queued approvals, messages, and offline turns once connected.
    public func flushOutbox(for shown: PairedStation) async {
        guard await isStillMeant(for: shown), !isSendingOutbox else { return }
        let station = self.station
        begin(on: Self.statusPage)
        isSendingOutbox = true
        defer { isSendingOutbox = false }
        let flushed = await outbox.flush(using: station)
        _ = await approvalClient.flushOfflineTurns(from: outbox, using: station)
        queuedOutboxCount = await outbox.list().count
        guard await goesOn(station) else { return }
        if let notice = flushed.notice {
            bannerMessage = notice
        } else if queuedOutboxCount > 0 {
            bannerMessage = Self.unreachableWords
        } else {
            bannerMessage = "Everything that waited is sent."
        }
        await refresh()
    }

    private func triggerTransitionHaptics(
        _ next: CompanionState,
        pendingHandoff nextHandoff: PendingHandoffCard?
    ) async {
        let nextIds = Set(next.pendingApprovals.map(\.id))
        let hasNewApproval = !nextIds.subtracting(previousApprovalIds).isEmpty

        let nextRecoveryIds = Set(
            next.recoveryProposals
                .filter { $0.status == .pending }
                .map(\.proposalId)
        )
        let hasNewRecovery = !nextRecoveryIds.subtracting(previousRecoveryIds).isEmpty

        let nextHandoffId = nextHandoff?.id
        let hasNewHandoff = nextHandoffId != nil && nextHandoffId != previousHandoffId

        let missionCompleted =
            previousMissionState != nil
            && previousMissionState != "completed"
            && next.activeMission?.state == "completed"

        previousApprovalIds = nextIds
        previousRecoveryIds = nextRecoveryIds
        previousHandoffId = nextHandoffId
        previousMissionState = next.activeMission?.state

        if hasNewApproval || hasNewRecovery {
            await hapticEngine.trigger(
                .approvalWaiting,
                dndActive: next.dndActive,
                localQuietMode: localQuietMode
            )
        } else if hasNewHandoff {
            await hapticEngine.trigger(
                .handoffReady,
                dndActive: next.dndActive,
                localQuietMode: localQuietMode
            )
        } else if missionCompleted {
            await hapticEngine.trigger(
                .missionComplete,
                dndActive: next.dndActive,
                localQuietMode: localQuietMode
            )
        }
    }
}

/// What the watch face and the Smart Stack show of a PC.
enum WatchFaceNews {
    static func forget() {
        CompanionWidgetSnapshot(displayStatus: .offline).save()
        AstraLiveActivitySnapshotState.clear()
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }
}

extension Notification.Name {
    /// The iPhone said something about the pairing or a sign-in, and the watch has taken it.
    static let astraPairingWasSaid = Notification.Name("app.astranavi.station.pairingWasSaid")
}

private struct NoopWatchHapticDriver: HapticDriver {
    func play(_ cue: WatchHapticCue) async {}
}

private extension View {
    /// Binds watchOS 11 Double Tap (`.handGestureShortcut(.primaryAction)`) to the one thing
    /// to do on the page in front. Only talking and going on from the PC ever get it: an
    /// answer to a question of hers takes a finger on the button.
    @ViewBuilder
    func astraDoubleTapPrimary(enabled: Bool) -> some View {
        if #available(watchOS 11.0, *) {
            if enabled {
                self.handGestureShortcut(.primaryAction)
            } else {
                self
            }
        } else {
            self
        }
    }
}

/// The pages of the watch: talk to her, go on from the PC, one page for each question of
/// hers, and how things stand.
public struct WatchStationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: WatchStationViewModel
    @State private var page = WatchStationViewModel.talkPage

    /// Not a default argument of the other one: that is worked out outside of the main actor,
    /// where the model can't be made.
    public init() {
        _model = StateObject(wrappedValue: WatchStationViewModel())
    }

    public init(model: WatchStationViewModel) {
        _model = StateObject(wrappedValue: model)
    }

    public var body: some View {
        // Read together with what the pages show, and handed back with every tap on them.
        let station = model.station
        TabView(selection: $page) {
            WatchTalkPage(model: model, isInFront: page == WatchStationViewModel.talkPage)
                .tag(WatchStationViewModel.talkPage)
            if let card = model.pendingHandoff {
                handoffPage(card, from: station)
                    .tag(WatchStationViewModel.handoffPage)
            }
            ForEach(model.questions) { question in
                WatchQuestionPage(
                    question: question,
                    isBusy: model.isBusy(question),
                    result: model.result(on: question.id),
                    onCloseResult: { model.closeResult() },
                    onAnswer: { allow in
                        Task { await model.answer(question, allow: allow, for: station) }
                    }
                )
                .tag(question.id)
            }
            WatchStatusPage(model: model)
                .tag(WatchStationViewModel.statusPage)
        }
        .tabViewStyle(.page)
        .navigationTitle("Astra")
        .onReceive(NotificationCenter.default.publisher(for: .astraPairingWasSaid)) { _ in
            Task { await model.pairingWasSaid() }
        }
        .onAppear { model.startPolling() }
        .onDisappear { model.stopPolling() }
        .onChange(of: scenePhase) { phase in
            if phase == .active { model.startPolling() } else { model.stopPolling() }
            model.isInBackground = phase == .background
        }
        .onChange(of: model.pages) { pages in
            // The page in front was answered or taken back: what came of it is on the first.
            let isThere = pages.contains(page)
                || page == WatchStationViewModel.talkPage
                || page == WatchStationViewModel.statusPage
            if !isThere { page = WatchStationViewModel.talkPage }
        }
    }

    private func handoffPage(_ card: PendingHandoffCard, from station: PairedStation) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("Go on from the PC")
                    .font(WatchType.title)
                    .foregroundStyle(Color.watchText)
                    .accessibilityAddTraits(.isHeader)
                Text(card.missionTitle ?? card.title)
                    .font(WatchType.body)
                    .foregroundStyle(Color.watchSoft)
                    .fixedSize(horizontal: false, vertical: true)
                if let result = model.result(on: WatchStationViewModel.handoffPage) {
                    WatchResult(text: result, onClose: { model.closeResult() })
                }
                Button(model.handoffBusy ? "One moment" : "Go on here") {
                    Task { await model.claimHandoff(card, for: station) }
                }
                .buttonStyle(.watchMain)
                .disabled(model.handoffBusy)
                .astraDoubleTapPrimary(enabled: page == WatchStationViewModel.handoffPage)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
        }
    }
}

/// She, one line, and the button to talk to her.
private struct WatchTalkPage: View {
    @ObservedObject var model: WatchStationViewModel
    let isInFront: Bool

    var body: some View {
        let station = model.station
        ScrollView {
            VStack(spacing: 12) {
                WatchMoodFaceView(
                    mood: model.currentMood,
                    status: model.displayStatus,
                    size: 88,
                    isTalking: model.isRecording || model.isSpeaking
                )
                Text(model.line)
                    .font(WatchType.body)
                    .foregroundStyle(Color.watchText)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)

                if let result = model.result(on: WatchStationViewModel.talkPage) {
                    WatchResult(text: result, onClose: { model.closeResult() })
                }

                Button {
                    Task { await model.toggleVoicePushToTalk(for: station) }
                } label: {
                    Label(talkWords, systemImage: model.isRecording ? "stop.fill" : "mic.fill")
                }
                .buttonStyle(.watchMain)
                .disabled(model.pttBusy)
                .astraDoubleTapPrimary(enabled: isInFront)

                if model.isSpeaking {
                    Button("Be quiet") { model.stopSpeaking() }
                        .buttonStyle(.watchQuiet)
                }

                TextField("Write to her", text: $model.quickPrompt)
                    .font(WatchType.body)
                    .disabled(model.pttBusy)
                    .onSubmit {
                        Task { await model.sendTextPushToTalk(for: station) }
                    }

                if let reply = model.lastReply {
                    answer(reply)
                }
            }
            .padding(.horizontal, 8)
        }
    }

    private var talkWords: String {
        if model.isRecording { return "Send" }
        return model.pttBusy ? "Sending" : "Talk to her"
    }

    private func answer(_ reply: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let said = model.lastTranscript, !said.isEmpty {
                Text("You: \(said)")
                    .font(WatchType.small)
                    .foregroundStyle(Color.watchSoft)
            }
            Text(reply)
                .font(WatchType.body)
                .foregroundStyle(Color.watchText)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .privacySensitive()
    }
}

/// One question of hers, whole: what it is, what the PC has checked about it, exactly what will
/// run, and why she asks. The answers come after the end of it, the safe one first.
private struct WatchQuestionPage: View {
    let question: WatchQuestion
    let isBusy: Bool
    let result: String?
    let onCloseResult: () -> Void
    let onAnswer: (Bool) -> Void

    /// Buttons that appear under a finger already on its way down don't count. A result that
    /// comes or goes moves them too.
    @State private var isAwake = false

    init(
        question: WatchQuestion,
        isBusy: Bool,
        result: String?,
        onCloseResult: @escaping () -> Void,
        onAnswer: @escaping (Bool) -> Void
    ) {
        self.question = question
        self.isBusy = isBusy
        self.result = result
        self.onCloseResult = onCloseResult
        self.onAnswer = onAnswer
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(heading)
                    .font(WatchType.small)
                    .foregroundStyle(Color.watchSun)
                Text(question.shown(question.title))
                    .font(WatchType.title)
                    .foregroundStyle(Color.watchText)
                    .accessibilityAddTraits(.isHeader)
                if let facts = question.facts {
                    fact("What it touches", facts.touches)
                    fact("Can it be undone?", facts.undo)
                    fact("Is anything sent?", facts.sent)
                    if question.place != .here { hers(facts) }
                } else {
                    if !question.why.isEmpty { soft(question.why) }
                    soft(QuestionFacts.missing)
                }
                bottom
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
        }
        .task(id: [question.id, result ?? ""]) {
            isAwake = false
            try? await Task.sleep(nanoseconds: 800_000_000)
            if !Task.isCancelled { isAwake = true }
        }
    }

    private var heading: String {
        switch question.source {
        case .approval: return "Astra needs your OK"
        case .recovery: return "She found a way on"
        }
    }

    private func soft(_ text: String) -> some View {
        Text(text)
            .font(WatchType.small)
            .foregroundStyle(Color.watchSoft)
    }

    private func fact(_ name: String, _ answer: QuestionFacts.Answer) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            soft(name)
            Text(question.shown(answer.text))
                .font(WatchType.body)
                .foregroundStyle(ink(answer.tone))
        }
        .accessibilityElement(children: .combine)
        .privacySensitive()
    }

    private func ink(_ tone: QuestionFacts.Tone) -> Color {
        switch tone {
        case .plain, .ok: return Color.watchText
        case .care: return Color.watchSun
        case .final: return Color.watchDanger
        }
    }

    @ViewBuilder
    private func besides(_ facts: QuestionFacts) -> some View {
        ForEach(Array(facts.warnings.enumerated()), id: \.offset) { _, warning in
            Text(warning)
                .font(WatchType.small)
                .foregroundStyle(Color.watchSun)
        }
        if !question.why.isEmpty { soft("Why: \(question.why)") }
        hers(facts)
    }

    @ViewBuilder
    private func hers(_ facts: QuestionFacts) -> some View {
        if !facts.herWords.isEmpty { soft("She says: \(question.shown(facts.herWords))") }
    }

    @ViewBuilder
    private var bottom: some View {
        switch question.place {
        case .here:
            if !question.command.isEmpty {
                soft(question.facts?.exact.label ?? "Exactly what will run")
                Text(question.command)
                    .font(WatchType.command)
                    .foregroundStyle(Color.watchText)
                    .privacySensitive()
            }
            if let facts = question.facts { besides(facts) }
            if let result {
                WatchResult(text: result, onClose: onCloseResult)
            }
            Button("Don't allow") { onAnswer(false) }
                .buttonStyle(.watchQuiet)
                .disabled(isBusy || !isAwake)
            Button(isBusy ? "One moment" : "Allow once") { onAnswer(true) }
                .buttonStyle(question.facts?.undo.tone == .final ? .watchFinal : .watchMain)
                .disabled(isBusy || !isAwake)
        case .onThePhone:
            elsewhere("Read it on your phone", "It is too long for a watch.", "iphone")
        case .atThePC:
            elsewhere("Answer this at your PC", atThePC ?? WatchStationViewModel.pcOnlyWords, "desktopcomputer")
        case .wholeAtThePC:
            elsewhere("Answer this at your PC", WatchStationViewModel.cutShortWords, "desktopcomputer")
        case .nowhere:
            elsewhere("She tried twice and stopped", "Look at it together at your PC.", "pause.circle")
        }
    }

    /// Why only the PC may answer it, when the PC says so.
    private var atThePC: String? {
        guard let reason = question.facts?.pcOnlyReason, !reason.isEmpty else { return nil }
        return question.shown(reason)
    }

    private func elsewhere(_ title: String, _ why: String, _ icon: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(title, systemImage: icon)
                .font(WatchType.title)
                .foregroundStyle(Color.watchSun)
            soft(why)
        }
        .accessibilityElement(children: .combine)
    }
}

/// How things stand, and the few settings a watch has.
private struct WatchStatusPage: View {
    @ObservedObject var model: WatchStationViewModel

    var body: some View {
        let station = model.station
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("How things stand")
                    .font(WatchType.title)
                    .foregroundStyle(Color.watchText)
                    .accessibilityAddTraits(.isHeader)
                Text(model.reachWords)
                    .font(WatchType.small)
                    .foregroundStyle(model.isReachable ? Color.watchSoft : Color.watchSun)
                if let mission = model.state?.activeMission {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(mission.title)
                            .font(WatchType.body)
                            .foregroundStyle(Color.watchText)
                        ProgressView(value: Double(mission.doneSteps), total: Double(max(1, mission.totalSteps)))
                            .tint(Color.watchSky)
                            .accessibilityHidden(true)
                        Text("\(mission.doneSteps) of \(mission.totalSteps) steps done")
                            .font(WatchType.small)
                            .foregroundStyle(Color.watchSoft)
                    }
                }
                if let went = model.claimedHandoffSummary, !went.isEmpty {
                    Text("From the PC: \(went)")
                        .font(WatchType.small)
                        .foregroundStyle(Color.watchSoft)
                        .privacySensitive()
                }
                if let result = model.result(on: WatchStationViewModel.statusPage) {
                    WatchResult(text: result, onClose: { model.closeResult() })
                }
                if model.queuedOutboxCount > 0 {
                    Button(model.isSendingOutbox ? "Sending" : "Send what waits (\(model.queuedOutboxCount))") {
                        Task { await model.flushOutbox(for: station) }
                    }
                    .buttonStyle(.watchQuiet)
                    .disabled(model.isSendingOutbox)
                }
                Toggle("No taps on the wrist", isOn: $model.localQuietMode)
                    .font(WatchType.body)
                    .tint(Color.watchSky)
                Toggle("Read answers aloud", isOn: $model.speakRepliesAloud)
                    .font(WatchType.body)
                    .tint(Color.watchSky)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
        }
    }
}

#if canImport(WatchConnectivity)
/// Thread-safe one-shot gate ensuring `WCSession.sendMessage` callbacks resume a continuation at most once.
private final class WatchRelayContinuationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false

    func tryClaim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !resumed else { return false }
        resumed = true
        return true
    }
}

/// Receives paired Station metadata (address + certificate SHA-256 pin) and live sign-in
/// hand-overs from the paired iPhone via WatchConnectivity, and sends bidirectional
/// `WatchRelayRequest` HTTP/PTT proxy calls when the Watch lacks direct Wi-Fi/Tailscale.
/// Device tokens are persisted ONLY in the Watch Keychain (`StationCredentialStore.shared`),
/// never in `UserDefaults`.
public final class WatchConnectivityBridge: NSObject, WCSessionDelegate, @unchecked Sendable {
    public static let shared = WatchConnectivityBridge()

    private let lock = NSLock()
    private var lastNews: Task<Void, Never>?

    public func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    /// Sends a typed `WatchRelayRequest` to the paired iPhone (`PhoneWatchRelay`) over
    /// `WCSession.sendMessage` when direct Watch -> PC Station networking is unavailable.
    /// Strictly enforces `pcOnly` refusal and the 64 KiB cap before transmitting.
    public func sendRelayRequest(
        _ request: WatchRelayRequest
    ) async -> Result<WatchRelayResponse, WatchRelayError> {
        let payload: [String: Any]
        switch WatchRelayCodec.toWatchMessage(request) {
        case let .success(encoded):
            payload = encoded
        case let .failure(err):
            return .failure(err)
        }

        guard WCSession.isSupported(),
              WCSession.default.activationState == .activated,
              WCSession.default.isReachable
        else {
            return .failure(.invalidRequest("Paired iPhone is not reachable via WatchConnectivity."))
        }

        return await withCheckedContinuation { continuation in
            let gate = WatchRelayContinuationGate()
            WCSession.default.sendMessage(
                payload,
                replyHandler: { reply in
                    guard gate.tryClaim() else { return }
                    continuation.resume(returning: WatchRelayCodec.response(fromWatchReply: reply))
                },
                errorHandler: { error in
                    guard gate.tryClaim() else { return }
                    continuation.resume(
                        returning: .failure(.invalidRequest(error.localizedDescription))
                    )
                }
            )
        }
    }

    public func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        if activationState == .activated {
            applyContext(session.receivedApplicationContext)
        }
    }

    public func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        applyContext(applicationContext)
    }

    public func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        applyContext(message)
    }

    private func applyContext(_ context: [String: Any]) {
        let news = WatchPairing(context)
        // One after the other, in the order the phone said them.
        lock.lock()
        defer { lock.unlock() }
        let before = lastNews
        lastNews = Task {
            await before?.value
            let isOver = await news.apply(to: .shared, outbox: .shared)
            if isOver || news.ends(.load()) { WatchFaceNews.forget() }
            await MainActor.run {
                NotificationCenter.default.post(name: .astraPairingWasSaid, object: nil)
            }
        }
    }
}
#endif
#endif
