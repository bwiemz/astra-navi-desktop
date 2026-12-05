#if os(iOS)
import AstraStationCore
import AVFoundation
import Foundation

/// Bounded single-use camera borrow adapter for Astra Station iOS (`POST /api/camera/upload`).
public final class CameraBorrowBridge: NSObject, Sendable {
    public enum Purpose: String, Codable, Sendable {
        case documentScan = "document_scan"
        case twoFactorQr = "two_factor_qr"
        case snapshot = "snapshot"
    }

    public struct BorrowResponse: Codable, Sendable {
        public let ok: Bool
        public let requestId: String
        public let mimeType: String?
        public let dataBase64: String?
        public let error: String?
    }

    public static let maxUploadBytes = 4 * 1024 * 1024

    public func isCameraAuthorized() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return true
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: .video)
        default:
            return false
        }
    }

    public func uploadCapturedFrame(
        requestId: String,
        jpegData: Data,
        to baseURL: URL,
        bearerToken: String,
        sessionToken: String,
        // No default: the caller passes a session whose delegate is a `PinnedSessionDelegate`
        // for the paired certificate (`StationTransport.pinned`). There is no unpinned way.
        pinnedSession: URLSession
    ) async -> BorrowResponse {
        guard OfflineOutboxQueue.isPrivateLanURL(baseURL) else {
            return BorrowResponse(
                ok: false,
                requestId: requestId,
                mimeType: nil,
                dataBase64: nil,
                error: "Refused camera upload to non-LAN Station URL."
            )
        }
        guard jpegData.count <= Self.maxUploadBytes else {
            return BorrowResponse(
                ok: false,
                requestId: requestId,
                mimeType: nil,
                dataBase64: nil,
                error: "Captured frame exceeded 4 MiB limit."
            )
        }

        let uploadURL = baseURL.appendingPathComponent("api/camera/upload")
        var request = URLRequest(url: uploadURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue(sessionToken, forHTTPHeaderField: "X-Session")

        let b64 = jpegData.base64EncodedString()
        let payload: [String: Any] = [
            "requestId": requestId,
            "mimeType": "image/jpeg",
            "dataBase64": b64,
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
            return BorrowResponse(
                ok: false,
                requestId: requestId,
                mimeType: nil,
                dataBase64: nil,
                error: "Failed to encode camera upload payload."
            )
        }
        request.httpBody = body

        do {
            let (_, response) = try await pinnedSession.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200 ..< 300).contains(code) {
                return BorrowResponse(
                    ok: true,
                    requestId: requestId,
                    mimeType: "image/jpeg",
                    dataBase64: nil,
                    error: nil
                )
            }
            return BorrowResponse(
                ok: false,
                requestId: requestId,
                mimeType: nil,
                dataBase64: nil,
                error: "Station rejected camera upload with status \(code)."
            )
        } catch {
            return BorrowResponse(
                ok: false,
                requestId: requestId,
                mimeType: nil,
                dataBase64: nil,
                error: error.localizedDescription
            )
        }
    }
}
#endif
