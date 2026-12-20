import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  DELTA_GRID_LEN,
  DeltaVisionEngine,
  type DeltaVisionSidecarAdapter,
} from "../src/core/deltaVisionEngine.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import {
  PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE,
  ProjectKnowledgeGraphStore,
  parseStrictIsoTimestamp,
} from "../src/core/projectKnowledgeGraph.ts";
import {
  createPlatformVisionCaptureProvider,
  evaluateVisionCapturePrivacyGate,
  MIN_VISION_CAPTURE_INTERVAL_MS,
  VisionCaptureLoop,
  type VisionCaptureProvider,
  type VisionCaptureWindowContext,
} from "../src/core/visionCaptureLoop.ts";
import { AMBIENT_KEYFRAME_EDGE_PX, LlamaVisionSidecar } from "../src/core/visionSidecar.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

interface SignalDeferred {
  readonly promise: Promise<undefined>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

function createSignalDeferred(): SignalDeferred {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<undefined>((res, rej) => {
    resolve = () => res(undefined);
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeSolidPng(
  width: number,
  height: number,
  color: { r: number; g: number; b: number },
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("Wave B Track 1 (CLM-187): Continuous Vision 5-Transition Lifecycle Safety, Production Capture Loop & Bi-Temporal Project Chronology", () => {
  // ─── 1. ALL 5 Delayed-Frame Continuous Vision Lifecycle Transitions ────────

  it("1. discards delayed async VLM frames across ALL 5 lifecycle transitions (Stop, Pause, Lock vault, Enter Game Mode, Stop and restart) with AbortSignal propagation and 0 stale memory writes", async () => {
    type TransitionKind =
      | "stop_watching"
      | "pause_watching"
      | "lock_vault"
      | "enter_game_mode"
      | "stop_and_restart";

    const transitions: readonly TransitionKind[] = [
      "stop_watching",
      "pause_watching",
      "lock_vault",
      "enter_game_mode",
      "stop_and_restart",
    ];

    for (const mode of ["late_resolve_ignoring_abort", "abort_reject_honoring_signal"] as const) {
      let passedCount = 0;

      for (const transition of transitions) {
        let locked = false;
        let now = 100_000;
        let taintedCallbackCalls = 0;
        let observedSignal: AbortSignal | undefined;
        let unloadCalls = 0;

        const sidecarStarted = createSignalDeferred();
        const releaseDelayedVlm = createSignalDeferred();

        const sidecar: DeltaVisionSidecarAdapter = {
          isRunning: () => true,
          describeImage: async () => null,
          describeFrameWindow: async (frames, opts) => {
            observedSignal = opts.signal;
            sidecarStarted.resolve();
            if (mode === "abort_reject_honoring_signal") {
              await new Promise<void>((resolveWait, rejectWait) => {
                if (opts.signal?.aborted) {
                  rejectWait(new DOMException("Aborted", "AbortError"));
                  return;
                }
                const onAbort = () => rejectWait(new DOMException("Aborted", "AbortError"));
                opts.signal?.addEventListener("abort", onAbort, { once: true });
                void releaseDelayedVlm.promise.then(() => {
                  opts.signal?.removeEventListener("abort", onAbort);
                  resolveWait();
                });
              });
            } else {
              // Deliberately ignore AbortSignal and resolve late with stale content!
              await releaseDelayedVlm.promise;
            }
            return {
              text: JSON.stringify({
                scene_facts: [`STALE_${transition}_SECRET_CANARY_FRAME`],
                visible_errors: [`STALE_${transition}_ERROR`],
                raw_screen_text_untrusted: `STALE_${transition}_UNTRUSTED_TEXT`,
              }),
              frameCount: frames.length,
              edgePx: opts.maxEdgePx ?? AMBIENT_KEYFRAME_EDGE_PX,
              latencyMs: 500,
              modelLabel: "Qwen3.5-2B",
              endpoint: "http://127.0.0.1:18089",
            };
          },
          unloadForGameMode: async () => {
            unloadCalls += 1;
          },
          dispose: async () => undefined,
        };

        const engine = new DeltaVisionEngine({
          nowMs: () => now,
          isLocked: () => locked,
          sidecar: () => sidecar,
          onVisionTainted: () => {
            taintedCallbackCalls += 1;
          },
        });

        engine.startWatching();
        const epochBefore = engine.getGenerationEpoch();

        const delayedTickPromise = engine.ingestFrame({
          imagePng: Buffer.from(`png-${transition}`),
          lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(180),
          app: "chromium",
          windowTitle: `Window-${transition}`,
          ocrText: `STALE_OCR_${transition}`,
        });

        await sidecarStarted.promise;
        expect(observedSignal).toBeDefined();
        expect(observedSignal?.aborted).toBe(false);

        // Execute the exact lifecycle transition while Stage-1 VLM is still in flight!
        switch (transition) {
          case "stop_watching":
            await engine.stopWatching();
            break;
          case "pause_watching":
            await engine.pauseWatching("user_paused");
            break;
          case "lock_vault":
            locked = true;
            engine.releaseLockedCaches();
            break;
          case "enter_game_mode":
            await engine.setGameMode(true, "Cyberpunk2077");
            expect(unloadCalls).toBe(1);
            break;
          case "stop_and_restart":
            await engine.stopWatching();
            engine.startWatching();
            break;
        }

        // AbortSignal MUST fire immediately and generationEpoch MUST advance atomically!
        expect(observedSignal?.aborted, `${mode}/${transition}: AbortSignal must be aborted`).toBe(true);
        expect(engine.getGenerationEpoch(), `${mode}/${transition}: generationEpoch must advance`).toBeGreaterThan(
          epochBefore,
        );

        // Release the delayed observation AFTER the transition!
        releaseDelayedVlm.resolve();
        const tickResult = await delayedTickPromise;

        expect(tickResult.vlmInvoked, `${mode}/${transition}`).toBe(false);
        expect(tickResult.observation, `${mode}/${transition}`).toBeNull();
        expect(tickResult.skippedReason, `${mode}/${transition}`).toBe("lifecycle_epoch_discarded");

        // Verify ZERO stale fields repopulated internal state (even if vault unlocks right after!)
        if (transition === "lock_vault") {
          locked = false;
        }
        expect(engine.getRollingSummaries(), `${mode}/${transition}`).toEqual([]);
        expect(engine.getQuarantineLedger().listRecent(10), `${mode}/${transition}`).toEqual([]);
        expect(engine.getLastObservation(), `${mode}/${transition}`).toBeNull();
        expect(engine.isVisionTainted(), `${mode}/${transition}`).toBe(false);
        expect(taintedCallbackCalls, `${mode}/${transition}`).toBe(0);

        const snap = engine.getSnapshot();
        expect(snap.rollingSummaries).toEqual([]);
        expect(snap.quarantinedLog).toEqual([]);
        expect(snap.visionTainted).toBe(false);
        expect(snap.stage1InferencesRun).toBe(0);
        expect(snap.discardedStaleFrames).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(snap)).not.toContain(`STALE_${transition}`);

        // For stop_and_restart: confirm a fresh epoch frame DOES succeed cleanly afterwards!
        if (transition === "stop_and_restart") {
          now += 2_000;
          const freshRes = await engine.ingestFrame({
            imagePng: Buffer.from("fresh-post-restart-png"),
            lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(45),
            app: "code",
            windowTitle: "FreshEditor",
          });
          expect(freshRes.vlmInvoked).toBe(true);
          expect(freshRes.observation).not.toBeNull();
          expect(engine.getRollingSummaries()).toHaveLength(1);
          expect(engine.getQuarantineLedger().listRecent(10)).toHaveLength(1);
          expect(engine.getLastObservation()).not.toBeNull();
          expect(engine.isVisionTainted()).toBe(true);
        }

        passedCount += 1;
      }

      expect(passedCount).toBe(5);
    }
  });

  it("2. aborts real in-flight loopback HTTP LlamaVisionSidecar describeFrameWindow calls on lifecycle transition and vault-locks explicit inspection cleanly", async () => {
    const serverReceived = createSignalDeferred();
    const serverAborted = createSignalDeferred();

    const slowServer = createServer((req, res) => {
      req.on("close", () => {
        if (!res.writableEnded) {
          serverAborted.resolve();
        }
      });
      req.resume();
      req.once("end", () => {
        serverReceived.resolve();
      });
      // Intentionally never respond until aborted by DeltaVisionEngine's AbortSignal!
    });
    await new Promise<void>((resolveListen) => slowServer.listen(0, "127.0.0.1", resolveListen));
    const port = (slowServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          slowServer.closeAllConnections();
          slowServer.close(() => resolveClose());
        }),
    );

    const sidecar = new LlamaVisionSidecar({
      modelsDir: "/tmp/unused-rel-p1",
      brainChoice: () => "small",
      endpoint: () => `http://127.0.0.1:${port}`,
      requestTimeoutMs: 30_000,
    });
    cleanups.push(() => sidecar.dispose());

    let locked = false;
    const engine = new DeltaVisionEngine({
      isLocked: () => locked,
      sidecar: () => sidecar,
    });
    const png = await makeSolidPng(64, 64, { r: 40, g: 120, b: 200 });

    engine.startWatching();
    const inFlight = engine.ingestFrame({
      imagePng: png,
      lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(100),
      app: "code",
      windowTitle: "SlowHttpWindow",
    });

    await serverReceived.promise;
    // Trigger Stop watching -> MUST abort the real loopback HTTP request immediately!
    await engine.stopWatching();
    await serverAborted.promise;

    const result = await inFlight;
    expect(result.vlmInvoked).toBe(false);
    expect(result.skippedReason).toBe("lifecycle_epoch_discarded");
    expect(engine.getRollingSummaries()).toEqual([]);
    expect(engine.getLastObservation()).toBeNull();
    expect(engine.isVisionTainted()).toBe(false);

    // Explicit inspection also discards cleanly if vault locks mid-flight!
    const explicitDeferred = createSignalDeferred();
    const explicitStarted = createSignalDeferred();
    let explicitSignal: AbortSignal | undefined;
    const explicitEngine = new DeltaVisionEngine({
      isLocked: () => locked,
      sidecar: () => ({
        describeImage: async () => null,
        describeFrameWindow: async (frames, opts) => {
          explicitSignal = opts.signal;
          explicitStarted.resolve();
          await explicitDeferred.promise;
          return {
            text: JSON.stringify({
              scene_facts: ["STALE_EXPLICIT_SECRET"],
              visible_errors: [],
              raw_screen_text_untrusted: "STALE_EXPLICIT_RAW",
            }),
            frameCount: frames.length,
            edgePx: 1280,
            latencyMs: 50,
            modelLabel: "Qwen3.5-2B",
            endpoint: "http://127.0.0.1:18089",
          };
        },
        dispose: async () => undefined,
      }),
    });

    const explicitCall = explicitEngine.inspectExplicitFrame([
      { imagePng: png, app: "browser", windowTitle: "SecretTab" },
    ]);
    await explicitStarted.promise;
    locked = true;
    explicitEngine.releaseLockedCaches();
    expect(explicitSignal?.aborted).toBe(true);
    explicitDeferred.resolve();
    const explicitOut = await explicitCall;
    expect(explicitOut).toBeNull();
    locked = false;
    expect(explicitEngine.getRollingSummaries()).toEqual([]);
    expect(explicitEngine.getLastObservation()).toBeNull();
    expect(explicitEngine.isVisionTainted()).toBe(false);
  });

  // ─── 2. Production VisionCaptureLoop Wired into AstraDaemon ────────────────

  it("3. enforces CLM-60 cold-boot silence, <= 1 Hz interval capture, privacy/GameMode/vault-lock zero-capture pre-gating, single in-flight guard, and 0 leaked timers in AstraDaemon", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "astra-rel-p1-daemon-vision-"));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));
    const dataDir = join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });
    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();

    let captureCalls = 0;
    let vlmCalls = 0;
    let activeWindow: VisionCaptureWindowContext = {
      app: "code",
      title: "deltaVisionEngine.ts — Visual Studio Code",
    };
    let captureDelay: SignalDeferred | null = null;
    let frameBrightness = 30;
    let lastCaptureSignal: AbortSignal | undefined;

    const captureProvider: VisionCaptureProvider = {
      readActiveWindow: async () => activeWindow,
      captureFrame: async ({ window, signal }) => {
        captureCalls += 1;
        lastCaptureSignal = signal;
        if (captureDelay) {
          await captureDelay.promise;
        }
        frameBrightness = frameBrightness === 30 ? 220 : 30;
        return {
          imagePng: Buffer.from(`daemon-frame-${captureCalls}`),
          lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(frameBrightness),
          app: window?.app,
          windowTitle: window?.title,
        };
      },
    };

    const mockSidecar: DeltaVisionSidecarAdapter = {
      isRunning: () => true,
      describeImage: async () => null,
      describeFrameWindow: async (frames, opts) => {
        vlmCalls += 1;
        return {
          text: JSON.stringify({
            scene_facts: [`Observed ${opts.appName ?? "desktop"}: ${opts.windowTitle ?? "untitled"} (#${vlmCalls})`],
            visible_errors: [],
            raw_screen_text_untrusted: "console clean",
          }),
          frameCount: frames.length,
          edgePx: opts.maxEdgePx ?? AMBIENT_KEYFRAME_EDGE_PX,
          latencyMs: 18,
          modelLabel: "Qwen3.5-2B",
          endpoint: "http://127.0.0.1:18090",
        };
      },
      unloadForGameMode: async () => undefined,
      dispose: async () => undefined,
    };

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      config,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "rel-p1-daemon-vision-passphrase",
      visionCaptureProvider: captureProvider,
      // Attempt sub-1s cadence; loop MUST clamp to >= 1,000 ms (<= 1.0 Hz).
      visionCaptureIntervalMs: 50,
      visionSidecarOverride: mockSidecar,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const visionVpi = daemon.getVisionVpi();
    const captureLoop = visionVpi.getCaptureLoop();

    // (a) CLM-60 cold boot: 0 captures, 0 timers, default OFF!
    expect(captureLoop.isRunning()).toBe(false);
    expect(captureLoop.hasActiveTimer()).toBe(false);
    expect(captureLoop.stats().intervalMs).toBeGreaterThanOrEqual(MIN_VISION_CAPTURE_INTERVAL_MS);
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(captureCalls).toBe(0);
    expect(vlmCalls).toBe(0);
    expect(visionVpi.getSnapshot().captureLoopRunning).toBe(false);

    // (b) Arm watching via daemon RPC -> starts real interval and feeds DeltaVisionEngine!
    const armRes = await daemon.invokeRpc("visionVpi.setWatching", { enabled: true });
    expect((armRes as { ok: boolean }).ok).toBe(true);
    expect(captureLoop.isRunning()).toBe(true);
    expect(captureLoop.hasActiveTimer()).toBe(true);

    // Advance one full 1,000 ms interval tick -> real capture flows into DeltaVisionEngine!
    vi.advanceTimersByTime(1_000);
    await vi.waitFor(() => {
      expect(captureCalls).toBe(1);
      expect(vlmCalls).toBe(1);
    });
    expect(visionVpi.getSnapshot().rollingSummaries).toHaveLength(1);
    expect(visionVpi.getSnapshot().visionTainted).toBe(true);

    // (c) Privacy & ExclusionPolicy zero-capture pre-gating (0 calls to captureFrame!)
    const exclusionPolicy = daemon.getMemoryStore()?.getExclusionPolicy();
    expect(exclusionPolicy).toBeDefined();
    exclusionPolicy?.addRule({
      apps: ["custom-secret-app"],
      reason: "User excluded custom app",
    });

    const blockedWindows: readonly VisionCaptureWindowContext[] = [
      { app: "firefox", title: "Chase Online Banking — Checking Account" },
      { app: "chromium", title: "Docs", url: "https://www.bankofamerica.com/login" },
      { app: "chromium", title: "Research — Incognito" },
      { app: "1Password", title: "Vault" },
      { app: "KeePassXC", title: "passwords.kdbx" },
      { app: "polkit-kde-authentication-agent-1", title: "Authentication Required" },
      { app: "firefox", title: "Enter your password to sign in" },
      { app: "firefox", title: "Redacted", titleRedacted: true },
      { app: "custom-secret-app", title: "Internal Notes" },
    ];
    const capturesBeforePrivacy = captureCalls;
    for (const blockedWin of blockedWindows) {
      activeWindow = blockedWin;
      const outcome = await captureLoop.captureOnce();
      expect(outcome.captured, `Expected 0 captures for ${JSON.stringify(blockedWin)}`).toBe(false);
      expect(outcome.ingested).toBe(false);
    }
    expect(captureCalls).toBe(capturesBeforePrivacy);

    // Restore normal window and verify single in-flight overlap guard drops concurrent tick!
    activeWindow = { app: "code", title: "projectKnowledgeGraph.ts — Visual Studio Code" };
    captureDelay = createSignalDeferred();
    const firstInFlight = captureLoop.captureOnce();
    const overlapped = await captureLoop.captureOnce();
    expect(overlapped.captured).toBe(false);
    expect(overlapped.skippedReason).toBe("overlap_in_flight");
    captureDelay.resolve();
    captureDelay = null;
    await firstInFlight;

    // (d) Enter Game Mode -> stops capture loop timer + suppresses captures (0 captures!)
    await daemon.invokeRpc("visionVpi.setGameMode", { active: true, gameName: "EldenRing" });
    expect(captureLoop.isRunning()).toBe(false);
    expect(captureLoop.hasActiveTimer()).toBe(false);
    const capturesBeforeGame = captureCalls;
    vi.advanceTimersByTime(5_000);
    const gameManual = await captureLoop.captureOnce();
    expect(gameManual.captured).toBe(false);
    expect(gameManual.skippedReason).toBe("game_mode_active");
    expect(captureCalls).toBe(capturesBeforeGame);

    // Exit Game Mode -> watching resumes cleanly!
    await daemon.invokeRpc("visionVpi.setGameMode", { active: false });
    expect(captureLoop.isRunning()).toBe(true);
    expect(captureLoop.hasActiveTimer()).toBe(true);

    // (e) Vault lock (`setP6Locked(true)`) stops loop, aborts in-flight capture, wipes caches, 0 captures!
    captureDelay = createSignalDeferred();
    const lockedInFlight = captureLoop.captureOnce();
    await vi.waitFor(() => expect(captureLoop.stats().inFlight).toBe(true));
    daemon.setP6Locked(true);
    expect(captureLoop.isRunning()).toBe(false);
    expect(captureLoop.hasActiveTimer()).toBe(false);
    expect(lastCaptureSignal?.aborted).toBe(true);
    captureDelay.resolve();
    captureDelay = null;
    const lockedOutcome = await lockedInFlight;
    expect(lockedOutcome.ingested).toBe(false);
    expect(lockedOutcome.skippedReason).toBe("lifecycle_epoch_discarded");

    const capturesWhileLocked = captureCalls;
    const lockAttempt = await captureLoop.captureOnce();
    expect(lockAttempt.captured).toBe(false);
    expect(lockAttempt.skippedReason).toBe("vault_locked");
    expect(captureCalls).toBe(capturesWhileLocked);

    daemon.setP6Locked(false);
    // Unlocking leaves caches empty (delayed capture NEVER repopulated rollingSummaries or ledger!)
    expect(visionVpi.getSnapshot().rollingSummaries).toEqual([]);
    expect(visionVpi.getSnapshot().quarantinedLog).toEqual([]);

    // (f) Restart & stop watching + daemon.stop() leaves 0 active timers!
    await daemon.invokeRpc("visionVpi.setWatching", { enabled: true });
    expect(captureLoop.hasActiveTimer()).toBe(true);
    await daemon.invokeRpc("visionVpi.setWatching", { enabled: false });
    expect(captureLoop.hasActiveTimer()).toBe(false);
    await daemon.invokeRpc("visionVpi.setWatching", { enabled: true });
    expect(captureLoop.hasActiveTimer()).toBe(true);

    await daemon.stop();
    expect(captureLoop.isRunning()).toBe(false);
    expect(captureLoop.hasActiveTimer()).toBe(false);
    const capturesAfterStop = captureCalls;
    vi.advanceTimersByTime(10_000);
    expect(captureCalls).toBe(capturesAfterStop);
  });

  it("4. bridges real PlatformAdapter + NativeSubstrate into scratchDir with guaranteed temp PNG cleanup and fail-closed redaction", async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), "astra-rel-p1-scratch-"));
    cleanups.push(() => rm(scratchDir, { recursive: true, force: true }));
    const samplePng = await makeSolidPng(32, 32, { r: 90, g: 140, b: 210 });

    let screenCaptures = 0;
    let redacted = false;
    const fakeAdapter = {
      platform: "linux",
      windowManager: {
        layout: async () => ({
          windows: [{ id: "w1", app: "code", title: "index.ts", active: true, minimized: false }],
        }),
        windowAt: async () => null,
        act: async () => false,
        lockScreen: async () => undefined,
      },
      screenCapture: {
        captureWindow: async () => undefined,
        captureScreen: async (outPath: string) => {
          screenCaptures += 1;
          await writeFile(outPath, samplePng);
        },
      },
      nativeSubstrate: {
        queryCursorAndWindow: async () => ({
          cursor: { x: 100, y: 100, available: true },
          window: { id: "w1", app: "code", title: redacted ? "" : "main.ts — VS Code", pid: 42 },
          titleRedacted: redacted,
          source: "test-substrate",
        }),
      },
    } as unknown as PlatformAdapter;

    const provider = createPlatformVisionCaptureProvider({
      getPlatformAdapter: () => fakeAdapter,
      getScratchDir: () => scratchDir,
    });

    const engine = new DeltaVisionEngine();
    engine.startWatching();
    const exclusion = new ExclusionPolicy({ home: "/tmp/h", workspace: "/tmp/w", dataDir: "/tmp/d" });

    const loop = new VisionCaptureLoop({
      engine,
      provider,
      isLocked: () => false,
      isHandsOff: () => false,
      isGameModeActive: () => false,
      getExclusionPolicy: () => exclusion,
    });

    // Normal window -> captures via scratchDir, reads PNG bytes, and unlinks temp PNG cleanly!
    const okTick = await loop.captureOnce();
    expect(okTick.captured).toBe(true);
    expect(okTick.ingested).toBe(true);
    expect(screenCaptures).toBe(1);
    expect(await readdir(scratchDir)).toEqual([]);

    // NativeSubstrate reports titleRedacted: true -> fail-closed 0 captures!
    redacted = true;
    const redactedTick = await loop.captureOnce();
    expect(redactedTick.captured).toBe(false);
    expect(redactedTick.skippedReason).toBe("private_title");
    expect(screenCaptures).toBe(1);

    // Mid-capture TOCTOU switch into a banking window discards frame BEFORE reaching DeltaVisionEngine!
    redacted = false;
    let toctouCalls = 0;
    const toctouEngine = new DeltaVisionEngine();
    toctouEngine.startWatching();
    const toctouLoop = new VisionCaptureLoop({
      engine: toctouEngine,
      provider: {
        readActiveWindow: async () => {
          toctouCalls += 1;
          return toctouCalls === 1
            ? { app: "code", title: "index.ts — VS Code" }
            : { app: "firefox", title: "Chase Online Banking — Accounts" };
        },
        captureFrame: async () => ({
          imagePng: samplePng,
          lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(210),
        }),
      },
      isLocked: () => false,
      isHandsOff: () => false,
      isGameModeActive: () => false,
      getExclusionPolicy: () => exclusion,
    });
    const toctouOut = await toctouLoop.captureOnce();
    expect(toctouOut.ingested).toBe(false);
    expect(toctouOut.skippedReason).toBe("banking_title");
    expect(toctouEngine.getSnapshot().stage0FramesEvaluated).toBe(0);

    // Pure privacy gate unit sanity check
    expect(evaluateVisionCapturePrivacyGate({ app: "bitwarden", title: "Vault" }, exclusion).allowed).toBe(false);
    expect(evaluateVisionCapturePrivacyGate({ app: "code", title: "app.ts" }, exclusion).allowed).toBe(true);
  });

  it("4b. prevents stale-in-flight deadlock and lock clobber on VisionCaptureLoop stop-and-restart when an abandoned capture hangs", async () => {
    const samplePng = await makeSolidPng(32, 32, { r: 60, g: 130, b: 190 });
    const oldCaptureStarted = createSignalDeferred();
    const releaseOldCapture = createSignalDeferred();
    const newCaptureStarted = createSignalDeferred();
    const releaseNewCapture = createSignalDeferred();

    let callNum = 0;
    const engine = new DeltaVisionEngine({
      sidecar: () => ({
        describeImage: async () => null,
        describeFrameWindow: async (frames, opts) => ({
          text: JSON.stringify({
            scene_facts: [`Committed frame ${opts.windowTitle ?? "unknown"}`],
            visible_errors: [],
            raw_screen_text_untrusted: "ok",
          }),
          frameCount: frames.length,
          edgePx: AMBIENT_KEYFRAME_EDGE_PX,
          latencyMs: 10,
          modelLabel: "Qwen3.5-2B",
          endpoint: "http://127.0.0.1:18091",
        }),
        dispose: async () => undefined,
      }),
    });

    const loop = new VisionCaptureLoop({
      engine,
      provider: {
        captureFrame: async () => {
          callNum += 1;
          const myCall = callNum;
          if (myCall === 1) {
            oldCaptureStarted.resolve();
            // Deliberately ignore AbortSignal and hang across stop() -> start()!
            await releaseOldCapture.promise;
            return {
              imagePng: samplePng,
              lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(20),
              app: "stale-app",
              windowTitle: "ABANDONED_EPOCH_1",
            };
          }
          newCaptureStarted.resolve();
          await releaseNewCapture.promise;
          return {
            imagePng: samplePng,
            lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill(210),
            app: "code",
            windowTitle: "RESTARTED_EPOCH_3",
          };
        },
      },
      isLocked: () => false,
      isHandsOff: () => false,
      isGameModeActive: () => false,
    });

    // (a) Start watching -> old capture hangs -> stop & restart -> new epoch MUST NOT deadlock!
    engine.startWatching();
    loop.start();
    const abandonedCall = loop.captureOnce();
    await oldCaptureStarted.promise;
    expect(loop.stats().inFlight).toBe(true);

    loop.stop("stop_watching");
    await engine.stopWatching();
    expect(loop.stats().inFlight).toBe(false);

    engine.startWatching();
    loop.start();

    // New epoch capture starts immediately while abandoned epoch-1 capture is STILL hanging!
    const restartedCall = loop.captureOnce();
    await newCaptureStarted.promise;
    expect(callNum).toBe(2);
    expect(loop.stats().inFlight).toBe(true);

    // (b) Abandoned old capture settles mid-new-capture -> MUST NOT clobber new capture's overlap lock!
    releaseOldCapture.resolve();
    const abandonedOut = await abandonedCall;
    expect(abandonedOut.ingested).toBe(false);
    expect(abandonedOut.skippedReason).toBe("lifecycle_epoch_discarded");
    expect(loop.stats().inFlight).toBe(true);

    // Concurrent capture in the new epoch MUST still be rejected as overlap_in_flight!
    const concurrentInNewEpoch = await loop.captureOnce();
    expect(concurrentInNewEpoch.captured).toBe(false);
    expect(concurrentInNewEpoch.skippedReason).toBe("overlap_in_flight");

    // Now let the new-epoch capture finish cleanly!
    releaseNewCapture.resolve();
    const restartedOut = await restartedCall;
    expect(restartedOut.captured).toBe(true);
    expect(restartedOut.ingested).toBe(true);
    expect(restartedOut.tickResult?.vlmInvoked).toBe(true);
    expect(engine.getRollingSummaries()).toEqual(["Committed frame RESTARTED_EPOCH_3"]);
    expect(JSON.stringify(engine.getSnapshot())).not.toContain("ABANDONED_EPOCH_1");
    expect(loop.stats().inFlight).toBe(false);

    loop.dispose();
    await engine.dispose();
  });

  // ─── 3. Transactional Bi-Temporal Project Memory Chronology ────────────────

  it("5. keeps current active facts 100% intact in RAM and on disk when invalid updates or persistence errors fail", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-rel-p1-pkg-tx-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    const nowMs = Date.parse("2026-06-15T12:00:00.000Z");
    const store = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });

    const baseline = await store.recordFact({
      id: "fact-render-v1",
      projectId: "proj-tx",
      entity: "Renderer",
      attribute: "backend",
      value: "Vulkan-1.3",
      validFrom: "2026-06-01T00:00:00.000Z",
      ingestedAt: "2026-06-01T00:00:00.000Z",
      source: "owner_direct",
    });
    const sealedPath = join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE);
    const bytesBefore = readFileSync(sealedPath);

    // 1. Bad schema (invalid kind)
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        kind: "bogus_kind" as unknown as "architecture_decision",
      }),
    ).rejects.toThrow();

    // 2. Bad schema (invalid source & overlong tags array)
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        source: "untrusted_source" as unknown as "owner_direct",
      }),
    ).rejects.toThrow();
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        tags: Array.from({ length: 40 }, (_, i) => `t${i}`),
      }),
    ).rejects.toThrow();

    // 3. Invalid / calendar-rollover timestamps
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        validFrom: "not-a-timestamp",
      }),
    ).rejects.toThrow(/ISO-8601/i);
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        validFrom: "2026-02-30T00:00:00.000Z",
      }),
    ).rejects.toThrow(/calendar date/i);
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        ingestedAt: "garbage",
      }),
    ).rejects.toThrow(/ISO-8601/i);

    // 4. Invalid interval: validTo === validFrom and validTo < validFrom
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        validFrom: "2026-06-10T00:00:00.000Z",
        validTo: "2026-06-10T00:00:00.000Z",
      }),
    ).rejects.toThrow(/strictly later/i);
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        validFrom: "2026-06-10T00:00:00.000Z",
        validTo: "2026-06-05T00:00:00.000Z",
      }),
    ).rejects.toThrow(/strictly later/i);

    // 5. Missing supersedesId, duplicate id, and out-of-order explicit supersedesId
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
        supersedesId: "does-not-exist",
      }),
    ).rejects.toThrow(/unknown fact/i);
    await expect(
      store.recordFact({
        id: "fact-render-v1",
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "DX12",
      }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "OldGL",
        validFrom: "2026-05-01T00:00:00.000Z",
        supersedesId: "fact-render-v1",
      }),
    ).rejects.toThrow(/earlier validFrom/i);

    // 6. Persistence failure -> in-memory state MUST remain untouched!
    const writeSpy = vi
      .spyOn(enc, "writeEncrypted")
      .mockRejectedValueOnce(new Error("Simulated disk full ENOSPC"));
    await expect(
      store.recordFact({
        projectId: "proj-tx",
        entity: "Renderer",
        attribute: "backend",
        value: "WebGPU-FailedWrite",
        validFrom: "2026-06-15T00:00:00.000Z",
      }),
    ).rejects.toThrow(/ENOSPC/);
    writeSpy.mockRestore();

    // Verify RAM state AND disk bytes remain 100% untouched!
    const active = await store.queryFacts({ projectId: "proj-tx", entity: "Renderer", attribute: "backend" });
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(baseline.fact.id);
    expect(active[0]?.value).toBe("Vulkan-1.3");
    expect(active[0]?.validTo).toBeNull();
    expect(active[0]?.supersededBy).toBeNull();
    expect(active[0]?.supersededAt).toBeNull();

    const allFacts = await store.queryFacts({ projectId: "proj-tx", includeSuperseded: true });
    expect(allFacts).toHaveLength(1);
    expect(readFileSync(sealedPath).equals(bytesBefore)).toBe(true);
    expect(parseStrictIsoTimestamp("2026-06-01T00:00:00.000Z", "validFrom").ms).toBe(
      Date.parse("2026-06-01T00:00:00.000Z"),
    );
  });

  it("6. handles future-dated changes, historical & mid-timeline backfills, same-timestamp replacement, 2D bi-temporal queries, and encrypted restart round-trip with 0 plaintext leaks", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-rel-p1-pkg-chrono-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
    const store = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });

    // Step A: Record current fact active from 2026-01-01
    const fCurrent = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "Ed25519-Current",
      validFrom: "2026-01-01T00:00:00.000Z",
      ingestedAt: "2026-01-01T00:00:00.000Z",
    });

    // Step B: Schedule future-dated fact for 2026-12-01 (while now is 2026-06-01)
    const fFutureDec = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "ML-DSA-FutureDec",
      validFrom: "2026-12-01T00:00:00.000Z",
      ingestedAt: "2026-06-01T12:00:00.000Z",
    });
    // Future fact MUST NOT prematurely mark current fact as superseded!
    expect(fFutureDec.supersededIds).toEqual([]);

    // Default query at now (2026-06-01): ONLY current fact is active; future fact is NOT premature!
    const activeJun = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
    });
    expect(activeJun).toHaveLength(1);
    expect(activeJun[0]?.id).toBe(fCurrent.fact.id);
    expect(activeJun[0]?.value).toBe("Ed25519-Current");
    expect(activeJun[0]?.supersededBy).toBeNull();
    expect(activeJun[0]?.validTo).toBe("2026-12-01T00:00:00.000Z");

    // Explicit future query at asOfValid >= 2026-12-01: ONLY future fact is active!
    const activeDec = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2026-12-15T00:00:00.000Z",
    });
    expect(activeDec).toHaveLength(1);
    expect(activeDec[0]?.id).toBe(fFutureDec.fact.id);
    expect(activeDec[0]?.value).toBe("ML-DSA-FutureDec");

    // 2D Bi-temporal query: BEFORE future fact was ingested (asOfIngested = 2026-03-01),
    // at asOfValid = 2026-12-15, Ed25519-Current was still believed to hold!
    const believedInMarAboutDec = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2026-12-15T00:00:00.000Z",
      asOfIngested: "2026-03-01T00:00:00.000Z",
    });
    expect(believedInMarAboutDec).toHaveLength(1);
    expect(believedInMarAboutDec[0]?.value).toBe("Ed25519-Current");

    // Step C: Insert an intermediate future fact (2026-09-01) BEFORE Dec -> chains cleanly!
    const fFutureSep = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "Hybrid-FutureSep",
      validFrom: "2026-09-01T00:00:00.000Z",
      ingestedAt: "2026-06-02T00:00:00.000Z",
    });
    expect(fFutureSep.supersededIds).toEqual([]);
    expect(fFutureSep.fact.validTo).toBe("2026-12-01T00:00:00.000Z");
    expect(fFutureSep.fact.supersededBy).toBeNull();

    // Still ONLY Ed25519-Current at now (2026-06-01), Hybrid at Oct 1, ML-DSA at Dec 15!
    expect((await store.queryFacts({ projectId: "proj-chrono", entity: "AuthService" }))[0]?.value).toBe(
      "Ed25519-Current",
    );
    expect(
      (await store.queryFacts({ projectId: "proj-chrono", entity: "AuthService", asOfValid: "2026-10-01T00:00:00.000Z" }))[0]?.value,
    ).toBe("Hybrid-FutureSep");
    expect(
      (await store.queryFacts({ projectId: "proj-chrono", entity: "AuthService", asOfValid: "2026-12-15T00:00:00.000Z" }))[0]?.value,
    ).toBe("ML-DSA-FutureDec");

    // Step D: Historical backfill (2025-01-01 < current 2026-01-01) MUST NOT displace current fact!
    const fHist2025 = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "HS256-Backfill2025",
      validFrom: "2025-01-01T00:00:00.000Z",
      ingestedAt: "2026-06-03T00:00:00.000Z",
    });
    expect(fHist2025.supersededIds).toEqual([]);
    expect(fHist2025.fact.validTo).toBe("2026-01-01T00:00:00.000Z");
    expect(fHist2025.fact.supersededBy).toBe(fCurrent.fact.id);

    // Current active fact at now is STILL Ed25519-Current (never displaced by historical backfill!)
    const activeAfterBackfill = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
    });
    expect(activeAfterBackfill).toHaveLength(1);
    expect(activeAfterBackfill[0]?.id).toBe(fCurrent.fact.id);
    expect(activeAfterBackfill[0]?.value).toBe("Ed25519-Current");
    expect(activeAfterBackfill[0]?.supersededBy).toBeNull();

    // Historical query at 2025-06-01 returns HS256-Backfill2025!
    const atMid2025 = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2025-06-01T00:00:00.000Z",
    });
    expect(atMid2025).toHaveLength(1);
    expect(atMid2025[0]?.value).toBe("HS256-Backfill2025");

    // Step E: Mid-timeline backfill (2025-07-01) between HS256 (2025-01-01) and Ed25519 (2026-01-01)
    // MUST bound predecessor (HS256 -> 2025-07-01) AND successor (mid -> 2026-01-01) without displacing Ed25519!
    const fMid2025 = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "RS256-Mid2025",
      validFrom: "2025-07-01T00:00:00.000Z",
      ingestedAt: "2026-06-04T00:00:00.000Z",
    });
    expect(fMid2025.supersededIds).toEqual([fHist2025.fact.id]);
    expect(fMid2025.fact.validTo).toBe("2026-01-01T00:00:00.000Z");
    expect(fMid2025.fact.supersededBy).toBe(fCurrent.fact.id);

    // Every era along the 5-segment timeline returns strictly 1 exact fact!
    const eras: ReadonlyArray<[string, string | null]> = [
      ["2024-12-31T23:59:59.000Z", null],
      ["2025-03-15T00:00:00.000Z", "HS256-Backfill2025"],
      ["2025-07-01T00:00:00.000Z", "RS256-Mid2025"],
      ["2025-11-15T00:00:00.000Z", "RS256-Mid2025"],
      ["2026-01-01T00:00:00.000Z", "Ed25519-Current"],
      ["2026-09-01T00:00:00.000Z", "Hybrid-FutureSep"],
      ["2026-12-01T00:00:00.000Z", "ML-DSA-FutureDec"],
    ];
    for (const [ts, expectedVal] of eras) {
      const res = await store.queryFacts({
        projectId: "proj-chrono",
        entity: "AuthService",
        attribute: "token_alg",
        asOfValid: ts,
      });
      if (expectedVal === null) {
        expect(res, `Era ${ts}`).toEqual([]);
      } else {
        expect(res, `Era ${ts}`).toHaveLength(1);
        expect(res[0]?.value, `Era ${ts}`).toBe(expectedVal);
      }
    }

    // 2D Bi-temporal check: at asOfIngested = 2026-06-03T12:00:00Z (BEFORE mid-backfill was ingested),
    // at asOfValid = 2025-10-01, HS256-Backfill2025 was still believed to span all of 2025!
    const beforeMidBackfill = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2025-10-01T00:00:00.000Z",
      asOfIngested: "2026-06-03T12:00:00.000Z",
    });
    expect(beforeMidBackfill).toHaveLength(1);
    expect(beforeMidBackfill[0]?.value).toBe("HS256-Backfill2025");

    // Step F: Same-timestamp replacement (newer ingestedAt supersedes prior cleanly; zero duplicates!)
    const fSameTsReplacement = await store.recordFact({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      value: "Ed25519-RotatingNonce-Corrected",
      validFrom: "2026-01-01T00:00:00.000Z",
      ingestedAt: "2026-06-05T00:00:00.000Z",
    });
    expect(fSameTsReplacement.supersededIds).toEqual([fCurrent.fact.id]);
    const activeAfterSameTs = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
    });
    expect(activeAfterSameTs).toHaveLength(1);
    expect(activeAfterSameTs[0]?.value).toBe("Ed25519-RotatingNonce-Corrected");

    // Advance live wall clock past 2026-12-01 -> default query automatically activates ML-DSA-FutureDec!
    nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    const activeWhenClockAdvances = await store.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
    });
    expect(activeWhenClockAdvances).toHaveLength(1);
    expect(activeWhenClockAdvances[0]?.value).toBe("ML-DSA-FutureDec");

    // Step G: Full encrypted round-trip persistence across store restart + zero plaintext on disk!
    const sealedPath = join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE);
    expect(existsSync(sealedPath)).toBe(true);
    const rawCiphertext = readFileSync(sealedPath, "utf8");
    expect(rawCiphertext).not.toContain("Ed25519-RotatingNonce-Corrected");
    expect(rawCiphertext).not.toContain("ML-DSA-FutureDec");
    expect(rawCiphertext).not.toContain("HS256-Backfill2025");
    expect(rawCiphertext).not.toContain("AuthService");

    const reopened = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });
    const reopenedCurrent = await reopened.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
    });
    expect(reopenedCurrent).toHaveLength(1);
    expect(reopenedCurrent[0]?.value).toBe("ML-DSA-FutureDec");

    const reopenedMid2025 = await reopened.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2025-10-01T00:00:00.000Z",
    });
    expect(reopenedMid2025).toHaveLength(1);
    expect(reopenedMid2025[0]?.value).toBe("RS256-Mid2025");

    const reopenedCorrected2026 = await reopened.queryFacts({
      projectId: "proj-chrono",
      entity: "AuthService",
      attribute: "token_alg",
      asOfValid: "2026-06-15T00:00:00.000Z",
    });
    expect(reopenedCorrected2026).toHaveLength(1);
    expect(reopenedCorrected2026[0]?.value).toBe("Ed25519-RotatingNonce-Corrected");
  });

  it("7. eliminates 2D bi-temporal backfill time-travel paradox and preserves natural expiry on non-overlapping historical backfills", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-rel-p1-pkg-bitemporal-paradox-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    const nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const store = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });

    // (a) Exact verifier reproducer: record Fact C (2026-05-01), then backfill Fact A with its
    //     own historical ingestedAt (2025-01-01) -> Fact A.supersededAt MUST be 2026-05-01 (Fact C's
    //     ingestedAt), NOT 2025-01-01!
    const factC = await store.recordFact({
      projectId: "proj-pg",
      entity: "Database",
      attribute: "version",
      value: "postgres-16",
      validFrom: "2026-05-01T00:00:00.000Z",
      ingestedAt: "2026-05-01T00:00:00.000Z",
    });
    const factA = await store.recordFact({
      projectId: "proj-pg",
      entity: "Database",
      attribute: "version",
      value: "postgres-14",
      validFrom: "2025-01-01T00:00:00.000Z",
      ingestedAt: "2025-01-01T00:00:00.000Z",
    });
    expect(factA.fact.validTo).toBe("2026-05-01T00:00:00.000Z");
    expect(factA.fact.supersededBy).toBe(factC.fact.id);
    expect(factA.fact.supersededAt).toBe("2026-05-01T00:00:00.000Z");

    // Query asOfValid=2026-05-15 as known at asOfIngested=2025-06-01 (BEFORE postgres-16 was ingested!):
    // MUST return [postgres-14], NOT []!
    const beforeFactCIngested = await store.queryFacts({
      projectId: "proj-pg",
      entity: "Database",
      attribute: "version",
      asOfValid: "2026-05-15T00:00:00.000Z",
      asOfIngested: "2025-06-01T00:00:00.000Z",
    });
    expect(beforeFactCIngested).toHaveLength(1);
    expect(beforeFactCIngested[0]?.value).toBe("postgres-14");

    // Query asOfValid=2026-05-15 as known at asOfIngested=2026-05-02 (AFTER postgres-16 was ingested):
    // MUST return [postgres-16]!
    const afterFactCIngested = await store.queryFacts({
      projectId: "proj-pg",
      entity: "Database",
      attribute: "version",
      asOfValid: "2026-05-15T00:00:00.000Z",
      asOfIngested: "2026-05-02T00:00:00.000Z",
    });
    expect(afterFactCIngested).toHaveLength(1);
    expect(afterFactCIngested[0]?.value).toBe("postgres-16");

    // (b) Natural-expiry historical backfill (`explicitValidTo <= nextNewer.validFrom`):
    //     nextNewer did NOT truncate or supersede it -> supersededBy & supersededAt MUST stay null!
    const factExpired = await store.recordFact({
      projectId: "proj-pg",
      entity: "Database",
      attribute: "version",
      value: "postgres-13-eol",
      validFrom: "2024-01-01T00:00:00.000Z",
      validTo: "2024-12-01T00:00:00.000Z",
      ingestedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(factExpired.supersededIds).toEqual([]);
    expect(factExpired.fact.validTo).toBe("2024-12-01T00:00:00.000Z");
    expect(factExpired.fact.supersededBy).toBeNull();
    expect(factExpired.fact.supersededAt).toBeNull();

    // Active during 2024-06, absent during natural gap 2024-12-15, postgres-14 in 2025, postgres-16 now!
    expect(
      (await store.queryFacts({ projectId: "proj-pg", entity: "Database", asOfValid: "2024-06-01T00:00:00.000Z" }))[0]?.value,
    ).toBe("postgres-13-eol");
    expect(
      await store.queryFacts({ projectId: "proj-pg", entity: "Database", asOfValid: "2024-12-15T00:00:00.000Z" }),
    ).toEqual([]);
    expect(
      (await store.queryFacts({ projectId: "proj-pg", entity: "Database", asOfValid: "2025-06-01T00:00:00.000Z" }))[0]?.value,
    ).toBe("postgres-14");
    expect(
      (await store.queryFacts({ projectId: "proj-pg", entity: "Database" }))[0]?.value,
    ).toBe("postgres-16");
  });
});
