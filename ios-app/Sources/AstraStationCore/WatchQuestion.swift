import Foundation

/// One question of hers, as the watch shows it: on a page of its own, with everything that
/// will run, and with answers only where a watch may give one.
public struct WatchQuestion: Identifiable, Equatable, Sendable {
    public enum Source: Equatable, Sendable {
        case approval(ApprovalCard)
        case recovery(HybridRecoveryProposal)
    }

    /// Where it can be answered.
    public enum Place: Equatable, Sendable {
        case here
        /// The command is too long to be read on a watch.
        case onThePhone
        /// Only the PC may decide it.
        case atThePC
        /// The PC may have sent only the beginning of the command: it is whole only there.
        case wholeAtThePC
        /// She has tried as often as she may: there is nothing left to answer.
        case nowhere
    }

    public let source: Source

    public init(_ source: Source) {
        self.source = source
    }

    public var id: String {
        switch source {
        case let .approval(card): return "approval:\(card.id)"
        case let .recovery(proposal): return "recovery:\(proposal.proposalId)"
        }
    }

    public var title: String {
        switch source {
        case let .approval(card):
            return card.title
        case let .recovery(proposal):
            return proposal.proposedStepTitle.isEmpty ? proposal.failedStepTitle : proposal.proposedStepTitle
        }
    }

    public var why: String {
        switch source {
        case let .approval(card): return card.reason
        case let .recovery(proposal): return proposal.failureReason
        }
    }

    public var command: String {
        switch source {
        case let .approval(card): return card.command
        case let .recovery(proposal): return proposal.proposedCommandPreview
        }
    }

    public var place: Place {
        switch source {
        case let .approval(card):
            if card.effectivePcOnly { return .atThePC }
        case let .recovery(proposal):
            if proposal.effectivePcOnly { return .atThePC }
            if !proposal.isWithinAttemptCap { return .nowhere }
            if proposal.mayBeCutShort { return .wholeAtThePC }
        }
        return Self.fitsOnTwoPages(command) ? .here : .onThePhone
    }

    // MARK: - what a watch can show

    /// Letters of the command's type in one line, and lines on two pages, of the smallest
    /// watch the app runs on. Nobody agrees to a command by scrolling past it.
    public static let lettersInLine = 18
    public static let linesOnTwoPages = 16

    public static func fitsOnTwoPages(_ command: String) -> Bool {
        var lines = 0
        for line in command.split(separator: "\n", omittingEmptySubsequences: false) {
            lines += max(1, (line.count + lettersInLine - 1) / lettersInLine)
        }
        return lines <= linesOnTwoPages
    }

    /// All that wait for an answer: her questions first, then her other ideas.
    public static func all(in state: CompanionState?) -> [WatchQuestion] {
        guard let state else { return [] }
        let approvals = state.pendingApprovals.map { WatchQuestion(.approval($0)) }
        let ideas = state.recoveryProposals
            .filter { $0.status == .pending }
            .map { WatchQuestion(.recovery($0)) }
        return approvals + ideas
    }
}
