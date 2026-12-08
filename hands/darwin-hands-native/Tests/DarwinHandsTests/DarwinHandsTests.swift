import Foundation
import XCTest
@testable import DarwinHandsCore

final class DarwinHandsTests: XCTestCase {
    func testBinaryFrameRoundTripIncrementalAndBoundsRejection() throws {
        let original = NativeFrame(
            type: .ping,
            flags: NativeFrameConstants.flagNone,
            payload: Data("heartbeat-1".utf8)
        )
        let encoded = try encodeNativeFrame(original)
        XCTAssertEqual(encoded.count, NativeFrameConstants.headerBytes + 11)

        // Incremental 3-byte chunk streaming decode
        let decoder = NativeFrameDecoder()
        var decodedFrames: [NativeFrame] = []
        var pos = 0
        while pos < encoded.count {
            let end = min(pos + 3, encoded.count)
            decodedFrames.append(contentsOf: try decoder.push(Data(encoded[pos..<end])))
            pos = end
        }
        XCTAssertEqual(decodedFrames, [original])

        // Invalid magic fails closed
        let badMagic = Data([0x42, 0x41, 0x44, 0x21, 0x01, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
        XCTAssertThrowsError(try decodeSingleNativeFrame(from: badMagic)) { err in
            XCTAssertEqual(err as? NativeFramingError, .badMagic)
        }

        // Unsupported version fails closed
        let badVer = Data([0x41, 0x4E, 0x48, 0x46, 0x09, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
        XCTAssertThrowsError(try decodeSingleNativeFrame(from: badVer)) { err in
            XCTAssertEqual(err as? NativeFramingError, .unsupportedVersion(9))
        }

        // Oversized payloadLen rejected immediately from header
        let huge = Data([0x41, 0x4E, 0x48, 0x46, 0x01, 0x02, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00])
        XCTAssertThrowsError(try decodeSingleNativeFrame(from: huge, maxFrameBytes: 1024)) { err in
            XCTAssertEqual(err as? NativeFramingError, .frameTooLarge(0x0500_0000))
        }
    }

    func testBinaryAudioPcmPayloadRoundTrip() throws {
        let pcm = Data([0x01, 0x02, 0xFE, 0xFF, 0x10, 0x20])
        let chunk = BinaryAudioPcmChunk(
            sampleRateHz: 16_000,
            channels: 1,
            bitsPerSample: 16,
            streamFlags: NativeFrameConstants.pcmFlagPcm16Le | NativeFrameConstants.pcmFlagLoopback,
            pcm: pcm
        )
        let encoded = try encodeBinaryAudioPcmPayload(chunk)
        XCTAssertEqual(encoded.count, NativeFrameConstants.pcmHeaderBytes + pcm.count)
        let decoded = try decodeBinaryAudioPcmPayload(encoded)
        XCTAssertEqual(decoded, chunk)
    }

    func testConstantTimeEqualAndDyldEnvRejection() {
        let a = Data(String(repeating: "a", count: 64).utf8)
        let b = Data((String(repeating: "a", count: 63) + "b").utf8)
        XCTAssertTrue(constantTimeEqual(a, a))
        XCTAssertFalse(constantTimeEqual(a, b))
        XCTAssertFalse(constantTimeEqual(a, Data("short".utf8)))
        XCTAssertTrue(constantTimeEqual(Data(), Data()))

        let badEnv = [
            "PATH": "/usr/bin:/bin",
            "DYLD_INSERT_LIBRARIES": "/tmp/evil.dylib",
            "DYLD_LIBRARY_PATH": "/tmp",
            "LD_PRELOAD": "/tmp/evil.so",
        ]
        XCTAssertEqual(
            detectDangerousDyldEnv(badEnv),
            ["DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "LD_PRELOAD"]
        )
        XCTAssertEqual(detectDangerousDyldEnv(["PATH": "/usr/bin", "HOME": "/Users/test"]), [])
    }

    func testAxSecureTextFieldAndPrivateWindowRedactionFailClosed() {
        XCTAssertTrue(isSecureAxRole(role: "AXSecureTextField", subrole: nil))
        XCTAssertTrue(isSecureAxRole(role: "AXTextField", subrole: "AXSecureTextField"))
        XCTAssertTrue(isSecureAxRole(role: "AXTextField", subrole: "password"))
        XCTAssertFalse(isSecureAxRole(role: "AXButton", subrole: ""))
        XCTAssertFalse(isSecureAxRole(role: "AXTextField", subrole: "AXSearchField"))

        let kp = redactPrivateWindowTitle(app: "1Password", title: "Personal Vault")
        XCTAssertEqual(kp.title, "[REDACTED]")
        XCTAssertTrue(kp.redacted)

        let priv = redactPrivateWindowTitle(app: "Safari", title: "Bank Login — Private Browsing")
        XCTAssertEqual(priv.title, "[REDACTED]")
        XCTAssertTrue(priv.redacted)

        let url = redactPrivateWindowTitle(app: "Safari", title: "https://example.test/cb?token=secret999")
        XCTAssertTrue(url.redacted)
        XCTAssertFalse(url.title.contains("secret999"))

        let normal = redactPrivateWindowTitle(app: "Xcode", title: "Server.swift — DarwinHands")
        XCTAssertFalse(normal.redacted)
        XCTAssertEqual(normal.title, "Server.swift — DarwinHands")
    }

    func testServerAuthRejectionAndAuthenticatedSession() throws {
        let token = String(repeating: "c", count: 64)
        let wrong = String(repeating: "d", count: 64)

        // 1) Unauthenticated JSON_RPC_REQ before HELLO must fail closed
        let server1 = DarwinHandsServer(expectedToken: token)
        var in1: [FdReadFrameResult] = [
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"1","method":"ping"}"#.utf8))),
        ]
        var out1: [NativeFrame] = []
        let rc1 = server1.run(
            readFrame: { in1.isEmpty ? .eof : in1.removeFirst() },
            writeFrame: { out1.append($0); return true }
        )
        XCTAssertEqual(rc1, 1)
        XCTAssertEqual(out1.first?.type, .error)
        XCTAssertTrue(String(data: out1[0].payload, encoding: .utf8)?.contains("UNAUTHENTICATED") == true)

        // 2) Wrong session token fails closed
        let server2 = DarwinHandsServer(expectedToken: token)
        var in2: [FdReadFrameResult] = [
            .frame(NativeFrame(type: .hello, payload: Data(#"{"token":"\#(wrong)","nonce":"n1"}"#.utf8))),
        ]
        var out2: [NativeFrame] = []
        let rc2 = server2.run(
            readFrame: { in2.isEmpty ? .eof : in2.removeFirst() },
            writeFrame: { out2.append($0); return true }
        )
        XCTAssertEqual(rc2, 1)
        XCTAssertEqual(out2.first?.type, .error)
        XCTAssertTrue(String(data: out2[0].payload, encoding: .utf8)?.contains("AUTH_FAILED") == true)

        // 3) Valid HELLO -> PING/PONG -> capabilities -> audio_pcm_probe -> shutdown
        let server3 = DarwinHandsServer(expectedToken: token)
        var in3: [FdReadFrameResult] = [
            .frame(NativeFrame(type: .hello, payload: Data(#"{"token":"\#(token)","nonce":"mac-nonce-1"}"#.utf8))),
            .frame(NativeFrame(type: .ping, payload: Data("mac-ping".utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"1","method":"capabilities","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"2","method":"audio_pcm_probe","params":{"testToneFrames":16}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"3","method":"shutdown","params":{}}"#.utf8))),
        ]
        var out3: [NativeFrame] = []
        let rc3 = server3.run(
            readFrame: { in3.isEmpty ? .eof : in3.removeFirst() },
            writeFrame: { out3.append($0); return true }
        )
        XCTAssertEqual(rc3, 0)
        XCTAssertEqual(out3.count, 6)
        XCTAssertEqual(out3[0].type, .hello)
        XCTAssertTrue(String(data: out3[0].payload, encoding: .utf8)?.contains("mac-nonce-1") == true)
        XCTAssertEqual(out3[1].type, .pong)
        XCTAssertEqual(out3[1].payload, Data("mac-ping".utf8))
        XCTAssertEqual(out3[2].type, .jsonRpcRes)
        XCTAssertTrue(String(data: out3[2].payload, encoding: .utf8)?.contains("ANHF/1") == true)
        XCTAssertEqual(out3[3].type, .binaryAudioPcm)
        let decodedPcm = try decodeBinaryAudioPcmPayload(out3[3].payload)
        XCTAssertEqual(decodedPcm.sampleRateHz, 16_000)
        XCTAssertEqual(decodedPcm.pcm.count, 32)
        XCTAssertEqual(out3[4].type, .jsonRpcRes)
        XCTAssertEqual(out3[5].type, .jsonRpcRes)
    }

    func testAudioCaptureCliArgParsingAndBoundsValidation() throws {
        // Default configuration
        let def = try AudioCaptureConfig.parseCLIArgs([])
        XCTAssertEqual(def.sampleRateHz, 16_000)
        XCTAssertEqual(def.channels, 1)
        XCTAssertEqual(def.source, .mic)
        XCTAssertEqual(def.format, .s16le)
        XCTAssertEqual(def.bytesPerFrame, 2)

        // Explicit flags (space-separated)
        let explicit = try AudioCaptureConfig.parseCLIArgs([
            "--rate", "48000",
            "--channels", "2",
            "--source", "system",
            "--format", "f32le",
        ])
        XCTAssertEqual(explicit.sampleRateHz, 48_000)
        XCTAssertEqual(explicit.channels, 2)
        XCTAssertEqual(explicit.source, .system)
        XCTAssertEqual(explicit.format, .f32le)
        XCTAssertTrue(explicit.excludeSelfPid)
        XCTAssertEqual(explicit.bytesPerFrame, 8)

        // Explicit flags (= syntax, minimum bounds)
        let minCfg = try AudioCaptureConfig.parseCLIArgs([
            "--rate=8000",
            "--channels=1",
            "--source=mic",
            "--format=s16le",
        ])
        XCTAssertEqual(minCfg.sampleRateHz, 8_000)
        XCTAssertEqual(minCfg.channels, 1)
        XCTAssertEqual(minCfg.source, .mic)
        XCTAssertEqual(minCfg.format, .s16le)

        // Out-of-bounds rate rejection
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--rate", "7999"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidSampleRate(7999))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--rate", "48001"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidSampleRate(48001))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--rate", "abc"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidSampleRate(-1))
        }

        // Out-of-bounds channels rejection
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--channels", "0"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidChannels(0))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--channels", "3"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidChannels(3))
        }

        // Invalid source / format / missing values / unknown args
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--source", "parec"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidSource("parec"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--format", "mp3"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidFormat("mp3"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--rate"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .missingFlagValue("--rate"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--source="])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .missingFlagValue("--source"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--unknown"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .unknownArgument("--unknown"))
        }
    }

    func testAudioPcmConverterFloat32ToInt16AndClamping() {
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(0.0), 0)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(1.0), Int16.max)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(-1.0), Int16.min)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(2.5), Int16.max)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(-4.0), Int16.min)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(Float.nan), 0)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(Float.infinity), 0)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(-Float.infinity), 0)
        XCTAssertEqual(AudioPcmConverter.float32ToInt16Sample(0.5), 16_384)

        // Verify exact little-endian s16le byte encoding: [0.0, 1.0, -1.0]
        let s16 = AudioPcmConverter.float32ToS16LE([0.0, 1.0, -1.0])
        XCTAssertEqual([UInt8](s16), [0x00, 0x00, 0xFF, 0x7F, 0x00, 0x80])

        // Verify f32le replaces NaN with 0.0 and clamps out-of-range
        let f32 = AudioPcmConverter.float32ToF32LE([Float.nan, 2.0])
        XCTAssertEqual(f32.count, 8)
        let firstBits = UInt32(f32[0]) | (UInt32(f32[1]) << 8) | (UInt32(f32[2]) << 16) | (UInt32(f32[3]) << 24)
        let secondBits = UInt32(f32[4]) | (UInt32(f32[5]) << 8) | (UInt32(f32[6]) << 16) | (UInt32(f32[7]) << 24)
        XCTAssertEqual(Float(bitPattern: firstBits), 0.0)
        XCTAssertEqual(Float(bitPattern: secondBits), 1.0)
    }

    func testAudioPcmConverterDownmixChannelAdaptationAndResampling() throws {
        // Interleaved stereo -> mono downmix
        let mono = AudioPcmConverter.downmixInterleavedToMono([1.0, -1.0, 0.5, 0.5, 0.8, 0.2], inputChannels: 2)
        XCTAssertEqual(mono.count, 3)
        XCTAssertEqual(mono[0], 0.0, accuracy: 0.0001)
        XCTAssertEqual(mono[1], 0.5, accuracy: 0.0001)
        XCTAssertEqual(mono[2], 0.5, accuracy: 0.0001)

        // Non-interleaved stereo -> mono downmix & interleave
        let nonInterleavedMono = AudioPcmConverter.downmixNonInterleavedToMono([[0.6, -0.4], [0.2, -0.4]])
        XCTAssertEqual(nonInterleavedMono.count, 2)
        XCTAssertEqual(nonInterleavedMono[0], 0.4, accuracy: 0.0001)
        XCTAssertEqual(nonInterleavedMono[1], -0.4, accuracy: 0.0001)

        let interleaved = AudioPcmConverter.interleaveChannels([[0.1, 0.2], [0.3, 0.4]])
        XCTAssertEqual(interleaved.count, 4)
        XCTAssertEqual(interleaved[0], 0.1, accuracy: 0.0001)
        XCTAssertEqual(interleaved[1], 0.3, accuracy: 0.0001)
        XCTAssertEqual(interleaved[2], 0.2, accuracy: 0.0001)
        XCTAssertEqual(interleaved[3], 0.4, accuracy: 0.0001)

        // Mono -> stereo duplication
        let stereo = AudioPcmConverter.convertChannelsInterleaved([0.25, -0.5], fromChannels: 1, toChannels: 2)
        XCTAssertEqual(stereo, [0.25, 0.25, -0.5, -0.5])

        // 48 kHz -> 16 kHz linear decimation (30 frames -> 10 frames)
        let src48k = [Float](repeating: 0.5, count: 30)
        let dst16k = AudioPcmConverter.resampleLinear(src48k, channels: 1, fromRate: 48_000, toRate: 16_000)
        XCTAssertEqual(dst16k.count, 10)
        XCTAssertEqual(dst16k[0], 0.5, accuracy: 0.0001)

        // Full pipeline: 48 kHz stereo -> 16 kHz mono s16le (30 stereo frames = 60 floats -> 10 mono samples = 20 bytes)
        let cfg = try AudioCaptureConfig(sampleRateHz: 16_000, channels: 1, source: .system, format: .s16le)
        let stereo48k = [Float](repeating: 0.25, count: 60)
        let pcmOut = AudioPcmConverter.convertFloatBufferToOutputPcm(
            samples: stereo48k,
            inputChannels: 2,
            inputSampleRate: 48_000,
            config: cfg
        )
        XCTAssertEqual(pcmOut.count, 20)
    }

    func testProcessTapAggregateConfigBuilderAndUnescapedJson() throws {
        let tapUUID = UUID(uuidString: "11111111-2222-3333-4444-555555555555")!
        let aggUUID = UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!
        let cfg = ProcessTapAggregateConfig.build(
            channels: 1,
            tapUUID: tapUUID,
            aggregateUUID: aggUUID,
            excludedProcessCount: 1
        )
        XCTAssertEqual(cfg.tapUUID, tapUUID.uuidString)
        XCTAssertTrue(cfg.aggregateDeviceUID.contains(aggUUID.uuidString))
        XCTAssertTrue(cfg.isPrivate)
        XCTAssertTrue(cfg.isExclusive)
        XCTAssertTrue(cfg.driftCompensation)
        XCTAssertTrue(cfg.tapAutoStart)
        XCTAssertEqual(cfg.muteBehavior, "unmuted")
        XCTAssertEqual(cfg.excludedProcessCount, 1)
        XCTAssertEqual(cfg.channels, 1)

        #if os(macOS) && canImport(CoreAudio)
        if #available(macOS 14.2, *) {
            let dict = cfg.toCoreAudioDictionary()
            XCTAssertFalse(dict.isEmpty)
        }
        #endif

        // Ensure JSON serialization never escapes forward slashes (d7c411e invariant)
        let tapStatus = MacProbes.processTapStatus()
        let jsonBytes = try AudioPcmConverter.encodeJsonWithoutEscapedSlashes(tapStatus)
        let jsonStr = try XCTUnwrap(String(data: jsonBytes, encoding: .utf8))
        XCTAssertFalse(jsonStr.contains(#"\/"#))
        #if os(macOS)
        if #available(macOS 14.2, *) {
            XCTAssertTrue(tapStatus.available)
            XCTAssertTrue(tapStatus.aggregateDeviceWiringReady)
            XCTAssertEqual(tapStatus.api, "CoreAudio.CATapDescription/AudioHardwareCreateProcessTap")
            XCTAssertEqual(tapStatus.permissionState, .requiresRuntimeProbe)
            XCTAssertTrue(jsonStr.contains("CoreAudio.CATapDescription/AudioHardwareCreateProcessTap"))
        }
        #endif
    }

    func testServerAudioCaptureInfoAndProcessTapStatusRpcs() throws {
        let token = String(repeating: "e", count: 64)
        let server = DarwinHandsServer(expectedToken: token)
        var incoming: [FdReadFrameResult] = [
            .frame(NativeFrame(type: .hello, payload: Data(#"{"token":"\#(token)","nonce":"audio-rpc-1"}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a1","method":"audio_capture_info","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a2","method":"audio-capture-info","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a3","method":"process_tap_status","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a4","method":"process-tap-status","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a5","method":"audio_pcm_probe","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a6","method":"media_state","params":{}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"a7","method":"shutdown","params":{}}"#.utf8))),
        ]
        var outgoing: [NativeFrame] = []
        let rc = server.run(
            readFrame: { incoming.isEmpty ? .eof : incoming.removeFirst() },
            writeFrame: { outgoing.append($0); return true }
        )
        XCTAssertEqual(rc, 0)
        XCTAssertEqual(outgoing.count, 8)

        let helloText = try XCTUnwrap(String(data: outgoing[0].payload, encoding: .utf8))
        XCTAssertTrue(helloText.contains("audio_capture_info"))
        XCTAssertTrue(helloText.contains("process_tap_status"))

        let infoText1 = try XCTUnwrap(String(data: outgoing[1].payload, encoding: .utf8))
        let infoText2 = try XCTUnwrap(String(data: outgoing[2].payload, encoding: .utf8))
        XCTAssertTrue(infoText1.contains("\"supportedSampleRateRange\":[8000,48000]"))
        XCTAssertTrue(infoText1.contains("\"supportedChannelsRange\":[1,2]"))
        XCTAssertTrue(infoText1.contains("\"microphonePermission\""))
        XCTAssertFalse(infoText1.contains(#"\/"#))
        XCTAssertTrue(infoText2.contains("\"id\":\"a2\""))

        let tapText1 = try XCTUnwrap(String(data: outgoing[3].payload, encoding: .utf8))
        let tapText2 = try XCTUnwrap(String(data: outgoing[4].payload, encoding: .utf8))
        XCTAssertTrue(tapText1.contains("\"minMacOSVersion\":\"14.2\""))
        XCTAssertFalse(tapText1.contains(#"\/"#))
        XCTAssertTrue(tapText2.contains("\"id\":\"a4\""))

        let probeText = try XCTUnwrap(String(data: outgoing[5].payload, encoding: .utf8))
        XCTAssertTrue(probeText.contains("\"streamed\":false"))

        let mediaText = try XCTUnwrap(String(data: outgoing[6].payload, encoding: .utf8))
        XCTAssertTrue(mediaText.contains("\"micActive\""))
    }

    func testExcludePidParsingDedupAndEffectiveList() throws {
        // Repeatable --exclude-pid (both space-separated and = syntax), deduplicated in order
        let cfg = try AudioCaptureConfig.parseCLIArgs([
            "--source", "system",
            "--exclude-pid", "4242",
            "--exclude-pid=9001",
            "--exclude-pid", "4242",
        ])
        XCTAssertEqual(cfg.source, .system)
        XCTAssertTrue(cfg.excludeSelfPid)
        XCTAssertEqual(cfg.excludePids, [4242, 9001])

        // Combines selfPid + explicit excludePids without duplicates
        XCTAssertEqual(cfg.effectiveExcludedPids(selfPid: 1000), [1000, 4242, 9001])
        XCTAssertEqual(cfg.effectiveExcludedPids(selfPid: 4242), [4242, 9001])

        // Mic source does not auto-include selfPid unless requested, still preserves explicit excludePids
        let micCfg = try AudioCaptureConfig.parseCLIArgs([
            "--source", "mic",
            "--exclude-pid", "5555",
        ])
        XCTAssertFalse(micCfg.excludeSelfPid)
        XCTAssertEqual(micCfg.effectiveExcludedPids(selfPid: 1000), [5555])

        // Invalid / zero / negative / missing PID rejected fail-closed
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--exclude-pid", "0"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidPid("0"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--exclude-pid", "-42"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidPid("-42"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--exclude-pid", "abc"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .invalidPid("abc"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--exclude-pid"])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .missingFlagValue("--exclude-pid"))
        }
        XCTAssertThrowsError(try AudioCaptureConfig.parseCLIArgs(["--exclude-pid="])) { err in
            XCTAssertEqual(err as? AudioCaptureValidationError, .missingFlagValue("--exclude-pid"))
        }
    }

    func testSequoiaTapFormatRetryBackoffScheduleAndBehavior() {
        // Exponential backoff clamped to 20..200 ms across 5 retries
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 0), 20)
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 1), 40)
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 2), 80)
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 3), 160)
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 4), 200)
        XCTAssertEqual(TapFormatRetryHelper.backoffDelayMs(forRetryIndex: 8), 200)

        // Recovers on attempt 4 after transient kAudioHardwareBadObjectError
        var callCount = 0
        var recordedSleeps: [UInt32] = []
        let recovered = TapFormatRetryHelper.retryWithBackoff(
            maxAttempts: 5,
            retryableStatuses: [TapFormatRetryHelper.badObjectErrorStatus],
            sleepMs: { recordedSleeps.append($0) }
        ) { () -> (value: Int?, status: Int32) in
            callCount += 1
            if callCount < 4 {
                return (nil, TapFormatRetryHelper.badObjectErrorStatus)
            }
            return (48_000, 0)
        }
        XCTAssertEqual(recovered.value, 48_000)
        XCTAssertEqual(recovered.attempts, 4)
        XCTAssertEqual(recovered.lastStatus, 0)
        XCTAssertEqual(recordedSleeps, [20, 40, 80])

        // Stops after 5 attempts when bad-object persists
        var exhaustedSleeps: [UInt32] = []
        let exhausted = TapFormatRetryHelper.retryWithBackoff(
            maxAttempts: 5,
            retryableStatuses: [TapFormatRetryHelper.badObjectErrorStatus],
            sleepMs: { exhaustedSleeps.append($0) }
        ) { () -> (value: Int?, status: Int32) in
            return (nil, TapFormatRetryHelper.badObjectErrorStatus)
        }
        XCTAssertNil(exhausted.value)
        XCTAssertEqual(exhausted.attempts, 5)
        XCTAssertEqual(exhausted.lastStatus, TapFormatRetryHelper.badObjectErrorStatus)
        XCTAssertEqual(exhaustedSleeps, [20, 40, 80, 160])

        // Non-retryable error aborts immediately without sleeping
        var nonRetrySleeps: [UInt32] = []
        let fatal = TapFormatRetryHelper.retryWithBackoff(
            maxAttempts: 5,
            retryableStatuses: [TapFormatRetryHelper.badObjectErrorStatus],
            sleepMs: { nonRetrySleeps.append($0) }
        ) { () -> (value: Int?, status: Int32) in
            return (nil, -50)
        }
        XCTAssertNil(fatal.value)
        XCTAssertEqual(fatal.attempts, 1)
        XCTAssertEqual(fatal.lastStatus, -50)
        XCTAssertEqual(nonRetrySleeps, [])
    }

    func testProcessListCallHushingExclusionFiltering() {
        let snapshots: [CoreAudioProcessSnapshot] = [
            // Astra helper itself (selfPid) using mic -> must be excluded
            CoreAudioProcessSnapshot(pid: 100, bundleID: "app.astranavi.darwin-hands", isRunningInput: true, isRunningOutput: false),
            // Astra Electron main/audio PID passed in excludePids -> must be excluded so Call-Hushing never self-triggers!
            CoreAudioProcessSnapshot(pid: 200, bundleID: "app.astranavi.Desktop", isRunningInput: true, isRunningOutput: true),
            // Duplicate external Zoom call process -> included once
            CoreAudioProcessSnapshot(pid: 300, bundleID: "us.zoom.xos", isRunningInput: true, isRunningOutput: true),
            CoreAudioProcessSnapshot(pid: 300, bundleID: "us.zoom.xos", isRunningInput: true, isRunningOutput: true),
            // External music player output-only
            CoreAudioProcessSnapshot(pid: 400, bundleID: "com.spotify.client", isRunningInput: false, isRunningOutput: true),
            // Process without bundle ID
            CoreAudioProcessSnapshot(pid: 500, bundleID: nil, isRunningInput: true, isRunningOutput: false),
            // Invalid PID <= 0 ignored
            CoreAudioProcessSnapshot(pid: 0, bundleID: "com.invalid.proc", isRunningInput: true, isRunningOutput: true),
        ]

        // When only Astra (self + Electron) uses mic, micActive must be false
        let onlySelf = MacProbes.buildMediaStateFromProcesses(
            Array(snapshots.prefix(2)),
            selfPid: 100,
            excludePids: [200]
        )
        XCTAssertFalse(onlySelf.micActive)
        XCTAssertTrue(onlySelf.micActiveClients.isEmpty)
        XCTAssertFalse(onlySelf.mediaPlaying)
        XCTAssertEqual(onlySelf.source, "coreaudio-process-list")

        // With external Zoom + Spotify + pid 500 active alongside Astra
        let mixed = MacProbes.buildMediaStateFromProcesses(
            snapshots,
            selfPid: 100,
            excludePids: [200]
        )
        XCTAssertTrue(mixed.micActive)
        XCTAssertEqual(mixed.micActiveClients.map(\.pid), [300, 500])
        XCTAssertEqual(mixed.micActiveClients.map(\.app), ["us.zoom.xos", "pid:500"])
        XCTAssertTrue(mixed.mediaPlaying)
        XCTAssertEqual(mixed.players.map(\.player), ["us.zoom.xos", "com.spotify.client"])
        XCTAssertEqual(mixed.source, "coreaudio-process-list")

        // Server RPC accepts excludePids parameter without error
        let token = String(repeating: "f", count: 64)
        let server = DarwinHandsServer(expectedToken: token)
        var incoming: [FdReadFrameResult] = [
            .frame(NativeFrame(type: .hello, payload: Data(#"{"token":"\#(token)","nonce":"media-ex-1"}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"m1","method":"media_state","params":{"excludePids":[1234,5678,true,-5]}}"#.utf8))),
            .frame(NativeFrame(type: .jsonRpcReq, payload: Data(#"{"id":"m2","method":"shutdown","params":{}}"#.utf8))),
        ]
        var outgoing: [NativeFrame] = []
        let rc = server.run(
            readFrame: { incoming.isEmpty ? .eof : incoming.removeFirst() },
            writeFrame: { outgoing.append($0); return true }
        )
        XCTAssertEqual(rc, 0)
        XCTAssertEqual(outgoing.count, 3)
        let rpcText = String(data: outgoing[1].payload, encoding: .utf8) ?? ""
        XCTAssertTrue(rpcText.contains("\"ok\":true"))
        XCTAssertTrue(rpcText.contains("\"micActive\""))
    }
}
