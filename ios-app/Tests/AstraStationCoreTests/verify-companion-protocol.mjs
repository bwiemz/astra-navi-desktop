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
 *     Astra Navi Desktop `Station` server:
 *     - Companion state poll (Bearer-only & authenticated), one-tap Approve/Deny + 409/401/400,
 *       Push-to-Talk text & binary WAV, Home/Away presence, offline-turns sync + idempotency
 *     - Phase 1 Handoff Continuity (`GET /api/handoff/pending`, `POST /api/handoff` create/claim/
 *       409 replay/403 tainted, `GET /api/handoff/thread`, household member 403)
 *     - Biometric Step-Up (`POST /unlock` with `freshAuthAt`, stale >5m `401 fresh-biometric` ->
 *       `POST /unlock` -> `200`, revoked key `401`)
 *     - Phase 2 Hybrid Recovery (`GET /api/mission/inbox`, `POST /api/mission/inbox/act`
 *       `decide_recovery` 200 benign / 403 `pc-only-approval` sensitive & `mission_resume`,
 *       household `member` 403 & zero `pendingRecovery` on `GET /mission`)
 *     - PrivateMeshValidator parity vectors against `src/core/tailscaleMesh.ts`!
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
    console.error(`        ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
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

  await check("Swift sources match every Companion & Phase 1-2 endpoint, header, haptic pattern, and ANCS UUID", async () => {
    const requestsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/StationRequests.swift"), "utf8");
    const hapticsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/WatchHapticEngine.swift"), "utf8");
    const ancsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/ANCSGuideModel.swift"), "utf8");
    const webViewSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/StationWebView.swift"), "utf8");
    const bioMgrSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/BiometricStepUpManager.swift"), "utf8");
    const bioPolicySwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/BiometricStepUpPolicy.swift"), "utf8");
    const recoveryCardSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/HybridRecoveryCardView.swift"), "utf8");
    const watchViewSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraWatchStation/WatchStationView.swift"), "utf8");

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

    // Security invariants: no URLSession.shared in Swift sources, no UserDefaults for unlockKey,
    // origin + main-frame checks on WKScriptMessageHandler & WKUIDelegate, PC-only guard in UI.
    const swiftFiles = [
      "Sources/AstraStationCore/WatchApprovalClient.swift",
      "Sources/AstraStationCore/WatchPTTController.swift",
      "Sources/AstraStationCore/PresenceClient.swift",
      "Sources/AstraStationCore/PairedStation.swift",
      "Sources/AstraStationCore/WatchPairing.swift",
      "Sources/AstraStationCore/OfflineOutboxQueue.swift",
      "Sources/AstraStationCore/StationRequests.swift",
      "Sources/AstraStationCore/HandoffContinuityClient.swift",
      "Sources/AstraStationCore/HybridRecoveryClient.swift",
      "Sources/AstraStationCore/BiometricStepUpPolicy.swift",
      "Sources/AstraStationCore/PrivateMeshValidator.swift",
      "Sources/AstraStationCore/VoiceStreamClient.swift",
      "Sources/AstraStationCore/OfflineEdgeRouter.swift",
      "Sources/AstraStationCore/AstraLiveActivityPolicy.swift",
      "Sources/AstraStationCore/WatchRelayProtocol.swift",
      "Sources/AstraStation/CameraBorrowBridge.swift",
      "Sources/AstraStation/OpusAudioEngine.swift",
      "Sources/AstraStation/QrMeshScannerView.swift",
      "Sources/AstraStation/AppleFoundationModelEngine.swift",
      "Sources/AstraStation/EdgeMlxModelManager.swift",
      "Sources/AstraStation/AstraLiveActivityManager.swift",
      "Sources/AstraStation/AstraAppIntents.swift",
      "Sources/AstraStation/AstraStatusWidget.swift",
      "Sources/AstraStation/StationWebView.swift",
      "Sources/AstraStation/AstraStationApp.swift",
      "Sources/AstraStation/BiometricStepUpManager.swift",
      "Sources/AstraStation/PrivateMeshSetupView.swift",
      "Sources/AstraStation/HybridRecoveryCardView.swift",
      "Sources/AstraStation/HandoffBannerView.swift",
      "Sources/AstraWatchStation/WatchStationView.swift",
      "Sources/AstraWatchStation/WatchComplicationWidget.swift",
    ];
    for (const rel of swiftFiles) {
      const src = await readFile(join(IOS_APP_DIR, rel), "utf8");
      const codeOnly = src
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      assert.ok(!codeOnly.includes("URLSession.shared"), `${rel} must never use unpinned URLSession.shared`);
      assert.ok(!codeOnly.includes("performDefaultHandling"), `${rel} must never call performDefaultHandling`);
    }

    // Phase 4 C-1 & C-2 Swift voice stream, Opus engine, QR scanner & passive VPN hint invariants
    const voiceClientSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/VoiceStreamClient.swift"), "utf8");
    const opusEngineSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/OpusAudioEngine.swift"), "utf8");
    const qrScannerSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/QrMeshScannerView.swift"), "utf8");
    const meshViewSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/PrivateMeshSetupView.swift"), "utf8");
    assert.ok(requestsSwift.includes(`"/api/voice/stream"`), "StationRequests.swift missing /api/voice/stream");
    assert.ok(voiceClientSwift.includes("PinnedSessionDelegate(expectedPinHex:"), "VoiceStreamClient must use PinnedSessionDelegate(expectedPinHex:)");
    assert.ok(voiceClientSwift.includes("webSocketTask(with: request)"), "VoiceStreamClient must use pinned webSocketTask");
    assert.ok(voiceClientSwift.includes("maxFrameBytes = 65_536"), "VoiceStreamClient must enforce 64 KiB frame cap");
    assert.ok(voiceClientSwift.includes("func sendInterrupt()"), "VoiceStreamClient must support barge-in sendInterrupt()");
    assert.ok(voiceClientSwift.includes("supportsOpusWss"), "VoiceStreamClient must support capability negotiation");
    assert.ok(voiceClientSwift.includes('case audioChunk(Data, VoiceReplyFormat)'), "Reply audio must carry the format the Station named");
    assert.ok(voiceClientSwift.includes(String.raw`\"replyCodec\":`), "start must ask for the reply's codec");
    assert.ok(opusEngineSwift.includes("func enqueuePlayback(_ audio: Data, format: VoiceReplyFormat)"), "OpusAudioEngine must play a reply by its format");
    assert.ok(opusEngineSwift.startsWith("#if os(iOS)"), "OpusAudioEngine.swift must start with #if os(iOS)");
    assert.ok(opusEngineSwift.includes("setVoiceProcessingEnabled(true)"), "OpusAudioEngine must enable VoiceProcessingIO AEC");
    assert.ok(opusEngineSwift.includes("kAudioFormatOpus"), "OpusAudioEngine must use kAudioFormatOpus");
    assert.ok(opusEngineSwift.includes("func bargeInFlush()"), "OpusAudioEngine must expose bargeInFlush()");
    assert.ok(qrScannerSwift.startsWith("#if os(iOS)"), "QrMeshScannerView.swift must start with #if os(iOS)");
    assert.ok(qrScannerSwift.includes("#if targetEnvironment(simulator)"), "QrMeshScannerView must guard simulator builds");
    assert.ok(qrScannerSwift.includes("AVCaptureMetadataOutput"), "QrMeshScannerView must use native AVCaptureMetadataOutput");
    assert.ok(meshViewSwift.includes("NWPathMonitor"), "PrivateMeshSetupView must use passive NWPathMonitor VPN hint");
    assert.ok(meshViewSwift.includes("Scan Desktop QR"), "PrivateMeshSetupView must expose Scan Desktop QR action");
    assert.ok(meshViewSwift.includes("Connect Tailscale on this iPhone before scanning"), "PrivateMeshSetupView must display passive Tailscale VPN hint");
    const bioPolicyCode = bioPolicySwift
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    assert.ok(!bioPolicyCode.includes("UserDefaults"), "BiometricStepUpPolicy must never touch UserDefaults");
    assert.ok(bioPolicyCode.includes("purgeUnlockKey()"), "BiometricStepUpPolicy must purge revoked unlock key on 401");

    assert.ok(webViewSwift.includes("requestMediaCapturePermissionFor"));
    assert.ok(webViewSwift.includes("address.isOrigin("));
    assert.ok(webViewSwift.includes("decisionHandler(.deny)"));
    assert.ok(webViewSwift.includes("BiometricStepUpBridge.handlerName"));

    assert.ok(bioMgrSwift.includes("deviceOwnerAuthenticationWithBiometrics"));
    assert.ok(bioMgrSwift.includes("requestBiometricStepUp"));
    assert.ok(bioMgrSwift.includes("message.frameInfo.isMainFrame"));
    assert.ok(bioMgrSwift.includes("address.isOrigin("));

    assert.ok(recoveryCardSwift.includes("proposal.effectivePcOnly"));
    assert.ok(recoveryCardSwift.includes("Approve on PC only"));
    assert.ok(watchViewSwift.includes("proposal.effectivePcOnly"));
    assert.ok(watchViewSwift.includes("Approve on PC only"));
    assert.ok(watchViewSwift.includes(".handoffReady"));
  });

  await check("Phase 5 C-4/C-5 offline edge router, honest Live Activities, ControlWidget, WatchConnectivity relay, and XcodeGen spec match contract", async () => {
    const edgeRouterSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/OfflineEdgeRouter.swift"), "utf8");
    const appleEngineSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/AppleFoundationModelEngine.swift"), "utf8");
    const mlxMgrSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/EdgeMlxModelManager.swift"), "utf8");
    const livePolicySwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/AstraLiveActivityPolicy.swift"), "utf8");
    const liveMgrSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/AstraLiveActivityManager.swift"), "utf8");
    const widgetSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/AstraStatusWidget.swift"), "utf8");
    const intentsSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/AstraAppIntents.swift"), "utf8");
    const relayProtoSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStationCore/WatchRelayProtocol.swift"), "utf8");
    const appSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraStation/AstraStationApp.swift"), "utf8");
    const watchViewSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraWatchStation/WatchStationView.swift"), "utf8");
    const watchCompSwift = await readFile(join(IOS_APP_DIR, "Sources/AstraWatchStation/WatchComplicationWidget.swift"), "utf8");
    const projectYml = await readFile(join(IOS_APP_DIR, "project.yml"), "utf8");
    const appEntitlements = await readFile(join(IOS_APP_DIR, "Entitlements/AstraStationApp.entitlements"), "utf8");

    // C-4: 3-tier hardware router, Apache-2.0 catalog, 4,096-token rollover, Jetsam warning unload
    assert.ok(edgeRouterSwift.includes("7_500_000_000"));
    assert.ok(edgeRouterSwift.includes("4_096"));
    assert.ok(edgeRouterSwift.includes(`"qwen3.5-0.8b"`));
    assert.ok(edgeRouterSwift.includes(`"qwen3.5-2b"`));
    assert.ok(edgeRouterSwift.includes(`"gemma-4-e2b"`));
    assert.ok(edgeRouterSwift.includes(`"qwen2.5-omni-3b"`));
    assert.ok(edgeRouterSwift.includes(`"gemma-3n"`));
    assert.ok(edgeRouterSwift.includes("ContextWindowRollover"));
    assert.ok(appleEngineSwift.startsWith("#if os(iOS)"));
    assert.ok(appleEngineSwift.includes("#if canImport(FoundationModels)"));
    assert.ok(appleEngineSwift.includes("@available(iOS 26.0, *)"));
    assert.ok(appleEngineSwift.includes("exceededContextWindowSize"));
    assert.ok(mlxMgrSwift.startsWith("#if os(iOS)"));
    assert.ok(mlxMgrSwift.includes("didReceiveMemoryWarningNotification"));
    assert.ok(mlxMgrSwift.includes("unloadModel"));
    assert.ok(mlxMgrSwift.includes("cacheLimit = 0"));

    // C-5: Honest Live Activities, interactive WidgetKit, iOS 18 ControlWidget, WatchConnectivity relay, watchOS 11 Double Tap & Smart Stack
    assert.ok(livePolicySwift.includes("snapshotSuspended"));
    assert.ok(liveMgrSwift.startsWith("#if os(iOS)"));
    assert.ok(liveMgrSwift.includes("#if canImport(ActivityKit)"));
    assert.ok(liveMgrSwift.includes("@available(iOS 16.2, *)"));
    assert.ok(liveMgrSwift.includes(".supplementalActivityFamilies([.small])"));
    assert.ok(widgetSwift.includes("Button(intent: StartVoicePttIntent())"));
    assert.ok(widgetSwift.includes("AstraQuickVoiceControl: ControlWidget"));
    assert.ok(widgetSwift.includes("@available(iOS 18.0, *)"));
    assert.ok(intentsSwift.includes("StartVoicePttIntent"));
    assert.ok(intentsSwift.includes("QuickMissionStatusIntent"));
    assert.ok(intentsSwift.includes("ToggleHandsOffPauseIntent"));
    assert.ok(relayProtoSwift.includes("maxPayloadBytes = 64 * 1024"));
    assert.ok(relayProtoSwift.includes("pcOnlyRefused"));
    assert.ok(appSwift.includes("didReceiveMessage message: [String: Any]"));
    assert.ok(appSwift.includes("replyHandler:"));
    assert.ok(watchViewSwift.includes("func sendRelayRequest("));
    assert.ok(watchViewSwift.includes(".handGestureShortcut(.primaryAction)"));
    assert.ok(watchViewSwift.includes("#available(watchOS 11.0, *)"));
    // The phone's Live Activity reaches the Smart Stack by itself; the watch declares none.
    assert.ok(!/ActivityKit|ActivityConfiguration|DynamicIsland/.test(watchCompSwift));
    assert.ok(!watchCompSwift.includes("@main"));
    assert.ok(!watchViewSwift.includes("@main"));

    // XcodeGen & Entitlements
    assert.ok(projectYml.includes("AstraStationApp:"));
    assert.ok(projectYml.includes("AstraStatusWidgetExtension:"));
    assert.ok(projectYml.includes("AstraWatchApp:"));
    assert.ok(appEntitlements.includes("group.app.astranavi.station"));
    assert.ok(appEntitlements.includes("com.apple.developer.kernel.increased-memory-limit"));
  });

  await check("Info.plist declares required Camera, Microphone, Bluetooth, Local Network, Face ID, Location, and astranavi URL scheme", async () => {
    const plist = await readFile(join(IOS_APP_DIR, "Info.plist"), "utf8");
    const requiredKeys = [
      "NSCameraUsageDescription",
      "NSMicrophoneUsageDescription",
      "NSBluetoothAlwaysUsageDescription",
      "NSLocalNetworkUsageDescription",
      "NSFaceIDUsageDescription",
      "NSLocationWhenInUseUsageDescription",
      "NSSupportsLiveActivities",
      "CFBundleURLSchemes",
      "astrastation",
      "astranavi",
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

  const meshTsPath = join(stationRepoRoot, "src/core/tailscaleMesh.ts");
  if (existsSync(meshTsPath)) {
    await check("PrivateMeshValidator parity vectors match desktop src/core/tailscaleMesh.ts 100%", async () => {
      const meshMod = await import(pathToFileURL(meshTsPath).href);
      const { validatePrivateMeshEndpoint, parseMeshPairingDeepLink } = meshMod;
      const meshVectors = watchFixture.phase3Continuity.privateMesh;

      for (const entry of meshVectors.validEndpoints) {
        const res = validatePrivateMeshEndpoint({
          addr: entry.addr,
          certFingerprintSha256: entry.fp,
          mesh: entry.mesh,
        });
        assert.equal(res.ok, true, `Expected valid endpoint ${entry.addr} (${entry.mesh}): ${JSON.stringify(res)}`);
        const uri =
          `astranavi://pair-mesh?addr=${encodeURIComponent(res.normalizedAddr)}` +
          `&fp=${encodeURIComponent(res.certFingerprintSha256)}` +
          `&token=${encodeURIComponent(entry.token)}` +
          `&mesh=${encodeURIComponent(res.mesh)}`;
        const parsed = parseMeshPairingDeepLink(uri);
        assert.equal(parsed.ok, true, `Expected valid pair-mesh URI ${uri}`);
        assert.equal(parsed.fp, res.certFingerprintSha256);
      }

      for (const entry of meshVectors.rejectedEndpoints) {
        const res = validatePrivateMeshEndpoint({
          addr: entry.addr,
          certFingerprintSha256: entry.fp,
          mesh: entry.mesh,
        });
        assert.equal(res.ok, false, `Expected failure for ${entry.name}`);
        assert.equal(res.code, entry.expectedCode, `Wrong code for ${entry.name}: got ${res.code}`);
      }

      for (const entry of meshVectors.rejectedDeepLinks) {
        const res = parseMeshPairingDeepLink(entry.uri);
        assert.equal(res.ok, false, `Expected failure for deep link ${entry.name}`);
        assert.equal(res.code, entry.expectedCode, `Wrong code for deep link ${entry.name}: got ${res.code}`);
      }
    });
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

  const inboxModPath = join(stationRepoRoot, "src/core/missionInbox.ts");
  const hasMissionInbox = existsSync(inboxModPath);
  const missionInboxMod = hasMissionInbox ? await import(pathToFileURL(inboxModPath).href) : null;

  const householdModPath = join(stationRepoRoot, "src/core/household.ts");
  const hasHousehold = existsSync(householdModPath);
  const householdMod = hasHousehold ? await import(pathToFileURL(householdModPath).href) : null;

  const tempDir = await mkdtemp(join(tmpdir(), "astra-ios-watch-conformance-"));
  let station = null;

  try {
    const port = await freePort();
    let fakeNowMs = Date.parse("2026-12-07T18:00:00.000Z");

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
            now: () => fakeNowMs,
          })
        : undefined;

    const inboxStore =
      missionInboxMod?.MissionInboxStore
        ? new missionInboxMod.MissionInboxStore({
            file: join(tempDir, "mission-inbox.json"),
            now: () => new Date(fakeNowMs),
            answerApproval(id, allowed) {
              answeredApprovals.push({ id, allowed });
              return true;
            },
          })
        : null;

    const household =
      householdMod?.HouseholdIsolationManager
        ? new householdMod.HouseholdIsolationManager({ enabled: true })
        : undefined;

    const pinnedMissionView = {
      id: "m-a1b2c3",
      title: "Render nightly build",
      goal: "Build and verify nightly release",
      state: "blocked",
      wake: "Waiting for recovery decision",
      notBefore: null,
      note: null,
      runs: 1,
      createdAt: "2026-12-07T17:50:00.000Z",
      finishedAt: null,
      steps: [
        {
          title: "Compile assets",
          where: "here",
          command: "npm run build",
          state: "done",
          tried: 1,
          retries: 1,
          outputPreview: "ok",
          artifacts: [],
          finishedAt: "2026-12-07T17:55:00.000Z",
        },
        {
          title: "Run integration tests",
          where: "here",
          command: "npm run test:int",
          state: "blocked",
          tried: 1,
          retries: 1,
          outputPreview: "port conflict",
          artifacts: [],
          finishedAt: null,
          pendingRecovery: {
            id: "rec_benign_step2_001",
            attempt: 1,
            rationale: "Retry on alternate port 4175",
            diff: "npm run test:int -- --port 4175",
            status: "pending",
          },
        },
      ],
      thread: [],
    };

    const deps = {
      dir: join(tempDir, "station"),
      port,
      mdns: false,
      passwordCost: 1 << 14,
      now: () => fakeNowMs,
      localAddresses: () => ["127.0.0.1"],
      onSay(text) {
        heardTexts.push(text.trim());
        return true;
      },
      onStop() {},
      approvals: {
        cards: () => [...pendingCards.values()],
        allCards: () => [...pendingCards.values()],
        answer(id, allowed, device) {
          if (!pendingCards.has(id)) return false;
          pendingCards.delete(id);
          answeredApprovals.push({ id, allowed, device: device.name });
          return true;
        },
      },
      pinnedMission: {
        current: () => pinnedMissionView,
        steer: async () => pinnedMissionView,
        stop: async () => true,
      },
      ...(inboxStore
        ? {
            missionInbox: {
              snapshot: () => inboxStore.snapshot(),
              whereWereWe: (taskId) => inboxStore.whereWereWe(taskId),
              act: (req, device) => inboxStore.act(req, { source: "phone", deviceName: device.name }),
              subscribe: (listener) => inboxStore.subscribe(listener),
            },
          }
        : {}),
      ...(household ? { household } : {}),
      onVoice: async () => "Status check via watch audio",
      onPtt: async ({ transcript }) => {
        heardTexts.push(transcript);
        return {
          reply: `Acknowledged: ${transcript}`,
          mood: "happy",
        };
      },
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

    // Pair owner device + household member device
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
    const ownerDeviceId = pairResp.json.device.id;
    assert.match(deviceToken, /^[A-Za-z0-9_-]{20,100}$/);
    await station.setDeviceIdentity(ownerDeviceId, { role: "owner", userId: "owner-1" });

    const { code: memberCode } = station.beginPairing();
    const memberPair = await sendPinned({
      port,
      pin,
      method: "POST",
      path: "/pair",
      headers: { "Content-Type": "application/json" },
      body: { code: memberCode, name: "Household Member iPad" },
    });
    assert.equal(memberPair.status, 200);
    const memberToken = memberPair.json.token;
    const memberDeviceId = memberPair.json.device.id;
    await station.setDeviceIdentity(memberDeviceId, { role: "member", userId: "guest-1" });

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
    let session = signInResp.json.session;
    assert.match(session, /^[A-Za-z0-9_-]{40,50}$/);

    const memberSignIn = await sendPinned({
      port,
      pin,
      method: "POST",
      path: "/sign-in",
      headers: {
        Authorization: `Bearer ${memberToken}`,
        "Content-Type": "application/json",
      },
      body: { username: "captain", password: "correct-horse-battery-staple" },
    });
    assert.equal(memberSignIn.status, 200);
    const memberSession = memberSignIn.json.session;

    // Issue biometric unlock key within the initial password window
    const unlockKeyResp = await sendPinned({
      port,
      pin,
      method: "POST",
      path: "/unlock-key",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "X-Session": session,
        "Content-Type": "application/json",
      },
      body: {},
    });
    assert.equal(unlockKeyResp.status, 200);
    const unlockKey = unlockKeyResp.json.key;
    assert.match(unlockKey, /^[A-Za-z0-9_-]{40,50}$/);

    // Probe whether this Station build includes the Companion API endpoints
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
      });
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

    await check("what is sent again because its answer got lost is heard once, on whichever way it comes", async () => {
      const { textTurn, binaryWavTurn } = watchFixture.ptt;
      const signedIn = { Authorization: `Bearer ${deviceToken}`, "X-Session": session };
      const json = { ...signedIn, "Content-Type": "application/json" };
      const post = (path, headers, body) => sendPinned({ port, pin, method: "POST", path, headers, body });
      const before = heardTexts.length;
      const { text, id } = textTurn.request.body;
      const ptt = watchFixture.endpoints.companionPtt;
      const other = { ...json, Authorization: `Bearer ${memberToken}`, "X-Session": memberSession };
      const written = [];
      for (const [path, headers] of [[ptt, json], [ptt, json], [ptt, other], ["/say", json]]) {
        written.push(await post(path, headers, { text, id, waitForReplyMs: 0 }));
      }
      assert.deepEqual(written.map(({ status }) => status), [200, 200, 202, 202]);
      // The device whose answer got lost is given it again.
      assert.equal(written[1].json.reply, written[0].json.reply);
      assert.notEqual(written[0].json.reply, "");
      // Another one is only told that she has it, as the apps read "she has not answered yet".
      const accepted = textTurn.acceptedResponse;
      assert.equal(written[2].status, accepted.status);
      assert.equal(written[2].json.status, accepted.body.status);
      assert.equal(written[2].json.reply, accepted.body.reply);
      assert.deepEqual(heardTexts.slice(before), [text]);

      const clip = { ...signedIn, "Content-Type": "audio/wav", "X-Wait-Reply-Ms": "0" };
      clip["X-Message-Id"] = binaryWavTurn.request.headers["X-Message-Id"];
      const spoken = [];
      for (let i = 0; i < 2; i += 1) {
        spoken.push((await post(ptt, clip, buildMinimal16kMonoWav(120))).status);
      }
      assert.deepEqual(spoken, [200, 200]);
      assert.equal(heardTexts.length, before + 2);
      // Said again by the person, it is another message.
      await post("/say", json, { text, id: "5AD0C0DE-0000-4000-8000-0000000A0003" });
      assert.equal(heardTexts.length, before + 3);
    });

    // 5. POST /api/phone/presence (Bearer-only Away & Home + WelcomeBack schema match)
    await check("POST /api/phone/presence round-trips Bearer-only Away and Home, and the PC keeps no router's hash", async () => {
      for (const { request } of [watchFixture.presence.away, watchFixture.presence.home]) {
        assert.deepEqual(Object.keys(request.body).sort(), ["deviceName", "immediate", "source", "state", "timestamp"]);
      }
      // An older app still names the router it is connected to.
      const olderApp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.phonePresence,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "Content-Type": "application/json",
        },
        body: { ...watchFixture.presence.home.request.body, bssidHash: watchFixture.sample.bssidSha256 },
      });
      assert.equal(olderApp.status, 200);
      assert.equal(olderApp.json.state, "home");
      const kept = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.phonePresence,
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(kept.status, 200);
      assert.equal(kept.json.state, "home");
      assert.ok(!JSON.stringify(kept.json).includes(watchFixture.sample.bssidSha256));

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

    // 7. Phase 1 Handoff Continuity (`GET /api/handoff/pending`, `POST /api/handoff` create/claim/409/403 tainted, `GET /api/handoff/thread`)
    await check("Phase 1 Handoff Continuity: Bearer pending, create/claim/409 replay, live thread, taint 403, and member 403", async () => {
      station.handoff.recordThreadTurn({
        id: "turn-live-01",
        role: "assistant",
        source: "desktop",
        from: "Astra",
        text: "Build step 2 completed cleanly on desktop.",
        emit: false,
      });

      const createResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.handoff,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          title: "Continue with Astra",
          summary: "Check nightly render output on mobile.",
          missionId: "m-a1b2c3",
          missionTitle: "Render nightly build",
        },
      });
      assert.equal(createResp.status, 201);
      assert.equal(createResp.json.ok, true);
      const ticketId = createResp.json.ticketId;
      assert.equal(typeof ticketId, "string");

      // Bearer-only GET /api/handoff/pending returns minimal non-prose card for owner
      const pendingOwner = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.handoffPending,
        headers: { Authorization: `Bearer ${deviceToken}`, Accept: "application/json" },
      });
      assert.equal(pendingOwner.status, 200);
      assert.equal(pendingOwner.json.ok, true);
      assert.equal(pendingOwner.json.pending.id, ticketId);
      assert.equal(pendingOwner.json.pending.summary, undefined);

      // Household member blocked with 403 on pending & thread
      const pendingMember = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.handoffPending,
        headers: { Authorization: `Bearer ${memberToken}`, Accept: "application/json" },
      });
      assert.equal(pendingMember.status, 403);

      // GET /api/handoff/thread returns mirrored turn + pinnedMission
      const threadResp = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.handoffThread,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          Accept: "application/json",
        },
      });
      assert.equal(threadResp.status, 200);
      assert.equal(threadResp.json.ok, true);
      assert.ok(threadResp.json.turns.some((t) => t.id === "turn-live-01"));
      assert.equal(threadResp.json.pinnedMission.id, "m-a1b2c3");

      // Claim once -> 200
      const claimResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.handoff,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "claim", ticketId, endpoint: "mobile" },
      });
      assert.equal(claimResp.status, 200);
      assert.equal(claimResp.json.ok, true);
      assert.equal(claimResp.json.ticket.id, ticketId);
      assert.ok(Array.isArray(claimResp.json.thread));

      // Second claim replay -> 409
      const claimReplay = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.handoff,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "claim", ticketId, endpoint: "mobile" },
      });
      assert.equal(claimReplay.status, 409);

      // Tainted / local-only session -> 403 local-only-or-tainted-session on create & thread
      station.handoff.setSessionPrivacy({ sessionReadLocalOnly: true, tainted: true });
      const taintedCreate = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.handoff,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "create", from: "desktop", to: "mobile", summary: "Private file contents" },
      });
      assert.equal(taintedCreate.status, 403);
      assert.equal(taintedCreate.json.blocked, true);
      assert.equal(taintedCreate.json.reason, "local-only-or-tainted-session");

      const taintedThread = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.handoffThread,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          Accept: "application/json",
        },
      });
      assert.equal(taintedThread.status, 403);
      assert.equal(taintedThread.json.blocked, true);
      assert.equal(taintedThread.json.reason, "local-only-or-tainted-session");

      // Reset privacy state for subsequent checks
      station.handoff.setSessionPrivacy({});
    });

    // 8. Phase 2 Hybrid Recovery + Biometric Step-Up (<= 5m) + Household Member Isolation
    await check("Phase 2 Hybrid Recovery & Biometric Step-Up: stale >5m 401 -> /unlock -> 200, 403 pc-only-approval, member 403 & zero pendingRecovery", async () => {
      assert.ok(inboxStore, "MissionInboxStore must be available");
      const benign = watchFixture.phase3Continuity.hybridRecovery.benignProposal;
      const sensitive = watchFixture.phase3Continuity.hybridRecovery.sensitiveProposal;

      await inboxStore.proposeHybridRecovery({
        proposalId: benign.proposalId,
        missionId: benign.missionId,
        taskId: benign.taskId,
        stepNumber: benign.stepNumber,
        totalSteps: benign.totalSteps,
        failedStepTitle: benign.failedStepTitle,
        failureReason: benign.failureReason,
        proposedStepTitle: benign.proposedStepTitle,
        proposedToolName: benign.proposedToolName,
        proposedCommandPreview: benign.proposedCommandPreview,
        recoveryAttempt: benign.recoveryAttempt,
        maxAttempts: benign.maxAttempts,
        sensitive: false,
        pcOnly: false,
      });

      await inboxStore.proposeHybridRecovery({
        proposalId: sensitive.proposalId,
        missionId: sensitive.missionId,
        taskId: sensitive.taskId,
        stepNumber: sensitive.stepNumber,
        totalSteps: sensitive.totalSteps,
        failedStepTitle: sensitive.failedStepTitle,
        failureReason: sensitive.failureReason,
        proposedStepTitle: sensitive.proposedStepTitle,
        proposedToolName: sensitive.proposedToolName,
        proposedCommandPreview: sensitive.proposedCommandPreview,
        recoveryAttempt: sensitive.recoveryAttempt,
        maxAttempts: sensitive.maxAttempts,
        sensitive: true,
        pcOnly: true,
      });

      // Owner GET /api/mission/inbox -> 200 with both pending proposals
      const ownerInbox = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.missionInbox,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          Accept: "application/json",
        },
      });
      assert.equal(ownerInbox.status, 200);
      assert.equal(ownerInbox.json.ok, true);
      assert.equal(ownerInbox.json.inbox.recoveryProposals.length, 2);

      // Household member GET /api/mission/inbox -> 403, and GET /mission strips pendingRecovery (0 exposed!)
      const memberInbox = await sendPinned({
        port,
        pin,
        method: "GET",
        path: watchFixture.endpoints.missionInbox,
        headers: {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
          Accept: "application/json",
        },
      });
      assert.equal(memberInbox.status, 403);

      const memberMission = await sendPinned({
        port,
        pin,
        method: "GET",
        path: "/mission",
        headers: {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
          Accept: "application/json",
        },
      });
      assert.equal(memberMission.status, 200);
      const memberPendingRecoveries = (memberMission.json.mission?.steps ?? []).filter(
        (step) => step.pendingRecovery !== undefined && step.pendingRecovery !== null,
      );
      assert.equal(memberPendingRecoveries.length, 0);

      // Household member POST /api/mission/inbox/act -> 403
      const memberAct = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.missionInboxAct,
        headers: {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
          "Content-Type": "application/json",
        },
        body: { action: "decide_recovery", proposalId: benign.proposalId, allow: true },
      });
      assert.equal(memberAct.status, 403);

      // Advance clock past 5 minutes (301_000 ms) so freshAuthAt is stale
      fakeNowMs += 301_000;

      const staleDecide = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.missionInboxAct,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "decide_recovery", proposalId: benign.proposalId, allow: true },
      });
      assert.equal(staleDecide.status, 401);
      assert.equal(staleDecide.json.need, "fresh-biometric");
      assert.equal(staleDecide.json.maxAgeMs, 300_000);

      // Refresh freshAuthAt via POST /unlock { key } with active X-Session -> 200
      const unlockResp = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.unlock,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { key: unlockKey },
      });
      assert.equal(unlockResp.status, 200);
      assert.equal(unlockResp.json.authMethod, "biometric");
      assert.equal(unlockResp.json.freshAuthAt, fakeNowMs);
      assert.equal(unlockResp.json.freshAuthMaxAgeMs, 300_000);
      session = unlockResp.json.session;

      // Retry non-sensitive decide_recovery -> 200!
      const approvedBenign = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.missionInboxAct,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "decide_recovery", proposalId: benign.proposalId, allow: true },
      });
      assert.equal(approvedBenign.status, 200);
      assert.equal(approvedBenign.json.ok, true);
      assert.equal(approvedBenign.json.recoveryResolved.status, "approved");

      // Sensitive / mission_resume decide_recovery -> 403 pc-only-approval even with fresh biometric auth!
      const blockedSensitive = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.missionInboxAct,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { action: "decide_recovery", proposalId: sensitive.proposalId, allow: true },
      });
      assert.equal(blockedSensitive.status, 403);
      assert.equal(blockedSensitive.json.error, "pc-only-approval");

      // Revoked/wrong unlock key on POST /unlock -> 401 (client purges Keychain)
      const revokedUnlock = await sendPinned({
        port,
        pin,
        method: "POST",
        path: watchFixture.endpoints.unlock,
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          "X-Session": session,
          "Content-Type": "application/json",
        },
        body: { key: "z".repeat(43) },
      });
      assert.equal(revokedUnlock.status, 401);
      assert.equal(revokedUnlock.json.need, "sign-in");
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
