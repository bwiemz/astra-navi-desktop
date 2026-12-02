import CryptoKit
import Foundation
import LocalAuthentication

/// Face ID / Passcode attestation helper for minting `CrossDeviceApprovalToken` payloads on iOS.
public struct ApprovalTokenSigner: Sendable {
    public struct SignedApprovalToken: Codable, Sendable {
        public let tokenId: String
        public let approvalId: String
        public let actionDigest: String
        public let deviceId: String
        public let attestationType: String
        public let expiresAt: Int64
        public let signature: String
    }

    public init() {}

    public func authenticateAndSign(
        approvalId: String,
        actionDigest: String,
        deviceId: String,
        secretData: Data,
        reason: String = "Approve Astra Navi action"
    ) async throws -> SignedApprovalToken {
        let context = LAContext()
        var authError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {
            throw authError ?? NSError(domain: "AstraStation", code: -1, userInfo: [
                NSLocalizedDescriptionKey: "Device authentication unavailable.",
            ])
        }

        let passed = try await context.evaluatePolicy(
            .deviceOwnerAuthentication,
            localizedReason: reason
        )
        guard passed else {
            throw NSError(domain: "AstraStation", code: -2, userInfo: [
                NSLocalizedDescriptionKey: "Biometric attestation was not granted.",
            ])
        }

        let attestationType = context.biometryType == .none ? "pin" : "biometric"
        let tokenId = UUID().uuidString.lowercased()
        let expiresAt = Int64(Date().timeIntervalSince1970 * 1000) + 300_000
        let canonical =
            #"{"actionDigest":"\#(actionDigest.lowercased())","approvalId":"\#(approvalId)","attestationType":"\#(attestationType)","deviceId":"\#(deviceId)","expiresAt":\#(expiresAt),"tokenId":"\#(tokenId)"}"#
        let key = SymmetricKey(data: secretData)
        let mac = HMAC<SHA256>.authenticationCode(for: Data(canonical.utf8), using: key)
        let sig = Data(mac)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")

        return SignedApprovalToken(
            tokenId: tokenId,
            approvalId: approvalId,
            actionDigest: actionDigest.lowercased(),
            deviceId: deviceId,
            attestationType: attestationType,
            expiresAt: expiresAt,
            signature: sig
        )
    }
}
