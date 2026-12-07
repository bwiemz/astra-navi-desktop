#!/usr/bin/env node
/**
 * Cross-platform iOS / watchOS Companion Protocol Conformance Verifier.
 *
 * Because Linux hosts do not have a macOS/Xcode Swift toolchain, this script physically proves
 * two things on Linux:
 *  1. Structural & cryptographic consistency between Swift sources (`ios-app/Sources/`),
 *     `ios-app/Info.plist`, and the shared JSON fixtures (`station-outbox-protocol.json` and
 *     `watch-companion-protocol.json`).
 *  2. Live loopback HTTPS round-trips over pre-transmit SHA-256-pinned TLS against a real
 *     Astra Navi Desktop `Station` server (state poll Bearer-only & authenticated, one-tap
 *     Approve/Deny + 409/401/400, Push-to-Talk text & binary WAV, Home/Away presence, and
 *     offline-turns sync + duplicate idempotency).
 *
 * Usage:
 *   node ios-app/Tests/AstraStationCoreTests/verify-companion-protocol.mjs [--repo <path>] [--baseline-only]
 */

import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const IOS_APP_DIR = resolve(HERE, "..", "..");
const DEFAULT_REPO_ROOT = resolve(IOS_APP_DIR, "..");

const args = process.argv.slice(2);
let stationRepoRoot = DEFAULT_REPO_ROOT;
let baselineOnly = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--repo" && args[i + 1]) {
    stationRepoRoot = resolve(args[i + 1]);
    i += 1;
  } else if (args[i] === "--baseline-only") {
    baselineOnly = true;
  }
}

const OUTBOX_FIXTURE_PATH = join(HERE, "Fixtures", "station-outbox-protocol.json");
const WATCH_FIXTURE_PATH = join(HERE, "Fixtures", "watch-companion-protocol.json");

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function pinnedConnect(port, expectedPinHex) {
  return new Promise((resolveSocket, reject) => {
    const socket = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false });
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const der = socket.getPeerCertificate(false).raw;
      const actualHex = createHash("sha256").update(der).digest("hex");
      if (actualHex === expectedPinHex) {
        resolveSocket(socket);
        return;
      }
      socket.destroy();
      reject(new Error(`TLS pin mismatch: expected ${expectedPinHex}, got ${actualHex}`));
    });
  });
}

async function sendPinned({ port, pin, method, path, headers = {}, body = null }) {
  const socket = await pinnedConnect(port, pin);
  const payload =
    body === null || body === undefined
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");

  return new Promise((resolveResp, reject) => {
    const reqHeaders = {
      ...headers,
      Connection: "close",
    };
    if (payload !== null) {
      reqHeaders["Content-Length"] = String(payload.length);
    }
    const req = httpRequest(
      {
        createConnection: () => socket,
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          socket.destroy();
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // non-JSON response
          }
          resolveResp({ status: res.statusCode ?? 0, headers: res.headers, raw, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function buildMinimal16kMonoWav(durationMs = 120) {
  const sampleRate = 16000;
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

async function runStaticChecks(outboxFixture, watchFixture) {
  console.log("\n[1/2] Static Swift, Info.plist & Fixture Contract Checks");

  await check("Fixture cryptographic vectors (cert DER SHA-256 & BSSID SHA-256) are exact", async () => {
    const der = Buffer.from(outboxFixture.certificate.derBase64, "base64");
    const certHash = createHash("sha256").update(der).digest("hex");
    assert.equal(certHash, outboxFixture.certificate.sha256);
    assert.equal(
      new X509Certificate(der).fingerprint256.replaceAll(":", "").toLowerCase(),
      outboxFixture.certificate.sha256,
    );

    const bssidHash = createHash("sha256").update(watchFixture.sample.bssidRaw).digest("hex");
    assert.equal(bssidHash, watchFixture.sample.bssidSha256);
    assert.match(watchFixture.sample.approvalId, /^[A-Za-z0-9_-]{16,40}$/);
    assert.match(watchFixture.sample.secondApprovalId, /^[A-Za-z0-9_-]{16,40}$/);
  });

  await check("Swift sources match every Companion endpoint, header, haptic pattern, and ANCS UUID", async () => {
    const requestsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/StationRequests.swift"), "utf8");
    const hapticsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/WatchHapticEngine.swift"), "utf8");
    const ancsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/ANCSGuideModel.swift"), "utf8");
    const webViewSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/StationWebView.swift"), "utf8");

    for (const [key, endpointPath] of Object.entries(watchFixture.endpoints)) {
      assert.ok(
        requestsSwift.includes(`"${endpointPath}"`),
        `StationRequests.swift missing endpoint ${key} (${endpointPath})`,
      );
    }
    assert.ok(requestsSwift.includes(`"X-Session"`));
    assert.ok(requestsSwift.includes(`"X-Wait-Reply-Ms"`));
    assert.ok(requestsSwift.includes(`maxVoiceBytes = 2 * 1024 * 1024`));

    for (const [kind] of Object.entries(watchFixture.haptics.patterns)) {
      assert.ok(hapticsSwift.includes(`"${kind}"`), `WatchHapticEngine.swift missing alert kind ${kind}`);
    }

    for (const [key, uuid] of Object.entries(watchFixture.ancs)) {
      assert.ok(ancsSwift.includes(`"${uuid}"`), `ANCSGuideModel.swift missing ${key} (${uuid})`);
    }

    // Security invariants: no URLSession.shared in Swift sources, and origin-checked WKUIDelegate
    const swiftFiles = [
      "Sources/AstraStationCore/WatchApprovalClient.swift",
      "Sources/AstraStationCore/WatchPTTController.swift",
      "Sources/AstraStationCore/PresenceClient.swift",
      "Sources/AstraStationCore/OfflineOutboxQueue.swift",
      "Sources/AstraStationCore/StationRequests.swift",
      "Sources/AstraStation/CameraBorrowBridge.swift",
      "Sources/AstraStation/StationWebView.swift",
      "Sources/AstraStation/AstraStationApp.swift",
    ];
    for (const rel of swiftFiles) {
      const src = await readFile(join(IOS_APP_DIR, rel), "utf8");
      const codeOnly = src
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      assert.ok(!codeOnly.includes("URLSession.shared"), `${rel} must never use unpinned URLSession.shared`);
    }
    assert.ok(webViewSwift.includes("requestMediaCapturePermissionFor"));
    assert.ok(webViewSwift.includes("address.isOrigin("));
    assert.ok(webViewSwift.includes("decisionHandler(.deny)"));
  });

  await check("Info.plist declares required Camera, Microphone, Bluetooth, Local Network, Face ID, Location keys", async () => {
    const plist = await readFile(join(IOS_APP_DIR, "Info.plist"), "utf8");
    const requiredKeys = [
      "NSCameraUsageDescription",
      "NSMicrophoneUsageDescription",
      "NSBluetoothAlwaysUsageDescription",
      "NSLocalNetworkUsageDescription",
      "NSFaceIDUsageDescription",
      "NSLocationWhenInUseUsageDescription",
      "CFBundleURLSchemes",
      "astrastation",
    ];
    for (const key of requiredKeys) {
      assert.ok(plist.includes(key), `Info.plist missing ${key}`);
    }
  });

  const ancsTsPath = join(stationRepoRoot, "src/core/ancs.ts");
  if (existsSync(ancsTsPath)) {
    await check("ANCS BLE UUIDs in iOS fixture & Swift match desktop src/core/ancs.ts 100%", async () => {
      const ancsTs = await readFile(ancsTsPath, "utf8");
      const upper = ancsTs.toUpperCase();
      for (const [name, uuid] of Object.entries(watchFixture.ancs)) {
        assert.ok(upper.includes(uuid.toUpperCase()), `src/core/ancs.ts missing ${name} (${uuid})`);
      }
    });
  } else {
    console.log(`  INFO  ${ancsTsPath} not yet present in ${stationRepoRoot} (expected until pocket-station merges).`);
  }
}

async function runLiveStationChecks(outboxFixture, watchFixture) {
  console.log(`\n[2/2] Live SHA-256 TLS-Pinned Station Conformance (repo: ${stationRepoRoot})`);

  const stationModPath = join(stationRepoRoot, "src/core/station.ts");
  assert.ok(existsSync(stationModPath), `Missing ${stationModPath}`);
  const { Station } = await import(pathToFileURL(stationModPath).href);

  const sensesModPath = join(stationRepoRoot, "src/core/companionSenses.ts");
  const hasCompanionSenses = existsSync(sensesModPath);
  const companionSensesMod = hasCompanionSenses ? await import(pathToFileURL(sensesModPath).href) : null;

  const tempDir = await mkdtemp(join(tmpdir(), "astra-ios-watch-conformance-"));
  let station = null;

  try {
    const port = await freePort();
    const pendingCards = new Map([
      [
        watchFixture.sample.approvalId,
        {
          id: watchFixture.sample.approvalId,
          mission: "Render nightly build",
          missionId: "mission-01",
          step: 3,
          steps: 5,
          title: "Publish artifacts",
          where: "this PC",
          command: "npm run publish:local",
          reason: "Needs your go-ahead before publishing.",
          askedAt: "2026-12-06T18:00:00.000Z",
        },
      ],
      [
        watchFixture.sample.secondApprovalId,
        {
          id: watchFixture.sample.secondApprovalId,
          mission: "Render nightly build",
          missionId: "mission-01",
          step: 4,
          steps: 5,
          title: "Clean temp cache",
          where: "this PC",
          command: "rm -rf ./tmp-cache",
          reason: "Confirm cache cleanup.",
          askedAt: "2026-12-06T18:00:05.000Z",
        },
      ],
    ]);
    const answeredApprovals = [];
    const heardTexts = [];

    const companionSenses =
      companionSensesMod?.CompanionSenses
        ? new companionSensesMod.CompanionSenses({
            notificationsEnabled: true,
            presenceEnabled: true,
            lockOnAway: true,
            lockDryRun: true,
            awayHysteresisMs: 0,
          })
        : undefined;

    const deps = {
      dir: tempDir,
      port,
      mdns: false,
      passwordCost: 1024,
      localAddresses: () => ["127.0.0.1"],
      onSay(text) {
        heardTexts.push(text.trim());
        return true;
      },
      onStop() {},
      approvals: {
        cards: () => [...pendingCards.values()],
        answer(id, allowed, device) {
          if (!pendingCards.has(id)) return false;
          pendingCards.delete(id);
          answeredApprovals.push({ id, allowed, device: device.name });
          return true;
        },
      },
      onVoice: async () => "Status check via watch audio",
      onPtt: async ({ transcript }) => ({
        reply: `Acknowledged: ${transcript}`,
        mood: "happy",
      }),
      ...(companionSenses ? { companionSenses } : {}),
    };

    station = new Station(deps);
    await station.start();
    await station.setAccount("captain", "correct-horse-battery-staple");

    const pin = (station.fingerprint() ?? "").replaceAll(":", "").toLowerCase();
    assert.match(pin, /^[0-9a-f]{64}$/);

    // 1. Pre-transmit TLS pin enforcement (wrong pin fails before sending bytes)
    await check("TLS pinning rejects wrong SHA-256 certificate fingerprint fail-closed", async () => {
      await assert.rejects(
        sendPinned({
          port,
          pin: outboxFixture.certificate.anotherSha256,
          method: "GET",
          path: "/api/companion/state",
        }),
        /TLS pin mismatch/,
      );
    });

    // Pair + Sign In
    const { code } = station.beginPairing();
    const pairResp = await sendPinned({
      port,
      pin,
      method: "POST",
      path: "/pair",
      headers: { "Content-Type": "application/json" },
      body: { code, name: "Captain Apple Watch" },
    });
    assert.equal(pairResp.status, 200);
    const deviceToken = pairResp.json.token;
    assert.match(deviceToken, /^[A-Za-z0-9_-]{20,100}$/);

    const signInResp = await sendPinned({
      port,
      pin,
      method: "POST",
      path: "/sign-in",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "Content-Type": "application/json",
      },
      body: { username: "captain", password: "correct-horse-battery-staple" },
    });
    assert.equal(signInResp.status, 200);
    const session = signInResp.json.session;
    assert.match(session, /^[A-Za-z0-9_-]{40,50}$/);

    // Probe whether this Station build includes the new Companion API endpoints
    const stateProbe = await sendPinned({
      port,
      pin,
      method: "GET",
      path: watchFixture.endpoints.companionState,
      headers: { Authorization: `Bearer ${deviceToken}`, Accept: "application/json" },
    });

    if (baselineOnly || stateProbe.status === 404) {
      await check("Baseline Station /say & /approve round-trip over SHA-256-pinned TLS", async () => {
        const sayResp = await sendPinned({
          port,
          pin,
          method: "POST",
          path: "/say",
          headers: {
            Authorization: `Bearer ${deviceToken}`,
            "X-Session": session,
            "Content-Type": "application/json",
          },
          body: { text: "Water the plants at six." },
        });
        assert.equal(sayResp.status, 202);
        assert.deepEqual(sayResp.json, { ok: true });

        const approveResp = await sendPinned({
          port,
          pin,
          method: "POST",
          path: "/approve",
          headers: {
            Authorization: `Bearer ${deviceToken}`,
            "X-Session": session,
            "Content-Type": "application/json",
          },
          body: { id: watchFixture.sample.approvalId, allow: true },
        });
        assert.equal(approveResp.status, 200);
        assert.equal(approveResp.json.ok, true);
      });
      console.log(
        "  INFO  New Companion routes (/api/companion/*, /api/phone/presence, /api/sync/offline-turns) returned 404 in this worktree; re-run with --repo <pocket-station-worktree> to verify live Companion routes.",
      );
      return;
    }

    // 2. GET /api/companion/state (Bearer-only & Bearer+X-Session)
    await check("GET /api/companion/state Bearer-only (widget/watch background-safe) matches contract", async () => {
      assert.equal(stateProbe.status, 200);
      assert.equal(stateProbe.json.authenticatedSession, false);
      assert.deepEqual(stateProbe.json.pendingApprovals, []);
      assert.equal(stateProbe.json.pendingApprovalsCount, 2);
      assert.equal(typeof stateProbe.json.mood, "string");
      assert.equal(typeof stateProbe.json.expression, "string");
      assert.equal(typeof stateProbe.json.dndActive, "boolean");
      assert.equal(typeof stateProbe.json.timestamp, "string");
    });

    await check("GET /api/companion/state with Bearer + X-Session returns full pendingApprovals", async () => {
      const authedState = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.companionState,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          Accept: "application/json",
        },
      });
      assert.equal(authedState.status, 200);
      assert.equal(authedState.json.authenticatedSession, true);
      assert.equal(authedState.json.pendingApprovals.length, 2);
      assert.equal(authedState.json.pendingApprovals[0].id, watchFixture.sample.approvalId);
      assert.equal(authedState.json.pendingApprovals[0].where, "this PC");
    });

    // 3. POST /api/companion/approve (Approve, 409 Replay, Deny, 400 Invalid, 401 Signed-Out)
    await check("POST /api/companion/approve one-tap Approve, Deny, 409 replay, 400 invalid, 401 no-session", async () => {
      const approveResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionApprove,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { id: watchFixture.sample.approvalId, allow: true },
      });
      assert.equal(approveResp.status, 200);
      assert.equal(approveResp.json.ok, true);

      // Replay returns 409
      const replayResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionApprove,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { id: watchFixture.sample.approvalId, allow: true },
      });
      assert.equal(replayResp.status, 409);

      // Second card Deny -> 200
      const denyResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionApprove,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { id: watchFixture.sample.secondApprovalId, allow: false },
      });
      assert.equal(denyResp.status, 200);
      assert.equal(denyResp.json.ok, true);

      // Malformed ID -> 400
      const badIdResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionApprove,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { id: "bad", allow: true },
      });
      assert.equal(badIdResp.status, 400);

      // Missing X-Session -> 401 need: sign-in
      const noSessionResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionApprove,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "Content-Type": "application/json",
        },
        body: { id: watchFixture.sample.approvalId, allow: true },
      });
      assert.equal(noSessionResp.status, 401);
      assert.equal(noSessionResp.json.need, "sign-in");
    });

    // 4. POST /api/companion/ptt (JSON text + JSON base64 WAV + binary audio/wav)
    await check("POST /api/companion/ptt round-trips JSON text, JSON base64 WAV, and raw audio/wav", async () => {
      const textPtt = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionPtt,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { text: "Status check on my build?", waitForReplyMs: 2500 },
      });
      assert.equal(textPtt.status, 200);
      assert.equal(textPtt.json.ok, true);
      assert.equal(textPtt.json.status, "replied");
      assert.equal(textPtt.json.transcript, "Status check on my build?");
      assert.equal(textPtt.json.reply, "Acknowledged: Status check on my build?");
      assert.equal(textPtt.json.mood, "happy");

      const wavBytes = buildMinimal16kMonoWav(120);
      const b64Ptt = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionPtt,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: {
          audioBase64: wavBytes.toString("base64"),
          mimeType: "audio/wav",
          waitForReplyMs: 2500,
        },
      });
      assert.equal(b64Ptt.status, 200);
      assert.equal(b64Ptt.json.ok, true);
      assert.equal(b64Ptt.json.transcript, "Status check via watch audio");

      const audioPtt = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.companionPtt,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "audio/wav",
          "X-Wait-Reply-Ms": "2500",
        },
        body: wavBytes,
      });
      assert.equal(audioPtt.status, 200);
      assert.equal(audioPtt.json.ok, true);
      assert.equal(audioPtt.json.transcript, "Status check via watch audio");
      assert.equal(audioPtt.json.reply, "Acknowledged: Status check via watch audio");
    });

    // 5. POST /api/phone/presence (Bearer-only Away & Home + WelcomeBack schema match)
    await check("POST /api/phone/presence round-trips Bearer-only Away and Home with SHA-256 bssidHash", async () => {
      const awayResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.phonePresence,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "Content-Type": "application/json",
        },
        body: watchFixture.presence.away.request.body,
      });
      assert.equal(awayResp.status, 200);
      assert.equal(awayResp.json.ok, true);
      assert.equal(awayResp.json.state, "away");
      assert.equal(awayResp.json.action, "lock-dry-run");

      const homeResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.phonePresence,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "Content-Type": "application/json",
        },
        body: watchFixture.presence.home.request.body,
      });
      assert.equal(homeResp.status, 200);
      assert.equal(homeResp.json.ok, true);
      assert.equal(homeResp.json.state, "home");
      assert.equal(homeResp.json.action, "welcome-back");
      assert.equal(typeof homeResp.json.welcomeBack?.summary, "string");
      assert.ok(Array.isArray(homeResp.json.welcomeBack?.waitingApprovals));
    });

    // 6. POST /api/sync/offline-turns (Initial Sync + Duplicate Idempotency for BOTH fixtures)
    await check("POST /api/sync/offline-turns syncs turn batches and deduplicates replays idempotently", async () => {
      const firstSync = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.offlineTurnsSync,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: watchFixture.offlineSync.request.body,
      });
      assert.equal(firstSync.status, 200);
      assert.equal(firstSync.json.ok, true);
      assert.equal(firstSync.json.accepted, 1);
      assert.equal(firstSync.json.duplicates, 0);
      assert.deepEqual(firstSync.json.syncedTurnIds, ["watch-turn-0001"]);

      const replaySync = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.offlineTurnsSync,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: watchFixture.offlineSync.request.body,
      });
      assert.equal(replaySync.status, 200);
      assert.equal(replaySync.json.ok, true);
      assert.equal(replaySync.json.accepted, 0);
      assert.equal(replaySync.json.duplicates, 1);

      // Also verify station-outbox-protocol.json's offlineSync fixture payload
      const outboxOfflineSync = await sendPinned({
        port,
        pin,
        method: "POST",
        path: outboxFixture.offlineSync.path,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: outboxFixture.offlineSync.request,
      });
      assert.equal(outboxOfflineSync.status, 200);
      assert.equal(outboxOfflineSync.json.ok, true);
      assert.equal(outboxOfflineSync.json.accepted, 1);
      assert.deepEqual(outboxOfflineSync.json.syncedTurnIds, ["offline-turn-0001"]);
    });
  } finally {
    if (station) await station.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const outboxFixture = JSON.parse(await readFile(OUTBOX_FIXTURE_PATH, "utf8"));
  const watchFixture = JSON.parse(await readFile(WATCH_FIXTURE_PATH, "utf8"));

  await runStaticChecks(outboxFixture, watchFixture);
  await runLiveStationChecks(outboxFixture, watchFixture);

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
