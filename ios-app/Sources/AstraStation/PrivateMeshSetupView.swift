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

/// "Use her away from home": pairing over Tailscale or WireGuard.
///
/// Being in a private network is never enough: the PC's whole certificate fingerprint is
/// required, and what is scanned, pasted or typed is only handed on to be asked about.
struct PrivateMeshSetupView: View {
    @ObservedObject var pairing: StationPairingModel
    let onClose: () -> Void

    @StateObject private var vpnMonitor = PassiveVpnHintMonitor()
    @State private var selectedMesh: PrivateMeshKind = .tailscale
    @State private var endpointInput = ""
    @State private var fingerprintInput = ""
    @State private var linkInput = ""
    @State private var problem: String?
    @State private var showsScanner = false
    /// Read once the scanner has gone: a question can't be shown over a sheet that is leaving.
    @State private var scanned: String?
    @State private var showsTyping = false

    init(pairing: StationPairingModel, onClose: @escaping () -> Void) {
        self.pairing = pairing
        self.onClose = onClose
    }

    var body: some View {
        AstraSheet(title: "Away from home", closeTitle: "Close", onClose: onClose) {
            steps
            if let problem {
                AstraCard { AstraNote(text: problem, tone: .trouble) }
            } else if let notice = pairing.notice {
                AstraCard { AstraNote(text: notice.text, tone: notice.tone) }
            }
            typing
        }
        .onAppear { vpnMonitor.start() }
        .onDisappear { vpnMonitor.stop() }
        .sheet(isPresented: $showsScanner, onDismiss: { readScanned() }) {
            QrMeshScannerView(
                onScannedPayload: { payload in
                    scanned = payload
                    showsScanner = false
                },
                onCancel: { showsScanner = false }
            )
        }
    }

    private var steps: some View {
        AstraCard {
            Text("Put your PC and this iPhone into the same private network, with Tailscale or WireGuard. Then show the code for away from home on your PC and scan it here.")
                .font(AstraType.body)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
            if !vpnMonitor.isVpnActive {
                AstraNote(text: "Connect Tailscale on this iPhone before scanning", tone: .care)
            }
            Button {
                showsScanner = true
            } label: {
                Label("Scan Desktop QR", systemImage: "qrcode.viewfinder")
            }
            .buttonStyle(.astraMain)
            .disabled(pairing.isBusy)
        }
    }

    private var typing: some View {
        AstraCard {
            DisclosureGroup(isExpanded: $showsTyping) {
                VStack(alignment: .leading, spacing: 12) {
                    AstraField(
                        label: "Link from your PC",
                        example: "astranavi://pair-mesh?…",
                        problem: nil,
                        isCode: true,
                        text: $linkInput
                    )
                    .keyboardType(.URL)
                    Button("Use this link") { use(link: linkInput) }
                        .buttonStyle(.astraQuiet)
                        .disabled(linkInput.isEmpty || pairing.isBusy)
                    AstraDivider()
                    Picker("Private network", selection: $selectedMesh) {
                        ForEach(PrivateMeshKind.allCases, id: \.self) { kind in
                            Text(kind.displayName).tag(kind)
                        }
                    }
                    .pickerStyle(.segmented)
                    AstraField(
                        label: "Address of your PC in that network",
                        example: selectedMesh == .tailscale ? "https://100.64.0.10:47821" : "https://10.8.0.2:47821",
                        problem: nil,
                        text: $endpointInput
                    )
                    .keyboardType(.URL)
                    AstraField(
                        label: "Fingerprint",
                        example: "64 characters, as your PC shows them",
                        problem: nil,
                        isCode: true,
                        text: $fingerprintInput
                    )
                    .keyboardType(.asciiCapable)
                    Button("Connect") { useTyped() }
                        .buttonStyle(.astraQuiet)
                        .disabled(endpointInput.isEmpty || fingerprintInput.isEmpty || pairing.isBusy)
                }
                .padding(.top, 12)
            } label: {
                Text("Paste or type it instead")
                    .font(AstraType.bodyStrong)
                    .foregroundStyle(Color.astraText)
                    .frame(minHeight: AstraShape.target)
            }
        }
    }

    private func readScanned() {
        guard let text = scanned else { return }
        scanned = nil
        use(link: text)
    }

    /// Both of the PC's codes are taken here. The one for a private network goes through its
    /// strict validator, so its own reason can be shown.
    private func use(link: String) {
        problem = nil
        if link.lowercased().contains("://pair-mesh"),
           case let .failure(error) = PrivateMeshValidator.parsePairMeshDeepLink(link)
        {
            problem = error.reason
            return
        }
        pairing.read(link)
    }

    private func useTyped() {
        problem = nil
        switch PrivateMeshValidator.validateEndpoint(
            addr: endpointInput,
            certFingerprintSha256: fingerprintInput,
            mesh: selectedMesh.rawValue,
            token: nil,
            requireToken: false
        ) {
        case let .success(target):
            pairing.ask(aboutMesh: target)
        case let .failure(error):
            problem = error.reason
        }
    }
}
#endif
