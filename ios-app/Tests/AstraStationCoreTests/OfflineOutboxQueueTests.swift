import Foundation
import XCTest
@testable import AstraStationCore

/// The outbox, answered by a stub in place of the Station: what it sends, and what it keeps
/// or drops for each kind of answer.
final class OfflineOutboxQueueTests: XCTestCase {
    private var files: [URL] = []

    override func tearDown() {
        for file in files { removeQueueFile(file) }
        files = []
        StationStub.play([])
        super.tearDown()
    }

    private func newQueue() -> OfflineOutboxQueue {
        let file = temporaryQueueFile()
        files.append(file)
        return OfflineOutboxQueue(fileURL: file)
    }

    private func queueSaying(_ texts: [String]) async -> OfflineOutboxQueue {
        let queue = newQueue()
        for text in texts {
            _ = await queue.enqueue(text)
        }
        return queue
    }

    private func json(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    // MARK: - the rule

    /// iOS starts the app for the watch while the phone is locked, and the same process goes on
    /// once it is unlocked. A folder stands in for the file that can't be read.
    func testWhatCouldNotBeReadWhileTheDeviceWasLockedIsNotLost() async throws {
        let file = temporaryQueueFile()
        defer { removeQueueFile(file) }
        _ = await OfflineOutboxQueue(fileURL: file).enqueue("Before.")
        let kept = try Data(contentsOf: file)
        let manager = FileManager.default
        func lock() throws {
            try? manager.removeItem(at: file)
            try manager.createDirectory(at: file, withIntermediateDirectories: true)
        }
        func unlock() throws {
            try manager.removeItem(at: file)
            try kept.write(to: file)
        }

        try lock()
        let queue = OfflineOutboxQueue(fileURL: file)
        let unread = await queue.list()
        XCTAssertTrue(unread.isEmpty)
        _ = await queue.enqueue("Meanwhile.")
        try unlock()
        let all = await queue.list().map(\.text)
        XCTAssertEqual(all, ["Before.", "Meanwhile."])
        let nextStart = await OfflineOutboxQueue(fileURL: file).list().map(\.text)
        XCTAssertEqual(nextStart, ["Before.", "Meanwhile."])

        // The pairing ends meanwhile: nothing of it comes back.
        try lock()
        let ended = OfflineOutboxQueue(fileURL: file)
        await ended.removeAll()
        XCTAssertFalse(manager.fileExists(atPath: file.path))
        try kept.write(to: file)
        let left = await ended.list()
        XCTAssertTrue(left.isEmpty)
    }

    func testEveryAnswerMeansWhatTheSharedFixtureSaysItMeans() throws {
        let fixture = try ProtocolFixture.load()
        XCTAssertGreaterThanOrEqual(fixture.rows.count, 20)
        let meanings: [String: OfflineOutboxQueue.Answer] = [
            "sent": .sent,
            "later": .later,
            "refused": .refused,
        ]
        for row in fixture.rows {
            let expected = try XCTUnwrap(meanings[row.meaning], "unknown meaning \(row.meaning)")
            XCTAssertEqual(
                OfflineOutboxQueue.answer(forStatus: row.status, need: row.need),
                expected,
                "HTTP \(row.status), need: \(row.need ?? "none")"
            )
        }
    }

    // MARK: - the fixture's scenarios

    func testEveryScenarioInTheSharedFixture() async throws {
        let fixture = try ProtocolFixture.load()
        XCTAssertGreaterThanOrEqual(fixture.scenarios.count, 8)
        for scenario in fixture.scenarios {
            try await play(scenario, from: fixture)
        }
    }

    private func play(_ scenario: ProtocolFixture.Scenario, from fixture: ProtocolFixture) async throws {
        let name = scenario.name
        let queue = newQueue()
        for item in scenario.queue {
            let queued = await queue.enqueue(
                item.text,
                kind: item.kind,
                id: item.id,
                commandName: item.commandName,
                commandArgs: item.commandArgs
            )
            XCTAssertNotNil(queued, name)
        }
        let source = StubSource(
            current: try fixture.credentials(session: "{session}"),
            renewed: try scenario.renewal.map { try fixture.credentials(session: $0) }
        )
        let pins = PinLog()
        StationStub.play(
            scenario.exchanges.map { StationStub.Answer.http(status: $0.status, body: $0.answer) }
        )

        let result = await queue.flush(using: source, transport: .stubbed(log: pins))

        // What it asked of the Station: exactly the requests written in the fixture, in order.
        let seen = StationStub.requests()
        XCTAssertEqual(seen.count, scenario.exchanges.count, "\(name): number of requests")
        XCTAssertEqual(StationStub.unplayed(), 0, "\(name): answers nobody asked for")
        let station = try XCTUnwrap(URL(string: fixture.address))
        for (index, pair) in zip(seen, scenario.exchanges).enumerated() {
            let (made, expected) = pair
            let which = "\(name), request \(index + 1)"
            XCTAssertEqual(made.request.httpMethod, expected.method, which)
            XCTAssertEqual(made.request.url?.scheme, "https", which)
            XCTAssertEqual(made.request.url?.host, station.host, which)
            XCTAssertEqual(made.request.url?.port, station.port, which)
            XCTAssertEqual(made.request.url?.path, expected.path, which)
            XCTAssertNil(made.request.url?.query, which)
            for (header, value) in expected.headers {
                XCTAssertEqual(
                    made.request.value(forHTTPHeaderField: header),
                    fixture.filled(value),
                    "\(which), \(header)"
                )
            }
            XCTAssertNil(made.request.value(forHTTPHeaderField: "Cookie"), which)
            XCTAssertEqual(jsonObject(made.body), expected.body, which)
        }
        // Every one of them through a session pinned to the paired certificate.
        if !scenario.exchanges.isEmpty {
            XCTAssertEqual(pins.all().map(\.hex), [fixture.certificateSha256], name)
        }

        // What came of it.
        XCTAssertEqual(result.sent, scenario.sent, "\(name): sent")
        XCTAssertEqual(
            result.refused.map {
                ProtocolFixture.Refused(text: $0.item.text, status: $0.status, reason: $0.reason)
            },
            scenario.refused,
            "\(name): refused"
        )
        XCTAssertEqual(result.heldBack, scenario.heldBack, "\(name): held back")
        let left = await queue.list().map(\.text)
        XCTAssertEqual(left, scenario.left, "\(name): left in the queue")
        let asked = await source.askedToRenew
        XCTAssertEqual(asked, scenario.askedToSignInAgain, "\(name): asked to sign in again")
    }

    // MARK: - nothing to send with

    func testNothingIsSentFromAPhoneThatIsNotPaired() async throws {
        let queue = await queueSaying(["Water the plants."])
        let pins = PinLog()
        StationStub.play([.http(status: 202, body: try json(["ok": true]))])

        let result = await queue.flush(using: StubSource(current: nil), transport: .stubbed(log: pins))

        XCTAssertEqual(result.sent, 0)
        XCTAssertEqual(result.heldBack, OfflineOutboxQueue.notPairedNotice)
        XCTAssertTrue(StationStub.requests().isEmpty)
        // Not even a session was made: there is no pin to make one for.
        XCTAssertTrue(pins.all().isEmpty)
        let left = await queue.list().map(\.text)
        XCTAssertEqual(left, ["Water the plants."])
    }

    func testNothingIsSentBeforeAnyoneHasSignedIn() async throws {
        let fixture = try ProtocolFixture.load()
        let queue = await queueSaying(["Water the plants."])
        let pins = PinLog()
        let source = StubSource(current: try fixture.credentials(session: nil))
        StationStub.play([.http(status: 202, body: try json(["ok": true]))])

        let result = await queue.flush(using: source, transport: .stubbed(log: pins))

        XCTAssertEqual(result.sent, 0)
        XCTAssertEqual(result.heldBack, OfflineOutboxQueue.signInNotice)
        XCTAssertEqual(result.notice, "Still queued: \(OfflineOutboxQueue.signInNotice)")
        XCTAssertTrue(StationStub.requests().isEmpty)
        XCTAssertTrue(pins.all().isEmpty)
        let asked = await source.askedToRenew
        XCTAssertEqual(asked, 0)
        let left = await queue.list().map(\.text)
        XCTAssertEqual(left, ["Water the plants."])
    }

    func testAnEmptyQueueAsksNothingOfAnyone() async throws {
        let fixture = try ProtocolFixture.load()
        let source = StubSource(current: try fixture.credentials(session: "{session}"))
        let result = await newQueue().flush(using: source, transport: .stubbed())
        XCTAssertEqual(result, OfflineOutboxQueue.FlushResult())
        XCTAssertNil(result.notice)
        XCTAssertTrue(StationStub.requests().isEmpty)
    }

    func testNothingMeantForOnePCIsLeftForTheNext() async throws {
        let file = temporaryQueueFile()
        files.append(file)
        let queue = OfflineOutboxQueue(fileURL: file)
        _ = await queue.enqueue("For the first PC only.")
        _ = await queue.enqueueApproval(id: "approval-0123456789", allow: true)
        _ = await queue.enqueueOfflineTurn(
            OfflineTurnPayload(id: "turn-1", said: "Hello", reply: "Hi", at: "2026-01-01T00:00:00.000Z")
        )
        let before = await queue.list().count
        XCTAssertEqual(before, 3)

        await queue.removeAll()
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)
        // Also not in the file the next start reads.
        let nextStart = await OfflineOutboxQueue(fileURL: file).list()
        XCTAssertTrue(nextStart.isEmpty)
    }

    // MARK: - answers a real Station was not made to give in the desktop test

    func testNoAnswerAtAllKeepsEverything() async throws {
        let fixture = try ProtocolFixture.load()
        // Out of range, the PC off, or a certificate that is not the pinned one (which the
        // delegate cancels): all reach the outbox as a failed request.
        for code in [URLError.Code.cannotConnectToHost, .timedOut, .cancelled, .serverCertificateUntrusted] {
            let queue = await queueSaying(["first", "second"])
            let source = StubSource(current: try fixture.credentials(session: "{session}"))
            StationStub.play([.failure(code)])

            let result = await queue.flush(using: source, transport: .stubbed())

            XCTAssertEqual(result, OfflineOutboxQueue.FlushResult(), "\(code)")
            XCTAssertEqual(StationStub.requests().count, 1, "\(code)")
            let left = await queue.list().map(\.text)
            XCTAssertEqual(left, ["first", "second"], "\(code)")
        }
    }

    func testAFaultThatMayPassKeepsTheItemAndStops() async throws {
        let fixture = try ProtocolFixture.load()
        for status in [408, 429, 500, 502, 503, 504] {
            let queue = await queueSaying(["first", "second"])
            let source = StubSource(current: try fixture.credentials(session: "{session}"))
            StationStub.play([
                .http(status: status, body: try json(["error": "Not now."])),
                .http(status: 202, body: try json(["ok": true])),
            ])

            let result = await queue.flush(using: source, transport: .stubbed())

            XCTAssertEqual(result.sent, 0, "HTTP \(status)")
            XCTAssertTrue(result.refused.isEmpty, "HTTP \(status)")
            XCTAssertNil(result.heldBack, "HTTP \(status)")
            XCTAssertEqual(StationStub.requests().count, 1, "HTTP \(status)")
            let left = await queue.list().map(\.text)
            XCTAssertEqual(left, ["first", "second"], "HTTP \(status)")
        }
    }

    func testARefusalForGoodDropsOnlyThatItem() async throws {
        let fixture = try ProtocolFixture.load()
        // A plain 403 (no `need`) is about the item, as are the other 4xx and 501.
        for status in [400, 403, 404, 409, 413, 422, 501] {
            let queue = await queueSaying(["first", "second"])
            let source = StubSource(current: try fixture.credentials(session: "{session}"))
            StationStub.play([
                .http(status: status, body: try json(["error": "Not that one."])),
                .http(status: 202, body: try json(["ok": true])),
            ])

            let result = await queue.flush(using: source, transport: .stubbed())

            XCTAssertEqual(result.sent, 1, "HTTP \(status)")
            XCTAssertEqual(result.refused.map(\.item.text), ["first"], "HTTP \(status)")
            XCTAssertEqual(result.refused.map(\.status), [status], "HTTP \(status)")
            XCTAssertEqual(result.refused.map(\.reason), ["Not that one."], "HTTP \(status)")
            XCTAssertNil(result.heldBack, "HTTP \(status)")
            XCTAssertEqual(
                result.notice,
                "Not sent: \u{201C}first\u{201D}. Not that one.",
                "HTTP \(status)"
            )
            XCTAssertEqual(StationStub.requests().count, 2, "HTTP \(status)")
            let left = await queue.list()
            XCTAssertTrue(left.isEmpty, "HTTP \(status)")
            let asked = await source.askedToRenew
            XCTAssertEqual(asked, 0, "HTTP \(status)")
        }
    }

    func testARefusalWithoutWordsOfItsOwnStillSaysWhy() async throws {
        let fixture = try ProtocolFixture.load()
        let queue = await queueSaying(["first"])
        let source = StubSource(current: try fixture.credentials(session: "{session}"))
        StationStub.play([.http(status: 404, body: Data("not json".utf8))])

        let result = await queue.flush(using: source, transport: .stubbed())

        XCTAssertEqual(result.refused.count, 1)
        XCTAssertTrue(result.refused.first?.reason.contains("HTTP 404") ?? false)
    }

    // MARK: - signing in again

    func testASignInThatYieldsNothingNewIsNotTriedAgain() async throws {
        let fixture = try ProtocolFixture.load()
        let current = try fixture.credentials(session: "{session}")
        let elsewhere = try XCTUnwrap(
            StationCredentials(
                address: try XCTUnwrap(StationAddress("https://127.0.0.1:47822/")),
                pin: current.pin,
                deviceToken: current.deviceToken,
                session: fixture.newerSession
            )
        )
        let underAnotherPin = try XCTUnwrap(
            StationCredentials(
                address: current.address,
                pin: try XCTUnwrap(StationPin(fixture.anotherSha256)),
                deviceToken: current.deviceToken,
                session: fixture.newerSession
            )
        )
        // The same session again, no session, another address, another certificate: none is
        // a newer sign-in at the Station this flush is pinned to.
        let useless: [StationCredentials] = [
            current,
            try fixture.credentials(session: nil),
            elsewhere,
            underAnotherPin,
        ]
        for renewed in useless {
            let queue = await queueSaying(["first", "second"])
            let source = StubSource(current: current, renewed: renewed)
            let pins = PinLog()
            StationStub.play([
                .http(status: 401, body: try json(["error": "Sign in first.", "need": "sign-in"])),
                .http(status: 202, body: try json(["ok": true])),
            ])

            let result = await queue.flush(using: source, transport: .stubbed(log: pins))

            XCTAssertEqual(result.sent, 0)
            XCTAssertEqual(result.heldBack, "Sign in first.")
            XCTAssertEqual(StationStub.requests().count, 1)
            XCTAssertEqual(pins.all().map(\.hex), [fixture.certificateSha256])
            let asked = await source.askedToRenew
            XCTAssertEqual(asked, 1)
            let left = await queue.list().map(\.text)
            XCTAssertEqual(left, ["first", "second"])
        }
    }

    // MARK: - the queue itself

    func testACommandNameOfOnlySpacesIsNoName() async throws {
        let fixture = try ProtocolFixture.load()
        let queue = newQueue()
        let queued = await queue.enqueue("status", kind: .command, commandName: "  \n")
        let item = try unwrapped(queued)
        XCTAssertNil(item.commandName)
        let named = await queue.enqueue("status", kind: .command, commandName: " export_render ")
        XCTAssertEqual(named?.commandName, "export_render")

        // So the text is sent as the command, never an empty name.
        let request = try unwrapped(
            StationRequests.request(sending: item, with: try fixture.credentials(session: "{session}"))
        )
        let body = try unwrapped(request.httpBody)
        XCTAssertEqual(
            jsonObject(body),
            (["command": "status", "args": ["text": "status"]] as [String: Any]) as NSDictionary
        )
    }

    func testWhatIsKeptIsStillThereAfterTheAppIsClosed() async throws {
        let fixture = try ProtocolFixture.load()
        let file = temporaryQueueFile()
        files.append(file)
        let queue = OfflineOutboxQueue(fileURL: file)
        for text in ["first", "second", "third"] {
            _ = await queue.enqueue(text)
        }
        let source = StubSource(current: try fixture.credentials(session: "{session}"))
        StationStub.play([
            .http(status: 202, body: try json(["ok": true])),
            .http(status: 503, body: try json(["error": "Not now."])),
        ])
        let result = await queue.flush(using: source, transport: .stubbed())
        XCTAssertEqual(result.sent, 1)

        let reopened = OfflineOutboxQueue(fileURL: file)
        let left = await reopened.list().map(\.text)
        XCTAssertEqual(left, ["second", "third"])
    }

    func testASecondFlushStartedMeanwhileSendsNothingSoNothingIsSentTwice() async throws {
        let fixture = try ProtocolFixture.load()
        let queue = await queueSaying(["first", "second"])
        let gate = GatedSource(credentials: try fixture.credentials(session: "{session}"))
        StationStub.play([
            .http(status: 202, body: try json(["ok": true])),
            .http(status: 202, body: try json(["ok": true])),
            .http(status: 202, body: try json(["ok": true])),
            .http(status: 202, body: try json(["ok": true])),
        ])

        async let first = queue.flush(using: gate, transport: .stubbed())
        // Wait until the first flush is under way and held at the gate.
        var waited = 0
        while await gate.asked == 0, waited < 2000 {
            try await Task.sleep(nanoseconds: 1_000_000)
            waited += 1
        }
        let askedBefore = await gate.asked
        XCTAssertEqual(askedBefore, 1, "the first flush never started")

        let second = await queue.flush(using: gate, transport: .stubbed())
        XCTAssertEqual(second, OfflineOutboxQueue.FlushResult())
        let askedAfter = await gate.asked
        XCTAssertEqual(askedAfter, 1, "the second flush asked for credentials")
        XCTAssertTrue(StationStub.requests().isEmpty)

        await gate.open()
        let done = await first
        XCTAssertEqual(done.sent, 2)
        XCTAssertEqual(StationStub.requests().count, 2)
        let bodies = StationStub.requests().map { jsonObject($0.body) }
        XCTAssertEqual(bodies.map { $0?["text"] as? String }, ["first", "second"])
    }
}

/// A source that holds everyone asking for credentials until it is opened.
actor GatedSource: StationSessionSource {
    private let held: StationCredentials
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private(set) var asked = 0

    init(credentials: StationCredentials) {
        held = credentials
    }

    func credentials() async -> StationCredentials? {
        asked += 1
        if !isOpen {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                // Opened meanwhile: nobody is left to let this one through.
                if isOpen { continuation.resume() } else { waiting.append(continuation) }
            }
        }
        return held
    }

    func renew(after rejected: StationCredentials) -> StationCredentials? {
        nil
    }

    func open() {
        isOpen = true
        for continuation in waiting {
            continuation.resume()
        }
        waiting = []
    }
}
