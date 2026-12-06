#if os(watchOS)
import AstraStationCore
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
/// Polls `GET /api/companion/state` over SHA-256 pinned TLS (`WatchApprovalClient`), triggers
/// DND-aware WatchKit haptics (`WatchHapticEngine`), executes one-tap Approve/Deny with
/// idempotency + offline outbox fallback, and drives Push-to-Talk (`WatchPTTController`).
@MainActor
public final class WatchStationViewModel: ObservableObject {
    @Published public private(set) var state: CompanionState?
    @Published public private(set) var isReachable = false
    @Published public private(set) var isRefreshing = false
    @Published public private(set) var busyApprovalIds: Set<String> = []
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
        return state.displayStatus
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
        queuedOutboxCount = await outbox.list().count

        switch outcome {
        case let .ok(newState):
            isReachable = true
            await triggerTransitionHaptics(newState)
            state = newState
            bannerMessage = nil
            CompanionWidgetSnapshot(from: newState).save()
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
        case .unpaired:
            isReachable = false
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

    /// One-tap Approve / Deny with immediate tactile click, idempotency, and offline fallback.
    public func decide(card: ApprovalCard, allow: Bool) async {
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
            bannerMessage = "Station unreachable — decision queued."
        case .invalidApprovalId:
            bannerMessage = "Invalid approval ID."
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
            bannerMessage = "Offline — queued for when PC returns."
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

    private func triggerTransitionHaptics(_ next: CompanionState) async {
        let nextIds = Set(next.pendingApprovals.map(\.id))
        let hasNewApproval = !nextIds.subtracting(previousApprovalIds).isEmpty
        let missionCompleted =
            previousMissionState != nil
            && previousMissionState != "completed"
            && next.activeMission?.state == "completed"

        previousApprovalIds = nextIds
        previousMissionState = next.activeMission?.state

        if hasNewApproval {
            await hapticEngine.trigger(
                .approvalWaiting,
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
                    .padding(8)
                    .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        } else if (model.state?.pendingApprovalsCount ?? 0) > 0 {
            Text("\(model.state?.pendingApprovalsCount ?? 0) approval waiting — sign in on iPhone to view.")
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
                    model.audio.isRecording ? "Stop & Send" : (model.pttBusy ? "Sending…" : "Push to Talk"),
                    systemImage: model.audio.isRecording ? "stop.circle.fill" : "mic.fill"
                )
                .font(.caption.bold())
                .frame(maxWidth: .infinity)
            }
            .tint(model.audio.isRecording ? .red : .pink)
            .buttonStyle(.borderedProminent)
            .disabled(model.pttBusy)

            TextField("Dictate to Astra…", text: $model.quickPrompt)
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
