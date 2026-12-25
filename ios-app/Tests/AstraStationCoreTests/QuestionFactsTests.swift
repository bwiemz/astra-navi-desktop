import XCTest

@testable import AstraStationCore

/// What the PC has checked about a question, as it is read from its card and shown before a yes.
final class QuestionFactsTests: XCTestCase {
    private static let facts: [String: Any] = [
        "title": "Delete 1 file?",
        "herWords": "Tidy up",
        "touches": ["text": "\"a.jpg\" in your own folder", "places": ["Photos"], "count": 1] as [String: Any],
        "undo": ["answer": "no", "tone": "final", "text": "No, it is gone for good"],
        "sent": ["answer": "no", "tone": "ok", "text": "No, nothing leaves this PC", "hosts": [String]()] as [String: Any],
        "exact": ["kind": "command", "label": "Exactly what will run", "text": "rm a.jpg"],
        "pcOnly": false,
        "warnings": ["It deletes without asking again."],
        "reasons": ["It deletes files."],
    ]

    private func changed(_ key: String, _ value: Any?) -> [String: Any] {
        var facts = Self.facts
        facts[key] = value
        return facts
    }

    private func approval(_ facts: Any?, command: String = "rm a.jpg") throws -> ApprovalCard {
        var card: [String: Any] = [
            "id": "approval-0123456789", "mission": "Tidy up", "missionId": "m", "step": 1, "steps": 3,
            "title": "Tidy up", "where": "this PC", "command": command, "reason": "It deletes files",
            "askedAt": "2026-01-01T00:00:00.000Z",
        ]
        card["facts"] = facts
        return try JSONDecoder().decode(ApprovalCard.self, from: JSONSerialization.data(withJSONObject: card))
    }

    private func recovery(_ facts: Any?) throws -> HybridRecoveryProposal {
        var proposal: [String: Any] = [
            "proposalId": "p", "missionId": "m", "taskId": "t", "stepNumber": 2, "totalSteps": 3,
            "failedStepTitle": "Copy", "failureReason": "The disk is full.", "proposedStepTitle": "Delete one",
            "proposedToolName": "shell", "proposedCommandPreview": "rm a.jpg", "recoveryAttempt": 1,
            "createdAt": "2026-01-01T00:00:00.000Z",
        ]
        proposal["facts"] = facts
        return try JSONDecoder().decode(
            HybridRecoveryProposal.self, from: JSONSerialization.data(withJSONObject: proposal)
        )
    }

    func testTheThreeAnswersComeWithBothKindsOfQuestion() throws {
        let card = try approval(Self.facts)
        let read = try XCTUnwrap(card.facts)
        XCTAssertEqual(read, try recovery(Self.facts).facts)
        XCTAssertEqual(read.touches.text, "\"a.jpg\" in your own folder")
        XCTAssertEqual(read.undo.text, "No, it is gone for good")
        XCTAssertEqual(read.undo.tone, .final)
        XCTAssertEqual(read.sent.tone, .ok)
        XCTAssertEqual(read.warnings, ["It deletes without asking again."])
        XCTAssertFalse(card.effectivePcOnly)

        let question = WatchQuestion(.approval(card))
        XCTAssertEqual(question.title, "Delete 1 file?")
        XCTAssertEqual(question.why, "It deletes files.")
        XCTAssertEqual(question.command, "rm a.jpg")
        XCTAssertEqual(question.place, .here)
        // The iPhone hands the card on to the watch.
        XCTAssertEqual(try JSONDecoder().decode(ApprovalCard.self, from: JSONEncoder().encode(card)), card)
    }

    func testAPCThatSendsNoneIsAnsweredAsBefore() throws {
        let card = try approval(nil)
        XCTAssertNil(card.facts)
        let question = WatchQuestion(.approval(card))
        XCTAssertEqual(question.title, "Tidy up")
        XCTAssertEqual(question.why, "It deletes files")
        XCTAssertEqual(question.place, .here)
        XCTAssertNil(try recovery(nil).facts)
        XCTAssertNil(try approval(NSNull()).facts)
    }

    func testHalfOfTheFactsAreNoneAndNeverLoseTheQuestion() throws {
        for broken: Any in [
            "text", 7, [String: Any](), changed("undo", nil), changed("sent", ["text": "  "]), changed("touches", "all"),
        ] {
            XCTAssertNil(try approval(broken).facts)
            XCTAssertNil(try recovery(broken).facts)
        }
        // An answer nobody marked is drawn as the worse one, not as a yes.
        XCTAssertEqual(try approval(changed("undo", ["text": "Perhaps", "tone": "new"])).facts?.undo.tone, .care)
    }

    func testWhatTheFactsLeaveToThePCHasNoAnswerHere() throws {
        // Also where the rest of them can't be read.
        for facts in [changed("pcOnly", true), ["pcOnly": true]] {
            let card = try approval(facts)
            XCTAssertTrue(card.effectivePcOnly)
            XCTAssertEqual(WatchQuestion(.approval(card)).place, .atThePC)
            let proposal = try recovery(facts)
            XCTAssertTrue(proposal.effectivePcOnly)
            XCTAssertEqual(WatchQuestion(.recovery(proposal)).place, .atThePC)
        }
        var said = changed("pcOnly", true)
        said["pcOnlyReason"] = "Only at the PC."
        XCTAssertEqual(try approval(said).facts?.pcOnlyReason, "Only at the PC.")
    }

    func testMoreThanCanBeReadOnAWristIsReadOnThePhone() throws {
        let long = changed("touches", ["text": String(repeating: "a", count: 5_000)])
        let question = WatchQuestion(.approval(try approval(long)))
        XCTAssertEqual(question.place, .onThePhone)
        XCTAssertEqual(question.shown(question.facts?.touches.text ?? "").count, 160)
        let exact = changed("exact", ["kind": "command", "text": String(repeating: "a", count: 300)])
        XCTAssertEqual(WatchQuestion(.approval(try approval(exact))).place, .onThePhone)
    }

    func testTextFromOutsideStaysOneLineAndHidesNothing() throws {
        let odd = "one\u{202E}two\nCan it be undone? Yes\u{2028}\u{200B}\u{3164}end" + String(repeating: "x", count: 6_000)
        let read = try XCTUnwrap(try approval(changed("touches", ["text": odd])).facts)
        XCTAssertTrue(read.touches.text.hasPrefix("one<U+202E>two Can it be undone? Yes <U+200B><U+3164>end"))
        XCTAssertLessThanOrEqual(read.touches.text.count, 5_000)
        XCTAssertEqual(QuestionFacts.written("a\u{00A0}b\tc\nd\u{FE0F}", breaks: true), "a<U+00A0>b\tc\nd<U+FE0F>")
    }
}
