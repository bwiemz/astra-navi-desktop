import Foundation
import XCTest
@testable import AstraStationCore

/// Where the phone will send, and exactly what: the address rules, the shapes of the two
/// secrets, and the requests built for queued items.
final class StationRequestsTests: XCTestCase {
    private func item(
        _ text: String,
        kind: OfflineOutboxQueue.EntryKind = .say,
        commandName: String? = nil,
        commandArgs: [String: String]? = nil
    ) -> OfflineOutboxQueue.OutboxItem {
        OfflineOutboxQueue.OutboxItem(
            kind: kind,
            text: text,
            commandName: commandName,
            commandArgs: commandArgs
        )
    }

    func testAStationAddressIsHttpsOnAPrivateNetworkAndNothingElse() {
        XCTAssertNotNil(StationAddress("https://192.168.1.20:47821/"))
        XCTAssertNotNil(StationAddress("https://10.0.0.7:47821"))
        XCTAssertNotNil(StationAddress("https://172.16.4.2:47821/"))
        XCTAssertNotNil(StationAddress("https://100.101.102.103:47821/"))
        XCTAssertNotNil(StationAddress("https://desk.local:47821/"))
        XCTAssertNotNil(StationAddress("  https://127.0.0.1:47821/\n"))

        // Plain http has no certificate to pin and would carry the token in the clear.
        XCTAssertNil(StationAddress("http://192.168.1.20:47821/"))
        XCTAssertNil(StationAddress("ws://192.168.1.20:47821/"))
        XCTAssertNil(StationAddress("192.168.1.20:47821"))
        // Not on a home network or a private mesh.
        XCTAssertNil(StationAddress("https://example.com/"))
        XCTAssertNil(StationAddress("https://8.8.8.8:47821/"))
        XCTAssertNil(StationAddress("https://172.32.0.1:47821/"))
        XCTAssertNil(StationAddress("https://user:secret@192.168.1.20:47821/"))
        XCTAssertNil(StationAddress(""))
    }

    func testAnAddressKeepsOnlyItsHostAndPort() throws {
        let address = try XCTUnwrap(StationAddress("https://192.168.1.20:47821/old/path?x=1#y"))
        XCTAssertEqual(address.host, "192.168.1.20")
        XCTAssertEqual(address.port, 47821)
        XCTAssertEqual(address.url(path: "/say")?.absoluteString, "https://192.168.1.20:47821/say")
        XCTAssertEqual(
            address.url(path: "/api/command")?.absoluteString,
            "https://192.168.1.20:47821/api/command"
        )

        XCTAssertTrue(address.isOrigin(scheme: "https", host: "192.168.1.20", port: 47821))
        XCTAssertFalse(address.isOrigin(scheme: "http", host: "192.168.1.20", port: 47821))
        XCTAssertFalse(address.isOrigin(scheme: "https", host: "192.168.1.21", port: 47821))
        XCTAssertFalse(address.isOrigin(scheme: "https", host: "192.168.1.20", port: 47822))
        XCTAssertFalse(address.isOrigin(scheme: "https", host: "192.168.1.20", port: 0))

        // A web view reports the default port as 0.
        let onDefaultPort = try XCTUnwrap(StationAddress("https://desk.local/"))
        XCTAssertNil(onDefaultPort.port)
        XCTAssertTrue(onDefaultPort.isOrigin(scheme: "https", host: "DESK.local", port: 0))
        XCTAssertTrue(onDefaultPort.isOrigin(scheme: "https", host: "desk.local", port: 443))
    }

    func testTokensAndSessionsHaveTheShapesTheStationGivesThem() throws {
        let fixture = try ProtocolFixture.load()
        XCTAssertEqual(StationSecretShape.deviceTokenLength.lowerBound, fixture.deviceTokenShape.min)
        XCTAssertEqual(StationSecretShape.deviceTokenLength.upperBound, fixture.deviceTokenShape.max)
        XCTAssertEqual(StationSecretShape.sessionLength.lowerBound, fixture.sessionShape.min)
        XCTAssertEqual(StationSecretShape.sessionLength.upperBound, fixture.sessionShape.max)

        XCTAssertTrue(StationSecretShape.isDeviceToken(fixture.deviceToken))
        XCTAssertTrue(StationSecretShape.isSession(fixture.session))
        XCTAssertTrue(StationSecretShape.isSession(fixture.newerSession))

        let letters = { (count: Int) -> String in String(repeating: "a", count: count) }
        XCTAssertFalse(StationSecretShape.isDeviceToken(letters(fixture.deviceTokenShape.min - 1)))
        XCTAssertTrue(StationSecretShape.isDeviceToken(letters(fixture.deviceTokenShape.min)))
        XCTAssertTrue(StationSecretShape.isDeviceToken(letters(fixture.deviceTokenShape.max)))
        XCTAssertFalse(StationSecretShape.isDeviceToken(letters(fixture.deviceTokenShape.max + 1)))
        XCTAssertFalse(StationSecretShape.isSession(letters(fixture.sessionShape.min - 1)))
        XCTAssertTrue(StationSecretShape.isSession(letters(fixture.sessionShape.min)))
        XCTAssertTrue(StationSecretShape.isSession(letters(fixture.sessionShape.max)))
        XCTAssertFalse(StationSecretShape.isSession(letters(fixture.sessionShape.max + 1)))

        // Only the URL-safe base64 alphabet: nothing that could end a header or start another.
        XCTAssertTrue(StationSecretShape.isSession(letters(38) + "A9_-"))
        for bad in [" ", "\r\n", ":", "+", "/", "=", "\u{00E9}"] {
            XCTAssertFalse(StationSecretShape.isSession(letters(41) + bad), bad)
            XCTAssertFalse(StationSecretShape.isDeviceToken(letters(41) + bad), bad)
        }
    }

    func testCredentialsNeedADeviceTokenAndDropASessionThatIsNotOne() throws {
        let fixture = try ProtocolFixture.load()
        let address = try XCTUnwrap(StationAddress(fixture.address))
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        XCTAssertNil(StationCredentials(address: address, pin: pin, deviceToken: "", session: nil))
        XCTAssertNil(
            StationCredentials(address: address, pin: pin, deviceToken: "short", session: fixture.session)
        )
        let unsigned = try XCTUnwrap(
            StationCredentials(
                address: address,
                pin: pin,
                deviceToken: fixture.deviceToken,
                session: "not a session"
            )
        )
        XCTAssertNil(unsigned.session)
    }

    func testWhatIsSaidGoesToSayAsItsTextWithItsId() throws {
        let fixture = try ProtocolFixture.load()
        let credentials = try fixture.credentials(session: "{session}")
        for kind in [OfflineOutboxQueue.EntryKind.say, .note] {
            let said = item("Water the plants.", kind: kind)
            let request = try XCTUnwrap(StationRequests.request(sending: said, with: credentials))
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.absoluteString, "https://127.0.0.1:47821/say")
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Authorization"),
                "Bearer \(fixture.deviceToken)"
            )
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Session"), fixture.session)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertEqual(request.timeoutInterval, 8)
            XCTAssertEqual(
                jsonObject(try XCTUnwrap(request.httpBody)),
                ["text": "Water the plants.", "id": said.id.uuidString] as NSDictionary
            )
        }
    }

    func testACommandGoesToTheCommandPathWithItsNameAndArguments() throws {
        let fixture = try ProtocolFixture.load()
        let credentials = try fixture.credentials(session: "{session}")

        let named = try XCTUnwrap(
            StationRequests.request(
                sending: item(
                    "export_render",
                    kind: .command,
                    commandName: "export_render",
                    commandArgs: ["format": "png"]
                ),
                with: credentials
            )
        )
        XCTAssertEqual(named.url?.absoluteString, "https://127.0.0.1:47821/api/command")
        XCTAssertEqual(
            jsonObject(try XCTUnwrap(named.httpBody)),
            (["command": "export_render", "args": ["format": "png"]] as [String: Any]) as NSDictionary
        )

        // With no name or arguments of its own, the text stands for both.
        let bare = try XCTUnwrap(
            StationRequests.request(sending: item("status", kind: .command), with: credentials)
        )
        XCTAssertEqual(
            jsonObject(try XCTUnwrap(bare.httpBody)),
            (["command": "status", "args": ["text": "status"]] as [String: Any]) as NSDictionary
        )
    }

    func testNoRequestIsBuiltWithoutASession() throws {
        let fixture = try ProtocolFixture.load()
        let signedOut = try fixture.credentials(session: nil)
        XCTAssertNil(StationRequests.request(sending: item("Water the plants."), with: signedOut))
        XCTAssertNil(StationRequests.post(path: "/say", json: ["text": "x"], credentials: signedOut))
    }
}
