#if os(iOS)
import AstraStationCore
import SwiftUI

/// A step of a mission failed and she has another idea: what went wrong, what she wants to do
/// instead, word for word, and the two answers.
///
/// There is no yes on the phone when `proposal.effectivePcOnly` is true, when the command may
/// be cut short, or when she has already tried twice.
struct HybridRecoveryCardView: View {
    let proposal: HybridRecoveryProposal
    let isBusy: Bool
    let statusNote: String?
    let onDecide: (Bool) -> Void

    /// Buttons that appear under a finger already on its way down don't count.
    @State private var isAwake = false

    init(
        proposal: HybridRecoveryProposal,
        isBusy: Bool,
        statusNote: String?,
        onDecide: @escaping (Bool) -> Void
    ) {
        self.proposal = proposal
        self.isBusy = isBusy
        self.statusNote = statusNote
        self.onDecide = onDecide
    }

    var body: some View {
        AstraCard {
            AstraHeading(text: "Step \(proposal.stepNumber) didn't work. She has another idea.")
            if !proposal.failedStepTitle.isEmpty {
                part("What she tried", proposal.failedStepTitle)
            }
            if !proposal.failureReason.isEmpty {
                part("What went wrong", proposal.failureReason)
            }
            part("What she wants to do instead", proposal.proposedStepTitle)
            if let facts = proposal.facts {
                part("What it touches", facts.touches.text)
                part("Can it be undone?", facts.undo.text, ink(facts.undo.tone))
                part("Is anything sent?", facts.sent.text, ink(facts.sent.tone))
            } else {
                note(QuestionFacts.missing, Color.astraSoft)
            }
            if !command.isEmpty {
                Text(proposal.mayBeCutShort ? "The beginning of what will run" : "Exactly what will run")
                    .font(AstraType.metaStrong)
                    .foregroundStyle(Color.astraSoft)
                AstraCommandText(command: command)
            }
            if let facts = proposal.facts {
                ForEach(Array(facts.warnings.enumerated()), id: \.offset) { _, warning in
                    note(warning, Color.astraAsk)
                }
                if !facts.reasons.isEmpty {
                    part("Why you are asked", facts.reasons.joined(separator: "\n"))
                }
            }
            answer
            if let statusNote, !statusNote.isEmpty {
                AstraNote(text: statusNote, tone: .care)
            }
        }
        .task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            isAwake = true
        }
    }

    /// As the PC writes it out, with a number for every character that does not show.
    private var command: String {
        guard let exact = proposal.facts?.exact.text, !exact.isEmpty else { return proposal.proposedCommandPreview }
        return exact
    }

    private func ink(_ tone: QuestionFacts.Tone) -> Color {
        switch tone {
        case .plain, .ok: return Color.astraText
        case .care: return Color.astraAsk
        case .final: return Color.astraDanger
        }
    }

    private func note(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(AstraType.small)
            .foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func part(_ name: String, _ text: String, _ color: Color = .astraText) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(name)
                .font(AstraType.metaStrong)
                .foregroundStyle(Color.astraSoft)
            Text(text)
                .font(AstraType.body)
                .foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var answer: some View {
        if proposal.effectivePcOnly {
            if let reason = proposal.facts?.pcOnlyReason, !reason.isEmpty {
                atThePC(reason)
            } else {
                atThePC("Approve on PC only: this touches something a phone may not decide.")
            }
        } else if !proposal.isWithinAttemptCap {
            atThePC("She tried twice and stopped.")
        } else if proposal.mayBeCutShort {
            atThePC("The command is too long to show here whole.")
        } else {
            Text("This counts once.")
                .font(AstraType.meta)
                .foregroundStyle(Color.astraSoft)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { buttons }
                VStack(spacing: 12) { buttons }
            }
        }
    }

    @ViewBuilder
    private var buttons: some View {
        Button("Don't allow") { onDecide(false) }
            .buttonStyle(.astraQuiet)
            .disabled(isBusy || !isAwake)
        Button(isBusy ? "One moment" : "Allow once") { onDecide(true) }
            .buttonStyle(proposal.facts?.undo.tone == .final ? .astraLoss : .astraMain)
            .disabled(isBusy || !isAwake)
    }

    private func atThePC(_ why: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label("Answer this at your PC", systemImage: "desktopcomputer")
                .font(AstraType.bodyStrong)
                .foregroundStyle(Color.astraAsk)
            Text(why)
                .font(AstraType.small)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.astraAskSoft, in: AstraShape.rounded)
        .accessibilityElement(children: .combine)
    }
}

/// All her ideas that wait for an answer (`GET /api/mission/inbox`).
struct HybridRecoverySheetView: View {
    let proposals: [HybridRecoveryProposal]
    let isLoading: Bool
    let busyProposalIds: Set<String>
    let statusNotes: [String: String]
    let notice: AstraNotice?
    let onRefresh: () -> Void
    let onDecide: (HybridRecoveryProposal, Bool) -> Void
    let onClose: () -> Void

    var body: some View {
        AstraSheet(title: "She found a way on", onClose: onClose) {
            if let notice {
                AstraCard { AstraNote(text: notice.text, tone: notice.tone) }
            }
            if proposals.isEmpty {
                AstraCard {
                    AstraHeading(text: "Nothing to answer")
                    Text("When a step of a mission fails and she has another idea, it waits here for your yes or no.")
                        .font(AstraType.body)
                        .foregroundStyle(Color.astraSoft)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            ForEach(proposals) { proposal in
                HybridRecoveryCardView(
                    proposal: proposal,
                    isBusy: busyProposalIds.contains(proposal.proposalId),
                    statusNote: statusNotes[proposal.proposalId],
                    onDecide: { allow in onDecide(proposal, allow) }
                )
            }
            Button(isLoading ? "One moment" : "Look again", action: onRefresh)
                .buttonStyle(.astraQuiet)
                .disabled(isLoading)
        }
    }
}
#endif
