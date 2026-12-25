#if os(iOS)
import AstraStationCore
import SwiftUI

/// Asks before a PC is paired or replaced, whatever the code or address came from.
struct PairingQuestionAlert: ViewModifier {
    @ObservedObject var pairing: StationPairingModel
    /// Only the front-most screen of the open app asks; the ones below it stay quiet.
    let isActive: Bool
    let pairedAddress: String
    let pairedPinHex: String
    let onConfirm: (StationPairingModel.Question) -> Void

    func body(content: Content) -> some View {
        content.alert(
            title,
            isPresented: Binding(
                get: { isActive && pairing.question != nil },
                // Taken away because it may not be shown just now, it is not answered yet.
                set: { shown in if !shown, isActive { pairing.question = nil } }
            ),
            presenting: pairing.question
        ) { question in
            Button("Cancel", role: .cancel) { pairing.question = nil }
            Button(isAnotherPC(question) ? "Replace and connect" : "Connect") {
                pairing.question = nil
                onConfirm(question)
            }
        } message: { question in
            Text(words(for: question))
        }
    }

    private var title: String {
        guard !pairedAddress.isEmpty, let question = pairing.question else { return "Connect to this PC?" }
        return isAnotherPC(question) ? "Replace the paired PC?" : "Connect to your PC again?"
    }

    /// The same PC may only have got another address, at home or in a private network.
    private func isAnotherPC(_ question: StationPairingModel.Question) -> Bool {
        !pairedAddress.isEmpty && StationPin(question.pinHex) != StationPin(pairedPinHex)
    }

    private func words(for question: StationPairingModel.Question) -> String {
        let pin = question.pinHex
        let address: String
        let mesh: PrivateMeshKind?
        switch question {
        case let .link(link):
            address = link.addressText
            mesh = link.mesh
        case let .typed(paired):
            address = paired.addressText
            mesh = paired.mesh
        }
        var lines = ["Address: \(address)"]
        if let mesh { lines.append("Private network: \(mesh.displayName)") }
        lines.append("Fingerprint: \(pin.prefix(8).uppercased())\u{2026}\(pin.suffix(8).uppercased())")
        lines.append("Compare it with the one on your PC.")
        if isAnotherPC(question) {
            lines.append(
                "This phone will forget \(pairedAddress) and delete the messages that wait for it. You sign in again."
            )
        } else if !pairedAddress.isEmpty {
            lines.append("It is the PC you have paired already. You sign in again.")
        }
        return lines.joined(separator: "\n")
    }
}

/// Before anything of hers is shown: the phone's own Face ID, Touch ID or passcode. The app's
/// settings stay behind it too, because they show messages that wait to be sent.
struct StationLockView: View {
    let problem: String
    let isBehindOtherApp: Bool
    let onUnlock: () -> Void

    var body: some View {
        ZStack {
            Color.astraPage.ignoresSafeArea()
            VStack(spacing: 16) {
                AstraMoodFaceView(mood: .neutral, status: .ready, size: 96)
                if !isBehindOtherApp {
                    Text("Astra is locked")
                        .font(AstraType.page)
                        .foregroundStyle(Color.astraText)
                        .accessibilityAddTraits(.isHeader)
                    if !problem.isEmpty {
                        AstraNote(text: problem, tone: .care)
                    }
                    Button("Unlock", action: onUnlock)
                        .buttonStyle(.astraMain)
                }
            }
            .padding(24)
            .frame(maxWidth: 420)
        }
    }
}

/// The page can't be shown. Says why in plain words and keeps trying by itself.
struct StationUnreachableView: View {
    let reason: StationPageModel.Reason
    let retryAt: Date?
    let waitingMessages: Int
    let onRetry: () -> Void
    let onAwayFromHome: () -> Void
    let onSettings: () -> Void

    var body: some View {
        AstraScroll {
            VStack(spacing: 12) {
                AstraMoodFaceView(mood: .worried, status: .offline, size: 112)
                Text(title)
                    .font(AstraType.page)
                    .foregroundStyle(Color.astraText)
                    .accessibilityAddTraits(.isHeader)
                Text(words)
                    .font(AstraType.body)
                    .foregroundStyle(Color.astraSoft)
                    .fixedSize(horizontal: false, vertical: true)
                if let retryAt {
                    AstraCountdown(until: retryAt)
                }
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.top, 48)

            Button("Try now", action: onRetry)
                .buttonStyle(.astraMain)
            if waitingMessages > 0 {
                AstraCard {
                    AstraNote(
                        text: waitingMessages == 1
                            ? "1 message is waiting. It goes out once you are signed in again."
                            : "\(waitingMessages) messages are waiting. They go out once you are signed in again.",
                        tone: .plain
                    )
                }
            }
            AstraCard {
                AstraRow(
                    icon: "location.north.line",
                    title: "Use her away from home",
                    detail: "When this phone is not in your Wi-Fi",
                    action: onAwayFromHome
                )
                AstraDivider()
                AstraRow(
                    icon: "gearshape",
                    title: "Settings of this app",
                    detail: "The paired PC, waiting messages, unpairing",
                    action: onSettings
                )
            }
        }
    }

    private var title: String {
        switch reason {
        case .noAnswer: return "Can't reach your PC"
        case .otherCertificate: return "This isn't the PC you paired"
        case .pageStopped: return "The page stopped"
        }
    }

    private var words: String {
        switch reason {
        case .noAnswer:
            return "Your PC may be off or asleep."
        case .otherCertificate:
            return "Something answers at its address with another fingerprint. Nothing was sent. If your PC was set up anew, unpair it in the settings below and scan a new code."
        case .pageStopped:
            return "iOS closed Astra's page several times. This happens when the phone is short of memory."
        }
    }
}

/// The seconds tick for the eye only: a screen reader is told once, not every second.
private struct AstraCountdown: View {
    let until: Date

    var body: some View {
        TimelineView(.periodic(from: Date(), by: 1)) { context in
            Text(words(at: context.date))
                .font(AstraType.small)
                .monospacedDigit()
                .foregroundStyle(Color.astraSoft)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Trying again by itself")
    }

    private func words(at now: Date) -> String {
        let left = Int(until.timeIntervalSince(now).rounded(.up))
        if left <= 0 { return "Trying again now." }
        return left == 1 ? "Trying again in 1 second." : "Trying again in \(left) seconds."
    }
}

/// Shown over the page's own ground while it loads. It says nothing for the first moment, so
/// a quick start does not flicker.
struct StationLoadingView: View {
    @State private var isSlow = false

    init() {}

    var body: some View {
        ZStack {
            Color.astraPage.ignoresSafeArea()
            if isSlow {
                VStack(spacing: 16) {
                    AstraMoodFaceView(mood: .neutral, status: .ready, size: 96)
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Connecting to your PC")
                            .font(AstraType.body)
                            .foregroundStyle(Color.astraSoft)
                    }
                }
                .padding(24)
            }
        }
        .task {
            try? await Task.sleep(nanoseconds: 600_000_000)
            if !Task.isCancelled { isSlow = true }
        }
    }
}

/// The app's own entry while nobody is signed in on the page, whose menu is not there yet.
/// It takes its place below the page and never covers it.
struct StationFootBar: View {
    let onSettings: () -> Void

    var body: some View {
        Button(action: onSettings) {
            HStack(spacing: 8) {
                Image(systemName: "gearshape")
                    .accessibilityHidden(true)
                Text("Settings of this app")
            }
            .font(AstraType.small)
            .foregroundStyle(Color.astraSoft)
            .frame(maxWidth: .infinity, minHeight: AstraShape.target)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(Color.astraPage.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { AstraDivider() }
    }
}

/// One line at the top of the page's place, for something that passed: a hint, a result.
struct StationHint: View {
    let text: String
    let onClose: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Text(text)
                .font(AstraType.small)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(AstraType.metaStrong)
                    .foregroundStyle(Color.astraSoft)
                    .frame(width: AstraShape.target, height: AstraShape.target)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
        }
        .padding(.leading, 16)
        .background(Color.astraCard)
        .overlay(alignment: .bottom) { AstraDivider() }
    }
}
#endif
