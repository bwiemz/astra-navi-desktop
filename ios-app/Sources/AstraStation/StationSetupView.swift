#if os(iOS)
import AstraStationCore
import SwiftUI

/// The first screen: pair this phone with a PC. One big button for the usual way; typing the
/// address is folded away below it.
struct StationSetupView: View {
    @ObservedObject var pairing: StationPairingModel
    let onAwayFromHome: () -> Void

    @StateObject private var discovery = StationDiscovery()
    @State private var draft = StationSetupDraft()
    @State private var showsTyping = false
    @State private var showsScanner = false
    /// Read once the scanner has gone: a question can't be shown over a sheet that is leaving.
    @State private var scanned: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(pairing: StationPairingModel, onAwayFromHome: @escaping () -> Void) {
        self.pairing = pairing
        self.onAwayFromHome = onAwayFromHome
    }

    var body: some View {
        AstraScroll {
            greeting
            if let notice = pairing.notice {
                AstraCard { AstraNote(text: notice.text, tone: notice.tone) }
            }
            scanCard
            typingCard
            AstraCard {
                AstraRow(
                    icon: "location.north.line",
                    title: "Use her away from home",
                    detail: "With Tailscale or WireGuard on both devices",
                    action: onAwayFromHome
                )
            }
        }
        .sheet(isPresented: $showsScanner, onDismiss: { readScanned() }) {
            QrMeshScannerView(
                onScannedPayload: { payload in
                    scanned = payload
                    showsScanner = false
                },
                onCancel: { showsScanner = false }
            )
        }
        .onDisappear { discovery.stop() }
    }

    private func readScanned() {
        guard let text = scanned else { return }
        scanned = nil
        pairing.read(text)
    }

    private var greeting: some View {
        VStack(spacing: 12) {
            AstraMoodFaceView(mood: .happy, status: .ready, size: 112)
            Text("Let's find each other")
                .font(AstraType.page)
                .foregroundStyle(Color.astraText)
                .accessibilityAddTraits(.isHeader)
            Text("Astra lives on your PC. This phone is a window to her.")
                .font(AstraType.body)
                .foregroundStyle(Color.astraSoft)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.top, 24)
    }

    private var scanCard: some View {
        AstraCard {
            Text("On your PC, open Settings, then Phone & devices, and choose Show a pairing code.")
                .font(AstraType.body)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                pairing.clearNotice()
                showsScanner = true
            } label: {
                if pairing.isBusy {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Connecting")
                    }
                } else {
                    Label("Scan the code", systemImage: "qrcode.viewfinder")
                }
            }
            .buttonStyle(.astraMain)
            .disabled(pairing.isBusy)
        }
    }

    private var typingCard: some View {
        AstraCard {
            Button {
                withAnimation(AstraMotion.settle(reduced: reduceMotion)) { showsTyping.toggle() }
                if !showsTyping { discovery.stop() }
            } label: {
                HStack {
                    Text("Type the address instead")
                        .font(AstraType.bodyStrong)
                        .foregroundStyle(Color.astraText)
                    Spacer()
                    Image(systemName: showsTyping ? "chevron.up" : "chevron.down")
                        .font(AstraType.metaStrong)
                        .foregroundStyle(Color.astraSoft)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: AstraShape.target)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsTyping ? "open" : "closed")

            if showsTyping {
                typingForm
            }
        }
    }

    @ViewBuilder
    private var typingForm: some View {
        searchPart
        AstraField(
            label: "Address of your PC",
            example: "192.168.1.10:47821",
            problem: draft.addressProblem,
            text: $draft.addressText
        )
        .keyboardType(.URL)
        AstraField(
            label: "Fingerprint",
            example: "64 characters, as your PC shows them",
            problem: draft.pinProblem,
            isCode: true,
            text: $draft.pinText
        )
        .keyboardType(.asciiCapable)
        Text("The fingerprint makes sure it is really your PC. Copy it from there; don't take it from anywhere else.")
            .font(AstraType.meta)
            .foregroundStyle(Color.astraSoft)
            .fixedSize(horizontal: false, vertical: true)
        Button("Test connection") { pairing.test(draft) }
            .buttonStyle(.astraQuiet)
            .disabled(!draft.isComplete || pairing.isBusy)
        Button("Connect") { pairing.ask(aboutTyped: draft) }
            .buttonStyle(.astraQuiet)
            .disabled(!draft.isComplete || pairing.isBusy)
    }

    @ViewBuilder
    private var searchPart: some View {
        ForEach(discovery.stations) { station in
            AstraRow(
                icon: "desktopcomputer",
                title: station.name,
                detail: station.address,
                action: { draft.addressText = station.address }
            )
        }
        switch discovery.phase {
        case .idle:
            Button("Look for it in this Wi-Fi") { discovery.search() }
                .buttonStyle(.astraQuiet)
        case .searching:
            HStack(spacing: 8) {
                ProgressView()
                Text("Looking for a few seconds")
                    .font(AstraType.small)
                    .foregroundStyle(Color.astraSoft)
            }
            .frame(minHeight: AstraShape.target)
        case .done:
            if discovery.stations.isEmpty {
                AstraNote(text: "Nothing found. Type the address your PC shows.", tone: .plain)
            }
            Button("Look again") { discovery.search() }
                .buttonStyle(.astraQuiet)
        }
    }
}
#endif
