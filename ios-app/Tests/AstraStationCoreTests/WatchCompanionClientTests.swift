import Foundation
import XCTest
@testable import AstraStationCore

/// Unit and fixture-conformance tests for the Watch & iOS Companion core:
/// - `WatchApprovalClient` (state polling, one-tap approve/deny, idempotency, offline fallback, offline-turn sync)
/// - `WatchPTTController` (text & binary/base64 WAV Push-to-Talk, 2 MiB limit, 200 vs 202, renew-once)
/// - `WatchHapticEngine` (alert pattern mapping + DND / quiet mode respect)
/// - `PresenceClient` (BSSID SHA-256 hashing, deduplication, Bearer-only presence reporting)
/// - `ANCSProtocol` (UUID alignment with `watch-companion-protocol.json` and `src/core/ancs.ts`)
final class WatchCompanionClientTests: XCTestCase {
    private var files: [URL] = []

    override func tearDown() {
        for file in files { removeQueueFile(file) }
        files = []
        StationStub.play([])
        super.tearDown()
    }

    private func newQueue() -> OfflineOutboxQueue {
        let file = temporaryQueueFile()
        files.append(file)
        return OfflineOutboxQueue(fileURL: file)
    }

    private func loadWatchFixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("Fixtures")
            .appendingPathComponent("watch-companion-protocol.json")
        let data = try Data(contentsOf: url)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func json(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    // MARK: - Companion State Polling

    func testFetchCompanionStateWorksBearerOnlyForWidgetsAndIncludesSessionWhenSignedIn() async throws {
        let base = try ProtocolFixture.load()
        let watchFixture = try loadWatchFixture()
        let stateSection = try XCTUnwrap(watchFixture["companionState"] as? [String: Any])
        let bearerOnly = try XCTUnwrap(stateSection["bearerOnly"] as? [String: Any])
        let bearerResp = try XCTUnwrap(bearerOnly["response"] as? [String: Any])
        let bearerBody = try XCTUnwrap(bearerResp["body"] as? [String: Any])

        // 1. Bearer-only refresh (no X-Session)
        let unsignedSource = StubSource(current: try base.credentials(session: nil))
        let pins = PinLog()
        StationStub.play([.http(status: 200, body: try json(bearerBody))])

        let client = WatchApprovalClient()
        let bearerOutcome = await client.fetchCompanionState(
            requireSession: false,
            using: unsignedSource,
            transport: .stubbed(log: pins)
        )
        guard case let .ok(state) = bearerOutcome else {
            return XCTFail("Expected .ok state, got \(bearerOutcome)")
        }
        XCTAssertEqual(state.astraMood, .happy)
        XCTAssertEqual(state.displayStatus, .approvalWaiting)
        XCTAssertEqual(state.pendingApprovalsCount, 1)
        XCTAssertTrue(state.pendingApprovals.isEmpty)
        XCTAssertFalse(state.authenticatedSession)
        XCTAssertEqual(pins.all().map(\.hex), [base.certificateSha256])

        let req = try XCTUnwrap(StationStub.requests().first?.request)
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(req.url?.path, "/api/companion/state")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer \(base.deviceToken)")
        XCTAssertNil(req.value(forHTTPHeaderField: "X-Session"))

        // 2. Signed-in refresh (includes X-Session and full pendingApprovals)
        let authed = try XCTUnwrap(stateSection["authenticatedSession"] as? [String: Any])
        let authedResp = try XCTUnwrap(authed["response"] as? [String: Any])
        let authedBody = try XCTUnwrap(authedResp["body"] as? [String: Any])
        let signedSource = StubSource(current: try base.credentials(session: "{session}"))
        StationStub.play([.http(status: 200, body: try json(authedBody))])

        let signedOutcome = await client.fetchCompanionState(
            requireSession: true,
            using: signedSource,
            transport: .stubbed()
        )
        guard case let .ok(fullState) = signedOutcome else {
            return XCTFail("Expected .ok authenticated state, got \(signedOutcome)")
        }
        XCTAssertTrue(fullState.authenticatedSession)
        XCTAssertEqual(fullState.pendingApprovals.count, 1)
        XCTAssertEqual(fullState.pendingApprovals.first?.title, "Publish artifacts")
        XCTAssertEqual(fullState.pendingApprovals.first?.whereLocation, "this PC")
        let signedReq = try XCTUnwrap(StationStub.requests().first?.request)
        XCTAssertEqual(signedReq.value(forHTTPHeaderField: "X-Session"), base.session)
    }

    // MARK: - One-Tap Approval + Idempotency + Offline Fallback

    func testOneTapApproveSendsPinnedRequestAndCachesIdempotently() async throws {
        let base = try ProtocolFixture.load()
        let approvalId = "approvalCardId_0000012345"
        let source = StubSource(current: try base.credentials(session: "{session}"))
        let pins = PinLog()
        StationStub.play([
            .http(status: 200, body: try json(["ok": true, "id": approvalId, "allow": true])),
        ])

        let client = WatchApprovalClient()
        let first = await client.submitApproval(
            id: approvalId,
            allow: true,
            title: "Publish artifacts",
            using: source,
            transport: .stubbed(log: pins)
        )
        XCTAssertEqual(first, .settled(id: approvalId, allow: true))
        XCTAssertEqual(pins.all().map(\.hex), [base.certificateSha256])

        let seen = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(seen.request.httpMethod, "POST")
        XCTAssertEqual(seen.request.url?.path, "/api/companion/approve")
        XCTAssertEqual(seen.request.value(forHTTPHeaderField: "Authorization"), "Bearer \(base.deviceToken)")
        XCTAssertEqual(seen.request.value(forHTTPHeaderField: "X-Session"), base.session)
        XCTAssertEqual(
            jsonObject(seen.body),
            (["id": approvalId, "allow": true] as [String: Any]) as NSDictionary
        )

        // Second tap on same approvalId is short-circuited locally (idempotent, zero extra network calls)
        let second = await client.submitApproval(
            id: approvalId,
            allow: true,
            using: source,
            transport: .stubbed()
        )
        guard case .alreadySettled = second else {
            return XCTFail("Expected .alreadySettled on duplicate tap, got \(second)")
        }
        XCTAssertEqual(StationStub.requests().count, 1)
    }

    func testOneTapApprovalRejectsMalformedIdAndQueuesOfflineWhenUnreachable() async throws {
        let base = try ProtocolFixture.load()
        let source = StubSource(current: try base.credentials(session: "{session}"))
        let outbox = newQueue()
        let client = WatchApprovalClient()

        let invalid = await client.submitApproval(
            id: "too-short",
            allow: true,
            using: source,
            transport: .stubbed(),
            fallbackOutbox: outbox
        )
        XCTAssertEqual(invalid, .invalidApprovalId)
        let afterInvalid = await outbox.list()
        XCTAssertTrue(afterInvalid.isEmpty)

        // Unreachable Station queues the approval in the outbox (deduped by approvalId)
        let validId = "approvalCardId_0000067890"
        StationStub.play([.failure(.cannotConnectToHost)])
        let offline = await client.submitApproval(
            id: validId,
            allow: false,
            title: "Deploy release",
            using: source,
            transport: .stubbed(),
            fallbackOutbox: outbox
        )
        guard case let .queuedOffline(queuedItem) = offline else {
            return XCTFail("Expected .queuedOffline, got \(offline)")
        }
        XCTAssertEqual(queuedItem.kind, .approval)
        XCTAssertEqual(queuedItem.approvalId, validId)
        XCTAssertEqual(queuedItem.approvalAllow, false)

        // Later, flushing the outbox delivers the queued approval to /api/companion/approve
        StationStub.play([
            .http(status: 200, body: try json(["ok": true, "id": validId, "allow": false])),
        ])
        let flushed = await outbox.flush(using: source, transport: .stubbed())
        XCTAssertEqual(flushed.sent, 1)
        let sent = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(sent.request.url?.path, "/api/companion/approve")
        XCTAssertEqual(
            jsonObject(sent.body),
            (["id": validId, "allow": false] as [String: Any]) as NSDictionary
        )
    }

    func testOneTapApprovalRenewsSessionOnceOn401AndHandles409() async throws {
        let base = try ProtocolFixture.load()
        let approvalId = "approvalCardId_0000012345"
        let source = StubSource(
            current: try base.credentials(session: "{session}"),
            renewed: try base.credentials(session: "{newerSession}")
        )
        StationStub.play([
            .http(status: 401, body: try json(["error": "Sign in first.", "need": "sign-in"])),
            .http(status: 409, body: try json(["error": "That question has been answered already, or is no longer asked."])),
        ])

        let client = WatchApprovalClient()
        let outcome = await client.submitApproval(
            id: approvalId,
            allow: true,
            using: source,
            transport: .stubbed()
        )
        guard case .alreadySettled = outcome else {
            return XCTFail("Expected .alreadySettled on 409 after renew, got \(outcome)")
        }
        XCTAssertEqual(StationStub.requests().count, 2)
        XCTAssertEqual(StationStub.requests()[1].request.value(forHTTPHeaderField: "X-Session"), base.newerSession)
    }

    // MARK: - Push-to-Talk (Text + Binary WAV + Base64 JSON + Size Cap)

    func testPushToTalkTextAndAudioUploadsMatchContract() async throws {
        let base = try ProtocolFixture.load()
        let source = StubSource(current: try base.credentials(session: "{session}"))
        let ptt = WatchPTTController()

        // 1. Text PTT -> 200 replied
        StationStub.play([
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "status": "replied",
                    "transcript": "Status check on my build?",
                    "reply": "All green!",
                    "mood": "happy",
                    "expression": "happy",
                    "at": "2026-12-06T18:01:00.000Z",
                ])
            ),
        ])
        let textOutcome = await ptt.sendText(
            "Status check on my build?",
            waitForReplyMs: 12_000,
            using: source,
            transport: .stubbed()
        )
        guard case let .replied(reply) = textOutcome else {
            return XCTFail("Expected .replied, got \(textOutcome)")
        }
        XCTAssertEqual(reply.reply, "All green!")
        XCTAssertEqual(reply.astraMood, .happy)
        let textReq = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(textReq.request.url?.path, "/api/companion/ptt")
        XCTAssertEqual(
            jsonObject(textReq.body),
            (["text": "Status check on my build?", "waitForReplyMs": 12_000] as [String: Any]) as NSDictionary
        )

        // 2. Binary audio/wav PTT -> 202 accepted
        let sampleWav = Data("RIFF\u{24}\0\0\0WAVEfmt ".utf8)
        StationStub.play([
            .http(
                status: 202,
                body: try json([
                    "ok": true,
                    "status": "accepted",
                    "transcript": "Checking voice",
                    "mood": "thinking",
                ])
            ),
        ])
        let wavOutcome = await ptt.sendAudio(
            sampleWav,
            mimeType: "audio/wav",
            mode: .binaryWav,
            waitForReplyMs: 8000,
            using: source,
            transport: .stubbed()
        )
        guard case let .accepted(accepted) = wavOutcome else {
            return XCTFail("Expected .accepted, got \(wavOutcome)")
        }
        XCTAssertEqual(accepted.astraMood, .thinking)
        let wavReq = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(wavReq.request.value(forHTTPHeaderField: "Content-Type"), "audio/wav")
        XCTAssertEqual(wavReq.request.value(forHTTPHeaderField: "X-Wait-Reply-Ms"), "8000")
        XCTAssertEqual(wavReq.body, sampleWav)

        // 3. Oversized audio rejected locally before sending
        let oversized = Data(repeating: 0, count: StationRequests.maxVoiceBytes + 1)
        let tooBig = await ptt.sendAudio(oversized, using: source, transport: .stubbed())
        guard case .payloadInvalid = tooBig else {
            return XCTFail("Expected .payloadInvalid for >2MiB audio, got \(tooBig)")
        }
    }

    // MARK: - Haptic Alert Engine + DND Respect

    func testHapticPatternsMatchFixtureAndRespectDnd() async throws {
        let watchFixture = try loadWatchFixture()
        let hapticsSection = try XCTUnwrap(watchFixture["haptics"] as? [String: Any])
        let patterns = try XCTUnwrap(hapticsSection["patterns"] as? [String: [String]])

        for kind in StationAlertKind.allCases {
            let expected = try XCTUnwrap(patterns[kind.rawValue], "Missing pattern for \(kind.rawValue)")
            XCTAssertEqual(WatchHapticEngine.pattern(for: kind).map(\.cue.rawValue), expected)
        }

        let recorder = RecordingHapticDriver()
        let engine = WatchHapticEngine(driver: recorder, allowUrgentDuringDnd: false, sleepMs: { _ in })

        // Normal mode plays pattern
        let played = await engine.trigger(.approvalWaiting, dndActive: false)
        XCTAssertTrue(played)
        let recorded1 = await recorder.played()
        XCTAssertEqual(recorded1, [.notification, .directionUp])

        // Station DND suppresses remote alerts (including urgent by default)
        await recorder.clear()
        let suppressedApproval = await engine.trigger(.approvalWaiting, dndActive: true)
        let suppressedUrgent = await engine.trigger(.urgent, dndActive: true)
        XCTAssertFalse(suppressedApproval)
        XCTAssertFalse(suppressedUrgent)
        let recorded2 = await recorder.played()
        XCTAssertTrue(recorded2.isEmpty)

        // User-initiated button tap feedback still clicks during DND
        let userTap = await engine.trigger(.acknowledged, dndActive: true, userInitiated: true)
        XCTAssertTrue(userTap)
        let recorded3 = await recorder.played()
        XCTAssertEqual(recorded3, [.click])

        // Opt-in urgent breakthrough plays urgent during DND while still respecting local quiet mode
        let urgentEngine = WatchHapticEngine(driver: recorder, allowUrgentDuringDnd: true, sleepMs: { _ in })
        await recorder.clear()
        let brokeThrough = await urgentEngine.trigger(.urgent, dndActive: true, localQuietMode: false)
        XCTAssertTrue(brokeThrough)
        let blockedByLocalQuiet = await urgentEngine.trigger(.urgent, dndActive: true, localQuietMode: true)
        XCTAssertFalse(blockedByLocalQuiet)
    }

    // MARK: - Home/Away Presence & BSSID Hashing

    func testPresenceHashesBssidSendsBearerOnlyAndDeduplicates() async throws {
        let base = try ProtocolFixture.load()
        let watchFixture = try loadWatchFixture()
        let sample = try XCTUnwrap(watchFixture["sample"] as? [String: Any])
        let rawBssid = try XCTUnwrap(sample["bssidRaw"] as? String)
        let expectedHash = try XCTUnwrap(sample["bssidSha256"] as? String)

        // Single-digit hex octet normalization matches lowercase padded BSSID SHA-256
        XCTAssertEqual(PresenceClient.hashBSSID(rawBssid), expectedHash)
        XCTAssertEqual(PresenceClient.hashBSSID("AA:BB:CC:DD:EE:F"), expectedHash)

        // Bearer-only credentials (no X-Session required for POST /api/phone/presence)
        let source = StubSource(current: try base.credentials(session: nil))
        let pins = PinLog()
        StationStub.play([
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "state": "home",
                    "previousState": "away",
                    "changed": true,
                    "pendingTransition": false,
                    "action": "welcome-back",
                    "locked": false,
                ])
            ),
        ])

        let presence = PresenceClient(minRepeatIntervalMs: 30_000)
        let outcome = await presence.report(
            state: .home,
            source: .combined,
            deviceName: "Captain iPhone",
            rawBssid: rawBssid,
            timestampMs: 1_765_044_120_000,
            using: source,
            transport: .stubbed(log: pins)
        )
        guard case let .reported(resp) = outcome else {
            return XCTFail("Expected .reported, got \(outcome)")
        }
        XCTAssertEqual(resp.action, "welcome-back")
        XCTAssertEqual(pins.all().map(\.hex), [base.certificateSha256])

        let req = try XCTUnwrap(StationStub.requests().first)
        XCTAssertEqual(req.request.url?.path, "/api/phone/presence")
        XCTAssertEqual(req.request.value(forHTTPHeaderField: "Authorization"), "Bearer \(base.deviceToken)")
        XCTAssertNil(req.request.value(forHTTPHeaderField: "X-Session"))
        let sentBody = try XCTUnwrap(jsonObject(req.body) as? [String: Any])
        XCTAssertEqual(sentBody["bssidHash"] as? String, expectedHash)
        XCTAssertNil(sentBody["bssid"])
        XCTAssertNil(sentBody["ssid"])

        // Repeat within 30s deduplicates locally
        let dup = await presence.report(
            state: .home,
            source: .wifi,
            deviceName: "Captain iPhone",
            timestampMs: 1_765_044_125_000,
            using: source,
            transport: .stubbed()
        )
        XCTAssertEqual(dup, .deduplicated)
    }

    // MARK: - Offline Turn Sync Bridge + ANCS Constants

    func testOfflineTurnBatchFlushAndANCSUUIDsMatchFixture() async throws {
        let base = try ProtocolFixture.load()
        let watchFixture = try loadWatchFixture()
        let ancs = try XCTUnwrap(watchFixture["ancs"] as? [String: String])
        XCTAssertEqual(ANCSProtocol.serviceUUID, ancs["serviceUUID"])
        XCTAssertEqual(ANCSProtocol.notificationSourceUUID, ancs["notificationSourceUUID"])
        XCTAssertEqual(ANCSProtocol.controlPointUUID, ancs["controlPointUUID"])
        XCTAssertEqual(ANCSProtocol.dataSourceUUID, ancs["dataSourceUUID"])

        let outbox = newQueue()
        let turn = OfflineTurnPayload(
            id: "watch-turn-0001",
            said: "Remember I left the camera battery on the desk charger.",
            reply: "Got it, I'll remember the camera battery is on your desk charger.",
            at: "2026-12-06T18:03:00.000Z",
            mood: "happy",
            model: "ios-local-small",
            memories: [OfflineTurnMemory(id: "mem-watch-0001", kind: "fact", text: "Camera battery is on the desk charger.", tags: ["gear", "desk"])]
        )
        _ = await outbox.enqueueOfflineTurn(turn)
        // Duplicate enqueue with same turn.id does not add a second item
        _ = await outbox.enqueueOfflineTurn(turn)
        let pending = await outbox.pendingOfflineTurns()
        XCTAssertEqual(pending.count, 1)

        let source = StubSource(current: try base.credentials(session: "{session}"))
        StationStub.play([
            .http(
                status: 200,
                body: try json([
                    "ok": true,
                    "accepted": 1,
                    "duplicates": 0,
                    "rejected": 0,
                    "memoriesSynced": 1,
                    "episodesSynced": 1,
                    "issues": [],
                    "syncedTurnIds": ["watch-turn-0001"],
                ])
            ),
        ])

        let client = WatchApprovalClient()
        let syncOutcome = await client.flushOfflineTurns(
            from: outbox,
            deviceId: "ios-pocket-astra-fixture",
            using: source,
            transport: .stubbed()
        )
        guard case let .synced(resp) = syncOutcome else {
            return XCTFail("Expected .synced, got \(syncOutcome)")
        }
        XCTAssertEqual(resp.accepted, 1)
        XCTAssertEqual(resp.syncedTurnIds, ["watch-turn-0001"])
        let remaining = await outbox.pendingOfflineTurns()
        XCTAssertTrue(remaining.isEmpty)
    }
}

private actor RecordingHapticDriver: HapticDriver {
    private var cues: [WatchHapticCue] = []

    func play(_ cue: WatchHapticCue) {
        cues.append(cue)
    }

    func played() -> [WatchHapticCue] {
        cues
    }

    func clear() {
        cues.removeAll()
    }
}
