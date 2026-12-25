#if os(iOS)
import AstraStationCore
import Combine
import Foundation

/// What the app itself shows about the PC beside the page: what was left open there, and her
/// ideas that wait for an answer. Everything goes through the pinned clients of the core.
@MainActor
final class CompanionContinuityModel: ObservableObject {
    @Published private(set) var pendingHandoff: PendingHandoffCard?
    @Published private(set) var claimedTicket: HandoffTicket?
    @Published private(set) var pinnedMission: HandoffPinnedMission?
    @Published private(set) var turns: [MirroredThreadTurn] = []
    @Published private(set) var isLoadingThread = false
    @Published private(set) var threadNotice: String?
    @Published private(set) var isThreadBlocked = false

    @Published private(set) var proposals: [HybridRecoveryProposal] = []
    @Published private(set) var isLoadingProposals = false
    @Published private(set) var busyProposals: Set<String> = []
    @Published private(set) var proposalNotes: [String: String] = [:]
    @Published private(set) var proposalNotice: AstraNotice?

    private let client: WatchApprovalClient
    private let store: StationCredentialStore
    /// Which pairing the card and the ideas above are from. An answer to them goes there.
    private var shown: PairedStation?

    init(client: WatchApprovalClient = WatchApprovalClient(), store: StationCredentialStore = .shared) {
        self.client = client
        self.store = store
    }

    /// Nothing of one PC stays when it is unpaired or replaced. What it answers after that is
    /// dropped below, where it arrives.
    func forget() {
        pendingHandoff = nil
        claimedTicket = nil
        pinnedMission = nil
        turns = []
        threadNotice = nil
        isThreadBlocked = false
        proposals = []
        busyProposals = []
        proposalNotes = [:]
        proposalNotice = nil
        shown = nil
    }

    // MARK: - going on from the PC

    /// Returns what waits now, so the widget can be told the same.
    @discardableResult
    func refreshPending() async -> PendingHandoffCard? {
        let station = await store.paired
        let outcome = await client.fetchPendingHandoff(using: station)
        guard await station.isCurrent, case let .ok(answer) = outcome else { return nil }
        shown = station
        pendingHandoff = answer.pending
        return answer.pending
    }

    func dismissHandoff() {
        pendingHandoff = nil
    }

    /// Takes over what was left open. True when there is something to show for it.
    func claim(_ card: PendingHandoffCard) async -> Bool {
        guard !isLoadingThread, let station = shown else { return false }
        isLoadingThread = true
        threadNotice = nil
        isThreadBlocked = false
        let outcome = await client.claimHandoff(ticketId: card.id, endpoint: .mobile, using: station)
        isLoadingThread = false
        guard await station.isCurrent else { return false }
        switch outcome {
        case let .claimed(answer):
            pendingHandoff = nil
            claimedTicket = answer.ticket
            pinnedMission = answer.pinnedMission
            turns = answer.thread
        case let .alreadyClaimedOrExpired(reason):
            pendingHandoff = nil
            threadNotice = reason
        case let .blocked(_, message):
            isThreadBlocked = true
            threadNotice = message
        case let .signInRequired(reason):
            threadNotice = reason
        case let .ownerOnlyForbidden(reason):
            threadNotice = reason
        case .unpaired:
            threadNotice = OfflineOutboxQueue.notPairedNotice
        case let .refused(_, reason):
            threadNotice = reason
        case .unreachable:
            threadNotice = Self.unreachable
        }
        return true
    }

    func refreshThread() async {
        guard !isLoadingThread else { return }
        isLoadingThread = true
        threadNotice = nil
        let station = await store.paired
        let outcome = await client.fetchHandoffThread(using: station)
        isLoadingThread = false
        guard await station.isCurrent else { return }
        shown = station
        switch outcome {
        case let .ok(answer):
            turns = answer.turns
            pinnedMission = answer.pinnedMission
            pendingHandoff = answer.pendingHandoff
            isThreadBlocked = false
        case let .blocked(_, message):
            isThreadBlocked = true
            turns = []
            threadNotice = message
        case let .signInRequired(reason):
            threadNotice = reason
        case let .ownerOnlyForbidden(reason):
            threadNotice = reason
        case .unpaired:
            threadNotice = OfflineOutboxQueue.notPairedNotice
        case let .refused(_, reason):
            threadNotice = reason
        case .unreachable:
            threadNotice = Self.unreachable
        }
    }

    // MARK: - her other ideas

    func take(_ waiting: [HybridRecoveryProposal], of station: PairedStation) {
        shown = station
        proposals = waiting.filter { $0.status == .pending }
    }

    func refreshProposals() async {
        guard !isLoadingProposals else { return }
        isLoadingProposals = true
        let station = await store.paired
        let result = await client.fetchMissionInbox(using: station)
        isLoadingProposals = false
        guard await station.isCurrent else { return }
        shown = station
        switch result {
        case let .success(answer):
            proposals = answer.inbox.pendingRecoveryProposals
            proposalNotice = nil
        case let .failure(error):
            if case .ownerOnlyForbidden = error { proposals = [] }
            proposalNotice = AstraNotice(text: Self.words(for: error), tone: .care)
        }
    }

    func decide(_ proposal: HybridRecoveryProposal, allow: Bool) async {
        let id = proposal.proposalId
        guard !busyProposals.contains(id), let station = shown else { return }
        busyProposals.insert(id)
        proposalNotes[id] = nil
        defer { busyProposals.remove(id) }

        // The client refuses what only the PC may decide before anything is sent.
        var result = await client.decideRecovery(proposal: proposal, allow: allow, using: station)
        if case .failure(.freshBiometricRequired) = result {
            let confirmed = await BiometricStepUpManager.shared.performStepUpRefresh(
                reason: "Confirm that it's you, to answer step \(proposal.stepNumber).",
                using: station
            )
            guard await station.isCurrent else { return }
            guard case .refreshed = confirmed else {
                proposalNotes[id] = Self.words(for: confirmed)
                return
            }
            result = await client.decideRecovery(proposal: proposal, allow: allow, using: station)
        }
        guard await station.isCurrent else { return }

        switch result {
        case let .success(answer):
            proposals = answer.snapshot.pendingRecoveryProposals
            // The question leaves the list with its answer, so what came of it is said above.
            proposalNotice = AstraNotice(text: answer.message, tone: .good)
        case let .failure(error):
            proposalNotes[id] = Self.words(for: error)
            if case .conflict = error { await refreshProposals() }
        }
    }

    // MARK: - words

    private static let unreachable = "Your PC didn't answer. It may be off or asleep."

    private static func words(for error: HybridRecoveryError) -> String {
        switch error {
        case .freshBiometricRequired:
            return "Confirm that it's you on her page, then answer again."
        case let .pcOnlyApproval(reason):
            return "Answer this at your PC. \(reason)"
        case .maxAttemptsExceeded:
            return "She tried twice and stopped."
        case let .ownerOnlyForbidden(reason):
            return reason
        case let .signInRequired(reason):
            return reason
        case .unpaired:
            return OfflineOutboxQueue.notPairedNotice
        case let .conflict(reason):
            return reason
        case let .refused(_, reason):
            return reason
        case .unreachable:
            return unreachable
        }
    }

    private static func words(for outcome: BiometricStepUpOutcome) -> String {
        switch outcome {
        case .refreshed:
            return ""
        case let .revokedUnlockKey(reason):
            return reason
        case .missingUnlockKey:
            return "Sign in again on her page, then answer again."
        case let .rateLimited(reason):
            return reason
        case let .refused(_, reason):
            return reason
        case .unreachable:
            return unreachable
        case .unpaired:
            return OfflineOutboxQueue.notPairedNotice
        }
    }
}
#endif
