#if os(iOS)
import AstraStationCore
import SwiftUI

/// One line above the page when the PC was locked in the middle of something
/// (`GET /api/handoff/pending`).
struct HandoffBannerView: View {
    let card: PendingHandoffCard
    let isClaiming: Bool
    let onClaim: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Go on where you left your PC")
                    .font(AstraType.metaStrong)
                    .foregroundStyle(Color.astraText)
                Text(subject)
                    .font(AstraType.meta)
                    .foregroundStyle(Color.astraSoft)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)

            Button(action: onClaim) {
                Text(isClaiming ? "One moment" : "Go on")
                    .font(AstraType.bodyStrong)
                    .foregroundStyle(Color.astraAccent)
                    .frame(minWidth: 64, minHeight: AstraShape.target)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isClaiming)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(AstraType.metaStrong)
                    .foregroundStyle(Color.astraSoft)
                    .frame(width: 44, height: AstraShape.target)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Not now")
        }
        .padding(.leading, 16)
        .padding(.vertical, 4)
        .background(Color.astraCard)
        .overlay(alignment: .bottom) { AstraDivider() }
    }

    private var subject: String {
        if let mission = card.missionTitle, !mission.isEmpty { return mission }
        return card.title
    }
}

/// What was said and done on the PC, to go on from here (`POST /api/handoff` claim and
/// `GET /api/handoff/thread`).
struct HandoffThreadSheetView: View {
    let pendingCard: PendingHandoffCard?
    let claimedTicket: HandoffTicket?
    let pinnedMission: HandoffPinnedMission?
    let turns: [MirroredThreadTurn]
    let isLoading: Bool
    let noticeMessage: String?
    let isPrivacyBlocked: Bool
    let onClaimPending: (PendingHandoffCard) -> Void
    let onRefreshThread: () -> Void
    let onClose: () -> Void

    var body: some View {
        AstraSheet(title: "Go on from the PC", onClose: onClose) {
            if let card = pendingCard {
                AstraCard {
                    AstraHeading(text: card.missionTitle ?? card.title)
                    Text("You left this open on your PC.")
                        .font(AstraType.body)
                        .foregroundStyle(Color.astraSoft)
                    Button(isLoading ? "One moment" : "Go on here") { onClaimPending(card) }
                        .buttonStyle(.astraMain)
                        .disabled(isLoading)
                }
            }
            if isPrivacyBlocked {
                AstraCard {
                    AstraNote(
                        text: "Some of this conversation stays on your PC, so it is not shown here.",
                        tone: .care
                    )
                    if let noticeMessage, !noticeMessage.isEmpty {
                        AstraNote(text: noticeMessage, tone: .plain)
                    }
                }
            } else if let noticeMessage, !noticeMessage.isEmpty {
                AstraCard { AstraNote(text: noticeMessage, tone: .care) }
            }
            if let ticket = claimedTicket, !ticket.summary.isEmpty {
                AstraCard {
                    AstraHeading(text: ticket.missionTitle ?? ticket.title ?? "Where you were")
                    Text(ticket.summary)
                        .font(AstraType.body)
                        .foregroundStyle(Color.astraText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let mission = pinnedMission {
                missionCard(mission)
            }
            threadCard
        }
    }

    private func missionCard(_ mission: HandoffPinnedMission) -> some View {
        let done = mission.steps.filter { $0.state == "done" }.count
        return AstraCard {
            AstraHeading(text: mission.title)
            ProgressView(value: Double(done), total: Double(max(1, mission.steps.count)))
                .tint(Color.astraFill)
                .accessibilityHidden(true)
            Text("\(done) of \(mission.steps.count) steps done")
                .font(AstraType.small)
                .foregroundStyle(Color.astraSoft)
        }
    }

    private var threadCard: some View {
        AstraCard {
            AstraHeading(text: "The last things said")
            if turns.isEmpty {
                Text("Nothing here yet. Sign in on the page, then load it again.")
                    .font(AstraType.body)
                    .foregroundStyle(Color.astraSoft)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ForEach(turns) { turn in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(turn.role == "assistant" ? "Astra" : "You")
                            .font(AstraType.metaStrong)
                            .foregroundStyle(turn.role == "assistant" ? Color.astraAccent : Color.astraSoft)
                        Text(turn.text)
                            .font(AstraType.body)
                            .foregroundStyle(Color.astraText)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            Button(isLoading ? "One moment" : "Load again", action: onRefreshThread)
                .buttonStyle(.astraQuiet)
                .disabled(isLoading)
        }
    }
}
#endif
