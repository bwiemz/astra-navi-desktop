import Foundation
import Security
import XCTest
@testable import AstraStationCore

/// The certificate pin: what counts as one, and that a connection is kept only for the
/// pinned certificate and is never handed to the system's own trust.
final class PinnedSessionDelegateTests: XCTestCase {
    private func fixtureTrust(_ fixture: ProtocolFixture) throws -> SecTrust {
        let certificate = try XCTUnwrap(
            SecCertificateCreateWithData(nil, fixture.certificateDER as CFData),
            "the fixture's certificate is not DER"
        )
        var made: SecTrust?
        let status = SecTrustCreateWithCertificates(certificate, SecPolicyCreateBasicX509(), &made)
        XCTAssertEqual(status, errSecSuccess)
        let trust = try XCTUnwrap(made)
        // The system does not trust a certificate that signed itself, and says so here. Its
        // verdict is not what the pin goes by; evaluating only fills in the chain.
        _ = SecTrustEvaluateWithError(trust, nil)
        return trust
    }

    func testAPinIsAWholeSha256FingerprintAndNothingShorter() throws {
        let fixture = try ProtocolFixture.load()
        let hex = fixture.certificateSha256
        XCTAssertEqual(StationPin(hex)?.hex, hex)
        XCTAssertEqual(StationPin(hex.uppercased())?.hex, hex)

        // As the PC shows it: pairs of hex digits with colons between.
        var shown: [String] = []
        var rest = Substring(hex.uppercased())
        while !rest.isEmpty {
            shown.append(String(rest.prefix(2)))
            rest = rest.dropFirst(2)
        }
        XCTAssertEqual(shown.count, 32)
        XCTAssertEqual(StationPin(shown.joined(separator: ":"))?.hex, hex)
        XCTAssertEqual(StationPin("  \(hex)\n")?.hex, hex)

        XCTAssertNil(StationPin(""))
        XCTAssertNil(StationPin(String(hex.dropLast())))
        XCTAssertNil(StationPin(hex + "0"))
        XCTAssertNil(StationPin(String(hex.prefix(16))))
        XCTAssertNil(StationPin("g" + String(hex.dropFirst())))
        // Full-width digits are "hex digits" to Unicode and are not a fingerprint.
        XCTAssertNil(StationPin("\u{FF10}" + String(hex.dropFirst())))
    }

    func testThePinIsTheSha256OfTheCertificatesDerBytes() throws {
        let fixture = try ProtocolFixture.load()
        XCTAssertEqual(
            StationPin.fingerprint(ofCertificateDER: fixture.certificateDER),
            fixture.certificateSha256
        )
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let another = try XCTUnwrap(StationPin(fixture.anotherSha256))
        XCTAssertTrue(pin.matches(certificateDER: fixture.certificateDER))
        XCTAssertFalse(another.matches(certificateDER: fixture.certificateDER))

        var changed = fixture.certificateDER
        changed[changed.count - 1] ^= 0x01
        XCTAssertFalse(pin.matches(certificateDER: changed))
    }

    func testAServersTrustMatchesOnlyThePinnedCertificate() throws {
        let fixture = try ProtocolFixture.load()
        let trust = try fixtureTrust(fixture)
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let another = try XCTUnwrap(StationPin(fixture.anotherSha256))
        XCTAssertTrue(pin.matches(trust: trust))
        XCTAssertFalse(another.matches(trust: trust))

        XCTAssertTrue(
            PinnedSessionDelegate.evaluateServerTrust(trust, expectedHex: fixture.certificateSha256)
        )
        XCTAssertFalse(
            PinnedSessionDelegate.evaluateServerTrust(trust, expectedHex: fixture.anotherSha256)
        )
        XCTAssertFalse(PinnedSessionDelegate.evaluateServerTrust(trust, expectedHex: ""))
        // The first characters of the right fingerprint are not the fingerprint.
        XCTAssertFalse(
            PinnedSessionDelegate.evaluateServerTrust(
                trust,
                expectedHex: String(fixture.certificateSha256.prefix(32))
            )
        )
    }

    func testTheDelegateAcceptsThePinnedCertificateAndCancelsEverythingElse() throws {
        let fixture = try ProtocolFixture.load()
        let trust = try fixtureTrust(fixture)
        let serverTrust = NSURLAuthenticationMethodServerTrust

        let pinned = PinnedSessionDelegate(expectedSha256Hex: fixture.certificateSha256)
        XCTAssertEqual(pinned.pin?.hex, fixture.certificateSha256)
        let accepted = pinned.answer(toAuthenticationMethod: serverTrust, serverTrust: trust)
        XCTAssertEqual(accepted.0, .useCredential)
        XCTAssertNotNil(accepted.1)

        // Every way it can go wrong ends the connection. None is left to the system's own
        // handling, which would trust whatever the system trusts.
        let other = PinnedSessionDelegate(expectedSha256Hex: fixture.anotherSha256)
        let unpinned = PinnedSessionDelegate(pin: nil)
        let notAPin = PinnedSessionDelegate(expectedSha256Hex: "not a fingerprint")
        XCTAssertNil(notAPin.pin)
        let refusals = [
            other.answer(toAuthenticationMethod: serverTrust, serverTrust: trust),
            unpinned.answer(toAuthenticationMethod: serverTrust, serverTrust: trust),
            notAPin.answer(toAuthenticationMethod: serverTrust, serverTrust: trust),
            pinned.answer(toAuthenticationMethod: serverTrust, serverTrust: nil),
            pinned.answer(toAuthenticationMethod: NSURLAuthenticationMethodHTTPBasic, serverTrust: trust),
            pinned.answer(
                toAuthenticationMethod: NSURLAuthenticationMethodClientCertificate,
                serverTrust: trust
            ),
        ]
        for refusal in refusals {
            XCTAssertEqual(refusal.0, .cancelAuthenticationChallenge)
            XCTAssertNil(refusal.1)
        }
    }

    func testARedirectIsNotFollowed() throws {
        let fixture = try ProtocolFixture.load()
        let delegate = PinnedSessionDelegate(expectedSha256Hex: fixture.certificateSha256)
        let session = URLSession(configuration: StationTransport.configuration())
        defer { session.invalidateAndCancel() }
        let from = try XCTUnwrap(URL(string: "https://127.0.0.1:47821/say"))
        let to = try XCTUnwrap(URL(string: "https://127.0.0.1:47822/elsewhere"))
        // Never resumed: it only stands for the request being redirected.
        let task = session.dataTask(with: from)
        let response = try XCTUnwrap(
            HTTPURLResponse(
                url: from,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": to.absoluteString]
            )
        )
        var followed: URLRequest?? = .none
        delegate.urlSession(
            session,
            task: task,
            willPerformHTTPRedirection: response,
            newRequest: URLRequest(url: to)
        ) { request in
            followed = .some(request)
        }
        task.cancel()
        let answered = try XCTUnwrap(followed, "the delegate did not answer the redirect")
        XCTAssertNil(answered)
    }

    func testTheTransportsSessionIsPinnedAndKeepsNothing() throws {
        let fixture = try ProtocolFixture.load()
        let pin = try XCTUnwrap(StationPin(fixture.certificateSha256))
        let session = StationTransport.pinned.makeSession(pin)
        defer { session.invalidateAndCancel() }

        let delegate = try XCTUnwrap(session.delegate as? PinnedSessionDelegate)
        XCTAssertEqual(delegate.pin, pin)
        // The session really was made with the configuration that keeps nothing.
        XCTAssertFalse(session.configuration.httpShouldSetCookies)
        XCTAssertEqual(session.configuration.httpCookieAcceptPolicy, .never)
        XCTAssertEqual(session.configuration.requestCachePolicy, .reloadIgnoringLocalCacheData)
        XCTAssertEqual(session.configuration.timeoutIntervalForRequest, StationRequests.timeout)
        let configuration = StationTransport.configuration()
        XCTAssertNil(configuration.httpCookieStorage)
        XCTAssertFalse(configuration.httpShouldSetCookies)
        XCTAssertNil(configuration.urlCache)
        XCTAssertNil(configuration.urlCredentialStorage)
        XCTAssertEqual(configuration.requestCachePolicy, .reloadIgnoringLocalCacheData)
    }
}
