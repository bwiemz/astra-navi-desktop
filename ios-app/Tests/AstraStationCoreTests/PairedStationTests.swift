import Foundation
import XCTest
@testable import AstraStationCore

/// What is said, answered or approved for one PC never reaches another, also when the pairing
/// changes while it is on its way: on the phone, on the watch, and between the two.
final class PairedStationTests: XCTestCase {
    private var files: [URL] = []

    override func tearDown() {
        for file in files { removeQueueFile(file) }
        files = []
        StationStub.play([])
        super.tearDown()
    }

    private func newFile() -> URL {
        let file = temporaryQueueFile()
        files.append(file)
        return file
    }

    /// The message ids that went out, wherever each request carries its own.
    private func sentIds() -> [String?] {
        StationStub.requests().map {
            $0.request.value(forHTTPHeaderField: "X-Message-Id") ?? jsonObject($0.body)?["id"] as? String
        }
    }

    /// Two PCs, and a store paired with the first, where somebody is signed in.
    private struct Setup {
        let fixture: ProtocolFixture
        let store: StationCredentialStore
        let firstPin: StationPin
        let secondPin: StationPin
        let secondAddress: StationAddress
        let secondToken = String(repeating: "o", count: 43)

        init(backoff: Backoff = Backoff(delays: [0], sleep: { _ in })) async throws {
            fixture = try ProtocolFixture.load()
            store = StationCredentialStore(secrets: InMemorySecretStore(), backoff: backoff)
            firstPin = try XCTUnwrap(StationPin(fixture.certificateSha256))
            secondPin = try XCTUnwrap(StationPin(fixture.anotherSha256))
            secondAddress = try XCTUnwrap(StationAddress("https://192.168.1.77:47821/"))
            await pairFirst()
        }

        func pairFirst() async {
            await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
            await store.take(StationPageBridge.HandOver(session: fixture.session, deviceToken: fixture.deviceToken))
        }

        func pairSecond() async {
            _ = await store.adopt(address: secondAddress, pin: secondPin, deviceToken: secondToken)
            await store.take(StationPageBridge.HandOver(session: fixture.newerSession, deviceToken: secondToken))
        }
    }

    private let approvalId = "approvalCardId_0000012345"
    private let turn = OfflineTurnPayload(id: "turn-1", said: "Hello", reply: "Hi", at: "2026-01-01T00:00:00.000Z")

    // MARK: - one pairing

    func testAPairingGivesItsOwnPCAsLongAsItLasts() async throws {
        let setup = try await Setup()
        let first = await setup.store.paired
        XCTAssertEqual(first.pin, setup.firstPin)
        let itsOwn = await first.credentials()
        XCTAssertEqual(itsOwn?.pin, setup.firstPin)
        XCTAssertEqual(itsOwn?.session, setup.fixture.session)

        // Signing in anew and another address of the same PC are the same pairing.
        await setup.store.setStation(address: "https://10.0.0.7:47821/", pinHex: setup.fixture.certificateSha256)
        await first.take(StationPageBridge.HandOver(
            session: setup.fixture.newerSession, deviceToken: setup.fixture.deviceToken
        ))
        let stillIts = await first.credentials()
        XCTAssertEqual(stillIts?.session, setup.fixture.newerSession)
        let goesOn = await first.isCurrent
        XCTAssertTrue(goesOn)

        await setup.pairSecond()
        let isCurrent = await first.isCurrent
        let nothing = await first.credentials()
        XCTAssertFalse(isCurrent)
        XCTAssertNil(nothing)
        // What the first PC still says signs nobody in at the second.
        await first.take(StationPageBridge.HandOver(session: setup.fixture.session, deviceToken: setup.secondToken))
        let second = await setup.store.paired
        let ofSecond = await second.credentials()
        XCTAssertEqual(ofSecond?.pin, setup.secondPin)
        XCTAssertEqual(ofSecond?.session, setup.fixture.newerSession)
        XCTAssertTrue(second.isLater(than: first))
        XCTAssertFalse(first.isLater(than: second))
        XCTAssertFalse(second.isLater(than: second))
    }

    func testAPairingThatWasForgottenDoesNotComeBackWithTheSamePC() async throws {
        let setup = try await Setup()
        let before = await setup.store.paired
        await setup.store.forget()
        let forgotten = await before.credentials()
        XCTAssertNil(forgotten)
        await setup.pairFirst()
        let isCurrent = await before.isCurrent
        let nothing = await before.credentials()
        XCTAssertFalse(isCurrent)
        XCTAssertNil(nothing)
        let anew = await setup.store.paired.credentials()
        XCTAssertEqual(anew?.pin, setup.firstPin)
    }

    func testASignInThatIsWaitedForIsNotTheNextPCs() async throws {
        let whileWaiting = Happening()
        let setup = try await Setup(backoff: Backoff(delays: [0.5, 1], sleep: { _ in await whileWaiting.happen() }))
        let first = await setup.store.paired
        let refused = try unwrapped(await first.credentials())
        await whileWaiting.set { await setup.pairSecond() }
        let renewed = await first.renew(after: refused)
        XCTAssertNil(renewed)
        // The same wait does yield the newer sign-in at the same PC.
        let second = await setup.store.paired
        let refusedToo = try unwrapped(await second.credentials())
        await whileWaiting.set {
            await setup.store.take(
                StationPageBridge.HandOver(session: setup.fixture.session, deviceToken: setup.secondToken)
            )
        }
        let fresh = await second.renew(after: refusedToo)
        XCTAssertEqual(fresh?.session, setup.fixture.session)
        XCTAssertEqual(fresh?.pin, setup.secondPin)
    }

    // MARK: - the queue

    func testWhatIsKeptWaitsForThePCItWasSaidTo() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired

        let said = await queue.enqueue("For the first PC.", for: first)
        let answered = await queue.enqueueApproval(id: approvalId, allow: true, title: "Its step", for: first)
        let talked = await queue.enqueueOfflineTurn(turn, for: first)
        for item in [said, answered, talked] {
            XCTAssertEqual(item?.station, setup.firstPin.hex)
        }
        let waiting = await queue.list()
        XCTAssertEqual(waiting, [said, answered, talked].compactMap { $0 })

        StationStub.play([
            .http(status: 200, body: Data("{\"ok\":true,\"syncedTurnIds\":[\"turn-1\"]}".utf8)),
            .http(status: 202, body: Data("{\"ok\":true}".utf8)),
            .http(status: 200, body: Data("{\"ok\":true}".utf8)),
        ])
        _ = await WatchApprovalClient().flushOfflineTurns(from: queue, using: first, transport: .stubbed())
        let result = await queue.flush(using: first, transport: .stubbed())
        XCTAssertEqual(result.sent, 2)
        let paths = StationStub.requests().map { $0.request.url?.path }
        XCTAssertEqual(paths, ["/api/sync/offline-turns", "/say", "/api/companion/approve"])
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)
    }

    func testNothingIsKeptForAPairingThatIsOver() async throws {
        let setup = try await Setup()
        let file = newFile()
        let queue = OfflineOutboxQueue(fileURL: file)
        let first = await setup.store.paired
        // The end of the pairing empties the queue, and the answer that never came is kept after.
        await setup.pairSecond()
        await queue.removeAll()

        let said = await queue.enqueue("For the first PC.", for: first)
        let answered = await queue.enqueueApproval(id: approvalId, allow: true, title: "Its step", for: first)
        let talked = await queue.enqueueOfflineTurn(turn, for: first)
        XCTAssertNil(said)
        XCTAssertNil(answered)
        XCTAssertNil(talked)
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)
        let nextStart = await OfflineOutboxQueue(fileURL: file).list()
        XCTAssertTrue(nextStart.isEmpty)
    }

    func testWhatMissedTheEndOfAPairingIsDroppedAndNeverSentToTheNextPC() async throws {
        let setup = try await Setup()
        let file = newFile()
        let queue = OfflineOutboxQueue(fileURL: file)
        let first = await setup.store.paired
        _ = await queue.enqueue("For the first PC.", for: first)
        _ = await queue.enqueueOfflineTurn(turn, for: first)
        // Said before any PC was paired: it waits for whichever comes.
        _ = await queue.enqueue("For anyone.")
        await setup.pairSecond()

        StationStub.play([.http(status: 202, body: Data("{\"ok\":true}".utf8))])
        let second = await setup.store.paired
        let synced = await WatchApprovalClient().flushOfflineTurns(from: queue, using: second, transport: .stubbed())
        XCTAssertEqual(synced, .empty)
        let result = await queue.flush(using: second, transport: .stubbed())
        XCTAssertEqual(result.sent, 1)
        XCTAssertEqual(StationStub.requests().map { jsonObject($0.body)?["text"] as? String }, ["For anyone."])
        let nextStart = await OfflineOutboxQueue(fileURL: file).list()
        XCTAssertTrue(nextStart.isEmpty)
    }

    func testItIsToldWhatBecameOfTheseWordsAndNotOfOthers() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired
        let accepted = StationStub.Answer.http(status: 202, body: Data("{\"ok\":true}".utf8))
        let tooLong = StationStub.Answer.http(status: 400, body: Data("{\"error\":\"Too long.\"}".utf8))

        let nothing = await queue.tell("  ", for: first, transport: .stubbed())
        XCTAssertNil(nothing)

        StationStub.play([.failure(.timedOut)])
        let kept = await queue.tell("One.", for: first, transport: .stubbed())
        XCTAssertEqual(kept?.fate, .waits)
        let note = await queue.tell("Two.", sending: false, for: first, transport: .stubbed())
        XCTAssertEqual(note?.fate, .waits)
        XCTAssertEqual(StationStub.requests().count, 1)

        // An older one gets through and this one does not, and the other way round.
        StationStub.play([accepted, accepted, .failure(.timedOut)])
        let behind = await queue.tell("Three.", for: first, transport: .stubbed())
        XCTAssertEqual(behind?.fate, .waits)
        XCTAssertEqual(behind?.flushed.sent, 2)
        StationStub.play([tooLong, accepted])
        let sent = await queue.tell("Four.", for: first, transport: .stubbed())
        XCTAssertEqual(sent?.fate, .sent)
        XCTAssertEqual(sent?.flushed.refused.map(\.item.text), ["Three."])
        StationStub.play([tooLong])
        let refused = await queue.tell("Five.", for: first, transport: .stubbed())
        XCTAssertEqual(refused?.fate, .refused)
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)
    }

    func testWordsForAPairingThatEndsMeanwhileAreNotCalledKept() async throws {
        for isEmptiedAtOnce in [true, false] {
            let whileWaiting = Happening()
            let setup = try await Setup(backoff: Backoff(delays: [0.5], sleep: { _ in await whileWaiting.happen() }))
            let queue = OfflineOutboxQueue(fileURL: newFile())
            let first = await setup.store.paired
            // Its answer asks for a newer sign-in, and in that wait the phone gets another PC.
            await whileWaiting.set {
                await setup.pairSecond()
                if isEmptiedAtOnce { await queue.removeAll() }
            }
            StationStub.play([.http(status: 401, body: Data("{\"error\":\"Sign in.\",\"need\":\"sign-in\"}".utf8))])
            let told = await queue.tell("For the first PC.", for: first, transport: .stubbed())
            XCTAssertEqual(StationStub.requests().count, 1)
            XCTAssertEqual(told?.fate, .dropped)

            // Said when it was over already.
            let late = await queue.tell("For the first PC.", sending: false, for: first, transport: .stubbed())
            XCTAssertEqual(late?.fate, .dropped)
        }
    }

    /// The PC takes a message with the same id once, so an answer that is lost on the way never
    /// has her hear it twice.
    func testWordsKeepTheirIdOnEveryWayAndEveryTry() async throws {
        let setup = try await Setup()
        let file = newFile()
        let first = await setup.store.paired
        let message = UUID()
        let accepted = StationStub.Answer.http(status: 202, body: Data("{\"ok\":true}".utf8))

        // Straight, then through the phone, then from the queue: twice, and after a new start.
        StationStub.play([.failure(.timedOut), .failure(.timedOut), .failure(.networkConnectionLost), accepted])
        _ = await WatchPTTController().sendText("Hello.", id: message, using: first, transport: .stubbed())
        let relayed = WatchRelayRequest(
            requestId: message.uuidString, action: .ptt, station: setup.firstPin.hex, text: "Hello."
        )
        _ = await WatchRelayExecutor().execute(relayed, using: first, transport: .stubbed())
        let queue = OfflineOutboxQueue(fileURL: file)
        let kept = await queue.enqueue("Hello.", id: message, for: first)
        XCTAssertEqual(kept?.id, message)
        _ = await queue.flush(using: first, transport: .stubbed())
        let sent = await OfflineOutboxQueue(fileURL: file).flush(using: first, transport: .stubbed())
        XCTAssertEqual(sent.sent, 1)
        XCTAssertEqual(sentIds(), Array(repeating: message.uuidString, count: 4))

        // What the controller itself keeps, and a sign-in that is renewed on the way.
        let needsSignIn = StationStub.Answer.http(
            status: 401, body: Data("{\"error\":\"Sign in.\",\"need\":\"sign-in\"}".utf8)
        )
        let credentials = try unwrapped(await first.credentials())
        let renewed = StationCredentials(
            address: credentials.address,
            pin: credentials.pin,
            deviceToken: credentials.deviceToken,
            session: setup.fixture.newerSession
        )
        StationStub.play([needsSignIn, .failure(.timedOut)])
        let outcome = await WatchPTTController().sendText(
            "Hello.",
            id: message,
            using: StubSource(current: credentials, renewed: renewed),
            transport: .stubbed(),
            fallbackOutbox: OfflineOutboxQueue(fileURL: newFile())
        )
        guard case let .queuedOffline(item) = outcome else { return XCTFail("Expected .queuedOffline, got \(outcome)") }
        XCTAssertEqual(item.id, message)
        XCTAssertEqual(sentIds(), [message.uuidString, message.uuidString])

        // A clip, straight and through the phone.
        let clip = Data("RIFF".utf8)
        StationStub.play([.failure(.timedOut), accepted])
        _ = await WatchPTTController().sendAudio(clip, id: message, using: first, transport: .stubbed())
        let relayedClip = WatchRelayRequest(
            requestId: message.uuidString,
            action: .ptt,
            station: setup.firstPin.hex,
            audioBase64: clip.base64EncodedString()
        )
        _ = await WatchRelayExecutor().execute(relayedClip, using: first, transport: .stubbed())
        XCTAssertEqual(sentIds(), [message.uuidString, message.uuidString])
    }

    func testOtherWordsHaveAnotherId() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired
        let accepted = StationStub.Answer.http(status: 202, body: Data("{\"ok\":true}".utf8))
        StationStub.play(Array(repeating: accepted, count: 5))
        // The same words, but said again; and a watch app that names its requests in its own way.
        for _ in 0 ..< 2 { _ = await queue.enqueue("Hello.", for: first) }
        _ = await queue.flush(using: first, transport: .stubbed())
        _ = await WatchPTTController().sendText("Hello.", using: first, transport: .stubbed())
        for _ in 0 ..< 2 {
            let other = WatchRelayRequest(
                requestId: "r", action: .ptt, station: setup.firstPin.hex, text: "Hello."
            )
            _ = await WatchRelayExecutor().execute(other, using: first, transport: .stubbed())
        }
        let ids = sentIds().compactMap { $0.flatMap(UUID.init(uuidString:)) }
        XCTAssertEqual(ids.count, 5)
        XCTAssertEqual(Set(ids).count, 5)
    }

    func testAQueueOfAnEarlierBuildIsStillRead() async throws {
        let file = newFile()
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let kept = """
        [{"id":"6B29FC40-CA47-1067-B31D-00DD010662DA","kind":"say","text":"From before","createdAt":0}]
        """
        try Data(kept.utf8).write(to: file)
        let items = await OfflineOutboxQueue(fileURL: file).list()
        XCTAssertEqual(items.map(\.text), ["From before"])
        XCTAssertEqual(items.map(\.station), [nil])
        // It had an id already, which now goes to the PC with the words.
        XCTAssertEqual(items.map(\.id.uuidString), ["6B29FC40-CA47-1067-B31D-00DD010662DA"])
    }

    func testARequestThatFailsAfterThePairingEndedIsNotKept() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = try unwrapped(await setup.store.credentials())
        await setup.pairSecond()
        let second = try unwrapped(await setup.store.credentials())

        // The first PC is asked, doesn't answer, and by then the phone has the second one.
        StationStub.play([.failure(.timedOut), .failure(.timedOut)])
        let said = await WatchPTTController().sendText(
            "For the first PC.",
            using: ChangingSource([first, second]),
            transport: .stubbed(),
            fallbackOutbox: queue
        )
        guard case .unreachable = said else { return XCTFail("Expected .unreachable, got \(said)") }
        let answered = await WatchApprovalClient().submitApproval(
            id: approvalId,
            allow: true,
            using: ChangingSource([first, second]),
            transport: .stubbed(),
            fallbackOutbox: queue
        )
        guard case .unreachable = answered else { return XCTFail("Expected .unreachable, got \(answered)") }
        XCTAssertEqual(StationStub.requests().map { $0.request.url?.host }, [first, first].map { $0.address.host })
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)

        // While the pairing goes on they are kept, for that PC.
        StationStub.play([.failure(.timedOut)])
        _ = await WatchPTTController().sendText(
            "For the first PC.",
            using: StubSource(current: first),
            transport: .stubbed(),
            fallbackOutbox: queue
        )
        let kept = await queue.list()
        XCTAssertEqual(kept.map(\.text), ["For the first PC."])
        XCTAssertEqual(kept.map(\.station), [setup.firstPin.hex])
    }

    // MARK: - the watch follows

    func testTheWatchFollowsThePhoneBeforeAnybodySignsIn() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired
        _ = await queue.enqueue("For the first PC.", for: first)

        // The same PC, said once more: nothing is over.
        let firstAddress = try XCTUnwrap(StationAddress(setup.fixture.address))
        let same = try XCTUnwrap(WatchPairing.context(address: firstAddress, pin: setup.firstPin))
        let isOverForTheSame = await WatchPairing(same).apply(to: setup.store, outbox: queue)
        XCTAssertFalse(isOverForTheSame)
        let kept = await queue.list().count
        XCTAssertEqual(kept, 1)
        let goesOn = await first.isCurrent
        XCTAssertTrue(goesOn)

        // Another one, with nothing but its address and fingerprint.
        let other = try XCTUnwrap(WatchPairing.context(address: setup.secondAddress, pin: setup.secondPin))
        XCTAssertEqual(Set(other.keys), [WatchPairing.addressKey, WatchPairing.pinKey])
        let isOver = await WatchPairing(other).apply(to: setup.store, outbox: queue)
        XCTAssertTrue(isOver)
        let left = await queue.list()
        XCTAssertTrue(left.isEmpty)
        let isCurrent = await first.isCurrent
        XCTAssertFalse(isCurrent)
        let noWayIn = await setup.store.credentials()
        XCTAssertNil(noWayIn)
        let now = await setup.store.paired
        XCTAssertEqual(now.pin, setup.secondPin)

        // The sign-in there comes later, in a live message.
        let signIn = other.merging(["session": setup.fixture.newerSession, "token": setup.secondToken]) { $1 }
        let isOverAgain = await WatchPairing(signIn).apply(to: setup.store, outbox: queue)
        XCTAssertFalse(isOverAgain)
        let ofSecond = await now.credentials()
        XCTAssertEqual(ofSecond?.session, setup.fixture.newerSession)

        // The phone was unpaired.
        _ = await queue.enqueue("For the second PC.", for: now)
        let isOverForGood = await WatchPairing(WatchPairing.none).apply(to: setup.store, outbox: queue)
        XCTAssertTrue(isOverForGood)
        let nothing = await setup.store.credentials()
        XCTAssertNil(nothing)
        let empty = await queue.list()
        XCTAssertTrue(empty.isEmpty)
    }

    func testAWatchThatDidNotHearOfTheEndDropsWhatWaitsForAnotherPC() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired
        _ = await queue.enqueue("For the first PC.", for: first)
        _ = await queue.enqueue("For anyone.")

        // Started anew with nothing in its Keychain: only the item says which PC it is for.
        let store = StationCredentialStore(secrets: InMemorySecretStore())
        let other = try XCTUnwrap(WatchPairing.context(address: setup.secondAddress, pin: setup.secondPin))
        await WatchPairing(other).apply(to: store, outbox: queue)
        let left = await queue.list().map(\.text)
        XCTAssertEqual(left, ["For anyone."])
    }

    func testWhatIsNoWordOnThePairingChangesNothing() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let first = await setup.store.paired
        _ = await queue.enqueue("For the first PC.", for: first)
        let odd: [[String: Any]] = [
            [:],
            [WatchPairing.addressKey: ""],
            [WatchPairing.pinKey: ""],
            [WatchPairing.addressKey: 7, WatchPairing.pinKey: 7],
        ]
        for said in odd {
            let isOver = await WatchPairing(said).apply(to: setup.store, outbox: queue)
            XCTAssertFalse(isOver)
        }
        let goesOn = await first.isCurrent
        XCTAssertTrue(goesOn)
        let kept = await queue.list().count
        XCTAssertEqual(kept, 1)
    }

    func testTheWatchFaceShowsNoPCThatThePhoneHasLeft() async throws {
        let setup = try await Setup()
        let queue = OfflineOutboxQueue(fileURL: newFile())
        let firstAddress = try XCTUnwrap(StationAddress(setup.fixture.address))
        let same = WatchPairing(try XCTUnwrap(WatchPairing.context(address: firstAddress, pin: setup.firstPin)))
        let other = WatchPairing(
            try XCTUnwrap(WatchPairing.context(address: setup.secondAddress, pin: setup.secondPin))
        )
        let none = WatchPairing(WatchPairing.none)
        var face = CompanionWidgetSnapshot(displayStatus: .missionRunning, activeMissionTitle: "Tidy up")
        face.station = setup.firstPin.hex

        // Started anew with nothing in its Keychain, the watch itself knows of no pairing that ends.
        let isOver = await other.apply(
            to: StationCredentialStore(secrets: InMemorySecretStore()),
            outbox: queue
        )
        XCTAssertFalse(isOver)
        XCTAssertTrue(other.ends(face))
        XCTAssertTrue(none.ends(face))
        XCTAssertFalse(same.ends(face))

        // Kept by an app that did not yet say whose news they are.
        let old = Data("{\"displayStatus\":\"Mission running\",\"activeMissionTitle\":\"Tidy up\"}".utf8)
        let ofNobody = try JSONDecoder().decode(CompanionWidgetSnapshot.self, from: old)
        for news in [same, other, none] { XCTAssertTrue(news.ends(ofNobody)) }

        // A face that shows no PC is not cleared again, and what says nothing of a pairing ends none.
        for news in [same, other, none] {
            XCTAssertFalse(news.ends(CompanionWidgetSnapshot(displayStatus: .offline)))
        }
        XCTAssertFalse(WatchPairing([:]).ends(face))
        XCTAssertFalse(WatchPairing([WatchPairing.addressKey: ""]).ends(face))
        XCTAssertFalse(WatchPairing(["session": setup.fixture.newerSession]).ends(face))

        // It is kept with the news, and the same news from another PC are news.
        let kept = try JSONDecoder().decode(CompanionWidgetSnapshot.self, from: JSONEncoder().encode(face))
        XCTAssertEqual(kept.station, setup.firstPin.hex)
        XCTAssertFalse(face.isNews(after: face.at(Date(timeIntervalSince1970: 0))))
        var fromSecond = face
        fromSecond.station = setup.secondPin.hex
        XCTAssertTrue(fromSecond.isNews(after: face))
    }

    // MARK: - the phone does it for the watch

    func testARelayedRequestNamesItsPC() throws {
        let station = String(repeating: "ab", count: 32)
        let named: [WatchRelayRequest] = [
            WatchRelayRequest(requestId: "r", action: .ptt, station: station, text: "Hello"),
            WatchRelayRequest(requestId: "r", action: .approve, station: station, approvalId: approvalId, allow: true),
            WatchRelayRequest(requestId: "r", action: .deny, station: station, approvalId: approvalId, allow: false),
            WatchRelayRequest(requestId: "r", action: .decideRecovery, station: station, proposalId: "p", allow: true),
            WatchRelayRequest(requestId: "r", action: .handoffClaim, station: station, ticketId: "t"),
            WatchRelayRequest(requestId: "r", action: .status, station: station),
            // A watch that knows no PC yet may still ask how things stand.
            WatchRelayRequest(requestId: "r", action: .status),
        ]
        for request in named {
            let data = try WatchRelayCodec.encodeRequest(request).get()
            XCTAssertEqual(try WatchRelayCodec.decodeRequest(from: data).get(), request)
        }
        // From a watch app that is older than the phone's, or with something else in its place.
        for action in ["ptt", "approve", "deny", "decideRecovery", "handoffClaim"] {
            for place in ["", "\"station\":\"\",", "\"station\":\"short\","] {
                let said = """
                {"requestId":"r","action":"\(action)",\(place)"text":"Hello","approvalId":"\(approvalId)","proposalId":"p","ticketId":"t","allow":true}
                """
                guard case .failure(.invalidRequest) = WatchRelayCodec.decodeRequest(from: Data(said.utf8)) else {
                    return XCTFail("\(action) was taken without a PC")
                }
            }
        }
    }

    func testThePhoneDoesNothingThatIsForAnotherPC() async throws {
        let setup = try await Setup()
        let executor = WatchRelayExecutor()
        let forFirst = WatchRelayRequest(
            requestId: "r", action: .ptt, station: setup.firstPin.hex, text: "For the first PC."
        )
        let answer = Data("{\"ok\":true,\"status\":\"replied\",\"reply\":\"Yes\"}".utf8)
        StationStub.play([.http(status: 200, body: answer)])
        let done = await executor.execute(forFirst, using: await setup.store.paired, transport: .stubbed())
        XCTAssertEqual(done.pttResponse?.reply, "Yes")

        // The phone has the second PC now; the watch has not heard of it.
        let before = await setup.store.paired
        await setup.pairSecond()
        let now = await setup.store.paired
        StationStub.play([])
        let requests = [
            forFirst,
            WatchRelayRequest(
                requestId: "r", action: .approve, station: setup.firstPin.hex, approvalId: approvalId, allow: true
            ),
            WatchRelayRequest(requestId: "r", action: .status, station: setup.firstPin.hex),
        ]
        for request in requests {
            let refused = await executor.execute(request, using: now, transport: .stubbed())
            XCTAssertFalse(refused.ok)
            XCTAssertEqual(refused.statusCode, 409)
            XCTAssertEqual(refused.errorCode, WatchRelayExecutor.otherStationErrorCode)
        }
        // It was taken a moment before the pairing changed.
        let late = await executor.execute(forFirst, using: before, transport: .stubbed())
        XCTAssertFalse(late.ok)
        XCTAssertTrue(StationStub.requests().isEmpty)
    }
}

/// Something that happens while something else is waited for, once.
private actor Happening {
    private var what: (@Sendable () async -> Void)?

    func set(_ what: @escaping @Sendable () async -> Void) {
        self.what = what
    }

    func happen() async {
        let now = what
        what = nil
        await now?()
    }
}

/// Gives another PC from the second time on.
private actor ChangingSource: StationSessionSource {
    private var next: [StationCredentials]

    init(_ inOrder: [StationCredentials]) {
        next = inOrder
    }

    func credentials() -> StationCredentials? {
        next.count > 1 ? next.removeFirst() : next.first
    }

    func renew(after rejected: StationCredentials) -> StationCredentials? {
        nil
    }
}
