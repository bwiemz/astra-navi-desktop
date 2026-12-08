import Foundation
import Security

/// Lets a `URLSession` talk to the paired Station and to nothing else: the server's
/// certificate must be the one whose SHA-256 fingerprint was stored at pairing.
///
/// It never falls back to the system's trust: a challenge that is not about the server's
/// certificate, a certificate that is not the pinned one, and a delegate made without a
/// pin all end the connection.
public final class PinnedSessionDelegate: NSObject, URLSessionTaskDelegate {
    /// The pinned certificate, or nil: then every connection is refused.
    public let pin: StationPin?

    public init(pin: StationPin?) {
        self.pin = pin
        super.init()
    }

    /// - Parameter expectedSha256Hex: the fingerprint as typed or scanned at pairing. One
    ///   that is not a whole SHA-256 fingerprint pins nothing, and every connection fails.
    public convenience init(expectedSha256Hex: String) {
        self.init(pin: StationPin(expectedSha256Hex))
    }

    /// Alias accepting `expectedPinHex:` for streaming WebSocket and HTTP callers.
    public convenience init(expectedPinHex: String) {
        self.init(pin: StationPin(expectedPinHex))
    }

    public static func evaluateServerTrust(_ trust: SecTrust, expectedHex: String) -> Bool {
        guard let pin = StationPin(expectedHex) else { return false }
        return pin.matches(trust: trust)
    }

    /// What to answer a TLS challenge with. Only a server-trust challenge showing the pinned
    /// certificate is accepted; everything else is cancelled, never left to the system.
    public func answer(
        toAuthenticationMethod method: String,
        serverTrust: SecTrust?
    ) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard method == NSURLAuthenticationMethodServerTrust,
              let trust = serverTrust,
              let pin,
              pin.matches(trust: trust)
        else {
            return (.cancelAuthenticationChallenge, nil)
        }
        return (.useCredential, URLCredential(trust: trust))
    }

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = answer(
            toAuthenticationMethod: challenge.protectionSpace.authenticationMethod,
            serverTrust: challenge.protectionSpace.serverTrust
        )
        completionHandler(disposition, credential)
    }

    /// The Station never redirects. A redirect is not followed, so the device's token and
    /// session are never sent on to another address; the 3xx itself is the answer.
    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
