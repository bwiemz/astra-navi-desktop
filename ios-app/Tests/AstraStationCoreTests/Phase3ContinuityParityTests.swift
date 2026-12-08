import Foundation
import XCTest
@testable import AstraStationCore

/// Phase 1-2 Continuity, Hybrid Recovery, Biometric Step-Up (<= 5m), and Private Mesh Pinning
/// parity tests matching `src/core/station.ts`, `src/core/tailscaleMesh.ts`, and
/// `Fixtures/watch-companion-protocol.json`.
final class Phase3ContinuityParityTests: XCTestCase {
    override func tearDown() {
        StationStub.play([])
        super.tearDown()
    }

    private func json(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    private func loadWatchFixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("Fixtures")
            .appendingPathComponent("watch-companion-protocol.json")
        let data = try Data(contentsOf: url)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    // MARK: - Handoff Continuity (`GET /api/handoff/pending`, `POST /api/handoff`, `GET /api/handoff/thread`, SSE)

    func testHandoffPendingCreateClaimReplayAndTainted403() async throws {
        let base = try ProtocolFixture.load()
        let unsignedSource = StubSource(current: try base.credentials(session: nil))
        let signedSource = StubSource(current: try base.credentials(session: "{session}"))
        let pins = PinLog()
        let client = HandoffContinuityClient()

        // 1. GET /api/handoff/pending works Bearer-only (no X-Session header) over pinned TLS
        StationStub.play([
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "pending": [
                        "id": "hoff_ticket_0000001234",
                        "title": "Continue with Astra",
                        "missionTitle": "Render nightly build",
                        "missionId": "m-a1b2c3",
                        "from": "desktop",
                        "to": "mobile",
                        "createdAt": 1_765_044_000_000,
                        "expiresAt": 1_765_044_300_000,
                    ],
                    "tickets": [
                        [
                            "id": "hoff_ticket_0000001234",
                            "title": "Continue with Astra",
                            "missionTitle": "Render nightly build",
                            "missionId": "m-a1b2c3",
                            "from": "desktop",
                            "to": "mobile",
                            "createdAt": 1_765_044_000_000,
                            "expiresAt": 1_765_044_300_000,
                        ],
                    ],
                ])
            ),
        ])

        let pendingOutcome = await client.fetchPendingHandoff(
            using: unsignedSource,
            transport: .stubbed(log: pins)
        )
        guard case let .ok(pendingResp) = pendingOutcome else {
            return XCTFail("Expected .ok pending handoff, got \(pendingOutcome)")
        }
        XCTAssertEqual(pendingResp.pending?.id, "hoff_ticket_0000001234")
        XCTAssertEqual(pendingResp.pending?.missionTitle, "Render nightly build")
        XCTAssertEqual(pins.all().map(\.hex), [base.certificateSha256])

        let pendingReq = try XCTUnwrap(StationStub.requests().first?.request)
        XCTAssertEqual(pendingReq.httpMethod, "GET")
        XCTAssertEqual(pendingReq.url?.path, "/api/handoff/pending")
        XCTAssertEqual(pendingReq.value(forHTTPHeaderField: "Authorization"), "Bearer \(base.deviceToken)")
        XCTAssertNil(pendingReq.value(forHTTPHeaderField: "X-Session"))

        // 2. POST /api/handoff create -> 201
        StationStub.play([
            .http(
                status: 201,
                body: try json([
                    "ok": true,
                    "ticketId": "hoff_ticket_0000001234",
                    "ticket": [
                        "id": "hoff_ticket_0000001234",
                        "from": "desktop",
                        "to": "mobile",
                        "title": "Continue with Astra",
                        "summary": "Continue nightly build check",
                        "missionId": "m-a1b2c3",
                        "missionTitle": "Render nightly build",
                        "createdAt": 1_765_044_000_000,
                        "expiresAt": 1_765_044_300_000,
                    ],
                ])
            ),
        ])
        let created = await client.createHandoff(
            summary: "Continue nightly build check",
            title: "Continue with Astra",
            missionId: "m-a1b2c3",
            missionTitle: "Render nightly build",
            using: signedSource,
            transport: .stubbed()
        )
        guard case let .created(createResp) = created else {
            return XCTFail("Expected .created, got \(created)")
        }
        XCTAssertEqual(createResp.ticketId, "hoff_ticket_0000001234")

        // 3. POST /api/handoff claim -> 200 (single-use ticket + thread + pinnedMission), then 409 replay
        StationStub.play([
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "ticket": [
                        "id": "hoff_ticket_0000001234",
                        "from": "desktop",
                        "to": "mobile",
                        "title": "Continue with Astra",
                        "summary": "Continue nightly build check",
                        "missionId": "m-a1b2c3",
                        "missionTitle": "Render nightly build",
                        "createdAt": 1_765_044_000_000,
                        "expiresAt": 1_765_044_300_000,
                    ],
                    "pinnedMission": [
                        "id": "m-a1b2c3",
                        "title": "Render nightly build",
                        "state": "running",
                        "steps": [
                            ["title": "Compile assets", "where": "here", "state": "done"],
                            ["title": "Run tests", "where": "here", "state": "running"],
                        ],
                    ],
                    "thread": [
                        [
                            "id": "turn-0001",
                            "role": "assistant",
                            "source": "desktop",
                            "from": "Astra",
                            "text": "Build step 2 completed cleanly on desktop.",
                            "at": "2026-12-06T18:01:00.000Z",
                        ],
                    ],
                ])
            ),
            .http(
                status: 409,
                body: try json([
                    "error": "Handoff ticket is missing, expired, or already claimed.",
                ])
            ),
        ])

        let claimed = await client.claimHandoff(
            ticketId: "hoff_ticket_0000001234",
            endpoint: .mobile,
            using: signedSource,
            transport: .stubbed()
        )
        guard case let .claimed(claimResp) = claimed else {
            return XCTFail("Expected .claimed, got \(claimed)")
        }
        XCTAssertEqual(claimResp.ticket.id, "hoff_ticket_0000001234")
        XCTAssertEqual(claimResp.pinnedMission?.title, "Render nightly build")
        XCTAssertEqual(claimResp.thread.count, 1)
        XCTAssertEqual(claimResp.thread.first?.from, "Astra")

        let claimReq = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(claimReq.request.url?.path, "/api/handoff")
        XCTAssertEqual(claimReq.request.value(forHTTPHeaderField: "X-Session"), base.session)
        XCTAssertEqual(
            jsonObject(claimReq.body),
            (["action": "claim", "ticketId": "hoff_ticket_0000001234", "endpoint": "mobile"] as [String: Any])
                as NSDictionary
        )

        let replay = await client.claimHandoff(
            ticketId: "hoff_ticket_0000001234",
            endpoint: .mobile,
            using: signedSource,
            transport: .stubbed()
        )
        guard case .alreadyClaimedOrExpired = replay else {
            return XCTFail("Expected .alreadyClaimedOrExpired on 409 replay, got \(replay)")
        }

        // 4. Tainted / local-only session -> 403 local-only-or-tainted-session on claim & thread
        let taintedBody = try json([
            "ok": false,
            "blocked": true,
            "reason": "local-only-or-tainted-session",
            "error": "Handoff blocked: session contains local-only or tainted context.",
        ])
        StationStub.play([
            .http(status: 403, body: taintedBody),
            .http(status: 403, body: taintedBody),
        ])

        let blockedClaim = await client.claimHandoff(
            ticketId: "hoff_ticket_tainted",
            endpoint: .mobile,
            using: signedSource,
            transport: .stubbed()
        )
        guard case let .blocked(claimReason, _) = blockedClaim else {
            return XCTFail("Expected .blocked on tainted claim, got \(blockedClaim)")
        }
        XCTAssertEqual(claimReason, HandoffContinuityClient.blockedReasonLocalOnlyOrTainted)

        let blockedThread = await client.fetchThread(using: signedSource, transport: .stubbed())
        guard case let .blocked(threadReason, _) = blockedThread else {
            return XCTFail("Expected .blocked on tainted thread, got \(blockedThread)")
        }
        XCTAssertEqual(threadReason, HandoffContinuityClient.blockedReasonLocalOnlyOrTainted)
    }

    func testHandoffSSEFrameParserDecodesHandoffReadyAndThreadMirrorFrames() {
        let stream = """
        : still here

        data: {"type":"mood","mood":"happy"}

        data: {"type":"handoff-ready","ticket":{"id":"hoff_sse_01","title":"Continue with Astra","missionTitle":"Nightly QA","missionId":"m-112233","from":"desktop","to":"mobile","createdAt":1765044000000,"expiresAt":1765044300000}}

        data: {"type":"thread-mirror","turn":{"id":"turn-99","role":"assistant","source":"desktop","from":"Astra","text":"Tests are green.","at":"2026-12-06T18:05:00.000Z"},"pinnedMission":{"id":"m-112233","title":"Nightly QA","state":"running","steps":[]}}

        """
        let events = HandoffContinuityClient.parseSSEStream(stream)
        XCTAssertEqual(events.count, 2)

        guard case let .handoffReady(card) = events[0] else {
            return XCTFail("Expected .handoffReady first, got \(events[0])")
        }
        XCTAssertEqual(card.id, "hoff_sse_01")
        XCTAssertEqual(card.missionTitle, "Nightly QA")

        guard case let .threadMirror(turn, pinned) = events[1] else {
            return XCTFail("Expected .threadMirror second, got \(events[1])")
        }
        XCTAssertEqual(turn.id, "turn-99")
        XCTAssertEqual(turn.text, "Tests are green.")
        XCTAssertEqual(pinned?.id, "m-112233")
    }

    // MARK: - Hybrid Recovery (`<= 2` Cap, `pcOnly` 403, `401 fresh-biometric` Step-Up & Keychain Purge)

    func testHybridRecoveryEnforcesMaxAttemptsCapAndPcOnlyClassification() async throws {
        let base = try ProtocolFixture.load()
        let source = StubSource(current: try base.credentials(session: "{session}"))
        let client = HybridRecoveryClient()

        // 1. Attempt 3/2 fails closed locally without touching the wire
        let overCap = HybridRecoveryProposal(
            proposalId: "rec_over_cap_003",
            missionId: "m-a1b2c3",
            taskId: "mission:m-a1b2c3",
            stepNumber: 2,
            totalSteps: 4,
            failedStepTitle: "Run tests",
            failureReason: "Timeout",
            proposedStepTitle: "Retry tests",
            proposedToolName: "run_command",
            proposedCommandPreview: "npm test",
            recoveryAttempt: 3,
            maxAttempts: 2,
            sensitive: false,
            pcOnly: false,
            status: .pending
        )
        XCTAssertFalse(overCap.isWithinAttemptCap)
        let overCapResult = await client.decideRecovery(
            proposal: overCap,
            allow: true,
            using: source,
            transport: .stubbed()
        )
        XCTAssertEqual(overCapResult, .failure(.maxAttemptsExceeded(attempt: 3, maxAttempts: 2)))
        XCTAssertTrue(StationStub.requests().isEmpty)

        // 2. Sensitive / mission_resume / signing-key proposal is classified pcOnly fail-closed
        let missionResumeProp = HybridRecoveryProposal(
            proposalId: "rec_resume_001",
            missionId: "m-a1b2c3",
            taskId: "mission:m-a1b2c3",
            stepNumber: 3,
            totalSteps: 4,
            failedStepTitle: "Resume crashed task",
            failureReason: "Process restarted",
            proposedStepTitle: "Run mission_resume",
            proposedToolName: "mission_resume",
            proposedCommandPreview: "resume --force",
            recoveryAttempt: 1,
            maxAttempts: 2,
            sensitive: false,
            pcOnly: false,
            status: .pending
        )
        XCTAssertTrue(missionResumeProp.effectivePcOnly)
        let pcOnlyLocal = await client.decideRecovery(
            proposal: missionResumeProp,
            allow: true,
            using: source,
            transport: .stubbed()
        )
        guard case .failure(.pcOnlyApproval) = pcOnlyLocal else {
            return XCTFail("Expected local .pcOnlyApproval failure, got \(pcOnlyLocal)")
        }
        XCTAssertTrue(StationStub.requests().isEmpty)

        // 3. Server 403 pc-only-approval surfaces typed `.pcOnlyApproval(reason:)`
        StationStub.play([
            .http(
                status: 403,
                body: try json([
                    "ok": false,
                    "error": "pc-only-approval",
                    "reason": "Approve sensitive, key, or mission-resume actions directly on your PC.",
                ])
            ),
        ])
        let pcOnlyRemote = await client.decideRecovery(
            proposalId: "rec_sensitive_002",
            allow: true,
            using: source,
            transport: .stubbed()
        )
        XCTAssertEqual(
            pcOnlyRemote,
            .failure(.pcOnlyApproval(reason: "Approve sensitive, key, or mission-resume actions directly on your PC."))
        )

        // 4. Household member 403 on GET /api/mission/inbox surfaces `.ownerOnlyForbidden`
        StationStub.play([
            .http(
                status: 403,
                body: try json(["error": "Only the machine owner may perform this action."])
            ),
        ])
        let memberInbox = await client.fetchMissionInbox(using: source, transport: .stubbed())
        guard case .failure(.ownerOnlyForbidden) = memberInbox else {
            return XCTFail("Expected .ownerOnlyForbidden on household member 403, got \(memberInbox)")
        }
    }

    func testBiometricStepUpPolicyFreshnessRefreshAndKeychainPurgeOnRevokedKey() async throws {
        let base = try ProtocolFixture.load()
        let secrets = InMemorySecretStore()
        let policy = BiometricStepUpPolicy(secrets: secrets)
        let validUnlockKey = String(repeating: "u", count: 43)

        // Store unlock key strictly in SecretStore (never UserDefaults)
        let storedOk = await policy.storeUnlockKey(validUnlockKey)
        XCTAssertTrue(storedOk)
        let hasKey = await policy.hasStoredUnlockKey()
        XCTAssertTrue(hasKey)
        XCTAssertEqual(secrets.read(BiometricStepUpPolicy.unlockKeySecretName), validUnlockKey)

        // Freshness boundary: <= 300_000 ms is fresh; > 300_000 ms is stale
        let t0: Int64 = 1_765_044_000_000
        await policy.recordAuth(method: .biometric, freshAuthAt: t0, maxAgeMs: 600_000)
        // Hard-clamped to 300_000 ms (5m)
        let maxAge = await policy.freshAuthMaxAgeMs
        XCTAssertEqual(maxAge, 300_000)
        let freshAtExactBoundary = await policy.isFresh(nowMs: t0 + 300_000)
        let staleAfterBoundary = await policy.isFresh(nowMs: t0 + 300_001)
        XCTAssertTrue(freshAtExactBoundary)
        XCTAssertFalse(staleAfterBoundary)

        // End-to-end 401 fresh-biometric -> POST /unlock -> 200 -> decide_recovery retry -> 200
        let store = StationCredentialStore(secrets: InMemorySecretStore([
            StationCredentialStore.deviceTokenName: base.deviceToken,
        ]))
        await store.setStation(address: base.address, pinHex: base.certificateSha256)
        await store.take(StationPageBridge.HandOver(session: base.session, deviceToken: base.deviceToken))

        StationStub.play([
            .http(
                status: 401,
                body: try json([
                    "ok": false,
                    "error": "Fresh biometric or sign-in verification (within 5 minutes) is required.",
                    "need": "fresh-biometric",
                    "maxAgeMs": 300_000,
                ])
            ),
            .http(
                status: 200,
                body: try json([
                    "session": base.newerSession,
                    "unlock": true,
                    "authMethod": "biometric",
                    "freshAuthAt": t0 + 305_000,
                    "freshAuthMaxAgeMs": 300_000,
                ])
            ),
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "action": "decide_recovery",
                    "taskId": "mission:m-a1b2c3",
                    "message": "Approved revised step 2.",
                    "snapshot": [
                        "version": 1,
                        "verifiedOutcomes": [],
                        "recoveryProposals": [],
                        "updatedAt": "2026-12-06T18:05:00.000Z",
                    ],
                ])
            ),
        ])

        let recoveryClient = HybridRecoveryClient()
        let stepUpResult = await recoveryClient.decideRecoveryWithStepUp(
            proposalId: "rec_benign_step2_001",
            allow: true,
            taskId: "mission:m-a1b2c3",
            stepUpPolicy: policy,
            unlockKeyProvider: { validUnlockKey },
            onSessionUpdated: { handOver in await store.take(handOver) },
            using: store,
            transport: .stubbed()
        )
        guard case let .success(actResp) = stepUpResult else {
            return XCTFail("Expected .success after biometric step-up refresh, got \(stepUpResult)")
        }
        XCTAssertTrue(actResp.ok)
        let reqs = StationStub.requests()
        XCTAssertEqual(reqs.count, 3)
        XCTAssertEqual(reqs[0].request.url?.path, "/api/mission/inbox/act")
        XCTAssertEqual(reqs[1].request.url?.path, "/unlock")
        XCTAssertEqual(reqs[1].request.value(forHTTPHeaderField: "X-Session"), base.session)
        XCTAssertEqual(reqs[2].request.url?.path, "/api/mission/inbox/act")
        XCTAssertEqual(reqs[2].request.value(forHTTPHeaderField: "X-Session"), base.newerSession)

        let freshNow = await policy.isFresh(nowMs: t0 + 310_000)
        XCTAssertTrue(freshNow)

        // Revoked unlock key: 401 from POST /unlock MUST purge key from Keychain immediately!
        StationStub.play([
            .http(
                status: 401,
                body: try json([
                    "error": "This device has to sign in with the password.",
                    "need": "sign-in",
                ])
            ),
        ])
        let revokedOutcome = await policy.refreshFreshAuth(using: store, transport: .stubbed())
        guard case .revokedUnlockKey = revokedOutcome else {
            return XCTFail("Expected .revokedUnlockKey on 401 unlock failure, got \(revokedOutcome)")
        }
        XCTAssertNil(secrets.read(BiometricStepUpPolicy.unlockKeySecretName))
        let hasKeyAfterPurge = await policy.hasStoredUnlockKey()
        XCTAssertFalse(hasKeyAfterPurge)
        let freshAfterPurge = await policy.isFresh(nowMs: t0 + 310_000)
        XCTAssertFalse(freshAfterPurge)
    }

    // MARK: - PrivateMeshValidator (Positive & All Negative Security Vectors)

    func testPrivateMeshValidatorMatchesAllPositiveAndNegativeParityVectors() throws {
        let watchFixture = try loadWatchFixture()
        let p3 = try XCTUnwrap(watchFixture["phase3Continuity"] as? [String: Any])
        let meshSection = try XCTUnwrap(p3["privateMesh"] as? [String: Any])
        let validEndpoints = try XCTUnwrap(meshSection["validEndpoints"] as? [[String: Any]])
        let rejectedEndpoints = try XCTUnwrap(meshSection["rejectedEndpoints"] as? [[String: Any]])
        let rejectedDeepLinks = try XCTUnwrap(meshSection["rejectedDeepLinks"] as? [[String: Any]])

        // 1. All valid endpoints & deep links pass with normalized 64-uppercase-hex pin
        for entry in validEndpoints {
            let addr = try XCTUnwrap(entry["addr"] as? String)
            let mesh = try XCTUnwrap(entry["mesh"] as? String)
            let fp = try XCTUnwrap(entry["fp"] as? String)
            let token = try XCTUnwrap(entry["token"] as? String)

            let validated = PrivateMeshValidator.validateEndpoint(
                addr: addr,
                certFingerprintSha256: fp,
                mesh: mesh,
                token: token,
                requireToken: true
            )
            guard case let .success(target) = validated else {
                return XCTFail("Expected valid mesh endpoint \(addr) (\(mesh)), got \(validated)")
            }
            XCTAssertEqual(target.certFingerprintSha256.count, 64)
            XCTAssertEqual(target.certFingerprintSha256, target.certFingerprintSha256.uppercased())
            XCTAssertEqual(target.mesh.rawValue, mesh)
            XCTAssertNotNil(StationAddress(target.normalizedAddr))

            // Round-trip via astranavi://pair-mesh deep link
            var comps = URLComponents()
            comps.scheme = "astranavi"
            comps.host = "pair-mesh"
            comps.queryItems = [
                URLQueryItem(name: "addr", value: target.normalizedAddr),
                URLQueryItem(name: "fp", value: target.certFingerprintSha256),
                URLQueryItem(name: "token", value: token),
                URLQueryItem(name: "mesh", value: mesh),
            ]
            let deepLink = try XCTUnwrap(comps.url)
            let parsed = PrivateMeshValidator.parsePairMeshDeepLink(deepLink)
            guard case let .success(parsedTarget) = parsed else {
                return XCTFail("Expected valid deep link \(deepLink), got \(parsed)")
            }
            XCTAssertEqual(parsedTarget, target)
        }

        // 2. All negative endpoint vectors fail closed with exact validation codes
        for entry in rejectedEndpoints {
            let name = try XCTUnwrap(entry["name"] as? String)
            let addr = try XCTUnwrap(entry["addr"] as? String)
            let mesh = entry["mesh"] as? String
            let fp = entry["fp"] as? String
            let expectedCode = try XCTUnwrap(entry["expectedCode"] as? String)

            let result = PrivateMeshValidator.validateEndpoint(
                addr: addr,
                certFingerprintSha256: fp,
                mesh: mesh,
                token: nil,
                requireToken: false
            )
            guard case let .failure(err) = result else {
                return XCTFail("Expected failure for \(name), got \(result)")
            }
            XCTAssertEqual(err.code.rawValue, expectedCode, "Wrong error code for \(name)")
        }

        // 3. All negative deep link vectors (astra_tok_*, Bearer*, extra URI parts) fail closed
        for entry in rejectedDeepLinks {
            let name = try XCTUnwrap(entry["name"] as? String)
            let uri = try XCTUnwrap(entry["uri"] as? String)
            let expectedCode = try XCTUnwrap(entry["expectedCode"] as? String)

            let result = PrivateMeshValidator.parsePairMeshDeepLink(uri)
            guard case let .failure(err) = result else {
                return XCTFail("Expected failure for deep link \(name), got \(result)")
            }
            XCTAssertEqual(err.code.rawValue, expectedCode, "Wrong error code for deep link \(name)")
        }

        // 4. Extra negative check: StationAddress also rejects link-local 169.254.169.254
        XCTAssertNil(StationAddress("https://169.254.169.254:47821/"))
        XCTAssertNotNil(StationAddress("https://my-pc.tailnet-abc.ts.net:47821/"))
        XCTAssertNotNil(StationAddress("https://[::1]:47821/"))
    }

    func testCompanionWidgetSnapshotEncodesRecoveryAndHandoffStatusWithoutSecrets() throws {
        let proposal = HybridRecoveryProposal(
            proposalId: "rec_widget_01",
            missionId: "m-a1b2c3",
            taskId: "mission:m-a1b2c3",
            stepNumber: 2,
            totalSteps: 4,
            failedStepTitle: "Run build",
            failureReason: "Secret command failure detail that must not leak into widget snapshot",
            proposedStepTitle: "Run clean build",
            proposedToolName: "run_command",
            proposedCommandPreview: "npm run build -- --clean",
            recoveryAttempt: 1,
            maxAttempts: 2,
            sensitive: false,
            pcOnly: false,
            status: .pending
        )
        let summary = HybridRecoverySummary(
            proposalId: proposal.proposalId,
            stepNumber: proposal.stepNumber,
            totalSteps: proposal.totalSteps,
            failedStepTitle: proposal.failedStepTitle,
            proposedStepTitle: proposal.proposedStepTitle,
            recoveryAttempt: proposal.recoveryAttempt,
            maxAttempts: proposal.maxAttempts,
            pcOnly: proposal.pcOnly
        )
        let state = CompanionState(
            mood: "worried",
            status: "idle",
            pendingApprovalsCount: 0,
            pendingRecoveryCount: 1,
            pendingRecoverySummary: summary,
            recoveryProposals: [proposal]
        )
        let handoff = PendingHandoffCard(
            id: "hoff_widget_01",
            title: "Continue with Astra",
            missionTitle: "Render nightly build",
            createdAt: 1_765_044_000_000,
            expiresAt: 1_765_044_300_000
        )

        let snap = CompanionWidgetSnapshot(from: state, pendingHandoff: handoff)
        XCTAssertEqual(snap.displayStatus, .recoveryWaiting)
        XCTAssertEqual(snap.pendingRecoveryCount, 1)
        XCTAssertEqual(snap.pendingRecoveryStepNumber, 2)
        XCTAssertEqual(snap.pendingRecoveryAttempt, 1)
        XCTAssertEqual(snap.pendingRecoveryMaxAttempts, 2)
        XCTAssertFalse(snap.pendingRecoveryPcOnly)
        XCTAssertEqual(snap.pendingHandoffTitle, "Render nightly build")

        let encoded = try JSONEncoder().encode(snap)
        let text = try XCTUnwrap(String(data: encoded, encoding: .utf8))
        XCTAssertFalse(text.contains("npm run build"))
        XCTAssertFalse(text.contains("Secret command failure detail"))

        let decoded = try JSONDecoder().decode(CompanionWidgetSnapshot.self, from: encoded)
        XCTAssertEqual(decoded, snap)
    }
}
