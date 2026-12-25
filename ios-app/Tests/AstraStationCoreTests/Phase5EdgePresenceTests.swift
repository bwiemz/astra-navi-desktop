import CryptoKit
import Foundation
import XCTest
@testable import AstraStationCore

/// Phase 5 unit tests for:
/// - `C-4` 3-Tier iOS offline brain routing (`OfflineEdgeRouter`, `EdgeModelCatalog`, `ContextWindowRollover`)
/// - `C-5` Honest local-first Live Activity lifecycle scoping (`AstraLiveActivityPolicy`, `AstraLiveActivitySnapshotState`)
/// - `C-5` Bidirectional WatchConnectivity proxy protocol & pinned-TLS executor (`WatchRelayProtocol`, `WatchRelayExecutor`)
final class Phase5EdgePresenceTests: XCTestCase {
    // MARK: - C-4 OfflineEdgeRouter & EdgeModelCatalog

    func testOfflineEdgeRouterHardwareTieringAcross6GB8GBAnd12GBDevices() {
        let ram6GB: UInt64 = 6_000_000_000
        let ram8GB: UInt64 = 8_000_000_000
        let ram12GB: UInt64 = 12_000_000_000

        // Tier 1: iOS 26 + Apple Intelligence ALWAYS wins (0 MB download, zero app Jetsam penalty).
        let tier1 = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram8GB,
            hasAppleIntelligence: true,
            thermalNominal: true,
            batteryPercent: 85
        )
        XCTAssertEqual(tier1.tier, .appleFoundationModels)
        XCTAssertNil(tier1.recommendedModel)
        XCTAssertEqual(tier1.maxContextTokens, 4_096)

        // Tier 2 on 8 GB iPhone (no Apple Intelligence): selects Apache-2.0 Qwen3.5 0.8B.
        let tier2_8GB = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram8GB,
            hasAppleIntelligence: false,
            thermalNominal: true,
            batteryPercent: 50
        )
        XCTAssertEqual(tier2_8GB.tier, .mlxOpenWeight)
        XCTAssertEqual(tier2_8GB.recommendedModel?.id, "qwen3.5-0.8b")
        XCTAssertEqual(tier2_8GB.recommendedModel?.license, .apache2)

        // Tier 2 on 12 GB iPhone/iPad (no Apple Intelligence): selects Apache-2.0 Qwen3.5 2B.
        let tier2_12GB = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram12GB,
            hasAppleIntelligence: false,
            thermalNominal: true,
            batteryPercent: 90
        )
        XCTAssertEqual(tier2_12GB.tier, .mlxOpenWeight)
        XCTAssertEqual(tier2_12GB.recommendedModel?.id, "qwen3.5-2b")
        XCTAssertEqual(tier2_12GB.recommendedModel?.license, .apache2)

        // Tier 2 on 12 GB with explicit Gemma 4 E2B (Apache-2.0): permitted!
        let tier2Gemma4 = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram12GB,
            hasAppleIntelligence: false,
            thermalNominal: true,
            batteryPercent: 80,
            preferredModelId: "gemma-4-e2b"
        )
        XCTAssertEqual(tier2Gemma4.tier, .mlxOpenWeight)
        XCTAssertEqual(tier2Gemma4.recommendedModel?.id, "gemma-4-e2b")

        // Tier 0 on 6 GB older iPhone: strictly rejects Tier 2 to prevent iOS Jetsam termination.
        let tier0_6GB = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram6GB,
            hasAppleIntelligence: false,
            thermalNominal: true,
            batteryPercent: 95
        )
        XCTAssertEqual(tier0_6GB.tier, .outboxQueueOnly)
        XCTAssertNil(tier0_6GB.recommendedModel)
        XCTAssertEqual(tier0_6GB.maxContextTokens, 0)

        // Thermal throttling forces Tier 0 even on 12 GB device.
        let thermalBlocked = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram12GB,
            hasAppleIntelligence: false,
            thermalNominal: false,
            batteryPercent: 90
        )
        XCTAssertEqual(thermalBlocked.tier, .outboxQueueOnly)

        // Low battery (< 20%) forces Tier 0 even on 12 GB device.
        let batteryBlocked = OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: ram12GB,
            hasAppleIntelligence: false,
            thermalNominal: true,
            batteryPercent: 19
        )
        XCTAssertEqual(batteryBlocked.tier, .outboxQueueOnly)
    }

    func testEdgeModelCatalogRejectsDisallowedLicensesAndEnforcesRamFloorAndSha256() throws {
        // Approved catalog must be 100% Apache-2.0 / MIT.
        XCTAssertEqual(EdgeModelCatalog.approvedModels.count, 3)
        XCTAssertTrue(EdgeModelCatalog.isAllowedModelId("qwen3.5-0.8b"))
        XCTAssertTrue(EdgeModelCatalog.isAllowedModelId("qwen3.5-2b"))
        XCTAssertTrue(EdgeModelCatalog.isAllowedModelId("gemma-4-e2b"))
        for spec in EdgeModelCatalog.approvedModels {
            XCTAssertTrue(spec.license == .apache2 || spec.license == .mit)
            XCTAssertGreaterThanOrEqual(spec.minimumDeviceRamBytes, 7_500_000_000)
        }

        // Explicitly reject non-commercial Qwen2.5-Omni-3B & restricted-ToU Gemma 3n.
        for banned in ["Qwen2.5-Omni-3B", "qwen2.5-omni-3b", "gemma-3n", "Gemma-3n-E4B", "gemma3n"] {
            XCTAssertFalse(EdgeModelCatalog.isAllowedModelId(banned), "Must reject \(banned)")
            XCTAssertNil(EdgeModelCatalog.spec(for: banned))
            let loadResult = EdgeModelCatalog.validateLoad(
                modelId: banned,
                physicalMemoryBytes: 12_000_000_000,
                thermalNominal: true,
                batteryPercent: 90
            )
            guard case .failure(.disallowedLicense) = loadResult else {
                return XCTFail("Expected .disallowedLicense for \(banned), got \(loadResult)")
            }
            let tierDecision = OfflineEdgeRouter.selectTier(
                physicalMemoryBytes: 12_000_000_000,
                hasAppleIntelligence: false,
                thermalNominal: true,
                batteryPercent: 90,
                preferredModelId: banned
            )
            XCTAssertEqual(tierDecision.tier, .outboxQueueOnly)
        }

        // 6 GB iPhone fails insufficientMemory even for approved 2B/0.8B models.
        let sixGbCheck = EdgeModelCatalog.validateLoad(
            modelId: "qwen3.5-2b",
            physicalMemoryBytes: 6_000_000_000,
            thermalNominal: true,
            batteryPercent: 80
        )
        guard case .failure(.insufficientMemory) = sixGbCheck else {
            return XCTFail("Expected .insufficientMemory on 6 GB iPhone, got \(sixGbCheck)")
        }

        // SHA-256 weight verification (in-memory & streaming file).
        let sampleWeights = Data(repeating: 0xAB, count: 150_000)
        let digest = SHA256.hash(data: sampleWeights)
        let expectedHex = digest.map { String(format: "%02x", $0) }.joined()
        let wrongHex = String(repeating: "0", count: 64)

        XCTAssertEqual(
            EdgeModelCatalog.verifyWeightsSHA256(sampleWeights, expectedHex: expectedHex),
            .success(expectedHex)
        )
        guard case .failure(.sha256Mismatch) = EdgeModelCatalog.verifyWeightsSHA256(sampleWeights, expectedHex: wrongHex) else {
            return XCTFail("Expected sha256Mismatch for wrong digest")
        }
        guard case .failure(.invalidDigest) = EdgeModelCatalog.verifyWeightsSHA256(sampleWeights, expectedHex: "short") else {
            return XCTFail("Expected invalidDigest for short hex")
        }

        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("astra-phase5-weights-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let weightsFile = tmpDir.appendingPathComponent("weights.bin")
        try sampleWeights.write(to: weightsFile)

        XCTAssertEqual(
            EdgeModelCatalog.verifyFileSHA256(at: weightsFile, expectedHex: expectedHex),
            .success(expectedHex)
        )
        guard case .failure(.sha256Mismatch) = EdgeModelCatalog.verifyFileSHA256(at: weightsFile, expectedHex: wrongHex) else {
            return XCTFail("Expected streaming sha256Mismatch for wrong digest")
        }
    }

    func testContextWindowRolloverEnforces4096TokenCeilingDeterministically() {
        let rollover = ContextWindowRollover(maxTokens: 4_096, reservedResponseTokens: 768)
        XCTAssertEqual(rollover.maxTokens, 4_096)
        XCTAssertEqual(rollover.promptTokenBudget, 3_328)

        var state = ContextRolloverState(
            systemPrompt: "You are Pocket Astra running offline on iPhone."
        )
        var rolledOverAtLeastOnce = false

        // Feed 25 substantial turns to exceed the 4,096-token budget cleanly.
        for idx in 1 ... 25 {
            let chunk = String(repeating: "Mission status update \(idx) on branch feat-phase5. ", count: 16)
            state = rollover.append(EdgeContextTurn(role: idx % 2 == 0 ? "assistant" : "user", text: chunk), to: state)
            XCTAssertLessThanOrEqual(
                state.estimatedTokens,
                rollover.promptTokenBudget,
                "Turn \(idx) exceeded promptTokenBudget (\(state.estimatedTokens) > \(rollover.promptTokenBudget))"
            )
            XCTAssertLessThanOrEqual(state.estimatedTokens, 4_096)
            if state.didRollover {
                rolledOverAtLeastOnce = true
            }
        }

        XCTAssertTrue(rolledOverAtLeastOnce, "Expected sliding-summary rollover to trigger under 4,096 ceiling")
        XCTAssertFalse(state.rollingSummary.isEmpty, "Evicted turns must be condensed into rollingSummary")
        XCTAssertFalse(state.recentTurns.isEmpty, "Newest turns must remain available")

        // Force rollover recovery (as triggered on .exceededContextWindowSize) stays bounded.
        let forced = rollover.forceRollover(state)
        XCTAssertTrue(forced.didRollover)
        XCTAssertLessThanOrEqual(forced.estimatedTokens, rollover.promptTokenBudget)

        let seededInstructions = rollover.buildSessionInstructions(from: forced)
        XCTAssertTrue(seededInstructions.contains("Prior offline conversation summary:"))
        XCTAssertLessThanOrEqual(ContextWindowRollover.estimateTokens(seededInstructions), rollover.promptTokenBudget + 16)

        // Single huge turn is clipped cleanly without exceeding 4,096 tokens.
        let gigantic = String(repeating: "A", count: 40_000)
        let afterHuge = rollover.append(EdgeContextTurn(role: "user", text: gigantic), to: forced)
        XCTAssertLessThanOrEqual(afterHuge.estimatedTokens, rollover.promptTokenBudget)
    }

    // MARK: - C-5 Honest Local-First Live Activity Scoping

    func testAstraLiveActivityHonestSnapshotScoping() throws {
        let t0 = Date(timeIntervalSince1970: 1_765_000_000)

        // 1. Active AVAudioSession voice call stays genuinely live in BOTH foreground and background.
        let bgVoice = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: .background,
                hasActiveAudioSession: true,
                isDockedMonitoring: false,
                hasActiveMission: false,
                hasRunningActivity: true,
                mood: .happy,
                headline: "Talking with Astra",
                progress: 0.0,
                now: t0
            )
        )
        guard case let .live(voiceSnap) = bgVoice else {
            return XCTFail("Expected .live during active AVAudioSession voice call, got \(bgVoice)")
        }
        XCTAssertEqual(voiceSnap.phase, .voiceCall)
        XCTAssertTrue(voiceSnap.isLiveStreamActive)

        // 2. Background WITHOUT active audio session MUST suspend cleanly to honest timestamped snapshot!
        let bgNoAudio = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: .background,
                hasActiveAudioSession: false,
                isDockedMonitoring: false,
                hasActiveMission: true,
                hasRunningActivity: true,
                mood: .thinking,
                headline: "Render nightly build (3/5)",
                progress: 0.6,
                now: t0
            )
        )
        guard case let .suspendWithSnapshot(suspended) = bgNoAudio else {
            return XCTFail("Expected .suspendWithSnapshot when backgrounded without audio, got \(bgNoAudio)")
        }
        XCTAssertEqual(suspended.phase, .snapshotSuspended)
        XCTAssertFalse(suspended.isLiveStreamActive)
        XCTAssertEqual(suspended.snapshotTimestamp, t0)
        XCTAssertEqual(suspended.progress, 0.6, accuracy: 0.001)

        // 3. Foreground docked monitoring -> .dockedMonitoring live.
        let fgDocked = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: .active,
                hasActiveAudioSession: false,
                isDockedMonitoring: true,
                hasActiveMission: false,
                hasRunningActivity: false,
                mood: .neutral,
                headline: "Nightstand monitor",
                progress: 0.0,
                now: t0
            )
        )
        guard case let .live(dockedSnap) = fgDocked else {
            return XCTFail("Expected .live(.dockedMonitoring), got \(fgDocked)")
        }
        XCTAssertEqual(dockedSnap.phase, .dockedMonitoring)
        XCTAssertTrue(dockedSnap.isLiveStreamActive)

        // 4. Foreground active mission -> .missionActive live.
        let fgMission = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: .active,
                hasActiveAudioSession: false,
                isDockedMonitoring: false,
                hasActiveMission: true,
                hasRunningActivity: false,
                mood: .thinking,
                headline: "Deploying release",
                progress: 0.4,
                now: t0
            )
        )
        guard case let .live(missionSnap) = fgMission else {
            return XCTFail("Expected .live(.missionActive), got \(fgMission)")
        }
        XCTAssertEqual(missionSnap.phase, .missionActive)
        XCTAssertTrue(missionSnap.isLiveStreamActive)

        // 5. Foreground idle with nothing active -> .endActivity.
        let fgIdle = AstraLiveActivityPolicy.evaluate(
            AstraLiveActivityPolicy.Inputs(
                scene: .active,
                hasActiveAudioSession: false,
                isDockedMonitoring: false,
                hasActiveMission: false,
                hasRunningActivity: true,
                now: t0
            )
        )
        XCTAssertEqual(fgIdle, .endActivity)

        // 6. Snapshot Codable round-trip & progress clamping.
        let rawOvershoot = Data(
            """
            {"phase":"missionActive","mood":"excited","headline":"Build","progress":2.7,"snapshotTimestamp":1000,"isLiveStreamActive":true}
            """.utf8
        )
        let decoded = try JSONDecoder().decode(AstraLiveActivitySnapshotState.self, from: rawOvershoot)
        XCTAssertEqual(decoded.progress, 1.0, accuracy: 0.0001)
        XCTAssertEqual(decoded.mood, .excited)
    }

    // MARK: - C-5 WatchRelayProtocol & WatchRelayExecutor

    func testWatchRelayProtocolRefusesPcOnlyEnforces64KiBCapAndRedactsLogs() throws {
        let validApprovalId = "appr_watch_safe_123456"
        let station = try ProtocolFixture.load().certificateSha256

        // 1. pcOnly approval MUST be refused at encode AND decode!
        let pcOnlyApprove = WatchRelayRequest(
            requestId: "req-pc-only-1",
            action: .approve,
            station: station,
            approvalId: validApprovalId,
            allow: true,
            pcOnly: true,
            metadataText: "Rotate release signing key"
        )
        XCTAssertTrue(pcOnlyApprove.isPcOnlyBlocked)
        guard case .failure(.pcOnlyRefused) = WatchRelayCodec.encodeRequest(pcOnlyApprove) else {
            return XCTFail("Expected .pcOnlyRefused on encode for pcOnly approval")
        }

        // Even if a tampered wire payload has pcOnly=false but sensitive keywords in metadataText, decode refuses!
        let tamperedJSON = Data(
            """
            {"requestId":"req-tamper","action":"decideRecovery","proposalId":"rec_1","allow":true,"pcOnly":false,"sensitive":false,"metadataText":"Unlock keychain signing credential"}
            """.utf8
        )
        guard case .failure(.pcOnlyRefused) = WatchRelayCodec.decodeRequest(from: tamperedJSON) else {
            return XCTFail("Expected .pcOnlyRefused on decode for sensitive keyword metadata")
        }

        // 2. Payload > 64 KiB MUST be refused on both encode and decode!
        let hugeText = String(repeating: "x", count: WatchRelayRequest.maxPayloadBytes + 512)
        let oversizeReq = WatchRelayRequest(
            requestId: "req-oversize",
            action: .ptt,
            station: station,
            text: hugeText
        )
        guard case .failure(.payloadTooLarge) = WatchRelayCodec.encodeRequest(oversizeReq) else {
            return XCTFail("Expected .payloadTooLarge for > 64 KiB relay request")
        }
        let oversizeRaw = Data(repeating: 0x20, count: WatchRelayRequest.maxPayloadBytes + 1)
        guard case .failure(.payloadTooLarge) = WatchRelayCodec.decodeRequest(from: oversizeRaw) else {
            return XCTFail("Expected .payloadTooLarge when decoding > 64 KiB data")
        }

        // 3. Valid serialization round-trip via WatchConnectivity message dictionary.
        let benignReq = WatchRelayRequest(
            requestId: "req-ptt-01",
            action: .ptt,
            station: station,
            text: "How is the nightly render?",
            waitForReplyMs: 5_000
        )
        let msgResult = WatchRelayCodec.toWatchMessage(benignReq)
        guard case let .success(wcMessage) = msgResult else {
            return XCTFail("Expected valid watch message encoding, got \(msgResult)")
        }
        let parsedOpt = WatchRelayCodec.request(fromWatchMessage: wcMessage)
        guard case let .success(roundTripped)? = parsedOpt else {
            return XCTFail("Expected round-tripped WatchRelayRequest, got \(String(describing: parsedOpt))")
        }
        XCTAssertEqual(roundTripped, benignReq)

        // 4. Redacted log output MUST NOT contain user message prose or secrets.
        let redacted = WatchRelayCodec.redactForLog(benignReq)
        XCTAssertTrue(redacted.contains("action=ptt"))
        XCTAssertFalse(redacted.contains("nightly render"))
    }

    func testWatchRelayExecutorRunsPinnedTlsRequestsAndBlocksPcOnlyWithoutTouchingNetwork() async throws {
        let base = try ProtocolFixture.load()
        let creds = try base.credentials(session: "{session}")
        let source = StubSource(current: creds)
        let pinLog = PinLog()
        let transport = StationTransport.stubbed(log: pinLog)
        let executor = WatchRelayExecutor()

        // 1. pcOnly approval fails closed WITHOUT issuing any HTTP request!
        StationStub.play([])
        let blockedResp = await executor.execute(
            WatchRelayRequest(
                requestId: "req-block-01",
                action: .approve,
                station: creds.pin.hex,
                approvalId: "appr_watch_safe_123456",
                allow: true,
                pcOnly: true
            ),
            using: source,
            transport: transport
        )
        XCTAssertFalse(blockedResp.ok)
        XCTAssertEqual(blockedResp.statusCode, 403)
        XCTAssertEqual(blockedResp.errorCode, HybridRecoveryClient.pcOnlyErrorCode)
        XCTAssertEqual(StationStub.requests().count, 0)

        // 2. Status relay fetches companion state + pending handoff over pinned TLS.
        let stateBody = Data(
            """
            {"mood":"happy","expression":"happy","status":"idle","pendingApprovalsCount":0,"pendingApprovals":[],"dndActive":false,"dndReasons":[],"gameActive":false,"presence":{"state":"home"},"unreadNotifications":0,"queuedNotifications":0,"vrmAvailable":false,"authenticatedSession":true,"timestamp":"2026-12-08T18:00:00Z"}
            """.utf8
        )
        let handoffBody = Data("""
        {"ok":true,"pending":null,"tickets":[]}
        """.utf8)
        StationStub.play([
            .http(status: 200, body: stateBody),
            .http(status: 200, body: handoffBody),
        ])
        let statusResp = await executor.execute(
            WatchRelayRequest(requestId: "req-status-01", action: .status),
            using: source,
            transport: transport
        )
        XCTAssertTrue(statusResp.ok)
        XCTAssertEqual(statusResp.statusCode, 200)
        XCTAssertEqual(statusResp.companionState?.mood, "happy")
        XCTAssertEqual(pinLog.all().last, creds.pin)

        // 3. PTT text relay returns replied response over pinned TLS.
        let pttBody = Data(
            """
            {"ok":true,"status":"replied","transcript":"Status?","reply":"All green!","mood":"happy"}
            """.utf8
        )
        StationStub.play([.http(status: 200, body: pttBody)])
        let pttResp = await executor.execute(
            WatchRelayRequest(requestId: "req-ptt-02", action: .ptt, station: creds.pin.hex, text: "Status?"),
            using: source,
            transport: transport
        )
        XCTAssertTrue(pttResp.ok)
        XCTAssertEqual(pttResp.pttResponse?.reply, "All green!")

        // 4. Benign non-pcOnly approval relay settles cleanly.
        StationStub.play([.http(status: 200, body: Data("{\"ok\":true}".utf8))])
        let approveResp = await executor.execute(
            WatchRelayRequest(
                requestId: "req-approve-01",
                action: .approve,
                station: creds.pin.hex,
                approvalId: "appr_watch_safe_123456",
                allow: true,
                pcOnly: false
            ),
            using: source,
            transport: transport
        )
        XCTAssertTrue(approveResp.ok)
        XCTAssertEqual(approveResp.statusCode, 200)
    }
}
