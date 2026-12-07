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
}
