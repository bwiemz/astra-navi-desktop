#if os(iOS)
import AstraStationCore
import SwiftUI
import UIKit

/// Renders a single Phase 2 Hybrid `MissionBoard` Recovery proposal card:
/// *"Step N failed — Approve revised step? (Attempt X/2)"*.
///
/// Security invariant: when `proposal.effectivePcOnly == true`, remote Approve is strictly
/// hidden/disabled and the card displays *"Approve on PC only"*.
public struct HybridRecoveryCardView: View {
    public let proposal: HybridRecoveryProposal
    public let isBusy: Bool
    public let statusNote: String?
    public let onDecide: (Bool) -> Void

    public init(
        proposal: HybridRecoveryProposal,
        isBusy: Bool = false,
        statusNote: String? = nil,
        onDecide: @escaping (Bool) -> Void
    ) {
        self.proposal = proposal
        self.isBusy = isBusy
        self.statusNote = statusNote
        self.onDecide = onDecide
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: proposal.effectivePcOnly ? "lock.shield.fill" : "arrow.triangle.2.circlepath.circle.fill")
                    .font(.title3)
                    .foregroundStyle(proposal.effectivePcOnly ? Color.orange : Color.pink)
                VStack(alignment: .leading, spacing: 3) {
                    Text(proposal.promptHeadline)
                        .font(.subheadline.bold())
                        .fixedSize(horizontal: false, vertical: true)
                    if !proposal.failedStepTitle.isEmpty {
                        Text("Failed step: \(proposal.failedStepTitle)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if !proposal.failureReason.isEmpty {
                Text("Reason: \(proposal.failureReason)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 4) {
                let toolSuffix = proposal.proposedToolName.isEmpty ? "" : " (\(proposal.proposedToolName))"
                Text("Revised step: \(proposal.proposedStepTitle)\(toolSuffix)")
                    .font(.caption.weight(.semibold))

                if !proposal.proposedCommandPreview.isEmpty {
                    Text(proposal.proposedCommandPreview)
                        .font(.system(.caption2, design: .monospaced))
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                }
            }

            if proposal.effectivePcOnly {
                HStack(spacing: 6) {
                    Image(systemName: "lock.fill")
                    Text("Approve on PC only")
                        .font(.caption.bold())
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.18), in: Capsule())
                .foregroundStyle(.orange)

                Text("Approve on PC only. Sensitive, key, or mission-resume recovery actions must be approved directly on your PC.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else if !proposal.isWithinAttemptCap {
                Label("Recovery attempt limit (2/2) reached. Review on PC.", systemImage: "exclamationmark.octagon")
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else {
                HStack(spacing: 10) {
                    Button {
                        onDecide(true)
                    } label: {
                        Label(isBusy ? "Working\u{2026}" : "Approve revised step", systemImage: "checkmark.circle.fill")
                            .font(.caption.bold())
                            .frame(maxWidth: .infinity)
                    }
                    .tint(.green)
                    .buttonStyle(.borderedProminent)
                    .disabled(isBusy)

                    Button(role: .destructive) {
                        onDecide(false)
                    } label: {
                        Label("Deny", systemImage: "xmark.circle")
                            .font(.caption.bold())
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .disabled(isBusy)
                }
            }

            if let statusNote, !statusNote.isEmpty {
                Text(statusNote)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(
                    proposal.effectivePcOnly ? Color.orange.opacity(0.55) : Color.pink.opacity(0.35),
                    lineWidth: 1
                )
        )
    }
}

/// Sheet presenting pending Phase 2 Hybrid Recovery proposals from `GET /api/mission/inbox`,
/// wired to `HybridRecoveryClient` + Face ID / Touch ID step-up refresh (`BiometricStepUpManager`).
public struct HybridRecoverySheetView: View {
    public let proposals: [HybridRecoveryProposal]
    public let isLoading: Bool
    public let busyProposalIds: Set<String>
    public let statusNotes: [String: String]
    public let bannerMessage: String?
    public let onRefresh: () -> Void
    public let onDecide: (HybridRecoveryProposal, Bool) -> Void
    public let onClose: () -> Void

    public init(
        proposals: [HybridRecoveryProposal],
        isLoading: Bool = false,
        busyProposalIds: Set<String> = [],
        statusNotes: [String: String] = [:],
        bannerMessage: String? = nil,
        onRefresh: @escaping () -> Void,
        onDecide: @escaping (HybridRecoveryProposal, Bool) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.proposals = proposals
        self.isLoading = isLoading
        self.busyProposalIds = busyProposalIds
        self.statusNotes = statusNotes
        self.bannerMessage = bannerMessage
        self.onRefresh = onRefresh
        self.onDecide = onDecide
        self.onClose = onClose
    }

    public var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let bannerMessage, !bannerMessage.isEmpty {
                        Text(bannerMessage)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 4)
                    }

                    if proposals.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "checkmark.seal")
                                .font(.largeTitle)
                                .foregroundStyle(.green)
                            Text("No Pending Recovery Proposals")
                                .font(.headline)
                            Text("When a MissionBoard step fails and Astra proposes a revised step (max 2 attempts), it will appear here.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                    } else {
                        ForEach(proposals) { proposal in
                            HybridRecoveryCardView(
                                proposal: proposal,
                                isBusy: busyProposalIds.contains(proposal.proposalId),
                                statusNote: statusNotes[proposal.proposalId],
                                onDecide: { allow in onDecide(proposal, allow) }
                            )
                        }
                    }
                }
                .padding()
            }
            .navigationTitle("Hybrid Recovery")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button {
                        onRefresh()
                    } label: {
                        if isLoading {
                            ProgressView()
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(isLoading)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
        }
    }
}
#endif
