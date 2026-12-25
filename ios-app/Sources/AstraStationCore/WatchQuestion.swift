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
        /// The command, or what is said about it, is too long to be read on a watch.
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

    /// What the PC has checked about it; nil from a PC that does not say.
    public var facts: QuestionFacts? {
        switch source {
        case let .approval(card): return card.facts
        case let .recovery(proposal): return proposal.facts
        }
    }

    /// The PC's own sentence, when it sends one. Hers stands apart from it, as hers.
    public var title: String {
        if let own = facts?.title, !own.isEmpty { return own }
        switch source {
        case let .approval(card):
            return card.title
        case let .recovery(proposal):
            return proposal.proposedStepTitle.isEmpty ? proposal.failedStepTitle : proposal.proposedStepTitle
        }
    }

    public var why: String {
        if let reasons = facts?.reasons, !reasons.isEmpty { return reasons.joined(separator: "\n") }
        switch source {
        case let .approval(card): return card.reason
        case let .recovery(proposal): return proposal.failureReason
        }
    }

    /// As the PC writes it out, with a number for every character that does not show.
    public var command: String {
        if let exact = facts?.exact.text, !exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return exact
        }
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
        return Self.fitsOnTwoPages(command) && (facts?.length ?? 0) <= Self.mostAboutIt ? .here : .onThePhone
    }

    /// What is said about it whole where it is answered; elsewhere the beginning is enough.
    public func shown(_ text: String) -> String {
        guard place != .here, text.count > Self.mostElsewhere else { return text }
        return String(text.prefix(Self.mostElsewhere - 1)) + "\u{2026}"
    }

    // MARK: - what a watch can show

    /// Letters of the command's type in one line, and lines on two pages, of the smallest
    /// watch the app runs on. Nobody agrees to a command by scrolling past it.
    public static let lettersInLine = 18
    public static let linesOnTwoPages = 16
    /// As many letters about a question as are still read on a wrist, besides the command.
    public static let mostAboutIt = 600
    private static let mostElsewhere = 160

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
