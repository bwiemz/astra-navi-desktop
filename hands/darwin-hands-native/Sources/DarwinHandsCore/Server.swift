import Foundation

private struct HelloRequestPayload: Decodable {
    let token: String?
    let nonce: String?
}

private struct HelloReplyPayload: Encodable {
    let ok: Bool
    let authenticated: Bool
    let backend: String
    let platform: String
    let version: String
    let protocolVersion: Int
    let nonceEcho: String?
    let capabilities: [String]
}

private struct ErrorFramePayload: Encodable {
    let code: String
    let message: String
}

private struct RpcOkEnvelope<T: Encodable>: Encodable {
    let id: String
    let ok: Bool
    let result: T

    init(id: String, result: T) {
        self.id = id
        self.ok = true
        self.result = result
    }
}

private struct RpcErrorEnvelope: Encodable {
    let id: String
    let ok: Bool
    let error: String

    init(id: String, error: String) {
        self.id = id
        self.ok = false
        self.error = error
    }
}

private struct PingReply: Encodable {
    let alive: Bool
    let backend: String
    let platform: String
    let version: String
}

private struct AudioPcmProbeReply: Encodable {
    let streamed: Bool
    let sampleRateHz: Int?
    let channels: Int?
    let bitsPerSample: Int?
    let bytes: Int?
    let reason: String?
}

private struct ShutdownReply: Encodable {
    let shuttingDown: Bool
}

private struct RestReply: Encodable {
    let rested: Bool
}

public final class DarwinHandsServer {
    private let expectedToken: String?
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(expectedToken: String?) {
        self.expectedToken = expectedToken
        self.encoder = JSONEncoder()
        self.encoder.outputFormatting = [.withoutEscapingSlashes]
        self.decoder = JSONDecoder()
    }

    /// Runs the persistent binary-framed session over injected frame I/O callbacks.
    /// Returns exit code (`0` on clean EOF/shutdown, `1` on auth/framing error).
    public func run(
        readFrame: () -> FdReadFrameResult,
        writeFrame: (NativeFrame) -> Bool
    ) -> Int32 {
        var authenticated = false

        while true {
            let incoming = readFrame()
            let frame: NativeFrame
            switch incoming {
            case .eof:
                return 0
            case .failure(let err):
                _ = sendError(writeFrame: writeFrame, code: err.code, message: err.message)
                return 1
            case .frame(let f):
                frame = f
            }

            if !authenticated {
                guard frame.type == .hello else {
                    _ = sendError(
                        writeFrame: writeFrame,
                        code: "UNAUTHENTICATED",
                        message: "Authenticate with HELLO frame first."
                    )
                    return 1
                }
                guard let req = try? decoder.decode(HelloRequestPayload.self, from: frame.payload) else {
                    _ = sendError(
                        writeFrame: writeFrame,
                        code: "AUTH_FAILED",
                        message: "HELLO payload is invalid JSON."
                    )
                    return 1
                }
                let provided = (req.token ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let authOk: Bool
                if let expected = expectedToken {
                    authOk = isValidSessionToken(provided)
                        && constantTimeEqual(Data(provided.utf8), Data(expected.utf8))
                } else {
                    authOk = isValidSessionToken(provided)
                }
                guard authOk else {
                    _ = sendError(
                        writeFrame: writeFrame,
                        code: "AUTH_FAILED",
                        message: "Session authentication token rejected."
                    )
                    return 1
                }

                authenticated = true
                let reply = HelloReplyPayload(
                    ok: true,
                    authenticated: true,
                    backend: "darwin-hands-native",
                    platform: "darwin",
                    version: NativeFrameConstants.helperVersion,
                    protocolVersion: Int(NativeFrameConstants.protocolVersion),
                    nonceEcho: (req.nonce?.isEmpty == false) ? req.nonce : nil,
                    capabilities: [
                        "hello",
                        "ping",
                        "capabilities",
                        "cursor_and_window",
                        "media_state",
                        "audio_capture_info",
                        "process_tap_status",
                        "audio_pcm_probe",
                        "layout",
                        "controls",
                        "press",
                        "fill",
                        "pointer",
                        "keys",
                        "scroll",
                        "shm_status",
                        "shm_control",
                        "zero_copy_capture_status",
                        "rest",
                        "shutdown",
                    ]
                )
                guard let payload = try? encoder.encode(reply) else { return 1 }
                if !writeFrame(NativeFrame(type: .hello, payload: payload)) {
                    return 0
                }
                continue
            }

            switch frame.type {
            case .ping:
                if !writeFrame(NativeFrame(type: .pong, payload: frame.payload)) {
                    return 0
                }
            case .hello:
                _ = sendError(
                    writeFrame: writeFrame,
                    code: "ALREADY_AUTHENTICATED",
                    message: "Session already authenticated."
                )
            case .shmemControl:
                do {
                    let snap = try MacZeroCopySubstrate.shared.applyControlPlaneBytes(frame.payload)
                    if !writeFrame(
                        NativeFrame(
                            version: NativeFrameConstants.protocolVersionV2,
                            type: .shmemControl,
                            payload: snap
                        )
                    ) {
                        return 0
                    }
                } catch {
                    _ = sendError(writeFrame: writeFrame, code: "SHMEM_INVALID", message: "\(error)")
                }
            case .takeoverSignal:
                let snap = MacZeroCopySubstrate.shared.triggerPhysicalTakeover(
                    tier: MacZeroCopySubstrate.takeoverTierMacOsCgEventTap
                )
                if !writeFrame(
                    NativeFrame(
                        version: NativeFrameConstants.protocolVersionV2,
                        type: .takeoverSignal,
                        payload: snap
                    )
                ) {
                    return 0
                }
            case .jsonRpcReq:
                guard let obj = (try? JSONSerialization.jsonObject(with: frame.payload)) as? [String: Any] else {
                    _ = sendRpcError(writeFrame: writeFrame, id: "", error: "RPC request must be a JSON object.")
                    continue
                }
                let reqId: String
                if let s = obj["id"] as? String {
                    reqId = s
                } else if let n = obj["id"] as? NSNumber {
                    reqId = n.stringValue
                } else {
                    reqId = ""
                }
                let method = (obj["method"] as? String) ?? (obj["op"] as? String) ?? ""
                let params = (obj["params"] as? [String: Any]) ?? [:]

                switch method {
                case "hello", "ping":
                    let res = PingReply(
                        alive: true,
                        backend: "darwin-hands-native",
                        platform: "darwin",
                        version: NativeFrameConstants.helperVersion
                    )
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "capabilities":
                    let res = MacProbes.capabilities()
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "cursor_and_window":
                    let res = MacProbes.queryCursorAndWindow()
                    let flags = res.titleRedacted
                        ? NativeFrameConstants.flagPrivacyRedacted
                        : NativeFrameConstants.flagNone
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res, flags: flags) { return 0 }
                case "media_state":
                    let excludePids = Self.parseExcludePids(from: params)
                    let res = MacProbes.queryMediaState(excludePids: excludePids)
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "audio_capture_info", "audio-capture-info":
                    let res = MacProbes.audioCaptureInfo()
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "process_tap_status", "process-tap-status":
                    let res = MacProbes.processTapStatus()
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "audio_pcm_probe":
                    let rawFrames = (params["testToneFrames"] as? NSNumber)?.intValue ?? 0
                    if rawFrames > 0 {
                        let count = min(max(rawFrames, 1), 48_000)
                        var pcm = Data(capacity: count * 2)
                        for i in 0..<count {
                            let sample = Int16(((i * 257) % 16_384) - 8_192)
                            let le = sample.littleEndian
                            pcm.append(UInt8(truncatingIfNeeded: le))
                            pcm.append(UInt8(truncatingIfNeeded: le >> 8))
                        }
                        let chunk = BinaryAudioPcmChunk(
                            sampleRateHz: 16_000,
                            channels: 1,
                            bitsPerSample: 16,
                            streamFlags: NativeFrameConstants.pcmFlagPcm16Le | NativeFrameConstants.pcmFlagLoopback,
                            pcm: pcm
                        )
                        if let binPayload = try? encodeBinaryAudioPcmPayload(chunk) {
                            if !writeFrame(NativeFrame(type: .binaryAudioPcm, payload: binPayload)) {
                                return 0
                            }
                            let ack = AudioPcmProbeReply(
                                streamed: true,
                                sampleRateHz: 16_000,
                                channels: 1,
                                bitsPerSample: 16,
                                bytes: pcm.count,
                                reason: nil
                            )
                            if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: ack) { return 0 }
                        } else {
                            let ack = AudioPcmProbeReply(
                                streamed: false,
                                sampleRateHz: nil,
                                channels: nil,
                                bitsPerSample: nil,
                                bytes: nil,
                                reason: "Failed to encode PCM payload."
                            )
                            if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: ack) { return 0 }
                        }
                    } else {
                        let tapStatus = MacProbes.processTapStatus()
                        let ack = AudioPcmProbeReply(
                            streamed: false,
                            sampleRateHz: nil,
                            channels: nil,
                            bitsPerSample: nil,
                            bytes: nil,
                            reason: tapStatus.detail
                        )
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: ack) { return 0 }
                    }
                case "layout":
                    let res = MacAccessibility.queryLayout()
                    let flags = res.titleRedacted
                        ? NativeFrameConstants.flagPrivacyRedacted
                        : NativeFrameConstants.flagNone
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res, flags: flags) { return 0 }
                case "controls":
                    let pid = Self.parseInt(from: params["pid"]) ?? 0
                    let title = (params["title"] as? String) ?? ""
                    let words = (params["words"] as? String) ?? (params["name"] as? String) ?? ""
                    do {
                        let res = try MacAccessibility.queryControls(pid: pid, title: title, words: words)
                        let flags = res.redactedCount > 0
                            ? NativeFrameConstants.flagPrivacyRedacted
                            : NativeFrameConstants.flagNone
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res, flags: flags) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "press":
                    let pid = Self.parseInt(from: params["pid"]) ?? 0
                    let title = (params["title"] as? String) ?? (params["windowTitle"] as? String) ?? ""
                    let name = params["name"] as? String
                    let which = Self.parseInt(from: params["which"])
                    let axPath = Self.parseIntArray(from: params["axPath"])
                    let expectedRole = params["expectedRole"] as? String
                    let rehearse = (params["rehearse"] as? Bool) ?? false
                    do {
                        let res = try MacAccessibility.pressControl(
                            pid: pid,
                            title: title,
                            name: name,
                            which: which,
                            axPath: axPath,
                            expectedRole: expectedRole,
                            rehearse: rehearse
                        )
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "fill":
                    let pid = Self.parseInt(from: params["pid"]) ?? 0
                    let title = (params["title"] as? String) ?? (params["windowTitle"] as? String) ?? ""
                    let name = params["name"] as? String
                    let which = Self.parseInt(from: params["which"])
                    let axPath = Self.parseIntArray(from: params["axPath"])
                    let expectedRole = params["expectedRole"] as? String
                    let text = (params["text"] as? String) ?? ""
                    let rehearse = (params["rehearse"] as? Bool) ?? false
                    do {
                        let res = try MacAccessibility.fillControl(
                            pid: pid,
                            title: title,
                            name: name,
                            which: which,
                            axPath: axPath,
                            expectedRole: expectedRole,
                            text: text,
                            rehearse: rehearse
                        )
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "pointer":
                    guard let x = Self.parseDouble(from: params["x"]),
                          let y = Self.parseDouble(from: params["y"]) else {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "Missing pointer x/y coordinates.") {
                            return 0
                        }
                        continue
                    }
                    let normalized = (params["normalized"] as? Bool) ?? (x >= 0.0 && x <= 1.0 && y >= 0.0 && y <= 1.0)
                    let button = params["button"] as? String
                    let clicks = Self.parseInt(from: params["clicks"]) ?? 0
                    let rehearse = (params["rehearse"] as? Bool) ?? false
                    do {
                        let res = try MacAccessibility.injectPointer(
                            x: x,
                            y: y,
                            normalized: normalized,
                            button: button,
                            clicks: clicks,
                            rehearse: rehearse
                        )
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "keys", "key":
                    guard let rawKeys = params["keys"] as? [Any] else {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "Missing keys array.") { return 0 }
                        continue
                    }
                    var keys: [String] = []
                    var badToken = false
                    for item in rawKeys {
                        if let s = item as? String {
                            keys.append(s)
                        } else {
                            badToken = true
                            break
                        }
                    }
                    if badToken {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "All key tokens must be strings.") {
                            return 0
                        }
                        continue
                    }
                    let times = Self.parseInt(from: params["times"]) ?? 1
                    let rehearse = (params["rehearse"] as? Bool) ?? false
                    do {
                        let res = try MacAccessibility.injectKeys(keys: keys, times: times, rehearse: rehearse)
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "scroll":
                    let notches = Self.parseInt(from: params["notches"]) ?? 0
                    let rehearse = (params["rehearse"] as? Bool) ?? false
                    do {
                        let res = try MacAccessibility.injectScroll(notches: notches, rehearse: rehearse)
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "shm_status":
                    let res = MacZeroCopySubstrate.shared.statusPayload()
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                case "shm_control":
                    let action = (params["action"] as? String) ?? ""
                    do {
                        let res = try MacZeroCopySubstrate.shared.applyControlAction(action: action, params: params)
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "zero_copy_capture_status":
                    do {
                        let res = try MacZeroCopySubstrate.shared.zeroCopyCaptureStatus()
                        if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: res) { return 0 }
                    } catch {
                        if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "\(error)") { return 0 }
                    }
                case "rest":
                    if !sendRpcOk(writeFrame: writeFrame, id: reqId, result: RestReply(rested: true)) { return 0 }
                case "shutdown":
                    _ = sendRpcOk(writeFrame: writeFrame, id: reqId, result: ShutdownReply(shuttingDown: true))
                    return 0
                default:
                    if !sendRpcError(writeFrame: writeFrame, id: reqId, error: "Unknown RPC method \"\(method)\".") {
                        return 0
                    }
                }
            default:
                _ = sendError(
                    writeFrame: writeFrame,
                    code: "UNEXPECTED_FRAME",
                    message: "Unexpected frame type received from client."
                )
            }
        }
    }

    private static func parseExcludePids(from params: [String: Any]) -> Set<Int> {
        var excluded = Set<Int>()
        guard let rawList = params["excludePids"] as? [Any] else { return excluded }
        for item in rawList {
            if let pid = item as? Int, pid > 0, pid <= Int(Int32.max) {
                excluded.insert(pid)
            }
        }
        return excluded
    }

    private static func parseInt(from raw: Any?) -> Int? {
        if raw is Bool { return nil }
        if let i = raw as? Int { return i }
        if let n = raw as? NSNumber { return n.intValue }
        return nil
    }

    private static func parseDouble(from raw: Any?) -> Double? {
        if raw is Bool { return nil }
        if let d = raw as? Double { return d }
        if let i = raw as? Int { return Double(i) }
        if let n = raw as? NSNumber { return n.doubleValue }
        return nil
    }

    private static func parseIntArray(from raw: Any?) -> [Int]? {
        guard let list = raw as? [Any], !list.isEmpty else { return nil }
        var out: [Int] = []
        out.reserveCapacity(list.count)
        for item in list {
            guard let iv = parseInt(from: item), iv >= 0 else { return nil }
            out.append(iv)
        }
        return out
    }

    private func sendError(writeFrame: (NativeFrame) -> Bool, code: String, message: String) -> Bool {
        let payload = (try? encoder.encode(ErrorFramePayload(code: code, message: message))) ?? Data()
        return writeFrame(NativeFrame(type: .error, payload: payload))
    }

    private func sendRpcOk<T: Encodable>(
        writeFrame: (NativeFrame) -> Bool,
        id: String,
        result: T,
        flags: UInt16 = NativeFrameConstants.flagNone
    ) -> Bool {
        guard let payload = try? encoder.encode(RpcOkEnvelope(id: id, result: result)) else {
            return false
        }
        return writeFrame(NativeFrame(type: .jsonRpcRes, flags: flags, payload: payload))
    }

    private func sendRpcError(writeFrame: (NativeFrame) -> Bool, id: String, error: String) -> Bool {
        guard let payload = try? encoder.encode(RpcErrorEnvelope(id: id, error: error)) else {
            return false
        }
        return writeFrame(NativeFrame(type: .jsonRpcRes, payload: payload))
    }
}
