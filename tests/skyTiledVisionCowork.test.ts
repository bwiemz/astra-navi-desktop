import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { ConfigStore } from "../src/core/config.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import {
  analyzeTiledFrameChange,
  resolveVisualRectToPixels,
  VideoBufferWatch,
  type VideoFrameInput,
  type VisualRect,
} from "../src/core/multimodal.ts";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  buildWindowScopedCaptureCommands,
  CoWorkingSessionController,
  DEFAULT_COWORK_INTERVAL_MS,
  MAX_COWORK_RING_FRAMES,
  MIN_COWORK_INTERVAL_MS,
  Sight,
  type CoWorkingObservation,
  type CoWorkingWindowMeta,
} from "../src/core/sight.ts";
import { createSightCoworkHandlers } from "../src/daemon/handlers/sightCoworkHandlers.ts";

const W = 320;
const H = 180;

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeSolidFrame(
  lumaValue: number,
  overrides: Partial<VideoFrameInput> = {},
): VideoFrameInput {
  return {
    atMs: overrides.atMs ?? 1_700_000_000_000,
    width: overrides.width ?? W,
    height: overrides.height ?? H,
    luma: new Uint8Array((overrides.width ?? W) * (overrides.height ?? H)).fill(lumaValue),
    app: overrides.app ?? "UnrealEditor",
    title: overrides.title ?? "HorizonGame - Unreal Editor",
    ...(overrides.appName !== undefined ? { appName: overrides.appName } : {}),
    ...(overrides.processName !== undefined ? { processName: overrides.processName } : {}),
    ...(overrides.windowTitle !== undefined ? { windowTitle: overrides.windowTitle } : {}),
    ...(overrides.windowId !== undefined ? { windowId: overrides.windowId } : {}),
    ...(overrides.sourceApp !== undefined ? { sourceApp: overrides.sourceApp } : {}),
    ...(overrides.isPrivate !== undefined ? { isPrivate: overrides.isPrivate } : {}),
  };
}

function drawRectOnLuma(
  luma: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  value: number,
): void {
  const xEnd = Math.min(width, x0 + rw);
  const yEnd = Math.min(height, y0 + rh);
  for (let y = Math.max(0, y0); y < yEnd; y += 1) {
    const rowOffset = y * width;
    for (let x = Math.max(0, x0); x < xEnd; x += 1) {
      luma[rowOffset + x] = value;
    }
  }
}

function runSyntheticProbeRow(options: {
  seed: number;
  trials: number;
  rectWidth: number;
  rectHeight: number;
  lumaValue: number;
  mode: "global" | "tiled";
  excludeRects?: readonly VisualRect[];
  permittedRegion?: VisualRect;
  constrainToRect?: { x: number; y: number; width: number; height: number };
  connectivity?: 4 | 8;
}): { flags: number; excludedHits: number } {
  const rand = makeSeededRng(options.seed);
  const baseline = new Uint8Array(W * H);
  let flags = 0;
  let excludedHits = 0;

  const box = options.constrainToRect ?? { x: 0, y: 0, width: W, height: H };
  const maxX = Math.max(box.x, box.x + box.width - options.rectWidth);
  const maxY = Math.max(box.y, box.y + box.height - options.rectHeight);

  for (let i = 0; i < options.trials; i += 1) {
    const watch = new VideoBufferWatch({
      maxFrames: 2,
      mode: options.mode,
      changeThreshold: 0.08,
      tiled: {
        tileWidth: 16,
        tileHeight: 15,
        tileChangeThreshold: 0.2,
        minAdjacentTiles: 2,
        connectivity: options.connectivity ?? 4,
        ...(options.excludeRects ? { excludeRects: options.excludeRects } : {}),
        ...(options.permittedRegion ? { permittedRegion: options.permittedRegion } : {}),
      },
    });
    watch.pushFrame({
      atMs: 1000,
      width: W,
      height: H,
      luma: baseline,
      app: "UnrealEditor",
      title: "Output Log",
    });

    const next = new Uint8Array(W * H);
    if (options.rectWidth > 0 && options.rectHeight > 0 && options.lumaValue > 0) {
      const rx = box.x + Math.floor(rand() * (maxX - box.x + 1));
      const ry = box.y + Math.floor(rand() * (maxY - box.y + 1));
      drawRectOnLuma(next, W, H, rx, ry, options.rectWidth, options.rectHeight, options.lumaValue);
    }

    const res = watch.pushFrame({
      atMs: 2500,
      width: W,
      height: H,
      luma: next,
      app: "UnrealEditor",
      title: "Output Log",
    });
    if (res.changed) flags += 1;
    if (res.tiled?.excludedOverlaySuppressed) excludedHits += 1;
    watch.clear();
  }
  return { flags, excludedHits };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("PR 1 — Tiled Visual Change Detection & Foreground Co-Working Session", () => {
  it("reproduces the 7-row synthetic 320x180 seeded-position probe and suppresses Astra overlay motion 0/100", () => {
    // 1. No change: 0/100 (global and tiled)
    expect(
      runSyntheticProbeRow({
        seed: 101,
        trials: 100,
        rectWidth: 0,
        rectHeight: 0,
        lumaValue: 0,
        mode: "global",
      }).flags,
    ).toBe(0);
    expect(
      runSyntheticProbeRow({
        seed: 101,
        trials: 100,
        rectWidth: 0,
        rectHeight: 0,
        lumaValue: 0,
        mode: "tiled",
      }).flags,
    ).toBe(0);

    // 2. 8x8 cursor-like block: 0/100 (global and tiled, both 4-conn and 8-conn)
    expect(
      runSyntheticProbeRow({
        seed: 202,
        trials: 100,
        rectWidth: 8,
        rectHeight: 8,
        lumaValue: 255,
        mode: "global",
      }).flags,
    ).toBe(0);
    expect(
      runSyntheticProbeRow({
        seed: 202,
        trials: 100,
        rectWidth: 8,
        rectHeight: 8,
        lumaValue: 255,
        mode: "tiled",
        connectivity: 4,
      }).flags,
    ).toBe(0);
    expect(
      runSyntheticProbeRow({
        seed: 202,
        trials: 100,
        rectWidth: 8,
        rectHeight: 8,
        lumaValue: 255,
        mode: "tiled",
        connectivity: 8,
      }).flags,
    ).toBe(0);

    // 3. 40x10 bright status: global 0/100 vs tiled 100/100
    expect(
      runSyntheticProbeRow({
        seed: 303,
        trials: 100,
        rectWidth: 40,
        rectHeight: 10,
        lumaValue: 255,
        mode: "global",
      }).flags,
    ).toBe(0);
    expect(
      runSyntheticProbeRow({
        seed: 303,
        trials: 100,
        rectWidth: 40,
        rectHeight: 10,
        lumaValue: 255,
        mode: "tiled",
      }).flags,
    ).toBe(100);

    // 4. 80x16 bright notification (2.22% of frame): global 0/100 vs tiled 100/100
    expect(
      runSyntheticProbeRow({
        seed: 404,
        trials: 100,
        rectWidth: 80,
        rectHeight: 16,
        lumaValue: 255,
        mode: "global",
      }).flags,
    ).toBe(0);
    expect(
      runSyntheticProbeRow({
        seed: 404,
        trials: 100,
        rectWidth: 80,
        rectHeight: 16,
        lumaValue: 255,
        mode: "tiled",
      }).flags,
    ).toBe(100);

    // 5. 80x16 dim notification: global 0/100 vs tiled >= 50/100
    expect(
      runSyntheticProbeRow({
        seed: 505,
        trials: 100,
        rectWidth: 80,
        rectHeight: 16,
        lumaValue: 68,
        mode: "global",
      }).flags,
    ).toBe(0);
    const dimTiled = runSyntheticProbeRow({
      seed: 505,
      trials: 100,
      rectWidth: 80,
      rectHeight: 16,
      lumaValue: 68,
      mode: "tiled",
    });
    expect(dimTiled.flags).toBeGreaterThanOrEqual(50);
    expect(dimTiled.flags).toBeLessThan(100);

    // 6. 160x36 large panel (10% of frame): global 100/100 and tiled 100/100
    expect(
      runSyntheticProbeRow({
        seed: 606,
        trials: 100,
        rectWidth: 160,
        rectHeight: 36,
        lumaValue: 255,
        mode: "global",
      }).flags,
    ).toBe(100);
    expect(
      runSyntheticProbeRow({
        seed: 606,
        trials: 100,
        rectWidth: 160,
        rectHeight: 36,
        lumaValue: 255,
        mode: "tiled",
      }).flags,
    ).toBe(100);

    // 7. Unrelated 80x16 animation: 100/100 without region scope, 0/100 outside permittedRegion
    expect(
      runSyntheticProbeRow({
        seed: 707,
        trials: 100,
        rectWidth: 80,
        rectHeight: 16,
        lumaValue: 255,
        mode: "tiled",
      }).flags,
    ).toBe(100);
    expect(
      runSyntheticProbeRow({
        seed: 707,
        trials: 100,
        rectWidth: 80,
        rectHeight: 16,
        lumaValue: 255,
        mode: "tiled",
        permittedRegion: { x: 0, y: 0, width: 160, height: 180, units: "pixels" },
        constrainToRect: { x: 180, y: 0, width: 140, height: 180 },
      }).flags,
    ).toBe(0);

    // 8. Astra overlay / avatar exclusion rects: 0/100 flags in BOTH pixel and normalized coords
    const astraOverlayPixel: VisualRect = { x: 200, y: 80, width: 120, height: 100 };
    const overlayPixelProbe = runSyntheticProbeRow({
      seed: 808,
      trials: 100,
      rectWidth: 80,
      rectHeight: 16,
      lumaValue: 255,
      mode: "tiled",
      excludeRects: [astraOverlayPixel],
      constrainToRect: { x: 200, y: 80, width: 120, height: 100 },
    });
    expect(overlayPixelProbe.flags).toBe(0);
    expect(overlayPixelProbe.excludedHits).toBe(100);

    const astraOverlayNormalized: VisualRect = {
      x: 200 / W,
      y: 80 / H,
      width: 120 / W,
      height: 100 / H,
    };
    const overlayNormProbe = runSyntheticProbeRow({
      seed: 909,
      trials: 100,
      rectWidth: 80,
      rectHeight: 16,
      lumaValue: 255,
      mode: "tiled",
      excludeRects: [astraOverlayNormalized],
      constrainToRect: { x: 200, y: 80, width: 120, height: 100 },
    });
    expect(overlayNormProbe.flags).toBe(0);
    expect(overlayNormProbe.excludedHits).toBe(100);

    // Simultaneous Astra overlay motion + real notification outside overlay still detects real notification
    const base = new Uint8Array(W * H);
    const combined = new Uint8Array(W * H);
    drawRectOnLuma(combined, W, H, 220, 100, 80, 60, 255); // inside excluded Astra overlay
    drawRectOnLuma(combined, W, H, 16, 15, 80, 16, 255); // real notification top-left
    const analysis = analyzeTiledFrameChange(base, combined, W, H, {
      excludeRects: [astraOverlayNormalized],
    });
    expect(analysis.changed).toBe(true);
    expect(analysis.excludedChangedPixels).toBe(80 * 60);
    expect(analysis.changedRegion).not.toBeNull();
    expect((analysis.changedRegion?.x ?? 999) + (analysis.changedRegion?.width ?? 0)).toBeLessThanOrEqual(
      112,
    );
    expect(resolveVisualRectToPixels(astraOverlayNormalized, W, H)).toEqual({
      x: 200,
      y: 80,
      width: 120,
      height: 100,
    });
  });

  it("enforces RAM-only zero frame persistence and zeroes buffers on eviction, clear, privacy trigger, and stop", async () => {
    const workDir = makeTempDir("astra-cowork-ram-");
    const watch = new VideoBufferWatch({
      maxFrames: 2,
      mode: "tiled",
      clearOnPrivate: true,
    });

    watch.pushFrame(makeSolidFrame(40, { atMs: 1000 }));
    const firstStoredRef = watch.recent()[0]?.luma;
    expect(firstStoredRef).toBeDefined();
    expect(firstStoredRef?.[0]).toBe(40);

    watch.pushFrame(makeSolidFrame(80, { atMs: 2000 }));
    const secondStoredRef = watch.recent()[1]?.luma;
    expect(secondStoredRef?.[0]).toBe(80);

    // Evicting frame 1 must zero its RAM buffer immediately.
    watch.pushFrame(makeSolidFrame(120, { atMs: 3000 }));
    expect(watch.size).toBe(2);
    expect(firstStoredRef?.every((b) => b === 0)).toBe(true);

    // Privacy trigger with clearOnPrivate must zero and discard ALL buffered RAM frames.
    const priv = watch.pushFrame(
      makeSolidFrame(255, { atMs: 4000, app: "keepassxc", title: "Vault.kdbx", isPrivate: true }),
    );
    expect(priv.droppedPrivate).toBe(true);
    expect(watch.size).toBe(0);
    expect(secondStoredRef?.every((b) => b === 0)).toBe(true);

    // Controller stopSession zeroes buffers and writes zero files into workDir.
    const sight = new Sight(join(workDir, "cache"), workDir);
    const controller = sight.createCoWorkingSession();
    controller.startSession({ scope: { apps: ["UnrealEditor"] } });
    await controller.evaluateFrame(makeSolidFrame(10, { atMs: 1000 }));
    expect(controller.getStatus().bufferedFrames).toBe(1);
    controller.stopSession("done");
    expect(controller.getStatus().bufferedFrames).toBe(0);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("enforces explicit start/stop, 1500ms default / 250ms min non-overlapping sampler, a11y-first & ResourceGovernor-gated cropped OCR with 0 VLM calls", async () => {
    const workDir = makeTempDir("astra-cowork-gov-");
    let rssBytes = 2 * GIB;
    const governor = new ResourceGovernor({
      hardwareProfile: {
        totalVramBytes: 16 * GIB,
        freeVramBytes: 12 * GIB,
        systemRamBytes: 16 * GIB,
        unifiedMemory: false,
        activeGameOrRender: false,
      } as never,
      rssBytes: () => rssBytes,
    });

    const vlmSpy = vi.fn(async () => "SHOULD NEVER BE CALLED");
    const sight = new Sight(join(workDir, "cache"), workDir, {
      resourceGovernor: governor,
      visionSidecar: {
        describeImage: vlmSpy,
        dispose: async () => undefined,
      } as never,
    });

    // Governor gate checks: automatic full_vlm, idle, inactive, game, lock, private all denied.
    expect(
      governor.evaluateCoWorkingVisionGate({
        requestedKind: "full_vlm",
        sessionActive: true,
        gameActive: false,
      }).allowed,
    ).toBe(false);
    expect(
      governor.evaluateCoWorkingVisionGate({
        requestedKind: "cropped_ocr",
        sessionActive: false,
        gameActive: false,
      }).allowed,
    ).toBe(false);
    expect(
      governor.evaluateCoWorkingVisionGate({
        requestedKind: "cropped_ocr",
        sessionActive: true,
        gameActive: false,
        idleDesktop: true,
      }).allowed,
    ).toBe(false);
    expect(
      governor.evaluateCoWorkingVisionGate({
        requestedKind: "accessibility_read",
        sessionActive: true,
        gameActive: true,
      }).allowed,
    ).toBe(false);
    expect(
      governor.evaluateCoWorkingVisionGate({
        requestedKind: "accessibility_read",
        sessionActive: true,
        gameActive: false,
        handsOffOrLocked: true,
      }).allowed,
    ).toBe(false);

    // Default interval is 1500ms; below-250ms clamps to 250ms.
    let clockMs = 100;
    const observations: CoWorkingObservation[] = [];
    const controller = sight.createCoWorkingSession({
      nowMs: () => {
        clockMs += 2.5;
        return clockMs;
      },
      getActiveWindowMeta: () => ({ app: "UnrealEditor", title: "HorizonGame" }),
      onObservation: (obs) => observations.push(obs),
    });
    expect(controller.getStatus().active).toBe(false);
    expect(controller.getStatus().intervalMs).toBe(DEFAULT_COWORK_INTERVAL_MS);

    let activeSamples = 0;
    let maxConcurrentSamples = 0;
    let sampleCount = 0;
    const statusMin = controller.startSession({
      intervalMs: 10, // must clamp to 250ms
      scope: { apps: ["UnrealEditor"] },
      sampleFrame: async () => {
        activeSamples += 1;
        maxConcurrentSamples = Math.max(maxConcurrentSamples, activeSamples);
        sampleCount += 1;
        await new Promise((r) => setTimeout(r, 310));
        activeSamples -= 1;
        return makeSolidFrame(0, { atMs: 1000 + sampleCount * 250 });
      },
    });
    expect(statusMin.intervalMs).toBe(MIN_COWORK_INTERVAL_MS);
    await new Promise((r) => setTimeout(r, 620));
    controller.stopSession("cadence-checked");
    expect(sampleCount).toBeGreaterThanOrEqual(1);
    expect(maxConcurrentSamples).toBe(1);

    // SentinelPlane admits tiled detector at strictly 0 VRAM.
    const sentinelSnap = governor.getSentinelPlaneSnapshot();
    const tiledSentinel = sentinelSnap.activeWorkloads.find(
      (w) => w.id === "sight-tiled-cowork-detector",
    );
    expect(tiledSentinel).toBeDefined();
    expect(sentinelSnap.vramBytesAllocated).toBe(0);
    expect(tiledSentinel?.vramBytes).toBe(0);

    // Event-first follow-up: prefers accessibility read before OCR; falls back to cropped OCR only when a11y is empty.
    let a11yText: string | null = "Build failed: Server target (GameMode.cpp:42)";
    const ocrCalls: Array<{ x: number; y: number; width: number; height: number } | null> = [];
    controller.startSession({
      scope: {
        apps: ["UnrealEditor"],
        excludeRects: [{ x: 240, y: 120, width: 80, height: 60 }],
      },
      readAccessibility: async () => (a11yText ? { text: a11yText, summary: a11yText } : null),
      readCroppedOcr: async ({ crop }) => {
        ocrCalls.push(crop);
        return { text: "LNK2019 unresolved external symbol ServerMain", engine: "onnx-cpu", ms: 4 };
      },
    });

    // Baseline frame
    await controller.evaluateFrame(makeSolidFrame(0, { atMs: 10_000 }));

    // Frame with motion strictly inside excluded Astra overlay -> 0 follow-ups, excludedOverlayHits++
    const overlayOnly = makeSolidFrame(0, { atMs: 11_500 });
    drawRectOnLuma(overlayOnly.luma, W, H, 245, 125, 70, 50, 255);
    const overlayRes = await controller.evaluateFrame(overlayOnly);
    expect(overlayRes.changed).toBe(false);
    expect(overlayRes.emitted).toBe(false);

    // Frame with real 80x16 notification -> triggers accessibility read first (NOT OCR, NOT VLM)
    const notif1 = makeSolidFrame(0, { atMs: 13_000 });
    drawRectOnLuma(notif1.luma, W, H, 16, 15, 80, 16, 255);
    const resA11y = await controller.evaluateFrame(notif1);
    expect(resA11y.emitted).toBe(true);
    expect(resA11y.observation?.followUpKind).toBe("accessibility_read");
    expect(resA11y.observation?.text).toContain("Server target");
    expect(ocrCalls).toHaveLength(0);

    // Frame with real notification when a11y returns null -> falls back to cropped OCR on exact changed region
    a11yText = null;
    const notif2 = makeSolidFrame(0, { atMs: 14_500 });
    drawRectOnLuma(notif2.luma, W, H, 32, 60, 80, 16, 255);
    const resOcr = await controller.evaluateFrame(notif2);
    expect(resOcr.emitted).toBe(true);
    expect(resOcr.observation?.followUpKind).toBe("cropped_ocr");
    expect(resOcr.observation?.text).toContain("ServerMain");
    expect(ocrCalls).toHaveLength(1);
    expect(ocrCalls[0]).not.toBeNull();
    expect((ocrCalls[0]?.width ?? W)).toBeLessThan(W); // cropped, never full-screen

    // Under CPU RAM cap pressure, ResourceGovernor denies cropped OCR cleanly.
    rssBytes = 9 * GIB; // exceeds 8 GiB cap on 16 GiB host
    const notif3 = makeSolidFrame(0, { atMs: 16_000 });
    drawRectOnLuma(notif3.luma, W, H, 16, 120, 80, 16, 255);
    const resDenied = await controller.evaluateFrame(notif3);
    expect(resDenied.emitted).toBe(false);
    expect(resDenied.suppressionReason).toBe("governor_denied");

    const telemetry = controller.getTelemetry();
    expect(telemetry.a11yFollowUps).toBe(1);
    expect(telemetry.ocrFollowUps).toBe(1);
    expect(telemetry.excludedOverlayHits).toBe(1);
    expect(telemetry.governorDenials).toBe(1);
    expect(telemetry.vlmCallsIssued).toBe(0);
    expect(telemetry.reactionLatencyMs.length).toBe(2);
    expect(telemetry.medianReactionLatencyMs).not.toBeNull();
    expect(telemetry.p95ReactionLatencyMs).not.toBeNull();
    expect(vlmSpy).not.toHaveBeenCalled();

    controller.stopSession("done");
  });

  it("enforces double privacy/safety gate both before capture AND when async results return mid-flight", async () => {
    const exclusionPolicy = new ExclusionPolicy({ apps: ["SecretTaxApp"] });
    let handsOff = false;
    let locked = false;
    let gameActive = false;
    let liveWindow: CoWorkingWindowMeta = { app: "UnrealEditor", title: "HorizonGame" };
    let sampleFrameCalls = 0;
    const emitted: CoWorkingObservation[] = [];

    const controller = new CoWorkingSessionController({
      exclusionPolicy,
      isHandsOff: () => handsOff,
      isLocked: () => locked,
      isProtectedGameActive: () => gameActive,
      getActiveWindowMeta: () => liveWindow,
      onObservation: (obs) => emitted.push(obs),
    });

    // Gate 1 (Pre-Capture): private window, custom ExclusionPolicy app, Hands-Off, and vault lock
    // MUST block BEFORE sampleFrame is ever called (0 captures!).
    controller.startSession({
      sampleFrame: async () => {
        sampleFrameCalls += 1;
        return makeSolidFrame(0);
      },
    });

    liveWindow = { app: "firefox", title: "Bank Account - Private Browsing" };
    expect((await controller.sampleOnce()).suppressionReason).toBe("private_window");
    liveWindow = { app: "SecretTaxApp", title: "2026 Taxes" };
    expect((await controller.sampleOnce()).suppressionReason).toBe("private_window");
    liveWindow = { app: "UnrealEditor", title: "HorizonGame" };
    handsOff = true;
    expect((await controller.sampleOnce()).suppressionReason).toBe("hands_off");
    handsOff = false;
    locked = true;
    expect((await controller.sampleOnce()).suppressionReason).toBe("vault_locked");
    locked = false;
    expect(sampleFrameCalls).toBe(0);
    expect(controller.getTelemetry().capturesSuppressedByPrivacy).toBe(4);
    controller.stopSession("gate1-done");

    // Gate 2 (Post-Async Return): mid-flight state changes during async a11y/OCR MUST discard late results!
    const scenarios: Array<{
      name: string;
      triggerMidFlight: () => void;
      reset: () => void;
      expectedReason: string;
    }> = [
      {
        name: "private window opens mid-flight",
        triggerMidFlight: () => {
          liveWindow = { app: "bitwarden", title: "Bitwarden Vault" };
        },
        reset: () => {
          liveWindow = { app: "UnrealEditor", title: "HorizonGame" };
        },
        expectedReason: "private_window",
      },
      {
        name: "Hands-Off activates mid-flight",
        triggerMidFlight: () => {
          handsOff = true;
        },
        reset: () => {
          handsOff = false;
        },
        expectedReason: "hands_off",
      },
      {
        name: "vault locks mid-flight",
        triggerMidFlight: () => {
          locked = true;
        },
        reset: () => {
          locked = false;
        },
        expectedReason: "vault_locked",
      },
      {
        name: "protected Game Mode activates mid-flight",
        triggerMidFlight: () => {
          gameActive = true;
        },
        reset: () => {
          gameActive = false;
        },
        expectedReason: "protected_game_mode",
      },
    ];

    for (const scenario of scenarios) {
      let releaseFollowUp!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseFollowUp = resolve;
      });
      emitted.length = 0;

      controller.startSession({
        scope: { apps: ["UnrealEditor"] },
        readAccessibility: async () => {
          await gatePromise;
          return { text: "Stale result that must never escape" };
        },
      });
      await controller.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
      const changedFrame = makeSolidFrame(0, { atMs: 2500 });
      drawRectOnLuma(changedFrame.luma, W, H, 16, 15, 80, 16, 255);

      const pendingEval = controller.evaluateFrame(changedFrame);
      // Wait a microtask so readAccessibility is in-flight, then flip state!
      await new Promise((r) => setTimeout(r, 10));
      scenario.triggerMidFlight();
      releaseFollowUp();

      const outcome = await pendingEval;
      expect(outcome.emitted, scenario.name).toBe(false);
      expect(outcome.discardedMidFlight, scenario.name).toBe(true);
      expect(outcome.suppressionReason, scenario.name).toBe(scenario.expectedReason);
      expect(emitted, scenario.name).toHaveLength(0);
      expect(controller.getTelemetry().lateResultsDiscarded, scenario.name).toBe(1);
      expect(controller.getStatus().bufferedFrames, scenario.name).toBe(0);

      controller.stopSession("next");
      scenario.reset();
    }

    // Mid-flight stopSession() during async cropped OCR must also discard late OCR result
    let releaseOcr!: () => void;
    const ocrGate = new Promise<void>((resolve) => {
      releaseOcr = resolve;
    });
    emitted.length = 0;
    controller.startSession({
      scope: { apps: ["UnrealEditor"] },
      readCroppedOcr: async () => {
        await ocrGate;
        return { text: "Late OCR result after session stop" };
      },
    });
    await controller.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
    const changedOcrFrame = makeSolidFrame(0, { atMs: 2500 });
    drawRectOnLuma(changedOcrFrame.luma, W, H, 16, 15, 80, 16, 255);
    const pendingOcr = controller.evaluateFrame(changedOcrFrame);
    await new Promise((r) => setTimeout(r, 10));
    controller.stopSession("user-stopped-mid-flight");
    releaseOcr();
    const ocrOutcome = await pendingOcr;
    expect(ocrOutcome.emitted).toBe(false);
    expect(ocrOutcome.discardedMidFlight).toBe(true);
    expect(ocrOutcome.suppressionReason).toBe("session_superseded");
    expect(emitted).toHaveLength(0);
  });

  it("suspends surface capture completely during protected Game Mode (0 captures / 0 VLM) while yielding to permitted external build events", async () => {
    const guard = new AntiCheatBoundaryGuard();
    let sampleFrameCalls = 0;
    const emitted: CoWorkingObservation[] = [];

    const controller = new CoWorkingSessionController({
      antiCheatGuard: guard,
      onObservation: (obs) => emitted.push(obs),
    });

    controller.startSession({
      scope: { apps: ["UnrealEditor"] },
      sampleFrame: async () => {
        sampleFrameCalls += 1;
        return makeSolidFrame(200, { app: "Valorant", title: "VALORANT" });
      },
    });

    // Activate protected game via AntiCheatBoundaryGuard
    guard.enterGame("Valorant", { fullscreen: true });
    const sampleRes = await controller.sampleOnce();
    expect(sampleRes.captured).toBe(false);
    expect(sampleRes.suppressionReason).toBe("protected_game_mode");
    expect(sampleFrameCalls).toBe(0);

    // Direct frame evaluation during protected game is also suppressed with 0 emissions
    const directRes = await controller.evaluateFrame(makeSolidFrame(255, { app: "UnrealEditor" }));
    expect(directRes.emitted).toBe(false);
    expect(directRes.suppressionReason).toBe("protected_game_mode");

    // Permitted external event stream (build logs) continues uninterrupted during Game Mode!
    const buildEv = controller.pushExternalEvent({
      kind: "build_log",
      source: "unreal-ubt",
      app: "UnrealBuildTool",
      title: "Server target",
      summary: "Server build failed at Source/Server/MatchSession.cpp:142",
    });
    expect(buildEv.accepted).toBe(true);
    expect(buildEv.observation?.followUpKind).toBe("external_event");
    expect(emitted).toHaveLength(1);

    // Private external event is still rejected by ExclusionPolicy even in Game Mode.
    const secretEv = controller.pushExternalEvent({
      kind: "app_event",
      source: "fs",
      path: "/home/tester/.ssh/id_ed25519",
      summary: "Private key modified",
    });
    expect(secretEv.accepted).toBe(false);
    expect(secretEv.suppressionReason).toBe("private_window");

    const tel = controller.getTelemetry();
    expect(tel.surfaceCaptureSuspendedForGame).toBe(true);
    expect(tel.capturesSuppressedByGameMode).toBe(2);
    expect(tel.capturesSuppressedByPrivacy).toBe(1);
    expect(tel.externalEventsProcessed).toBe(1);
    expect(tel.vlmCallsIssued).toBe(0);
    expect(sampleFrameCalls).toBe(0);

    guard.exitGame();
    controller.stopSession("done");
  });

  it("wires sight.cowork.* daemon RPC handlers cleanly with fail-closed Hands-Off & vault lock enforcement", async () => {
    const dir = makeTempDir("astra-cowork-rpc-");
    const config = new ConfigStore(join(dir, "config.json"));
    const governor = new ResourceGovernor();
    const guard = new AntiCheatBoundaryGuard();
    const sight = new Sight(join(dir, "cache"), join(dir, "work"), {
      resourceGovernor: governor,
    });
    let locked = false;

    const handlers = createSightCoworkHandlers({
      config,
      getReach: () =>
        ({
          handsServices: {
            sight,
            antiCheatGuard: guard,
          },
        }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => locked,
    });

    const rpcCtx = { emitEvent: () => undefined };

    // Idle status creates zero timers / zero captures
    const idleStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as {
      available: boolean;
      status: { active: boolean };
    };
    expect(idleStatus.available).toBe(true);
    expect(idleStatus.status.active).toBe(false);

    // Fail-closed under Hands-Off and vault lock
    await config.update({ handsOff: true });
    await expect(handlers["sight.cowork.start"]?.({}, rpcCtx)).rejects.toThrow(/Hands off/i);
    await config.update({ handsOff: false });
    locked = true;
    await expect(handlers["sight.cowork.start"]?.({}, rpcCtx)).rejects.toThrow(/locked/i);
    locked = false;

    // Start explicit co-working session with Astra overlay exclusion rect
    const started = (await handlers["sight.cowork.start"]?.(
      {
        intervalMs: 100, // clamped to 250ms
        scope: {
          apps: ["UnrealEditor"],
          excludeRects: [{ x: 220, y: 100, width: 100, height: 80 }],
        },
      },
      rpcCtx,
    )) as { ok: boolean; status: { active: boolean; intervalMs: number } };
    expect(started.ok).toBe(true);
    expect(started.status.active).toBe(true);
    expect(started.status.intervalMs).toBe(250);

    // Push baseline frame
    const baselineB64 = Buffer.from(new Uint8Array(W * H)).toString("base64");
    await handlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        title: "HorizonGame",
        lumaBase64: baselineB64,
      },
      rpcCtx,
    );

    // Push motion strictly inside excluded Astra overlay -> 0 alerts, excludedOverlayHits=1
    const overlayFrame = new Uint8Array(W * H);
    drawRectOnLuma(overlayFrame, W, H, 230, 110, 80, 50, 255);
    const overlayPush = (await handlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        title: "HorizonGame",
        lumaBase64: Buffer.from(overlayFrame).toString("base64"),
      },
      rpcCtx,
    )) as { outcome: { changed: boolean; emitted: boolean }; telemetry: { excludedOverlayHits: number } };
    expect(overlayPush.outcome.changed).toBe(false);
    expect(overlayPush.outcome.emitted).toBe(false);
    expect(overlayPush.telemetry.excludedOverlayHits).toBe(1);

    // Push real notification outside overlay -> emitted with reaction latency telemetry
    const notifFrame = new Uint8Array(W * H);
    drawRectOnLuma(notifFrame, W, H, 16, 15, 80, 16, 255);
    const notifPush = (await handlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        title: "HorizonGame",
        lumaBase64: Buffer.from(notifFrame).toString("base64"),
      },
      rpcCtx,
    )) as {
      outcome: { changed: boolean; emitted: boolean };
      telemetry: { observationsEmitted: number; vlmCallsIssued: number; reactionLatencyMs: number[] };
    };
    expect(notifPush.outcome.changed).toBe(true);
    expect(notifPush.outcome.emitted).toBe(true);
    expect(notifPush.telemetry.observationsEmitted).toBe(1);
    expect(notifPush.telemetry.vlmCallsIssued).toBe(0);
    expect(notifPush.telemetry.reactionLatencyMs).toHaveLength(1);

    // Stop cleanly
    const stopped = (await handlers["sight.cowork.stop"]?.({ reason: "test-done" }, rpcCtx)) as {
      ok: boolean;
      status: { active: boolean; bufferedFrames: number };
    };
    expect(stopped.ok).toBe(true);
    expect(stopped.status.active).toBe(false);
    expect(stopped.status.bufferedFrames).toBe(0);
  });

  it("hardens mid-flight stopSession races, locked status & externalEvent/control secret redaction, RPC caps, empty/resized fail-closed frames, and watchSkip parity", async () => {
    // 1. Mid-flight stopSession() while getActiveWindowMeta is awaiting (at-capture AND post-async)
    //    must never throw null-buffer TypeError or emit sessionId: null, and concurrent in-flight
    //    aborts must ALL be aborted without clobbering each other.
    let releaseMetaGate!: () => void;
    let holdMeta = false;
    const emitted: CoWorkingObservation[] = [];
    const seenSignals: AbortSignal[] = [];

    const controller = new CoWorkingSessionController({
      getActiveWindowMeta: async () => {
        if (holdMeta) {
          await new Promise<void>((resolve) => {
            releaseMetaGate = resolve;
          });
        }
        return { app: "UnrealEditor", title: "HorizonGame" };
      },
      onObservation: (obs) => emitted.push(obs),
    });

    // Case 1a: stopSession() while atCaptureGate awaits getActiveWindowMeta
    controller.startSession({
      maxFrames: 999, // must clamp to MAX_COWORK_RING_FRAMES (60)
      scope: { apps: ["UnrealEditor"] },
    });
    holdMeta = true;
    const pendingAtCapture = controller.evaluateFrame(makeSolidFrame(10, { atMs: 1000 }));
    await new Promise((r) => setTimeout(r, 10));
    controller.stopSession("stop-during-at-capture-meta");
    releaseMetaGate();
    const resAtCapture = await pendingAtCapture;
    expect(resAtCapture.emitted).toBe(false);
    expect(resAtCapture.discardedMidFlight).toBe(true);
    expect(resAtCapture.suppressionReason).toBe("session_superseded");
    expect(emitted).toHaveLength(0);

    // Case 1b: stopSession() while postA11yGate awaits getActiveWindowMeta
    holdMeta = false;
    controller.startSession({
      scope: { apps: ["UnrealEditor"] },
      readAccessibility: async ({ signal }) => {
        seenSignals.push(signal);
        holdMeta = true;
        return { text: "Server build failed" };
      },
    });
    await controller.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
    const changed = makeSolidFrame(0, { atMs: 2500 });
    drawRectOnLuma(changed.luma, W, H, 16, 15, 80, 16, 255);
    const pendingPostA11y = controller.evaluateFrame(changed);
    await new Promise((r) => setTimeout(r, 10));
    controller.stopSession("stop-during-post-a11y-meta");
    releaseMetaGate();
    const resPostA11y = await pendingPostA11y;
    expect(resPostA11y.emitted).toBe(false);
    expect(resPostA11y.discardedMidFlight).toBe(true);
    expect(resPostA11y.suppressionReason).toBe("session_superseded");
    expect(emitted).toHaveLength(0);

    // Case 1c: concurrent sampleOnce() + evaluateFrame() both get aborted on stopSession()
    holdMeta = false;
    seenSignals.length = 0;
    let releaseSample!: () => void;
    let releaseEval!: () => void;
    controller.startSession({
      scope: { apps: ["UnrealEditor"] },
      sampleFrame: async (signal) => {
        seenSignals.push(signal);
        await new Promise<void>((resolve) => {
          releaseSample = resolve;
        });
        return makeSolidFrame(0, { atMs: 3000 });
      },
      readAccessibility: async ({ signal }) => {
        seenSignals.push(signal);
        await new Promise<void>((resolve) => {
          releaseEval = resolve;
        });
        return { text: "late" };
      },
    });
    await controller.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
    const samplePending = controller.sampleOnce();
    const evalPending = controller.evaluateFrame(changed);
    await new Promise((r) => setTimeout(r, 15));
    expect(seenSignals.length).toBe(2);
    controller.stopSession("abort-both");
    expect(seenSignals[0]?.aborted).toBe(true);
    expect(seenSignals[1]?.aborted).toBe(true);
    releaseSample();
    releaseEval();
    await Promise.all([samplePending, evalPending]);

    // Verify maxFrames cap (<= 60)
    const capWatch = new VideoBufferWatch({ maxFrames: MAX_COWORK_RING_FRAMES, mode: "tiled" });
    expect(MAX_COWORK_RING_FRAMES).toBe(60);
    capWatch.clear();

    // 2. Empty 0x0, mismatched-length, and resized frames fail closed (never bypass excludeRects)
    const emptyAnalysis = analyzeTiledFrameChange(new Uint8Array(0), new Uint8Array(0), 0, 0);
    expect(emptyAnalysis.changed).toBe(false);
    expect(emptyAnalysis.maxTileChange).toBe(0);
    expect(emptyAnalysis.globalChange).toBe(0);

    const mismatchAnalysis = analyzeTiledFrameChange(
      new Uint8Array(10).fill(0),
      new Uint8Array(10).fill(255),
      320,
      180,
    );
    expect(mismatchAnalysis.changed).toBe(false);
    expect(mismatchAnalysis.maxTileChange).toBe(0);

    const tiledWatch = new VideoBufferWatch({
      maxFrames: 4,
      mode: "tiled",
      tiled: { excludeRects: [{ x: 0, y: 0, width: 1, height: 1, units: "normalized" }] },
    });
    expect(
      tiledWatch.pushFrame({
        atMs: 1000,
        width: 0,
        height: 0,
        luma: new Uint8Array(0),
        app: "UnrealEditor",
        title: "Empty",
      }),
    ).toEqual({ buffered: false, droppedPrivate: false, changed: false, changeScore: 0 });
    tiledWatch.pushFrame(makeSolidFrame(0, { atMs: 1000, width: 320, height: 180 }));
    // Dimension resize must reset baseline fail-closed instead of returning changed: true!
    const resized = tiledWatch.pushFrame(makeSolidFrame(255, { atMs: 2000, width: 160, height: 90 }));
    expect(resized.buffered).toBe(true);
    expect(resized.changed).toBe(false);
    expect(resized.changeScore).toBe(0);
    expect(tiledWatch.size).toBe(1);
    tiledWatch.clear();

    // 3. pushExternalEvent honors watchSkip (`skipApps`) parity
    const skipController = new CoWorkingSessionController({
      skipApps: () => ["MyPrivateLedgerApp"],
    });
    skipController.startSession();
    const skippedEv = skipController.pushExternalEvent({
      kind: "app_event",
      source: "desktop",
      app: "MyPrivateLedgerApp",
      summary: "Balance updated",
    });
    expect(skippedEv.accepted).toBe(false);
    expect(skippedEv.suppressionReason).toBe("private_window");
    skipController.stopSession("done");

    // 4. RPC handler secret redaction on externalEvent + controls, locked status purge, & DoS caps
    const dir = makeTempDir("astra-cowork-hardening-");
    const config = new ConfigStore(join(dir, "config.json"));
    const sight = new Sight(join(dir, "cache"), join(dir, "work"));
    let locked = false;
    const fakeSecret = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
    const rpcCtx = { emitEvent: () => undefined };

    const handlers = createSightCoworkHandlers({
      config,
      getReach: () =>
        ({
          handsServices: {
            sight,
            hands: {
              controls: async () => ({
                window: "UnrealEditor",
                controls: [
                  {
                    n: 1,
                    kind: "textbox",
                    name: `API Key ${fakeSecret}`,
                    value: `Bearer ${fakeSecret}`,
                  },
                ],
                more: 0,
                text: [`Output token ${fakeSecret}`],
              }),
            },
          },
        }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => locked,
    });

    await handlers["sight.cowork.start"]?.({ pid: 4242, scope: { apps: ["UnrealEditor"] } }, rpcCtx);

    // Oversized lumaBase64 rejected BEFORE Buffer allocation
    await expect(
      handlers["sight.cowork.pushFrame"]?.(
        {
          width: 16,
          height: 15,
          app: "UnrealEditor",
          title: "Log",
          lumaBase64: "A".repeat(20_000),
        },
        rpcCtx,
      ),
    ).rejects.toThrow(/Oversized lumaBase64/i);

    // >64 excludeRects rejected fail-closed
    await expect(
      handlers["sight.cowork.setExcludeRects"]?.(
        {
          excludeRects: Array.from({ length: 65 }, (_, i) => ({
            x: i,
            y: 0,
            width: 1,
            height: 1,
            units: "pixels",
          })),
        },
        rpcCtx,
      ),
    ).rejects.toThrow(/Too many exclusion rectangles/i);

    // Secret in externalEvent summary/title/url/path must be scrubbed from observation & externalEvent
    const extRes = (await handlers["sight.cowork.pushExternalEvent"]?.(
      {
        kind: "build_log",
        source: "ubt",
        app: "UnrealBuildTool",
        title: `Build ${fakeSecret}`,
        url: `https://ci.local/logs?token=${fakeSecret}`,
        path: `/ws/build-${fakeSecret}.log`,
        summary: `Upload failed with key ${fakeSecret}`,
      },
      rpcCtx,
    )) as {
      ok: boolean;
      observation?: CoWorkingObservation;
    };
    expect(extRes.ok).toBe(true);
    expect(JSON.stringify(extRes.observation)).not.toContain(fakeSecret);

    // Secret in accessibility controls (name & value) must also be scrubbed
    await handlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        title: "HorizonGame",
        lumaBase64: Buffer.from(new Uint8Array(W * H)).toString("base64"),
      },
      rpcCtx,
    );
    const notif = new Uint8Array(W * H);
    drawRectOnLuma(notif, W, H, 16, 15, 80, 16, 255);
    const ctrlRes = (await handlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        title: "HorizonGame",
        lumaBase64: Buffer.from(notif).toString("base64"),
      },
      rpcCtx,
    )) as { outcome: { observation?: CoWorkingObservation } };
    expect(ctrlRes.outcome.observation?.controls?.length).toBe(1);
    expect(JSON.stringify(ctrlRes.outcome.observation)).not.toContain(fakeSecret);

    // While unlocked, recentObservations is populated; once locked or Hands-Off, status returns [] and purges cache!
    const unlockedStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as {
      recentObservations: CoWorkingObservation[];
    };
    expect(unlockedStatus.recentObservations.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(unlockedStatus.recentObservations)).not.toContain(fakeSecret);

    locked = true;
    const lockedStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as {
      recentObservations: CoWorkingObservation[];
      status: { bufferedFrames: number };
    };
    expect(lockedStatus.recentObservations).toEqual([]);
    expect(lockedStatus.status.bufferedFrames).toBe(0);

    // Unlocking afterward does not resurrect purged observations
    locked = false;
    const postUnlockStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as {
      recentObservations: CoWorkingObservation[];
    };
    expect(postUnlockStatus.recentObservations).toEqual([]);

    await handlers["sight.cowork.stop"]?.({}, rpcCtx);
  });

  it("P1-2: wires real production frame capture into sight.cowork.start (frameSamplerConfigured, timerRunning, framesCaptured > 0, zero disk leaks, Game Mode = 0, headless captureUnavailableReason)", async () => {
    const dir = makeTempDir("astra-cowork-prod-capture-");
    const workDir = join(dir, "work");
    const config = new ConfigStore(join(dir, "config.json"));
    const guard = new AntiCheatBoundaryGuard();
    const { loadSharp } = await import("../src/core/lazySharp.ts");
    const sharp = await loadSharp();

    // Real PlatformAdapter writing actual PNG frames to outPath (320x180 RGB -> Sight converts to 320x180 luma & zeroes intermediates)
    let captureCount = 0;
    const pngBase = await sharp({
      create: { width: 640, height: 360, channels: 3, background: { r: 20, g: 20, b: 20 } },
    })
      .png()
      .toBuffer();
    const pngChanged = await sharp({
      create: { width: 640, height: 360, channels: 3, background: { r: 20, g: 20, b: 20 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 160, height: 40, channels: 3, background: { r: 250, g: 250, b: 250 } },
          })
            .png()
            .toBuffer(),
          left: 32,
          top: 30,
        },
      ])
      .png()
      .toBuffer();

    const { writeFile } = await import("node:fs/promises");
    const fakeAdapter = {
      platform: "linux" as const,
      windowManager: {
        layout: async () => ({
          width: 640,
          height: 360,
          windows: [
            {
              id: "w-ue",
              app: "UnrealEditor",
              title: "HorizonGame - Unreal Editor",
              active: true,
              minimized: false,
              x: 0,
              y: 0,
              width: 640,
              height: 360,
            },
          ],
        }),
        windowAt: async () => null,
        act: async () => false,
        lockScreen: async () => undefined,
      },
      screenCapture: {
        captureScreen: async (outPath: string) => {
          captureCount += 1;
          await writeFile(outPath, captureCount >= 2 ? pngChanged : pngBase);
        },
        captureWindow: async (_win: unknown, outPath: string) => {
          captureCount += 1;
          await writeFile(outPath, pngBase);
        },
      },
    };

    const sight = new Sight(join(dir, "cache"), workDir, {
      adapter: fakeAdapter as never,
    });
    const handlers = createSightCoworkHandlers({
      config,
      getReach: () => ({ handsServices: { sight, antiCheatGuard: guard } }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => false,
    });
    const rpcCtx = { emitEvent: () => undefined };

    // Exact audit repro: sight.cowork.start({ intervalMs: 250 }) -> after 600ms captures real frames!
    const started = (await handlers["sight.cowork.start"]?.({ intervalMs: 250 }, rpcCtx)) as {
      ok: boolean;
      status: {
        active: boolean;
        frameSamplerConfigured: boolean;
        timerRunning: boolean;
        framesCaptured: number;
        captureUnavailableReason: string | null;
      };
    };
    expect(started.ok).toBe(true);
    expect(started.status.active).toBe(true);
    expect(started.status.frameSamplerConfigured).toBe(true);
    expect(started.status.timerRunning).toBe(true);
    expect(started.status.captureUnavailableReason).toBeNull();

    type CoworkStatusReply = {
      status: {
        active: boolean;
        frameSamplerConfigured: boolean;
        timerRunning: boolean;
        framesCaptured: number;
        captureUnavailableReason: string | null;
      };
      telemetry: {
        framesCaptured: number;
        framesEvaluated: number;
        visualChangesFlagged: number;
        capturesSuppressedByGameMode: number;
        vlmCallsIssued: number;
      };
    };

    let liveStatus!: CoworkStatusReply;
    await vi.waitFor(
      async () => {
        liveStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as CoworkStatusReply;
        expect(liveStatus.status.framesCaptured).toBeGreaterThanOrEqual(2);
        expect(liveStatus.telemetry.visualChangesFlagged).toBeGreaterThanOrEqual(1);
      },
      { timeout: 4_000, interval: 50 },
    );
    expect(liveStatus.status.active).toBe(true);
    expect(liveStatus.status.frameSamplerConfigured).toBe(true);
    expect(liveStatus.status.timerRunning).toBe(true);
    expect(liveStatus.status.framesCaptured).toBeGreaterThan(0);
    expect(liveStatus.status.captureUnavailableReason).toBeNull();
    expect(liveStatus.telemetry.framesCaptured).toBeGreaterThan(0);
    expect(liveStatus.telemetry.framesEvaluated).toBeGreaterThan(0);
    expect(liveStatus.telemetry.visualChangesFlagged).toBeGreaterThanOrEqual(1);
    expect(liveStatus.telemetry.vlmCallsIssued).toBe(0);

    // Protected Game Mode must immediately suspend surface capture (0 new captures!).
    guard.enterGame("Valorant", { fullscreen: true });
    // Allow any capture call already mid-flight before enterGame() to finish, then verify 0 new captures across live timer ticks.
    await new Promise((r) => setTimeout(r, 30));
    const capturesBeforeGame = captureCount;
    await vi.waitFor(
      async () => {
        const gmStatus = (await handlers["sight.cowork.status"]?.({}, rpcCtx)) as CoworkStatusReply;
        expect(gmStatus.telemetry.capturesSuppressedByGameMode).toBeGreaterThanOrEqual(1);
      },
      { timeout: 4_000, interval: 50 },
    );
    expect(captureCount).toBe(capturesBeforeGame);
    guard.exitGame();

    await handlers["sight.cowork.stop"]?.({ reason: "prod-capture-done" }, rpcCtx);
    // Transient capture files must be deleted unconditionally (zero persisted frames!).
    expect(readdirSync(workDir)).toEqual([]);

    // Truly headless / unavailable capture backend reports explicit captureUnavailableReason cleanly.
    const headlessSight = new Sight(join(dir, "cache2"), join(dir, "work2"), {
      adapter: {
        ...fakeAdapter,
        screenCapture: {
          captureScreen: async () => {
            throw new Error("Headless session: no X11/Wayland display available");
          },
          captureWindow: async () => {
            throw new Error("Headless session: no X11/Wayland display available");
          },
        },
      } as never,
    });
    const headlessHandlers = createSightCoworkHandlers({
      config,
      getReach: () => ({ handsServices: { sight: headlessSight, antiCheatGuard: guard } }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => false,
    });
    const hStart = (await headlessHandlers["sight.cowork.start"]?.({ intervalMs: 250 }, rpcCtx)) as {
      status: { frameSamplerConfigured: boolean; timerRunning: boolean };
    };
    expect(hStart.status.frameSamplerConfigured).toBe(true);
    expect(hStart.status.timerRunning).toBe(true);
    let hStatus!: {
      status: { framesCaptured: number; captureUnavailableReason: string | null };
    };
    await vi.waitFor(
      async () => {
        hStatus = (await headlessHandlers["sight.cowork.status"]?.({}, rpcCtx)) as {
          status: { framesCaptured: number; captureUnavailableReason: string | null };
        };
        expect(typeof hStatus.status.captureUnavailableReason).toBe("string");
        expect(hStatus.status.captureUnavailableReason).toMatch(/Headless session/i);
      },
      { timeout: 4_000, interval: 50 },
    );
    expect(hStatus.status.framesCaptured).toBe(0);
    await headlessHandlers["sight.cowork.stop"]?.({}, rpcCtx);
  });

  it("P1-2: suppresses repetitive irrelevant periodic animation in the same tile region when A11y/OCR shows no new text while keeping 40x10 and 80x16 notifications at 100/100", async () => {
    const emitted: CoWorkingObservation[] = [];
    let currentA11yText = "Idle status bar";

    const controller = new CoWorkingSessionController({
      onObservation: (obs) => emitted.push(obs),
    });

    controller.startSession({
      scope: { apps: ["UnrealEditor"] },
      readAccessibility: async () => ({ text: currentA11yText, summary: currentA11yText }),
    });

    // Baseline frame
    await controller.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));

    // Simulate a periodic high-frequency spinner/marquee oscillating in the EXACT same 80x16 region
    // across 6 consecutive ticks while A11y confirms NO new notification/status text appeared.
    const animOutcomes = [];
    for (let tick = 1; tick <= 6; tick += 1) {
      const f = makeSolidFrame(0, { atMs: 1000 + tick * 250 });
      drawRectOnLuma(f.luma, W, H, 16, 15, 80, 16, tick % 2 === 1 ? 255 : 40);
      animOutcomes.push(await controller.evaluateFrame(f));
    }
    // Tick 1 establishes initial text; ticks 2..6 are ALL suppressed as irrelevant_periodic_animation!
    expect(animOutcomes[0]?.emitted).toBe(true);
    for (let i = 1; i < animOutcomes.length; i += 1) {
      expect(animOutcomes[i]?.emitted).toBe(false);
      expect(animOutcomes[i]?.suppressed).toBe(true);
      expect(animOutcomes[i]?.suppressionReason).toBe("irrelevant_periodic_animation");
    }
    expect(controller.getTelemetry().periodicMotionSuppressed).toBe(5);

    // When NEW notification/status text actually arrives in the same region, it is NOT suppressed!
    currentA11yText = "Server build failed: MatchSession.cpp:142";
    const newTextFrame = makeSolidFrame(0, { atMs: 3000 });
    drawRectOnLuma(newTextFrame.luma, W, H, 16, 15, 80, 16, 255);
    const newTextRes = await controller.evaluateFrame(newTextFrame);
    expect(newTextRes.emitted).toBe(true);
    expect(newTextRes.observation?.text).toContain("MatchSession.cpp:142");

    controller.stopSession("periodic-test-done");

    // Verify 40x10 and 80x16 real notifications remain 100/100 detected with contextual filter active!
    const rand = makeSeededRng(12345);
    let detected40x10 = 0;
    let detected80x16 = 0;
    for (let i = 0; i < 100; i += 1) {
      const c1 = new CoWorkingSessionController();
      c1.startSession({ scope: { apps: ["UnrealEditor"] } });
      await c1.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
      const f40 = makeSolidFrame(0, { atMs: 2500 });
      drawRectOnLuma(
        f40.luma,
        W,
        H,
        Math.floor(rand() * (W - 40)),
        Math.floor(rand() * (H - 10)),
        40,
        10,
        255,
      );
      if ((await c1.evaluateFrame(f40)).emitted) detected40x10 += 1;
      c1.stopSession("done");

      const c2 = new CoWorkingSessionController();
      c2.startSession({ scope: { apps: ["UnrealEditor"] } });
      await c2.evaluateFrame(makeSolidFrame(0, { atMs: 1000 }));
      const f80 = makeSolidFrame(0, { atMs: 2500 });
      drawRectOnLuma(
        f80.luma,
        W,
        H,
        Math.floor(rand() * (W - 80)),
        Math.floor(rand() * (H - 16)),
        80,
        16,
        255,
      );
      if ((await c2.evaluateFrame(f80)).emitted) detected80x16 += 1;
      c2.stopSession("done");
    }
    expect(detected40x10).toBe(100);
    expect(detected80x16).toBe(100);

    // Direct RAM-only RGBA conversion honoring permittedRegion masking
    const { convertFrameToCoWorkingLuma } = await import("../src/core/sight.ts");
    const rgba = Buffer.alloc(320 * 180 * 4, 255);
    const luma = await convertFrameToCoWorkingLuma(
      { rgba, width: 320, height: 180 },
      { permittedRegion: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 } },
    );
    expect(luma.length).toBe(320 * 180);
    expect(luma[0]).toBe(0); // outside permittedRegion -> masked to 0
    expect(luma[120 * 320 + 200]).toBeGreaterThan(240); // inside permittedRegion -> bright luma
    rgba.fill(0);
  });

  it("P0-2: enforces strict application-specific screen capture boundaries across all 4 Unreal Editor scenarios (fail-closed pre-capture on unknown app & pinned SharedAttention never overrides live OS foreground app)", async () => {
    const dir = makeTempDir("astra-cowork-p0-scope-");
    const workDir = join(dir, "work");
    const config = new ConfigStore(join(dir, "config.json"));
    const guard = new AntiCheatBoundaryGuard();
    const sharedAttention = new SharedAttention();
    const { loadSharp } = await import("../src/core/lazySharp.ts");
    const { writeFile } = await import("node:fs/promises");
    const sharp = await loadSharp();
    const samplePng = await sharp({
      create: { width: 320, height: 180, channels: 3, background: { r: 80, g: 120, b: 160 } },
    })
      .png()
      .toBuffer();

    let activeWindows: Array<{
      id: string;
      app: string;
      title: string;
      active: boolean;
      minimized: boolean;
      x: number;
      y: number;
      width: number;
      height: number;
    }> = [];
    let captureScreenCalls = 0;
    let onCaptureHook: (() => void) | null = null;

    const fakeAdapter = {
      platform: "linux" as const,
      windowManager: {
        layout: async () => ({
          width: 1920,
          height: 1080,
          windows: activeWindows,
        }),
        windowAt: async () => null,
        act: async () => false,
        lockScreen: async () => undefined,
      },
      screenCapture: {
        captureScreen: async (outPath: string) => {
          captureScreenCalls += 1;
          onCaptureHook?.();
          await writeFile(outPath, samplePng);
        },
        captureWindow: async (_win: unknown, outPath: string) => {
          captureScreenCalls += 1;
          onCaptureHook?.();
          await writeFile(outPath, samplePng);
        },
      },
    };

    const sight = new Sight(join(dir, "cache"), workDir, {
      adapter: fakeAdapter as never,
    });
    const handlers = createSightCoworkHandlers({
      config,
      getReach: () =>
        ({
          handsServices: {
            sight,
            adapter: fakeAdapter,
            antiCheatGuard: guard,
          },
        }) as never,
      getEngine: () => null,
      getSharedAttention: () => sharedAttention,
      isLocked: () => false,
    });
    const rpcCtx = { emitEvent: () => undefined };

    // Scenario 1: Restricted to "Unreal Editor" + Unreal Editor actually active -> CAPTURED!
    activeWindows = [
      {
        id: "w-ue",
        app: "UnrealEditor",
        title: "HorizonGame - Unreal Editor",
        active: true,
        minimized: false,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      },
    ];
    captureScreenCalls = 0;
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const ueOutcome = await sight.getCoWorkingController().sampleOnce();
    expect(ueOutcome.captured).toBe(true);
    expect(ueOutcome.suppressed).toBe(false);
    expect(captureScreenCalls).toBe(1);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(1);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(1);
    expect(sight.getCoWorkingTelemetry().capturesSuppressedByScope).toBe(0);
    await handlers["sight.cowork.stop"]?.({ reason: "s1-done" }, rpcCtx);

    // Scenario 2: Restricted to "Unreal Editor" + Calculator actually active -> SUPPRESSED PRE-CAPTURE!
    activeWindows = [
      {
        id: "w-calc",
        app: "Calculator",
        title: "Calculator",
        active: true,
        minimized: false,
        x: 0,
        y: 0,
        width: 400,
        height: 500,
      },
    ];
    captureScreenCalls = 0;
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const calcOutcome = await sight.getCoWorkingController().sampleOnce();
    expect(calcOutcome.captured).toBe(false);
    expect(calcOutcome.suppressed).toBe(true);
    expect(calcOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(captureScreenCalls).toBe(0);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(0);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(0);
    expect(sight.getCoWorkingTelemetry().capturesSuppressedByScope).toBe(1);
    await handlers["sight.cowork.stop"]?.({ reason: "s2-done" }, rpcCtx);

    // Scenario 3: Restricted to "Unreal Editor" + Foreground application UNKNOWN -> FAIL CLOSED PRE-CAPTURE!
    activeWindows = [];
    captureScreenCalls = 0;
    let unknownAllocations = 0;
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const unknownOutcome = await sight.getCoWorkingController().sampleOnce();
    expect(unknownOutcome.captured).toBe(false);
    expect(unknownOutcome.suppressed).toBe(true);
    expect(unknownOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(captureScreenCalls).toBe(0);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(0);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(0);
    expect(sight.getCoWorkingTelemetry().capturesSuppressedByScope).toBe(1);
    await handlers["sight.cowork.stop"]?.({ reason: "s3-done" }, rpcCtx);

    // Also verify direct CoWorkingSessionController with getActiveWindowMeta: () => null allocates 0 buffers!
    const unknownCtrl = new CoWorkingSessionController({
      getActiveWindowMeta: () => null,
    });
    unknownCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: async () => {
        unknownAllocations += 1;
        return makeSolidFrame(128, { app: "", title: "" });
      },
    });
    const directUnknown = await unknownCtrl.sampleOnce();
    expect(directUnknown.captured).toBe(false);
    expect(directUnknown.suppressed).toBe(true);
    expect(directUnknown.suppressionReason).toBe("outside_permitted_scope");
    expect(unknownAllocations).toBe(0);
    expect(unknownCtrl.getStatus().framesCaptured).toBe(0);
    expect(unknownCtrl.getStatus().bufferedFrames).toBe(0);
    expect(unknownCtrl.getTelemetry().capturesSuppressedByScope).toBe(1);
    unknownCtrl.stopSession("s3-direct-done");

    // Scenario 4: Unreal Editor PINNED in SharedAttention, Calculator ACTUALLY active on OS ->
    // authoritative live OS foreground app MUST win, suppressing Calculator PRE-CAPTURE!
    sharedAttention.observeActiveWindow({
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      windowId: "w-ue",
    });
    sharedAttention.pinTarget();
    sharedAttention.observeActiveWindow({
      app: "Calculator",
      title: "Calculator",
      windowId: "w-calc",
    });
    // Confirm SharedAttention.getState().current STILL reports pinned Unreal Editor!
    expect(sharedAttention.getState().current?.app).toBe("Unreal Editor");
    expect(sharedAttention.getState().current?.pinned).toBe(true);

    // Calculator is now actually active in the OS (even if SharedAttention stays pinned to Unreal Editor!)
    activeWindows = [
      {
        id: "w-calc",
        app: "Calculator",
        title: "Calculator",
        active: true,
        minimized: false,
        x: 0,
        y: 0,
        width: 400,
        height: 500,
      },
    ];
    captureScreenCalls = 0;
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const pinnedCalcOutcome = await sight.getCoWorkingController().sampleOnce();
    expect(pinnedCalcOutcome.captured).toBe(false);
    expect(pinnedCalcOutcome.suppressed).toBe(true);
    expect(pinnedCalcOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(captureScreenCalls).toBe(0);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(0);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(0);
    expect(sight.getCoWorkingTelemetry().capturesSuppressedByScope).toBe(1);
    await handlers["sight.cowork.stop"]?.({ reason: "s4-done" }, rpcCtx);

    // Scenario 5 (Double-check mid-capture switch): Unreal Editor active at pre-capture, then
    // switches to Calculator while captureScreen is in-flight -> discard & zero buffer in finally!
    activeWindows = [
      {
        id: "w-ue",
        app: "UnrealEditor",
        title: "HorizonGame - Unreal Editor",
        active: true,
        minimized: false,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      },
    ];
    onCaptureHook = () => {
      activeWindows = [
        {
          id: "w-calc",
          app: "Calculator",
          title: "Calculator",
          active: true,
          minimized: false,
          x: 0,
          y: 0,
          width: 400,
          height: 500,
        },
      ];
    };
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const midSwitchOutcome = await sight.getCoWorkingController().sampleOnce();
    onCaptureHook = null;
    expect(midSwitchOutcome.suppressed).toBe(true);
    expect(midSwitchOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(midSwitchOutcome.discardedMidFlight).toBe(true);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(0);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(0);
    expect(sight.getCoWorkingTelemetry().capturesSuppressedByScope).toBe(1);
    expect(sight.getCoWorkingTelemetry().lateResultsDiscarded).toBe(1);
    expect(sight.getCoWorkingTelemetry().discardedOutOfScopeCaptures).toBe(1);
    await handlers["sight.cowork.stop"]?.({ reason: "s5-done" }, rpcCtx);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("HP-2: enforces true window-specific half-desktop capture (wholeScreenRequests=0, windowScopedRequests>=1, exact rect) and aborts pre-capture app switches with 0 screenshots requested & 0 discarded", async () => {
    const dir = makeTempDir("astra-cowork-hp2-window-");
    const workDir = join(dir, "work");
    const config = new ConfigStore(join(dir, "config.json"));
    const guard = new AntiCheatBoundaryGuard();
    const { loadSharp } = await import("../src/core/lazySharp.ts");
    const { writeFile } = await import("node:fs/promises");
    const sharp = await loadSharp();
    const halfWindowPng = await sharp({
      create: { width: 960, height: 1080, channels: 3, background: { r: 40, g: 120, b: 200 } },
    })
      .png()
      .toBuffer();

    const halfDesktopUnreal = {
      id: "w-ue-half",
      pid: 4201,
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 960,
      height: 1080,
    };
    const rightHalfPrivateNotes = {
      id: "w-right-half",
      pid: 9902,
      app: "Obsidian",
      title: "Private Journal",
      active: false,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 960,
      y: 0,
      width: 960,
      height: 1080,
    };
    const calcWindow = {
      id: "w-calc",
      pid: 5100,
      app: "Calculator",
      title: "Calculator",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 960,
      y: 120,
      width: 400,
      height: 500,
    };

    let activeWindows = [halfDesktopUnreal, rightHalfPrivateNotes];
    let layoutCalls = 0;
    let switchAfterFirstLayout = false;
    let wholeScreenCalls = 0;
    let windowCaptureCalls = 0;
    const requestedWindowRects: Array<{
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
    }> = [];

    const fakeAdapter = {
      platform: "linux" as const,
      windowManager: {
        layout: async () => {
          layoutCalls += 1;
          const snapshot = activeWindows;
          if (switchAfterFirstLayout && layoutCalls === 1) {
            // Simulate user switching foreground app to Calculator IMMEDIATELY BEFORE capture runs!
            activeWindows = [calcWindow, { ...halfDesktopUnreal, active: false }];
          }
          return {
            width: 1920,
            height: 1080,
            windows: snapshot,
          };
        },
        windowAt: async () => null,
        act: async () => false,
        lockScreen: async () => undefined,
      },
      screenCapture: {
        captureScreen: async (outPath: string) => {
          wholeScreenCalls += 1;
          await writeFile(outPath, halfWindowPng);
        },
        captureWindow: async (
          win: { id: string; x: number; y: number; width: number; height: number },
          outPath: string,
        ) => {
          windowCaptureCalls += 1;
          requestedWindowRects.push({
            id: win.id,
            x: win.x,
            y: win.y,
            width: win.width,
            height: win.height,
          });
          await writeFile(outPath, halfWindowPng);
        },
      },
    };

    const sight = new Sight(join(dir, "cache"), workDir, {
      adapter: fakeAdapter as never,
    });
    const handlers = createSightCoworkHandlers({
      config,
      getReach: () =>
        ({
          handsServices: {
            sight,
            adapter: fakeAdapter,
            antiCheatGuard: guard,
          },
        }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => false,
    });
    const rpcCtx = { emitEvent: () => undefined };

    // 1. Permitted app occupies ONLY the left half ({ x: 0, y: 0, width: 960, height: 1080 } on 1920x1080).
    //    MUST issue strictly window-scoped capture for that exact half — ZERO whole-screen screenshots!
    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const halfOutcome = await sight.getCoWorkingController().sampleOnce();
    const halfTel = sight.getCoWorkingTelemetry();
    expect(halfOutcome.captured).toBe(true);
    expect(halfOutcome.suppressed).toBe(false);
    expect(wholeScreenCalls).toBe(0);
    expect(windowCaptureCalls).toBe(1);
    expect(halfTel.wholeScreenRequests).toBe(0);
    expect(halfTel.windowScopedRequests).toBe(1);
    expect(halfTel.screenshotsRequested).toBe(1);
    expect(halfTel.discardedOutOfScopeCaptures).toBe(0);
    expect(requestedWindowRects).toEqual([
      { id: "w-ue-half", x: 0, y: 0, width: 960, height: 1080 },
    ]);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(1);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(1);
    await handlers["sight.cowork.stop"]?.({ reason: "hp2-half-done" }, rpcCtx);

    // 2. App switch IMMEDIATELY BEFORE capture (between pre-gate & capture primitive):
    //    atomic pre-capture re-verification aborts BEFORE invoking OS capture -> 0 screenshots, 0 discarded, 0 buffered!
    activeWindows = [halfDesktopUnreal, rightHalfPrivateNotes];
    layoutCalls = 0;
    switchAfterFirstLayout = true;
    wholeScreenCalls = 0;
    windowCaptureCalls = 0;
    requestedWindowRects.length = 0;

    await handlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const switchOutcome = await sight.getCoWorkingController().sampleOnce();
    const switchTel = sight.getCoWorkingTelemetry();
    expect(switchOutcome.captured).toBe(false);
    expect(switchOutcome.suppressed).toBe(true);
    expect(switchOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(wholeScreenCalls).toBe(0);
    expect(windowCaptureCalls).toBe(0);
    expect(switchTel.wholeScreenRequests).toBe(0);
    expect(switchTel.windowScopedRequests).toBe(0);
    expect(switchTel.screenshotsRequested).toBe(0);
    expect(switchTel.discardedOutOfScopeCaptures).toBe(0);
    expect(switchTel.capturesSuppressedByScope).toBe(1);
    expect(sight.getCoWorkingStatus().framesCaptured).toBe(0);
    expect(sight.getCoWorkingStatus().bufferedFrames).toBe(0);
    await handlers["sight.cowork.stop"]?.({ reason: "hp2-switch-done" }, rpcCtx);
    switchAfterFirstLayout = false;

    // 3. Direct windowScopedCapture hook receives { expectedApp, expectedWindowId, expectedBounds, verifyStillForeground, signal }
    //    and aborts BEFORE taking a screenshot when foreground switches inside the capture source.
    let hookScreenshotsRequested = 0;
    let foregroundIsUnreal = true;
    let receivedTarget: {
      expectedApp: string;
      expectedWindowId?: string;
      expectedBounds?: { x: number; y: number; width: number; height: number };
    } | null = null;

    const hookSight = new Sight(join(dir, "cache-hook"), join(dir, "work-hook"), {
      windowScopedCapture: async (target) => {
        receivedTarget = {
          expectedApp: target.expectedApp,
          expectedWindowId: target.expectedWindowId,
          expectedBounds: target.expectedBounds,
        };
        // Foreground switches right before invoking the underlying screenshot command!
        foregroundIsUnreal = false;
        if (!(await target.verifyStillForeground())) {
          return null;
        }
        hookScreenshotsRequested += 1;
        return { png: halfWindowPng, app: "UnrealEditor", title: "HorizonGame" };
      },
    });
    const hookCtrl = hookSight.createCoWorkingSession({
      getActiveWindowMeta: () =>
        foregroundIsUnreal
          ? {
              app: "UnrealEditor",
              title: "HorizonGame - Unreal Editor",
              windowId: "w-ue-half",
              windowBounds: { x: 0, y: 0, width: 960, height: 1080 },
              desktopBounds: { width: 1920, height: 1080 },
            }
          : {
              app: "Calculator",
              title: "Calculator",
              windowId: "w-calc",
              windowBounds: { x: 960, y: 120, width: 400, height: 500 },
              desktopBounds: { width: 1920, height: 1080 },
            },
    });
    hookCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: hookSight.createProductionCoWorkingFrameSampler(),
    });
    const hookOutcome = await hookCtrl.sampleOnce();
    const hookTel = hookCtrl.getTelemetry();
    expect(receivedTarget).toEqual({
      expectedApp: "UnrealEditor",
      expectedWindowId: "w-ue-half",
      expectedBounds: { x: 0, y: 0, width: 960, height: 1080 },
    });
    expect(hookOutcome.captured).toBe(false);
    expect(hookOutcome.suppressed).toBe(true);
    expect(hookOutcome.suppressionReason).toBe("outside_permitted_scope");
    expect(hookScreenshotsRequested).toBe(0);
    expect(hookTel.screenshotsRequested).toBe(0);
    expect(hookTel.wholeScreenRequests).toBe(0);
    expect(hookTel.windowScopedRequests).toBe(0);
    expect(hookTel.discardedOutOfScopeCaptures).toBe(0);
    expect(hookCtrl.getStatus().bufferedFrames).toBe(0);
    hookCtrl.stopSession("hp2-hook-done");

    // 4. Cross-platform OS CLI window-scoped capture commands strictly bound to window bounds/ID (NEVER whole-screen!)
    const halfBounds = { x: 0, y: 0, width: 960, height: 1080 };
    const waylandCmds = buildWindowScopedCaptureCommands(
      { file: "/tmp/win.png", expectedWindowId: "0x1a00004", expectedBounds: halfBounds },
      "linux",
      { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" },
    );
    expect(waylandCmds[0]).toEqual({
      program: "grim",
      args: ["-g", "0,0 960x1080", "/tmp/win.png"],
    });
    expect(waylandCmds[1]).toEqual({
      program: "spectacle",
      args: ["-b", "-n", "-a", "-o", "/tmp/win.png"],
    });
    expect(waylandCmds[2]).toEqual({
      program: "import",
      args: ["-window", "0x1a00004", "/tmp/win.png"],
    });
    for (const cmd of waylandCmds) {
      expect(cmd.args).not.toContain("-f");
      expect(cmd.args).not.toContain("root");
    }

    const x11Cmds = buildWindowScopedCaptureCommands(
      { file: "/tmp/win.png", expectedWindowId: "0x1a00004", expectedBounds: halfBounds },
      "linux",
      { DISPLAY: ":0" },
    );
    expect(x11Cmds[0]).toEqual({ program: "import", args: ["-window", "0x1a00004", "/tmp/win.png"] });
    expect(x11Cmds[1]).toEqual({
      program: "ffmpeg",
      args: ["-y", "-f", "x11grab", "-video_size", "960x1080", "-i", ":0+0,0", "-frames:v", "1", "/tmp/win.png"],
    });
    expect(x11Cmds[2]).toEqual({
      program: "spectacle",
      args: ["-b", "-n", "-a", "-o", "/tmp/win.png"],
    });

    const macCmds = buildWindowScopedCaptureCommands(
      { file: "/tmp/win.png", expectedBounds: halfBounds },
      "darwin",
      {},
    );
    expect(macCmds).toEqual([
      { program: "screencapture", args: ["-x", "-t", "png", "-R", "0,0,960,1080", "/tmp/win.png"] },
    ]);

    const winHwndCmds = buildWindowScopedCaptureCommands(
      { file: "C:\\tmp\\win's.png", expectedWindowId: "123456", expectedBounds: halfBounds },
      "win32",
      { SystemRoot: "C:\\Windows" },
    );
    expect(winHwndCmds[0]?.program).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(winHwndCmds[0]?.args.join(" ")).toContain("PrintWindow");
    expect(winHwndCmds[0]?.args.join(" ")).toContain("FromBase64String");
    expect(winHwndCmds[0]?.args.join(" ")).not.toContain("VirtualScreen");
    expect(winHwndCmds[0]?.args.join(" ")).not.toContain("win's.png");

    const winRectCmds = buildWindowScopedCaptureCommands(
      { file: "C:\\tmp\\win.png", expectedBounds: halfBounds },
      "win32",
      { SystemRoot: "C:\\Windows" },
    );
    expect(winRectCmds[0]?.program).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(winRectCmds[0]?.args.join(" ")).toContain("CopyFromScreen(0, 0, 0, 0");
    expect(winRectCmds[0]?.args.join(" ")).toContain("Size(960, 1080)");
    expect(winRectCmds[0]?.args.join(" ")).not.toContain("VirtualScreen");

    // Refused/UNC SystemRoot fails closed without falling back to bare powershell.exe!
    expect(
      buildWindowScopedCaptureCommands(
        { file: "C:\\tmp\\win.png", expectedBounds: halfBounds },
        "win32",
        { SystemRoot: "\\\\evil-host\\share" },
      ),
    ).toEqual([]);

    // 5. Real production LinuxPlatformAdapter wired into Sight NEVER executes fullscreen `-f`!
    const linuxInvocations: Array<{ program: string; args: readonly string[] }> = [];
    const realLinuxAdapter = new LinuxPlatformAdapter({
      scriptDir: dir,
      handsScript: join(dir, "hands.py"),
      env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" },
      getDesktopLayout: async () => ({
        width: 1920,
        height: 1080,
        windows: [halfDesktopUnreal, rightHalfPrivateNotes],
      }),
      runner: async (program, args) => {
        linuxInvocations.push({ program, args });
        const dest = args.at(-1);
        if (dest) await writeFile(dest, halfWindowPng);
        return { stdout: "" };
      },
    });
    const linuxSight = new Sight(join(dir, "cache-linux"), join(dir, "work-linux"), {
      adapter: realLinuxAdapter,
    });
    const linuxHandlers = createSightCoworkHandlers({
      config,
      getReach: () =>
        ({
          handsServices: {
            sight: linuxSight,
            adapter: realLinuxAdapter,
            antiCheatGuard: guard,
          },
        }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => false,
    });
    await linuxHandlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const linuxOutcome = await linuxSight.getCoWorkingController().sampleOnce();
    const linuxTel = linuxSight.getCoWorkingTelemetry();
    expect(linuxOutcome.captured).toBe(true);
    expect(linuxTel.wholeScreenRequests).toBe(0);
    expect(linuxTel.windowScopedRequests).toBe(1);
    expect(linuxTel.discardedOutOfScopeCaptures).toBe(0);
    expect(linuxInvocations).toHaveLength(1);
    expect(linuxInvocations[0]?.program).toBe("grim");
    expect(linuxInvocations[0]?.args.slice(0, 2)).toEqual(["-g", "0,0 960x1080"]);
    expect(linuxInvocations[0]?.args).not.toContain("-f");
    expect(linuxInvocations[0]?.args).not.toContain("root");
    await linuxHandlers["sight.cowork.stop"]?.({ reason: "hp2-linux-done" }, rpcCtx);

    // 6. Pre-capture switch to a PRIVATE window (1Password) preserves suppressionReason="private_window"
    //    and increments capturesSuppressedByPrivacy (NOT capturesSuppressedByScope), with 0 screenshots!
    let privMetaCalls = 0;
    let privScreenshots = 0;
    const privSight = new Sight(join(dir, "cache-priv"), join(dir, "work-priv"), {
      windowScopedCapture: async () => {
        privScreenshots += 1;
        return { png: halfWindowPng, app: "UnrealEditor", title: "HorizonGame" };
      },
    });
    const privCtrl = privSight.createCoWorkingSession({
      getActiveWindowMeta: () => {
        privMetaCalls += 1;
        if (privMetaCalls === 1) {
          return {
            app: "UnrealEditor",
            title: "HorizonGame - Unreal Editor",
            windowId: "w-ue-half",
            windowBounds: halfBounds,
          };
        }
        return {
          app: "1Password",
          title: "1Password Vault",
          windowId: "w-1p",
          windowBounds: { x: 400, y: 200, width: 600, height: 500 },
          isPrivate: true,
        };
      },
    });
    privCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: privSight.createProductionCoWorkingFrameSampler(),
    });
    const privOutcome = await privCtrl.sampleOnce();
    const privTel = privCtrl.getTelemetry();
    expect(privOutcome.captured).toBe(false);
    expect(privOutcome.suppressed).toBe(true);
    expect(privOutcome.suppressionReason).toBe("private_window");
    expect(privScreenshots).toBe(0);
    expect(privTel.screenshotsRequested).toBe(0);
    expect(privTel.capturesSuppressedByPrivacy).toBe(1);
    expect(privTel.capturesSuppressedByScope).toBe(0);
    expect(privTel.discardedOutOfScopeCaptures).toBe(0);
    privCtrl.stopSession("hp2-priv-done");

    // 7. Window resized/moved right before capture in !this.adapter path honors refreshed bounds!
    const movedRegions: Array<{ x: number; y: number; width: number; height: number }> = [];
    let moveMetaCalls = 0;
    const movedSight = new Sight(join(dir, "cache-move"), join(dir, "work-move"), {
      captureWindowRegion: async (req) => {
        movedRegions.push({ ...req.expectedBounds });
        await writeFile(req.file, halfWindowPng);
        return true;
      },
    });
    const movedCtrl = movedSight.createCoWorkingSession({
      getActiveWindowMeta: () => {
        moveMetaCalls += 1;
        return {
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "0x1a00004",
          windowBounds:
            moveMetaCalls === 1
              ? { x: 0, y: 0, width: 960, height: 1080 }
              : { x: 100, y: 50, width: 800, height: 600 },
        };
      },
    });
    movedCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: movedSight.createProductionCoWorkingFrameSampler(),
    });
    const movedOutcome = await movedCtrl.sampleOnce();
    expect(movedOutcome.captured).toBe(true);
    expect(movedRegions).toEqual([{ x: 100, y: 50, width: 800, height: 600 }]);
    movedCtrl.stopSession("hp2-move-done");

    const extractDestPath = (args: readonly string[]): string | undefined => {
      const last = args.at(-1);
      if (!last) return undefined;
      const b64Match = /FromBase64String\('([^']+)'\)/.exec(last);
      if (b64Match?.[1]) {
        return Buffer.from(b64Match[1], "base64").toString("utf8");
      }
      return last;
    };

    // Also verify refreshed bounds propagate to CLI captureCommandRunner across Linux/macOS/Windows!
    const origWayland = process.env["WAYLAND_DISPLAY"];
    process.env["WAYLAND_DISPLAY"] = "wayland-0";
    try {
      const movedCliInvocations: Array<{ program: string; args: readonly string[] }> = [];
      let cliMoveCalls = 0;
      const movedCliSight = new Sight(join(dir, "cache-move-cli"), join(dir, "work-move-cli"), {
        captureCommandRunner: async (program, args) => {
          movedCliInvocations.push({ program, args });
          const dest = extractDestPath(args);
          if (dest) await writeFile(dest, halfWindowPng);
          return "";
        },
      });
      const movedCliCtrl = movedCliSight.createCoWorkingSession({
        getActiveWindowMeta: () => {
          cliMoveCalls += 1;
          return {
            app: "UnrealEditor",
            title: "HorizonGame - Unreal Editor",
            windowId: "w-ue-move",
            windowBounds:
              cliMoveCalls === 1
                ? { x: 0, y: 0, width: 960, height: 1080 }
                : { x: 100, y: 50, width: 800, height: 600 },
          };
        },
      });
      movedCliCtrl.startSession({
        scope: { apps: ["Unreal Editor"] },
        sampleFrame: movedCliSight.createProductionCoWorkingFrameSampler(),
      });
      const movedCliOutcome = await movedCliCtrl.sampleOnce();
      expect(movedCliOutcome.captured).toBe(true);
      expect(movedCliInvocations).toHaveLength(1);
      if (process.platform === "linux") {
        expect(movedCliInvocations[0]?.program).toBe("grim");
        expect(movedCliInvocations[0]?.args.slice(0, 2)).toEqual(["-g", "100,50 800x600"]);
      } else if (process.platform === "win32") {
        const joined = movedCliInvocations[0]?.args.join(" ") ?? "";
        expect(joined).toContain("CopyFromScreen(100, 50, 0, 0");
        expect(joined).toContain("Size(800, 600)");
      } else if (process.platform === "darwin") {
        expect(movedCliInvocations[0]?.args).toContain("100,50,800,600");
      }
      movedCliCtrl.stopSession("hp2-move-cli-done");
    } finally {
      if (origWayland === undefined) delete process.env["WAYLAND_DISPLAY"];
      else process.env["WAYLAND_DISPLAY"] = origWayland;
    }

    // 8. Direct Sight.captureWindowRegion executes CLI runner with strictly bounded args (never fullscreen!)
    const cliInvocations: Array<{ program: string; args: readonly string[] }> = [];
    const cliSight = new Sight(join(dir, "cache-cli"), join(dir, "work-cli"), {
      captureCommandRunner: async (program, args) => {
        cliInvocations.push({ program, args });
        const dest = extractDestPath(args);
        if (dest) await writeFile(dest, halfWindowPng);
        return "";
      },
    });
    const cliFile = join(dir, "work-cli", "scoped.png");
    const cliRes = await cliSight.captureWindowRegion({
      file: cliFile,
      expectedApp: "UnrealEditor",
      expectedWindowId: "0x1a00004",
      expectedBounds: halfBounds,
      verifyStillForeground: async () => true,
    });
    expect(cliRes.captured).toBe(true);
    expect(cliRes.abortedBeforeCapture).toBe(false);
    expect(cliRes.requestedBounds).toEqual(halfBounds);
    expect(cliInvocations).toHaveLength(1);
    expect(cliInvocations[0]?.args).not.toContain("-f");
    expect(cliInvocations[0]?.args).not.toContain("root");
    expect(cliInvocations[0]?.args.join(" ")).not.toContain("VirtualScreen");
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("Audit #4a: rejects conflicting, spoofed, or missing custom capture-provider metadata BEFORE buffering (0 incorrect frames buffered, raw pixels zeroed)", async () => {
    const dir = makeTempDir("astra-cowork-audit4a-");
    const workDir = join(dir, "work");
    const config = new ConfigStore(join(dir, "config.json"));
    const guard = new AntiCheatBoundaryGuard();
    const { loadSharp } = await import("../src/core/lazySharp.ts");
    const sharp = await loadSharp();
    const makePng = async () =>
      sharp({
        create: { width: 320, height: 180, channels: 3, background: { r: 220, g: 40, b: 80 } },
      })
        .png()
        .toBuffer();

    const unrealWindow = {
      id: "w-ue-1",
      pid: 4100,
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      active: true,
      minimized: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    };
    const vscodeWindow = {
      id: "w-vscode-2",
      pid: 4200,
      app: "VSCode",
      title: "workspace - Visual Studio Code",
      active: true,
      minimized: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    };
    const calcWindow = {
      id: "w-calc-3",
      pid: 4300,
      app: "Calculator",
      title: "Calculator",
      active: true,
      minimized: false,
      x: 100,
      y: 100,
      width: 400,
      height: 500,
    };

    // 1. Custom `windowScopedCapture` WITH live OS adapter returning UnrealEditor,
    //    while custom provider returns conflicting app/appName/processName/sourceApp/windowTitle/windowId/missing identity!
    type BadProviderCase = {
      name: string;
      payload: (png: Buffer) => Record<string, unknown>;
      postSwitchTo?: typeof vscodeWindow | typeof calcWindow;
      allowedApps?: string[];
    };
    const badCases: BadProviderCase[] = [
      {
        name: "conflicting app (Calculator while foreground is UnrealEditor)",
        payload: (png) => ({ png, app: "Calculator", title: "HorizonGame - Unreal Editor" }),
      },
      {
        name: "conflicting appName (Calculator)",
        payload: (png) => ({ png, appName: "Calculator", title: "HorizonGame - Unreal Editor" }),
      },
      {
        name: "internally contradictory app vs processName (UnrealEditor vs calc.exe)",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          processName: "calc.exe",
          title: "HorizonGame - Unreal Editor",
        }),
      },
      {
        name: "internally contradictory app vs sourceApp (UnrealEditor vs Slack)",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          sourceApp: "Slack",
          title: "HorizonGame - Unreal Editor",
        }),
      },
      {
        name: "conflicting windowTitle (Calculator while foreground is HorizonGame - Unreal Editor)",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          windowTitle: "Calculator",
        }),
      },
      {
        name: "internally contradictory title vs windowTitle",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowTitle: "Private Notes - Obsidian",
        }),
      },
      {
        name: "substring-spoofed windowTitle ('e' / mid-word 'Edit')",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          windowTitle: "Edit",
        }),
      },
      {
        name: "conflicting windowId (w-calc-3 while foreground is w-ue-1)",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "w-calc-3",
        }),
      },
      {
        name: "missing app identity while app-restricted",
        payload: (png) => ({ png }),
      },
      {
        name: "unknown sentinel app identity while app-restricted",
        payload: (png) => ({ png, app: "unknown", title: "HorizonGame - Unreal Editor" }),
      },
      {
        name: "post-capture foreground switched to another allowed app (VSCode) contradicting UnrealEditor payload",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "w-ue-1",
        }),
        postSwitchTo: vscodeWindow,
        allowedApps: ["Unreal Editor", "VSCode"],
      },
      {
        name: "post-capture foreground switched to out-of-scope Calculator contradicting UnrealEditor payload",
        payload: (png) => ({
          png,
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "w-ue-1",
        }),
        postSwitchTo: calcWindow,
      },
    ];

    for (const testCase of badCases) {
      let currentActive = unrealWindow;
      const capturedPngs: Buffer[] = [];
      const fakeAdapter = {
        platform: "linux" as const,
        windowManager: {
          layout: async () => ({ width: 1920, height: 1080, windows: [currentActive] }),
          windowAt: async () => null,
          act: async () => false,
          lockScreen: async () => undefined,
        },
        screenCapture: {
          captureScreen: async () => undefined,
          captureWindow: async () => undefined,
        },
      };
      const sight = new Sight(join(dir, "cache"), workDir, {
        adapter: fakeAdapter as never,
        windowScopedCapture: async () => {
          const png = await makePng();
          capturedPngs.push(png);
          if (testCase.postSwitchTo) {
            currentActive = testCase.postSwitchTo;
          }
          return testCase.payload(png) as never;
        },
      });
      const ctrl = sight.createCoWorkingSession();
      ctrl.startSession({
        scope: { apps: testCase.allowedApps ?? ["Unreal Editor"] },
        sampleFrame: sight.createProductionCoWorkingFrameSampler(),
      });
      const outcome = await ctrl.sampleOnce();
      const status = ctrl.getStatus();
      const tel = ctrl.getTelemetry();

      expect(outcome.captured, testCase.name).toBe(false);
      expect(outcome.suppressed, testCase.name).toBe(true);
      expect(outcome.suppressionReason, testCase.name).toBe("metadata_conflict");
      expect(status.bufferedFrames, testCase.name).toBe(0);
      expect(status.framesCaptured, testCase.name).toBe(0);
      expect(tel.framesEvaluated, testCase.name).toBe(0);
      expect(tel.rejectedMetadataConflict, testCase.name).toBe(1);
      // Raw provider pixel buffer MUST be zeroized immediately!
      expect(capturedPngs.length, testCase.name).toBe(1);
      expect(capturedPngs[0]?.every((b) => b === 0), testCase.name).toBe(true);
      ctrl.stopSession("case-done");
    }

    // 2. Custom `captureCoWorkingFrame` (RGBA) with NO adapter (controller getActiveWindowMeta only):
    //    previously `resolveMeta()` returned `options.windowMeta` and ignored conflicting provider metadata!
    const rgbaBuf = new Uint8Array(64 * 36 * 4).fill(180);
    const customSight = new Sight(join(dir, "cache-custom"), workDir, {
      captureCoWorkingFrame: async () => ({
        rgba: rgbaBuf,
        width: 64,
        height: 36,
        app: "Calculator",
        processName: "calc.exe",
        title: "Calculator",
      }),
    });
    const customCtrl = customSight.createCoWorkingSession({
      getActiveWindowMeta: () => ({
        app: "UnrealEditor",
        title: "HorizonGame - Unreal Editor",
        windowId: "w-ue-1",
      }),
    });
    customCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: customSight.createProductionCoWorkingFrameSampler(),
    });
    const rgbaOutcome = await customCtrl.sampleOnce();
    expect(rgbaOutcome.suppressed).toBe(true);
    expect(rgbaOutcome.suppressionReason).toBe("metadata_conflict");
    expect(customCtrl.getStatus().bufferedFrames).toBe(0);
    expect(customCtrl.getTelemetry().rejectedMetadataConflict).toBe(1);
    expect(rgbaBuf.every((b) => b === 0)).toBe(true);
    customCtrl.stopSession("rgba-done");

    // 3. Direct custom `sampleFrame` on CoWorkingSessionController with post-capture foreground switch
    //    AND direct `sight.cowork.pushFrame` RPC with conflicting `processName` / `windowId`!
    let liveMetaForSampler: CoWorkingWindowMeta = {
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      windowId: "w-ue-1",
    };
    const samplerLumas: Uint8Array[] = [];
    const directCtrl = new CoWorkingSessionController({
      getActiveWindowMeta: () => liveMetaForSampler,
    });
    directCtrl.startSession({
      scope: { apps: ["Unreal Editor", "VSCode"] },
      sampleFrame: async () => {
        // Foreground flips to VSCode mid-capture while provider still claims UnrealEditor!
        liveMetaForSampler = {
          app: "VSCode",
          title: "workspace - Visual Studio Code",
          windowId: "w-vscode-2",
        };
        const f = makeSolidFrame(200, {
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "w-ue-1",
        });
        samplerLumas.push(f.luma);
        return f;
      },
    });
    const postMismatch = await directCtrl.sampleOnce();
    expect(postMismatch.suppressed).toBe(true);
    expect(postMismatch.suppressionReason).toBe("metadata_conflict");
    expect(directCtrl.getStatus().bufferedFrames).toBe(0);
    expect(directCtrl.getTelemetry().rejectedMetadataConflict).toBe(1);
    expect(samplerLumas.length).toBe(1);
    expect(samplerLumas[0]?.every((b) => b === 0)).toBe(true);
    directCtrl.stopSession("direct-done");

    // 4. RPC `sight.cowork.pushFrame` rejects conflicting `processName` and extension-spoofed names (`UnrealEditor.bin` vs `Calculator.bin`)
    const rpcSight = new Sight(join(dir, "cache-rpc"), workDir);
    const rpcHandlers = createSightCoworkHandlers({
      config,
      getReach: () => ({ handsServices: { sight: rpcSight, antiCheatGuard: guard } }) as never,
      getEngine: () => null,
      getSharedAttention: () => null,
      isLocked: () => false,
    });
    const rpcCtx = { emitEvent: () => undefined };
    await rpcHandlers["sight.cowork.start"]?.(
      { intervalMs: 60_000, scope: { apps: ["Unreal Editor"] } },
      rpcCtx,
    );
    const rpcConflict = (await rpcHandlers["sight.cowork.pushFrame"]?.(
      {
        width: W,
        height: H,
        app: "UnrealEditor",
        processName: "calc.exe",
        title: "HorizonGame - Unreal Editor",
        lumaBase64: Buffer.from(new Uint8Array(W * H).fill(150)).toString("base64"),
      },
      rpcCtx,
    )) as {
      outcome: { suppressed: boolean; suppressionReason?: string };
      telemetry: { rejectedMetadataConflict: number };
    };
    expect(rpcConflict.outcome.suppressed).toBe(true);
    expect(rpcConflict.outcome.suppressionReason).toBe("metadata_conflict");
    expect(rpcConflict.telemetry.rejectedMetadataConflict).toBe(1);
    expect(rpcSight.getCoWorkingStatus().bufferedFrames).toBe(0);

    // Extension-spoofed app names (`UnrealEditor.bin` vs `Calculator.bin`) must NOT match!
    const spoofPush = rpcSight.pushVideoFrame(
      makeSolidFrame(99, {
        app: "UnrealEditor.bin",
        processName: "Calculator.bin",
        title: "HorizonGame",
      }),
    );
    expect(spoofPush.buffered).toBe(false);
    expect(rpcSight.recentVideoFrames()).toEqual([]);
    await rpcHandlers["sight.cowork.stop"]?.({}, rpcCtx);

    // 5. Positive control: custom `windowScopedCapture` returning fully consistent metadata IS buffered!
    const goodAdapter = {
      platform: "linux" as const,
      windowManager: {
        layout: async () => ({ width: 1920, height: 1080, windows: [unrealWindow] }),
        windowAt: async () => null,
        act: async () => false,
        lockScreen: async () => undefined,
      },
      screenCapture: {
        captureScreen: async () => undefined,
        captureWindow: async () => undefined,
      },
    };
    const goodSight = new Sight(join(dir, "cache-good"), workDir, {
      adapter: goodAdapter as never,
      windowScopedCapture: async () => ({
        png: await makePng(),
        app: "UnrealEditor",
        appName: "Unreal Editor",
        processName: "UnrealEditor.exe",
        sourceApp: "com.epicgames.UnrealEditor",
        title: "HorizonGame",
        windowTitle: "HorizonGame - Unreal Editor",
        windowId: "w-ue-1",
      }),
    });
    const goodCtrl = goodSight.createCoWorkingSession();
    goodCtrl.startSession({
      scope: { apps: ["Unreal Editor"] },
      sampleFrame: goodSight.createProductionCoWorkingFrameSampler(),
    });
    const goodOutcome = await goodCtrl.sampleOnce();
    expect(goodOutcome.captured).toBe(true);
    expect(goodOutcome.suppressed).toBe(false);
    expect(goodCtrl.getStatus().bufferedFrames).toBe(1);
    expect(goodCtrl.getTelemetry().rejectedMetadataConflict).toBe(0);
    goodCtrl.stopSession("good-done");
    expect(existsSync(workDir) ? readdirSync(workDir) : []).toEqual([]);
  });
});
