import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import type { StageAnchor } from "../src/shared/workPresence.ts";
import { startKwinStandIn, type FakeWindow, type KwinStandIn } from "./helpers/kwinStandIn.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";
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

  it("RB45: a visit anchored at the top keeps the visit rect's top-right; at the bottom, its bottom-right", () => {
    const engine = new WindowPerchEngine();
    const spot: PerchRect = { x: 600, y: 100, width: 280, height: 430 };
    const input = {
      displays: [PRIMARY_DISPLAY],
      stageSize: { width: 440, height: 820 },
      activeWindow: null,
      cursor: null,
      nowMs: 1000,
    };
    const top = engine.computeTarget({ ...input, visit: { stageRect: spot, anchor: "top" } });
    expect(top.anchor).toBe("work-visit");
    expect(top.targetRect).toEqual({ x: 440, y: 100, width: 440, height: 820 });
    // Her body is drawn at the top of the window: exactly where the visit rect is.
    expect(top.characterRect).toEqual(spot);

    const bottom = engine.computeTarget({ ...input, visit: { stageRect: spot, anchor: "bottom" } });
    // Grown upward from the spot's bottom edge, the top clamp pushes her 290 px down.
    expect(bottom.targetRect).toEqual({ x: 440, y: 0, width: 440, height: 820 });
    expect(bottom.characterRect).toEqual({ x: 600, y: 390, width: 280, height: 430 });
    const unsaid = engine.computeTarget({ ...input, visit: { stageRect: spot } });
    expect(unsaid.targetRect).toEqual(bottom.targetRect);
    expect(unsaid.characterRect).toEqual(bottom.characterRect);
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

    it("RB67: keeps her top-right or bottom-right inside KWin when her window grows or shrinks, and a clamped grow does not stick", async () => {
      if (!privateBus) throw new Error("privateBus unavailable");
      const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: privateBus.address };
      // Run 3's screen and KCalc spot: 1600x900, her compact window at 840,104.
      const spot: PerchRect = { x: 840, y: 104, width: 280, height: 430 };
      kwin = await startKwinStandIn(
        privateBus.address,
        [
          {
            internalId: "{astra-stage}",
            caption: "Astra Navi",
            resourceClass: "astra-navi-desktop",
            pid: 1001,
            normalWindow: true,
            frameGeometry: { ...spot },
          },
        ],
        {
          screens: [
            {
              name: "DP-1",
              geometry: { x: 0, y: 0, width: 1600, height: 900 },
              workArea: { x: 0, y: 0, width: 1600, height: 900 },
              devicePixelRatio: 1,
            },
          ],
        },
      );
      const liveKwin = kwin;
      const reported: Array<PerchRect | null> = [];
      const bridge = new KwinPerchBridge({
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        ownPid: 1001,
        scriptDir,
        env,
        onEvent: (event) => {
          if (event.type === "companion") reported.push(event.companionRect);
        },
      });
      const stage = (): PerchRect => {
        const found = liveKwin.windows().find((w) => w.internalId === "{astra-stage}");
        if (!found) throw new Error("Astra stage window missing");
        return { ...found.frameGeometry };
      };
      const polls = (): number => liveKwin.sent.filter((c) => c.member === "NextCmd").length;
      // The script has handled a command once it asks for the next one.
      const deliver = async (send: () => void, label: string): Promise<void> => {
        const before = polls();
        send();
        await waitFor(() => polls() > before, 4000, label);
      };
      // Electron's new size lands at the old top-left, as KWin keeps it when no script steps in.
      const land = (width: number, height: number): void => {
        const { x, y } = stage();
        liveKwin.moveWindow("{astra-stage}", { x, y, width, height });
      };

      expect(await bridge.start()).toBe(true);
      try {
        await waitFor(() => reported.length > 0, 4000, "the script adopting her window");

        await deliver(() => bridge.sendAnchor("top"), "the top anchor reaching the script");
        land(440, 820);
        // The top-right (1120, 104) is kept in the same tick; 104 + 820 > 900 clamps the top to 80.
        expect(stage()).toEqual({ x: 680, y: 80, width: 440, height: 820 });
        await waitFor(
          () => reported.at(-1)?.height === 820,
          4000,
          "KWin reporting the grown window",
        );
        expect(reported.at(-1)).toEqual({ x: 680, y: 80, width: 440, height: 820 });
        land(280, 430);
        // The clamp did not stick: she is back at exactly the first rect.
        expect(stage()).toEqual(spot);

        // A move the script applies sets the corner to keep.
        await deliver(() => bridge.sendMove(1296, 462), "the move reaching the script");
        expect(stage()).toEqual({ x: 1296, y: 462, width: 280, height: 430 });
        await deliver(() => bridge.sendAnchor("bottom"), "the bottom anchor reaching the script");
        land(440, 820);
        // The bottom-right (1576, 892) is kept, as the static corner helper keeps it at home.
        expect(stage()).toEqual({ x: 1136, y: 72, width: 440, height: 820 });
        land(280, 430);
        expect(stage()).toEqual({ x: 1296, y: 462, width: 280, height: 430 });

        // So does the user's drag; a grow that would reach above the screen is clamped to its top.
        const dropped: PerchRect = { x: 220, y: 320, width: 280, height: 430 };
        liveKwin.setUserDragging("{astra-stage}", true, { ...dropped, x: 200, y: 300 });
        liveKwin.setUserDragging("{astra-stage}", false, dropped);
        land(440, 820);
        expect(stage()).toEqual({ x: 60, y: 0, width: 440, height: 820 });
        land(280, 430);
        expect(stage()).toEqual(dropped);

        // Geometry only: nothing printed, and every call answered.
        expect(liveKwin.printed).toEqual([]);
        expect(liveKwin.failedCalls).toEqual([]);
      } finally {
        await bridge.stop(null);
      }
    }, testLimit(30_000));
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
  }, testLimit(20_000));
});

// Keep KwinPerchBridge referenced cleanly for CLM ledger traceability.
expect(KwinPerchBridge).toBeDefined();

describe("WindowPerchController — on-demand visits and travel-only mode", () => {
  const HOME: PerchRect = { x: 2260, y: 960, width: 280, height: 430 };
  const SPOT: PerchRect = { x: 600, y: 300, width: 280, height: 430 };
  const OTHER_SPOT: PerchRect = { x: 1400, y: 200, width: 280, height: 430 };

  const OPEN_GATE = {
    windowVisible: true,
    windowMode: "floating",
    handsOff: false,
    gameActive: false,
    screenLocked: false,
  } as const;

  interface FakeBridge {
    running: boolean;
    start(): Promise<boolean>;
    sendMove(x: number, y: number): void;
    sendRestore(x: number, y: number): void;
    stop(restoreTo?: { x: number; y: number } | null): Promise<void>;
  }

  interface Harness {
    resizeStage(width: number, height: number, anchor?: StageAnchor): void;
    placeStage(rect: PerchRect): void;
    deferStop(): () => void;
    controller: WindowPerchController;
    moves: Array<PerchRect & { at: number }>;
    bounds: () => PerchRect;
    layoutCalls: () => number;
    bridgeMoves: Array<{ x: number; y: number }>;
    bridgeStops: Array<{ x: number; y: number } | null>;
    bridgeRunning: () => boolean;
  }

  function makeHarness(
    backend: "electron-bounds" | "kwin-wayland" = "electron-bounds",
    extra: { onRestoreCornerHelper?: () => Promise<void> | void } = {},
  ): Harness {
    let stage: PerchRect = { ...HOME };
    let layoutCalls = 0;
    const moves: Array<PerchRect & { at: number }> = [];
    const bridgeMoves: Array<{ x: number; y: number }> = [];
    const bridgeStops: Array<{ x: number; y: number } | null> = [];
    let bridgeRef: FakeBridge | null = null;
    let stopGate: Promise<void> | null = null;
    const controller = new WindowPerchController({
      backend,
      getLayout: async () => {
        layoutCalls += 1;
        return {
          width: 2560,
          height: 1440,
          windows: [
            {
              id: "code-1",
              app: "code",
              title: "work",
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
        } satisfies DesktopLayout;
      },
      getDisplays: () => [PRIMARY_DISPLAY],
      getCursorPoint: () => null,
      getStageBounds: () => ({ ...stage }),
      setStageBounds: (rect) => {
        stage = { ...rect };
        moves.push({ ...rect, at: Date.now() });
      },
      ownPid: 9999,
      now: () => Date.now(),
      kwin: {
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        scriptDir: "/nonexistent",
        ...(extra.onRestoreCornerHelper
          ? { onRestoreCornerHelper: extra.onRestoreCornerHelper }
          : {}),
        createBridge: () => {
          const bridge: FakeBridge = {
            running: false,
            start: async () => {
              bridge.running = true;
              return true;
            },
            sendMove: (x, y) => bridgeMoves.push({ x, y }),
            sendRestore: (x, y) => bridgeMoves.push({ x, y }),
            stop: async (restoreTo) => {
              if (stopGate) await stopGate;
              bridge.running = false;
              bridgeStops.push(restoreTo ?? null);
            },
          };
          bridgeRef = bridge;
          return bridge;
        },
      },
    });
    return {
      resizeStage: (width, height, anchor) => {
        stage = { ...stage, width, height };
        controller.notifyStageSize({ width, height }, anchor);
      },
      placeStage: (rect) => {
        stage = { ...rect };
      },
      deferStop: () => {
        let release: () => void = () => undefined;
        stopGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return () => {
          stopGate = null;
          release();
        };
      },
      controller,
      moves,
      bounds: () => ({ ...stage }),
      layoutCalls: () => layoutCalls,
      bridgeMoves,
      bridgeStops,
      bridgeRunning: () => bridgeRef?.running === true,
    };
  }

  async function startKwinSession(h: Harness): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    h.controller.handleKwinEvent({
      type: "companion",
      companionRect: { ...HOME },
      userDragging: false,
      cursor: null,
      displays: [PRIMARY_DISPLAY],
      desktopSize: { width: 2560, height: 1440 },
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flies to the spot at 16 ms frames with perching off, settles once, goes home, then has no timer", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(h.controller.canTravel()).toBe(true);

    const settled: PerchRect[] = [];
    h.controller.onVisitSettled((r) => settled.push({ ...r }));
    expect(h.controller.visit(SPOT)).toBe(true);
    expect(h.controller.isVisiting()).toBe(true);

    await vi.advanceTimersByTimeAsync(16 * 4);
    expect(h.moves.length).toBeGreaterThan(0);
    const early = h.bounds();
    expect(Math.hypot(early.x - SPOT.x, early.y - SPOT.y)).toBeLessThan(
      Math.hypot(HOME.x - SPOT.x, HOME.y - SPOT.y),
    );
    const gaps = h.moves.slice(1).map((m, i) => m.at - (h.moves[i]?.at ?? 0));
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g % 16 === 0)).toBe(true);
    expect(Math.min(...gaps)).toBe(16);

    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(SPOT);
    expect(settled).toEqual([SPOT]);
    expect(h.controller.isVisiting()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    h.controller.endVisit();
    expect(h.controller.isVisiting()).toBe(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(HOME);
    expect(settled).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.layoutCalls()).toBe(0);
  });

  it("RB22: moves her window only while perching or on a trip, never merely because travel is on", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(h.controller.isMovingStage()).toBe(false);

    expect(h.controller.visit(SPOT)).toBe(true);
    expect(h.controller.isMovingStage()).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.controller.isMovingStage()).toBe(true);

    h.controller.endVisit();
    // Still hers to move while she flies home.
    expect(h.controller.isMovingStage()).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(HOME);
    expect(h.controller.isMovingStage()).toBe(false);

    h.controller.syncGate({ ...OPEN_GATE, enabled: true, travel: true });
    expect(h.controller.isMovingStage()).toBe(true);
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(h.controller.isMovingStage()).toBe(false);
    await h.controller.dispose();
  });

  it("refuses a visit when travel is off and starts nothing", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: false });
    expect(h.controller.canTravel()).toBe(false);
    expect(h.controller.visit(SPOT)).toBe(false);
    expect(h.controller.isVisiting()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.moves).toHaveLength(0);
  });

  it("refuses a visit on an unsupported backend", () => {
    const controller = new WindowPerchController({
      backend: "unsupported",
      getLayout: async () => null,
      getDisplays: () => [PRIMARY_DISPLAY],
      getCursorPoint: () => null,
      getStageBounds: () => ({ ...HOME }),
      setStageBounds: () => undefined,
    });
    controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(controller.canTravel()).toBe(false);
    expect(controller.visit(SPOT)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts the KWin bridge for a visit with perching off and stops it once she is home", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(h.bridgeRunning()).toBe(false);

    expect(h.controller.visit(SPOT)).toBe(true);
    await startKwinSession(h);
    expect(h.bridgeRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.length).toBeGreaterThan(0);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: SPOT.x, y: SPOT.y });

    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeRunning()).toBe(false);
    expect(h.bridgeStops).toHaveLength(1);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: HOME.x, y: HOME.y });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns home at once and stops visiting when a game starts mid-visit", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(16 * 6);
    expect(h.bounds()).not.toEqual(HOME);

    h.controller.syncGate({ gameActive: true });
    expect(h.controller.isVisiting()).toBe(false);
    expect(h.controller.getTelemetry().state).toBe("paused");
    expect(h.controller.getTelemetry().pauseReason).toBe("game-mode");
    expect(h.bounds()).toEqual(HOME);
    expect(h.controller.canTravel()).toBe(false);
    expect(h.controller.visit(SPOT)).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.bounds()).toEqual(HOME);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns to the active window's title bar after the visit when perching is on", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: true, travel: true });
    await h.controller.pollLayoutOnce();
    await vi.advanceTimersByTimeAsync(2000);
    const perched = h.bounds();
    expect(perched.y).toBe(520 - 430 + 32);

    expect(h.controller.visit(SPOT)).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(SPOT);
    expect(h.controller.getTelemetry().anchor).toBe("work-visit");

    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(perched);
    expect(h.controller.getTelemetry().anchor).not.toBe("work-visit");
  });

  it("retargets to a second spot without going home in between", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    const settled: PerchRect[] = [];
    h.controller.onVisitSettled((r) => settled.push({ ...r }));
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(16 * 5);
    const mark = h.moves.length;
    expect(h.controller.visit(OTHER_SPOT)).toBe(true);
    expect(h.controller.isVisiting()).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(OTHER_SPOT);
    expect(settled).toEqual([OTHER_SPOT]);
    // She never came back toward home: x keeps decreasing from HOME toward the spots.
    const after = h.moves.slice(mark);
    expect(after.every((m) => m.x <= HOME.x && m.y <= HOME.y)).toBe(true);
  });

  it("stops notifying a listener once it unsubscribes, and clamps the spot into the work area", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    const calls: PerchRect[] = [];
    const off = h.controller.onVisitSettled((r) => calls.push(r));
    off();
    h.controller.visit({ x: 9000, y: 9000, width: 280, height: 430 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toHaveLength(0);
    const wa = PRIMARY_DISPLAY.workArea;
    expect(h.bounds()).toEqual({
      x: wa.x + wa.width - 280,
      y: wa.y + wa.height - 430,
      width: 280,
      height: 430,
    });
  });

  it("reports work-visit telemetry with velocity in flight and zero at rest, numbers and enums only", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(16 * 4);
    const flying = h.controller.getTelemetry();
    expect(flying.anchor).toBe("work-visit");
    expect(Math.hypot(flying.velocity.x, flying.velocity.y)).toBeGreaterThan(0);
    expect(flying.targetRect).toEqual(SPOT);
    expect(flying.facingYawDeg).toBe(-14);

    await vi.advanceTimersByTimeAsync(4000);
    const resting = h.controller.getTelemetry();
    expect(resting.velocity).toEqual({ x: 0, y: 0 });
    expect(resting.stageRect).toEqual(SPOT);

    const stringFields = Object.entries(resting)
      .filter(([, v]) => typeof v === "string")
      .map(([k]) => k)
      .sort();
    expect(stringFields).toEqual(["anchor", "backend", "displayId", "state"]);
  });

  it("does not wipe a visit that starts while the bridge is still stopping", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(4000);
    const release = h.deferStop();
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeRunning()).toBe(true);

    expect(h.controller.visit(OTHER_SPOT)).toBe(true);
    release();
    await startKwinSession(h);
    const mark = h.bridgeMoves.length;
    await vi.advanceTimersByTimeAsync(16 * 2);
    expect(h.controller.isVisiting()).toBe(true);
    expect(h.controller.getTelemetry().state).not.toBe("off");
    const first = h.bridgeMoves[mark];
    expect(first).toBeDefined();
    expect(Math.abs((first?.x ?? 0) - OTHER_SPOT.x)).toBeGreaterThan(300);

    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: HOME.x, y: HOME.y });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("moves only a small fraction on the first frame after a rest, for a retarget and for the way home", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    await vi.advanceTimersByTimeAsync(3000);

    const mark = h.moves.length;
    h.controller.visit(OTHER_SPOT);
    await vi.advanceTimersByTimeAsync(16);
    const afterRetarget = h.moves.slice(mark).at(-1) ?? h.bounds();
    expect(Math.abs(afterRetarget.x - SPOT.x)).toBeLessThan(0.25 * Math.abs(OTHER_SPOT.x - SPOT.x));

    await vi.advanceTimersByTimeAsync(4000);
    await vi.advanceTimersByTimeAsync(3000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(16);
    const afterHome = h.bounds();
    expect(Math.abs(afterHome.x - OTHER_SPOT.x)).toBeLessThan(
      0.25 * Math.abs(HOME.x - OTHER_SPOT.x),
    );
  });

  it("starts from where the user left her between KWin visits and returns there", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeRunning()).toBe(false);

    const moved: PerchRect = { x: 100, y: 900, width: 280, height: 430 };
    h.placeStage(moved);
    const mark = h.bridgeMoves.length;
    h.controller.visit(OTHER_SPOT);
    await vi.advanceTimersByTimeAsync(0);
    h.controller.handleKwinEvent({
      type: "companion",
      companionRect: { ...moved },
      userDragging: false,
      cursor: null,
      displays: [PRIMARY_DISPLAY],
      desktopSize: { width: 2560, height: 1440 },
    });
    await vi.advanceTimersByTimeAsync(16);
    const first = h.bridgeMoves[mark];
    expect(first).toBeDefined();
    expect(Math.abs((first?.x ?? 0) - moved.x)).toBeLessThan(
      0.25 * Math.abs(OTHER_SPOT.x - moved.x),
    );

    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: moved.x, y: moved.y });
  });

  it("M2: placement uses the displays the perch clamps into: the compositor's on Wayland bridges", async () => {
    const electron = makeHarness();
    electron.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    expect(electron.controller.placementDisplays()).toEqual([PRIMARY_DISPLAY]);

    const kwin = makeHarness("kwin-wayland");
    kwin.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    // Before the compositor has said anything, Electron's list stands in.
    expect(kwin.controller.placementDisplays()).toEqual([PRIMARY_DISPLAY]);
    kwin.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(0);
    // KWin knows the panel: its work area is not the whole screen.
    const withPanel: PerchDisplay = {
      ...PRIMARY_DISPLAY,
      workArea: { x: 0, y: 0, width: 2560, height: 1380 },
    };
    kwin.controller.handleKwinEvent({
      type: "companion",
      companionRect: { ...HOME },
      userDragging: false,
      cursor: null,
      displays: [withPanel],
      desktopSize: { width: 2560, height: 1440 },
    });
    expect(kwin.controller.placementDisplays()).toEqual([withPanel]);
    kwin.controller.endVisit();
  });

  it("keeps her live window size, anchors at the visit's bottom-right, and reports the settled rect", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    const settled: PerchRect[] = [];
    h.controller.onVisitSettled((r) => settled.push({ ...r }));
    h.controller.visit({ x: 600, y: 700, width: 300, height: 500 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.moves.every((m) => m.width === 280 && m.height === 430)).toBe(true);
    expect(h.bounds()).toEqual({ x: 620, y: 770, width: 280, height: 430 });
    expect(settled).toEqual([{ x: 620, y: 770, width: 280, height: 430 }]);

    // The balloon opens at the spot: the character's bottom-right stays put.
    const bottomRight = { x: 620 + 280, y: 770 + 430 };
    const mark = h.moves.length;
    h.resizeStage(440, 820);
    await vi.advanceTimersByTimeAsync(2000);
    const grown = h.bounds();
    expect({ x: grown.x + grown.width, y: grown.y + grown.height }).toEqual(bottomRight);
    expect(h.moves.slice(mark).every((m) => m.width === 440 && m.height === 820)).toBe(true);
  });

  it("does not move her on Wayland before the compositor says where she is", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    // Electron reports (0, 0) on Wayland; her real spot is HOME.
    h.placeStage({ x: 0, y: 0, width: 280, height: 430 });
    expect(h.controller.visit(SPOT)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.bridgeRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.bridgeMoves).toHaveLength(0);

    h.controller.handleKwinEvent({
      type: "companion",
      companionRect: { ...HOME },
      userDragging: false,
      cursor: null,
      displays: [PRIMARY_DISPLAY],
      desktopSize: { width: 2560, height: 1440 },
    });
    expect(h.bridgeMoves.length).toBeGreaterThan(0);
    const first = h.bridgeMoves[0] ?? { x: 0, y: 0 };
    // One visit frame of travel from where she really is: nowhere near (0, 0) or the spot.
    expect(Math.hypot(first.x - HOME.x, first.y - HOME.y)).toBeLessThan(60);
    expect(first.x).toBeGreaterThan(HOME.x - 60);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: SPOT.x, y: SPOT.y });
  });

  it("runs no animation timer while waiting for the compositor's first report, and the report still starts her", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.placeStage({ x: 0, y: 0, width: 280, height: 430 });
    expect(h.controller.visit(SPOT)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.bridgeRunning()).toBe(true);
    // A retarget while the bridge already runs asks for frames; none may tick for ever.
    expect(h.controller.visit(OTHER_SPOT)).toBe(true);
    await vi.advanceTimersByTimeAsync(16 * 4);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.bridgeMoves).toHaveLength(0);

    h.controller.handleKwinEvent({
      type: "companion",
      companionRect: { ...HOME },
      userDragging: false,
      cursor: null,
      displays: [PRIMARY_DISPLAY],
      desktopSize: { width: 2560, height: 1440 },
    });
    expect(h.bridgeMoves.length).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.at(-1)).toEqual({ x: OTHER_SPOT.x, y: OTHER_SPOT.y });
  });

  it("ending a visit before the compositor's first report ends the trip at once, moving her nowhere", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.placeStage({ x: 0, y: 0, width: 280, height: 430 });
    expect(h.controller.visit(SPOT)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.bridgeRunning()).toBe(true);

    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(0);
    // She never left home: the bridge is given back and she is not sent anywhere.
    expect(h.bridgeRunning()).toBe(false);
    expect(h.bridgeStops).toEqual([null]);
    expect(h.bridgeMoves).toHaveLength(0);
    expect(h.controller.isMovingStage()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a size change mid-flight keeps her where she is instead of jumping to the destination", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(16 * 3);
    const before = h.bounds();
    expect(Math.hypot(before.x - SPOT.x, before.y - SPOT.y)).toBeGreaterThan(500);
    const mark = h.moves.length;

    h.resizeStage(440, 820);
    await vi.advanceTimersByTimeAsync(16);
    const after = h.moves.slice(mark);
    expect(after.length).toBeGreaterThan(0);
    const next = after[0] ?? before;
    expect(next.width).toBe(440);
    expect(Math.abs(next.x + next.width - (before.x + before.width))).toBeLessThan(40);
    expect(Math.abs(next.y + next.height - (before.y + before.height))).toBeLessThan(40);
    expect(Math.hypot(next.x - SPOT.x, next.y - SPOT.y)).toBeGreaterThan(300);

    await vi.advanceTimersByTimeAsync(16 * 4);
    const later = h.bounds();
    expect(Math.hypot(later.x - SPOT.x, later.y - SPOT.y)).toBeLessThan(
      Math.hypot(next.x - SPOT.x, next.y - SPOT.y),
    );
    await vi.advanceTimersByTimeAsync(4000);
    const settled = h.bounds();
    expect(settled.x + settled.width).toBe(SPOT.x + SPOT.width);
    // The taller window cannot keep the spot's bottom edge without leaving the work area: clamped.
    expect(settled.y).toBe(PRIMARY_DISPLAY.workArea.y);
  });

  it("RB45: her balloon opening below her at a visit spot keeps her window's top-right corner", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(SPOT);

    const mark = h.moves.length;
    h.resizeStage(440, 820, "top");
    await vi.advanceTimersByTimeAsync(2000);
    // Anchored at the bottom the top clamp would have pushed her body 90 px down (y = 0).
    expect(h.bounds()).toEqual({ x: 440, y: 300, width: 440, height: 820 });
    const after = h.moves.slice(mark);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((m) => m.x + m.width === SPOT.x + SPOT.width && m.y === SPOT.y)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB45: a size change mid-flight anchored at the top keeps her current top-right", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.visit(OTHER_SPOT);
    await vi.advanceTimersByTimeAsync(16 * 3);
    const before = h.bounds();
    expect(Math.hypot(before.x - OTHER_SPOT.x, before.y - OTHER_SPOT.y)).toBeGreaterThan(300);
    const mark = h.moves.length;

    h.resizeStage(440, 820, "top");
    await vi.advanceTimersByTimeAsync(16);
    const next = h.moves.slice(mark)[0] ?? before;
    expect(next.width).toBe(440);
    expect(Math.abs(next.x + next.width - (before.x + before.width))).toBeLessThan(40);
    expect(Math.abs(next.y - before.y)).toBeLessThan(40);
    expect(Math.hypot(next.x - OTHER_SPOT.x, next.y - OTHER_SPOT.y)).toBeGreaterThan(200);

    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual({
      x: OTHER_SPOT.x + OTHER_SPOT.width - 440,
      y: OTHER_SPOT.y,
      width: 440,
      height: 820,
    });
  });

  it("RB46: the shrink for the flight home keeps her top-right, then she lands home compact", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.resizeStage(440, 820, "top");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.bounds()).toEqual({ x: 440, y: 300, width: 440, height: 820 });

    // `return`: main ends the visit first, then the renderer folds her balloon.
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(16 * 2);
    const before = h.bounds();
    const mark = h.moves.length;
    h.resizeStage(280, 430, "top");
    await vi.advanceTimersByTimeAsync(16);
    const next = h.moves.slice(mark)[0] ?? before;
    expect(next.height).toBe(430);
    expect(Math.abs(next.x + next.width - (before.x + before.width))).toBeLessThan(40);
    expect(Math.abs(next.y - before.y)).toBeLessThan(40);

    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(HOME);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB45: once she is home the anchor is the bottom again for the next visit", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.resizeStage(440, 820, "top");
    await vi.advanceTimersByTimeAsync(2000);
    h.resizeStage(280, 430, "top");
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.controller.isMovingStage()).toBe(false);

    // At home her balloon opens above her; nobody tells the idle perch about that resize.
    h.placeStage({ x: HOME.x - 160, y: HOME.y - 390, width: 440, height: 820 });
    const low: PerchRect = { x: 600, y: 700, width: 280, height: 430 };
    h.controller.visit(low);
    await vi.advanceTimersByTimeAsync(16);
    // Her body is drawn at the bottom again: the spot's bottom edge is where the window ends.
    expect(h.controller.getTelemetry().targetRect).toEqual({
      x: 440,
      y: 310,
      width: 440,
      height: 820,
    });
  });

  it("RB46: tells once that she has landed after a visit, and not when a new visit comes first", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    const landed: PerchRect[] = [];
    h.controller.onReturnSettled(() => landed.push(h.bounds()));
    h.controller.onReturnSettled(() => {
      throw new Error("a faulty listener");
    });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    // Reaching the visit spot is not a return.
    expect(landed).toEqual([]);

    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(16 * 3);
    expect(landed).toEqual([]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(landed).toEqual([HOME]);
    expect(vi.getTimerCount()).toBe(0);

    // A new visit before she lands calls the pending one off; its own return is told once.
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(16 * 3);
    h.controller.visit(OTHER_SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    expect(landed).toHaveLength(1);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(landed).toEqual([HOME, HOME]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB46: with perching on, tells once when she has settled back on the active window", async () => {
    const h = makeHarness();
    h.controller.syncGate({ ...OPEN_GATE, enabled: true, travel: true });
    await h.controller.pollLayoutOnce();
    await vi.advanceTimersByTimeAsync(2000);
    const perched = h.bounds();
    let landed = 0;
    const off = h.controller.onReturnSettled(() => {
      landed += 1;
    });
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bounds()).toEqual(perched);
    expect(landed).toBe(1);

    off();
    h.controller.visit(SPOT);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(landed).toBe(1);
    await h.controller.dispose();
  });

  /** KWin's static corner helper, reinstalled at the end of the teardown: held until released. */
  function heldCornerHelper(order: string[]): {
    onRestoreCornerHelper: () => Promise<void>;
    release: () => void;
  } {
    let release: () => void = () => undefined;
    return {
      onRestoreCornerHelper: () => {
        order.push("helper reinstalling");
        return new Promise<void>((resolve) => {
          release = () => {
            order.push("helper back");
            resolve();
          };
        });
      },
      release: () => release(),
    };
  }

  it("RB53: on the KWin bridge in travel-only mode, tells she has landed only once the teardown is done", async () => {
    const order: string[] = [];
    const helper = heldCornerHelper(order);
    const h = makeHarness("kwin-wayland", helper);
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    h.controller.onReturnSettled(() => order.push(`landed after ${h.bridgeStops.length} stop`));
    h.controller.visit(SPOT);
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    // She has settled home: the restore was sent with the script's stop, and the helper is on
    // its way back. A grow now would leave her top-left where KWin keeps it.
    expect(h.bridgeStops).toEqual([{ x: HOME.x, y: HOME.y }]);
    expect(order).toEqual(["helper reinstalling"]);

    helper.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["helper reinstalling", "helper back", "landed after 1 stop"]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(order).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("RB53: a new visit started during the teardown calls off that landing; its own is told", async () => {
    const order: string[] = [];
    const helper = heldCornerHelper(order);
    const h = makeHarness("kwin-wayland", helper);
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    let landed = 0;
    h.controller.onReturnSettled(() => {
      landed += 1;
    });
    h.controller.visit(SPOT);
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(4000);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(order).toEqual(["helper reinstalling"]);
    expect(landed).toBe(0);

    expect(h.controller.visit(OTHER_SPOT)).toBe(true);
    helper.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(landed).toBe(0);

    // The new trip flies, ends, and its own landing is told after its own teardown.
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.controller.isVisiting()).toBe(true);
    h.controller.endVisit();
    await vi.advanceTimersByTimeAsync(4000);
    expect(landed).toBe(0);
    helper.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(landed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the visit when the user drags her, and does not fly her back after the drop", async () => {
    const h = makeHarness("kwin-wayland");
    h.controller.syncGate({ ...OPEN_GATE, enabled: false, travel: true });
    let landed = 0;
    h.controller.onReturnSettled(() => {
      landed += 1;
    });
    h.controller.visit(SPOT);
    await startKwinSession(h);
    await vi.advanceTimersByTimeAsync(16 * 4);
    expect(h.controller.isVisiting()).toBe(true);

    const dropped: PerchRect = { x: 100, y: 900, width: 280, height: 430 };
    h.controller.handleKwinEvent({
      type: "user-drag-start",
      companionRect: { ...dropped },
      userDragging: true,
      cursor: null,
    });
    expect(h.controller.isVisiting()).toBe(false);
    h.controller.handleKwinEvent({
      type: "user-drag-end",
      companionRect: { ...dropped },
      userDragging: false,
      cursor: null,
    });
    const mark = h.bridgeMoves.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.bridgeMoves.slice(mark).every((m) => m.x === dropped.x && m.y === dropped.y)).toBe(
      true,
    );
    expect(h.bridgeStops.at(-1)).toEqual({ x: dropped.x, y: dropped.y });
    expect(h.bridgeRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    // RB46: the drag ended the visit, so settling at the drop is her return.
    expect(landed).toBe(1);
  });
});
