#if os(iOS)
import AstraStationCore
import Combine
import Foundation
import UIKit

/// Pairing this phone with a PC: reads the code, asks, hands it in, and says how it went.
///
/// Nothing a code or the form holds is kept or used before the person has said yes, and an
/// existing pairing stays whole until the new PC has accepted the phone.
@MainActor
final class StationPairingModel: ObservableObject {
    /// A PC this phone has just been paired with. Its device token is already in the Keychain.
    struct Paired: Equatable {
        let addressText: String
        let pinHex: String
        let mesh: PrivateMeshKind?
    }

    /// What the person is asked about.
    enum Question: Identifiable, Equatable {
        /// A code scanned or opened: pair with it.
        case link(StationPairingLink)
        /// An address and a fingerprint typed in: the page then asks for the code.
        case typed(Paired)

        var id: String {
            switch self {
            case let .link(link): return link.id
            case let .typed(paired): return "\(paired.addressText) \(paired.pinHex)"
            }
        }

        var pinHex: String {
            switch self {
            case let .link(link): return link.pin.hex
            case let .typed(paired): return paired.pinHex
            }
        }
    }

    @Published var question: Question?
    @Published private(set) var isBusy = false
    @Published private(set) var notice: AstraNotice?

    private let client: StationPairingClient
    private let store: StationCredentialStore
    private let outbox: OfflineOutboxQueue

    init(
        client: StationPairingClient = StationPairingClient(),
        store: StationCredentialStore = .shared,
        outbox: OfflineOutboxQueue = .shared
    ) {
        self.client = client
        self.store = store
        self.outbox = outbox
    }

    func clearNotice() {
        notice = nil
    }

    /// Reads a scanned, pasted or opened code. What it holds is only asked about here.
    func read(_ text: String) {
        guard !isBusy else { return }
        switch StationPairingLink.parse(text) {
        case let .success(link):
            notice = nil
            question = .link(link)
        case let .failure(error):
            question = nil
            notice = AstraNotice(text: error.words, tone: .trouble)
        }
    }

    func ask(aboutTyped draft: StationSetupDraft) {
        guard let address = draft.addressToStore, let pin = draft.pin else { return }
        notice = nil
        question = .typed(Paired(addressText: address, pinHex: pin.hex, mesh: nil))
    }

    func ask(aboutMesh target: PrivateMeshTarget) {
        guard let address = StationAddress(target.normalizedAddr),
              let text = address.url(path: "/")?.absoluteString,
              let pin = StationPin(target.certFingerprintSha256)
        else {
            return
        }
        notice = nil
        question = .typed(Paired(addressText: text, pinHex: pin.hex, mesh: target.mesh))
    }

    /// Is the PC there, with this certificate? Changes nothing.
    func test(_ draft: StationSetupDraft) {
        guard !isBusy, let address = draft.address, let pin = draft.pin else { return }
        isBusy = true
        notice = nil
        Task { @MainActor in
            let found = await client.check(address: address, pin: pin)
            isBusy = false
            notice = Self.notice(for: found)
        }
    }

    /// The person said yes. Returns the PC now paired, or nil with a notice that says why not.
    func confirm(_ question: Question, replacing currentPinHex: String) async -> Paired? {
        guard !isBusy else { return nil }
        isBusy = true
        notice = nil
        defer { isBusy = false }
        let current = StationPin(currentPinHex)
        switch question {
        case let .link(link):
            let result = await client.pair(
                address: link.address,
                pin: link.pin,
                code: link.code,
                deviceName: UIDevice.current.name
            )
            switch result {
            case let .paired(deviceToken):
                if current != link.pin { await BiometricStepUpManager.shared.purgeUnlockKey() }
                guard await store.adopt(address: link.address, pin: link.pin, deviceToken: deviceToken) else {
                    notice = AstraNotice(
                        text: "The iPhone couldn't keep the pairing safe, so it was not used. Try again.",
                        tone: .trouble
                    )
                    return nil
                }
                await dropMessages(for: current, unlessItIs: link.pin)
                return Paired(addressText: link.addressText, pinHex: link.pin.hex, mesh: link.mesh)
            case let .refused(words):
                notice = AstraNotice(text: words, tone: .trouble)
            case .otherCertificate:
                notice = Self.notice(for: .otherCertificate)
            case .unreachable:
                notice = Self.notice(for: .unreachable)
            }
            return nil
        case let .typed(paired):
            guard let address = StationAddress(paired.addressText), let pin = StationPin(paired.pinHex) else {
                return nil
            }
            let found = await client.check(address: address, pin: pin)
            guard found == .answers else {
                notice = Self.notice(for: found)
                return nil
            }
            // The token and the unlock key belong to one PC. Unless the app knows that this is the
            // one, they go: the Keychain keeps both when the app is deleted, its settings not.
            if current != pin {
                await BiometricStepUpManager.shared.purgeUnlockKey()
                await store.forget()
            }
            await dropMessages(for: current, unlessItIs: pin)
            await store.setStation(address: paired.addressText, pinHex: paired.pinHex)
            return paired
        }
    }

    /// Messages wait for the PC that was paired when they were kept. Those from before the
    /// first pairing wait for whichever comes.
    private func dropMessages(for before: StationPin?, unlessItIs now: StationPin) async {
        if let before, before != now { await outbox.removeAll() }
    }

    /// Everything about the last try is over: the PC was unpaired.
    func startOver() {
        question = nil
        notice = nil
    }

    private static func notice(for found: StationPairingClient.Check) -> AstraNotice {
        switch found {
        case .answers:
            return AstraNotice(text: "Your PC answers, and it is the right one.", tone: .good)
        case .otherCertificate:
            return AstraNotice(
                text: "Something answers there, but with another fingerprint. Compare it with the one on your PC. Nothing was sent.",
                tone: .trouble
            )
        case .unreachable:
            return AstraNotice(
                text: "Your PC didn't answer. Check that it is on, that Phone & devices is switched on there, and that this phone is in the same Wi-Fi or private network.",
                tone: .care
            )
        case let .unexpected(status):
            return AstraNotice(text: "Your PC answered in a way Astra doesn't know (\(status)).", tone: .trouble)
        }
    }
}
#endif
