import Foundation
import XCTest
@testable import AstraStationCore

/// Phase 4 unit tests for zero-dep 20 ms Opus streaming voice (`VoiceStreamClient`) and
/// QR-scanned Private Mesh deep-link validation (`PrivateMeshValidator`).
final class Phase4VoiceQrTests: XCTestCase {
    private final class AtomicCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0

        func increment() {
            lock.lock()
            count += 1
            lock.unlock()
        }

        func value() -> Int {
            lock.lock()
            defer { lock.unlock() }
            return count
        }
    }

    private actor AsyncStepChannel {
        enum Step: Sendable {
            case message(VoiceStreamSocketMessage)
            case close(code: Int, reason: String)
        }

        private var queue: [Step] = []
        private var waiter: CheckedContinuation<Step?, Never>?
        private var finished = false

        init(initial: [Step] = []) {
            self.queue = initial
        }

        func push(_ step: Step) {
            if let cont = waiter {
                waiter = nil
                cont.resume(returning: step)
            } else {
                queue.append(step)
            }
        }

        func finish() {
            finished = true
            if let cont = waiter {
                waiter = nil
                cont.resume(returning: nil)
            }
        }

        func next() async -> Step? {
            if !queue.isEmpty {
                return queue.removeFirst()
            }
            if finished {
                return nil
            }
            return await withCheckedContinuation { cont in
                waiter = cont
            }
        }
    }

    private final class MockVoiceSocketTask: VoiceStreamSocketTask, @unchecked Sendable {
        private let lock = NSLock()
        private let channel: AsyncStepChannel
        private var sentMessages: [VoiceStreamSocketMessage] = []
        private var closedCode: Int = 0
        private var closedReason: String = ""

        init(initial: [AsyncStepChannel.Step] = [], closeImmediatelyAfterInitial: Bool = false) {
            self.channel = AsyncStepChannel(initial: initial)
            if closeImmediatelyAfterInitial {
                let ch = self.channel
                Task {
                    await ch.finish()
                }
            }
        }

        func push(_ step: AsyncStepChannel.Step) async {
            await channel.push(step)
        }

        func finishIncoming() async {
            await channel.finish()
        }

        func resume() {}

        func send(_ message: VoiceStreamSocketMessage) async throws {
            lock.lock()
            sentMessages.append(message)
            lock.unlock()
        }

        func receive() async throws -> VoiceStreamSocketMessage {
            guard let next = await channel.next() else {
                throw URLError(.cancelled)
            }
            switch next {
            case let .message(msg):
                return msg
            case let .close(code, reason):
                lock.lock()
                closedCode = code
                closedReason = reason
                lock.unlock()
                throw URLError(.networkConnectionLost)
            }
        }

        func close(code: Int, reason: Data?) {
            lock.lock()
            if closedCode == 0 {
                closedCode = code
                closedReason = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            }
            lock.unlock()
            let ch = channel
            Task {
                await ch.finish()
            }
        }

        func closeMetadata() -> (code: Int, reason: String) {
            lock.lock()
            defer { lock.unlock() }
            return (closedCode, closedReason)
        }

        func snapshotSent() -> [VoiceStreamSocketMessage] {
            lock.lock()
            defer { lock.unlock() }
            return sentMessages
        }
    }

    func testVoiceStreamCapabilitiesNegotiationAndLegacyFallback() async throws {
        let base = try ProtocolFixture.load()
        let creds = try base.credentials(session: "{session}")

        let modernJSON = Data(
            """
            {"protocolVersion":4,"minCompanionProtocolVersion":1,"capabilities":["opus-wss-v1","mtls-pinned","qr-pair-mesh"]}
            """.utf8
        )
        let modernCaps = try JSONDecoder().decode(VoiceStreamCapabilities.self, from: modernJSON)
        XCTAssertEqual(modernCaps.protocolVersion, 4)
        XCTAssertEqual(modernCaps.minCompanionProtocolVersion, 1)
        XCTAssertTrue(modernCaps.supportsOpusWss)

        let legacyJSON = Data("""
        {"protocolVersion":2,"minCompanionProtocolVersion":1,"capabilities":["mtls-pinned"]}
        """.utf8)
        let legacyCaps = try JSONDecoder().decode(VoiceStreamCapabilities.self, from: legacyJSON)
        XCTAssertFalse(legacyCaps.supportsOpusWss)

        // When Station lacks opus-wss-v1, VoiceStreamClient emits .fallbackRequired without opening a WS.
        let client = VoiceStreamClient()
        let openedCounter = AtomicCounter()
        let transport = VoiceStreamTransport { _, _, _ in
            openedCounter.increment()
            return MockVoiceSocketTask(closeImmediatelyAfterInitial: true)
        }
        let stream = await client.connect(
            using: creds,
            capabilities: legacyCaps,
            transport: transport
        )
        var events: [VoiceStreamEvent] = []
        for await event in stream {
            events.append(event)
        }
        XCTAssertEqual(openedCounter.value(), 0)
        guard case .fallbackRequired = events.first else {
            return XCTFail("Expected .fallbackRequired for legacy Station, got \(events)")
        }
    }

    func testVoiceStreamRequestUsesWssHeadersOnlyAndNeverLeaksTokensInUrl() throws {
        let base = try ProtocolFixture.load()
        let creds = try base.credentials(session: "{session}")
        let req = try XCTUnwrap(StationRequests.voiceStreamRequest(credentials: creds))

        XCTAssertEqual(req.url?.scheme, "wss")
        XCTAssertEqual(req.url?.path, "/api/voice/stream")
        XCTAssertNil(req.url?.query)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer \(base.deviceToken)")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Session"), base.session)
        let abs = req.url?.absoluteString ?? ""
        XCTAssertFalse(abs.contains(base.deviceToken))
        XCTAssertFalse(abs.contains(base.session))

        // Unauthenticated session fails closed (returns nil)
        let unsignedCreds = try base.credentials(session: nil)
        XCTAssertNil(StationRequests.voiceStreamRequest(credentials: unsignedCreds))
    }

    func testVoiceStreamConfigCodingKeysAndFrameCapClamping() throws {
        let oversizedJSON = Data(
            """
            {"codec":"opus","sampleRate":48000,"frameMs":20,"maxIncomingFrameBytes":999999}
            """.utf8
        )
        let decoded = try JSONDecoder().decode(VoiceStreamConfig.self, from: oversizedJSON)
        XCTAssertEqual(decoded.codec, .opus)
        XCTAssertEqual(decoded.sampleRate, 48_000)
        XCTAssertEqual(decoded.frameMs, 20)
        XCTAssertEqual(decoded.maxIncomingFrameBytes, VoiceStreamClient.maxFrameBytes)
    }

    func testVoiceStreamBinaryOpusFramingBargeInAndCloseClassification() async throws {
        let base = try ProtocolFixture.load()
        let creds = try base.credentials(session: "{session}")

        let replyAudio = Data([0x00, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x04])
        let unnamedAudio = Data([0x7F, 0x7F])
        let named = VoiceReplyFormat(codec: .pcm16, sampleRate: 24_000)
        let mockTask = MockVoiceSocketTask()
        let transport = VoiceStreamTransport { _, _, _ in mockTask }
        let client = VoiceStreamClient()
        let stream = await client.connect(using: creds, transport: transport)

        var events: [VoiceStreamEvent] = []
        var droveOutbound = false
        for await event in stream {
            events.append(event)
            if case .connected = event, !droveOutbound {
                droveOutbound = true
                // Outgoing frame > 64 KiB rejected locally before touching the wire
                let tooBig = Data(repeating: 0x11, count: VoiceStreamClient.maxFrameBytes + 1)
                do {
                    try await client.sendOpusFrame(tooBig)
                    XCTFail("Expected frameTooLarge for > 64 KiB outgoing Opus frame")
                } catch let err as VoiceStreamError {
                    XCTAssertEqual(err, .frameTooLarge(VoiceStreamClient.maxFrameBytes + 1))
                }

                try await client.sendOpusFrame(Data([0xAA, 0xBB, 0xCC, 0xDD]))
                try await client.sendInterrupt()
                try await client.sendEnd()

                await mockTask.push(.message(.string("{\"type\":\"lane\",\"lane\":\"cpu_fast\",\"reason\":\"game_mode\"}")))
                // This phone sends Opus: sound is played only once the Station said what it is.
                await mockTask.push(.message(.data(unnamedAudio)))
                await mockTask.push(.message(.string("{\"type\":\"started\",\"codec\":\"opus\",\"replyCodec\":\"pcm16\",\"replySampleRate\":24000}")))
                await mockTask.push(.message(.data(replyAudio)))
                await mockTask.push(.message(.string("{\"type\":\"interrupted\"}")))
                await mockTask.push(.message(.string("{\"type\":\"reply-end\",\"turnId\":\"turn-1\",\"lane\":\"cpu_fast\"}")))
                await mockTask.push(.close(code: VoiceStreamClient.closeCodeReplaced, reason: "replaced"))
                await mockTask.finishIncoming()
            }
        }

        XCTAssertTrue(events.contains(.laneChanged(lane: "cpu_fast", reason: "game_mode")))
        XCTAssertTrue(events.contains(.replyFormat(named)))
        let played = events.compactMap { event -> Data? in
            guard case let .audioChunk(audio, format) = event else { return nil }
            XCTAssertEqual(format, named)
            return audio
        }
        XCTAssertEqual(played, [replyAudio])
        XCTAssertTrue(events.contains(.interrupted))
        XCTAssertTrue(events.contains(.turnComplete(mood: "happy")))
        XCTAssertTrue(events.contains(.closed(.replaced)))

        XCTAssertEqual(
            VoiceStreamClient.parseServerTextFrame("{\"type\":\"reply-end\",\"turnId\":\"t-1\"}"),
            .turnComplete(mood: "happy")
        )
        XCTAssertEqual(
            VoiceStreamClient.parseServerTextFrame("{\"type\":\"done\",\"mood\":\"excited\"}"),
            .turnComplete(mood: "excited")
        )
        XCTAssertEqual(
            VoiceStreamClient.parseServerTextFrame("{\"type\":\"turn_complete\",\"mood\":\"sad\"}"),
            .turnComplete(mood: "sad")
        )
        let start = VoiceStreamClient.makeStartFrameJSON(config: VoiceStreamConfig())
        XCTAssertTrue(start.contains("\"raw\":true"))
        XCTAssertTrue(start.contains("\"replyCodec\":\"pcm16\",\"replySampleRate\":24000"))
        // A Station from before the field: right for a PCM16 turn, unknown for an Opus one.
        XCTAssertNil(VoiceStreamClient.parseServerTextFrame("{\"type\":\"started\",\"codec\":\"opus\"}"))
        XCTAssertNil(VoiceReplyFormat.assumed(for: VoiceStreamConfig()))
        XCTAssertEqual(
            VoiceReplyFormat.assumed(for: VoiceStreamConfig(codec: .pcm16, sampleRate: 16_000)),
            VoiceReplyFormat(codec: .pcm16, sampleRate: 16_000)
        )

        let sent = mockTask.snapshotSent()
        XCTAssertTrue(sent.contains(.data(Data([0xAA, 0xBB, 0xCC, 0xDD]))))
        XCTAssertTrue(sent.contains(.string("{\"type\":\"interrupt\"}")))
        XCTAssertTrue(sent.contains(.string("{\"type\":\"end\"}")))

        XCTAssertEqual(
            VoiceStreamCloseReason.classify(code: 4003, reason: "hands-off"),
            .handsOff("hands-off")
        )
        XCTAssertEqual(
            VoiceStreamCloseReason.classify(code: 4009, reason: "replaced"),
            .replaced
        )
        XCTAssertEqual(
            VoiceStreamCloseReason.classify(code: 1009, reason: "oversize"),
            .oversizeFrame
        )
    }

    func testVoiceStreamRejectsIncomingFrameOver64KiBWith1009() async throws {
        let base = try ProtocolFixture.load()
        let creds = try base.credentials(session: "{session}")

        let oversized = Data(repeating: 0x5A, count: VoiceStreamClient.maxFrameBytes + 1)
        let mockTask = MockVoiceSocketTask(
            initial: [.message(.data(oversized))],
            closeImmediatelyAfterInitial: true
        )
        let transport = VoiceStreamTransport { _, _, _ in mockTask }
        let client = VoiceStreamClient()
        let stream = await client.connect(using: creds, transport: transport)

        var events: [VoiceStreamEvent] = []
        for await event in stream {
            events.append(event)
        }
        XCTAssertTrue(events.contains(.closed(.oversizeFrame)))
        XCTAssertEqual(mockTask.closeMetadata().code, VoiceStreamClient.closeCodeOversize)
    }

    func testQrScannedPairMeshPayloadValidation() throws {
        let fp = String(repeating: "A1", count: 32)
        let validQr =
            "astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&fp=\(fp)&token=qrOneTime99&mesh=tailscale"
        let validResult = PrivateMeshValidator.parsePairMeshDeepLink(validQr)
        guard case let .success(target) = validResult else {
            return XCTFail("Expected valid QR pair-mesh payload, got \(validResult)")
        }
        XCTAssertEqual(target.normalizedAddr, "https://100.64.1.42:47821")
        XCTAssertEqual(target.mesh, .tailscale)
        XCTAssertEqual(target.certFingerprintSha256, fp)
        XCTAssertEqual(target.token, "qrOneTime99")

        // Unpinned QR payload (no fp) MUST fail closed!
        let unpinnedQr =
            "astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&token=qrOneTime99&mesh=tailscale"
        guard case let .failure(unpinnedErr) = PrivateMeshValidator.parsePairMeshDeepLink(unpinnedQr) else {
            return XCTFail("Unpinned QR payload must be rejected fail-closed")
        }
        XCTAssertEqual(unpinnedErr.code, .missingCertFingerprint)
    }
}
