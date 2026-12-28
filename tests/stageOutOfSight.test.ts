import type { BaseWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { ConfigSchema, type ConfigStore } from "../src/core/config.ts";
import { attachStageWindowAuxEvents } from "../src/main/bootstrap/stageWindowOps.ts";
import { emitStagePresenceBundle } from "../src/main/bootstrap/workbenchAndTrayDeps.ts";
import { createStageSubsystems } from "../src/main/index/stageSubsystems.ts";
import type { StageSubsystemsContext } from "../src/main/index/types.ts";
import type { StageWindow } from "../src/main/stageWindow.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** Her window as Electron tells of it: a minimised window still counts as visible. */
class FakeWindow {
  shown = true;
  minimised = false;
  destroyed = false;
  private readonly listeners = new Map<string, () => void>();
  on(event: string, listener: () => void): this {
    this.listeners.set(event, listener);
    return this;
  }
  tell(event: string): void {
    this.listeners.get(event)?.();
  }
  isVisible(): boolean {
    return this.shown;
  }
  isMinimized(): boolean {
    return this.minimised;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

function presenceOf(window: FakeWindow | null): { visible: boolean } {
  const sent = new Map<string, unknown>();
  type Bundle = Parameters<typeof emitStagePresenceBundle>[0];
  emitStagePresenceBundle({
    config: { value: ConfigSchema.parse({}) } as ConfigStore,
    daemon: null,
    mainWindow: window as unknown as BaseWindow | null,
    attachedMode: false,
    attachedPresence: null,
    brainAsleep: false,
    webcamPausedReason: null,
    perchStatus: { state: "off" } as Bundle["perchStatus"],
    liveSubtitlesController: null,
    latestContextTainted: false,
    setLatestContextTainted: () => undefined,
    latestPerchTelemetry: {} as Bundle["latestPerchTelemetry"],
    latestSubtitlesTelemetry: {} as Bundle["latestSubtitlesTelemetry"],
    latestPluginSandboxTelemetry: {} as Bundle["latestPluginSandboxTelemetry"],
    sendToWindow: (channel, payload) => void sent.set(channel, payload),
    sendCustomBrainTelemetry: () => undefined,
  });
  return sent.get("stage:presence") as { visible: boolean };
}

describe("her window out of sight", () => {
  it("tells her page to stop drawing when hidden or minimised, and to go on afterwards", () => {
    const window = new FakeWindow();
    const told: boolean[] = [];
    const synced = { webcam: 0, gaze: 0 };
    attachStageWindowAuxEvents(
      { window, contents: { on: () => undefined } } as unknown as StageWindow,
      {
        isQuitting: () => false,
        isRecreatingWindow: () => false,
        isAttachedMode: () => false,
        getWindowPerchController: () => null,
        getWorkPresence: () => null,
        onMainWindowClosed: () => undefined,
        syncMainWebcamStatus: () => (synced.webcam += 1),
        syncDesktopCursorGazeTimer: () => (synced.gaze += 1),
        sendPresence: () => told.push(presenceOf(window).visible),
        resyncMarks: () => undefined,
      },
    );
    window.minimised = true;
    window.tell("minimize");
    window.minimised = false;
    window.tell("restore");
    window.shown = false;
    window.tell("hide");
    window.shown = true;
    window.tell("show");
    expect(told).toEqual([false, true, false, true]);
    expect(synced).toEqual({ webcam: 4, gaze: 4 });
  });

  it("counts as out of sight with no window or a destroyed one", () => {
    const gone = new FakeWindow();
    gone.destroyed = true;
    expect(presenceOf(gone).visible).toBe(false);
    expect(presenceOf(null).visible).toBe(false);
  });

  it("pauses the camera while minimised, as while hidden", () => {
    const window = new FakeWindow();
    const { currentWebcamPauseReason } = createStageSubsystems({
      getMainWindow: () => window,
      isFullscreenGameActive: () => false,
      getGameWatch: () => null,
      isScreenLocked: () => false,
      config: { value: ConfigSchema.parse({}) },
    } as unknown as StageSubsystemsContext);
    expect(currentWebcamPauseReason()).toBeNull();
    window.minimised = true;
    expect(currentWebcamPauseReason()).toBe("hidden");
    window.minimised = false;
    window.shown = false;
    expect(currentWebcamPauseReason()).toBe("hidden");
  });
});
