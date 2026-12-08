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

    @Published public private(set) var radioStatus = "Checking Bluetooth…"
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
                self.radioStatus = "Bluetooth Ready (scanning for Astra PC ANCS)"
                self.beginScan()
            case .poweredOff:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth is turned off in iOS Settings"
            case .unauthorized:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth permission denied — allow in iOS Settings"
            case .unsupported:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth LE unavailable on this device"
            case .resetting:
                self.isPoweredOn = false
                self.radioStatus = "Bluetooth resetting…"
            default:
                self.isPoweredOn = false
                self.radioStatus = "Checking Bluetooth…"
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
            name: peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? "Astra Navi PC",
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

/// iOS Bluetooth ANCS Companion Status & Pairing Guide.
///
/// Explains why iOS blocks third-party apps from reading notifications directly and guides the
/// user to pair with Astra Navi Desktop's ANCS peripheral (`src/core/ancs.ts`) so iOS forwards
/// notifications natively into the same Do-Not-Disturb / Game Mode pipeline.
public struct ANCSCompanionView: View {
    @StateObject private var monitor = ANCSBluetoothMonitor()
    public let onClose: () -> Void

    public init(onClose: @escaping () -> Void = {}) {
        self.onClose = onClose
    }

    public var body: some View {
        NavigationView {
            List {
                Section("Bluetooth ANCS Status") {
                    HStack(spacing: 10) {
                        Image(systemName: monitor.isPoweredOn ? "dot.radiowaves.left.and.right" : "bolt.horizontal.circle")
                            .foregroundStyle(monitor.isPoweredOn ? Color.blue : Color.orange)
                        Text(monitor.radioStatus)
                            .font(.subheadline)
                    }

                    if monitor.discoveredPCs.isEmpty {
                        Text("No Astra PC ANCS peripheral detected nearby yet. Make sure ANCS is enabled in Astra Navi Desktop.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(monitor.discoveredPCs) { pc in
                            HStack {
                                Image(systemName: "desktopcomputer")
                                Text(pc.name)
                                Spacer()
                                Text("\(pc.rssi) dBm")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    } label: {
                        Label("Open iOS Settings", systemImage: "gear")
                    }
                }

                Section("How iOS Notification Forwarding Works") {
                    Text(ANCSProtocol.privacyExplanation)
                        .font(.footnote)
                        .foregroundStyle(.secondary)

                    ForEach(ANCSProtocol.pairingSteps) { step in
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(step.id). \(step.title)")
                                .font(.subheadline.weight(.semibold))
                            Text(step.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 2)
                    }
                }

                Section("ANCS BLE Profile (Local Only)") {
                    LabeledContent("Service UUID", value: ANCSProtocol.serviceUUID)
                        .font(.caption2.monospaced())
                    LabeledContent("Notification Source", value: ANCSProtocol.notificationSourceUUID)
                        .font(.caption2.monospaced())
                }
            }
            .navigationTitle("iOS Notifications (ANCS)")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
            .onAppear { monitor.startScanning() }
            .onDisappear { monitor.stopScanning() }
        }
    }
}
#endif
