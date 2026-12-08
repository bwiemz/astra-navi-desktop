#if os(iOS)
import AstraStationCore
import SwiftUI
import UIKit

/// Compact 1-tap *"Continue with Astra"* handoff banner shown when the PC locks and emits a
/// pending handoff card (`GET /api/handoff/pending` or `handoff-ready` SSE).
public struct HandoffBannerView: View {
    public let card: PendingHandoffCard
    public let isClaiming: Bool
    public let onClaim: () -> Void
    public let onDismiss: () -> Void

    public init(
        card: PendingHandoffCard,
        isClaiming: Bool = false,
        onClaim: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.card = card
        self.isClaiming = isClaiming
        self.onClaim = onClaim
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "iphone.and.arrow.forward")
                .font(.title3)
                .foregroundStyle(.blue)

            VStack(alignment: .leading, spacing: 2) {
                Text(card.title)
                    .font(.caption.bold())
                    .lineLimit(1)
                if let mission = card.missionTitle, !mission.isEmpty {
                    Text(mission)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                } else {
                    Text("PC locked \u{2014} pick up where you left off")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            Button {
                onClaim()
            } label: {
                Text(isClaiming ? "Claiming\u{2026}" : "Continue")
                    .font(.caption.bold())
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(isClaiming)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption.bold())
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss handoff banner")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(Color.blue.opacity(0.35), lineWidth: 1)
        )
        .shadow(radius: 4, y: 2)
    }
}

/// Live mirrored desktop <-> phone thread & claimed handoff summary sheet (`POST /api/handoff`
/// claim + `GET /api/handoff/thread`).
public struct HandoffThreadSheetView: View {
    public let pendingCard: PendingHandoffCard?
    public let claimedTicket: HandoffTicket?
    public let pinnedMission: HandoffPinnedMission?
    public let turns: [MirroredThreadTurn]
    public let isLoading: Bool
    public let noticeMessage: String?
    public let isPrivacyBlocked: Bool
    public let onClaimPending: (PendingHandoffCard) -> Void
    public let onRefreshThread: () -> Void
    public let onClose: () -> Void

    public init(
        pendingCard: PendingHandoffCard? = nil,
        claimedTicket: HandoffTicket? = nil,
        pinnedMission: HandoffPinnedMission? = nil,
        turns: [MirroredThreadTurn] = [],
        isLoading: Bool = false,
        noticeMessage: String? = nil,
        isPrivacyBlocked: Bool = false,
        onClaimPending: @escaping (PendingHandoffCard) -> Void,
        onRefreshThread: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.pendingCard = pendingCard
        self.claimedTicket = claimedTicket
        self.pinnedMission = pinnedMission
        self.turns = turns
        self.isLoading = isLoading
        self.noticeMessage = noticeMessage
        self.isPrivacyBlocked = isPrivacyBlocked
        self.onClaimPending = onClaimPending
        self.onRefreshThread = onRefreshThread
        self.onClose = onClose
    }

    public var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let pendingCard {
                        HandoffBannerView(
                            card: pendingCard,
                            isClaiming: isLoading,
                            onClaim: { onClaimPending(pendingCard) },
                            onDismiss: {}
                        )
                    }

                    if isPrivacyBlocked {
                        Label(
                            noticeMessage ?? "Handoff thread blocked: desktop session contains local-only or tainted context.",
                            systemImage: "hand.raised.fill"
                        )
                        .font(.footnote)
                        .foregroundStyle(.orange)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
                    } else if let noticeMessage, !noticeMessage.isEmpty {
                        Text(noticeMessage)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }

                    if let ticket = claimedTicket {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(ticket.title ?? "Continue with Astra")
                                .font(.headline)
                            if let missionTitle = ticket.missionTitle, !missionTitle.isEmpty {
                                Label(missionTitle, systemImage: "pin.fill")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.blue)
                            }
                            if !ticket.summary.isEmpty {
                                Text(ticket.summary)
                                    .font(.subheadline)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                    }

                    if let pinnedMission {
                        let doneCount = pinnedMission.steps.filter { $0.state == "done" }.count
                        VStack(alignment: .leading, spacing: 4) {
                            Label("Pinned Mission: \(pinnedMission.title)", systemImage: "flag.checkered")
                                .font(.caption.bold())
                            Text("State: \(pinnedMission.state) \u{00B7} \(doneCount)/\(pinnedMission.steps.count) steps done")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.blue.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Mirrored Thread")
                            .font(.subheadline.bold())

                        if turns.isEmpty {
                            Text("No mirrored turns yet. Lock your PC or refresh after signing in to mirror your active thread.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(turns) { turn in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(turn.from)
                                            .font(.caption.bold())
                                        Text("(\(turn.source))")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                        Spacer()
                                        Text(turn.role)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Text(turn.text)
                                        .font(.footnote)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    turn.role == "assistant"
                                        ? Color.cyan.opacity(0.12)
                                        : Color(uiColor: .secondarySystemBackground),
                                    in: RoundedRectangle(cornerRadius: 10)
                                )
                            }
                        }
                    }
                }
                .padding()
            }
            .navigationTitle("Continue with Astra")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button {
                        onRefreshThread()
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
