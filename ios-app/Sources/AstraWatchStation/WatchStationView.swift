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
    @Published public private(set) var viaPhoneRelay = false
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
            viaPhoneRelay = false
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
            if await tryRelayStatusRefresh() {
                return
            }
            viaPhoneRelay = false
            isReachable = false
            pendingHandoff = nil
            bannerMessage = "Pair in Astra Station on iPhone first."
        case let .signInRequired(reason):
            viaPhoneRelay = false
            isReachable = false
            bannerMessage = reason
        case let .refused(_, reason):
            viaPhoneRelay = false
            isReachable = false
            bannerMessage = reason
        case .unreachable:
            if await tryRelayStatusRefresh() {
                return
            }
            viaPhoneRelay = false
            isReachable = false
            bannerMessage = "PC Station offline."
        }
    }

    private func tryRelayStatusRefresh() async -> Bool {
        #if canImport(WatchConnectivity)
        let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(
            WatchRelayRequest(action: .status)
        )
        guard case let .success(resp) = relayResult,
              resp.ok,
              let relayedState = resp.companionState
        else {
            return false
        }
        viaPhoneRelay = true
        isReachable = true
        await triggerTransitionHaptics(relayedState, pendingHandoff: resp.pendingHandoff)
        state = relayedState
        pendingHandoff = resp.pendingHandoff
        bannerMessage = nil
        CompanionWidgetSnapshot(from: relayedState, pendingHandoff: resp.pendingHandoff).save()
        if let mirroredActivity = resp.liveActivityState {
            mirroredActivity.save()
        }
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
        return true
        #else
        return false
        #endif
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
            #if canImport(WatchConnectivity)
            let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(
                WatchRelayRequest(action: .handoffClaim, ticketId: card.id)
            )
            if case let .success(resp) = relayResult {
                if resp.ok, let claimed = resp.handoffClaim {
                    viaPhoneRelay = true
                    pendingHandoff = nil
                    let summaryText = claimed.ticket.summary.isEmpty
                        ? (claimed.ticket.missionTitle ?? claimed.ticket.title ?? "Continued on Watch.")
                        : claimed.ticket.summary
                    claimedHandoffSummary = summaryText
                    if let lastTurn = claimed.thread.last {
                        lastReply = "\(lastTurn.from): \(lastTurn.text)"
                    }
                    bannerMessage = "Continued via iPhone."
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
            fallbackOutbox: nil
        )

        switch outcome {
        case .settled:
            viaPhoneRelay = false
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
            #if canImport(WatchConnectivity)
            // Automatic bidirectional WatchConnectivity relay fallback (never relays pcOnly!).
            let relayReq = WatchRelayRequest(
                action: allow ? .approve : .deny,
                approvalId: card.id,
                allow: allow,
                pcOnly: card.effectivePcOnly,
                sensitive: card.sensitive ?? false,
                metadataText: "\(card.title) \(card.command) \(card.reason)"
            )
            let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(relayReq)
            if case let .success(resp) = relayResult {
                if resp.ok {
                    viaPhoneRelay = true
                    bannerMessage = allow ? "Approved via iPhone: \(card.title)" : "Denied via iPhone: \(card.title)"
                    await refresh()
                    queuedOutboxCount = await outbox.list().count
                    return
                }
                if resp.errorCode == HybridRecoveryClient.pcOnlyErrorCode {
                    bannerMessage = "Approve on PC only."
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
            if await outbox.enqueueApproval(id: card.id, allow: allow, title: card.title) != nil {
                bannerMessage = "Station unreachable \u{2014} decision queued."
            } else {
                bannerMessage = reason
            }
        }
        queuedOutboxCount = await outbox.list().count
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
            #if canImport(WatchConnectivity)
            let relayReq = WatchRelayRequest(
                action: .decideRecovery,
                proposalId: proposal.proposalId,
                taskId: proposal.taskId.isEmpty ? nil : proposal.taskId,
                allow: allow,
                pcOnly: proposal.effectivePcOnly,
                sensitive: proposal.sensitive,
                metadataText: "\(proposal.proposedStepTitle) \(proposal.proposedCommandPreview)"
            )
            let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(relayReq)
            if case let .success(resp) = relayResult {
                if resp.ok {
                    viaPhoneRelay = true
                    bannerMessage = resp.message ?? (allow ? "Approved via iPhone." : "Denied via iPhone.")
                    await refresh()
                    return
                }
                if resp.errorCode == HybridRecoveryClient.pcOnlyErrorCode {
                    bannerMessage = "Approve on PC only."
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

    /// Sends dictated/typed Push-to-Talk text to `POST /api/companion/ptt` with automatic
    /// WatchConnectivity iPhone relay fallback before queueing offline.
    public func sendTextPushToTalk() async {
        let prompt = quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !pttBusy else { return }
        quickPrompt = ""
        pttBusy = true
        defer { pttBusy = false }

        let outcome = await pttController.sendText(
            prompt,
            using: credentialStore,
            fallbackOutbox: nil
        )
        if case .unreachable = outcome {
            #if canImport(WatchConnectivity)
            let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(
                WatchRelayRequest(
                    action: .ptt,
                    text: prompt,
                    waitForReplyMs: WatchPTTController.defaultWaitForReplyMs
                )
            )
            if case let .success(resp) = relayResult, resp.ok, let ptt = resp.pttResponse {
                viaPhoneRelay = true
                await handlePTTOutcome(ptt.status == "accepted" ? .accepted(ptt) : .replied(ptt))
                return
            }
            #endif
            if let queued = await outbox.enqueue(prompt, kind: .say) {
                await handlePTTOutcome(.queuedOffline(queued))
                return
            }
        }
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
        if case .unreachable = outcome {
            #if canImport(WatchConnectivity)
            // Keep base64 voice clips strictly within the 64 KiB WatchConnectivity relay ceiling.
            if wav.count <= 44 * 1024 {
                let relayResult = await WatchConnectivityBridge.shared.sendRelayRequest(
                    WatchRelayRequest(
                        action: .ptt,
                        audioBase64: wav.base64EncodedString(),
                        mimeType: "audio/wav",
                        waitForReplyMs: WatchPTTController.defaultWaitForReplyMs
                    )
                )
                if case let .success(resp) = relayResult, resp.ok, let ptt = resp.pttResponse {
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

private extension View {
    /// Binds watchOS 11 Apple Watch Double Tap (`.handGestureShortcut(.primaryAction)`) ONLY
    /// when `enabled == true` (strictly disabled on all `pcOnly` cards and proposals).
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

/// Primary Apple Watch SwiftUI Watch Station view.
public struct WatchStationView: View {
    @StateObject private var model: WatchStationViewModel

    public init(model: WatchStationViewModel = WatchStationViewModel()) {
        _model = StateObject(wrappedValue: model)
    }

    /// Selects a single non-`pcOnly` primary action target for watchOS 11 Double Tap.
    /// Strictly skips every `pcOnly` approval card or sensitive recovery proposal.
    private var primaryDoubleTapTarget: String {
        if model.pendingHandoff != nil {
            return "handoff"
        }
        if let firstSafeApproval = (model.state?.pendingApprovals ?? []).first(where: { !$0.effectivePcOnly }) {
            return "approval:\(firstSafeApproval.id)"
        }
        if let firstSafeRecovery = model.pendingRecoveryProposals.first(where: { !$0.effectivePcOnly && $0.isWithinAttemptCap }) {
            return "recovery:\(firstSafeRecovery.proposalId)"
        }
        return "ptt"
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
                if model.viaPhoneRelay {
                    Label("via iPhone", systemImage: "iphone")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.cyan)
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
                .astraDoubleTapPrimary(enabled: primaryDoubleTapTarget == "handoff")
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
                                .astraDoubleTapPrimary(
                                    enabled: !proposal.effectivePcOnly
                                        && primaryDoubleTapTarget == "recovery:\(proposal.proposalId)"
                                )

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
                                .astraDoubleTapPrimary(
                                    enabled: !card.effectivePcOnly
                                        && primaryDoubleTapTarget == "approval:\(card.id)"
                                )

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
            .astraDoubleTapPrimary(enabled: primaryDoubleTapTarget == "ptt")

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
