import Foundation
import XCTest
@testable import AstraStationCore

/// Pairing from the phone's side: what a code is read as, what the form accepts, what is
/// asked of the PC, and how the pairing comes back after a cold start.
final class StationPairingTests: XCTestCase {
    private struct Links: Decodable {
        struct Accepted: Decodable {
            let address: String
            let code: String
            let uri: String
        }

        struct Refused: Decodable {
            let why: String
            let uri: String
        }

        let fingerprint: String
        let accepted: [Accepted]
        let refused: [Refused]

        static func load() throws -> Links {
            let file = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent()
                .appendingPathComponent("Fixtures", isDirectory: true)
                .appendingPathComponent("pairing-links.json")
            return try JSONDecoder().decode(Links.self, from: Data(contentsOf: file))
        }
    }

    // MARK: - the code the PC shows

    func testTheHomeNetworkCodeOfThePCIsRead() throws {
        let links = try Links.load()
        XCTAssertFalse(links.accepted.isEmpty)
        for wanted in links.accepted {
            switch StationPairingLink.parse(wanted.uri) {
            case let .success(link):
                XCTAssertEqual(link.addressText, "https://\(wanted.address)/")
                XCTAssertEqual(link.pin, StationPin(links.fingerprint))
                XCTAssertEqual(link.code, wanted.code)
                XCTAssertNil(link.mesh)
            case let .failure(error):
                XCTFail("\(wanted.uri): \(error)")
            }
        }
    }

    func testAnythingElseIsNotACode() throws {
        let links = try Links.load()
        XCTAssertFalse(links.refused.isEmpty)
        for refused in links.refused {
            if case .success = StationPairingLink.parse(refused.uri) {
                XCTFail(refused.why)
            }
        }
        let good = try XCTUnwrap(links.accepted.first).uri
        // Given twice, with a fragment, with a user name: not a code the PC makes.
        for odd in ["\(good)&code=111111", "\(good)#x", good.replacingOccurrences(of: "://", with: "://me@")] {
            if case .success = StationPairingLink.parse(odd) { XCTFail(odd) }
        }
    }

    func testAPublicAddressIsNamedAsTheReason() throws {
        let fingerprint = try Links.load().fingerprint
        let result = StationPairingLink.parse("astranavi://station?at=8.8.8.8:47821&fp=\(fingerprint)&code=048213")
        XCTAssertEqual(result, .failure(.addressNotPrivate))
    }

    func testThePrivateMeshCodeIsReadThroughTheStrictValidator() throws {
        let fingerprint = try Links.load().fingerprint
        let good = "astranavi://pair-mesh?addr=https://100.64.0.10:47821&fp=\(fingerprint)&token=048213&mesh=tailscale"
        switch StationPairingLink.parse(good) {
        case let .success(link):
            XCTAssertEqual(link.mesh, .tailscale)
            XCTAssertEqual(link.code, "048213")
            XCTAssertEqual(link.address.host, "100.64.0.10")
        case let .failure(error):
            XCTFail("\(error)")
        }
        let home = "astranavi://pair-mesh?addr=https://192.168.1.4:47821&fp=\(fingerprint)&token=048213&mesh=tailscale"
        if case .success = StationPairingLink.parse(home) { XCTFail("a home address is not a Tailscale one") }
    }

    // MARK: - the form

    func testTheFormFillsInWhatPeopleLeaveOut() {
        var draft = StationSetupDraft(addressText: " 192.168.1.10 ")
        XCTAssertEqual(draft.addressToStore, "https://192.168.1.10:47821/")
        XCTAssertNil(draft.addressProblem)
        draft.addressText = "192.168.1.10:5000"
        XCTAssertEqual(draft.addressToStore, "https://192.168.1.10:5000/")
        draft.addressText = "https://192.168.1.10:5000/some/page"
        XCTAssertEqual(draft.addressToStore, "https://192.168.1.10:5000/")
        XCTAssertFalse(draft.isComplete)
        draft.pinText = String(repeating: "ab:", count: 32)
        XCTAssertTrue(draft.isComplete)
    }

    func testTheFormSaysWhatIsWrongAndNothingWhileEmpty() {
        var draft = StationSetupDraft()
        XCTAssertNil(draft.addressProblem)
        XCTAssertNil(draft.pinProblem)
        draft.addressText = "example.com"
        XCTAssertNotNil(draft.addressProblem)
        XCTAssertNil(draft.addressToStore)
        draft.addressText = "http://192.168.1.10:47821"
        XCTAssertEqual(draft.addressProblem?.contains("https"), true)
        draft.pinText = "ABCD"
        XCTAssertEqual(draft.pinProblem?.contains("has 4"), true)
        draft.pinText = "xyz"
        XCTAssertEqual(draft.pinProblem?.contains("A to F"), true)
    }

    // MARK: - what is asked of the PC

    func testPairingHandsInTheCodeAndNothingElse() async throws {
        let fixture = try ProtocolFixture.load()
        let address = try XCTUnwrap(StationAddress(fixture.address))
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let answer = Data("{\"token\":\"\(fixture.deviceToken)\",\"device\":{\"name\":\"iPhone\"}}".utf8)
        StationStub.play([.http(status: 200, body: answer)])
        let log = PinLog()
        let client = StationPairingClient(transport: .stubbed(log: log))
        let result = await client.pair(address: address, pin: pin, code: "048213", deviceName: "iPhone")
        XCTAssertEqual(result, .paired(deviceToken: fixture.deviceToken))
        XCTAssertEqual(log.all(), [pin])

        let seen = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(seen.request.httpMethod, "POST")
        XCTAssertEqual(seen.request.url?.path, "/pair")
        XCTAssertNil(seen.request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(seen.request.value(forHTTPHeaderField: StationRequests.sessionHeader))
        XCTAssertEqual(jsonObject(seen.body), ["code": "048213", "name": "iPhone"] as NSDictionary)
    }

    func testWhatThePCSaysAboutACodeIsPassedOn() async throws {
        let fixture = try ProtocolFixture.load()
        let address = try XCTUnwrap(StationAddress(fixture.address))
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let client = StationPairingClient(transport: .stubbed())

        StationStub.play([.http(status: 403, body: Data("{\"error\":\"That code is not right.\"}".utf8))])
        let refused = await client.pair(address: address, pin: pin, code: "000000", deviceName: "iPhone")
        XCTAssertEqual(refused, .refused("That code is not right."))

        // A yes without a token is not a yes.
        StationStub.play([.http(status: 200, body: Data("{\"token\":\"short\"}".utf8))])
        let odd = await client.pair(address: address, pin: pin, code: "000000", deviceName: "iPhone")
        guard case .refused = odd else { return XCTFail("\(odd)") }

        // Not even sent: this is not the shape of a code.
        StationStub.play([])
        _ = await client.pair(address: address, pin: pin, code: "no", deviceName: "iPhone")
        XCTAssertTrue(StationStub.requests().isEmpty)
    }

    func testTheTestConnectionTellsAnotherCertificateFromNoAnswer() async throws {
        let fixture = try ProtocolFixture.load()
        let address = try XCTUnwrap(StationAddress(fixture.address))
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let client = StationPairingClient(transport: .stubbed())
        let cases: [(StationStub.Answer, StationPairingClient.Check)] = [
            (.http(status: 200, body: Data("{}".utf8)), .answers),
            (.http(status: 500, body: Data()), .unexpected(status: 500)),
            (.failure(.cancelled), .otherCertificate),
            (.failure(.cannotConnectToHost), .unreachable),
            (.failure(.timedOut), .unreachable),
        ]
        for (answer, wanted) in cases {
            StationStub.play([answer])
            let found = await client.check(address: address, pin: pin)
            XCTAssertEqual(found, wanted)
        }
    }

    // MARK: - what is kept

    func testANewPairingReplacesTheOldOneWhole() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let store = StationCredentialStore(secrets: secrets)
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        await store.take(StationPageBridge.HandOver(session: fixture.session, deviceToken: fixture.deviceToken))

        let address = try XCTUnwrap(StationAddress("https://10.0.0.7:8443/"))
        let pin = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let token = String(repeating: "n", count: 43)
        let adopted = await store.adopt(address: address, pin: pin, deviceToken: token)
        XCTAssertTrue(adopted)
        let now = await store.credentials()
        XCTAssertEqual(now?.address, address)
        XCTAssertEqual(now?.pin, pin)
        XCTAssertEqual(now?.deviceToken, token)
        XCTAssertNil(now?.session)

        // Something that is not a token changes nothing.
        let refused = await store.adopt(address: address, pin: pin, deviceToken: "no")
        XCTAssertFalse(refused)
        XCTAssertEqual(StationCredentialStore.deviceToken(for: pin, in: secrets), token)
    }

    func testAReplacementThatCantBeKeptLeavesThePairingAsItWas() async throws {
        let fixture = try ProtocolFixture.load()
        let own = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let secrets = FullSecretStore()
        let store = StationCredentialStore(secrets: secrets)
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        await store.take(StationPageBridge.HandOver(session: fixture.session, deviceToken: fixture.deviceToken))
        let before = await store.credentials()
        let number = await store.pairingNumber
        secrets.isFull = true

        let address = try XCTUnwrap(StationAddress("https://10.0.0.7:8443/"))
        let other = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let token = String(repeating: "n", count: 43)
        let adopted = await store.adopt(address: address, pin: other, deviceToken: token)
        XCTAssertFalse(adopted)
        let after = await store.credentials()
        XCTAssertNotNil(before?.session)
        XCTAssertEqual(after, before)
        let sameNumber = await store.pairingNumber
        XCTAssertEqual(sameNumber, number)

        // The next launch, with the PC before still in the settings: it gets its own token.
        let suite = "astra-station-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(own.hex, forKey: LegacyStationToken.pairedPinKey)
        secrets.isFull = false
        LegacyStationToken.moveOut(of: defaults, into: secrets)
        XCTAssertEqual(StationCredentialStore.deviceToken(for: own, in: secrets), fixture.deviceToken)
        XCTAssertNil(StationCredentialStore.deviceToken(for: other, in: secrets))
    }

    func testThePagesTokenIsKeptBeforeAnybodySignsIn() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let store = StationCredentialStore(secrets: secrets)
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        await store.take(StationPageBridge.HandOver(session: fixture.session, deviceToken: fixture.deviceToken))

        // The same token again leaves the sign-in alone; another one ends it.
        let same = await store.takeDeviceToken(fixture.deviceToken)
        let kept = await store.credentials()
        XCTAssertTrue(same)
        XCTAssertEqual(kept?.session, fixture.session)
        let other = await store.takeDeviceToken(String(repeating: "x", count: 43))
        let ended = await store.credentials()
        XCTAssertTrue(other)
        XCTAssertNil(ended?.session)
        let odd = await store.takeDeviceToken("not a token")
        XCTAssertFalse(odd)
    }

    // MARK: - the page after a cold start

    func testTheSeedChecksWhereItRunsAndCarriesOnlyAToken() throws {
        let fixture = try ProtocolFixture.load()
        let address = try XCTUnwrap(StationAddress("https://192.168.1.20:47821/"))
        let script = try XCTUnwrap(
            StationCompanionBridge.seedScript(deviceToken: fixture.deviceToken, address: address)
        )
        XCTAssertTrue(script.contains("location.protocol !== \"https:\""))
        XCTAssertTrue(script.contains("\"192.168.1.20\""))
        XCTAssertTrue(script.contains("\"47821\""))
        XCTAssertTrue(script.contains("\"\(StationPageBridge.tokenStorageKey)\""))
        XCTAssertTrue(script.contains("\"\(fixture.deviceToken)\""))
        XCTAssertFalse(script.contains("session"))
        for odd in ["", "short", "\");alert(1);(\"aaaaaaaaaaaaaaaaaaaaaaaa"] {
            XCTAssertNil(StationCompanionBridge.seedScript(deviceToken: odd, address: address), odd)
        }
    }

    func testMessagesFromThePageAreReadStrictly() throws {
        let token = try ProtocolFixture.load().deviceToken
        let read = StationCompanionBridge.message
        XCTAssertEqual(read(["kind": "token", "token": token]), .paired(deviceToken: token))
        XCTAssertEqual(read(["kind": "token", "token": ""]), .unpaired)
        XCTAssertEqual(read(["kind": "settings"]), .openSettings)
        XCTAssertEqual(read(["kind": "voice", "state": "listening"]), .voice(.listening))
        let odd: [Any] = [
            "settings",
            ["kind": "token"],
            ["kind": "token", "token": "short"],
            ["kind": "voice", "state": "shouting"],
            ["kind": "approve"],
        ]
        for body in odd { XCTAssertNil(read(body)) }
    }

    // MARK: - waiting and talking

    func testTheAppTriesAgainSoonAndThenEveryHalfMinute() {
        XCTAssertEqual([1, 2, 3, 4, 5, 90].map(StationReconnect.wait(afterFailures:)), [5, 10, 20, 30, 30, 30])
        XCTAssertEqual(StationReconnect.wait(afterFailures: 0), 5)
    }

    func testAWishToTalkCountsOnceAndNotForLong() {
        let now = Date()
        var wish = TalkRequest()
        XCTAssertFalse(wish.take(at: now))
        wish.ask(at: now)
        XCTAssertTrue(wish.take(at: now.addingTimeInterval(30)))
        XCTAssertFalse(wish.take(at: now.addingTimeInterval(31)))
        wish.ask(at: now)
        XCTAssertFalse(wish.take(at: now.addingTimeInterval(TalkRequest.lifetime + 1)))
    }
}

/// Reads and removes like the others; takes nothing new while it is full.
private final class FullSecretStore: SecretStore, @unchecked Sendable {
    private let inner = InMemorySecretStore()
    private let lock = NSLock()
    private var full = false

    var isFull: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return full
        }
        set {
            lock.lock()
            defer { lock.unlock() }
            full = newValue
        }
    }

    func read(_ name: String) -> String? {
        inner.read(name)
    }

    func write(_ value: String, for name: String) -> Bool {
        isFull ? false : inner.write(value, for: name)
    }

    func remove(_ name: String) -> Bool {
        inner.remove(name)
    }
}
