import Foundation
import Security

/// Audio codec negotiated over the pinned `wss://.../api/voice/stream` voice transport.
public enum VoiceStreamCodec: String, Codable, Equatable, Sendable {
    case opus
    case pcm16
}

/// What her spoken reply is sent as. It is asked for in `start` and named by the Station in
/// `started`; it is not what this phone sends itself, so nothing may be guessed from that.
public struct VoiceReplyFormat: Equatable, Sendable {
    /// PCM16 at the rate her voice is made at. The Station has no Opus encoder.
    public static let requested = VoiceReplyFormat(codec: .pcm16, sampleRate: 24_000)

    public let codec: VoiceStreamCodec
    public let sampleRate: Int

    public init(codec: VoiceStreamCodec, sampleRate: Int) {
        self.codec = codec
        self.sampleRate = sampleRate
    }

    /// The format to expect before the Station named one, or when it is too old to name it: such
    /// a Station sends PCM16 at the rate of the turn. In an Opus turn that would be taken for
    /// Opus, so there is no format and its sound is not played.
    static func assumed(for config: VoiceStreamConfig) -> VoiceReplyFormat? {
        config.codec == .pcm16
            ? VoiceReplyFormat(codec: .pcm16, sampleRate: config.sampleRate)
            : nil
    }
}

/// Wire configuration for 20 ms streaming voice over `/api/voice/stream`.
public struct VoiceStreamConfig: Codable, Equatable, Sendable {
    public static let opusSampleRate = 48_000
    public static let pcmFallbackSampleRate = 16_000
    public static let frameDurationMs = 20
    public static let opusFrameSamples = 960
    public static let opusFramePcm16Bytes = 1_920
    public static let maxAllowedFrameBytes = 65_536

    public let codec: VoiceStreamCodec
    public let sampleRate: Int
    public let frameMs: Int
    public let maxIncomingFrameBytes: Int

    private enum CodingKeys: String, CodingKey {
        case codec
        case sampleRate
        case frameMs
        case maxIncomingFrameBytes
    }

    public init(
        codec: VoiceStreamCodec = .opus,
        sampleRate: Int = VoiceStreamConfig.opusSampleRate,
        frameMs: Int = VoiceStreamConfig.frameDurationMs,
        maxIncomingFrameBytes: Int = VoiceStreamConfig.maxAllowedFrameBytes
    ) {
        self.codec = codec
        self.sampleRate = sampleRate > 0 ? sampleRate : Self.opusSampleRate
        self.frameMs = frameMs > 0 ? frameMs : Self.frameDurationMs
        self.maxIncomingFrameBytes = min(Self.maxAllowedFrameBytes, max(1_024, maxIncomingFrameBytes))
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        codec = try c.decodeIfPresent(VoiceStreamCodec.self, forKey: .codec) ?? .opus
        let rawRate = try c.decodeIfPresent(Int.self, forKey: .sampleRate) ?? Self.opusSampleRate
        sampleRate = rawRate > 0 ? rawRate : Self.opusSampleRate
        let rawFrame = try c.decodeIfPresent(Int.self, forKey: .frameMs) ?? Self.frameDurationMs
        frameMs = rawFrame > 0 ? rawFrame : Self.frameDurationMs
        let rawCap = try c.decodeIfPresent(Int.self, forKey: .maxIncomingFrameBytes) ?? Self.maxAllowedFrameBytes
        maxIncomingFrameBytes = min(Self.maxAllowedFrameBytes, max(1_024, rawCap))
    }
}

/// Station protocol capabilities advertised by `GET /api/companion/state` or WS `hello`.
public struct VoiceStreamCapabilities: Codable, Equatable, Sendable {
    public static let opusWssCapability = "opus-wss-v1"
    public static let minOpusProtocolVersion = 4

    public let protocolVersion: Int
    public let minCompanionProtocolVersion: Int
    public let capabilities: [String]

    private enum CodingKeys: String, CodingKey {
        case protocolVersion
        case minCompanionProtocolVersion
        case capabilities
    }

    public init(
        protocolVersion: Int = 1,
        minCompanionProtocolVersion: Int = 1,
        capabilities: [String] = []
    ) {
        self.protocolVersion = max(1, protocolVersion)
        self.minCompanionProtocolVersion = max(1, minCompanionProtocolVersion)
        self.capabilities = capabilities
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let proto = try c.decodeIfPresent(Int.self, forKey: .protocolVersion) ?? 1
        let minProto = try c.decodeIfPresent(Int.self, forKey: .minCompanionProtocolVersion) ?? 1
        protocolVersion = max(1, proto)
        minCompanionProtocolVersion = max(1, minProto)
        capabilities = try c.decodeIfPresent([String].self, forKey: .capabilities) ?? []
    }

    /// True when the Station supports authenticated 20 ms Opus `wss://.../api/voice/stream`.
    /// Older v1-v3 Stations return `false`, instructing callers to fall back to pinned HTTP
    /// `POST /api/companion/ptt` without ever downgrading TLS pinning.
    public var supportsOpusWss: Bool {
        capabilities.contains(Self.opusWssCapability) || protocolVersion >= Self.minOpusProtocolVersion
    }

    /// Extracts negotiated capabilities from a `GET /api/companion/state` payload.
    public static func from(companionState: CompanionState) -> VoiceStreamCapabilities {
        VoiceStreamCapabilities(
            protocolVersion: companionState.protocolVersion ?? 1,
            minCompanionProtocolVersion: companionState.minCompanionProtocolVersion ?? 1,
            capabilities: companionState.capabilities ?? []
        )
    }
}

/// Normalized close classification for `/api/voice/stream` WebSocket teardown.
public enum VoiceStreamCloseReason: Equatable, Sendable {
    case normal
    case replaced
    case oversizeFrame
    case handsOff(String)
    case serverClosed(code: Int, reason: String)

    public static func classify(code: Int, reason: String) -> VoiceStreamCloseReason {
        let lower = reason.lowercased()
        if code == VoiceStreamClient.closeCodeReplaced {
            return .replaced
        }
        if code == VoiceStreamClient.closeCodeOversize {
            return .oversizeFrame
        }
        if code == VoiceStreamClient.closeCodeHandsOff
            || code == VoiceStreamClient.closeCodePolicyViolation
            || lower.contains("hands-off")
            || lower.contains("handsoff")
        {
            return .handsOff(reason.isEmpty ? "hands-off" : reason)
        }
        if code == VoiceStreamClient.closeCodeNormal {
            return .normal
        }
        return .serverClosed(code: code, reason: reason)
    }
}

/// Streaming events yielded by `VoiceStreamClient`.
public enum VoiceStreamEvent: Equatable, Sendable {
    case connected(VoiceStreamCapabilities)
    case laneChanged(lane: String, reason: String)
    /// The reply's format, as the Station's `started` event names it.
    case replyFormat(VoiceReplyFormat)
    /// A piece of her spoken reply together with what it is, so nobody decodes it as another codec.
    case audioChunk(Data, VoiceReplyFormat)
    case interrupted
    case turnComplete(mood: String)
    case fallbackRequired(reason: String)
    case closed(VoiceStreamCloseReason)
    case error(String)
}

/// Errors thrown when transmitting frames on `VoiceStreamClient`.
public enum VoiceStreamError: Error, Equatable, Sendable {
    case missingSession
    case invalidEndpoint
    case frameTooLarge(Int)
    case notConnected
}

/// Transport-neutral WebSocket message used by `VoiceStreamSocketTask`.
public enum VoiceStreamSocketMessage: Equatable, Sendable {
    case data(Data)
    case string(String)

    public var byteCount: Int {
        switch self {
        case let .data(payload):
            return payload.count
        case let .string(text):
            return text.utf8.count
        }
    }
}

/// Injectable WebSocket task contract enabling deterministic unit tests on macOS CI without
/// mocking away TLS pinning in production.
public protocol VoiceStreamSocketTask: AnyObject, Sendable {
    func resume()
    func send(_ message: VoiceStreamSocketMessage) async throws
    func receive() async throws -> VoiceStreamSocketMessage
    func close(code: Int, reason: Data?)
    func closeMetadata() -> (code: Int, reason: String)
}

/// Production WebSocket task pinned strictly to the paired Station's 64-hex DER SHA-256
/// certificate via `URLSession(configuration: .ephemeral, delegate: PinnedSessionDelegate(expectedPinHex: ...))`.
final class PinnedURLSessionWebSocketTask: VoiceStreamSocketTask, @unchecked Sendable {
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let lock = NSLock()
    private var closed = false

    init(request: URLRequest, expectedPinHex: String, maxFrameBytes: Int) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        config.tlsMinimumSupportedProtocolVersion = .TLSv13

        let pinnedSession = URLSession(
            configuration: config,
            delegate: PinnedSessionDelegate(expectedPinHex: expectedPinHex),
            delegateQueue: nil
        )
        let wsTask = pinnedSession.webSocketTask(with: request)
        wsTask.maximumMessageSize = min(VoiceStreamClient.maxFrameBytes, max(1_024, maxFrameBytes))
        self.session = pinnedSession
        self.task = wsTask
    }

    func resume() {
        task.resume()
    }

    func send(_ message: VoiceStreamSocketMessage) async throws {
        let wsMessage: URLSessionWebSocketTask.Message
        switch message {
        case let .data(payload):
            wsMessage = .data(payload)
        case let .string(text):
            wsMessage = .string(text)
        }
        try await task.send(wsMessage)
    }

    func receive() async throws -> VoiceStreamSocketMessage {
        let received = try await task.receive()
        switch received {
        case let .data(payload):
            return .data(payload)
        case let .string(text):
            return .string(text)
        @unknown default:
            return .data(Data())
        }
    }

    func close(code: Int, reason: Data?) {
        lock.lock()
        let alreadyClosed = closed
        closed = true
        lock.unlock()
        guard !alreadyClosed else { return }
        let wsCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
        task.cancel(with: wsCode, reason: reason)
        session.invalidateAndCancel()
    }

    func closeMetadata() -> (code: Int, reason: String) {
        let code = task.closeCode.rawValue
        let reasonText = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        return (code, reasonText)
    }
}

/// Factory opening a certificate-pinned WebSocket task for `/api/voice/stream`.
public struct VoiceStreamTransport: Sendable {
    public let openTask: @Sendable (URLRequest, StationCredentials, Int) -> any VoiceStreamSocketTask

    public init(openTask: @escaping @Sendable (URLRequest, StationCredentials, Int) -> any VoiceStreamSocketTask) {
        self.openTask = openTask
    }

    /// Production transport using ephemeral `URLSession` + `PinnedSessionDelegate(expectedPinHex:)`.
    public static let pinned = VoiceStreamTransport { request, credentials, maxFrameBytes in
        PinnedURLSessionWebSocketTask(
            request: request,
            expectedPinHex: credentials.pin.hex,
            maxFrameBytes: maxFrameBytes
        )
    }
}

/// Zero-dependency pinned-TLS `wss://.../api/voice/stream` client for 20 ms Opus streaming voice
/// with instant barge-in (`sendInterrupt()`), strict `<= 64 KiB` incoming frame cap, clean
/// `4009` / `1009` / `handsOff` close handling, and graceful fallback to HTTP `/api/companion/ptt`.
public actor VoiceStreamClient {
    public static let maxFrameBytes = 65_536
    public static let closeCodeNormal = 1000
    public static let closeCodePolicyViolation = 1008
    public static let closeCodeOversize = 1009
    public static let closeCodeHandsOff = 4003
    public static let closeCodeReplaced = 4009

    private var activeTask: (any VoiceStreamSocketTask)?
    private var receiveLoopTask: Task<Void, Never>?
    private var activeMaxFrameBytes: Int = VoiceStreamClient.maxFrameBytes

    public init() {}

    /// Connects to the paired Station's `/api/voice/stream` endpoint over pinned TLS, sends the
    /// `start` control frame, and streams incoming events until closed or disconnected.
    ///
    /// When `capabilities` indicates `supportsOpusWss == false`, emits `.fallbackRequired`
    /// immediately without opening a WebSocket so the caller uses pinned HTTP `/api/companion/ptt`.
    public func connect(
        using credentials: StationCredentials,
        capabilities: VoiceStreamCapabilities? = nil,
        config: VoiceStreamConfig = VoiceStreamConfig(),
        transport: VoiceStreamTransport = .pinned
    ) -> AsyncStream<VoiceStreamEvent> {
        disconnect()

        let effectiveCap = min(Self.maxFrameBytes, config.maxIncomingFrameBytes)
        activeMaxFrameBytes = effectiveCap

        let (stream, continuation) = AsyncStream.makeStream(of: VoiceStreamEvent.self)

        if let capabilities, !capabilities.supportsOpusWss {
            continuation.yield(
                .fallbackRequired(
                    reason: "Station protocol v\(capabilities.protocolVersion) does not advertise opus-wss-v1; use HTTP /api/companion/ptt."
                )
            )
            continuation.finish()
            return stream
        }

        guard let request = StationRequests.voiceStreamRequest(credentials: credentials) else {
            continuation.yield(.error("Missing active sign-in session or invalid Station address."))
            continuation.finish()
            return stream
        }

        let socketTask = transport.openTask(request, credentials, effectiveCap)
        activeTask = socketTask
        socketTask.resume()

        let startJSON = Self.makeStartFrameJSON(config: config)
        let initialCaps = capabilities ?? VoiceStreamCapabilities(
            protocolVersion: VoiceStreamCapabilities.minOpusProtocolVersion,
            minCompanionProtocolVersion: 1,
            capabilities: [VoiceStreamCapabilities.opusWssCapability]
        )

        let loop = Task { [weak self] in
            var replyFormat = VoiceReplyFormat.assumed(for: config)
            do {
                try await socketTask.send(.string(startJSON))
                continuation.yield(.connected(initialCaps))

                while !Task.isCancelled {
                    let msg = try await socketTask.receive()
                    if msg.byteCount > effectiveCap {
                        socketTask.close(
                            code: Self.closeCodeOversize,
                            reason: Data("frame-too-large".utf8)
                        )
                        continuation.yield(.closed(.oversizeFrame))
                        break
                    }

                    switch msg {
                    case let .data(audioPayload):
                        if !audioPayload.isEmpty, let replyFormat {
                            continuation.yield(.audioChunk(audioPayload, replyFormat))
                        }
                    case let .string(rawText):
                        if let parsed = Self.parseServerTextFrame(rawText) {
                            if case let .replyFormat(named) = parsed {
                                replyFormat = named
                            }
                            continuation.yield(parsed)
                        }
                    }
                }
            } catch {
                let meta = socketTask.closeMetadata()
                if meta.code > 0 {
                    let reason = VoiceStreamCloseReason.classify(code: meta.code, reason: meta.reason)
                    continuation.yield(.closed(reason))
                } else if !Task.isCancelled {
                    continuation.yield(.error(error.localizedDescription))
                }
            }
            socketTask.close(code: Self.closeCodeNormal, reason: nil)
            await self?.clearActiveTaskIfMatching(socketTask)
            continuation.finish()
        }
        receiveLoopTask = loop
        return stream
    }

    /// Sends one raw 20 ms binary Opus (or PCM16 fallback) frame, enforcing `<= 64 KiB`.
    public func sendOpusFrame(_ packet: Data) async throws {
        guard !packet.isEmpty else { return }
        guard packet.count <= activeMaxFrameBytes else {
            throw VoiceStreamError.frameTooLarge(packet.count)
        }
        guard let task = activeTask else {
            throw VoiceStreamError.notConnected
        }
        try await task.send(.data(packet))
    }

    /// Signals end-of-speech turn (`{"type":"end"}`).
    public func sendEnd() async throws {
        guard let task = activeTask else {
            throw VoiceStreamError.notConnected
        }
        try await task.send(.string(Self.makeControlFrameJSON(type: "end")))
    }

    /// Instant barge-in signal (`{"type":"interrupt"}`) instructing the Station to abort TTS output.
    public func sendInterrupt() async throws {
        guard let task = activeTask else {
            throw VoiceStreamError.notConnected
        }
        try await task.send(.string(Self.makeControlFrameJSON(type: "interrupt")))
    }

    /// Cleanly cancels the active WebSocket task and stops the receive loop.
    public func disconnect() {
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        activeTask?.close(code: Self.closeCodeNormal, reason: Data("client-disconnect".utf8))
        activeTask = nil
    }

    private func clearActiveTaskIfMatching(_ candidate: any VoiceStreamSocketTask) {
        if let current = activeTask, current === candidate {
            activeTask = nil
            receiveLoopTask = nil
        }
    }

    // MARK: - Control Frame Serialization & Parsing

    public static func makeStartFrameJSON(config: VoiceStreamConfig) -> String {
        "{\"type\":\"start\",\"codec\":\"\(config.codec.rawValue)\",\"sampleRate\":\(config.sampleRate),\"frameMs\":\(config.frameMs),\"raw\":true,\"replyCodec\":\"\(VoiceReplyFormat.requested.codec.rawValue)\",\"replySampleRate\":\(VoiceReplyFormat.requested.sampleRate)}"
    }

    public static func makeControlFrameJSON(type: String) -> String {
        "{\"type\":\"\(type)\"}"
    }

    /// Parses a bounded server JSON text event without retaining or logging private transcript text.
    public static func parseServerTextFrame(_ rawText: String) -> VoiceStreamEvent? {
        guard rawText.utf8.count <= maxFrameBytes,
              let data = rawText.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = (obj["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !type.isEmpty
        else {
            return nil
        }

        switch type {
        case "hello":
            let proto = (obj["protocolVersion"] as? Int) ?? VoiceStreamCapabilities.minOpusProtocolVersion
            let minProto = (obj["minCompanionProtocolVersion"] as? Int) ?? 1
            let caps = (obj["capabilities"] as? [String]) ?? [VoiceStreamCapabilities.opusWssCapability]
            let negotiated = VoiceStreamCapabilities(
                protocolVersion: proto,
                minCompanionProtocolVersion: minProto,
                capabilities: caps
            )
            return negotiated.supportsOpusWss
                ? .connected(negotiated)
                : .fallbackRequired(reason: "Server hello did not advertise opus-wss-v1.")
        case "started":
            guard let codec = (obj["replyCodec"] as? String).flatMap(VoiceStreamCodec.init(rawValue:)),
                  let rate = obj["replySampleRate"] as? Int,
                  rate > 0
            else {
                return nil
            }
            return .replyFormat(VoiceReplyFormat(codec: codec, sampleRate: rate))
        case "lane":
            let lane = (obj["lane"] as? String) ?? "default"
            let reason = (obj["reason"] as? String) ?? ""
            return .laneChanged(lane: lane, reason: reason)
        case "interrupted":
            return .interrupted
        case "reply-end", "done", "turn_complete":
            let mood = (obj["mood"] as? String) ?? "happy"
            return .turnComplete(mood: mood)
        case "error":
            let code = (obj["code"] as? String) ?? (obj["error"] as? String) ?? "stream-error"
            return .error(code)
        default:
            return nil
        }
    }
}
