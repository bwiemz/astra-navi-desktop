import Foundation

/// Typed WatchConnectivity proxy actions that an Apple Watch can ask its paired iPhone to
/// execute against the paired desktop Station over SHA-256 pinned TLS when the Watch lacks
/// direct Wi-Fi or Tailscale reachability.
public enum WatchRelayAction: String, Codable, Equatable, Sendable {
    case status
    case ptt
    case approve
    case deny
    case decideRecovery
    case handoffClaim
}

/// Typed errors enforced fail-closed by `WatchRelayCodec` and `WatchRelayExecutor`.
public enum WatchRelayError: Error, Equatable, Sendable {
    /// Attempted to relay a `pcOnly` or `sensitive` approval/recovery decision over WatchConnectivity.
    case pcOnlyRefused(String)
    /// Request or response exceeded the hard 64 KiB WatchConnectivity message ceiling.
    case payloadTooLarge(actualBytes: Int, maxBytes: Int)
    /// Missing or malformed action fields (e.g. invalid approval ID, empty PTT payload).
    case invalidRequest(String)
    /// Envelope could not be decoded.
    case decodingFailed
}

/// Request envelope sent from Apple Watch -> iPhone over `WatchConnectivity` (`sendMessage`).
///
/// Security & sizing invariants:
/// - Strictly refuses `pcOnly` / `sensitive` approval & recovery actions BEFORE transmission and on receipt.
/// - Enforces `maxPayloadBytes == 65_536` (`<= 64 KiB`) on both encode and decode.
/// - Never carries device tokens or `X-Session` secrets (the iPhone reads its own Keychain/memory store).
/// - Names the PC it is for. The iPhone may have been paired with another one a moment ago, and what
///   was said or decided for one PC is never done at the next.
public struct WatchRelayRequest: Codable, Equatable, Sendable {
    /// Hard 64 KiB cap for WatchConnectivity interactive messages.
    public static let maxPayloadBytes = 64 * 1024
    /// Top-level `WCSession.sendMessage` dictionary key carrying encoded `WatchRelayRequest` bytes.
    public static let messageKey = "astraWatchRelayRequest"
    /// Top-level `WCSession` reply dictionary key carrying encoded `WatchRelayResponse` bytes.
    public static let responseKey = "astraWatchRelayResponse"

    /// For words it is their message id, so that the PC knows them again (`StationRequests.messageIdKey`).
    public let requestId: String
    public let action: WatchRelayAction
    /// The certificate fingerprint of the PC this is for: public pairing metadata, never a secret.
    /// Only a look at how things stand may leave it out, on a watch that knows no PC yet.
    public let station: String?
    public let text: String?
    public let audioBase64: String?
    public let mimeType: String?
    public let approvalId: String?
    public let proposalId: String?
    public let taskId: String?
    public let allow: Bool?
    public let ticketId: String?
    public let pcOnly: Bool
    public let sensitive: Bool
    public let metadataText: String?
    public let waitForReplyMs: Int?

    private enum CodingKeys: String, CodingKey {
        case requestId
        case action
        case station
        case text
        case audioBase64
        case mimeType
        case approvalId
        case proposalId
        case taskId
        case allow
        case ticketId
        case pcOnly
        case sensitive
        case metadataText
        case waitForReplyMs
    }

    public init(
        requestId: String = UUID().uuidString,
        action: WatchRelayAction,
        station: String? = nil,
        text: String? = nil,
        audioBase64: String? = nil,
        mimeType: String? = nil,
        approvalId: String? = nil,
        proposalId: String? = nil,
        taskId: String? = nil,
        allow: Bool? = nil,
        ticketId: String? = nil,
        pcOnly: Bool = false,
        sensitive: Bool = false,
        metadataText: String? = nil,
        waitForReplyMs: Int? = nil
    ) {
        self.requestId = requestId
        self.action = action
        self.station = station
        self.text = text
        self.audioBase64 = audioBase64
        self.mimeType = mimeType
        self.approvalId = approvalId
        self.proposalId = proposalId
        self.taskId = taskId
        self.allow = allow
        self.ticketId = ticketId
        self.pcOnly = pcOnly
        self.sensitive = sensitive
        self.metadataText = metadataText
        self.waitForReplyMs = waitForReplyMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try c.decodeIfPresent(String.self, forKey: .requestId) ?? ""
        action = try c.decode(WatchRelayAction.self, forKey: .action)
        station = try c.decodeIfPresent(String.self, forKey: .station)
        text = try c.decodeIfPresent(String.self, forKey: .text)
        audioBase64 = try c.decodeIfPresent(String.self, forKey: .audioBase64)
        mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType)
        approvalId = try c.decodeIfPresent(String.self, forKey: .approvalId)
        proposalId = try c.decodeIfPresent(String.self, forKey: .proposalId)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        allow = try c.decodeIfPresent(Bool.self, forKey: .allow)
        ticketId = try c.decodeIfPresent(String.self, forKey: .ticketId)
        pcOnly = try c.decodeIfPresent(Bool.self, forKey: .pcOnly) ?? false
        sensitive = try c.decodeIfPresent(Bool.self, forKey: .sensitive) ?? false
        metadataText = try c.decodeIfPresent(String.self, forKey: .metadataText)
        waitForReplyMs = try c.decodeIfPresent(Int.self, forKey: .waitForReplyMs)
    }

    /// True when this request attempts to approve or decide a `pcOnly` / sensitive action over
    /// WatchConnectivity (strictly refused fail-closed on both Watch and iPhone).
    public var isPcOnlyBlocked: Bool {
        let isDecisionAction = (action == .approve || action == .decideRecovery)
        guard isDecisionAction else { return false }
        if pcOnly || sensitive {
            return true
        }
        return HybridRecoveryProposal.matchesPcOnlyText([
            metadataText ?? "",
            text ?? "",
        ])
    }
}

/// Response envelope returned from iPhone -> Apple Watch over `WatchConnectivity` (`replyHandler`).
public struct WatchRelayResponse: Codable, Equatable, Sendable {
    public let requestId: String
    public let ok: Bool
    public let statusCode: Int
    public let errorCode: String?
    public let message: String?
    public let companionState: CompanionState?
    public let pendingHandoff: PendingHandoffCard?
    public let pttResponse: PushToTalkResponse?
    public let handoffClaim: HandoffClaimResponse?
    public let recoveryAct: MissionInboxActResponse?
    public let liveActivityState: AstraLiveActivitySnapshotState?

    private enum CodingKeys: String, CodingKey {
        case requestId
        case ok
        case statusCode
        case errorCode
        case message
        case companionState
        case pendingHandoff
        case pttResponse
        case handoffClaim
        case recoveryAct
        case liveActivityState
    }

    public init(
        requestId: String,
        ok: Bool,
        statusCode: Int,
        errorCode: String? = nil,
        message: String? = nil,
        companionState: CompanionState? = nil,
        pendingHandoff: PendingHandoffCard? = nil,
        pttResponse: PushToTalkResponse? = nil,
        handoffClaim: HandoffClaimResponse? = nil,
        recoveryAct: MissionInboxActResponse? = nil,
        liveActivityState: AstraLiveActivitySnapshotState? = nil
    ) {
        self.requestId = requestId
        self.ok = ok
        self.statusCode = statusCode
        self.errorCode = errorCode
        self.message = message
        self.companionState = companionState
        self.pendingHandoff = pendingHandoff
        self.pttResponse = pttResponse
        self.handoffClaim = handoffClaim
        self.recoveryAct = recoveryAct
        self.liveActivityState = liveActivityState
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try c.decodeIfPresent(String.self, forKey: .requestId) ?? ""
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        statusCode = try c.decodeIfPresent(Int.self, forKey: .statusCode) ?? 500
        errorCode = try c.decodeIfPresent(String.self, forKey: .errorCode)
        message = try c.decodeIfPresent(String.self, forKey: .message)
        companionState = try c.decodeIfPresent(CompanionState.self, forKey: .companionState)
        pendingHandoff = try c.decodeIfPresent(PendingHandoffCard.self, forKey: .pendingHandoff)
        pttResponse = try c.decodeIfPresent(PushToTalkResponse.self, forKey: .pttResponse)
        handoffClaim = try c.decodeIfPresent(HandoffClaimResponse.self, forKey: .handoffClaim)
        recoveryAct = try c.decodeIfPresent(MissionInboxActResponse.self, forKey: .recoveryAct)
        liveActivityState = try c.decodeIfPresent(AstraLiveActivitySnapshotState.self, forKey: .liveActivityState)
    }

    public static func failure(
        requestId: String,
        statusCode: Int,
        errorCode: String,
        message: String
    ) -> WatchRelayResponse {
        WatchRelayResponse(
            requestId: requestId,
            ok: false,
            statusCode: statusCode,
            errorCode: errorCode,
            message: message
        )
    }

    public static func failure(requestId: String, error: WatchRelayError) -> WatchRelayResponse {
        switch error {
        case let .pcOnlyRefused(reason):
            return failure(
                requestId: requestId,
                statusCode: 403,
                errorCode: HybridRecoveryClient.pcOnlyErrorCode,
                message: reason
            )
        case let .payloadTooLarge(actual, maxBytes):
            return failure(
                requestId: requestId,
                statusCode: 413,
                errorCode: "payload-too-large",
                message: "Watch relay payload (\(actual) bytes) exceeds the \(maxBytes)-byte cap."
            )
        case let .invalidRequest(reason):
            return failure(
                requestId: requestId,
                statusCode: 400,
                errorCode: "invalid-request",
                message: reason
            )
        case .decodingFailed:
            return failure(
                requestId: requestId,
                statusCode: 400,
                errorCode: "decoding-failed",
                message: "Could not decode Watch relay message."
            )
        }
    }
}

/// Fail-closed encoder, decoder, validator, and secret-free log redactor for WatchConnectivity proxy messages.
public enum WatchRelayCodec {
    /// Validates action invariants BEFORE transmission and upon receipt on the iPhone.
    public static func validate(_ request: WatchRelayRequest) -> Result<Void, WatchRelayError> {
        let cleanId = request.requestId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else {
            return .failure(.invalidRequest("Watch relay requestId is required."))
        }
        if request.isPcOnlyBlocked {
            return .failure(.pcOnlyRefused(HybridRecoveryProposal.pcOnlyDefaultReason))
        }
        let namesNone = request.action == .status && request.station == nil
        guard namesNone || request.station.flatMap({ StationPin($0) }) != nil else {
            return .failure(
                .invalidRequest("The watch didn't say which PC this is for. Update Astra on the watch.")
            )
        }
        switch request.action {
        case .status:
            return .success(())
        case .ptt:
            let hasText = !(request.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            let hasAudio = !(request.audioBase64?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            guard hasText || hasAudio else {
                return .failure(.invalidRequest("Watch PTT relay requires text or audioBase64."))
            }
            return .success(())
        case .approve, .deny:
            guard let approvalId = request.approvalId,
                  ApprovalCard.isValidApprovalId(approvalId)
            else {
                return .failure(.invalidRequest("Valid approvalId is required."))
            }
            return .success(())
        case .decideRecovery:
            let cleanProposal = request.proposalId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !cleanProposal.isEmpty, request.allow != nil else {
                return .failure(.invalidRequest("proposalId and allow are required for decideRecovery."))
            }
            return .success(())
        case .handoffClaim:
            let cleanTicket = request.ticketId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !cleanTicket.isEmpty else {
                return .failure(.invalidRequest("ticketId is required for handoffClaim."))
            }
            return .success(())
        }
    }

    /// Validates and encodes a `WatchRelayRequest` enforcing the `<= 64 KiB` ceiling.
    public static func encodeRequest(_ request: WatchRelayRequest) -> Result<Data, WatchRelayError> {
        if case let .failure(err) = validate(request) {
            return .failure(err)
        }
        guard let data = try? JSONEncoder().encode(request) else {
            return .failure(.invalidRequest("Failed to encode WatchRelayRequest."))
        }
        guard data.count <= WatchRelayRequest.maxPayloadBytes else {
            return .failure(
                .payloadTooLarge(actualBytes: data.count, maxBytes: WatchRelayRequest.maxPayloadBytes)
            )
        }
        return .success(data)
    }

    /// Decodes and validates a `WatchRelayRequest`, rejecting `> 64 KiB` payloads and `pcOnly` actions.
    public static func decodeRequest(from data: Data) -> Result<WatchRelayRequest, WatchRelayError> {
        guard data.count <= WatchRelayRequest.maxPayloadBytes else {
            return .failure(
                .payloadTooLarge(actualBytes: data.count, maxBytes: WatchRelayRequest.maxPayloadBytes)
            )
        }
        guard let decoded = try? JSONDecoder().decode(WatchRelayRequest.self, from: data) else {
            return .failure(.decodingFailed)
        }
        if case let .failure(err) = validate(decoded) {
            return .failure(err)
        }
        return .success(decoded)
    }

    /// Encodes a `WatchRelayResponse` enforcing the `<= 64 KiB` ceiling.
    public static func encodeResponse(_ response: WatchRelayResponse) -> Result<Data, WatchRelayError> {
        guard let data = try? JSONEncoder().encode(response) else {
            return .failure(.invalidRequest("Failed to encode WatchRelayResponse."))
        }
        guard data.count <= WatchRelayRequest.maxPayloadBytes else {
            return .failure(
                .payloadTooLarge(actualBytes: data.count, maxBytes: WatchRelayRequest.maxPayloadBytes)
            )
        }
        return .success(data)
    }

    /// Decodes a `WatchRelayResponse`, rejecting `> 64 KiB` payloads fail-closed.
    public static func decodeResponse(from data: Data) -> Result<WatchRelayResponse, WatchRelayError> {
        guard data.count <= WatchRelayRequest.maxPayloadBytes else {
            return .failure(
                .payloadTooLarge(actualBytes: data.count, maxBytes: WatchRelayRequest.maxPayloadBytes)
            )
        }
        guard let decoded = try? JSONDecoder().decode(WatchRelayResponse.self, from: data) else {
            return .failure(.decodingFailed)
        }
        return .success(decoded)
    }

    /// Packs a validated `WatchRelayRequest` into a `WCSession.sendMessage` dictionary.
    public static func toWatchMessage(_ request: WatchRelayRequest) -> Result<[String: Any], WatchRelayError> {
        switch encodeRequest(request) {
        case let .success(data):
            return .success([WatchRelayRequest.messageKey: data])
        case let .failure(err):
            return .failure(err)
        }
    }

    /// Extracts a `WatchRelayRequest` from a `WCSession` message dictionary, returning `nil` if
    /// the message is not a relay request (e.g. a credential hand-over payload).
    public static func request(fromWatchMessage message: [String: Any]) -> Result<WatchRelayRequest, WatchRelayError>? {
        guard let raw = message[WatchRelayRequest.messageKey] else {
            return nil
        }
        guard let data = raw as? Data else {
            return .failure(.decodingFailed)
        }
        return decodeRequest(from: data)
    }

    /// Packs a `WatchRelayResponse` into a `WCSession` reply dictionary (degrading cleanly if oversized).
    public static func toWatchReply(_ response: WatchRelayResponse) -> [String: Any] {
        switch encodeResponse(response) {
        case let .success(data):
            return [WatchRelayRequest.responseKey: data]
        case let .failure(err):
            let fallback = WatchRelayResponse.failure(requestId: response.requestId, error: err)
            let data = (try? JSONEncoder().encode(fallback)) ?? Data()
            return [WatchRelayRequest.responseKey: data]
        }
    }

    /// Extracts a `WatchRelayResponse` from a `WCSession` reply dictionary.
    public static func response(fromWatchReply reply: [String: Any]) -> Result<WatchRelayResponse, WatchRelayError> {
        guard let data = reply[WatchRelayRequest.responseKey] as? Data else {
            return .failure(.decodingFailed)
        }
        return decodeResponse(from: data)
    }

    /// Secret-free, prose-free audit summary safe for diagnostic logging.
    /// Never includes device tokens, session strings, audio data, or user message text.
    public static func redactForLog(_ request: WatchRelayRequest) -> String {
        let shortId = String(request.requestId.prefix(8))
        return "watch-relay action=\(request.action.rawValue) id=\(shortId) pcOnlyBlocked=\(request.isPcOnlyBlocked)"
    }
}

/// Executes validated `WatchRelayRequest`s on the paired iPhone using `StationTransport.pinned`
/// (SHA-256 leaf-certificate pinning) so an Apple Watch without direct Wi-Fi or Tailscale can
/// still poll status, send Push-to-Talk, claim handoffs, and act on non-`pcOnly` cards safely.
public actor WatchRelayExecutor {
    /// Answers a request that is for another PC than the one this iPhone is paired with now.
    public static let otherStationErrorCode = "other-station"
    static let otherStationNotice = "Your iPhone is paired with another PC now. Nothing was sent."

    private let approvalClient: WatchApprovalClient
    private let pttController: WatchPTTController

    public init(
        approvalClient: WatchApprovalClient = WatchApprovalClient(),
        pttController: WatchPTTController = WatchPTTController()
    ) {
        self.approvalClient = approvalClient
        self.pttController = pttController
    }

    /// `source` gives one pairing only (`PairedStation`): what is done here stays with the PC that
    /// was looked at first.
    public func execute(
        _ request: WatchRelayRequest,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned,
        liveActivityState: AstraLiveActivitySnapshotState? = nil
    ) async -> WatchRelayResponse {
        if case let .failure(err) = WatchRelayCodec.validate(request) {
            return WatchRelayResponse.failure(requestId: request.requestId, error: err)
        }
        if let station = request.station,
           let paired = await source.credentials()?.pin,
           paired != StationPin(station)
        {
            return .failure(
                requestId: request.requestId,
                statusCode: 409,
                errorCode: Self.otherStationErrorCode,
                message: Self.otherStationNotice
            )
        }

        switch request.action {
        case .status:
            let stateOutcome = await approvalClient.fetchCompanionState(
                requireSession: false,
                using: source,
                transport: transport
            )
            let handoffOutcome = await approvalClient.fetchPendingHandoff(
                using: source,
                transport: transport
            )
            let pendingCard: PendingHandoffCard?
            if case let .ok(resp) = handoffOutcome {
                pendingCard = resp.pending
            } else {
                pendingCard = nil
            }
            switch stateOutcome {
            case let .ok(state):
                return WatchRelayResponse(
                    requestId: request.requestId,
                    ok: true,
                    statusCode: 200,
                    companionState: state,
                    pendingHandoff: pendingCard,
                    liveActivityState: liveActivityState ?? AstraLiveActivitySnapshotState.load()
                )
            case .unpaired:
                return .failure(
                    requestId: request.requestId,
                    statusCode: 401,
                    errorCode: "unpaired",
                    message: OfflineOutboxQueue.notPairedNotice
                )
            case let .signInRequired(reason):
                return .failure(
                    requestId: request.requestId,
                    statusCode: 401,
                    errorCode: "sign-in",
                    message: reason
                )
            case let .refused(status, reason):
                return .failure(
                    requestId: request.requestId,
                    statusCode: status,
                    errorCode: "refused",
                    message: reason
                )
            case let .unreachable(reason):
                return .failure(
                    requestId: request.requestId,
                    statusCode: 503,
                    errorCode: "unreachable",
                    message: reason
                )
            }

        case .ptt:
            let waitMs = request.waitForReplyMs ?? WatchPTTController.defaultWaitForReplyMs
            let id = UUID(uuidString: request.requestId) ?? UUID()
            let outcome: PTTOutcome
            if let audioB64 = request.audioBase64,
               !audioB64.isEmpty,
               let audioData = Data(base64Encoded: audioB64)
            {
                outcome = await pttController.sendAudio(
                    audioData,
                    id: id,
                    mimeType: request.mimeType ?? "audio/wav",
                    mode: .binaryWav,
                    waitForReplyMs: waitMs,
                    using: source,
                    transport: transport
                )
            } else if let text = request.text {
                outcome = await pttController.sendText(
                    text,
                    id: id,
                    waitForReplyMs: waitMs,
                    using: source,
                    transport: transport
                )
            } else {
                return .failure(
                    requestId: request.requestId,
                    error: .invalidRequest("Watch PTT relay requires text or valid base64 audio.")
                )
            }
            return mapPTTOutcome(outcome, requestId: request.requestId)

        case .approve, .deny:
            guard let approvalId = request.approvalId else {
                return .failure(requestId: request.requestId, error: .invalidRequest("Missing approvalId."))
            }
            let allow = (request.action == .approve)
            let outcome = await approvalClient.submitApproval(
                id: approvalId,
                allow: allow,
                using: source,
                transport: transport
            )
            return mapApprovalOutcome(outcome, requestId: request.requestId)

        case .decideRecovery:
            guard let proposalId = request.proposalId, let allow = request.allow else {
                return .failure(requestId: request.requestId, error: .invalidRequest("Missing proposalId or allow."))
            }
            let result = await approvalClient.decideRecovery(
                proposalId: proposalId,
                allow: allow,
                taskId: request.taskId,
                using: source,
                transport: transport
            )
            return mapRecoveryResult(result, requestId: request.requestId)

        case .handoffClaim:
            guard let ticketId = request.ticketId else {
                return .failure(requestId: request.requestId, error: .invalidRequest("Missing ticketId."))
            }
            let outcome = await approvalClient.claimHandoff(
                ticketId: ticketId,
                endpoint: .mobile,
                using: source,
                transport: transport
            )
            return mapHandoffOutcome(outcome, requestId: request.requestId)
        }
    }

    private func mapPTTOutcome(_ outcome: PTTOutcome, requestId: String) -> WatchRelayResponse {
        switch outcome {
        case let .replied(resp):
            return WatchRelayResponse(requestId: requestId, ok: true, statusCode: 200, pttResponse: resp)
        case let .accepted(resp):
            return WatchRelayResponse(requestId: requestId, ok: true, statusCode: 202, pttResponse: resp)
        case .queuedOffline:
            return WatchRelayResponse(
                requestId: requestId,
                ok: true,
                statusCode: 202,
                message: "Queued on paired iPhone outbox."
            )
        case .unpaired:
            return .failure(requestId: requestId, statusCode: 401, errorCode: "unpaired", message: OfflineOutboxQueue.notPairedNotice)
        case let .signInRequired(reason):
            return .failure(requestId: requestId, statusCode: 401, errorCode: "sign-in", message: reason)
        case let .payloadInvalid(reason):
            return .failure(requestId: requestId, statusCode: 400, errorCode: "invalid-payload", message: reason)
        case let .refused(status, reason):
            return .failure(requestId: requestId, statusCode: status, errorCode: "refused", message: reason)
        case let .unreachable(reason):
            return .failure(requestId: requestId, statusCode: 503, errorCode: "unreachable", message: reason)
        }
    }

    private func mapApprovalOutcome(_ outcome: ApprovalSubmitOutcome, requestId: String) -> WatchRelayResponse {
        switch outcome {
        case let .settled(id, allow):
            return WatchRelayResponse(
                requestId: requestId,
                ok: true,
                statusCode: 200,
                message: allow ? "Approved \(id)." : "Denied \(id)."
            )
        case let .alreadySettled(reason):
            return .failure(requestId: requestId, statusCode: 409, errorCode: "already-settled", message: reason)
        case .inFlight:
            return .failure(requestId: requestId, statusCode: 409, errorCode: "in-flight", message: "Approval already in flight.")
        case .queuedOffline:
            return WatchRelayResponse(requestId: requestId, ok: true, statusCode: 202, message: "Decision queued on iPhone.")
        case .invalidApprovalId:
            return .failure(requestId: requestId, statusCode: 400, errorCode: "invalid-approval-id", message: "Invalid approval ID.")
        case let .pcOnlyApproval(reason):
            return .failure(requestId: requestId, statusCode: 403, errorCode: HybridRecoveryClient.pcOnlyErrorCode, message: reason)
        case .freshBiometricRequired:
            return .failure(
                requestId: requestId,
                statusCode: 401,
                errorCode: "fresh-biometric",
                message: "Fresh biometric verification (<= 5m) required on iPhone."
            )
        case .unpaired:
            return .failure(requestId: requestId, statusCode: 401, errorCode: "unpaired", message: OfflineOutboxQueue.notPairedNotice)
        case let .signInRequired(reason):
            return .failure(requestId: requestId, statusCode: 401, errorCode: "sign-in", message: reason)
        case let .refused(status, reason):
            return .failure(requestId: requestId, statusCode: status, errorCode: "refused", message: reason)
        case let .unreachable(reason):
            return .failure(requestId: requestId, statusCode: 503, errorCode: "unreachable", message: reason)
        }
    }

    private func mapRecoveryResult(
        _ result: Result<MissionInboxActResponse, HybridRecoveryError>,
        requestId: String
    ) -> WatchRelayResponse {
        switch result {
        case let .success(actResp):
            return WatchRelayResponse(
                requestId: requestId,
                ok: true,
                statusCode: 200,
                message: actResp.message,
                recoveryAct: actResp
            )
        case let .failure(.pcOnlyApproval(reason)):
            return .failure(requestId: requestId, statusCode: 403, errorCode: HybridRecoveryClient.pcOnlyErrorCode, message: reason)
        case .failure(.freshBiometricRequired):
            return .failure(
                requestId: requestId,
                statusCode: 401,
                errorCode: "fresh-biometric",
                message: "Fresh biometric verification (<= 5m) required on iPhone."
            )
        case let .failure(.maxAttemptsExceeded(_, maxAttempts)):
            return .failure(
                requestId: requestId,
                statusCode: 409,
                errorCode: "max-attempts",
                message: "Recovery attempt limit (\(maxAttempts)/\(maxAttempts)) reached."
            )
        case let .failure(.ownerOnlyForbidden(reason)):
            return .failure(requestId: requestId, statusCode: 403, errorCode: "owner-only", message: reason)
        case let .failure(.signInRequired(reason)):
            return .failure(requestId: requestId, statusCode: 401, errorCode: "sign-in", message: reason)
        case let .failure(.conflict(reason)):
            return .failure(requestId: requestId, statusCode: 409, errorCode: "conflict", message: reason)
        case .failure(.unpaired):
            return .failure(requestId: requestId, statusCode: 401, errorCode: "unpaired", message: OfflineOutboxQueue.notPairedNotice)
        case let .failure(.refused(status, reason)):
            return .failure(requestId: requestId, statusCode: status, errorCode: "refused", message: reason)
        case let .failure(.unreachable(reason)):
            return .failure(requestId: requestId, statusCode: 503, errorCode: "unreachable", message: reason)
        }
    }

    private func mapHandoffOutcome(_ outcome: HandoffClaimOutcome, requestId: String) -> WatchRelayResponse {
        switch outcome {
        case let .claimed(resp):
            return WatchRelayResponse(requestId: requestId, ok: true, statusCode: 200, handoffClaim: resp)
        case let .alreadyClaimedOrExpired(reason):
            return .failure(requestId: requestId, statusCode: 409, errorCode: "handoff-conflict", message: reason)
        case let .blocked(reason, message):
            return .failure(requestId: requestId, statusCode: 403, errorCode: reason, message: message)
        case .unpaired:
            return .failure(requestId: requestId, statusCode: 401, errorCode: "unpaired", message: OfflineOutboxQueue.notPairedNotice)
        case let .signInRequired(reason):
            return .failure(requestId: requestId, statusCode: 401, errorCode: "sign-in", message: reason)
        case let .ownerOnlyForbidden(reason):
            return .failure(requestId: requestId, statusCode: 403, errorCode: "owner-only", message: reason)
        case let .refused(status, reason):
            return .failure(requestId: requestId, statusCode: status, errorCode: "refused", message: reason)
        case let .unreachable(reason):
            return .failure(requestId: requestId, statusCode: 503, errorCode: "unreachable", message: reason)
        }
    }
}
