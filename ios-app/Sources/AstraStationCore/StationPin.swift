import CryptoKit
import Foundation
import Security

/// The paired Station's certificate, named by the SHA-256 of its DER bytes: 64 hex digits.
///
/// The Station's certificate is one it made itself, so no authority vouches for it. What is
/// trusted instead is this fingerprint, compared at pairing with the one shown on the PC.
/// There is no shorter form and no fallback: a value that is not a whole fingerprint is not
/// a pin, and without a pin nothing is sent.
public struct StationPin: Equatable, Sendable {
    /// 64 lowercase hex digits.
    public let hex: String

    /// Nil unless `text` is a whole SHA-256 fingerprint. Colons and spaces are allowed, as
    /// the PC shows it (`AB:CD:...`).
    public init?(_ text: String) {
        let cleaned = text.lowercased().filter { $0 != ":" && !$0.isWhitespace }
        guard cleaned.count == 64, cleaned.allSatisfy({ $0.isASCII && $0.isHexDigit }) else {
            return nil
        }
        hex = cleaned
    }

    /// The fingerprint of a certificate given as DER bytes, as 64 lowercase hex digits.
    public static func fingerprint(ofCertificateDER der: Data) -> String {
        SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
    }

    /// True when `der` is the pinned certificate itself.
    public func matches(certificateDER der: Data) -> Bool {
        Self.constantTimeEqual(Self.fingerprint(ofCertificateDER: der), hex)
    }

    /// True when the certificate the server presented (the first of its chain) is the pinned
    /// one. The system's own verdict on the chain is neither asked for nor used.
    public func matches(trust: SecTrust) -> Bool {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first
        else {
            return false
        }
        return matches(certificateDER: SecCertificateCopyData(leaf) as Data)
    }

    private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0 ..< ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }
}
