import XCTest

@testable import AstraStationCore

/// Where a question of hers may be answered from a watch, and when a widget is drawn again.
final class WatchQuestionTests: XCTestCase {
    private func card(command: String, pcOnly: Bool? = nil) -> ApprovalCard {
        ApprovalCard(
            id: "approval-0123456789",
            mission: "Tidy up",
            missionId: "mission-1",
            step: 1,
            steps: 3,
            title: "Move the old photos",
            whereLocation: "Pictures",
            command: command,
            reason: "They fill the disk.",
            askedAt: "2026-01-01T00:00:00.000Z",
            pcOnly: pcOnly
        )
    }

    private func idea(
        command: String,
        attempt: Int = 1,
        pcOnly: Bool = false,
        status: HybridRecoveryStatus = .pending
    ) -> HybridRecoveryProposal {
        HybridRecoveryProposal(
            proposalId: "proposal-1",
            missionId: "mission-1",
            taskId: "task-1",
            stepNumber: 2,
            totalSteps: 3,
            failedStepTitle: "Copy the photos",
            failureReason: "The disk is full.",
            proposedStepTitle: "Move the photos",
            proposedToolName: "shell",
            proposedCommandPreview: command,
            recoveryAttempt: attempt,
            pcOnly: pcOnly,
            status: status
        )
    }

    func testAShortCommandIsAnsweredOnTheWatchAndALongOneIsNot() {
        XCTAssertEqual(WatchQuestion(.approval(card(command: "mv old new"))).place, .here)
        XCTAssertEqual(WatchQuestion(.recovery(idea(command: "mv old new"))).place, .here)

        let room = WatchQuestion.lettersInLine * WatchQuestion.linesOnTwoPages
        XCTAssertTrue(WatchQuestion.fitsOnTwoPages(String(repeating: "a", count: room)))
        let tooLong = String(repeating: "a", count: room + 1)
        XCTAssertEqual(WatchQuestion(.approval(card(command: tooLong))).place, .onThePhone)
        XCTAssertEqual(WatchQuestion(.recovery(idea(command: tooLong))).place, .onThePhone)

        // Empty lines push the end of a command out of sight as well.
        let hidden = "ls" + String(repeating: "\n", count: WatchQuestion.linesOnTwoPages) + "rm -r x"
        XCTAssertEqual(WatchQuestion(.approval(card(command: hidden))).place, .onThePhone)
    }

    func testWhatOnlyThePCMayDecideHasNoAnswerHere() {
        XCTAssertEqual(WatchQuestion(.approval(card(command: "ls", pcOnly: true))).place, .atThePC)
        XCTAssertEqual(WatchQuestion(.recovery(idea(command: "ls", pcOnly: true))).place, .atThePC)
        XCTAssertEqual(WatchQuestion(.recovery(idea(command: "ls", attempt: 3))).place, .nowhere)
    }

    func testACommandThePCMayHaveCutIsAnsweredThere() async {
        let cut = idea(command: String(repeating: "a", count: HybridRecoveryProposal.previewLimit))
        XCTAssertTrue(cut.mayBeCutShort)
        XCTAssertFalse(idea(command: String(repeating: "a", count: 499)).mayBeCutShort)
        XCTAssertEqual(WatchQuestion(.recovery(cut)).place, .wholeAtThePC)
        // What only the PC may decide says so, however long it is.
        let secret = idea(command: cut.proposedCommandPreview, pcOnly: true)
        XCTAssertEqual(WatchQuestion(.recovery(secret)).place, .atThePC)

        // Refused before anything is sent: this store has nothing to send with.
        let store = StationCredentialStore(secrets: NothingKept())
        let answer = await WatchApprovalClient().decideRecovery(proposal: cut, allow: true, using: store)
        guard case .failure(.pcOnlyApproval) = answer else {
            return XCTFail("a command that may be cut short was allowed")
        }
    }

    func testOnlyWhatIsStillOpenIsAsked() {
        let state = CompanionState(
            pendingApprovals: [card(command: "ls")],
            recoveryProposals: [idea(command: "ls", status: .approved)]
        )
        XCTAssertEqual(WatchQuestion.all(in: state).map(\.id), ["approval:approval-0123456789"])
        XCTAssertEqual(WatchQuestion.all(in: nil), [])
    }

    func testTheSameNewsAgainIsNotNews() {
        let first = CompanionWidgetSnapshot(mood: .happy, displayStatus: .ready, updatedAt: Date(timeIntervalSince1970: 0))
        let later = first.at(Date(timeIntervalSince1970: 60))
        XCTAssertNotEqual(first, later)
        XCTAssertFalse(later.isNews(after: first))
        let changed = CompanionWidgetSnapshot(mood: .happy, displayStatus: .ready, pendingApprovalsCount: 1)
        XCTAssertTrue(changed.isNews(after: first))
    }
}

private struct NothingKept: SecretStore {
    func read(_ name: String) -> String? { nil }
    func write(_ value: String, for name: String) -> Bool { false }
    func remove(_ name: String) -> Bool { false }
}
