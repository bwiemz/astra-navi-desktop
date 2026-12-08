#if os(iOS)
import AstraStationCore
import Network
import SwiftUI

/// Passive local OS VPN interface observer (`utun` / VPN tunnel check via `NWPathMonitor`).
/// Emits zero network probes and never grants raw-subnet trust; used strictly for UX guidance.
@MainActor
private final class PassiveVpnHintMonitor: ObservableObject {
    @Published private(set) var isVpnActive = false

    private var monitor: NWPathMonitor?
    private let queue = DispatchQueue(label: "app.astranavi.station.vpn.hint")

    func start() {
        guard monitor == nil else { return }
        let nextMonitor = NWPathMonitor()
        nextMonitor.pathUpdateHandler = { [weak self] path in
            let vpnUp = Self.hasVpnInterface(path)
            Task { @MainActor [weak self] in
                self?.isVpnActive = vpnUp
            }
        }
        monitor = nextMonitor
        nextMonitor.start(queue: queue)
    }

    func stop() {
        monitor?.cancel()
        monitor = nil
    }

    private nonisolated static func hasVpnInterface(_ path: NWPath) -> Bool {
        for iface in path.availableInterfaces {
            let lower = iface.name.lowercased()
            if lower.hasPrefix("utun") || lower.hasPrefix("ppp") || lower.hasPrefix("ipsec") {
                return true
            }
        }
        return false
    }
}

/// Guided Tailscale / WireGuard Private Mesh setup view with strict pre-transmit 64-hex
/// DER SHA-256 certificate pinning validation, native QR camera scanning, passive VPN hint,
/// and explicit confirmation before saving (never silently overwriting an existing Station pairing).
public struct PrivateMeshSetupView: View {
    public let existingAddress: String
    public let existingPinHex: String
    public let onConfirmTarget: (PrivateMeshTarget) -> Void
    public let onClose: () -> Void

    @StateObject private var vpnMonitor = PassiveVpnHintMonitor()
    @State private var selectedMesh: PrivateMeshKind = .tailscale
    @State private var endpointInput = ""
    @State private var fingerprintInput = ""
    @State private var deepLinkInput = ""
    @State private var validationError: String?
    @State private var pendingConfirmation: PrivateMeshTarget?
    @State private var showingQrScanner = false

    public init(
        existingAddress: String = "",
        existingPinHex: String = "",
        initialTarget: PrivateMeshTarget? = nil,
        onConfirmTarget: @escaping (PrivateMeshTarget) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.existingAddress = existingAddress
        self.existingPinHex = existingPinHex
        self.onConfirmTarget = onConfirmTarget
        self.onClose = onClose
        _pendingConfirmation = State(initialValue: initialTarget)
        if let initialTarget {
            _selectedMesh = State(initialValue: initialTarget.mesh)
            _endpointInput = State(initialValue: initialTarget.normalizedAddr)
            _fingerprintInput = State(initialValue: initialTarget.certFingerprintSha256)
        }
    }

    private var hasExistingPairing: Bool {
        !existingAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !existingPinHex.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var body: some View {
        NavigationView {
            Form {
                Section("Zero Raw-Subnet Trust") {
                    Label(
                        "Tailscale (100.64.0.0/10, *.ts.net) and WireGuard endpoints strictly require a full 64-hex SHA-256 TLS certificate fingerprint before any token is sent.",
                        systemImage: "lock.shield"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)

                    if selectedMesh == .tailscale && !vpnMonitor.isVpnActive {
                        Label(
                            "Connect Tailscale on this iPhone before scanning",
                            systemImage: "exclamationmark.shield"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.orange)
                    }
                }

                Section("Scan or Paste astranavi://pair-mesh Link") {
                    Button {
                        showingQrScanner = true
                    } label: {
                        Label("Scan Desktop QR", systemImage: "qrcode.viewfinder")
                    }
                    .buttonStyle(.borderedProminent)

                    TextField("astranavi://pair-mesh?addr=...&fp=...&token=...&mesh=tailscale", text: $deepLinkInput)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)

                    Button("Validate & Review Mesh Link") {
                        validateDeepLink()
                    }
                    .disabled(deepLinkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                Section("Manual Private Mesh Setup") {
                    Picker("Mesh Network", selection: $selectedMesh) {
                        ForEach(PrivateMeshKind.allCases, id: \.self) { kind in
                            Text(kind.displayName).tag(kind)
                        }
                    }
                    .pickerStyle(.segmented)

                    TextField(
                        selectedMesh == .tailscale
                            ? "https://100.64.0.10:47821 or https://pc.tailnet.ts.net:47821"
                            : "https://10.8.0.2:47821",
                        text: $endpointInput
                    )
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)

                    TextField("64-hex SHA-256 TLS certificate fingerprint", text: $fingerprintInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                        .font(.system(.footnote, design: .monospaced))

                    Button("Verify & Pin Endpoint") {
                        validateManualConfig()
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(
                        endpointInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || fingerprintInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    )
                }

                if let validationError {
                    Section("Validation Rejected") {
                        Label(validationError, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section("Checklist") {
                    Text("1. Connect both your PC and iPhone to the same Tailscale tailnet or WireGuard peer mesh.")
                        .font(.caption)
                    Text("2. Allow your Station port only on the private mesh interface — never public WAN.")
                        .font(.caption)
                    Text("3. Compare the 64-hex SHA-256 certificate fingerprint shown on your PC before confirming.")
                        .font(.caption)
                }
            }
            .navigationTitle("Private Mesh Setup")
            .onAppear {
                vpnMonitor.start()
            }
            .onDisappear {
                vpnMonitor.stop()
            }
            .sheet(isPresented: $showingQrScanner) {
                QrMeshScannerView(
                    onScannedPayload: { payload in
                        showingQrScanner = false
                        deepLinkInput = payload
                        validateDeepLink()
                    },
                    onCancel: {
                        showingQrScanner = false
                    }
                )
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
            .alert(
                hasExistingPairing ? "Replace Paired Station?" : "Confirm Private Mesh Pairing",
                isPresented: Binding(
                    get: { pendingConfirmation != nil },
                    set: { shown in if !shown { pendingConfirmation = nil } }
                ),
                presenting: pendingConfirmation
            ) { target in
                Button("Cancel", role: .cancel) {
                    pendingConfirmation = nil
                }
                Button(hasExistingPairing ? "Replace & Pin" : "Confirm & Pin") {
                    let confirmed = target
                    pendingConfirmation = nil
                    onConfirmTarget(confirmed)
                }
            } message: { target in
                let replaceWarning = hasExistingPairing
                    ? "\n\nThis will replace your current pairing (\(existingAddress)) and require signing in again."
                    : ""
                Text(
                    "Endpoint: \(target.normalizedAddr)\nMesh: \(target.mesh.displayName)\nTLS Pin: \(target.truncatedFingerprint)\(replaceWarning)"
                )
            }
        }
    }

    private func validateDeepLink() {
        switch PrivateMeshValidator.parsePairMeshDeepLink(deepLinkInput) {
        case let .success(target):
            validationError = nil
            selectedMesh = target.mesh
            endpointInput = target.normalizedAddr
            fingerprintInput = target.certFingerprintSha256
            pendingConfirmation = target
        case let .failure(err):
            pendingConfirmation = nil
            validationError = err.reason
        }
    }

    private func validateManualConfig() {
        switch PrivateMeshValidator.validateEndpoint(
            addr: endpointInput,
            certFingerprintSha256: fingerprintInput,
            mesh: selectedMesh.rawValue,
            token: nil,
            requireToken: false
        ) {
        case let .success(target):
            validationError = nil
            pendingConfirmation = target
        case let .failure(err):
            pendingConfirmation = nil
            validationError = err.reason
        }
    }
}
#endif
