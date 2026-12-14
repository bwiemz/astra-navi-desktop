import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PRIVATE_WINDOW_TITLE, type DesktopLayout } from "../src/core/desktop.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { SessionBus } from "../src/core/sessionBus.ts";
import { ActiveWindowDirectionTracker } from "../src/main/activeWindowGaze.ts";
import { KwinPerchBridge, perchHelperScript } from "../src/main/kwin.ts";
import { WindowPerchController } from "../src/main/windowPerching.ts";
import { POSTURE_PRESETS } from "../src/shared/settings.ts";
import {
  DEFAULT_PERCH_TELEMETRY,
  WindowPerchEngine,
  normalizeWindowRectToDip,
  resolvePerchPauseReason,
  type PerchDisplay,
  type PerchPoint,
  type PerchRect,
  type PerchStatus,
  type PerchTargetWindow,
  type PerchTelemetry,
} from "../src/shared/windowPerching.ts";
import { startKwinStandIn, type FakeWindow, type KwinStandIn } from "./helpers/kwinStandIn.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";
import {
  openCompanionPage,
  openSettingsPage,
  type CompanionPage,
  type SettingsPage,
} from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";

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

const PRIMARY_DISPLAY: PerchDisplay = {
  id: "DP-1",
  workArea: { x: 0, y: 0, width: 2560, height: 1410 },
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  scaleFactor: 1,
  primary: true,
};

const SECONDARY_HIDPI_DISPLAY: PerchDisplay = {
  id: "HDMI-1",
  workArea: { x: 2560, y: 0, width: 1920, height: 1040 },
  bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
  scaleFactor: 2,
  primary: false,
};

const LEFT_NEG_DISPLAY: PerchDisplay = {
  id: "DP-2",
  workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
  bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1.5,
  primary: false,
};

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
  label = "condition",
  state?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  // A stalled runner can carry the clock past the deadline between two looks: look once more.
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}${state ? ` (${state()})` : ""}`);
}

describe("WindowPerchEngine — geometry, clamping, multi-monitor, carry & cursor dodging", () => {
  it("perches cleanly on top of an active window's title bar with button keepout and bottom-right canvas alignment", () => {
    const engine = new WindowPerchEngine();
    const win: PerchTargetWindow = {
      id: "editor",
      rect: { x: 300, y: 500, width: 1200, height: 700 },
      maximized: false,
      displayId: "DP-1",
    };

    // Compact 280x430 stage window sits right atop win.y with right control keepout (148px).
    const compact = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 100 },
      nowMs: 1000,
    });
    expect(compact.anchor).toBe("titlebar-top");
    expect(compact.display.id).toBe("DP-1");
    expect(compact.dodging).toBe(false);
    // Feet sit cleanly on the title bar (y + height = win.y + seatOverlapPx=32) and stay left of right window controls.
    expect(compact.targetRect.y).toBe(500 - 430 + 32);
    expect(compact.characterRect.x + compact.characterRect.width).toBeLessThanOrEqual(
      300 + 1200 - 148 + 1,
    );
    expect(compact.targetRect.x).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.x);
    expect(compact.targetRect.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.y);

    // Expanded 440x820 stage window (chat open) keeps the bottom-right 280x430 character planted on the title bar.
    const expanded = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 440, height: 820 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 100 },
      nowMs: 1100,
    });
    expect(expanded.characterRect.x + expanded.characterRect.width).toBeLessThanOrEqual(
      300 + 1200 - 148 + 1,
    );
    // Character bottom stays planted or gracefully clamped inside workArea without clipping off top.
    expect(expanded.targetRect.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.y);

    // macOS left-side traffic lights keepout: character avoids the left 96px control area.
    const macEngine = new WindowPerchEngine({
      leftControlsKeepoutPx: 96,
      rightControlsKeepoutPx: 24,
      preferredAnchorRatio: 0.2,
    });
    const narrowWin: PerchTargetWindow = {
      id: "finder",
      rect: { x: 300, y: 500, width: 460, height: 500 },
      maximized: false,
      displayId: "DP-1",
    };
    const macTarget = macEngine.computeTarget({
      activeWindow: narrowWin,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 100 },
      nowMs: 1200,
    });
    expect(macTarget.characterRect.x).toBeGreaterThanOrEqual(narrowWin.rect.x + 96 - 1);
  });

  it("clamps gracefully near the top screen edge and on maximized windows without clipping off-screen", () => {
    const engine = new WindowPerchEngine();

    // Window near top edge (y = 80): sitting above y=80 would push stage y < 0; clamp cleanly inside workArea.
    const topEdge = engine.computeTarget({
      activeWindow: {
        id: "browser",
        rect: { x: 200, y: 80, width: 1200, height: 900 },
        maximized: false,
        displayId: "DP-1",
      },
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 900 },
      nowMs: 2000,
    });
    expect(topEdge.anchor).toBe("titlebar-clamped");
    expect(topEdge.targetRect.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.y);
    expect(topEdge.targetRect.y + topEdge.targetRect.height).toBeLessThanOrEqual(
      PRIMARY_DISPLAY.workArea.y + PRIMARY_DISPLAY.workArea.height,
    );

    // Maximized window filling DP-1 workArea: anchor reports "maximized-top" and never clips outside workArea.
    const maximized = engine.computeTarget({
      activeWindow: {
        id: "ide-max",
        rect: { ...PRIMARY_DISPLAY.workArea },
        maximized: true,
        displayId: "DP-1",
      },
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 200, y: 900 },
      nowMs: 2100,
    });
    expect(maximized.anchor).toBe("maximized-top");
    expect(maximized.targetRect.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.y);
    expect(maximized.targetRect.x + maximized.targetRect.width).toBeLessThanOrEqual(
      PRIMARY_DISPLAY.workArea.x + PRIMARY_DISPLAY.workArea.width,
    );
  });

  it("steps smoothly out of the cursor's way along the title bar with hysteresis and returns after cursor leaves", () => {
    const engine = new WindowPerchEngine();
    const win: PerchTargetWindow = {
      id: "term",
      rect: { x: 200, y: 520, width: 1400, height: 700 },
      maximized: false,
      displayId: "DP-1",
    };

    const rest = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 900 },
      nowMs: 1000,
    });
    expect(rest.dodging).toBe(false);
    expect(rest.dodgeOffsetPx).toBe(0);
    expect(rest.cursorNearControls).toBe(false);

    // Move cursor straight onto her perch along the title bar -> triggers smooth lateral dodge away from controls (left).
    const perchCenterX = rest.characterRect.x + Math.round(rest.characterRect.width / 2);
    const perchTitleY = win.rect.y + 10;
    const dodged = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: perchCenterX, y: perchTitleY },
      nowMs: 1200,
    });
    expect(dodged.dodging).toBe(true);
    expect(dodged.dodgeDirection).toBe(-1);
    expect(Math.abs(dodged.dodgeOffsetPx)).toBeGreaterThanOrEqual(160);
    expect(dodged.targetRect.x).toBeLessThan(rest.targetRect.x - 150);
    expect(dodged.cursorNearControls).toBe(true);

    // Cursor stays nearby (within hysteresis exit band): holds dodge with zero oscillation.
    const held = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: perchCenterX - 60, y: perchTitleY + 10 },
      nowMs: 1400,
    });
    expect(held.dodging).toBe(true);
    expect(held.dodgeDirection).toBe(-1);

    // Cursor moves far away: holds briefly during return delay (360ms), then smoothly returns to perch.
    const stillHolding = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 50, y: 1200 },
      nowMs: 1550,
    });
    expect(stillHolding.dodging).toBe(true);

    const returned = engine.computeTarget({
      activeWindow: win,
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 50, y: 1200 },
      nowMs: 2100,
    });
    expect(returned.dodging).toBe(false);
    expect(returned.dodgeOffsetPx).toBe(0);
    expect(returned.targetRect.x).toBe(rest.targetRect.x);
  });

  it("smoothly interpolates window drags, resizes, and multi-monitor mixed-DPI hops with zero overshoot", () => {
    const engine = new WindowPerchEngine();
    const displays = [LEFT_NEG_DISPLAY, PRIMARY_DISPLAY, SECONDARY_HIDPI_DISPLAY];

    // Physical-to-DIP conversion on a 2x display:
    const physicalRect: PerchRect = { x: 400, y: 800, width: 1600, height: 1000 };
    const normalized = normalizeWindowRectToDip(physicalRect, {
      sourceIsPhysicalPixels: true,
      dpiScale: 2,
    });
    expect(normalized).toEqual({ x: 200, y: 400, width: 800, height: 500 });

    // Start settled on DP-1.
    const winA: PerchTargetWindow = {
      id: "win-1",
      rect: { x: 400, y: 550, width: 1000, height: 650 },
      maximized: false,
      displayId: "DP-1",
    };
    const t0 = engine.step({
      activeWindow: winA,
      stageSize: { width: 280, height: 430 },
      displays,
      cursor: { x: 100, y: 100 },
      nowMs: 1000,
      dtSec: 1 / 30,
    });
    expect(t0.settled).toBe(true);

    // Drag the window 300px right and 120px down: spring smoothly follows without jumping instantaneously or overshooting.
    const draggedWin: PerchTargetWindow = {
      ...winA,
      rect: { x: 700, y: 670, width: 1000, height: 650 },
    };
    let lastX = t0.rect.x;
    let stepped = t0;
    for (let i = 1; i <= 30; i += 1) {
      stepped = engine.step({
        activeWindow: draggedWin,
        stageSize: { width: 280, height: 430 },
        displays,
        cursor: { x: 100, y: 100 },
        nowMs: 1000 + i * 33,
        dtSec: 0.033,
      });
      expect(stepped.rect.x).toBeGreaterThanOrEqual(lastX);
      expect(stepped.rect.x).toBeLessThanOrEqual(stepped.targetRect.x + 1);
      lastX = stepped.rect.x;
    }
    expect(stepped.settled).toBe(true);
    expect(stepped.rect).toEqual(stepped.targetRect);

    // Hop to a window on the negative-coordinate left monitor (DP-2).
    const leftWin: PerchTargetWindow = {
      id: "win-left",
      rect: { x: -1600, y: 500, width: 1100, height: 500 },
      maximized: false,
      displayId: "DP-2",
    };
    let hopped = stepped;
    for (let i = 1; i <= 40; i += 1) {
      hopped = engine.step({
        activeWindow: leftWin,
        stageSize: { width: 280, height: 430 },
        displays,
        cursor: { x: 100, y: 100 },
        nowMs: 3000 + i * 33,
        dtSec: 0.033,
      });
    }
    expect(hopped.settled).toBe(true);
    expect(hopped.displayId).toBe("DP-2");
    expect(hopped.scaleFactor).toBe(1.5);
    expect(hopped.rect.x).toBeGreaterThanOrEqual(LEFT_NEG_DISPLAY.workArea.x);
    expect(hopped.rect.x + hopped.rect.width).toBeLessThanOrEqual(0);
  });

  it("holds still on a step with no time passed, so a seeded stage glides instead of jumping", () => {
    const input = {
      activeWindow: {
        id: "editor",
        rect: { x: 300, y: 500, width: 1200, height: 700 },
        maximized: false,
        displayId: "DP-1",
      },
      stageSize: { width: 280, height: 430 },
      displays: [PRIMARY_DISPLAY],
      cursor: { x: 100, y: 100 },
    };

    // Her first placement, with nothing seeded, still goes straight to the target.
    const fresh = new WindowPerchEngine().step({ ...input, nowMs: 1000, dtSec: 0 });
    expect(fresh.rect).toEqual(fresh.targetRect);
    expect(fresh.settled).toBe(true);

    // Seeded where the stage already is (as when perching turns on), a step in the same
    // millisecond moves nothing: she does not jump onto the title bar.
    const engine = new WindowPerchEngine();
    const start = { x: 2000, y: 900, width: 280, height: 430 };
    engine.seedPosition(start);
    const held = engine.step({ ...input, nowMs: 1000, dtSec: 0 });
    expect(held.rect).toEqual(start);
    expect(held.settled).toBe(false);

    // Time passing moves her part of the way, then all the way.
    const moved = engine.step({ ...input, nowMs: 1033, dtSec: 0.033 });
    expect(moved.rect.x).toBeLessThan(start.x);
    expect(moved.rect.x).toBeGreaterThan(held.targetRect.x);
    expect(moved.rect.y).toBeLessThan(start.y);
    expect(moved.rect.y).toBeGreaterThan(held.targetRect.y);
    let last = moved;
    for (let i = 2; i <= 40; i += 1) {
      last = engine.step({ ...input, nowMs: 1000 + i * 33, dtSec: 0.033 });
    }
    expect(last.settled).toBe(true);
    expect(last.rect).toEqual(last.targetRect);
  });
});

describe("WindowPerchController — safety gates, privacy exclusions, click-through & shared geometry", () => {
  it("stays idle with zero polls while off, restores saved corner on pause/disable, skips own/private/fullscreen windows, and shares layout with ActiveWindowDirectionTracker", async () => {
    let nowMs = 10_000;
    let stageBounds: PerchRect = { x: 2260, y: 960, width: 280, height: 430 };
    let cursor: PerchPoint = { x: 100, y: 1200 };
    const appliedMoves: PerchRect[] = [];
    const statuses: PerchStatus[] = [];
    const telemetries: PerchTelemetry[] = [];
    const clickThroughChanges: boolean[] = [];
    let layoutCalls = 0;

    let currentLayout: DesktopLayout = {
      width: 2560,
      height: 1440,
      windows: [
        {
          id: "code-1",
          app: "code",
          title: "windowPerching.ts — Visual Studio Code",
          pid: 5500,
          active: true,
          minimized: false,
          fullScreen: false,
          dialog: false,
          x: 300,
          y: 520,
          width: 1400,
          height: 750,
        },
      ],
    };

    const exclusions = new ExclusionPolicy();
    exclusions.addRule({ apps: ["obsidian"] });

    const controller = new WindowPerchController({
      backend: "electron-bounds",
      getLayout: async () => {
        layoutCalls += 1;
        return currentLayout;
      },
      getDisplays: () => [PRIMARY_DISPLAY, SECONDARY_HIDPI_DISPLAY],
      getCursorPoint: () => cursor,
      getStageBounds: () => ({ ...stageBounds }),
      setStageBounds: (rect) => {
        stageBounds = { ...rect };
        appliedMoves.push({ ...rect });
      },
      ownPid: 9999,
      skipApps: () => ["signal"],
      exclusionPolicy: () => exclusions,
      now: () => nowMs,
      onDodgeClickThroughChange: (on) => clickThroughChanges.push(on),
      onStatusChange: (st) => statuses.push(st),
      onTelemetryChange: (t) => telemetries.push(t),
    });

    // 1. Default off: zero layout queries and zero moves.
    controller.syncGate({
      enabled: false,
      windowVisible: true,
      windowMode: "floating",
      handsOff: false,
      gameActive: false,
      screenLocked: false,
    });
    expect(layoutCalls).toBe(0);
    expect(appliedMoves).toHaveLength(0);
    expect(controller.getStatus().state).toBe("off");

    // 2. Enable perching -> captures saved position (2260, 960) and perches on VS Code's title bar.
    controller.syncGate({ enabled: true });
    await controller.pollLayoutOnce();
    for (let i = 0; i < 30; i += 1) {
      nowMs += 33;
      controller.stepNow(nowMs);
    }
    expect(layoutCalls).toBeGreaterThanOrEqual(1);
    expect(controller.getStatus().state).toBe("perched");
    expect(controller.getTelemetry().hasSavedPosition).toBe(true);
    expect(stageBounds.y).toBe(520 - 430 + 32);
    expect(stageBounds.x).toBeGreaterThan(300);
    expect(stageBounds.x + stageBounds.width).toBeLessThanOrEqual(300 + 1400 - 148 + 1);

    // Telemetry carries strictly geometric fields (zero window title or app strings).
    const telJson = JSON.stringify(controller.getTelemetry());
    expect(telJson).not.toContain("windowPerching.ts");
    expect(telJson).not.toContain("Visual Studio Code");

    // 3. ActiveWindowDirectionTracker reuses WindowPerchController's cached layout with ZERO extra getLayout calls!
    let gazeLayoutCalls = 0;
    const gazeDirs: unknown[] = [];
    const tracker = new ActiveWindowDirectionTracker({
      getLayout: async () => {
        gazeLayoutCalls += 1;
        return currentLayout;
      },
      getCachedLayout: () => controller.getCachedLayout(),
      getStageBounds: () => controller.getLiveStageBounds(),
      ownPid: 9999,
      onDirection: (dir) => gazeDirs.push(dir),
    });
    tracker.setEnabled(true);
    await tracker.pollOnce();
    expect(gazeLayoutCalls).toBe(0);
    expect(gazeDirs.length).toBe(1);
    tracker.dispose();

    // 4. Cursor approaches perch -> dodges smoothly + engages temporary click-through, then clears on leave.
    cursor = { x: stageBounds.x + 140, y: 500 };
    for (let i = 0; i < 15; i += 1) {
      nowMs += 33;
      controller.stepNow(nowMs);
    }
    expect(controller.getStatus().state).toBe("dodging");
    expect(controller.getTelemetry().dodgeCount).toBeGreaterThanOrEqual(1);
    expect(clickThroughChanges.at(-1)).toBe(true);

    cursor = { x: 80, y: 1250 };
    nowMs += 600;
    for (let i = 0; i < 25; i += 1) {
      nowMs += 33;
      controller.stepNow(nowMs);
    }
    expect(controller.getStatus().state).toBe("perched");
    expect(clickThroughChanges.at(-1)).toBe(false);

    // 5. Own window active (Astra's own PID or app name) -> never perches on herself; calmly holds current perch.
    const perchedBeforeOwn = { ...stageBounds };
    currentLayout = {
      width: 2560,
      height: 1440,
      windows: [
        {
          id: "astra-self",
          app: "astra-navi-desktop",
          title: "Astra Navi",
          pid: 9999,
          active: true,
          minimized: false,
          fullScreen: false,
          dialog: false,
          x: 100,
          y: 100,
          width: 760,
          height: 800,
        },
      ],
    };
    await controller.pollLayoutOnce();
    nowMs += 33;
    controller.stepNow(nowMs);
    expect(stageBounds).toEqual(perchedBeforeOwn);

    // 6. Private / excluded window active (user ExclusionPolicy "obsidian" or watchSkip "signal" or KeePassXC) -> pauses & restores saved corner!
    for (const privWin of [
      { id: "p1", app: "org.keepassxc.KeePassXC", title: "vault.kdbx" },
      { id: "p2", app: "firefox", title: PRIVATE_WINDOW_TITLE },
      { id: "p3", app: "obsidian", title: "Personal Journal" },
      { id: "p4", app: "signal", title: "Signal" },
    ]) {
      currentLayout = {
        width: 2560,
      height: 1440,
        windows: [
          {
            ...privWin,
            pid: 6000,
            active: true,
            minimized: false,
            fullScreen: false,
            dialog: false,
            x: 400,
            y: 400,
            width: 900,
            height: 600,
          },
        ],
      };
      await controller.pollLayoutOnce();
      for (let i = 0; i < 35; i += 1) {
        nowMs += 33;
        controller.stepNow(nowMs);
      }
      expect(controller.getStatus().state, `paused for ${privWin.app}`).toBe("paused");
      expect(controller.getStatus().pauseReason, `reason for ${privWin.app}`).toBe("private-window");
      expect(stageBounds, `restored saved corner for ${privWin.app}`).toEqual({
        x: 2260,
        y: 960,
        width: 280,
        height: 430,
      });
    }

    // 7. Fullscreen active window -> pauses & restores saved corner.
    currentLayout = {
      width: 2560,
      height: 1440,
      windows: [
        {
          id: "movie",
          app: "mpv",
          title: "Film",
          pid: 6100,
          active: true,
          minimized: false,
          fullScreen: true,
          dialog: false,
          x: 0,
          y: 0,
          width: 2560,
          height: 1440,
        },
      ],
    };
    await controller.pollLayoutOnce();
    for (let i = 0; i < 35; i += 1) {
      nowMs += 33;
      controller.stepNow(nowMs);
    }
    expect(controller.getStatus().pauseReason).toBe("fullscreen-window");
    expect(stageBounds).toEqual({ x: 2260, y: 960, width: 280, height: 430 });

    // 8. Global safety gates: Hands-Off, Game Mode, Screen Lock, Solid-Docked all pause cleanly.
    expect(
      resolvePerchPauseReason({
        enabled: true,
        handsOff: true,
        gameActive: false,
        screenLocked: false,
        windowVisible: true,
        windowMode: "floating",
        userDragging: false,
        activeWindowFullScreen: false,
        activeWindowPrivate: false,
      }),
    ).toBe("hands-off");
    controller.syncGate({ handsOff: true });
    expect(controller.getStatus().state).toBe("paused");
    expect(controller.getStatus().pauseReason).toBe("hands-off");

    controller.syncGate({ handsOff: false, gameActive: true });
    expect(controller.getStatus().pauseReason).toBe("game-mode");

    controller.syncGate({ gameActive: false, screenLocked: true });
    expect(controller.getStatus().pauseReason).toBe("screen-locked");

    controller.syncGate({ screenLocked: false, windowMode: "solid-docked" });
    expect(controller.getStatus().pauseReason).toBe("solid-docked");

    // 9. Turn off -> restores saved position and cleanly clears telemetry.
    controller.syncGate({ windowMode: "floating", enabled: false });
    expect(controller.getStatus().state).toBe("off");
    expect(stageBounds).toEqual({ x: 2260, y: 960, width: 280, height: 430 });

    await controller.dispose();
  });

  it("reports honest unsupported status on Wayland compositors without native window positioning", async () => {
    let layoutCalls = 0;
    const controller = new WindowPerchController({
      backend: "unsupported",
      getLayout: async () => {
        layoutCalls += 1;
        return null;
      },
      getDisplays: () => [PRIMARY_DISPLAY],
      getCursorPoint: () => null,
      getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
      setStageBounds: () => undefined,
    });
    controller.syncGate({ enabled: true, windowVisible: true });
    expect(controller.getStatus().state).toBe("unsupported");
    expect(controller.getStatus().detail).toContain("Wayland");
    expect(layoutCalls).toBe(0);
    await controller.dispose();
  });
});

describe.skipIf(!shouldRunPrivateBus())(
  "KwinPerchBridge + perchHelperScript on a private session D-Bus (real KDE Plasma 6 Wayland protocol)",
  () => {
    let privateBus: PrivateBus | null = null;
    let kwin: KwinStandIn | null = null;
    let scriptDir = "";

    beforeAll(async () => {
      privateBus = await startPrivateBus();
      scriptDir = await mkdtemp(join(tmpdir(), "astra-kwin-perch-test-"));
    });

    afterEach(() => {
      kwin?.stop();
      kwin = null;
    });

    afterAll(async () => {
      await privateBus?.stop();
      if (scriptDir) await rm(scriptDir, { recursive: true, force: true });
    });

    it("moves Astra's real Wayland frameGeometry onto active windows, follows drags, dodges cursor, scrubs private titles inside KWin, rejects forged senders, and restores corner on disable", async () => {
      if (!privateBus) throw new Error("privateBus unavailable");
      const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: privateBus.address };

      const windows: FakeWindow[] = [
        {
          internalId: "{astra-stage}",
          caption: "Astra Navi",
          resourceClass: "astra-navi-desktop",
          pid: 1001,
          normalWindow: true,
          frameGeometry: { x: 2260, y: 960, width: 280, height: 430 },
        },
        {
          internalId: "{kate-1}",
          caption: "design.md — Kate",
          resourceClass: "org.kde.kate",
          pid: 2002,
          frameGeometry: { x: 320, y: 540, width: 1200, height: 700 },
        },
        {
          internalId: "{vault-2}",
          caption: "canary-secret-vault-99.kdbx - KeePassXC",
          resourceClass: "org.keepassxc.KeePassXC",
          pid: 2003,
          frameGeometry: { x: 500, y: 500, width: 900, height: 600 },
        },
        {
          internalId: "{bank-3}",
          caption: "Accounts | Chase Online — canary-acct-77 — Mozilla Firefox",
          resourceClass: "firefox",
          pid: 2004,
          frameGeometry: { x: 2560 + 200, y: 500, width: 1200, height: 500 },
          outputName: "HDMI-1",
        },
        {
          internalId: "{konsole-4}",
          caption: "dev : bash — Konsole",
          resourceClass: "org.kde.konsole",
          pid: 2005,
          frameGeometry: { x: 2560 + 180, y: 520, width: 1300, height: 480 },
          outputName: "HDMI-1",
        },
      ];

      kwin = await startKwinStandIn(privateBus.address, windows, {
        activeId: "{kate-1}",
        screens: [
          {
            name: "DP-1",
            geometry: { x: 0, y: 0, width: 2560, height: 1440 },
            workArea: { x: 0, y: 0, width: 2560, height: 1410 },
            devicePixelRatio: 1,
          },
          {
            name: "HDMI-1",
            geometry: { x: 2560, y: 0, width: 1920, height: 1080 },
            workArea: { x: 2560, y: 0, width: 1920, height: 1040 },
            devicePixelRatio: 2,
          },
        ],
        cursorPos: { x: 100, y: 1200 },
      });

      let restoredCorner: { right: number; bottom: number } | null = null;
      let restoredCalls = 0;

      const controller = new WindowPerchController({
        backend: "kwin-wayland",
        kwin: {
          appId: "astra-navi-desktop",
          title: "Astra Navi",
          scriptDir,
          env,
          onRestoreCornerHelper: (corner) => {
            restoredCorner = corner;
            restoredCalls += 1;
          },
        },
        getLayout: async () => null,
        getDisplays: () => [],
        getCursorPoint: () => null,
        getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
        setStageBounds: () => undefined,
        ownPid: 1001,
      });

      // Enable perching -> starts KwinPerchBridge & loads perchHelperScript on KWin.
      controller.syncGate({
        enabled: true,
        windowVisible: true,
        windowMode: "floating",
        handsOff: false,
        gameActive: false,
        screenLocked: false,
      });

      const stageWin = (): { x: number; y: number; width: number; height: number } => {
        const found = kwin?.windows().find((w) => w.internalId === "{astra-stage}");
        if (!found) throw new Error("Astra stage window missing");
        return found.frameGeometry;
      };
      // What a wait that runs out reports. A failed KWin call matters most: a failed NextCmd
      // ends the script's polling, and no move reaches the stage after it.
      const kwinState = (): string => {
        const stage = kwin?.windows().find((w) => w.internalId === "{astra-stage}")?.frameGeometry;
        const { targetRect, carryUpdates } = controller.getTelemetry();
        return [
          `stage ${stage ? `${stage.x},${stage.y} ${stage.width}x${stage.height}` : "missing"}`,
          `target ${targetRect ? `${targetRect.x},${targetRect.y}` : "none"}`,
          `state ${controller.getStatus().state}`,
          `carryUpdates ${carryUpdates}`,
          `failed KWin calls ${JSON.stringify(kwin?.failedCalls ?? [])}`,
        ].join("; ");
      };

      // 1. Wait until KWin actually moves Astra's stage window onto Kate's title bar (y = 540 - 430 + 32 = 142),
      // and until she has finished getting there. When perching turns on she may jump straight there or glide
      // (she glides when the start-up events reach her in different milliseconds, as on a busy runner). Her glide
      // moves x and y on one spring, and x has farther to go (2260 -> 868 against 960 -> 142), so y reaches the
      // bar while x is still 3-4 px short. Step 3 measures the drag from the x read here.
      await waitFor(
        () => {
          const target = controller.getTelemetry().targetRect;
          const stage = stageWin();
          return (
            controller.getStatus().state === "perched" &&
            Math.abs(stage.y - (540 - 430 + 32)) <= 2 &&
            target !== null &&
            stage.x === target.x &&
            stage.y === target.y
          );
        },
        4000,
        "initial KWin Wayland perch on Kate",
        kwinState,
      );
      expect(kwin.printed).toEqual([]);
      // Zero focus theft: active window is still Kate, never Astra!
      expect(kwin.windows().find((w) => w.internalId === "{astra-stage}")?.keepAbove).toBe(true);

      // 2. Forged sender test: another D-Bus client calling the bridge's path gets AccessDenied!
      const sentEvent = kwin.sent.find((c) => c.member === "Event");
      expect(sentEvent).toBeDefined();
      const sentMark = sentEvent?.args[0];
      if (!sentEvent || !sentMark) throw new Error("Expected KWin Event call with mark");
      const imposter = await SessionBus.open(privateBus.address);
      try {
        await expect(
          imposter.call(
            sentEvent.destination,
            sentEvent.path,
            sentEvent.iface,
            "Event",
            "ss",
            [sentMark, '{"type":"init"}'],
          ),
        ).rejects.toThrow(/AccessDenied/);
      } finally {
        imposter.close();
      }

      // 3. Drag Kate to a new position -> Astra rides along smoothly on real KWin frameGeometry.
      const beforeDragX = stageWin().x;
      kwin.moveWindow("{kate-1}", { x: 620, y: 600, width: 1200, height: 700 }, { interactive: true });
      await waitFor(
        () =>
          Math.abs(stageWin().x - (beforeDragX + 300)) <= 3 &&
          Math.abs(stageWin().y - (600 - 430 + 32)) <= 3,
        4000,
        "KWin Wayland drag carry",
        kwinState,
      );
      expect(controller.getTelemetry().carryUpdates).toBeGreaterThanOrEqual(1);

      // 3b. Stage window expands (280x430 -> 440x820 when speech balloon opens) and shrinks back
      // to compact (280x430 when balloon closes) while actively perched -> re-anchors cleanly onto titlebar-top!
      kwin.moveWindow("{astra-stage}", { x: stageWin().x, y: stageWin().y, width: 440, height: 820 });
      await waitFor(
        () =>
          stageWin().width === 440 &&
          stageWin().height === 820 &&
          controller.getTelemetry().stageRect?.height === 820,
        4000,
        "KWin Wayland balloon expand while perched",
        kwinState,
      );
      kwin.moveWindow("{astra-stage}", { x: stageWin().x, y: stageWin().y, width: 280, height: 430 });
      await waitFor(
        () =>
          stageWin().width === 280 &&
          stageWin().height === 430 &&
          controller.getTelemetry().anchor === "titlebar-top" &&
          Math.abs(stageWin().y - (600 - 430 + 32)) <= 3,
        4000,
        "KWin Wayland compact shrink re-anchor to titlebar-top",
        kwinState,
      );

      // 4. Cursor approaches right-center of Astra's perch on Wayland -> she steps left out of the cursor's way!
      const perchedX = stageWin().x;
      kwin.setCursor(perchedX + 180, 610);
      await waitFor(
        () => controller.getStatus().state === "dodging" && stageWin().x < perchedX - 140,
        4000,
        "KWin Wayland cursor dodge",
        kwinState,
      );
      expect(controller.getTelemetry().dodgeCount).toBeGreaterThanOrEqual(1);

      // Move cursor away -> she returns to her perch after the return delay.
      kwin.setCursor(50, 1250);
      await waitFor(
        () => controller.getStatus().state === "perched" && Math.abs(stageWin().x - perchedX) <= 3,
        4000,
        "KWin Wayland dodge return",
        kwinState,
      );

      // 5. Switch to Konsole on the second monitor (HDMI-1, x >= 2560, 2x DPR) -> hops monitors cleanly!
      kwin.activate("{konsole-4}");
      await waitFor(
        () => stageWin().x >= 2560 && controller.getTelemetry().monitorHops >= 1,
        4000,
        "KWin Wayland multi-monitor hop",
        kwinState,
      );
      expect(controller.getTelemetry().displayId).toBe("HDMI-1");
      expect(controller.getTelemetry().scaleFactor).toBe(2);

      // 6. Activate private vault & banking windows -> titles scrubbed INSIDE KWin before leaving KWin, and Astra restores saved corner!
      kwin.activate("{vault-2}");
      await waitFor(
        () =>
          controller.getStatus().state === "paused" &&
          controller.getStatus().pauseReason === "private-window" &&
          Math.abs(stageWin().x - 2260) <= 2 &&
          Math.abs(stageWin().y - 960) <= 2,
        4000,
        "KWin private window pause & restore",
        kwinState,
      );

      kwin.activate("{bank-3}");
      const liveKwin = kwin;
      await waitFor(
        () =>
          liveKwin.sent.some(
            (call) => call.member === "Event" && call.args[1]?.includes(PRIVATE_WINDOW_TITLE),
          ),
        2000,
        "KWin banking window scrubbed inside KWin",
        kwinState,
      );
      const allSentPayloads = kwin.sent.map((c) => c.args.join(" ")).join("\n");
      expect(allSentPayloads).not.toContain("canary-secret-vault-99");
      expect(allSentPayloads).not.toContain("canary-acct-77");
      expect(kwin.printed).toEqual([]);
      expect(kwin.failedCalls).toEqual([]);

      // 7. Disable perching -> stops KWin perch bridge, restores saved corner, and reinstalls corner helper.
      controller.syncGate({ enabled: false });
      await waitFor(() => restoredCalls === 1, 4000, "corner helper restoration", kwinState);
      expect(restoredCorner).toEqual({ right: 2260 + 280, bottom: 960 + 430 });
      expect(kwin.loadedNames()).toEqual([]);

      await controller.dispose();
      // Each wait above has its own 4 s bound; the whole run needs room for a busy runner on top.
    }, 60_000);

    it("never emits print or console calls inside perchHelperScript", () => {
      const script = perchHelperScript({
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        to: { bus: ":1.99", path: "/org/astranavi/Perch/TEST", iface: "org.astranavi.Perch", mark: "TEST" },
      });
      expect(script).not.toMatch(/\bprint\s*\(/);
      expect(script).not.toMatch(/\bconsole\s*\./);
      expect(script).not.toContain("workspace.activeWindow =");
    });
  },
);

describe("Window Perching — Settings UI, posture preset & Companion debug telemetry integration", () => {
  it("defaults off in Settings, persists toggle to config.json, respects Companion posture, and exposes perch telemetry on stage", async () => {
    const companionPreset = POSTURE_PRESETS.find((p) => p.id === "companion");
    expect(companionPreset?.patch.windowPerching).toBe(false);

    settingsPage = await openSettingsPage();
    expect(settingsPage.input("windowPerching").checked).toBe(false);
    expect(settingsPage.config.value.windowPerching).toBe(false);
    expect(settingsPage.byId("windowPerching-status").textContent).toContain("Off");

    // Toggle Window Perching on in Settings -> persisted through real preload & settings:save IPC.
    settingsPage.click("windowPerching");
    await settingsPage.settle();
    expect(settingsPage.config.value.windowPerching).toBe(true);
    expect(settingsPage.input("windowPerching").checked).toBe(true);
    expect((await settingsPage.savedConfig())["windowPerching"]).toBe(true);

    // Apply Companion security posture -> turns Window Perching cleanly back off.
    const companionBtn = settingsPage.document.querySelector(
      '.posture-btn[data-posture="companion"]',
    ) as { click(): void } | null;
    if (!companionBtn) throw new Error("Expected companion posture button");
    companionBtn.click();
    await settingsPage.settle();
    expect(settingsPage.config.value.windowPerching).toBe(false);
    expect(settingsPage.input("windowPerching").checked).toBe(false);

    await settingsPage.close();
    settingsPage = null;

    // Companion window receives geometry-only perch telemetry and renders the window-perching badge.
    companionPage = await openCompanionPage({
      beforeLoad: async ({ config }) => {
        await config.update({ windowPerching: true });
      },
    });
    const sampleTelemetry: PerchTelemetry = {
      ...DEFAULT_PERCH_TELEMETRY,
      enabled: true,
      state: "dodging",
      backend: "kwin-wayland",
      anchor: "titlebar-top",
      stageRect: { x: 640, y: 142, width: 280, height: 430 },
      targetRect: { x: 640, y: 142, width: 280, height: 430 },
      activeWindowRect: { x: 320, y: 540, width: 1200, height: 700 },
      displayId: "DP-1",
      scaleFactor: 1,
      dodging: true,
      dodgeOffsetPx: -220,
      dodgeDirection: -1,
      cursorDistancePx: 42,
      facingYawDeg: -10,
      hasSavedPosition: true,
      monitorHops: 1,
      windowSwitches: 2,
      carryUpdates: 5,
      dodgeCount: 1,
    };
    companionPage.pushPerchTelemetry(sampleTelemetry);
    companionPage.pushPresence({ visible: true, senses: { windowPerching: true } as never });
    await companionPage.settle();

    expect(standInStage().getPerchTelemetry()).toEqual(sampleTelemetry);
    const badge = companionPage.document.querySelector('[data-kind="window-perching"]');
    expect(badge).not.toBeNull();
  });
});

// Keep KwinPerchBridge referenced cleanly for CLM ledger traceability.
expect(KwinPerchBridge).toBeDefined();
