#if os(iOS)
import AstraStationCore
import CoreBluetooth
import SwiftUI
import UIKit

/// Scans for Astra Navi Desktop's BlueZ ANCS BLE peripheral (`7905F431-B5CE-4E99-A40F-4B1E122D00D0`)
/// and reports live iOS Bluetooth radio status for the ANCS pairing guide.
@MainActor
public final class ANCSBluetoothMonitor: NSObject, ObservableObject {
    public struct DiscoveredPC: Identifiable, Equatable {
        public let id: UUID
        public let name: String
        public let rssi: Int
    }

    @Published public private(set) var radioStatus = "Checking Bluetooth"
    @Published public private(set) var isPoweredOn = false
    @Published public private(set) var discoveredPCs: [DiscoveredPC] = []

    private var central: CBCentralManager?

    public override init() {
        super.init()
    }

    public func startScanning() {
        if central == nil {
            central = CBCentralManager(delegate: self, queue: nil)
        } else if central?.state == .poweredOn {
            beginScan()
        }
    }

    public func stopScanning() {
        central?.stopScan()
    }

    private func beginScan() {
        guard let central, central.state == .poweredOn else { return }
        let ancsService = CBUUID(string: ANCSProtocol.serviceUUID)
        central.scanForPeripherals(
            withServices: [ancsService],
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
        )
    }
}

extension ANCSBluetoothMonitor: CBCentralManagerDelegate {
    nonisolated public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let state = central.state
        Task { @MainActor [weak self] in
            guard let self else { return }
            switch state {
            case .poweredOn:
                self.isPoweredOn = true
                self.radioStatus = "Looking for your PC"
                self.beginScan()
            case .poweredOff:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth is off. Switch it on in the iPhone's Settings."
            case .unauthorized:
                self.isPoweredOn = false
                self.radioStatus = "Astra may not use Bluetooth. Allow it in the iPhone's Settings."
            case .unsupported:
                self.isPoweredOn = false
                self.radioStatus = "This device has no Bluetooth that fits."
            case .resetting:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth is starting again"
            default:
                self.isPoweredOn = false
                self.radioStatus = "Checking Bluetooth"
            }
        }
    }

    nonisolated public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        let entry = DiscoveredPC(
            id: peripheral.identifier,
            name: peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? "Your PC",
            rssi: RSSI.intValue
        )
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let index = self.discoveredPCs.firstIndex(where: { $0.id == entry.id }) {
                self.discoveredPCs[index] = entry
            } else {
                self.discoveredPCs.append(entry)
            }
        }
    }
}

/// How this phone's notifications get to the PC: iOS hands them over itself, over Bluetooth
/// (`src/core/ancs.ts`). This screen shows the steps and whether the PC is near.
struct ANCSCompanionView: View {
    @StateObject private var monitor = ANCSBluetoothMonitor()
    private let onClose: () -> Void

    init(onClose: @escaping () -> Void = {}) {
        self.onClose = onClose
    }

    var body: some View {
        AstraSheet(title: "Notifications on the PC", onClose: onClose) {
            AstraCard {
                Text("iOS hands this phone's notifications to your PC itself, over Bluetooth. They go to your PC only, never over the internet, and Astra holds them back while you play or don't want to be disturbed.")
                    .font(AstraType.body)
                    .foregroundStyle(Color.astraText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            AstraCard {
                step(1, "On your PC, open Settings, then Phone & devices, and switch on notifications from the iPhone.")
                step(2, "On this iPhone, open Settings, then Bluetooth, choose your PC and compare the number both show.")
                step(3, "Tap the i next to your PC there and switch on Share System Notifications.")
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                .buttonStyle(.astraQuiet)
            }
            AstraCard {
                AstraHeading(text: "Is the PC near?")
                if monitor.discoveredPCs.isEmpty {
                    AstraNote(text: monitor.radioStatus, tone: monitor.isPoweredOn ? .plain : .care)
                } else {
                    ForEach(monitor.discoveredPCs) { pc in
                        AstraNote(text: "\(pc.name) is near.", tone: .good)
                    }
                }
            }
        }
        .onAppear { monitor.startScanning() }
        .onDisappear { monitor.stopScanning() }
    }

    private func step(_ number: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(number)")
                .font(AstraType.bodyStrong)
                .foregroundStyle(Color.astraAccent)
            Text(text)
                .font(AstraType.body)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}
#endif
