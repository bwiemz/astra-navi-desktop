#if os(iOS)
import AstraStationCore
import Combine
import CoreBluetooth
import CoreLocation
import Foundation
import Network
#if canImport(NetworkExtension)
import NetworkExtension
#endif
import UIKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Works out on the phone whether it is at home (`HomeCheck`: the router it is connected to, the
/// one chosen as home, the PC's Bluetooth) and tells the paired Station "home" or "away"
/// (`POST /api/phone/presence`) over pinned TLS.
///
/// Opt-in gated (`enabled` defaults to `false`). Neither the name nor the address of a Wi-Fi leaves
/// the phone, at home or elsewhere, and no hash of one does.
@MainActor
public final class PresenceReporter: NSObject, ObservableObject {
    private struct StoredPrefs: Codable {
        var enabled: Bool
        var homeBssidHash: String?
    }

    private let prefsFileURL: URL

    @Published public var enabled: Bool {
        didSet {
            persistPrefs()
            if enabled { start() } else { stop() }
        }
    }
    @Published public private(set) var currentState: PresenceState = .unknown
    @Published public private(set) var lastAction: String = "Idle"
    @Published public private(set) var welcomeBackSummary: String?
    @Published public private(set) var isOnWifi = false
    @Published public private(set) var pcBluetoothNearby = false
    @Published public private(set) var homeBssidHash: String?

    private let client: PresenceClient
    private let credentialStore: StationCredentialStore
    private var wifiMonitor: NWPathMonitor?
    private var centralManager: CBCentralManager?
    private let location = CLLocationManager()

    public init(
        client: PresenceClient = PresenceClient(),
        credentialStore: StationCredentialStore = .shared,
        prefsFileURL: URL? = nil
    ) {
        self.client = client
        self.credentialStore = credentialStore
        let resolvedURL =
            prefsFileURL
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
                .appendingPathComponent("AstraStation", isDirectory: true)
                .appendingPathComponent("presence-prefs.json")
            ?? URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("astra-presence-prefs.json")
        self.prefsFileURL = resolvedURL
        if let data = try? Data(contentsOf: resolvedURL),
           let stored = try? JSONDecoder().decode(StoredPrefs.self, from: data)
        {
            self.enabled = stored.enabled
            self.homeBssidHash = stored.homeBssidHash
        } else {
            self.enabled = false
            self.homeBssidHash = nil
        }
        super.init()
    }

    private func persistPrefs() {
        let dir = prefsFileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let payload = StoredPrefs(enabled: enabled, homeBssidHash: homeBssidHash)
        if let data = try? JSONEncoder().encode(payload) {
            try? data.write(to: prefsFileURL, options: [.atomic, .completeFileProtection])
        }
    }

    public func start() {
        guard enabled else { return }
        stop()

        let monitor = NWPathMonitor(requiredInterfaceType: .wifi)
        monitor.pathUpdateHandler = { [weak self] path in
            let onWifi = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isOnWifi = onWifi
                await self.evaluateAndReport(source: self.pcBluetoothNearby ? .combined : .wifi)
            }
        }
        monitor.start(queue: DispatchQueue(label: "app.astranavi.presence.wifi"))
        wifiMonitor = monitor

        centralManager = CBCentralManager(delegate: self, queue: nil)
    }

    public func stop() {
        wifiMonitor?.cancel()
        wifiMonitor = nil
        centralManager?.stopScan()
        centralManager = nil
    }

    /// What a PC answered goes when its pairing ends.
    func forgetAnswers() {
        currentState = .unknown
        lastAction = "Idle"
        welcomeBackSummary = nil
        // The next PC has not been told what this one was a moment ago.
        Task { await client.reset() }
    }

    /// Keeps the router the phone is connected to as the home one (its hash, never its address).
    /// iOS names a router only to an app that may use the exact location, which is asked for here:
    /// at the moment it is needed, and once.
    public func registerCurrentWifiAsHome() async {
        guard let hash = await currentWifiBssidHash() else {
            location.requestWhenInUseAuthorization()
            lastAction = "iOS didn't say which Wi-Fi this is. Connect to your home Wi-Fi, allow Astra the exact location, then press this again."
            return
        }
        homeBssidHash = hash
        persistPrefs()
        lastAction = "This Wi-Fi is your home now. Only this phone knows it."
    }

    /// Evaluates Wi-Fi + Bluetooth signals and reports Home or Away to the paired Station.
    public func evaluateAndReport(source: PresenceSource, immediate: Bool = false) async {
        guard enabled else { return }
        let station = await credentialStore.paired
        let state = HomeCheck.state(
            isOnWifi: isOnWifi,
            router: isOnWifi ? await currentWifiBssidHash() : nil,
            home: homeBssidHash,
            isPCNear: pcBluetoothNearby
        )
        guard state != .unknown else {
            lastAction = "iOS didn't say which Wi-Fi this is, so your PC was told nothing."
            return
        }
        await report(state, source: source, immediate: immediate, to: station)
    }

    /// Sends an explicit Home or Away presence report (`POST /api/phone/presence`).
    public func reportNow(state: PresenceState, source: PresenceSource, immediate: Bool = false) async {
        await report(state, source: source, immediate: immediate, to: await credentialStore.paired)
    }

    private func report(
        _ state: PresenceState,
        source: PresenceSource,
        immediate: Bool,
        to station: PairedStation
    ) async {
        // Switched off, or on for the PC before, while iOS was asked about the Wi-Fi.
        guard enabled, await station.isCurrent else { return }
        let outcome = await client.report(
            state: state,
            source: source,
            deviceName: UIDevice.current.name,
            immediate: immediate ? true : nil,
            using: station
        )
        guard await station.isCurrent else { return }

        switch outcome {
        case let .reported(response):
            currentState = PresenceState(rawValue: response.state) ?? state
            lastAction = "Reported \(currentState.rawValue) (\(response.action))"
            if let summary = response.welcomeBack?.summary, !summary.isEmpty {
                welcomeBackSummary = summary
            }
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
        case .deduplicated:
            break
        case .unpaired:
            lastAction = OfflineOutboxQueue.notPairedNotice
        case .disabled:
            lastAction = "Presence reporting is disabled on desktop Station."
        case let .rejected(_, reason):
            lastAction = reason
        case let .unreachable(reason):
            lastAction = "Station unreachable: \(reason)"
        }
    }

    private func currentWifiBssidHash() async -> String? {
        #if canImport(NetworkExtension)
        return await withCheckedContinuation { continuation in
            NEHotspotNetwork.fetchCurrent { network in
                let hash = network.flatMap { PresenceClient.hashBSSID($0.bssid) }
                continuation.resume(returning: hash)
            }
        }
        #else
        return nil
        #endif
    }
}

extension PresenceReporter: CBCentralManagerDelegate {
    nonisolated public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let poweredOn = central.state == .poweredOn
        if poweredOn {
            let service = CBUUID(string: ANCSProtocol.serviceUUID)
            central.scanForPeripherals(withServices: [service], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        }
    }

    nonisolated public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        let closeEnough = RSSI.intValue > -82 && RSSI.intValue < 0
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.pcBluetoothNearby != closeEnough {
                self.pcBluetoothNearby = closeEnough
                await self.evaluateAndReport(source: self.isOnWifi ? .combined : .bluetooth)
            }
        }
    }
}
#endif
