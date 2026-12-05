#if os(iOS)
import AstraStationCore
import LocalAuthentication
import SwiftUI

@main
public struct AstraStationApp: App {
    @StateObject private var discovery = StationDiscovery()
    // The address and the certificate fingerprint are not secrets. The device token is one:
    // it is kept in the Keychain (`StationCredentialStore`), never here.
    @AppStorage("astra_station_url") private var stationUrlString = ""
    @AppStorage("astra_station_cert_sha256") private var stationCertSha256 = ""
    @State private var unlocked = false
    @State private var authError = ""
    /// Queued messages the station refused for good (dropped from the outbox), or why it
    /// kept them all for later: said here.
    @State private var outboxRefusals: String?
    private let outbox = OfflineOutboxQueue.shared

    public init() {
        // A token an earlier build may have left in UserDefaults moves to the Keychain.
        LegacyStationToken.moveOut(of: .standard, into: KeychainSecretStore())
    }

    public var body: some Scene {
        WindowGroup {
            Group {
                if let url = URL(string: stationUrlString), !stationCertSha256.isEmpty {
                    if unlocked {
                        // What is queued goes out when the page's user has signed in: the
                        // outbox sends under that session, and has none before.
                        StationWebView(
                            url: url,
                            pinnedSha256Hex: stationCertSha256,
                            onSignedIn: { sendQueued() }
                        )
                        .ignoresSafeArea(.container, edges: .bottom)
                    } else {
                        unlockView
                    }
                } else {
                    pairingSetupView
                }
            }
            .onAppear {
                discovery.start()
                let address = stationUrlString
                let pinHex = stationCertSha256
                Task {
                    await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
                }
            }
            .onDisappear { discovery.stop() }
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
                    TextField("https://192.168.1.10:7474/", text: $stationUrlString)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                    TextField("SHA-256 certificate fingerprint", text: $stationCertSha256)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                }
            }
            .navigationTitle("Astra Station iOS")
        }
    }

    /// Sends what is queued to the paired Station, through the pinned connection and under
    /// the session the page just handed over, and says what was refused or is still waiting.
    private func sendQueued() {
        let address = stationUrlString
        let pinHex = stationCertSha256
        let queue = outbox
        Task {
            let store = StationCredentialStore.shared
            await store.setStation(address: address, pinHex: pinHex)
            let flushed = await queue.flush(using: store)
            if let notice = flushed.notice {
                await MainActor.run { outboxRefusals = notice }
            }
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
#endif
