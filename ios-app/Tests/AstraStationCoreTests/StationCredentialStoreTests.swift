import Foundation
import Security
import XCTest
@testable import AstraStationCore

/// The store the web view and the outbox share: what it takes from the Station's page,
/// where it keeps it, and what it gives the outbox to send with.
final class StationCredentialStoreTests: XCTestCase {
    /// Never sleeps: the waits asked for are written down instead.
    private final class Waits: @unchecked Sendable {
        private let lock = NSLock()
        private var asked: [TimeInterval] = []
        private var during: [TimeInterval: @Sendable () async -> Void] = [:]

        func whileWaiting(_ delay: TimeInterval, _ happens: @escaping @Sendable () async -> Void) {
            lock.lock()
            defer { lock.unlock() }
            during[delay] = happens
        }

        func all() -> [TimeInterval] {
            lock.lock()
            defer { lock.unlock() }
            return asked
        }

        private func note(_ delay: TimeInterval) -> (@Sendable () async -> Void)? {
            lock.lock()
            defer { lock.unlock() }
            asked.append(delay)
            return during[delay]
        }

        func backoff(_ delays: [TimeInterval] = [0.5, 1, 2]) -> Backoff {
            Backoff(delays: delays) { delay in
                if let happens = self.note(delay) {
                    await happens()
                }
            }
        }
    }

    private func pairedStore(
        _ fixture: ProtocolFixture,
        secrets: InMemorySecretStore = InMemorySecretStore(),
        waits: Waits = Waits()
    ) async -> StationCredentialStore {
        let store = StationCredentialStore(secrets: secrets, backoff: waits.backoff())
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        return store
    }

    private func signedIn(_ fixture: ProtocolFixture, _ session: String) -> StationPageBridge.HandOver {
        StationPageBridge.HandOver(session: session, deviceToken: fixture.deviceToken)
    }

    // MARK: - what the page hands over

    func testThePagesSignInBecomesWhatTheOutboxSendsWith() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let store = await pairedStore(fixture, secrets: secrets)

        // Paired at the PC, but nobody has signed in yet and no token was ever handed over.
        let before = await store.credentials()
        XCTAssertNil(before)

        await store.take(signedIn(fixture, fixture.session))
        let after = try unwrapped(await store.credentials())
        XCTAssertEqual(after.deviceToken, fixture.deviceToken)
        XCTAssertEqual(after.session, fixture.session)
        XCTAssertEqual(after.pin.hex, fixture.certificateSha256)
        XCTAssertEqual(after.address, StationAddress(fixture.address))
        // The token is kept in the secret store, with the PC it is for; the session is not kept
        // anywhere.
        XCTAssertEqual(
            secrets.read(StationCredentialStore.deviceTokenName),
            "\(fixture.certificateSha256) \(fixture.deviceToken)"
        )

        // Signing out drops the session and keeps the pairing.
        await store.take(StationPageBridge.HandOver.signedOut)
        let signedOut = try unwrapped(await store.credentials())
        XCTAssertNil(signedOut.session)
        XCTAssertEqual(signedOut.deviceToken, fixture.deviceToken)

        // A new launch: the token is still in the Keychain, the session is gone.
        let relaunched = await pairedStore(fixture, secrets: secrets)
        let fresh = try unwrapped(await relaunched.credentials())
        XCTAssertEqual(fresh.deviceToken, fixture.deviceToken)
        XCTAssertNil(fresh.session)
    }

    func testNothingIsSentWithUnlessThereIsAnAddressAPinAndAToken() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore([
            StationCredentialStore.deviceTokenName: "\(fixture.certificateSha256) \(fixture.deviceToken)",
        ])
        let store = StationCredentialStore(secrets: secrets, backoff: Waits().backoff())
        let unset = await store.credentials()
        XCTAssertNil(unset)

        let badPairings: [(String, String)] = [
            (fixture.address, ""),
            (fixture.address, String(fixture.certificateSha256.prefix(40))),
            ("http://127.0.0.1:47821/", fixture.certificateSha256),
            ("https://example.com/", fixture.certificateSha256),
            ("", fixture.certificateSha256),
        ]
        for (address, pinHex) in badPairings {
            await store.setStation(address: address, pinHex: pinHex)
            let found = await store.credentials()
            XCTAssertNil(found, "\(address) / \(pinHex)")
        }

        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        let paired = await store.credentials()
        XCTAssertNotNil(paired)

        await store.forget()
        let forgotten = await store.credentials()
        XCTAssertNil(forgotten)
        XCTAssertNil(secrets.read(StationCredentialStore.deviceTokenName))
    }

    func testASessionBelongsToOneStation() async throws {
        let fixture = try ProtocolFixture.load()
        let store = await pairedStore(fixture)
        await store.take(signedIn(fixture, fixture.session))

        // Saying again where the same Station is changes nothing.
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256.uppercased())
        let same = await store.credentials()
        XCTAssertEqual(same?.session, fixture.session)

        // Another certificate is another PC: neither the session nor the token is for it.
        await store.setStation(address: fixture.address, pinHex: fixture.anotherSha256)
        let otherPin = await store.credentials()
        XCTAssertNil(otherPin)

        // Another address is the same PC somewhere else: signed out, still paired.

        await store.take(signedIn(fixture, fixture.session))
        await store.setStation(address: "https://127.0.0.1:47822/", pinHex: fixture.anotherSha256)
        let otherAddress = await store.credentials()
        XCTAssertNotNil(otherAddress)
        XCTAssertNil(otherAddress?.session)

        // Unpaired in between (an address that is not one) and paired again: still signed out.
        await store.take(signedIn(fixture, fixture.session))
        await store.setStation(address: "", pinHex: "")
        await store.setStation(address: "https://127.0.0.1:47822/", pinHex: fixture.anotherSha256)
        let pairedAgain = await store.credentials()
        XCTAssertNotNil(pairedAgain)
        XCTAssertNil(pairedAgain?.session)
    }

    // MARK: - a token belongs to one PC

    func testATokenIsGivenOutForThePCItCameFromOnly() async throws {
        let fixture = try ProtocolFixture.load()
        let own = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let other = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let secrets = InMemorySecretStore()
        let store = await pairedStore(fixture, secrets: secrets)
        await store.takeDeviceToken(fixture.deviceToken)
        XCTAssertEqual(StationCredentialStore.deviceToken(for: own, in: secrets), fixture.deviceToken)
        XCTAssertNil(StationCredentialStore.deviceToken(for: other, in: secrets))

        // The app was deleted and set up with another PC: the Keychain still has the token.
        let reinstalled = StationCredentialStore(secrets: secrets, backoff: Waits().backoff())
        await reinstalled.setStation(address: "https://192.168.1.77:47821/", pinHex: other.hex)
        let forOther = await reinstalled.credentials()
        XCTAssertNil(forOther)

        // The other PC's own token takes its place, and the first PC does not get that one.
        await reinstalled.takeDeviceToken(String(repeating: "o", count: 43))
        XCTAssertEqual(
            StationCredentialStore.deviceToken(for: other, in: secrets),
            String(repeating: "o", count: 43)
        )
        XCTAssertNil(StationCredentialStore.deviceToken(for: own, in: secrets))
    }

    func testAPageOfThePCBeforeChangesNothing() async throws {
        let fixture = try ProtocolFixture.load()
        let before = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let now = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let address = try XCTUnwrap(StationAddress("https://192.168.1.77:47821/"))
        let token = String(repeating: "o", count: 43)
        let secrets = InMemorySecretStore()
        let store = await pairedStore(fixture, secrets: secrets)
        let adopted = await store.adopt(address: address, pin: now, deviceToken: token)
        XCTAssertTrue(adopted)

        // Each says so, for whoever would go on from it.
        let number = await store.pairingNumber
        let isIn = await store.take(signedIn(fixture, fixture.session), from: before)
        let kept = await store.takeDeviceToken(fixture.deviceToken, from: before)
        let forgotten = await store.forget(from: before)
        let sameNumber = await store.pairingNumber
        XCTAssertFalse(isIn)
        XCTAssertFalse(kept)
        XCTAssertFalse(forgotten)
        XCTAssertEqual(sameNumber, number)
        let still = await store.credentials()
        XCTAssertEqual(still?.deviceToken, token)
        XCTAssertNil(still?.session)

        // The paired PC's own page is heard.
        let own = StationPageBridge.HandOver(session: fixture.session, deviceToken: token)
        let isInNow = await store.take(own, from: now)
        XCTAssertTrue(isInNow)
        let signedInNow = await store.credentials()
        XCTAssertEqual(signedInNow?.session, fixture.session)
        let isForgotten = await store.forget(from: now)
        XCTAssertTrue(isForgotten)
        let gone = await store.credentials()
        XCTAssertNil(gone)
    }

    func testThePairingNumberChangesWhenAPairingEndsAndOnlyThen() async throws {
        let fixture = try ProtocolFixture.load()
        let other = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let elsewhere = try XCTUnwrap(StationAddress("https://10.0.0.7:47821/"))
        let store = await pairedStore(fixture)
        let start = await store.pairingNumber

        // Signing in and out, a new token of the same PC and the same PC elsewhere: it goes on.
        await store.take(signedIn(fixture, fixture.session))
        await store.take(StationPageBridge.HandOver.signedOut)
        await store.takeDeviceToken(String(repeating: "n", count: 43))
        await store.setStation(address: "https://10.0.0.7:47821/", pinHex: fixture.certificateSha256)
        let still = await store.pairingNumber
        XCTAssertEqual(still, start)

        // Another PC by its code, unpaired by its page, and another one typed in.
        let adopted = await store.adopt(
            address: elsewhere,
            pin: other,
            deviceToken: String(repeating: "o", count: 43)
        )
        XCTAssertTrue(adopted)
        let replaced = await store.pairingNumber
        XCTAssertGreaterThan(replaced, still)
        await store.forget(from: other)
        let unpaired = await store.pairingNumber
        XCTAssertGreaterThan(unpaired, replaced)
        await store.setStation(address: fixture.address, pinHex: fixture.certificateSha256)
        let typed = await store.pairingNumber
        XCTAssertGreaterThan(typed, unpaired)
    }

    func testTheWatchDropsWhatItKeptForAnotherPC() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let first = await pairedStore(fixture, secrets: secrets)
        await first.take(signedIn(fixture, fixture.session))

        // The same PC, said again or at another address: nothing is over.
        let same = await first.follow(address: fixture.address, pinHex: fixture.certificateSha256)
        let moved = await first.follow(address: "https://10.0.0.7:47821/", pinHex: fixture.certificateSha256)
        XCTAssertFalse(same)
        XCTAssertFalse(moved)
        XCTAssertNotNil(secrets.read(StationCredentialStore.deviceTokenName))

        // The app was started anew in between: only the Keychain says whose the token is.
        let store = StationCredentialStore(secrets: secrets, backoff: Waits().backoff())
        let isOver = await store.follow(address: "https://192.168.1.77:47821/", pinHex: fixture.anotherSha256)
        XCTAssertTrue(isOver)
        XCTAssertNil(secrets.read(StationCredentialStore.deviceTokenName))
        let nothing = await store.credentials()
        XCTAssertNil(nothing)

        // What is handed over for the new PC stays when the phone says it once more.
        await store.take(signedIn(fixture, fixture.session))
        let again = await store.follow(address: "https://192.168.1.77:47821/", pinHex: fixture.anotherSha256)
        XCTAssertFalse(again)
        let handedOver = await store.credentials()
        XCTAssertEqual(handedOver?.session, fixture.session)

        // The phone was unpaired.
        let unpaired = await store.follow(address: "", pinHex: "")
        XCTAssertTrue(unpaired)
        XCTAssertNil(secrets.read(StationCredentialStore.deviceTokenName))

        // A watch that was never given a token has kept words for a PC all the same.
        let bare = await pairedStore(fixture)
        let sameBare = await bare.follow(address: fixture.address, pinHex: fixture.certificateSha256)
        let otherBare = await bare.follow(address: "https://192.168.1.77:47821/", pinHex: fixture.anotherSha256)
        XCTAssertFalse(sameBare)
        XCTAssertTrue(otherBare)
    }

    func testAHandOverThatIsNotOneSignsNobodyIn() async throws {
        let fixture = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let store = await pairedStore(fixture, secrets: secrets)
        let odd: [StationPageBridge.HandOver] = [
            StationPageBridge.HandOver(session: fixture.session, deviceToken: nil),
            StationPageBridge.HandOver(session: fixture.session, deviceToken: "short"),
            StationPageBridge.HandOver(session: "not a session", deviceToken: fixture.deviceToken),
            StationPageBridge.HandOver(session: nil, deviceToken: fixture.deviceToken),
        ]
        for handOver in odd {
            await store.take(handOver)
            let found = await store.credentials()
            XCTAssertNil(found?.session)
            XCTAssertNil(secrets.read(StationCredentialStore.deviceTokenName))
        }
    }

    // MARK: - the bridge to the page

    func testTheBridgeScriptGivesThePageTheHookItCallsAndReadsTheTokenWhereThePageKeepsIt() throws {
        let fixture = try ProtocolFixture.load()
        XCTAssertEqual(StationPageBridge.tokenStorageKey, fixture.tokenStorageKey)
        XCTAssertEqual(StationPageBridge.handlerName, fixture.messageHandler)
        let script = StationPageBridge.script
        XCTAssertTrue(script.contains("window.AstraNaviApp = {"))
        XCTAssertTrue(script.contains("\(fixture.sessionHook): function (session)"))
        XCTAssertTrue(script.contains("localStorage.getItem(\"\(fixture.tokenStorageKey)\")"))
        XCTAssertTrue(script.contains("window.webkit.messageHandlers.\(fixture.messageHandler).postMessage"))
        // It offers the page no sign-in by the phone's own check: there is none on iOS yet.
        XCTAssertTrue(script.contains("canUnlock: function () { return false; }"))
        XCTAssertFalse(script.contains("keepKey"))
    }

    func testAMessageFromThePageIsReadStrictly() throws {
        let fixture = try ProtocolFixture.load()
        let signInMessage: [String: Any] = ["session": fixture.session, "token": fixture.deviceToken]
        XCTAssertEqual(
            StationPageBridge.handOver(from: signInMessage),
            StationPageBridge.HandOver(session: fixture.session, deviceToken: fixture.deviceToken)
        )
        let signOutMessage: [String: Any] = ["session": "", "token": NSNull()]
        XCTAssertEqual(
            StationPageBridge.handOver(from: signOutMessage),
            StationPageBridge.HandOver.signedOut
        )

        let notMessages: [Any] = [
            "a string",
            42,
            NSNull(),
            [fixture.session, fixture.deviceToken],
            ["token": fixture.deviceToken],
            ["session": 7, "token": fixture.deviceToken] as [String: Any],
            ["session": fixture.session],
            ["session": fixture.session, "token": NSNull()] as [String: Any],
            ["session": fixture.session, "token": "short"],
            ["session": "not a session", "token": fixture.deviceToken],
            ["session": fixture.session + "\r\nX-Other: 1", "token": fixture.deviceToken],
        ]
        for body in notMessages {
            XCTAssertNil(StationPageBridge.handOver(from: body), "\(body)")
        }
    }

    // MARK: - signing in again

    func testAfterARefusalItWaitsForThePageToSignInAgainWithBackoff() async throws {
        let fixture = try ProtocolFixture.load()
        let waits = Waits()
        let store = await pairedStore(fixture, waits: waits)
        await store.take(signedIn(fixture, fixture.session))
        let rejected = try unwrapped(await store.credentials())

        // The person signs in again on the page while the store is in its second wait.
        let newer = signedIn(fixture, fixture.newerSession)
        waits.whileWaiting(1) { await store.take(newer) }

        let renewed = await store.renew(after: rejected)
        XCTAssertEqual(renewed?.session, fixture.newerSession)
        XCTAssertEqual(renewed?.deviceToken, fixture.deviceToken)
        XCTAssertEqual(waits.all(), [0.5, 1])
    }

    func testARefusedSessionIsDroppedAtOnceAndNothingNewMeansNil() async throws {
        let fixture = try ProtocolFixture.load()
        let waits = Waits()
        let store = await pairedStore(fixture, waits: waits)
        await store.take(signedIn(fixture, fixture.session))
        let rejected = try unwrapped(await store.credentials())

        // During the first wait the refused session is already gone.
        let seenWhileWaiting = Seen()
        waits.whileWaiting(0.5) {
            let now = await store.credentials()
            seenWhileWaiting.set(now?.session)
        }

        let renewed = await store.renew(after: rejected)
        XCTAssertNil(renewed)
        XCTAssertEqual(waits.all(), [0.5, 1, 2])
        XCTAssertEqual(seenWhileWaiting.get(), .some(nil))
        let after = await store.credentials()
        XCTAssertNil(after?.session)
        XCTAssertEqual(after?.deviceToken, fixture.deviceToken)
    }

    func testANewerSessionAlreadyThereIsUsedWithoutWaiting() async throws {
        let fixture = try ProtocolFixture.load()
        let waits = Waits()
        let store = await pairedStore(fixture, waits: waits)
        await store.take(signedIn(fixture, fixture.session))
        let rejected = try unwrapped(await store.credentials())
        await store.take(signedIn(fixture, fixture.newerSession))

        let renewed = await store.renew(after: rejected)
        XCTAssertEqual(renewed?.session, fixture.newerSession)
        XCTAssertTrue(waits.all().isEmpty)
    }

    // MARK: - where secrets are kept

    func testTheKeychainItemIsReadableOnlyUnlockedAndOnlyOnThisDevice() {
        let query = KeychainSecretStore.addQuery(
            service: KeychainSecretStore.defaultService,
            name: StationCredentialStore.deviceTokenName,
            value: "made-up-value"
        )
        XCTAssertEqual(query[kSecClass as String] as? String, kSecClassGenericPassword as String)
        XCTAssertEqual(query[kSecAttrService as String] as? String, "app.astranavi.station")
        XCTAssertEqual(query[kSecAttrAccount as String] as? String, "device-token")
        XCTAssertEqual(
            query[kSecAttrAccessible as String] as? String,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
        )
        XCTAssertEqual(query[kSecValueData as String] as? Data, Data("made-up-value".utf8))
        // Not synced to iCloud Keychain.
        XCTAssertNil(query[kSecAttrSynchronizable as String])
        // An item that is there already is changed in place, and gets the same protection.
        let content = KeychainSecretStore.content("made-up-value")
        XCTAssertEqual(Set(content.keys), [kSecValueData as String, kSecAttrAccessible as String])
        XCTAssertEqual(
            content[kSecAttrAccessible as String] as? String,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
        )
    }

    func testWhatIsKeptIsReadStrictly() throws {
        let fixture = try ProtocolFixture.load()
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let kept = KeptDeviceToken(token: fixture.deviceToken, owner: pin)
        XCTAssertEqual(KeptDeviceToken(kept.text), kept)
        XCTAssertNil(try XCTUnwrap(KeptDeviceToken(fixture.deviceToken)).owner)
        let odd: [String?] = [
            nil,
            "",
            pin.hex + " ",
            "\(pin.hex) short",
            "\(pin.hex.dropLast()) \(fixture.deviceToken)",
            "\(pin.hex) \(fixture.deviceToken) \(fixture.deviceToken)",
        ]
        for text in odd {
            XCTAssertNil(KeptDeviceToken(text), text ?? "nothing")
        }
    }

    func testATokenLeftInUserDefaultsIsMovedToTheSecretStoreAndRemoved() throws {
        let fixture = try ProtocolFixture.load()
        let suite = "astra-station-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        // A token: moved, and the plain copy removed.
        defaults.set(fixture.deviceToken, forKey: LegacyStationToken.defaultsKey)
        let secrets = InMemorySecretStore()
        LegacyStationToken.moveOut(of: defaults, into: secrets)
        XCTAssertNil(defaults.string(forKey: LegacyStationToken.defaultsKey))
        XCTAssertEqual(secrets.read(StationCredentialStore.deviceTokenName), fixture.deviceToken)

        // Something that is not a token: removed, not moved.
        defaults.set("not a token", forKey: LegacyStationToken.defaultsKey)
        let empty = InMemorySecretStore()
        LegacyStationToken.moveOut(of: defaults, into: empty)
        XCTAssertNil(defaults.string(forKey: LegacyStationToken.defaultsKey))
        XCTAssertNil(empty.read(StationCredentialStore.deviceTokenName))

        // A newer token already in the secret store is not overwritten by the old plain one.
        let newer = String(repeating: "n", count: 43)
        let holding = InMemorySecretStore([StationCredentialStore.deviceTokenName: newer])
        defaults.set(fixture.deviceToken, forKey: LegacyStationToken.defaultsKey)
        LegacyStationToken.moveOut(of: defaults, into: holding)
        XCTAssertNil(defaults.string(forKey: LegacyStationToken.defaultsKey))
        XCTAssertEqual(holding.read(StationCredentialStore.deviceTokenName), newer)
    }

    func testATokenOfAnEarlierBuildIsThePairedPCsOrNobodys() throws {
        let fixture = try ProtocolFixture.load()
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let other = try XCTUnwrap(StationPin(fixture.anotherSha256))
        let suite = "astra-station-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        // The app was deleted in between: nothing says whose the token is.
        let left = InMemorySecretStore([StationCredentialStore.deviceTokenName: fixture.deviceToken])
        LegacyStationToken.moveOut(of: defaults, into: left)
        XCTAssertNil(StationCredentialStore.deviceToken(for: pin, in: left))
        XCTAssertNil(StationCredentialStore.deviceToken(for: other, in: left))

        // The app was updated: it is the token of the PC it is paired with.
        defaults.set(pin.hex, forKey: LegacyStationToken.pairedPinKey)
        LegacyStationToken.moveOut(of: defaults, into: left)
        XCTAssertEqual(StationCredentialStore.deviceToken(for: pin, in: left), fixture.deviceToken)
        XCTAssertNil(StationCredentialStore.deviceToken(for: other, in: left))

        // One whose PC is known is never given to the next one.
        defaults.set(other.hex, forKey: LegacyStationToken.pairedPinKey)
        LegacyStationToken.moveOut(of: defaults, into: left)
        XCTAssertNil(StationCredentialStore.deviceToken(for: other, in: left))
    }
}

/// One value written from another task and read back by the test.
private final class Seen: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String??

    func set(_ new: String?) {
        lock.lock()
        defer { lock.unlock() }
        value = .some(new)
    }

    func get() -> String?? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// `XCTUnwrap` for a value that was awaited (its own argument cannot be): fails the test,
/// with its place, when the value is nil.
func unwrapped<T>(
    _ value: T?,
    file: StaticString = #filePath,
    line: UInt = #line
) throws -> T {
    try XCTUnwrap(value, file: file, line: line)
}
