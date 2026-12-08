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
/// Polls `GET /api/companion/state` and `GET /api/handoff/pending` over SHA-256 pinned TLS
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
    @Published public private(set) var isRefreshing = false
    @Published public private(set) var busyApprovalIds: Set<String> = []
    @Published public private(set) var busyRecoveryIds: Set<String> = []
    @Published public private(set) var pttBusy = false
    @Published public private(set) var lastTranscript: String?
    @Published public private(set) var lastReply: String?
    @Published public private(set) var bannerMessage: String?
    @Published public private(set) var queuedOutboxCount = 0
    @Published public var localQuietMode = false
    @Published public var speakRepliesAloud = true
    @Published public var quickPrompt = ""

    public let audio = WatchAudioBridge()

    private let approvalClient: WatchApprovalClient
    private let pttController: WatchPTTController
    private let hapticEngine: WatchHapticEngine
    private let credentialStore: StationCredentialStore
    private let outbox: OfflineOutboxQueue
    private var previousApprovalIds: Set<String> = []
    private var previousRecoveryIds: Set<String> = []
    private var previousHandoffId: String?
    private var previousMissionState: String?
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
        self.outbox = outbox
        #if canImport(WatchKit)
        self.hapticEngine = WatchHapticEngine(driver: WatchKitHapticDriver())
        #else
        self.hapticEngine = WatchHapticEngine(driver: NoopWatchHapticDriver())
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

    public func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }

        let outcome = await approvalClient.fetchCompanionState(
            requireSession: false,
            using: credentialStore
        )
        let handoffOutcome = await approvalClient.fetchPendingHandoff(using: credentialStore)
        queuedOutboxCount = await outbox.list().count

        let nextHandoff: PendingHandoffCard?
        if case let .ok(handoffResp) = handoffOutcome {
            nextHandoff = handoffResp.pending
        } else {
            nextHandoff = nil
        }

        switch outcome {
        case let .ok(newState):
            isReachable = true
            await triggerTransitionHaptics(newState, pendingHandoff: nextHandoff)
            state = newState
            pendingHandoff = nextHandoff
            bannerMessage = nil
            CompanionWidgetSnapshot(from: newState, pendingHandoff: nextHandoff).save()
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
        case .unpaired:
            isReachable = false
            pendingHandoff = nil
            bannerMessage = "Pair in Astra Station on iPhone first."
        case let .signInRequired(reason):
            isReachable = false
            bannerMessage = reason
        case let .refused(_, reason):
            isReachable = false
            bannerMessage = reason
        case .unreachable:
            isReachable = false
            bannerMessage = "PC Station offline."
        }
    }

    /// 1-tap *"Continue with Astra"* handoff claim (`POST /api/handoff { action: "claim" }`).
    public func claimHandoff(_ card: PendingHandoffCard) async {
        guard !handoffBusy else { return }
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
            using: credentialStore
        )
        switch outcome {
        case let .claimed(resp):
            pendingHandoff = nil
            let summaryText = resp.ticket.summary.isEmpty
                ? (resp.ticket.missionTitle ?? resp.ticket.title ?? "Continued on Watch.")
                : resp.ticket.summary
            claimedHandoffSummary = summaryText
            if let lastTurn = resp.thread.last {
                lastReply = "\(lastTurn.from): \(lastTurn.text)"
            }
            bannerMessage = "Continued: \(resp.ticket.missionTitle ?? resp.ticket.title ?? "Astra")"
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
            bannerMessage = OfflineOutboxQueue.notPairedNotice
        case let .refused(_, reason):
            bannerMessage = reason
        case let .unreachable(reason):
            bannerMessage = reason
        }
    }

    /// One-tap Approve / Deny with immediate tactile click, PC-only guard, idempotency, and offline fallback.
    public func decide(card: ApprovalCard, allow: Bool) async {
        if card.effectivePcOnly {
            bannerMessage = "Approve on PC only."
            return
        }
        guard !busyApprovalIds.contains(card.id) else { return }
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
            using: credentialStore,
            fallbackOutbox: outbox
        )
        queuedOutboxCount = await outbox.list().count

        switch outcome {
        case .settled:
            bannerMessage = allow ? "Approved: \(card.title)" : "Denied: \(card.title)"
            await refresh()
        case let .alreadySettled(reason):
            bannerMessage = reason
            await refresh()
        case .inFlight:
            break
        case .queuedOffline:
            bannerMessage = "Station unreachable \u{2014} decision queued."
        case .invalidApprovalId:
            bannerMessage = "Invalid approval ID."
        case let .pcOnlyApproval(reason):
            bannerMessage = "Approve on PC only. \(reason)"
        case .freshBiometricRequired:
            bannerMessage = "Fresh biometric sign-in (<=5m) required on iPhone."
        case .unpaired:
            bannerMessage = OfflineOutboxQueue.notPairedNotice
        case let .signInRequired(reason):
            bannerMessage = reason
        case let .refused(_, reason):
            bannerMessage = reason
        case let .unreachable(reason):
            bannerMessage = reason
        }
    }

    /// Phase 2 Hybrid Recovery Approve / Deny (`POST /api/mission/inbox/act { action: "decide_recovery" }`).
    /// Strictly refuses `pcOnly` proposals locally and surfaces `403 pc-only-approval` / `401 fresh-biometric`.
    public func decideRecovery(proposal: HybridRecoveryProposal, allow: Bool) async {
        if proposal.effectivePcOnly {
            bannerMessage = "Approve on PC only."
            return
        }
        guard proposal.isWithinAttemptCap else {
            bannerMessage = "Recovery attempt limit (2/2) reached."
            return
        }
        guard !busyRecoveryIds.contains(proposal.proposalId) else { return }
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
            using: credentialStore
        )
        switch result {
        case let .success(actResp):
            bannerMessage = allow
                ? "Approved step \(proposal.stepNumber) retry."
                : "Denied step \(proposal.stepNumber) retry."
            if !actResp.message.isEmpty {
                bannerMessage = actResp.message
            }
            await refresh()
        case let .failure(.pcOnlyApproval(reason)):
            bannerMessage = "Approve on PC only. \(reason)"
        case .failure(.freshBiometricRequired):
            bannerMessage = "Fresh biometric verification (<=5m) required on iPhone."
        case let .failure(.maxAttemptsExceeded(_, maxAttempts)):
            bannerMessage = "Recovery limit (\(maxAttempts)/\(maxAttempts)) reached."
        case let .failure(.ownerOnlyForbidden(reason)):
            bannerMessage = reason
        case let .failure(.signInRequired(reason)):
            bannerMessage = reason
        case let .failure(.conflict(reason)):
            bannerMessage = reason
            await refresh()
        case .failure(.unpaired):
            bannerMessage = OfflineOutboxQueue.notPairedNotice
        case let .failure(.refused(_, reason)):
            bannerMessage = reason
        case let .failure(.unreachable(reason)):
            bannerMessage = reason
        }
    }

    /// Toggles voice Push-to-Talk recording and uploads the clip on stop.
    public func toggleVoicePushToTalk() async {
        if audio.isRecording {
            guard let wav = audio.stopRecording() else {
                bannerMessage = audio.lastError ?? "No voice captured."
                return
            }
            await sendVoiceClip(wav)
        } else {
            _ = await hapticEngine.trigger(
                .acknowledged,
                dndActive: state?.dndActive ?? false,
                localQuietMode: localQuietMode,
                userInitiated: true
            )
            let started = await audio.startRecording()
            if !started {
                bannerMessage = audio.lastError ?? "Unable to record."
            }
        }
    }

    /// Sends dictated/typed Push-to-Talk text to `POST /api/companion/ptt`.
    public func sendTextPushToTalk() async {
        let prompt = quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !pttBusy else { return }
        quickPrompt = ""
        pttBusy = true
        defer { pttBusy = false }

        let outcome = await pttController.sendText(
            prompt,
            using: credentialStore,
            fallbackOutbox: outbox
        )
        await handlePTTOutcome(outcome)
    }

    private func sendVoiceClip(_ wav: Data) async {
        pttBusy = true
        defer { pttBusy = false }

        let outcome = await pttController.sendAudio(
            wav,
            mimeType: "audio/wav",
            mode: .binaryWav,
            using: credentialStore
        )
        await handlePTTOutcome(outcome)
    }

    private func handlePTTOutcome(_ outcome: PTTOutcome) async {
        queuedOutboxCount = await outbox.list().count
        switch outcome {
        case let .replied(response):
            lastTranscript = response.transcript
            lastReply = response.reply
            bannerMessage = nil
            if speakRepliesAloud, let reply = response.reply {
                audio.speakReply(reply)
            }
            await refresh()
        case let .accepted(response):
            lastTranscript = response.transcript
            lastReply = response.reply ?? "Astra heard you and is replying on desktop."
            bannerMessage = nil
        case .queuedOffline:
            bannerMessage = "Offline \u{2014} queued for when PC returns."
        case .unpaired:
            bannerMessage = OfflineOutboxQueue.notPairedNotice
        case let .signInRequired(reason):
            bannerMessage = reason
        case let .payloadInvalid(reason):
            bannerMessage = reason
        case let .refused(_, reason):
            bannerMessage = reason
        case let .unreachable(reason):
            bannerMessage = reason
        }
    }

    /// Flushes queued approvals, messages, and offline turns once connected.
    public func flushOutbox() async {
        let flushed = await outbox.flush(using: credentialStore)
        _ = await approvalClient.flushOfflineTurns(from: outbox, using: credentialStore)
        queuedOutboxCount = await outbox.list().count
        if let notice = flushed.notice {
            bannerMessage = notice
        } else if flushed.sent > 0 {
            bannerMessage = "Synced \(flushed.sent) queued item(s)."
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

private struct NoopWatchHapticDriver: HapticDriver {
    func play(_ cue: WatchHapticCue) async {}
}

/// Primary Apple Watch SwiftUI Watch Station view.
public struct WatchStationView: View {
    @StateObject private var model: WatchStationViewModel

    public init(model: WatchStationViewModel = WatchStationViewModel()) {
        _model = StateObject(wrappedValue: model)
    }

    public var body: some View {
        ScrollView {
            VStack(spacing: 10) {
                headerCard

                if let banner = model.bannerMessage {
                    Text(banner)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                handoffSection
                recoverySection
                approvalsSection
                pushToTalkSection

                if model.queuedOutboxCount > 0 {
                    Button {
                        Task { await model.flushOutbox() }
                    } label: {
                        Label("Sync (\(model.queuedOutboxCount))", systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption2)
                    }
                    .buttonStyle(.bordered)
                }

                Toggle("Watch Quiet", isOn: $model.localQuietMode)
                    .font(.caption2)
            }
            .padding(.horizontal, 6)
        }
        .navigationTitle("Astra")
        .onAppear { model.startPolling() }
        .onDisappear { model.stopPolling() }
    }

    private var headerCard: some View {
        HStack(spacing: 8) {
            WatchMoodFaceView(mood: model.currentMood, status: model.displayStatus, size: 46)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.displayStatus.rawValue)
                    .font(.headline)
                    .lineLimit(1)
                if let mission = model.state?.activeMission {
                    Text("\(mission.title) (\(mission.doneSteps)/\(mission.totalSteps))")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                } else {
                    Text(model.currentMood.displayLabel)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if model.state?.dndActive == true {
                    Label(model.state?.gameName ?? "DND", systemImage: "moon.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.yellow)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(8)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder
    private var handoffSection: some View {
        if let card = model.pendingHandoff {
            VStack(alignment: .leading, spacing: 6) {
                Label("Continue with Astra", systemImage: "arrow.forward.circle.fill")
                    .font(.caption.bold())
                    .foregroundStyle(.yellow)
                Text(card.missionTitle ?? card.title)
                    .font(.caption2)
                    .lineLimit(2)
                Button {
                    Task { await model.claimHandoff(card) }
                } label: {
                    Label(
                        model.handoffBusy ? "Claiming\u{2026}" : "Continue with Astra",
                        systemImage: "play.fill"
                    )
                    .font(.caption2.bold())
                    .frame(maxWidth: .infinity)
                }
                .tint(.cyan)
                .buttonStyle(.borderedProminent)
                .disabled(model.handoffBusy)
            }
            .padding(8)
            .background(Color.cyan.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
        } else if let claimed = model.claimedHandoffSummary, !claimed.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
                Text("Handoff active")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.cyan)
                Text(claimed)
                    .font(.caption2)
                    .lineLimit(3)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(7)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder
    private var recoverySection: some View {
        let proposals = model.pendingRecoveryProposals
        if !proposals.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("Hybrid Recovery (\(proposals.count))")
                    .font(.caption.bold())
                    .foregroundStyle(.pink)
                ForEach(proposals) { proposal in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(proposal.compactHeadline)
                            .font(.caption.bold())
                            .foregroundStyle(.yellow)
                            .fixedSize(horizontal: false, vertical: true)
                        if !proposal.proposedStepTitle.isEmpty {
                            Text(proposal.proposedStepTitle)
                                .font(.caption2)
                                .lineLimit(2)
                        }
                        if proposal.effectivePcOnly {
                            Label("Approve on PC only", systemImage: "lock.fill")
                                .font(.caption2.bold())
                                .foregroundStyle(.orange)
                        } else if !proposal.isWithinAttemptCap {
                            Text("Max attempts (2/2) reached")
                                .font(.caption2)
                                .foregroundStyle(.orange)
                        } else {
                            HStack(spacing: 6) {
                                Button {
                                    Task { await model.decideRecovery(proposal: proposal, allow: true) }
                                } label: {
                                    Label("Approve", systemImage: "checkmark")
                                        .font(.caption2.bold())
                                        .frame(maxWidth: .infinity)
                                }
                                .tint(.green)
                                .buttonStyle(.borderedProminent)
                                .disabled(model.busyRecoveryIds.contains(proposal.proposalId))

                                Button(role: .destructive) {
                                    Task { await model.decideRecovery(proposal: proposal, allow: false) }
                                } label: {
                                    Label("Deny", systemImage: "xmark")
                                        .font(.caption2.bold())
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.bordered)
                                .disabled(model.busyRecoveryIds.contains(proposal.proposalId))
                            }
                        }
                    }
                    .padding(8)
                    .background(Color.pink.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        } else if let summary = model.state?.pendingRecoverySummary {
            VStack(alignment: .leading, spacing: 4) {
                Text(summary.compactHeadline)
                    .font(.caption.bold())
                    .foregroundStyle(.yellow)
                Text(summary.proposedStepTitle.isEmpty ? summary.failedStepTitle : summary.proposedStepTitle)
                    .font(.caption2)
                    .lineLimit(2)
                if summary.effectivePcOnly {
                    Label("Approve on PC only", systemImage: "lock.fill")
                        .font(.caption2.bold())
                        .foregroundStyle(.orange)
                } else {
                    Text("Sign in on iPhone to approve or deny.")
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(8)
            .background(Color.pink.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder
    private var approvalsSection: some View {
        let cards = model.state?.pendingApprovals ?? []
        if !cards.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("Approvals (\(cards.count))")
                    .font(.caption.bold())
                    .foregroundStyle(.yellow)
                ForEach(cards) { card in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(card.title)
                            .font(.caption.bold())
                            .lineLimit(2)
                        Text(card.command)
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                        if card.effectivePcOnly {
                            Label("Approve on PC only", systemImage: "lock.fill")
                                .font(.caption2.bold())
                                .foregroundStyle(.orange)
                        } else {
                            HStack(spacing: 6) {
                                Button {
                                    Task { await model.decide(card: card, allow: true) }
                                } label: {
                                    Label("Approve", systemImage: "checkmark")
                                        .font(.caption2.bold())
                                        .frame(maxWidth: .infinity)
                                }
                                .tint(.green)
                                .buttonStyle(.borderedProminent)
                                .disabled(model.busyApprovalIds.contains(card.id))

                                Button(role: .destructive) {
                                    Task { await model.decide(card: card, allow: false) }
                                } label: {
                                    Label("Deny", systemImage: "xmark")
                                        .font(.caption2.bold())
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.bordered)
                                .disabled(model.busyApprovalIds.contains(card.id))
                            }
                        }
                    }
                    .padding(8)
                    .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        } else if (model.state?.pendingApprovalsCount ?? 0) > 0 {
            Text("\(model.state?.pendingApprovalsCount ?? 0) approval waiting \u{2014} sign in on iPhone to view.")
                .font(.caption2)
                .foregroundStyle(.yellow)
        }
    }

    private var pushToTalkSection: some View {
        VStack(spacing: 6) {
            Button {
                Task { await model.toggleVoicePushToTalk() }
            } label: {
                Label(
                    model.audio.isRecording ? "Stop & Send" : (model.pttBusy ? "Sending\u{2026}" : "Push to Talk"),
                    systemImage: model.audio.isRecording ? "stop.circle.fill" : "mic.fill"
                )
                .font(.caption.bold())
                .frame(maxWidth: .infinity)
            }
            .tint(model.audio.isRecording ? Color.red : Color.pink)
            .buttonStyle(.borderedProminent)
            .disabled(model.pttBusy)

            TextField("Dictate to Astra\u{2026}", text: $model.quickPrompt)
                .onSubmit {
                    Task { await model.sendTextPushToTalk() }
                }

            if let reply = model.lastReply {
                VStack(alignment: .leading, spacing: 3) {
                    if let transcript = model.lastTranscript, !transcript.isEmpty {
                        Text("You: \(transcript)")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }
                    Text(reply)
                        .font(.caption2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(7)
                .background(Color.cyan.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }
}

#if canImport(WatchConnectivity)
/// Receives paired Station metadata (address + certificate SHA-256 pin) and live sign-in
/// hand-overs from the paired iPhone via WatchConnectivity. Device tokens are persisted ONLY
/// in the Watch Keychain (`StationCredentialStore.shared`), never in `UserDefaults`.
public final class WatchConnectivityBridge: NSObject, WCSessionDelegate, @unchecked Sendable {
    public static let shared = WatchConnectivityBridge()

    public func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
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
        let address = context["stationAddress"] as? String
        let pinHex = context["stationPinSha256"] as? String
        let handOver = StationPageBridge.handOver(from: context)
        Task {
            if let address, let pinHex {
                await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
            }
            if let handOver {
                await StationCredentialStore.shared.take(handOver)
            }
        }
    }
}
#endif
#endif
