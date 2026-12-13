import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebcamPresenceStatus } from "../src/shared/ipc.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Tests the REAL `Stage` class (`src/renderer/src/stage.ts`) headless via Babylon `NullEngine`
 * (zero GPU required) with mocked browser `getUserMedia` / offscreen video+canvas primitives.
 * Covers default-off, opt-in enable, `PresenceTracker` -> `computeWebcamParallaxOffset` ->
 * real 3D `FreeCamera` parallax & 2D sprite rig parallax, error/disconnect states, rapid toggle
 * cancellation, and complete track/timer/buffer disposal with zero network or disk I/O.
 */

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessTestEngine extends NullEngine {
    override getDeltaTime(): number {
      return 33;
    }
  }
  return { Engine: HeadlessTestEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

interface MockTrack {
  readyState: "live" | "ended";
  stopCalls: number;
  stop(): void;
  addEventListener(event: string, fn: () => void): void;
  removeEventListener(event: string, fn: () => void): void;
  triggerEnded(): void;
}

function makeMockTrack(): MockTrack {
  const listeners = new Set<() => void>();
  const track: MockTrack = {
    readyState: "live",
    stopCalls: 0,
    stop() {
      track.stopCalls += 1;
      track.readyState = "ended";
    },
    addEventListener(event: string, fn: () => void) {
      if (event === "ended") listeners.add(fn);
    },
    removeEventListener(event: string, fn: () => void) {
      if (event === "ended") listeners.delete(fn);
    },
    triggerEnded() {
      track.readyState = "ended";
      for (const fn of [...listeners]) fn();
    },
  };
  return track;
}

interface RealStageLike {
  feedPresenceFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs?: number,
  ): { enabled: boolean; present: boolean; action: string; gazeTarget: { x: number; y: number } | null };
  setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: "hidden" | "game-mode" | "hands-off" | "screen-locked" | null; pauseDetail?: string },
  ): Promise<boolean>;
  getWebcamParallaxOffset(): { offsetX: number; offsetY: number; yawDeg: number };
  getWebcamPresenceStatus(): WebcamPresenceStatus;
  onWebcamStatusChange(listener: (status: WebcamPresenceStatus) => void): () => void;
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: {
      ctx?: {
        clearRect(): void;
        save(): void;
        restore(): void;
        translate(x: number, y: number): void;
        rotate(rad: number): void;
        scale(x: number, y: number): void;
        drawImage(): void;
        globalAlpha: number;
      } | null;
      loadAsset?: (path: string) => Promise<unknown>;
    },
  ): Promise<boolean>;
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function installMockDomAndMedia(
  getUserMediaImpl: (constraints: unknown) => Promise<{ getTracks(): MockTrack[] }>,
): {
  videosCreated: { srcObject: unknown; paused: boolean; readyState: number }[];
  setFrameRgba(rgba: Uint8ClampedArray): void;
} {
  const videosCreated: { srcObject: unknown; paused: boolean; readyState: number }[] = [];
  let frameRgba: Uint8ClampedArray = new Uint8ClampedArray(32 * 24 * 4).fill(60);

  const prevWindow = (globalThis as Record<string, unknown>)["window"];
  const prevDocument = (globalThis as Record<string, unknown>)["document"];
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const fakeWindow = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  const fakeDocument = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    createElement(tag: string) {
      if (tag === "video") {
        const video = {
          muted: false,
          playsInline: false,
          srcObject: null as unknown,
          paused: false,
          readyState: 4,
          play: () => Promise.resolve(),
          pause: () => {
            video.paused = true;
          },
        };
        videosCreated.push(video);
        return video;
      }
      if (tag === "canvas") {
        return {
          width: 32,
          height: 24,
          toDataURL: () => "data:image/png;base64,",
          getContext: () => ({
            drawImage: () => undefined,
            getImageData: () => ({ data: frameRgba }),
          }),
        };
      }
      return {};
    },
  };

  (globalThis as Record<string, unknown>)["window"] = fakeWindow;
  (globalThis as Record<string, unknown>)["document"] = fakeDocument;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: getUserMediaImpl,
      },
    },
  });

  cleanups.push(() => {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>)["window"];
    else (globalThis as Record<string, unknown>)["window"] = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else (globalThis as Record<string, unknown>)["document"] = prevDocument;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  });

  return {
    videosCreated,
    setFrameRgba: (rgba: Uint8ClampedArray) => {
      frameRgba = rgba;
    },
  };
}

async function createRealStage(): Promise<RealStageLike> {
  const stageModPath = pathToFileURL(
    join(import.meta.dirname, "../src/renderer/src/stage.ts"),
  ).href;
  const mod = (await import(stageModPath)) as {
    Stage: { create(canvas: unknown): Promise<RealStageLike> };
  };
  const fakeCanvas = {
    width: 280,
    height: 430,
    toDataURL: () => "data:image/png;base64,",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const stage = await mod.Stage.create(fakeCanvas);
  cleanups.push(() => stage.dispose());
  return stage;
}

describe("Real Stage webcam presence, smooth 3D/2D parallax, and track disposal", () => {
  it("drives real Stage 3D camera parallax and 2D sprite parallax from PresenceTracker frames and disposes all tracks cleanly", async () => {
    const requestedConstraints: unknown[] = [];
    const activeTracks: MockTrack[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const dom = installMockDomAndMedia(async (constraints) => {
      requestedConstraints.push(constraints);
      const track = makeMockTrack();
      activeTracks.push(track);
      return { getTracks: () => [track] };
    });

    const stage = await createRealStage();

    // 1. Default-off: zero getUserMedia calls, zero parallax offset, baseline camera framing.
    expect(requestedConstraints).toHaveLength(0);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({ enabled: false, state: "off" });
    expect(stage.getWebcamParallaxOffset()).toEqual({ offsetX: 0, offsetY: 0, yawDeg: 0 });
    const baseSnap = stage.debugSnapshot().info;
    const baseCamPos = baseSnap["cameraPosition"] as [number, number, number];
    const baseCamTarget = baseSnap["cameraTarget"] as [number, number, number];

    // Disabled stage ignores presence frames completely.
    const w = 32;
    const h = 24;
    const bg = new Uint8Array(w * h).fill(60);
    const leanRight = new Uint8Array(bg);
    for (let y = 4; y < 14; y += 1) {
      for (let x = 2; x < 9; x += 1) leanRight[y * w + x] = 225;
    }
    expect(stage.feedPresenceFrame(leanRight, w, h, 1000).enabled).toBe(false);

    // 2. Opt-in enable: opens video-only (audio: false), idempotent on second call.
    const statuses: WebcamPresenceStatus[] = [];
    stage.onWebcamStatusChange((s) => statuses.push(s));

    expect(await stage.setWebcamPresenceEnabled(true)).toBe(true);
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(true);
    expect(requestedConstraints).toHaveLength(1);
    expect(requestedConstraints[0]).toMatchObject({ audio: false });
    expect(activeTracks).toHaveLength(1);
    expect(activeTracks[0]?.stopCalls).toBe(0);
    expect(statuses.at(-1)).toMatchObject({ enabled: true, state: "active" });

    // 3. Feed frames into real Stage -> PresenceTracker wakes -> computeWebcamParallaxOffset shifts camera!
    stage.feedPresenceFrame(bg, w, h, 1000);
    stage.feedPresenceFrame(leanRight, w, h, 1250);
    const woke = stage.feedPresenceFrame(bg, w, h, 1700);
    expect(woke.present).toBe(true);
    expect(woke.action).toBe("wake");
    const moving = stage.feedPresenceFrame(leanRight, w, h, 1950);
    expect(moving.present).toBe(true);
    expect(moving.gazeTarget?.x).toBeGreaterThan(0.2);

    // Step real scene renders so smooth parallax eases toward target.
    for (let i = 0; i < 12; i += 1) {
      stage.debugSnapshot();
    }

    const offset = stage.getWebcamParallaxOffset();
    expect(offset.offsetX).toBeGreaterThan(0.01);
    expect(offset.yawDeg).toBeGreaterThan(1);

    const movedSnap = stage.debugSnapshot().info;
    const movedCamPos = movedSnap["cameraPosition"] as [number, number, number];
    const movedCamTarget = movedSnap["cameraTarget"] as [number, number, number];
    expect(movedCamPos[0]).toBeGreaterThan(baseCamPos[0] + 0.2);
    expect(movedCamTarget[0]).toBeGreaterThan(baseCamTarget[0] + 0.05);
    expect(movedSnap["webcamPresence"]).toMatchObject({ enabled: true, state: "active", present: true });

    // 4. Mount 2D sprite rig on real Stage and verify parallax shifts 2D canvas transforms too!
    const translates: [number, number][] = [];
    const manifest: LayeredSpriteRigManifest = {
      version: 1,
      name: "stage-2d-parallax",
      width: 256,
      height: 256,
      layers: [
        { id: "base", asset: "base.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "base" },
        { id: "eyes", asset: "eyes.png", zIndex: 1, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "eyes" },
      ],
      visemeAssets: {},
      moodOverlays: {},
    };
    await stage.load2DSpriteRig(manifest, {
      ctx: {
        clearRect: () => undefined,
        save: () => undefined,
        restore: () => undefined,
        translate: (x, y) => translates.push([x, y]),
        rotate: () => undefined,
        scale: () => undefined,
        drawImage: () => undefined,
        globalAlpha: 1,
      },
      loadAsset: async (p) => ({ src: p }),
    });
    stage.debugSnapshot();
    expect(translates.length).toBeGreaterThanOrEqual(2);
    // Anchor is 128; positive webcam parallax shifts both layers to the right (> 128), eyes further than base.
    const baseTx = translates.at(-2)?.[0] ?? 0;
    const eyesTx = translates.at(-1)?.[0] ?? 0;
    expect(baseTx).toBeGreaterThan(128);
    expect(eyesTx).toBeGreaterThan(baseTx);

    // 5. Pause aligns debugSnapshot().info.webcamPresence with Settings pause state while stopping tracks.
    expect(
      await stage.setWebcamPresenceEnabled(false, {
        pauseReason: "hands-off",
        pauseDetail: "Paused while Hands-Off is active (camera released).",
      }),
    ).toBe(false);
    expect(activeTracks[0]?.stopCalls).toBe(1);
    expect(activeTracks[0]?.readyState).toBe("ended");
    expect(dom.videosCreated[0]?.srcObject).toBeNull();
    expect(dom.videosCreated[0]?.paused).toBe(true);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "hands-off",
      present: false,
    });
    expect(stage.debugSnapshot().info["webcamPresence"]).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "hands-off",
    });

    // 6. Full disable resets status to off and eases parallax smoothly back to neutral centered camera.
    expect(await stage.setWebcamPresenceEnabled(false)).toBe(false);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: false,
      state: "off",
      pauseReason: null,
      present: false,
    });

    // Step frames so parallax eases back to neutral centered camera.
    for (let i = 0; i < 40; i += 1) {
      stage.debugSnapshot();
    }
    expect(Math.abs(stage.getWebcamParallaxOffset().offsetX)).toBeLessThan(0.002);
    const resetPos = stage.debugSnapshot().info["cameraPosition"] as [number, number, number];
    expect(Math.abs(resetPos[0] - baseCamPos[0])).toBeLessThan(0.05);

    // Zero network requests made during webcam capture & tracking.
    expect(fetchSpy).not.toHaveBeenCalled();
  }, testLimit(20_000));

  it("ignores static camera sensor noise (~0.0045) while waking on gentle seated head leans (~0.014)", async () => {
    installMockDomAndMedia(async () => ({ getTracks: () => [makeMockTrack()] }));
    const stage = await createRealStage();
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(true);

    const w = 32;
    const h = 24;
    const base = new Uint8Array(w * h).fill(134); // well-lit ~0.525 brightness
    const staticNoise = new Uint8Array(base);
    for (let i = 0; i < staticNoise.length; i += 1) {
      staticNoise[i] = (base[i] ?? 134) + (i % 2 === 0 ? 1 : -1); // ~0.0039 motionScore
    }
    stage.feedPresenceFrame(base, w, h, 1000);
    stage.feedPresenceFrame(staticNoise, w, h, 1250);
    const stillIdle = stage.feedPresenceFrame(base, w, h, 1750);
    expect(stillIdle.present).toBe(false);
    expect(stillIdle.action).toBe("none");

    // Gentle seated lean (~11% of pixels shifted by ~35/255 -> motionScore ~0.015).
    const gentleLean = new Uint8Array(base);
    for (let y = 5; y < 14; y += 1) {
      for (let x = 2; x < 11; x += 1) gentleLean[y * w + x] = 170;
    }
    stage.feedPresenceFrame(gentleLean, w, h, 2000);
    const woke = stage.feedPresenceFrame(base, w, h, 2450);
    expect(woke.present).toBe(true);
    expect(woke.action).toBe("wake");
    const tracking = stage.feedPresenceFrame(gentleLean, w, h, 2700);
    expect(tracking.gazeTarget?.x).toBeGreaterThan(0.2);
  });

  it("never opens the camera or leaks late-resolving tracks after Stage.dispose()", async () => {
    let getUserMediaCalls = 0;
    let resolvePending: ((stream: { getTracks(): MockTrack[] }) => void) | null = null;
    const lateTrack = makeMockTrack();

    installMockDomAndMedia(async () => {
      getUserMediaCalls += 1;
      return await new Promise((resolve) => {
        resolvePending = resolve;
      });
    });

    const stage = await createRealStage();
    const pending = stage.setWebcamPresenceEnabled(true);
    expect(getUserMediaCalls).toBe(1);

    // Disposing while getUserMedia is in flight (and calling dispose twice idempotently).
    stage.dispose();
    stage.dispose();

    // Late-resolving stream must be stopped immediately.
    const finish = resolvePending as ((stream: { getTracks(): MockTrack[] }) => void) | null;
    if (!finish) throw new Error("Expected pending getUserMedia resolver");
    finish({ getTracks: () => [lateTrack] });
    expect(await pending).toBe(false);
    expect(lateTrack.stopCalls).toBe(1);
    expect(lateTrack.readyState).toBe("ended");

    // Any subsequent enable call on the disposed stage fails closed with zero getUserMedia calls.
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(false);
    expect(getUserMediaCalls).toBe(1);
  });

  it("handles missing camera, permission denial, OverconstrainedError fallback, mid-stream unplug, and in-flight cancel cleanly", async () => {
    // 1. NotFoundError -> clear unavailable status.
    let mode: "not-found" | "denied" | "overconstrained-then-ok" | "delayed" = "not-found";
    let resolveDelayed: ((stream: { getTracks(): MockTrack[] }) => void) | null = null;
    const delayedTrack = makeMockTrack();
    let unplugTrack: MockTrack | null = null;
    let calls = 0;

    installMockDomAndMedia(async () => {
      calls += 1;
      if (mode === "not-found") {
        const err = new Error("Requested device not found");
        err.name = "NotFoundError";
        throw err;
      }
      if (mode === "denied") {
        const err = new Error("Permission dismissed");
        err.name = "NotAllowedError";
        throw err;
      }
      if (mode === "overconstrained-then-ok") {
        if (calls === 1) {
          const err = new Error("Constraint not satisfied");
          err.name = "OverconstrainedError";
          throw err;
        }
        const nextTrack = makeMockTrack();
        unplugTrack = nextTrack;
        return { getTracks: () => [nextTrack] };
      }
      return await new Promise((resolve) => {
        resolveDelayed = resolve;
      });
    });

    const stage = await createRealStage();

    expect(await stage.setWebcamPresenceEnabled(true)).toBe(false);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: true,
      state: "unavailable",
    });
    expect(stage.getWebcamPresenceStatus().detail).toContain("No camera detected");

    // 2. NotAllowedError -> clear denied status.
    mode = "denied";
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(false);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: true,
      state: "denied",
    });
    expect(stage.getWebcamPresenceStatus().detail).toContain("denied");

    // 3. OverconstrainedError retries with `{ video: true, audio: false }` and recovers; track unplug cleans up.
    mode = "overconstrained-then-ok";
    calls = 0;
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(true);
    expect(calls).toBe(2);
    expect(stage.getWebcamPresenceStatus().state).toBe("active");

    if (!unplugTrack) throw new Error("Expected unplug track");
    const activeUnplugTrack: MockTrack = unplugTrack;
    activeUnplugTrack.triggerEnded();
    expect(activeUnplugTrack.stopCalls).toBe(1);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: true,
      state: "unavailable",
    });
    expect(stage.getWebcamPresenceStatus().detail).toContain("disconnected");

    // 4. Rapid disable while getUserMedia is still pending stops late-arriving track immediately.
    mode = "delayed";
    const pendingEnable = stage.setWebcamPresenceEnabled(true);
    expect(await stage.setWebcamPresenceEnabled(false)).toBe(false);
    const finishDelayed = resolveDelayed as ((stream: { getTracks(): MockTrack[] }) => void) | null;
    if (!finishDelayed) throw new Error("Expected pending getUserMedia resolver");
    finishDelayed({ getTracks: () => [delayedTrack] });
    expect(await pendingEnable).toBe(false);
    expect(delayedTrack.stopCalls).toBe(1);
    expect(delayedTrack.readyState).toBe("ended");
  });
});
