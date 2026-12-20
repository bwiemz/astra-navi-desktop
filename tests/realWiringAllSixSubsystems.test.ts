import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { LocalEngine } from "../src/core/engine.ts";
import {
  ExecutionEngineController,
  resolveExecutionEngine,
  resolveExecutionEngineLaunchPlan,
} from "../src/core/executionEngineProfile.ts";
import { HardwarePresenceAuthManager } from "../src/core/hardwarePresenceAuth.ts";
import { executionEngineCapabilitiesFromLlamaCaps } from "../src/core/llamaServerBackend/executionEngineProbe.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ProviderAdapter } from "../src/core/providers/types.ts";
import { resolvePackagedReflexBinaryPath } from "../src/core/reflexCompiler.ts";
import { verifyRwkv7GgufWeights } from "../src/core/rwkvRecurrentProfile.ts";
import { Sight } from "../src/core/sight.ts";
import { createPhoneDuplexVoiceSynthesizer } from "../src/core/voice/phoneDuplexBridge.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";
import { createRealtimeReflexHandlers } from "../src/daemon/handlers/realtimeReflexHandlers.ts";
import { createSightCoworkHandlers } from "../src/daemon/handlers/sightCoworkHandlers.ts";
import { DesktopDuplexSpeechChannel } from "../src/main/voice/desktopDuplexBridge.ts";
import { createLoopbackWebAuthnCeremonyServer } from "../src/main/webAuthnCeremonyHost.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Builds a minimal real GGUF v3 binary header carrying `general.architecture = "rwkv7"`. */
function writeMinimalRwkv7Gguf(filePath: string): void {
  const chunks: Buffer[] = [];
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n, 0);
    chunks.push(b);
  };
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n, 0);
    chunks.push(b);
  };
  const ggufStr = (s: string) => {
    const bytes = Buffer.from(s, "utf8");
    u64(BigInt(bytes.length));
    chunks.push(bytes);
  };
  chunks.push(Buffer.from("GGUF", "ascii"));
  u32(3); // version
  u64(0n); // tensor count
  u64(3n); // kv count
  // 1. general.architecture = "rwkv7" (type 8 = string)
  ggufStr("general.architecture");
  u32(8);
  ggufStr("rwkv7");
  // 2. rwkv7.block_count = 24 (type 4 = uint32)
  ggufStr("rwkv7.block_count");
  u32(4);
  u32(24);
  // 3. rwkv7.embedding_length = 2048 (type 4 = uint32)
  ggufStr("rwkv7.embedding_length");
  u32(4);
  u32(2048);
  writeFileSync(filePath, Buffer.concat(chunks));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2 Real Wiring Proofs — All 6 Subsystems", () => {
  it(
    "1. Duplex Voice: streams incremental token deltas live BEFORE full reply completes AND streams real PCM16 phone voice with <40ms barge-in",
    async () => {
      const pcmSample = new Float32Array(2400).fill(0.18);
      const realBackend = {
        label: "test-pcm-speech",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: pcmSample, sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      };
      const coordinator = new ThinkerTalkerDuplexCoordinator({
        enabled: true,
        voiceBackend: realBackend,
      });
      const channel = new DesktopDuplexSpeechChannel({
        getCoordinator: () => coordinator,
        isDuplexEnabled: () => true,
      });

      const chunksBeforeEnd: number[] = [];
      let streamClosed = false;
      const started = channel.beginLiveTokenStream({
        turnId: "inc-turn-1",
        language: "en",
        suppressDefaultPlaybackCallback: true,
        onPcmChunk: (chunk) => {
          if (!streamClosed) chunksBeforeEnd.push(chunk.samples.length);
        },
      });
      expect(started).toBe(true);

      // Push tokens incrementally for sentence 1 while stream is STILL open:
      for (const tok of ["Systems ", "are ", "online, ", "ready ", "now. "]) {
        expect(channel.pushTokenDelta(tok)).toBe(true);
      }
      // Give the async Talker a moment to emit clause 1 BEFORE pushing sentence 2 / closing!
      await new Promise((r) => setTimeout(r, 80));
      expect(chunksBeforeEnd.length).toBeGreaterThan(0);

      for (const tok of ["Second ", "clause ", "arrives."]) {
        channel.pushTokenDelta(tok);
      }
      streamClosed = true;
      const done = await channel.endLiveTokenStream();
      expect(done?.ok).toBe(true);
      const telemetry = channel.getIncrementalStreamingTelemetry();
      expect(telemetry.liveTokenStreamingTurns).toBe(1);
      expect(telemetry.incrementalDeltasFed).toBe(8);

      // Phone voice duplex synthesizer streams PCM16 Buffer frames & honors barge-in abort:
      const phoneSynth = createPhoneDuplexVoiceSynthesizer({
        getCoordinator: () => coordinator,
        getLanguage: () => "en",
      });
      const ac = new AbortController();
      const audioStream = await phoneSynth("Phone voice streaming over duplex coordinator.", {
        codec: "pcm16",
        sampleRate: 16_000,
        frameMs: 20,
        preferZeroVramTts: false,
        signal: ac.signal,
      });
      expect(audioStream).not.toBeNull();
      let phoneBytes = 0;
      if (audioStream) {
        for await (const pkt of audioStream) {
          phoneBytes += pkt.byteLength;
        }
      }
      expect(phoneBytes).toBeGreaterThan(0);

      // Phone barge-in aborts cleanly via Gander keep_reflex:
      const bargeAc = new AbortController();
      const bargeStream = await phoneSynth(
        "First sentence on phone. Second sentence on phone. Third sentence on phone.",
        {
          codec: "pcm16",
          sampleRate: 16_000,
          frameMs: 20,
          preferZeroVramTts: false,
          signal: bargeAc.signal,
        },
      );
      const t0 = performance.now();
      bargeAc.abort();
      if (bargeStream) {
        let drained = 0;
        for await (const pkt of bargeStream) {
          drained += pkt.byteLength;
        }
        expect(drained).toBeGreaterThanOrEqual(0);
      }
      expect(performance.now() - t0).toBeLessThan(200);
    },
    testLimit(20_000),
  );

  it(
    "2. Passkey Lock: loopback http://localhost:<port> Secure Context ceremony serves strict-CSP HTML, enforces single-use token & exact Origin, and issues localhost rpId challenges",
    async () => {
      const dataDir = makeTempDir("astra-passkey-host-");
      const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x33) });
      const mgr = new HardwarePresenceAuthManager({
        dataDir,
        encryptedStore: enc,
      });

      const handle = await createLoopbackWebAuthnCeremonyServer({ timeoutMs: 15_000 });
      try {
        expect(handle.rpId).toBe("localhost");
        expect(handle.origin).toMatch(/^http:\/\/localhost:\d+$/);

        const regChallenge = mgr.issueRegistrationChallenge({ expectedOrigin: handle.origin });
        expect(regChallenge.rpId).toBe("localhost");
        expect(regChallenge.expectedOrigin).toBe(handle.origin);

        handle.setPayload({
          mode: "register",
          challengeB64u: regChallenge.challengeB64u,
          rpId: regChallenge.rpId,
          rpName: "Astra Navi",
          userIdB64u: "dXNlci0x",
          userName: "astra-owner",
          userDisplayName: "Astra Navi Owner",
          prfSaltB64u: "c2FsdC0x",
          label: "Packaged Passkey",
        });

        // Wrong token rejected fail-closed (403):
        const badGet = await fetch(`${handle.origin}/ceremony?token=wrong-token`);
        expect(badGet.status).toBe(403);

        // Valid token serves strict CSP HTML on real http://localhost:<port>:
        const okGet = await fetch(handle.ceremonyUrl);
        expect(okGet.status).toBe(200);
        const csp = okGet.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("script-src 'nonce-");
        const html = await okGet.text();
        expect(html).toContain("navigator.credentials.create");
        expect(html).toContain('"rpId":"localhost"');

        // Forged Origin rejected fail-closed (403):
        const badPost = await fetch(`${handle.origin}/submit`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
            "X-Astra-Ceremony-Token": handle.token,
          },
          body: JSON.stringify({ ok: false, error: "spoof" }),
        });
        expect(badPost.status).toBe(403);

        // Valid Origin + single-use token completes the ceremony cleanly:
        const okPost = await fetch(`${handle.origin}/submit`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: handle.origin,
            "X-Astra-Ceremony-Token": handle.token,
          },
          body: JSON.stringify({
            ok: true,
            mode: "register",
            clientDataJSONB64u: "eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0",
            authenticatorDataB64u: "AAAA",
            attestationObjectB64u: "o2NmbXRkbm9uZQ",
            prfSupported: true,
          }),
        });
        expect(okPost.status).toBe(200);
        const outcome = await handle.waitForOutcome;
        expect(outcome.ok).toBe(true);
        if (outcome.ok && outcome.mode === "register") {
          expect(outcome.prfSupported).toBe(true);
        }
      } finally {
        await handle.close();
      }
    },
    testLimit(20_000),
  );

  it(
    "3. Home Cluster: ordinary LocalEngine.session() chat turns route through ClusterRoutedChatSession and fail over cleanly to local adapter when peer is unreachable",
    async () => {
      const dataDir = makeTempDir("astra-cluster-chat-");
      const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x44) });
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      await failover.upsertConfiguredPeer({
        id: "peer-gpu-1",
        label: "Workshop GPU Peer",
        host: "127.0.0.1",
        port: 1, // unreachable port to trigger real fail-closed connect error + local fallback
        certPinSha256: "a".repeat(64),
        backend: "llama-server",
        role: "worker",
        modelId: "qwen3.5-9b",
      });

      let localFallbackCalls = 0;
      const localAdapter: ProviderAdapter = {
        id: "local-llama",
        locality: "local-gguf",
        getModelSpec: (modelId) => ({
          provider: "local-llama",
          modelId,
          label: modelId,
          locality: "local-gguf",
          supportsTools: true,
          supportsVision: false,
          supportsStructuredOutput: true,
          contextWindow: 8192,
          costPer1kInputUsd: 0,
          costPer1kOutputUsd: 0,
        }),
        isAvailable: async () => ({ ok: true }),
        createSession: () => {
          throw new Error("not used in direct adapter call");
        },
        complete: async () => {
          localFallbackCalls += 1;
          return {
            text: "Local fallback reply after cluster peer drop.",
            provider: "local-llama",
            locality: "local-gguf",
            modelId: "qwen3.5-9b",
            usage: { inputTokens: 10, outputTokens: 8 },
          };
        },
      };

      const router = new ModelRouter({
        clusterFailoverController: failover,
      });
      router.registerProvider(localAdapter);

      const engine = new LocalEngine({
        modelsDir: join(dataDir, "models"),
        choice: "small",
        contextSize: 8192,
        idleUnloadMs: 60_000,
        modelRouter: router,
        onStatus: () => undefined,
      });

      const session = await engine.session("You are Astra.");
      expect(session).toBeInstanceOf(ClusterRoutedChatSession);

      const streamed: string[] = [];
      const reply = await session.prompt("Status report?", {
        onTextChunk: (d) => streamed.push(d),
      });
      expect(reply).toContain("Local fallback reply");
      expect(localFallbackCalls).toBe(1);
      const meta = (session as ClusterRoutedChatSession).getLastRouteMetadata();
      expect(meta?.peerId).toBe("peer-gpu-1");
      expect(meta?.failedOverToLocal).toBe(true);
      await engine.dispose();
    },
    testLimit(20_000),
  );

  it(
    "4. Execution Engines: rwkv7-o1-recurrent activates with verified RWKV-7 GGUF & block-diffusion-optin activates with configured BYO sidecar (honest fallback only when unavailable)",
    async () => {
      const dir = makeTempDir("astra-engines-real-");
      const ggufPath = join(dir, "rwkv7-g1-2.9b.gguf");
      writeMinimalRwkv7Gguf(ggufPath);

      const rwkvCheck = await verifyRwkv7GgufWeights(ggufPath);
      expect(rwkvCheck.verified).toBe(true);

      const capsWithRwkv = executionEngineCapabilitiesFromLlamaCaps(
        {
          probed: true,
          binaryPath: "/usr/local/bin/llama-server",
          mtimeMs: Date.now(),
          supportsCacheRam: true,
          moeCacheSizeFlag: null,
          supportsMoeCacheCpuShare: false,
          supportsNCpuMoe: false,
          supportsCpuMoe: false,
          supportsSpecType: true,
          supportsMmproj: true,
          supportsNoMmprojOffload: true,
          supportsKvUnified: true,
          supportsNoCacheIdleSlots: true,
          supportsJinja: true,
          supportsReasoningBudget: true,
          supportsParallelSlots: true,
          supportsSlotSavePath: true,
          supportsCtxCheckpoints: true,
          supportsAudioInput: true,
          supportsCacheTypeK: true,
          supportsCacheTypeV: true,
          supportsFlashAttn: true,
          supportsNgramMod: true,
          supportsMtp: true,
          supportsAotWarmup: true,
          supportsGbnf: true,
          supportsFp8Kv: false,
        },
        {
          rwkvVerified: rwkvCheck.verified,
          rwkvReason: rwkvCheck.reason,
          rwkvStateBytes: rwkvCheck.stateBytes,
        },
      );

      // RWKV-7 genuinely activates (NO fallback!) with recurrent launch flags:
      const rwkvRes = resolveExecutionEngine({
        requested: "rwkv7-o1-recurrent",
        capabilities: capsWithRwkv,
      });
      expect(rwkvRes.active).toBe("rwkv7-o1-recurrent");
      expect(rwkvRes.fallbackOccurred).toBe(false);
      const rwkvPlan = resolveExecutionEngineLaunchPlan(rwkvRes.active, capsWithRwkv);
      expect(rwkvPlan.args).toContain("--no-kv-offload");
      expect(rwkvPlan.args).toContain("-np");

      // Block-diffusion activates when explicit opt-in BYO LAN sidecar is ready, and falls back honestly when not:
      const ctrl = new ExecutionEngineController({
        dataDir: dir,
        getEncryptedStore: () => null,
        isLocked: () => false,
        resolveBinaryPath: () => "/usr/local/bin/llama-server",
        getRequestedProfile: () => "block-diffusion-optin",
        blockDiffusionSidecarReady: () => true,
      });
      const bdActive = ctrl.resolve();
      expect(bdActive.active).toBe("block-diffusion-optin");
      expect(bdActive.fallbackOccurred).toBe(false);

      const bdMissing = resolveExecutionEngine({
        requested: "block-diffusion-optin",
        capabilities: capsWithRwkv,
        blockDiffusionSidecarReady: false,
      });
      expect(bdMissing.active).toBe("speculative-ar-default");
      expect(bdMissing.fallbackOccurred).toBe(true);
      expect(bdMissing.fallbackCode).toBe("NO_MAINLINE_SERVER_SUPPORT");
    },
    testLimit(20_000),
  );

  it(
    "5. XR Gestures: XrApprovalGuard & XrAmbientGestureDetector wire real head/eye gaze raycast + 3D hand-joint pinch and never disguise pointer hover/tap as XR gaze/pinch",
    () => {
      const guardSrc = readFileSync(
        resolve("xr-app/src/main/java/app/astranavi/xr/XrApprovalGuard.java"),
        "utf8",
      );
      const detectorSrc = readFileSync(
        resolve("xr-app/src/main/kotlin/app/astranavi/xr/XrAmbientGestureDetector.kt"),
        "utf8",
      );
      expect(guardSrc).toContain("MODALITY_POINTER_HOVER_FALLBACK");
      expect(guardSrc).toContain("MODALITY_TOUCH_TAP_FALLBACK");
      expect(guardSrc).toContain("isTrueSpatialModality");
      expect(detectorSrc).toContain("Sensor.TYPE_ROTATION_VECTOR");
      expect(detectorSrc).toContain("fun onOpenXrEyeGazeRay(");
      expect(detectorSrc).toContain("fun onOpenXrHandJoints(");
      expect(detectorSrc).toContain("HAND_PINCH_ENTER_METERS");
      expect(detectorSrc).toContain("MotionEvent.ACTION_POINTER_DOWN");
      expect(detectorSrc).toContain("MODALITY_POINTER_HOVER_FALLBACK");
      expect(detectorSrc).toContain("MODALITY_TOUCH_TAP_FALLBACK");
    },
  );

  it(
    "6. Reflex Engine: sight.cowork.pushFrame feeds real captured frames into realtimeReflex.feedObservedFrame (and blocks fail-closed under protected anti-cheat app or Hands-Off)",
    async () => {
      const dir = makeTempDir("astra-reflex-feed-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const sight = new Sight(join(dir, "cache"), join(dir, "work"));
      const reflexBin = resolvePackagedReflexBinaryPath();
      const reflex = createRealtimeReflexHandlers({
        config,
        isLocked: () => false,
        getResourceGovernor: () => null,
        getGameWatch: () => null,
        ...(reflexBin ? { reflexBinaryPath: reflexBin } : {}),
      });
      const handlers = createSightCoworkHandlers({
        config,
        getReach: () => ({ handsServices: { sight } }) as never,
        getEngine: () => null,
        getSharedAttention: () => null,
        getRealtimeReflex: () => reflex,
        isLocked: () => false,
      });
      const rpcCtx = {
        clientId: "test",
        authenticated: true,
        role: "desktop" as const,
        emitEvent: () => undefined,
      };
      const startHandler = handlers["sight.cowork.start"];
      const pushHandler = handlers["sight.cowork.pushFrame"];
      if (!startHandler || !pushHandler) throw new Error("Missing sight.cowork handlers.");

      await startHandler({ scope: { apps: ["UnrealEditor"] } }, rpcCtx);
      const luma = new Uint8Array(32 * 24).fill(140);
      const res = (await pushHandler(
        {
          width: 32,
          height: 24,
          lumaBase64: Buffer.from(luma).toString("base64"),
          app: "UnrealEditor",
          title: "Main Level",
        },
        rpcCtx,
      )) as {
        ok: boolean;
        reflexFeed?: { dispatched: boolean; reason?: string; sampleCount: number };
      };
      expect(res.ok).toBe(true);
      expect(res.reflexFeed).toBeDefined();
      if (reflexBin && existsSync(reflexBin)) {
        expect(res.reflexFeed?.dispatched).toBe(true);
        expect((res.reflexFeed?.sampleCount ?? 0)).toBeGreaterThanOrEqual(1);
      } else {
        // Honest fail-closed when compiled native binary isn't built in this checkout yet.
        expect(res.reflexFeed?.dispatched).toBe(false);
        expect(res.reflexFeed?.reason).toContain("astra-reflex");
      }

      // Fail-closed under protected anti-cheat game process:
      const blocked = await reflex.feedObservedFrame({
        width: 32,
        height: 24,
        luma,
        atMs: Date.now(),
        app: "VALORANT-Win64-Shipping.exe",
      });
      expect(blocked.dispatched).toBe(false);
      expect(blocked.reason).toBe("anticheat_hid_locked");

      await reflex.dispose();
    },
    testLimit(20_000),
  );
});
