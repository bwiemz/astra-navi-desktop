import Foundation

/// Encoding mode for audio uploads to `POST /api/companion/ptt`.
public enum PushToTalkAudioMode: String, Equatable, Sendable {
    /// Raw `audio/wav` binary body with `X-Wait-Reply-Ms` header.
    case binaryWav
    /// `application/json` body with `audioBase64`, `mimeType`, and `waitForReplyMs`.
    case jsonBase64
}

/// Wire response from `POST /api/companion/ptt` (`200 replied` or `202 accepted`).
public struct PushToTalkResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let status: String
    public let transcript: String?
    public let reply: String?
    public let mood: String?
    public let expression: String?
    public let at: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case status
        case transcript
        case reply
        case mood
        case expression
        case at
    }

    public init(
        ok: Bool,
        status: String,
        transcript: String? = nil,
        reply: String? = nil,
        mood: String? = nil,
        expression: String? = nil,
        at: String? = nil
    ) {
        self.ok = ok
        self.status = status
        self.transcript = transcript
        self.reply = reply
        self.mood = mood
        self.expression = expression
        self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "accepted"
        transcript = try c.decodeIfPresent(String.self, forKey: .transcript)
        reply = try c.decodeIfPresent(String.self, forKey: .reply)
        mood = try c.decodeIfPresent(String.self, forKey: .mood)
        expression = try c.decodeIfPresent(String.self, forKey: .expression)
        at = try c.decodeIfPresent(String.self, forKey: .at)
    }

    public var astraMood: AstraMood {
        AstraMood(lossy: mood)
    }

    /// What she answered. Nil while she has not: the PC sends an empty reply then.
    public var words: String? {
        let words = reply?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return words.isEmpty ? nil : words
    }
}

/// Outcome of a Push-to-Talk turn against `POST /api/companion/ptt`.
public enum PTTOutcome: Equatable, Sendable {
    case replied(PushToTalkResponse)
    case accepted(PushToTalkResponse)
    case queuedOffline(OfflineOutboxQueue.OutboxItem)
    case unpaired
    case signInRequired(String)
    case payloadInvalid(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Cross-platform Push-to-Talk controller for Apple Watch and iOS.
///
/// Sends either text dictation or 16 kHz mono WAV voice clips to `POST /api/companion/ptt`
/// over a SHA-256 pinned `URLSession`, enforces `StationRequests.maxVoiceBytes` (2 MiB),
/// renews expired sessions once, and returns Astra's reply + mood for display or TTS playback.
public actor WatchPTTController {
    public static let defaultWaitForReplyMs = 12_000
    public static let maxWaitForReplyMs = 30_000

    public private(set) var lastResponse: PushToTalkResponse?

    public init() {}

    /// Sends a Push-to-Talk text utterance (`application/json` `{ text, id, waitForReplyMs }`).
    /// `id` stays the same when these words go out again on another way.
    public func sendText(
        _ rawText: String,
        id: UUID = UUID(),
        waitForReplyMs: Int = WatchPTTController.defaultWaitForReplyMs,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned,
        fallbackOutbox: OfflineOutboxQueue? = nil
    ) async -> PTTOutcome {
        let clean = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else {
            return .payloadInvalid("Push-to-Talk text is empty.")
        }
        let clipped = String(clean.prefix(2000))
        let clampedWait = max(0, min(Self.maxWaitForReplyMs, waitForReplyMs))
        let body: [String: Any] = [
            "text": clipped,
            StationRequests.messageIdKey: id.uuidString,
            "waitForReplyMs": clampedWait,
        ]
        return await execute(
            buildRequest: { creds in
                StationRequests.post(
                    path: StationRequests.companionPttPath,
                    json: body,
                    credentials: creds,
                    timeout: StationRequests.pttTimeout
                )
            },
            offlineFallback: (clipped, id),
            using: source,
            transport: transport,
            fallbackOutbox: fallbackOutbox
        )
    }

    /// Sends a Push-to-Talk voice recording (WAV / audio clip) to `POST /api/companion/ptt`.
    /// `id` as above.
    public func sendAudio(
        _ audioData: Data,
        id: UUID = UUID(),
        mimeType: String = "audio/wav",
        mode: PushToTalkAudioMode = .binaryWav,
        waitForReplyMs: Int = WatchPTTController.defaultWaitForReplyMs,
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> PTTOutcome {
        guard !audioData.isEmpty else {
            return .payloadInvalid("Voice clip is empty.")
        }
        guard audioData.count <= StationRequests.maxVoiceBytes else {
            return .payloadInvalid("Voice clip exceeds the 2 MiB Station limit.")
        }
        let cleanMime = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard cleanMime.hasPrefix("audio/") else {
            return .payloadInvalid("Unsupported audio MIME type.")
        }
        let clampedWait = max(0, min(Self.maxWaitForReplyMs, waitForReplyMs))

        return await execute(
            buildRequest: { creds in
                switch mode {
                case .binaryWav:
                    return StationRequests.postBinary(
                        path: StationRequests.companionPttPath,
                        data: audioData,
                        contentType: cleanMime,
                        credentials: creds,
                        timeout: StationRequests.pttTimeout,
                        extraHeaders: [
                            StationRequests.waitReplyHeader: String(clampedWait),
                            StationRequests.messageIdHeader: id.uuidString,
                        ]
                    )
                case .jsonBase64:
                    let json: [String: Any] = [
                        "audioBase64": audioData.base64EncodedString(),
                        "mimeType": cleanMime,
                        StationRequests.messageIdKey: id.uuidString,
                        "waitForReplyMs": clampedWait,
                    ]
                    return StationRequests.post(
                        path: StationRequests.companionPttPath,
                        json: json,
                        credentials: creds,
                        timeout: StationRequests.pttTimeout
                    )
                }
            },
            offlineFallback: nil,
            using: source,
            transport: transport,
            fallbackOutbox: nil
        )
    }

    private func execute(
        buildRequest: (StationCredentials) -> URLRequest?,
        offlineFallback: (text: String, id: UUID)?,
        using source: any StationSessionSource,
        transport: StationTransport,
        fallbackOutbox: OfflineOutboxQueue?
    ) async -> PTTOutcome {
        guard var credentials = await source.credentials() else {
            return .unpaired
        }
        if credentials.session == nil {
            if let fallbackOutbox, let (text, id) = offlineFallback,
               let queued = await fallbackOutbox.enqueue(text, id: id, after: credentials, from: source)
            {
                return .queuedOffline(queued)
            }
            return .signInRequired(OfflineOutboxQueue.signInNotice)
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        var askedToRenew = false
        while true {
            guard let request = buildRequest(credentials) else {
                return .payloadInvalid("Failed to build Push-to-Talk request.")
            }

            let data: Data
            let http: HTTPURLResponse
            do {
                let (body, response) = try await pinnedSession.data(for: request)
                guard let answered = response as? HTTPURLResponse else {
                    return await fallbackOrUnreachable(
                        "Invalid HTTP response from Station.",
                        words: offlineFallback,
                        outbox: fallbackOutbox,
                        after: credentials,
                        from: source
                    )
                }
                data = body
                http = answered
            } catch {
                return await fallbackOrUnreachable(
                    error.localizedDescription,
                    words: offlineFallback,
                    outbox: fallbackOutbox,
                    after: credentials,
                    from: source
                )
            }

            if (200 ..< 300).contains(http.statusCode) {
                let fallbackStatus = http.statusCode == 202 ? "accepted" : "replied"
                let decoded = (try? JSONDecoder().decode(PushToTalkResponse.self, from: data))
                    ?? PushToTalkResponse(ok: true, status: fallbackStatus)
                lastResponse = decoded
                if http.statusCode == 202 || decoded.status == "accepted" {
                    return .accepted(decoded)
                }
                return .replied(decoded)
            }

            let need = OfflineOutboxQueue.need(in: data)
            if http.statusCode == 401, need == OfflineOutboxQueue.needsSignIn, !askedToRenew {
                askedToRenew = true
                if let fresh = await source.renew(after: credentials),
                   fresh.session != nil,
                   fresh.session != credentials.session,
                   fresh.pin == credentials.pin,
                   fresh.address == credentials.address
                {
                    credentials = fresh
                    continue
                }
                return .signInRequired(OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode))
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            let answer = OfflineOutboxQueue.answer(forStatus: http.statusCode, need: need)
            if answer == .later {
                if http.statusCode == 401 || need != nil {
                    return .signInRequired(reason)
                }
                return await fallbackOrUnreachable(
                    reason,
                    words: offlineFallback,
                    outbox: fallbackOutbox,
                    after: credentials,
                    from: source
                )
            }
            return .refused(status: http.statusCode, reason: reason)
        }
    }

    private func fallbackOrUnreachable(
        _ reason: String,
        words: (text: String, id: UUID)?,
        outbox: OfflineOutboxQueue?,
        after sent: StationCredentials,
        from source: any StationSessionSource
    ) async -> PTTOutcome {
        if let outbox, let (text, id) = words,
           let queued = await outbox.enqueue(text, id: id, after: sent, from: source)
        {
            return .queuedOffline(queued)
        }
        return .unreachable(reason)
    }
}
