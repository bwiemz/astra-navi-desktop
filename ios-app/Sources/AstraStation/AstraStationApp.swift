#if os(iOS)
import AstraStationCore
#if canImport(LocalAuthentication)
import LocalAuthentication
#endif
import SwiftUI
#if canImport(WatchConnectivity)
import WatchConnectivity
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

@main
public struct AstraStationApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var discovery = StationDiscovery()
    @StateObject private var presence = PresenceReporter()
    // The address and the certificate fingerprint are not secrets. The device token is one:
    // it is kept in the Keychain (`StationCredentialStore`), never here.
    @AppStorage("astra_station_url") private var stationUrlString = ""
    @AppStorage("astra_station_cert_sha256") private var stationCertSha256 = ""
    @AppStorage("astra_station_mesh_kind") private var stationMeshKind = ""
    @State private var unlocked = false
    @State private var authError = ""
    /// Queued messages the station refused for good (dropped from the outbox), or why it
    /// kept them all for later: said here.
    @State private var outboxRefusals: String?
    @State private var activeSheet: CompanionSheet?
    @State private var liveMood: AstraMood = .neutral
    @State private var activeMissionSnapshot: CompanionActiveMission?
    @State private var voiceSessionActive = false
    @State private var dockedMonitoringActive = false

    // Phase 1-2 continuity, hybrid recovery, and Private Mesh deep-link confirmation state
    @State private var pendingMeshConfirmation: PrivateMeshTarget?
    @State private var meshLinkError: String?
    @State private var pendingHandoff: PendingHandoffCard?
    @State private var claimedHandoffTicket: HandoffTicket?
    @State private var handoffPinnedMission: HandoffPinnedMission?
    @State private var mirroredTurns: [MirroredThreadTurn] = []
    @State private var handoffLoading = false
    @State private var handoffNotice: String?
    @State private var handoffPrivacyBlocked = false

    @State private var recoveryProposals: [HybridRecoveryProposal] = []
    @State private var recoveryLoading = false
    @State private var busyRecoveryIds: Set<String> = []
    @State private var recoveryNotes: [String: String] = [:]
    @State private var recoveryBanner: String?

    private let outbox = OfflineOutboxQueue.shared
    private let companionClient = WatchApprovalClient()

    private enum CompanionSheet: Identifiable {
        case arDesk
        case ancsGuide
        case presenceSettings
        case privateMeshSetup
        case handoffThread
        case hybridRecovery

        var id: Int {
            switch self {
            case .arDesk: return 1
            case .ancsGuide: return 2
            case .presenceSettings: return 3
            case .privateMeshSetup: return 4
            case .handoffThread: return 5
            case .hybridRecovery: return 6
            }
        }
    }

    public init() {
        // A token an earlier build may have left in UserDefaults moves to the Keychain.
        LegacyStationToken.moveOut(of: .standard, into: KeychainSecretStore())
        #if canImport(WatchConnectivity)
        PhoneWatchRelay.shared.activate()
        #endif
    }

    private var hasExistingPairing: Bool {
        !stationUrlString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !stationCertSha256.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var body: some Scene {
        WindowGroup {
            Group {
                if let url = URL(string: stationUrlString), !stationCertSha256.isEmpty {
                    if unlocked {
                        ZStack(alignment: .top) {
                            // What is queued goes out when the page's user has signed in: the
                            // outbox sends under that session, and has none before.
                            StationWebView(
                                url: url,
                                pinnedSha256Hex: stationCertSha256,
                                onSignedIn: { sendQueued() },
                                onARCommand: { command in handleARCommand(command) }
                            )
                            .ignoresSafeArea(.container, edges: .bottom)

                            VStack(spacing: 8) {
                                HStack {
                                    Spacer()
                                    companionToolsMenu
                                }
                                .padding(.top, 8)
                                .padding(.trailing, 10)

                                if let card = pendingHandoff {
                                    HandoffBannerView(
                                        card: card,
                                        isClaiming: handoffLoading,
                                        onClaim: { claimHandoff(card) },
                                        onDismiss: { pendingHandoff = nil }
                                    )
                                    .padding(.horizontal, 12)
                                }
                            }
                        }
                    } else {
                        unlockView
                    }
                } else {
                    pairingSetupView
                }
            }
            .onAppear {
                discovery.start()
                syncNonSecretPairingToAppGroup()
                let address = stationUrlString
                let pinHex = stationCertSha256
                Task {
                    await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
                    await refreshContinuitySignals()
                }
                if presence.enabled {
                    presence.start()
                }
            }
            .onDisappear { discovery.stop() }
            .onOpenURL { incoming in
                handleDeepLink(incoming)
            }
            .onAstraStartVoicePttRequested {
                voiceSessionActive = true
                #if canImport(ActivityKit)
                if #available(iOS 16.2, *) {
                    let mood = liveMood
                    Task { @MainActor in
                        await AstraLiveActivityManager.shared.startVoiceCallActivity(
                            mood: mood,
                            headline: "Voice push-to-talk",
                            audioSessionActive: true
                        )
                    }
                }
                #endif
            }
            .onChange(of: scenePhase) { newPhase in
                #if canImport(ActivityKit)
                if #available(iOS 16.2, *) {
                    let voiceActive = voiceSessionActive
                    let dockedActive = dockedMonitoringActive
                    let mission = activeMissionSnapshot
                    let mood = liveMood
                    Task { @MainActor in
                        await AstraLiveActivityManager.shared.handleScenePhaseChange(
                            newPhase,
                            isVoiceSessionActive: voiceActive,
                            isDockedMonitoring: dockedActive,
                            activeMission: mission,
                            mood: mood
                        )
                    }
                }
                #endif
            }
            .sheet(item: $activeSheet) { sheet in
                switch sheet {
                case .arDesk:
                    ARDeskView(mood: $liveMood) { activeSheet = nil }
                case .ancsGuide:
                    ANCSCompanionView { activeSheet = nil }
                case .presenceSettings:
                    presenceSheet
                case .privateMeshSetup:
                    PrivateMeshSetupView(
                        existingAddress: stationUrlString,
                        existingPinHex: stationCertSha256,
                        onConfirmTarget: { target in
                            applyConfirmedMeshTarget(target)
                            activeSheet = nil
                        },
                        onClose: { activeSheet = nil }
                    )
                case .handoffThread:
                    HandoffThreadSheetView(
                        pendingCard: pendingHandoff,
                        claimedTicket: claimedHandoffTicket,
                        pinnedMission: handoffPinnedMission,
                        turns: mirroredTurns,
                        isLoading: handoffLoading,
                        noticeMessage: handoffNotice,
                        isPrivacyBlocked: handoffPrivacyBlocked,
                        onClaimPending: { card in claimHandoff(card) },
                        onRefreshThread: { refreshHandoffThread() },
                        onClose: { activeSheet = nil }
                    )
                case .hybridRecovery:
                    HybridRecoverySheetView(
                        proposals: recoveryProposals,
                        isLoading: recoveryLoading,
                        busyProposalIds: busyRecoveryIds,
                        statusNotes: recoveryNotes,
                        bannerMessage: recoveryBanner,
                        onRefresh: { refreshRecoveryProposals() },
                        onDecide: { proposal, allow in decideRecovery(proposal: proposal, allow: allow) },
                        onClose: { activeSheet = nil }
                    )
                }
            }
            .alert(
                "Outbox",
                isPresented: Binding(
                    get: { outboxRefusals != nil },
                    set: { shown in if !shown { outboxRefusals = nil } }
                )
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(outboxRefusals ?? "")
            }
            .alert(
                "Private Mesh Link Rejected",
                isPresented: Binding(
                    get: { meshLinkError != nil },
                    set: { shown in if !shown { meshLinkError = nil } }
                )
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(meshLinkError ?? "")
            }
            .alert(
                hasExistingPairing ? "Replace Paired Station?" : "Confirm Private Mesh Pairing",
                isPresented: Binding(
                    get: { pendingMeshConfirmation != nil },
                    set: { shown in if !shown { pendingMeshConfirmation = nil } }
                ),
                presenting: pendingMeshConfirmation
            ) { target in
                Button("Cancel", role: .cancel) {
                    pendingMeshConfirmation = nil
                }
                Button(hasExistingPairing ? "Replace & Pin" : "Confirm & Pin") {
                    let confirmed = target
                    pendingMeshConfirmation = nil
                    applyConfirmedMeshTarget(confirmed)
                }
            } message: { target in
                let overwriteWarning = hasExistingPairing
                    ? "\n\nThis replaces your current paired Station (\(stationUrlString)) and requires signing in again."
                    : ""
                Text(
                    "Endpoint: \(target.normalizedAddr)\nMesh: \(target.mesh.displayName)\nTLS Pin: \(target.truncatedFingerprint)\(overwriteWarning)"
                )
            }
        }
    }

    @MainActor
    private var companionToolsMenu: some View {
        Menu {
            Button {
                activeSheet = .handoffThread
                refreshHandoffThread()
            } label: {
                Label(
                    pendingHandoff != nil ? "Continue with Astra (Ready)" : "Continue with Astra",
                    systemImage: "iphone.and.arrow.forward"
                )
            }
            Button {
                activeSheet = .hybridRecovery
                refreshRecoveryProposals()
            } label: {
                Label(
                    recoveryProposals.isEmpty
                        ? "Hybrid Recovery"
                        : "Hybrid Recovery (\(recoveryProposals.count))",
                    systemImage: "arrow.triangle.2.circlepath.circle"
                )
            }
            Button {
                activeSheet = .privateMeshSetup
            } label: {
                Label("Private Mesh (Tailscale / WireGuard)", systemImage: "lock.shield")
            }
            Divider()
            Button {
                activeSheet = .arDesk
            } label: {
                Label("AR Desk Mode", systemImage: "arkit")
            }
            Button {
                activeSheet = .presenceSettings
            } label: {
                Label("Home / Away Presence", systemImage: "wifi")
            }
            Button {
                activeSheet = .ancsGuide
            } label: {
                Label("iOS Notifications (ANCS)", systemImage: "bell.badge")
            }
            Button {
                sendQueued()
            } label: {
                Label("Sync Outbox & Widget", systemImage: "arrow.triangle.2.circlepath")
            }
        } label: {
            Image(systemName: "ellipsis.circle.fill")
                .font(.title3)
                .padding(6)
                .background(.ultraThinMaterial, in: Circle())
        }
        .accessibilityLabel("Companion Tools")
    }

    private var presenceSheet: some View {
        NavigationView {
            Form {
                Section("Home / Away Automation") {
                    Toggle("Report Home / Away to PC", isOn: $presence.enabled)
                    LabeledContent("Current State", value: presence.currentState.rawValue.capitalized)
                    LabeledContent("Wi-Fi", value: presence.isOnWifi ? "Connected" : "Offline")
                    LabeledContent("PC Bluetooth", value: presence.pcBluetoothNearby ? "Nearby" : "Not detected")
                    LabeledContent("Last Event", value: presence.lastAction)
                }

                Section("Home Router Privacy Hash") {
                    if let hash = presence.homeBssidHash {
                        LabeledContent("BSSID SHA-256", value: "\(hash.prefix(12))\u{2026}")
                    }
                    Button("Pin Current Wi-Fi as Home") {
                        Task { await presence.registerCurrentWifiAsHome() }
                    }
                    Text("Only a SHA-256 hash of your router BSSID is stored or sent\u{2014}never your Wi-Fi name or raw MAC address.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Section("Test Presence Now") {
                    Button("Report Home") {
                        Task { await presence.reportNow(state: .home, source: .wifi, immediate: true) }
                    }
                    Button("Report Away") {
                        Task { await presence.reportNow(state: .away, source: .wifi, immediate: true) }
                    }
                }

                if let welcome = presence.welcomeBackSummary {
                    Section("Latest Welcome-Back Briefing") {
                        Text(welcome).font(.footnote)
                    }
                }
            }
            .navigationTitle("Home / Away Presence")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { activeSheet = nil }
                }
            }
        }
    }

    private var unlockView: some View {
        VStack(spacing: 16) {
            Image(systemName: "lock.shield")
                .font(.system(size: 44))
            Text("Unlock Astra Station")
                .font(.title2.bold())
            if !authError.isEmpty {
                Text(authError).foregroundColor(.red).font(.footnote)
            }
            Button("Authenticate with Face ID / Passcode") {
                authenticateDevice()
            }
            .buttonStyle(.borderedProminent)
        }
        .padding()
        .onAppear { authenticateDevice() }
    }

    private var pairingSetupView: some View {
        NavigationView {
            Form {
                Section("Discovered on Home Wi-Fi (_astranavi._tcp)") {
                    if discovery.stations.isEmpty {
                        Text("Searching local network\u{2026}")
                            .foregroundColor(.secondary)
                    } else {
                        ForEach(discovery.stations) { station in
                            Button(station.name) {
                                stationUrlString = station.urlString
                            }
                        }
                    }
                }
                Section("Paired Station Address & TLS Fingerprint") {
                    TextField("https://192.168.1.10:47821/", text: $stationUrlString)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                    TextField("SHA-256 certificate fingerprint", text: $stationCertSha256)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                }
                Section("Private Mesh & Companion Setup") {
                    Button {
                        activeSheet = .privateMeshSetup
                    } label: {
                        Label("Private Mesh (Tailscale / WireGuard)", systemImage: "lock.shield")
                    }
                    Button {
                        activeSheet = .ancsGuide
                    } label: {
                        Label("iOS Notification Forwarding (ANCS)", systemImage: "bell.badge")
                    }
                }
            }
            .navigationTitle("Astra Station iOS")
        }
    }

    /// Sends queued outbox items + offline turns, refreshes continuity/recovery/widget snapshots,
    /// and relays updated session context to a paired Apple Watch.
    @MainActor
    private func sendQueued() {
        syncNonSecretPairingToAppGroup()
        let address = stationUrlString
        let pinHex = stationCertSha256
        let queue = outbox
        let client = companionClient
        Task { @MainActor in
            let store = StationCredentialStore.shared
            await store.setStation(address: address, pinHex: pinHex)

            // Flush offline turns first via batch sync, then remaining FIFO outbox items.
            _ = await client.flushOfflineTurns(from: queue, using: store)
            let flushed = await queue.flush(using: store)
            if let notice = flushed.notice {
                outboxRefusals = notice
            }

            let pendingCard: PendingHandoffCard?
            if case let .ok(resp) = await client.fetchPendingHandoff(using: store) {
                pendingCard = resp.pending
            } else {
                pendingCard = nil
            }

            if case let .ok(state) = await client.fetchCompanionState(requireSession: false, using: store) {
                CompanionWidgetSnapshot(from: state, pendingHandoff: pendingCard).save()
                liveMood = state.astraMood
                activeMissionSnapshot = state.activeMission
                pendingHandoff = pendingCard
                if !state.recoveryProposals.isEmpty {
                    recoveryProposals = state.recoveryProposals.filter { $0.status == .pending }
                }
                #if canImport(ActivityKit)
                if #available(iOS 16.2, *) {
                    await AstraLiveActivityManager.shared.handleScenePhaseChange(
                        scenePhase,
                        isVoiceSessionActive: voiceSessionActive,
                        isDockedMonitoring: dockedMonitoringActive,
                        activeMission: state.activeMission,
                        mood: state.astraMood
                    )
                }
                #endif
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
            }

            if case let .success(inboxResp) = await client.fetchMissionInbox(using: store) {
                recoveryProposals = inboxResp.inbox.pendingRecoveryProposals
            }

            #if canImport(WatchConnectivity)
            if let creds = await store.credentials() {
                PhoneWatchRelay.shared.pushCredentials(
                    address: address,
                    pinHex: pinHex,
                    deviceToken: creds.deviceToken,
                    session: creds.session
                )
            }
            #endif
        }
    }

    @MainActor
    private func refreshContinuitySignals() async {
        let client = companionClient
        let store = StationCredentialStore.shared
        if case let .ok(resp) = await client.fetchPendingHandoff(using: store) {
            pendingHandoff = resp.pending
        }
    }

    @MainActor
    private func claimHandoff(_ card: PendingHandoffCard) {
        guard !handoffLoading else { return }
        handoffLoading = true
        handoffNotice = nil
        handoffPrivacyBlocked = false
        let client = companionClient
        Task { @MainActor in
            let outcome = await client.claimHandoff(
                ticketId: card.id,
                endpoint: .mobile,
                using: StationCredentialStore.shared
            )
            handoffLoading = false
            switch outcome {
            case let .claimed(resp):
                pendingHandoff = nil
                claimedHandoffTicket = resp.ticket
                handoffPinnedMission = resp.pinnedMission
                mirroredTurns = resp.thread
                handoffPrivacyBlocked = false
                handoffNotice = nil
                activeSheet = .handoffThread
            case let .alreadyClaimedOrExpired(reason):
                pendingHandoff = nil
                handoffNotice = reason
                activeSheet = .handoffThread
            case let .blocked(_, message):
                handoffPrivacyBlocked = true
                handoffNotice = message
                activeSheet = .handoffThread
            case let .signInRequired(reason):
                handoffNotice = reason
                activeSheet = .handoffThread
            case let .ownerOnlyForbidden(reason):
                handoffNotice = reason
            case .unpaired:
                handoffNotice = OfflineOutboxQueue.notPairedNotice
            case let .refused(_, reason):
                handoffNotice = reason
            case let .unreachable(reason):
                handoffNotice = reason
            }
        }
    }

    @MainActor
    private func refreshHandoffThread() {
        guard !handoffLoading else { return }
        handoffLoading = true
        handoffNotice = nil
        let client = companionClient
        Task { @MainActor in
            let outcome = await client.fetchHandoffThread(using: StationCredentialStore.shared)
            handoffLoading = false
            switch outcome {
            case let .ok(resp):
                mirroredTurns = resp.turns
                handoffPinnedMission = resp.pinnedMission
                pendingHandoff = resp.pendingHandoff
                handoffPrivacyBlocked = false
                handoffNotice = nil
            case let .blocked(_, message):
                handoffPrivacyBlocked = true
                handoffNotice = message
            case let .signInRequired(reason):
                handoffNotice = reason
            case let .ownerOnlyForbidden(reason):
                handoffNotice = reason
            case .unpaired:
                handoffNotice = OfflineOutboxQueue.notPairedNotice
            case let .refused(_, reason):
                handoffNotice = reason
            case let .unreachable(reason):
                handoffNotice = reason
            }
        }
    }

    @MainActor
    private func refreshRecoveryProposals() {
        guard !recoveryLoading else { return }
        recoveryLoading = true
        recoveryBanner = nil
        let client = companionClient
        Task { @MainActor in
            let result = await client.fetchMissionInbox(using: StationCredentialStore.shared)
            recoveryLoading = false
            switch result {
            case let .success(resp):
                recoveryProposals = resp.inbox.pendingRecoveryProposals
                recoveryBanner = nil
            case let .failure(.ownerOnlyForbidden(reason)):
                recoveryProposals = []
                recoveryBanner = reason
            case let .failure(.signInRequired(reason)):
                recoveryBanner = reason
            case .failure(.unpaired):
                recoveryBanner = OfflineOutboxQueue.notPairedNotice
            case let .failure(.refused(_, reason)):
                recoveryBanner = reason
            case let .failure(.unreachable(reason)):
                recoveryBanner = reason
            case let .failure(err):
                recoveryBanner = String(describing: err)
            }
        }
    }

    @MainActor
    private func decideRecovery(proposal: HybridRecoveryProposal, allow: Bool) {
        if proposal.effectivePcOnly {
            recoveryNotes[proposal.proposalId] = "Approve on PC only."
            return
        }
        guard !busyRecoveryIds.contains(proposal.proposalId) else { return }
        busyRecoveryIds.insert(proposal.proposalId)
        recoveryNotes[proposal.proposalId] = nil

        let client = companionClient
        let stepUp = BiometricStepUpManager.shared
        Task { @MainActor in
            let store = StationCredentialStore.shared
            var result = await client.decideRecovery(proposal: proposal, allow: allow, using: store)

            if case .failure(.freshBiometricRequired) = result {
                let refreshed = await stepUp.performStepUpRefresh(
                    reason: "Verify with Face ID or Touch ID to approve revised step \(proposal.stepNumber).",
                    using: store
                )
                switch refreshed {
                case .refreshed:
                    result = await client.decideRecovery(proposal: proposal, allow: allow, using: store)
                case let .revokedUnlockKey(reason):
                    busyRecoveryIds.remove(proposal.proposalId)
                    recoveryNotes[proposal.proposalId] = reason
                    return
                case .missingUnlockKey:
                    busyRecoveryIds.remove(proposal.proposalId)
                    recoveryNotes[proposal.proposalId] = "Fresh verification required. Sign in again in Station."
                    return
                case let .rateLimited(reason), let .refused(_, reason), let .unreachable(reason):
                    busyRecoveryIds.remove(proposal.proposalId)
                    recoveryNotes[proposal.proposalId] = reason
                    return
                case .unpaired:
                    busyRecoveryIds.remove(proposal.proposalId)
                    recoveryNotes[proposal.proposalId] = OfflineOutboxQueue.notPairedNotice
                    return
                }
            }

            busyRecoveryIds.remove(proposal.proposalId)
            switch result {
            case let .success(actResp):
                recoveryProposals = actResp.snapshot.pendingRecoveryProposals
                recoveryNotes[proposal.proposalId] = actResp.message
            case let .failure(.pcOnlyApproval(reason)):
                recoveryNotes[proposal.proposalId] = "Approve on PC only. \(reason)"
            case .failure(.freshBiometricRequired):
                recoveryNotes[proposal.proposalId] = "Fresh biometric verification (within 5 minutes) is required."
            case let .failure(.maxAttemptsExceeded(_, maxAttempts)):
                recoveryNotes[proposal.proposalId] = "Recovery attempt limit (\(maxAttempts)/\(maxAttempts)) reached."
            case let .failure(.ownerOnlyForbidden(reason)):
                recoveryNotes[proposal.proposalId] = reason
            case let .failure(.signInRequired(reason)):
                recoveryNotes[proposal.proposalId] = reason
            case let .failure(.conflict(reason)):
                recoveryNotes[proposal.proposalId] = reason
                refreshRecoveryProposals()
            case let .failure(.refused(_, reason)):
                recoveryNotes[proposal.proposalId] = reason
            case let .failure(.unreachable(reason)):
                recoveryNotes[proposal.proposalId] = reason
            case .failure(.unpaired):
                recoveryNotes[proposal.proposalId] = OfflineOutboxQueue.notPairedNotice
            }
        }
    }

    private func applyConfirmedMeshTarget(_ target: PrivateMeshTarget) {
        stationUrlString = target.normalizedAddr
        stationCertSha256 = target.certFingerprintSha256.lowercased()
        stationMeshKind = target.mesh.rawValue
        syncNonSecretPairingToAppGroup()
        let address = stationUrlString
        let pinHex = stationCertSha256
        Task {
            await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
        }
    }

    private func syncNonSecretPairingToAppGroup() {
        // Address & SHA-256 cert fingerprint are public pairing metadata (never tokens/sessions).
        guard let sharedDefaults = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite) else {
            return
        }
        sharedDefaults.set(stationUrlString, forKey: "astra_station_url")
        sharedDefaults.set(stationCertSha256, forKey: "astra_station_cert_sha256")
    }

    private func handleARCommand(_ command: ARDeskBridge.Command) {
        switch command {
        case let .launch(mood):
            liveMood = mood
            activeSheet = .arDesk
        case .close:
            if activeSheet == .arDesk { activeSheet = nil }
        case let .updateMood(mood):
            liveMood = mood
        }
    }

    @MainActor
    private func handleDeepLink(_ url: URL) {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "astranavi" {
            // Strictly validate `astranavi://pair-mesh?...` fail-closed and ALWAYS prompt confirmation.
            switch PrivateMeshValidator.parsePairMeshDeepLink(url) {
            case let .success(target):
                meshLinkError = nil
                pendingMeshConfirmation = target
            case let .failure(err):
                pendingMeshConfirmation = nil
                meshLinkError = err.reason
            }
            return
        }

        guard scheme == "astrastation" else { return }
        switch url.host?.lowercased() {
        case "ar":
            activeSheet = .arDesk
        case "ancs":
            activeSheet = .ancsGuide
        case "presence":
            activeSheet = .presenceSettings
        case "mesh":
            activeSheet = .privateMeshSetup
        case "handoff":
            activeSheet = .handoffThread
            refreshHandoffThread()
        case "recovery":
            activeSheet = .hybridRecovery
            refreshRecoveryProposals()
        case "voice":
            voiceSessionActive = true
            #if canImport(ActivityKit)
            if #available(iOS 16.2, *) {
                let mood = liveMood
                Task { @MainActor in
                    await AstraLiveActivityManager.shared.startVoiceCallActivity(
                        mood: mood,
                        headline: "Voice push-to-talk",
                        audioSessionActive: true
                    )
                }
            }
            #endif
        default:
            break
        }
    }

    private func authenticateDevice() {
        #if canImport(LocalAuthentication)
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            authError = error?.localizedDescription ?? "Device authentication unavailable."
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Astra Station") { ok, err in
            DispatchQueue.main.async {
                if ok {
                    unlocked = true
                    authError = ""
                } else {
                    authError = err?.localizedDescription ?? "Authentication canceled."
                }
            }
        }
        #else
        unlocked = true
        #endif
    }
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

    func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    func pushCredentials(address: String, pinHex: String, deviceToken: String, session: String?) {
        guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        // Only non-secret pairing metadata is written to persistent applicationContext.
        let publicContext: [String: Any] = [
            "stationAddress": address,
            "stationPinSha256": pinHex,
        ]
        try? WCSession.default.updateApplicationContext(publicContext)

        // Live sign-in hand-over travels ONLY in-memory via encrypted sendMessage while reachable.
        guard WCSession.default.isReachable else { return }
        var livePayload = publicContext
        livePayload["session"] = session ?? ""
        if session != nil {
            livePayload["token"] = deviceToken
        }
        WCSession.default.sendMessage(livePayload, replyHandler: nil, errorHandler: nil)
    }

    func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {}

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
                    using: StationCredentialStore.shared,
                    transport: .pinned
                )
                replyBox.send(WatchRelayCodec.toWatchReply(response))
            }
        }
    }
}
#endif
#endif
