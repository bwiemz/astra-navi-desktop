#if os(iOS)
import AstraStationCore
import Combine
import CoreBluetooth
import Foundation
import Network
#if canImport(NetworkExtension)
import NetworkExtension
#endif
import UIKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Monitors Wi-Fi reachability, SHA-256-hashed home BSSID, and optional Bluetooth proximity to
/// report Home/Away presence to the paired Station (`POST /api/phone/presence`) over pinned TLS.
///
/// Opt-in gated (`enabled` defaults to `false`). Raw Wi-Fi SSIDs and BSSIDs never leave iOS.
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
    private var lastObservedBssidHash: String?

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
    }

    /// Pins the current Wi-Fi router's SHA-256 BSSID hash as the home network (never stores raw BSSID).
    public func registerCurrentWifiAsHome() async {
        guard let hash = await currentWifiBssidHash() else {
            lastAction = "Connect to home Wi-Fi and grant Location permission to pin home router hash."
            return
        }
        homeBssidHash = hash
        persistPrefs()
        lastAction = "Pinned home Wi-Fi hash (\(hash.prefix(8))…)."
    }

    /// Evaluates Wi-Fi + Bluetooth signals and reports Home or Away to the paired Station.
    public func evaluateAndReport(source: PresenceSource, immediate: Bool = false) async {
        guard enabled else { return }
        let bssidHash = isOnWifi ? await currentWifiBssidHash() : nil
        lastObservedBssidHash = bssidHash

        let wifiMatchesHome: Bool
        if let pinned = homeBssidHash, !pinned.isEmpty {
            wifiMatchesHome = isOnWifi && (bssidHash == pinned)
        } else {
            wifiMatchesHome = isOnWifi
        }

        let computed: PresenceState = (wifiMatchesHome || pcBluetoothNearby) ? .home : .away
        await reportNow(state: computed, source: source, bssidHash: bssidHash, immediate: immediate)
    }

    /// Sends an explicit Home or Away presence report (`POST /api/phone/presence`).
    public func reportNow(
        state: PresenceState,
        source: PresenceSource,
        bssidHash: String? = nil,
        immediate: Bool = false
    ) async {
        let deviceName = UIDevice.current.name
        let pairing = await credentialStore.pairingNumber
        let outcome = await client.report(
            state: state,
            source: source,
            deviceName: deviceName,
            bssidHash: bssidHash ?? lastObservedBssidHash,
            immediate: immediate ? true : nil,
            using: credentialStore
        )
        guard await credentialStore.pairingNumber == pairing else { return }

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
