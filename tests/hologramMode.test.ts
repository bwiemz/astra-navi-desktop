import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Matrix } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import {
  CortanaHologramPlugin,
  CORTANA_FOOT_RING_FRAGMENT_WGSL,
  CORTANA_FOOT_RING_VERTEX_WGSL,
  DEFAULT_CORTANA_HOLOGRAM_OPTIONS,
  registerHologramWgslShaders,
  resolveMtoonMaterialConfig,
  VrmMtoonMaterialPlugin,
  VRM_MTOON_FRAGMENT_WGSL,
  VRM_MTOON_VERTEX_WGSL,
} from "../src/renderer/src/hologramShader.ts";
import type { DesktopLayout } from "../src/core/desktop.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { ActiveWindowDirectionTracker } from "../src/main/activeWindowGaze.ts";
import {
  evaluateMediaPermissionCheck,
  evaluateMediaPermissionRequest,
  resolveWebcamPauseReason,
} from "../src/main/windowSecurity.ts";
import {
  buildOffAxisProjectionMatrixLH,
  computeActiveWindowDirection,
  computeOffAxisCamera,
  HeadPoseEstimator,
  HologramGazeController,
} from "../src/shared/hologramCamera.ts";
import { POSTURE_PRESETS } from "../src/shared/settings.ts";
import {
  openCompanionPage,
  openSettingsPage,
  type CompanionPage,
  type SettingsPage,
} from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

let companionPage: CompanionPage | null = null;
let settingsPage: SettingsPage | null = null;

afterEach(async () => {
  const closingCompanion = companionPage;
  companionPage = null;
  await closingCompanion?.close();
  const closingSettings = settingsPage;
  settingsPage = null;
  await closingSettings?.close();
});

function projectRowVec4(
  v: readonly [number, number, number, number],
  m: readonly number[],
): [number, number, number, number] {
  const [x, y, z, w] = v;
  return [
    x * (m[0] ?? 0) + y * (m[4] ?? 0) + z * (m[8] ?? 0) + w * (m[12] ?? 0),
    x * (m[1] ?? 0) + y * (m[5] ?? 0) + z * (m[9] ?? 0) + w * (m[13] ?? 0),
    x * (m[2] ?? 0) + y * (m[6] ?? 0) + z * (m[10] ?? 0) + w * (m[14] ?? 0),
    x * (m[3] ?? 0) + y * (m[7] ?? 0) + z * (m[11] ?? 0) + w * (m[15] ?? 0),
  ];
}

function makeBlobFrame(
  w: number,
  h: number,
  bgVal: number,
  box: { x0: number; x1: number; y0: number; y1: number; val: number },
): Uint8Array {
  const frame = new Uint8Array(w * h).fill(bgVal);
  for (let y = Math.max(0, box.y0); y < Math.min(h, box.y1); y += 1) {
    for (let x = Math.max(0, box.x0); x < Math.min(w, box.x1); x += 1) {
      frame[y * w + x] = box.val;
    }
  }
  return frame;
}

describe("Hologram Mode — off-axis projection camera, head pose, gaze & Settings/IPC", () => {
  it("computes exact symmetric frustum at center and asymmetric off-axis projection matrices matching Babylon LH conventions", () => {
    const fovRad = (20 * Math.PI) / 180;
    const aspect = 280 / 430;
    const near = 1;
    const far = 500;
    const basePosition: [number, number, number] = [0, 10, -63.5];
    const baseTarget: [number, number, number] = [0, 10, 0];

    // 1. Centered head (0, 0, 0) -> strictly symmetric frustum identical to Babylon PerspectiveFovLH.
    const centered = computeOffAxisCamera({
      basePosition,
      baseTarget,
      modelHeight: 20,
      fovRad,
      aspect,
      near,
      far,
      head: { headX: 0, headY: 0, headZ: 0 },
    });
    expect(centered.frustum.left).toBeCloseTo(-centered.frustum.right, 6);
    expect(centered.frustum.bottom).toBeCloseTo(-centered.frustum.top, 6);
    expect(centered.frustumAsymmetry).toEqual({ horizontal: 0, vertical: 0, depthScale: 1 });
    expect(centered.eyePosition[0]).toBeCloseTo(basePosition[0], 6);
    expect(centered.eyePosition[1]).toBeCloseTo(basePosition[1], 6);
    expect(centered.eyePosition[2]).toBeCloseTo(basePosition[2], 6);
    expect(centered.projectionMatrix[8]).toBeCloseTo(0, 6);
    expect(centered.projectionMatrix[9]).toBeCloseTo(0, 6);

    const babylonSym = Array.from(Matrix.PerspectiveFovLH(fovRad, aspect, near, far).asArray());
    for (let i = 0; i < 16; i += 1) {
      expect(centered.projectionMatrix[i]).toBeCloseTo(babylonSym[i] ?? 0, 5);
    }

    // 2. Viewer leans RIGHT + UP -> eye shifts right/up, camera stays parallel to screen, frustum shifts asymmetrically.
    const rightUp = computeOffAxisCamera({
      basePosition,
      baseTarget,
      modelHeight: 20,
      fovRad,
      aspect,
      near,
      far,
      head: { headX: 0.8, headY: 0.5, headZ: 0 },
    });
    expect(rightUp.eyePosition[0]).toBeGreaterThan(basePosition[0] + 5);
    expect(rightUp.eyePosition[1]).toBeGreaterThan(basePosition[1] + 2);
    // Parallel look axis (no keystoning yaw/pitch tilt).
    expect(rightUp.targetPosition[0]).toBeCloseTo(rightUp.eyePosition[0], 6);
    expect(rightUp.targetPosition[1]).toBeCloseTo(rightUp.eyePosition[1], 6);
    expect(Math.abs(rightUp.frustum.left)).toBeGreaterThan(Math.abs(rightUp.frustum.right));
    expect(Math.abs(rightUp.frustum.bottom)).toBeGreaterThan(Math.abs(rightUp.frustum.top));
    expect(rightUp.frustumAsymmetry.horizontal).toBeGreaterThan(0.5);
    expect(rightUp.frustumAsymmetry.vertical).toBeGreaterThan(0.2);
    expect(rightUp.projectionMatrix[8]).toBeGreaterThan(0.5);
    expect(rightUp.projectionMatrix[9]).toBeGreaterThan(0.2);

    // Every near-plane frustum corner maps strictly to NDC (±1, ±1, -1).
    const { left, right, bottom, top } = rightUp.frustum;
    for (const [cx, cy, expX, expY] of [
      [left, bottom, -1, -1],
      [right, bottom, 1, -1],
      [left, top, -1, 1],
      [right, top, 1, 1],
    ] as const) {
      const clip = projectRowVec4([cx, cy, near, 1], rightUp.projectionMatrix);
      expect(clip[0] / clip[3]).toBeCloseTo(expX, 5);
      expect(clip[1] / clip[3]).toBeCloseTo(expY, 5);
      expect(clip[2] / clip[3]).toBeCloseTo(-1, 5);
    }

    // A point ON the virtual glass plane stays pinned at NDC (0, 0) regardless of head shift,
    // while a point BEHIND the glass (avatar plane z=0) shifts cleanly for true depth parallax!
    const onGlassView: [number, number, number, number] = [
      baseTarget[0] - rightUp.eyePosition[0],
      baseTarget[1] - rightUp.eyePosition[1],
      rightUp.screenPlaneZ - rightUp.eyePosition[2],
      1,
    ];
    const onGlassClip = projectRowVec4(onGlassView, rightUp.projectionMatrix);
    expect(onGlassClip[0] / onGlassClip[3]).toBeCloseTo(0, 5);
    expect(onGlassClip[1] / onGlassClip[3]).toBeCloseTo(0, 5);

    const behindGlassView: [number, number, number, number] = [
      baseTarget[0] - rightUp.eyePosition[0],
      baseTarget[1] - rightUp.eyePosition[1],
      baseTarget[2] - rightUp.eyePosition[2],
      1,
    ];
    const behindClip = projectRowVec4(behindGlassView, rightUp.projectionMatrix);
    expect(behindClip[0] / behindClip[3]).toBeGreaterThan(0.05);
    expect(behindClip[0] / behindClip[3]).toBeLessThan(0.45);

    // 3. Opposite lean (LEFT + DOWN) mirrors asymmetry cleanly.
    const leftDown = computeOffAxisCamera({
      basePosition,
      baseTarget,
      modelHeight: 20,
      fovRad,
      aspect,
      near,
      far,
      head: { headX: -0.8, headY: -0.5, headZ: 0 },
    });
    expect(leftDown.frustumAsymmetry.horizontal).toBeCloseTo(-rightUp.frustumAsymmetry.horizontal, 4);
    expect(leftDown.frustumAsymmetry.vertical).toBeCloseTo(-rightUp.frustumAsymmetry.vertical, 4);

    // 4. Depth zoom (closer headZ > 0 vs farther headZ < 0) scales eye distance and depthScale cleanly.
    const closer = computeOffAxisCamera({
      basePosition,
      baseTarget,
      modelHeight: 20,
      fovRad,
      aspect,
      near,
      far,
      head: { headX: 0, headY: 0, headZ: 0.9 },
    });
    const farther = computeOffAxisCamera({
      basePosition,
      baseTarget,
      modelHeight: 20,
      fovRad,
      aspect,
      near,
      far,
      head: { headX: 0, headY: 0, headZ: -0.9 },
    });
    expect(closer.eyePosition[2]).toBeGreaterThan(basePosition[2]); // closer to screen plane (less negative Z)
    expect(farther.eyePosition[2]).toBeLessThan(basePosition[2]);
    expect(closer.frustumAsymmetry.depthScale).toBeGreaterThan(1.1);
    expect(farther.frustumAsymmetry.depthScale).toBeLessThan(0.9);

    // 5. WebGPU halfZRange maps near -> 0 and far -> 1 cleanly.
    const halfZ = buildOffAxisProjectionMatrixLH(rightUp.frustum, true);
    const clipNear = projectRowVec4([0, 0, near, 1], halfZ);
    const clipFar = projectRowVec4([0, 0, far, 1], halfZ);
    expect(clipNear[2] / clipNear[3]).toBeCloseTo(0, 5);
    expect(clipFar[2] / clipFar[3]).toBeCloseTo(1, 5);

    // 6. Clamps NaN / Infinity / extreme values cleanly — never produces NaN or inverted frustums.
    const extreme = computeOffAxisCamera({
      basePosition: [Number.NaN, Number.POSITIVE_INFINITY, -10],
      baseTarget: [Number.NEGATIVE_INFINITY, Number.NaN, 0],
      modelHeight: -50,
      fovRad: Number.NaN,
      aspect: 0,
      near: -5,
      far: -10,
      head: { headX: 999, headY: Number.NaN, headZ: -999 },
    });
    expect(extreme.projectionMatrix.every((n) => Number.isFinite(n))).toBe(true);
    expect(extreme.eyePosition.every((n) => Number.isFinite(n))).toBe(true);
    expect(extreme.frustum.right).toBeGreaterThan(extreme.frustum.left);
    expect(extreme.frustum.top).toBeGreaterThan(extreme.frustum.bottom);
    expect(extreme.frustum.far).toBeGreaterThan(extreme.frustum.near);
  });

  it("estimates smooth RAM-only 3D head pose (X, Y, Z) with deadzone stability and buffer zeroization on reset", () => {
    const estimator = new HeadPoseEstimator();
    const w = 32;
    const h = 24;
    const bg = new Uint8Array(w * h).fill(50);

    // Neutral baseline frame.
    estimator.processFrame(bg, w, h, { present: true });

    // Lean viewer-right (camera-left x=2..10) & high (y=2..10), small blob (farther).
    const rightSmall = makeBlobFrame(w, h, 50, { x0: 2, x1: 9, y0: 2, y1: 9, val: 215 });
    for (let i = 0; i < 6; i += 1) {
      estimator.processFrame(rightSmall, w, h, { present: true });
    }
    const poseRightSmall = estimator.pose;
    expect(poseRightSmall.headX).toBeGreaterThan(0.35);
    expect(poseRightSmall.headY).toBeGreaterThan(0.2);

    // Hold still with tiny ±1 sensor noise: stays anchored on viewer-right without drifting back to 0.
    const noisyHold = new Uint8Array(rightSmall);
    for (let i = 0; i < noisyHold.length; i += 1) {
      noisyHold[i] = Math.max(0, Math.min(255, (rightSmall[i] ?? 50) + (i % 2 === 0 ? 1 : -1)));
    }
    for (let i = 0; i < 4; i += 1) {
      estimator.processFrame(i % 2 === 0 ? noisyHold : rightSmall, w, h, { present: true });
    }
    expect(estimator.pose.headX).toBeGreaterThan(0.35);

    // Lean closer (larger head blob x=1..17, y=1..16) -> headZ increases measurably!
    const rightCloser = makeBlobFrame(w, h, 50, { x0: 1, x1: 17, y0: 1, y1: 16, val: 215 });
    for (let i = 0; i < 8; i += 1) {
      estimator.processFrame(rightCloser, w, h, { present: true });
    }
    expect(estimator.pose.headZ).toBeGreaterThan(poseRightSmall.headZ + 0.2);

    // Lean viewer-left (camera-right x=22..30) -> headX turns negative.
    const leftBlob = makeBlobFrame(w, h, 50, { x0: 22, x1: 30, y0: 10, y1: 18, val: 215 });
    for (let i = 0; i < 10; i += 1) {
      estimator.processFrame(leftBlob, w, h, { present: true });
    }
    expect(estimator.pose.headX).toBeLessThan(-0.2);

    // Reset zeroes all RAM state immediately.
    estimator.reset();
    expect(estimator.pose).toEqual({ headX: 0, headY: 0, headZ: 0 });
  });

  it("transitions smoothly from idle -> viewer eye contact -> active_window glance -> viewer eye contact", () => {
    const gaze = new HologramGazeController({
      glanceDurationMs: 1800,
      glanceCooldownMs: 1000,
      cadenceIntervalMs: 7000,
    });

    // Disabled / viewer absent -> idle.
    expect(
      gaze.update({
        enabled: false,
        viewerPresent: true,
        head: { headX: 0.4, headY: 0.1, headZ: 0 },
        activeWindowDir: { dx: -0.8, dy: 0.2, windowSeq: 1 },
        nowMs: 1000,
      }),
    ).toMatchObject({ gazeTarget: "idle", eyeX: 0, eyeY: 0 });

    // Viewer detected -> defaults to warm eye contact toward (headX, headY).
    const eyeContact = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: { dx: -0.85, dy: 0.3, windowSeq: 1 },
      nowMs: 1000,
    });
    expect(eyeContact.gazeTarget).toBe("viewer");
    expect(eyeContact.eyeX).toBeGreaterThan(0.35);
    expect(eyeContact.headYawBias).toBeGreaterThan(0.25);

    // User switches to another work window (windowSeq bumps 1 -> 2) -> glances eyes + subtle head turn toward window!
    const glance = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: { dx: -0.85, dy: 0.3, windowSeq: 2 },
      nowMs: 2200,
    });
    expect(glance.gazeTarget).toBe("active_window");
    expect(glance.eyeX).toBeLessThan(-0.7);
    // Eyes lead stronger than the subtle head turn.
    expect(Math.abs(glance.eyeX)).toBeGreaterThan(Math.abs(glance.headYawBias));
    expect(glance.headYawBias).toBeLessThan(-0.2);

    // Mid-glance (1s later): still glancing at the work window.
    const midGlance = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: { dx: -0.85, dy: 0.3, windowSeq: 2 },
      nowMs: 3200,
    });
    expect(midGlance.gazeTarget).toBe("active_window");

    // After ~1.8s glance duration -> returns smoothly to warm eye contact with the viewer!
    const backToViewer = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: { dx: -0.85, dy: 0.3, windowSeq: 2 },
      nowMs: 4100,
    });
    expect(backToViewer.gazeTarget).toBe("viewer");
    expect(backToViewer.eyeX).toBeGreaterThan(0.35);

    // Natural periodic cadence after ~7.5s of sustained eye contact -> glances over again, then back!
    const periodicGlance = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: { dx: -0.85, dy: 0.3, windowSeq: 2 },
      nowMs: 12_000,
    });
    expect(periodicGlance.gazeTarget).toBe("active_window");

    // If activeWindowDir becomes null (user focuses Astra or a private window), returns immediately to viewer.
    const privateNull = gaze.update({
      enabled: true,
      viewerPresent: true,
      head: { headX: 0.5, headY: 0.2, headZ: 0 },
      activeWindowDir: null,
      nowMs: 12_500,
    });
    expect(privateNull.gazeTarget).toBe("viewer");
  });

  it("streams strictly geometry-only active-window vectors with zero titles, zero polling when off, and private/own-window filtering", async () => {
    // Pure vector geometry check.
    const leftUp = computeActiveWindowDirection({
      stageBounds: { x: 1620, y: 620, width: 280, height: 430 },
      activeWindowBounds: { x: 100, y: 80, width: 1000, height: 700 },
      desktopSize: { width: 1920, height: 1080 },
    });
    expect(leftUp).not.toBeNull();
    expect(leftUp?.dx).toBeLessThan(-0.7);
    expect(leftUp?.dy).toBeGreaterThan(0.4);

    // Tracker stays completely silent while disabled.
    let layoutCalls = 0;
    const stageWindow = {
      id: "astra-stage",
      title: "Astra Navi Desktop",
      app: "astra-navi-desktop",
      active: false,
      minimized: false,
      pid: 9999,
      fullScreen: false,
      dialog: false,
      x: 1620,
      y: 620,
      width: 280,
      height: 430,
    };
    let currentLayout: DesktopLayout = {
      width: 1920,
      height: 1080,
      windows: [
        stageWindow,
        {
          id: "editor-1",
          title: "secret-project-plan.md — Visual Studio Code",
          app: "code",
          active: true,
          minimized: false,
          pid: 2222,
          fullScreen: false,
          dialog: false,
          x: 80,
          y: 60,
          width: 1100,
          height: 820,
        },
      ],
    };

    const emitted: unknown[] = [];
    const policy = new ExclusionPolicy();
    const tracker = new ActiveWindowDirectionTracker({
      getLayout: async () => {
        layoutCalls += 1;
        return currentLayout;
      },
      // Simulate Wayland fallback where Electron reports (0, 0) while KWin layout has real stage coords.
      getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
      ownPid: 9999,
      exclusionPolicy: () => policy,
      pollIntervalMs: 60_000,
      onDirection: (dir) => emitted.push(dir),
    });

    expect(tracker.active).toBe(false);
    expect(await tracker.pollOnce()).toBeNull();
    expect(layoutCalls).toBe(0);
    expect(emitted).toEqual([]);

    // Enable -> emits ONLY { dx, dy, windowSeq } with ZERO window title/app/id/pid fields.
    tracker.setEnabled(true);
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    const first = emitted[0] as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual(["dx", "dy", "windowSeq"]);
    expect(first["dx"]).toBeLessThan(-0.7);
    expect(first["dy"]).toBeGreaterThan(0.4);
    expect(first["windowSeq"]).toBe(1);
    expect(JSON.stringify(emitted)).not.toContain("secret-project-plan");
    expect(JSON.stringify(emitted)).not.toContain("code");

    // Switching to a password manager (KeePassXC) emits null — Astra never peeks at private windows.
    currentLayout = {
      width: 1920,
      height: 1080,
      windows: [
        stageWindow,
        {
          id: "vault-1",
          title: "Vault.kdbx [Unlocked] - KeePassXC",
          app: "org.keepassxc.KeePassXC",
          active: true,
          minimized: false,
          pid: 3333,
          fullScreen: false,
          dialog: false,
          x: 200,
          y: 200,
          width: 800,
          height: 600,
        },
      ],
    };
    await tracker.pollOnce();
    expect(emitted.at(-1)).toBeNull();

    // Switching to another regular window on the right/below emits fresh windowSeq = 2.
    currentLayout = {
      width: 1920,
      height: 1080,
      windows: [
        { ...stageWindow, x: 40, y: 40 },
        {
          id: "term-2",
          title: "Konsole",
          app: "org.kde.konsole",
          active: true,
          minimized: false,
          pid: 4444,
          fullScreen: false,
          dialog: false,
          x: 1100,
          y: 500,
          width: 760,
          height: 520,
        },
      ],
    };
    await tracker.pollOnce();
    const next = emitted.at(-1) as Record<string, unknown>;
    expect(next["dx"]).toBeGreaterThan(0.7);
    expect(next["dy"]).toBeLessThan(-0.5);
    expect(next["windowSeq"]).toBe(2);

    // Focusing Astra's own window emits null.
    currentLayout = {
      width: 1920,
      height: 1080,
      windows: [{ ...stageWindow, active: true }],
    };
    await tracker.pollOnce();
    expect(emitted.at(-1)).toBeNull();

    tracker.dispose();
    expect(tracker.active).toBe(false);
  });

  it("wires hologramMode through Settings UI, fail-closed permissions, companion IPC, pause/resume, and posture presets", async () => {
    const APP_ORIGIN = "astranavi://app";

    // Fail-closed camera permission when both webcamPresence and hologramMode are off,
    // allowed strictly on astranavi://app main frame when hologramMode enables the camera pipeline.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["video"],
        webcamPresenceAllowed: false,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaType: "video",
        webcamPresenceAllowed: true,
      }),
    ).toBe(true);
    expect(
      resolveWebcamPauseReason({
        windowVisible: true,
        gameActive: true,
        handsOff: false,
        screenLocked: false,
      }),
    ).toBe("game-mode");

    // 1. Companion page: default-off -> enable hologramMode alone -> activates camera pipeline + hologram mode + badge!
    companionPage = await openCompanionPage();
    const stage = standInStage();

    expect(companionPage.config.value.hologramMode).toBe(false);
    expect(companionPage.config.value.webcamPresence).toBe(false);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([]);
    expect(companionPage.queryAll('.badge[data-kind="hologram-mode"]')).toHaveLength(0);

    await companionPage.config.update({ hologramMode: true });
    companionPage.pushAppState();
    companionPage.pushPresence();
    await companionPage.settle();

    expect(stage.callsOf("setHologramModeEnabled").at(-1)).toEqual([true]);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true]]);
    expect(companionPage.queryAll('.badge[data-kind="hologram-mode"]')).toHaveLength(1);
    expect(companionPage.queryAll('.badge[data-kind="webcam-presence"]')).toHaveLength(0);

    // Geometry-only active-window direction reaches stage cleanly via preload IPC.
    companionPage.pushActiveWindowDirection({ dx: -0.75, dy: 0.25, windowSeq: 3 });
    await companionPage.settle();
    expect(stage.callsOf("setActiveWindowDirection").at(-1)).toEqual([
      { dx: -0.75, dy: 0.25, windowSeq: 3 },
    ]);

    // Game Mode pauses BOTH hologram mode and the camera stream cleanly.
    companionPage.pushPresence({ webcamPausedReason: "game-mode", asleep: true, asleepFor: "Hades" });
    await companionPage.settle();
    expect(stage.callsOf("setHologramModeEnabled").at(-1)).toEqual([false]);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false]]);

    // Game Mode ends -> resumes hologram mode + camera stream cleanly.
    companionPage.pushPresence({ webcamPausedReason: null, asleep: false });
    await companionPage.settle();
    expect(stage.callsOf("setHologramModeEnabled").at(-1)).toEqual([true]);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false], [true]]);

    // Enabling webcamPresence alongside hologramMode, then disabling ONLY hologramMode keeps camera running;
    // disabling BOTH releases the camera cleanly!
    await companionPage.config.update({ webcamPresence: true, hologramMode: true });
    companionPage.pushAppState();
    await companionPage.settle();
    await companionPage.config.update({ hologramMode: false });
    companionPage.pushAppState();
    await companionPage.settle();
    expect(stage.callsOf("setHologramModeEnabled").at(-1)).toEqual([false]);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false], [true]]);

    await companionPage.config.update({ webcamPresence: false });
    companionPage.pushAppState();
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false], [true], [false]]);

    await companionPage.close();
    companionPage = null;

    // 2. Real Settings page: #hologramMode switch, live status pushes, and Companion posture preset!
    settingsPage = await openSettingsPage();
    expect(settingsPage.config.value.hologramMode).toBe(false);
    expect(settingsPage.input("hologramMode").checked).toBe(false);
    expect(settingsPage.text("hologramMode-status")).toContain("Off");
    expect(settingsPage.byId("hologramMode-status").dataset["state"]).toBe("off");

    settingsPage.click("hologramMode");
    await settingsPage.settle();
    expect(settingsPage.config.value.hologramMode).toBe(true);
    expect(settingsPage.input("hologramMode").checked).toBe(true);
    expect((await settingsPage.savedConfig())["hologramMode"]).toBe(true);

    const holoStatus = settingsPage.byId("hologramMode-status");
    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "active",
      detail: "Active — Hologram Mode (off-axis 3D & eye contact in RAM only).",
      present: true,
      pauseReason: null,
    });
    await settingsPage.settle();
    expect(holoStatus.dataset["state"]).toBe("active");
    expect(holoStatus.classList.contains("failed")).toBe(false);
    expect(holoStatus.textContent).toContain("Hologram Mode");

    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "denied",
      detail: "Camera access was denied. Check OS or app camera permissions.",
      present: false,
      pauseReason: null,
    });
    await settingsPage.settle();
    expect(holoStatus.dataset["state"]).toBe("denied");
    expect(holoStatus.classList.contains("failed")).toBe(true);

    // Companion privacy posture disables both webcamPresence and hologramMode cleanly,
    // and no posture preset enables hologramMode by default.
    for (const preset of POSTURE_PRESETS) {
      expect(preset.patch.hologramMode ?? false).toBe(false);
    }
    const companionPreset = POSTURE_PRESETS.find((p) => p.id === "companion");
    expect(companionPreset?.patch.hologramMode).toBe(false);
    settingsPage.click(settingsPage.query('.posture-btn[data-posture="companion"]'));
    await settingsPage.settle();
    expect(settingsPage.config.value.hologramMode).toBe(false);
    expect(settingsPage.input("hologramMode").checked).toBe(false);
    expect(holoStatus.dataset["state"]).toBe("off");
  }, testLimit(25_000));

  it("verifies Babylon v9 GLSL + WGSL shader compatibility across VrmMtoonMaterialPlugin and CortanaHologramPlugin with zero GLSL leaks in WGSL", async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const mtoonConfig = resolveMtoonMaterialConfig({
        name: "Mat_Eye_Iris",
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] },
        extensions: {
          VRMC_materials_mtoon: {
            shadingShiftFactor: -0.1,
            shadingToonyFactor: 0.88,
            parametricRimColorFactor: [0.25, 0.75, 1.0],
          },
        },
      });

      const assertNoGlslLeakage = (wgslSource: string, label: string): void => {
        expect(wgslSource, `${label}: uniform vec`).not.toMatch(/\buniform\s+vec[234]\b/);
        expect(wgslSource, `${label}: uniform sampler2D`).not.toMatch(/\buniform\s+sampler2D\b/);
        expect(wgslSource, `${label}: varying vec`).not.toMatch(/\bvarying\s+vec[234]\b/);
        expect(wgslSource, `${label}: float decl`).not.toMatch(/\bfloat\s+\w+\s*=/);
        expect(wgslSource, `${label}: GLSL vecN()`).not.toMatch(/\bvec[234]\s*\(/);
        expect(wgslSource, `${label}: texture2D`).not.toContain("texture2D(");
        expect(wgslSource, `${label}: gl_FragColor`).not.toContain("gl_FragColor");
        expect(wgslSource, `${label}: swizzle assign color.rgb`).not.toContain("color.rgb =");
        expect(wgslSource, `${label}: swizzle assign color.a`).not.toContain("color.a =");
      };

      // 1. VrmMtoonMaterialPlugin — GLSL & WGSL
      const mtoonGlslMat = new StandardMaterial("Mtoon_GLSL", scene);
      Object.defineProperty(mtoonGlslMat, "shaderLanguage", {
        value: ShaderLanguage.GLSL,
        configurable: true,
      });
      const mtoonGlsl = new VrmMtoonMaterialPlugin(mtoonGlslMat, mtoonConfig);

      expect(mtoonGlsl.isCompatible(ShaderLanguage.GLSL)).toBe(true);
      expect(mtoonGlsl.isCompatible(ShaderLanguage.WGSL)).toBe(true);
      expect(mtoonGlsl.isCompatible(99 as ShaderLanguage)).toBe(false);

      const mtoonGlslUniforms = mtoonGlsl.getUniforms(ShaderLanguage.GLSL);
      expect(mtoonGlslUniforms.ubo).toHaveLength(10);
      expect(mtoonGlslUniforms.fragment).toContain("uniform vec4 uMtoonShadeColor;");
      expect(mtoonGlsl.getCustomCode("vertex", ShaderLanguage.GLSL)?.["CUSTOM_VERTEX_DEFINITIONS"]).toContain(
        "varying vec2 vMtoonUV;",
      );
      expect(mtoonGlsl.getCustomCode("fragment", ShaderLanguage.GLSL)?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain(
        "texture2D(mtoonShadeSampler",
      );

      const mtoonWgslMat = new StandardMaterial("Mtoon_WGSL", scene);
      Object.defineProperty(mtoonWgslMat, "shaderLanguage", {
        value: ShaderLanguage.WGSL,
        configurable: true,
      });
      const mtoonWgsl = new VrmMtoonMaterialPlugin(mtoonWgslMat, mtoonConfig);

      const mtoonWgslUniforms = mtoonWgsl.getUniforms(ShaderLanguage.WGSL);
      expect(mtoonWgslUniforms.ubo).toHaveLength(10);
      expect(mtoonWgslUniforms.fragment).toBeUndefined();
      // Default zero-arg getUniforms() also respects the material's WGSL shaderLanguage!
      expect(mtoonWgsl.getUniforms().fragment).toBeUndefined();

      const mtoonWgslVert = mtoonWgsl.getCustomCode("vertex", ShaderLanguage.WGSL);
      const mtoonWgslFrag = mtoonWgsl.getCustomCode("fragment", ShaderLanguage.WGSL);
      expect(mtoonWgslVert?.["CUSTOM_VERTEX_DEFINITIONS"]).toContain("varying vMtoonUV: vec2f;");
      expect(mtoonWgslVert?.["CUSTOM_VERTEX_MAIN_END"]).toContain("vertexOutputs.vMtoonUV = uvUpdated;");
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_DEFINITIONS"]).toContain("var mtoonShadeSampler: texture_2d<f32>;");
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("fragmentInputs.vMtoonUV");
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("uniforms.uMtoonShadeColor.rgb");
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain(
        "textureSample(mtoonShadeSampler, mtoonShadeSamplerSampler, mtoonUV)",
      );
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("scene.view[0][1]");
      expect(mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain(
        "color = vec4f(clamp(mtoonCol, vec3f(0.0), vec3f(1.5)), color.a);",
      );
      assertNoGlslLeakage(
        [
          mtoonWgslVert?.["CUSTOM_VERTEX_DEFINITIONS"] ?? "",
          mtoonWgslVert?.["CUSTOM_VERTEX_MAIN_END"] ?? "",
          mtoonWgslFrag?.["CUSTOM_FRAGMENT_DEFINITIONS"] ?? "",
          mtoonWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"] ?? "",
        ].join("\n"),
        "VrmMtoonMaterialPlugin(WGSL)",
      );
      expect(mtoonWgsl.getCustomCode("vertex", 99 as ShaderLanguage)).toBeNull();
      expect(mtoonWgsl.getCustomCode("fragment", 99 as ShaderLanguage)).toBeNull();

      // 2. CortanaHologramPlugin — GLSL & WGSL
      const holoGlslMat = new StandardMaterial("Holo_GLSL", scene);
      Object.defineProperty(holoGlslMat, "shaderLanguage", {
        value: ShaderLanguage.GLSL,
        configurable: true,
      });
      const holoGlsl = new CortanaHologramPlugin(holoGlslMat, DEFAULT_CORTANA_HOLOGRAM_OPTIONS);
      holoGlsl.setEnabled(true);

      expect(holoGlsl.isCompatible(ShaderLanguage.GLSL)).toBe(true);
      expect(holoGlsl.isCompatible(ShaderLanguage.WGSL)).toBe(true);
      expect(holoGlsl.isCompatible(99 as ShaderLanguage)).toBe(false);

      const holoGlslUniforms = holoGlsl.getUniforms(ShaderLanguage.GLSL);
      expect(holoGlslUniforms.ubo).toHaveLength(4);
      expect(holoGlslUniforms.fragment).toContain("uniform vec4 uHoloTint;");
      expect(holoGlsl.getCustomCode("fragment", ShaderLanguage.GLSL)?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain(
        "vec3 holoN = normalize(normalW);",
      );

      const holoWgslMat = new StandardMaterial("Holo_WGSL", scene);
      Object.defineProperty(holoWgslMat, "shaderLanguage", {
        value: ShaderLanguage.WGSL,
        configurable: true,
      });
      const holoWgsl = new CortanaHologramPlugin(holoWgslMat, DEFAULT_CORTANA_HOLOGRAM_OPTIONS);
      holoWgsl.setEnabled(true);

      const holoWgslUniforms = holoWgsl.getUniforms(ShaderLanguage.WGSL);
      expect(holoWgslUniforms.ubo).toHaveLength(4);
      expect(holoWgslUniforms.fragment).toBeUndefined();
      expect(holoWgsl.getUniforms().fragment).toBeUndefined();

      expect(holoWgsl.getCustomCode("vertex", ShaderLanguage.WGSL)).toBeNull();
      const holoWgslFrag = holoWgsl.getCustomCode("fragment", ShaderLanguage.WGSL);
      expect(holoWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("fragmentInputs.vPositionW.y");
      expect(holoWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("uniforms.uHoloTint.rgb");
      expect(holoWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain("uniforms.uHoloParams.x");
      expect(holoWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"]).toContain(
        "color = vec4f(clamp(holoColor, vec3f(0.0), vec3f(2.0)), color.a * holoAlpha);",
      );
      assertNoGlslLeakage(
        holoWgslFrag?.["CUSTOM_FRAGMENT_BEFORE_FOG"] ?? "",
        "CortanaHologramPlugin(WGSL)",
      );
      expect(holoWgsl.getCustomCode("fragment", 99 as ShaderLanguage)).toBeNull();

      // 3. Standalone WGSL shaders registered cleanly with zero GLSL leaks & valid smoothstep bounds
      const stageGfxUrl = pathToFileURL(
        join(import.meta.dirname, "../src/renderer/src/stageGraphicsBackend.ts"),
      ).href;
      const stageGfx = (await import(stageGfxUrl)) as {
        verifyRegisteredStageWgslShaders: () => boolean;
      };
      expect(registerHologramWgslShaders()).toBe(true);
      expect(stageGfx.verifyRegisteredStageWgslShaders()).toBe(true);
      assertNoGlslLeakage(VRM_MTOON_VERTEX_WGSL, "VRM_MTOON_VERTEX_WGSL");
      assertNoGlslLeakage(VRM_MTOON_FRAGMENT_WGSL, "VRM_MTOON_FRAGMENT_WGSL");
      assertNoGlslLeakage(CORTANA_FOOT_RING_VERTEX_WGSL, "CORTANA_FOOT_RING_VERTEX_WGSL");
      assertNoGlslLeakage(CORTANA_FOOT_RING_FRAGMENT_WGSL, "CORTANA_FOOT_RING_FRAGMENT_WGSL");
      expect(VRM_MTOON_VERTEX_WGSL).toContain("fn main(input : VertexInputs) -> FragmentInputs");
      expect(VRM_MTOON_FRAGMENT_WGSL).toContain("fn main(input : FragmentInputs) -> FragmentOutputs");
      expect(CORTANA_FOOT_RING_VERTEX_WGSL).toContain("fn main(input : VertexInputs) -> FragmentInputs");
      expect(CORTANA_FOOT_RING_FRAGMENT_WGSL).toContain("fn main(input : FragmentInputs) -> FragmentOutputs");
      expect(CORTANA_FOOT_RING_FRAGMENT_WGSL).not.toContain("smoothstep(0.55, 0.0");
      expect(CORTANA_FOOT_RING_FRAGMENT_WGSL).not.toContain("smoothstep(1.0, 0.72");
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});
