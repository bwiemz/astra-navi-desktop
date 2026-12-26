import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateMediaPermissionCheck,
  evaluateMediaPermissionRequest,
  isTrustedAppOrigin,
  resolveWebcamPauseReason,
} from "../src/main/windowSecurity.ts";
import {
  evaluateLayeredSpritePose,
  type LayeredSpriteRigManifest,
} from "../src/shared/avatar2d.ts";
import { computeWebcamParallaxOffset, PresenceTracker } from "../src/shared/spatialStage.ts";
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

describe("Webcam presence on the real stage — permission gating, renderer IPC & Settings UI", () => {
  it("denies camera access by default and enforces trusted app origin and explicit opt-in in Electron permission handlers", () => {
    const APP_ORIGIN = "astranavi://app";

    // Custom scheme origin matching rejects spoofs, credentials, opaque URIs, and foreign origins.
    expect(isTrustedAppOrigin("astranavi://app", APP_ORIGIN)).toBe(true);
    expect(isTrustedAppOrigin("astranavi://app/", APP_ORIGIN)).toBe(true);
    expect(isTrustedAppOrigin("astranavi://app/index.html", APP_ORIGIN)).toBe(true);
    expect(isTrustedAppOrigin("astranavi://app.evil.example/", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("astranavi://user@app/", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("astranavi://app:8080/", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("astranavi:app", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("https://evil.example", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("http://localhost:3000", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("file:///index.html", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("null", APP_ORIGIN)).toBe(false);
    expect(isTrustedAppOrigin("", APP_ORIGIN)).toBe(false);

    // Default-off: camera ("video") is strictly DENIED even from the trusted main window.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "astranavi://app/index.html",
        securityOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaTypes: ["video"],
        webcamPresenceAllowed: false,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaType: "video",
        webcamPresenceAllowed: false,
      }),
    ).toBe(false);

    // Combined audio+video request is also DENIED when webcamPresenceAllowed is false.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["audio", "video"],
        webcamPresenceAllowed: false,
      }),
    ).toBe(false);

    // Microphone ("audio") remains allowed for trusted main window even while webcam is off.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["audio"],
        webcamPresenceAllowed: false,
      }),
    ).toBe(true);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaType: "audio",
        webcamPresenceAllowed: false,
      }),
    ).toBe(true);

    // Opt-in enabled: camera ("video") is allowed strictly from trusted window + trusted main frame.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "astranavi://app/index.html",
        securityOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaTypes: ["video"],
        webcamPresenceAllowed: true,
      }),
    ).toBe(true);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingOrigin: "astranavi://app/",
        isMainFrame: true,
        mediaType: "video",
        webcamPresenceAllowed: true,
      }),
    ).toBe(true);

    // Fail-closed on foreign origin, untrusted window, subframes, unknown mediaType, empty mediaTypes, or non-media.
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: false,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["video"],
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        contentsUrl: "astranavi://app/index.html",
        requestingUrl: "https://evil.example/page",
        mediaTypes: ["video"],
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingUrl: "astranavi://app/index.html",
        isMainFrame: false,
        mediaTypes: ["video"],
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: [],
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionRequest({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "display-capture",
        requestingUrl: "astranavi://app/index.html",
        mediaTypes: ["video"],
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingOrigin: "astranavi://app/",
        mediaType: "unknown",
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);
    expect(
      evaluateMediaPermissionCheck({
        isTrustedWindow: true,
        appOrigin: APP_ORIGIN,
        permission: "media",
        requestingOrigin: "astranavi://app/",
        embeddingOrigin: "https://evil.example",
        mediaType: "video",
        webcamPresenceAllowed: true,
      }),
    ).toBe(false);

    // Pause reason evaluation covers Hands-Off, screen lock, Game Mode, and hidden window.
    expect(
      resolveWebcamPauseReason({
        windowVisible: true,
        gameActive: false,
        handsOff: false,
        screenLocked: false,
      }),
    ).toBe(null);
    expect(
      resolveWebcamPauseReason({
        windowVisible: true,
        gameActive: false,
        handsOff: true,
        screenLocked: false,
      }),
    ).toBe("hands-off");
    expect(
      resolveWebcamPauseReason({
        windowVisible: true,
        gameActive: false,
        handsOff: false,
        screenLocked: true,
      }),
    ).toBe("screen-locked");
    expect(
      resolveWebcamPauseReason({
        windowVisible: true,
        gameActive: true,
        handsOff: false,
        screenLocked: false,
      }),
    ).toBe("game-mode");
    expect(
      resolveWebcamPauseReason({
        windowVisible: false,
        gameActive: false,
        handsOff: false,
        screenLocked: false,
      }),
    ).toBe("hidden");
  });

  it("keeps webcam presence off on default companion boot, enables on opt-in, pauses in Game Mode or Hands-Off, and stops on unload", async () => {
    companionPage = await openCompanionPage();
    const stage = standInStage();

    // Default boot: webcamPresence is strictly OFF, never invokes setWebcamPresenceEnabled(true).
    expect(companionPage.config.value.webcamPresence).toBe(false);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([]);
    expect(companionPage.queryAll('.badge[data-kind="webcam-presence"]')).toHaveLength(0);

    // Opt-in enabled via config -> app:state + stage:presence -> calls setWebcamPresenceEnabled(true).
    await companionPage.config.update({ webcamPresence: true });
    companionPage.pushAppState();
    companionPage.pushPresence();
    await companionPage.settle();

    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true]]);
    expect(companionPage.queryAll('.badge[data-kind="webcam-presence"]')).toHaveLength(1);
    expect(companionPage.webcamStatuses.at(-1)).toMatchObject({
      enabled: true,
      state: "active",
      pauseReason: null,
    });

    // Game Mode active -> immediately calls setWebcamPresenceEnabled(false) and reports paused.
    companionPage.pushPresence({ webcamPausedReason: "game-mode", asleep: true, asleepFor: "Hades" });
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false]]);
    expect(companionPage.webcamStatuses.at(-1)).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "game-mode",
    });

    // Game Mode ends -> cleanly re-enables webcam presence.
    companionPage.pushPresence({ webcamPausedReason: null, asleep: false });
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false], [true]]);

    // Hands-Off kill switch -> immediately pauses webcam presence and aligns stage pause status.
    companionPage.click("tb-hands-off");
    await companionPage.settle();
    expect(companionPage.config.value.handsOff).toBe(true);
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([[true], [false], [true], [false]]);
    expect(stage.getWebcamPresenceStatus()).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "hands-off",
    });
    expect(companionPage.webcamStatuses.at(-1)).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "hands-off",
    });

    // Release Hands-Off -> resumes webcam presence, then window hide pauses it.
    companionPage.click("tb-hands-off");
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([
      [true],
      [false],
      [true],
      [false],
      [true],
    ]);

    companionPage.pushPresence({ visible: false, webcamPausedReason: "hidden" });
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toEqual([
      [true],
      [false],
      [true],
      [false],
      [true],
      [false],
    ]);
    expect(companionPage.webcamStatuses.at(-1)).toMatchObject({
      enabled: true,
      state: "paused",
      pauseReason: "hidden",
    });

    // Show again, then simulate window unload (`pagehide` + `beforeunload`) -> disables and disposes once cleanly.
    companionPage.pushPresence({ visible: true, webcamPausedReason: null });
    await companionPage.settle();
    companionPage.window.dispatchEvent(new companionPage.window.Event("pagehide"));
    companionPage.window.dispatchEvent(new companionPage.window.Event("beforeunload"));
    await companionPage.settle();
    const callsAtUnload = stage.callsOf("setWebcamPresenceEnabled").length;
    expect(stage.callsOf("setWebcamPresenceEnabled").at(-1)).toEqual([false]);
    expect(stage.callsOf("dispose")).toHaveLength(1);

    // Delayed presence/state IPC arriving after unload must NEVER re-enable webcam on the disposed stage.
    companionPage.pushPresence({ visible: true, webcamPausedReason: null });
    companionPage.pushAppState();
    await companionPage.settle();
    expect(stage.callsOf("setWebcamPresenceEnabled")).toHaveLength(callsAtUnload);
    expect(stage.callsOf("dispose")).toHaveLength(1);
  }, testLimit(20_000));

  it("toggles webcamPresence through the real Settings page and displays live active, paused, no-camera, and denied statuses", async () => {
    settingsPage = await openSettingsPage();

    // Default-off on a new install.
    expect(settingsPage.config.value.webcamPresence).toBe(false);
    expect(settingsPage.input("webcamPresence").checked).toBe(false);
    // The switch itself says that it is off: nothing is written under it.
    expect(settingsPage.text("webcamPresence-status")).toBe("");
    expect(settingsPage.byId("webcamPresence-status").dataset["state"]).toBe("off");

    // Enabling in Settings persists to config and updates UI.
    settingsPage.click("webcamPresence");
    await settingsPage.settle();
    expect(settingsPage.config.value.webcamPresence).toBe(true);
    expect(settingsPage.input("webcamPresence").checked).toBe(true);
    expect((await settingsPage.savedConfig())["webcamPresence"]).toBe(true);

    // Live status pushes from main/stage render cleanly (active, no camera, permission denied, paused).
    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "active",
      detail: "Active — tracking presence & head parallax in RAM only.",
      present: true,
      pauseReason: null,
    });
    await settingsPage.settle();
    const statusEl = settingsPage.byId("webcamPresence-status");
    expect(statusEl.dataset["state"]).toBe("active");
    expect(statusEl.classList.contains("failed")).toBe(false);
    expect(statusEl.textContent).toContain("tracking presence & head parallax");

    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "unavailable",
      detail: "No camera detected. Connect a webcam and toggle again.",
      present: false,
      pauseReason: null,
    });
    await settingsPage.settle();
    expect(statusEl.dataset["state"]).toBe("unavailable");
    expect(statusEl.classList.contains("failed")).toBe(true);
    expect(statusEl.textContent).toContain("No camera detected");

    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "denied",
      detail: "Camera access was denied. Check OS or app camera permissions.",
      present: false,
      pauseReason: null,
    });
    await settingsPage.settle();
    expect(statusEl.dataset["state"]).toBe("denied");
    expect(statusEl.classList.contains("failed")).toBe(true);
    expect(statusEl.textContent).toContain("denied");

    settingsPage.controller.sendWebcamStatus({
      enabled: true,
      state: "paused",
      detail: "Paused during Game Mode (camera released).",
      present: false,
      pauseReason: "game-mode",
    });
    await settingsPage.settle();
    expect(statusEl.dataset["state"]).toBe("paused");
    expect(statusEl.classList.contains("failed")).toBe(false);
    expect(statusEl.textContent).toContain("Game Mode");

    // Applying the "Companion" privacy posture disables webcamPresence cleanly.
    const companionPreset = POSTURE_PRESETS.find((p) => p.id === "companion");
    expect(companionPreset?.patch.webcamPresence).toBe(false);
    settingsPage.click(settingsPage.query('.posture-btn[data-posture="companion"]'));
    await settingsPage.settle();
    expect(settingsPage.config.value.webcamPresence).toBe(false);
    expect(settingsPage.input("webcamPresence").checked).toBe(false);
  }, testLimit(20_000));

  it("applies depth-layered webcam parallax cleanly to 2D layered-sprite rigs while staying zero when absent", () => {
    const manifest: LayeredSpriteRigManifest = {
      version: 1,
      name: "test-2d-rig",
      width: 512,
      height: 512,
      layers: [
        { id: "base", asset: "base.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "base" },
        { id: "eyes", asset: "eyes.png", zIndex: 2, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "eyes" },
      ],
      visemeAssets: {},
      moodOverlays: {},
    };

    const neutral = evaluateLayeredSpritePose(manifest, {
      mood: "neutral",
      visemes: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      blink: 0,
      gazeX: 0,
      gazeY: 0,
    });
    expect(neutral[0]?.translateX).toBe(0);
    expect(neutral[1]?.translateX).toBe(0);

    // Feed PresenceTracker -> computeWebcamParallaxOffset -> 2D sprite pose.
    const tracker = new PresenceTracker({ enabled: true, presentConfirmMs: 0, motionThreshold: 0.03 });
    const w = 16;
    const h = 12;
    const bg = new Uint8Array(w * h).fill(60);
    const leanRight = new Uint8Array(bg);
    for (let y = 2; y < 8; y += 1) {
      for (let x = 1; x < 4; x += 1) leanRight[y * w + x] = 220;
    }
    tracker.processFrame(bg, w, h, 1000);
    const update = tracker.processFrame(leanRight, w, h, 1200);
    expect(update.present).toBe(true);
    expect(update.gazeTarget).not.toBeNull();
    const parallax = computeWebcamParallaxOffset(update.gazeTarget);
    expect(parallax.offsetX).toBeGreaterThan(0);

    const shifted = evaluateLayeredSpritePose(manifest, {
      mood: "neutral",
      visemes: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      blink: 0,
      gazeX: 0,
      gazeY: 0,
      parallax,
    });
    const [baseLayer, eyesLayer] = shifted;
    if (!baseLayer || !eyesLayer) throw new Error("Expected evaluated 2D layers");
    expect(baseLayer.translateX).toBeGreaterThan(0);
    expect(eyesLayer.translateX).toBeGreaterThan(baseLayer.translateX);
    expect(eyesLayer.rotateDeg).toBeGreaterThan(baseLayer.rotateDeg);
  });
});
