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

@main
public struct AstraStationApp: App {
    @StateObject private var discovery = StationDiscovery()
    @StateObject private var presence = PresenceReporter()
    // The address and the certificate fingerprint are not secrets. The device token is one:
    // it is kept in the Keychain (`StationCredentialStore`), never here.
    @AppStorage("astra_station_url") private var stationUrlString = ""
    @AppStorage("astra_station_cert_sha256") private var stationCertSha256 = ""
    @State private var unlocked = false
    @State private var authError = ""
    /// Queued messages the station refused for good (dropped from the outbox), or why it
    /// kept them all for later: said here.
    @State private var outboxRefusals: String?
    @State private var activeSheet: CompanionSheet?
    @State private var liveMood: AstraMood = .neutral
    private let outbox = OfflineOutboxQueue.shared
    private let companionClient = WatchApprovalClient()

    private enum CompanionSheet: Identifiable {
        case arDesk
        case ancsGuide
        case presenceSettings

        var id: Int {
            switch self {
            case .arDesk: return 1
            case .ancsGuide: return 2
            case .presenceSettings: return 3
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

    public var body: some Scene {
        WindowGroup {
            Group {
                if let url = URL(string: stationUrlString), !stationCertSha256.isEmpty {
                    if unlocked {
                        ZStack(alignment: .topTrailing) {
                            // What is queued goes out when the page's user has signed in: the
                            // outbox sends under that session, and has none before.
                            StationWebView(
                                url: url,
                                pinnedSha256Hex: stationCertSha256,
                                onSignedIn: { onStationSignedIn() },
                                onARCommand: { command in handleARCommand(command) }
                            )
                            .ignoresSafeArea(.container, edges: .bottom)

                            companionToolsMenu
                                .padding(.top, 8)
                                .padding(.trailing, 10)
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
                }
                if presence.enabled {
                    presence.start()
                }
            }
            .onDisappear { discovery.stop() }
            .onOpenURL { incoming in
                handleDeepLink(incoming)
            }
            .sheet(item: $activeSheet) { sheet in
                switch sheet {
                case .arDesk:
                    ARDeskView(mood: $liveMood) { activeSheet = nil }
                case .ancsGuide:
                    ANCSCompanionView { activeSheet = nil }
                case .presenceSettings:
                    presenceSheet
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
        }
    }

    private var companionToolsMenu: some View {
        Menu {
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
                onStationSignedIn()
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
                        LabeledContent("BSSID SHA-256", value: "\(hash.prefix(12))…")
                    }
                    Button("Pin Current Wi-Fi as Home") {
                        Task { await presence.registerCurrentWifiAsHome() }
                    }
                    Text("Only a SHA-256 hash of your router BSSID is stored or sent—never your Wi-Fi name or raw MAC address.")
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
                        Text("Searching local network…")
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
                Section("Companion Setup") {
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

    /// Sends queued outbox items + offline turns, refreshes the App Group widget snapshot, and
    /// relays updated session context to a paired Apple Watch.
    private func onStationSignedIn() {
        syncNonSecretPairingToAppGroup()
        let address = stationUrlString
        let pinHex = stationCertSha256
        let queue = outbox
        let client = companionClient
        Task {
            let store = StationCredentialStore.shared
            await store.setStation(address: address, pinHex: pinHex)

            // Flush offline turns first via batch sync, then remaining FIFO outbox items.
            _ = await client.flushOfflineTurns(from: queue, using: store)
            let flushed = await queue.flush(using: store)
            if let notice = flushed.notice {
                await MainActor.run { outboxRefusals = notice }
            }

            if case let .ok(state) = await client.fetchCompanionState(requireSession: false, using: store) {
                CompanionWidgetSnapshot(from: state).save()
                await MainActor.run { liveMood = state.astraMood }
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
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

    private func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "astrastation" else { return }
        switch url.host?.lowercased() {
        case "ar":
            activeSheet = .arDesk
        case "ancs":
            activeSheet = .ancsGuide
        case "presence":
            activeSheet = .presenceSettings
        default:
            break
        }
    }

    private func authenticateDevice() {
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
    }
}

#if canImport(WatchConnectivity)
/// Relays Station pairing context and active sign-in hand-overs from iPhone to Apple Watch.
final class PhoneWatchRelay: NSObject, WCSessionDelegate, @unchecked Sendable {
    static let shared = PhoneWatchRelay()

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
}
#endif
#endif
