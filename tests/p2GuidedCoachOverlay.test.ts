import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Window, type HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntiCheatBoundaryError, AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import {
  GuidedCoach,
  GuidedCoachBlockedError,
  verifyCoachTargetRect,
  type CoachOverlayPayload,
} from "../src/core/guidedCoach.ts";
import {
  buildKwinCoachOverlayHelperScript,
  COACH_OVERLAY_WINDOW_TITLE,
  GuidedCoachOverlayWindow,
  translateRectToOverlayLocal,
  type CoachOverlayRenderPayload,
  type CoachOverlayWindowLike,
} from "../src/main/guidedCoachOverlay.ts";

interface CoachRendererMod {
  computeCoachCardPosition(
    targetRect: { x: number; y: number; width: number; height: number } | null,
    viewport: { width: number; height: number },
  ): { left: number; top: number };
  getCoachOverlayDebugSnapshot(): { active: boolean; targetVerified: boolean };
  renderCoachOverlay(payload: CoachOverlayRenderPayload | null): void;
}

async function loadCoachRendererMod(): Promise<CoachRendererMod> {
  const url = pathToFileURL(join(import.meta.dirname, "../src/renderer/src/coach.ts")).href;
  return (await import(url)) as CoachRendererMod;
}

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.restoreAllMocks();
});

interface MockCoachWindow extends CoachOverlayWindowLike {
  readonly ctorOptions: Record<string, unknown>;
  readonly sentMessages: Array<{ channel: string; payload: unknown }>;
  readonly loadedUrls: string[];
  ignoreMouseCalls: Array<{ ignore: boolean; options?: { forward?: boolean } }>;
  visibleOnAllWorkspacesCalls: Array<{
    visible: boolean;
    options?: { visibleOnFullScreen?: boolean };
  }>;
  showInactiveCalls: number;
  destroyCalls: number;
  destroyed: boolean;
  emitReadyToShow(): void;
}

function makeMockCoachWindow(ctorOptions: Record<string, unknown>): MockCoachWindow {
  const onceHandlers = new Map<string, (() => void)[]>();
  const sentMessages: Array<{ channel: string; payload: unknown }> = [];
  const loadedUrls: string[] = [];
  const ignoreMouseCalls: Array<{ ignore: boolean; options?: { forward?: boolean } }> = [];
  const visibleOnAllWorkspacesCalls: Array<{
    visible: boolean;
    options?: { visibleOnFullScreen?: boolean };
  }> = [];

  const win: MockCoachWindow = {
    ctorOptions,
    sentMessages,
    loadedUrls,
    ignoreMouseCalls,
    visibleOnAllWorkspacesCalls,
    showInactiveCalls: 0,
    destroyCalls: 0,
    destroyed: false,
    webContents: {
      send(channel, payload) {
        sentMessages.push({ channel, payload });
      },
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
    },
    isDestroyed() {
      return win.destroyed;
    },
    setIgnoreMouseEvents(ignore, options) {
      ignoreMouseCalls.push({ ignore, options });
    },
    setAlwaysOnTop: () => undefined,
    setVisibleOnAllWorkspaces(visible, options) {
      visibleOnAllWorkspacesCalls.push({ visible, options });
    },
    setBounds: () => undefined,
    setSize: () => undefined,
    getSize: () => [
      Number(ctorOptions["width"] ?? 1920),
      Number(ctorOptions["height"] ?? 1080),
    ],
    setResizable: () => undefined,
    setMinimumSize: () => undefined,
    setMaximumSize: () => undefined,
    showInactive() {
      win.showInactiveCalls += 1;
    },
    hide: () => undefined,
    destroy() {
      win.destroyed = true;
      win.destroyCalls += 1;
    },
    once(event, listener) {
      const list = onceHandlers.get(event) ?? [];
      list.push(listener);
      onceHandlers.set(event, list);
    },
    on: () => undefined,
    loadURL(url) {
      loadedUrls.push(url);
    },
    emitReadyToShow() {
      const list = onceHandlers.get("ready-to-show") ?? [];
      onceHandlers.delete("ready-to-show");
      for (const fn of list) fn();
    },
  };
  return win;
}

describe("Phase 2 Track 2 (O-3b): Structured GuidedCoach, Anti-Cheat Refusal & Lazy Click-Through Overlay", () => {
  it("uses structured step plans with real target verification and NEVER fabricates (120, 120 + 40*i) coordinates", async () => {
    // 1. Ungrounded session (no window resolver and no explicit targetRect) -> targetRect is null!
    const ungrounded = new GuidedCoach();
    const s1 = await ungrounded.start("Export CSV report");
    expect(s1.active).toBe(true);
    expect(s1.totalSteps).toBe(2);
    expect(s1.currentStep?.targetRect).toBeNull();
    expect(s1.currentStep?.bounds).toBeNull();
    expect(s1.currentStep?.targetVerified).toBe(false);
    expect(s1.currentStep?.label).toBeTruthy();

    // 2. Real grounded structured step plan with explicit verified targetRects
    const highlights: (CoachOverlayPayload | null)[] = [];
    const grounded = new GuidedCoach({
      resolveWindow: async () => ({
        id: "calc-1",
        title: "LibreOffice Calc",
        app: "soffice.bin",
        x: 100,
        y: 80,
        width: 1200,
        height: 800,
      }),
      planSteps: () => [
        {
          label: "File Menu",
          instruction: "Click File in the top menu bar.",
          targetRect: { x: 112, y: 92, width: 58, height: 28 },
          windowTitle: "LibreOffice Calc",
        },
        {
          label: "Export As CSV",
          instruction: "Choose Save As and select Text CSV (.csv).",
          targetRect: { x: 140, y: 240, width: 180, height: 32 },
          windowTitle: "LibreOffice Calc",
        },
      ],
      onHighlight: (payload) => highlights.push(payload),
    });

    const s2 = await grounded.start("Export spreadsheet as CSV");
    expect(s2.currentStep?.label).toBe("File Menu");
    expect(s2.currentStep?.windowTitle).toBe("LibreOffice Calc");
    expect(s2.currentStep?.targetVerified).toBe(true);
    expect(s2.currentStep?.targetRect).toEqual({ x: 112, y: 92, width: 58, height: 28 });
    expect(highlights.at(-1)?.targetRect).toEqual({ x: 112, y: 92, width: 58, height: 28 });

    const step2 = await grounded.nextStep(s2.sessionId);
    expect(step2?.stepIndex).toBe(1);
    expect(step2?.label).toBe("Export As CSV");
    expect(step2?.targetRect).toEqual({ x: 140, y: 240, width: 180, height: 32 });

    // Off-window bogus rect is rejected cleanly by verifyCoachTargetRect!
    expect(
      verifyCoachTargetRect(
        { x: 3500, y: 2000, width: 80, height: 30 },
        { x: 100, y: 80, width: 1200, height: 800 },
      ),
    ).toBe(false);

    await grounded.stop(s2.sessionId);
    expect(highlights.at(-1)).toBeNull();
  });

  it("enforces AntiCheatBoundaryGuard and Hands-Off refusal + automatic mid-session teardown in GuidedCoach", async () => {
    const guard = new AntiCheatBoundaryGuard();
    let handsOff = false;
    const emitted: (CoachOverlayPayload | null)[] = [];

    const coach = new GuidedCoach({
      antiCheatGuard: guard,
      isHandsOff: () => handsOff,
      onHighlight: (p) => emitted.push(p),
    });
    cleanups.push(() => coach.dispose());

    // 1. Refuses protected game target even before guard enters lock
    await expect(coach.start("Configure crosshair in Valorant")).rejects.toThrow(
      AntiCheatBoundaryError,
    );

    // 2. Refuses when Hands-Off is active
    handsOff = true;
    await expect(coach.start("Open system settings")).rejects.toThrow(GuidedCoachBlockedError);
    handsOff = false;

    // 3. Starts cleanly on non-game app, then IMMEDIATELY tears down if a fullscreen/protected game starts!
    const session = await coach.start("Adjust audio output");
    expect(session.active).toBe(true);
    expect(emitted.at(-1)?.active).toBe(true);

    guard.enterGame("VALORANT-Win64-Shipping", { fullscreen: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(coach.getSession(session.sessionId)?.active).toBe(false);
    expect(emitted.at(-1)).toBeNull();

    // Refuses new coaching start while Anti-Cheat lock is held
    await expect(coach.start("Open browser bookmarks")).rejects.toThrow(AntiCheatBoundaryError);
    guard.exitGame();
  });

  it("spawns GuidedCoachOverlayWindow lazily, enforces click-through & non-focusable hardening, and destroys window immediately on Anti-Cheat, Game Mode, Hands-Off, idle, or stop", async () => {
    const guard = new AntiCheatBoundaryGuard();
    const createdWindows: MockCoachWindow[] = [];
    const blockedReasons: string[] = [];
    let kwinUnloadedCount = 0;

    const overlay = new GuidedCoachOverlayWindow({
      appOrigin: "astranavi://app",
      linuxDesktopEnv: {
        sessionType: "wayland",
        desktop: "KDE",
        isKdeWayland: true,
        isFlatpak: false,
        overlayMode: "kwin-script",
        notice: null,
      },
      antiCheatGuard: guard,
      idleTeardownMs: 600,
      onBlocked: (reason) => blockedReasons.push(reason),
      getTargetWorkArea: () => ({ x: 1920, y: 0, width: 1920, height: 1040 }),
      createWindow: (opts) => {
        const w = makeMockCoachWindow(opts);
        createdWindows.push(w);
        return w;
      },
      installKwinOverlayHelper: async () => async () => {
        kwinUnloadedCount += 1;
      },
      registerIpcReady: () => undefined,
    });
    cleanups.push(() => overlay.dispose());

    // 1. Lazy: ZERO BrowserWindows created at construction / idle!
    expect(createdWindows).toHaveLength(0);
    expect(overlay.hasWindow).toBe(false);
    expect(overlay.visible).toBe(false);

    // 2. Active step on Monitor 2 spawns hardened, non-focusable, click-through overlay!
    const sampleStep: CoachOverlayPayload = {
      sessionId: "sess-1",
      active: true,
      stepIndex: 0,
      totalSteps: 2,
      label: "Export Button",
      title: "Export Button",
      instruction: "Click Export to save your file.",
      targetRect: { x: 2120, y: 140, width: 140, height: 36 },
      windowTitle: "Settings",
      targetVerified: true,
      highlight: {
        bounds: { x: 2120, y: 140, width: 140, height: 36 },
        selector: "#export",
        label: "Export Button",
        verified: true,
        windowTitle: "Settings",
      },
      ariaAnnouncement: "Step 1 of 2: Export Button.",
      reanchorRequired: false,
    };

    expect(await overlay.showStep(sampleStep)).toBe(true);
    expect(createdWindows).toHaveLength(1);
    const w1 = createdWindows[0];
    expect(w1).toBeDefined();
    if (!w1) return;

    // Hardened Electron webPreferences & window options verified
    expect(w1.ctorOptions["focusable"]).toBe(false);
    expect(w1.ctorOptions["transparent"]).toBe(true);
    expect(w1.ctorOptions["frame"]).toBe(false);
    expect(w1.ctorOptions["skipTaskbar"]).toBe(true);
    expect(w1.ctorOptions["title"]).toBe(COACH_OVERLAY_WINDOW_TITLE);
    const webPrefs = w1.ctorOptions["webPreferences"] as Record<string, unknown>;
    expect(webPrefs["contextIsolation"]).toBe(true);
    expect(webPrefs["sandbox"]).toBe(true);
    expect(webPrefs["nodeIntegration"]).toBe(false);
    expect(String(webPrefs["preload"])).toMatch(/coach\.cjs$/);

    // Click-through & never visible over fullscreen games
    expect(w1.ignoreMouseCalls[0]).toEqual({ ignore: true, options: { forward: true } });
    expect(w1.visibleOnAllWorkspacesCalls[0]).toEqual({
      visible: true,
      options: { visibleOnFullScreen: false },
    });
    expect(w1.loadedUrls).toEqual(["astranavi://app/coach.html"]);

    // Ready-to-show uses showInactive() (zero focus theft!)
    w1.emitReadyToShow();
    expect(w1.showInactiveCalls).toBe(1);

    // Multi-monitor local coordinate translation (2120 - 1920 = 200)
    expect(overlay.currentPayload?.targetRect).toEqual({ x: 200, y: 140, width: 140, height: 36 });

    // 3. Anti-Cheat lock mid-session IMMEDIATELY destroys window and unloads KWin helper!
    guard.enterGame("EasyAntiCheat_Game", { fullscreen: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(w1.destroyed).toBe(true);
    expect(w1.destroyCalls).toBe(1);
    expect(overlay.hasWindow).toBe(false);
    expect(kwinUnloadedCount).toBe(1);
    expect(blockedReasons).toContain("anti-cheat");

    // Refuses spawning new overlay while Anti-Cheat lock is held
    expect(await overlay.showStep(sampleStep)).toBe(false);
    expect(createdWindows).toHaveLength(1);
    guard.exitGame();

    // 4. Hands-Off destroys active overlay and refuses new ones
    expect(await overlay.showStep(sampleStep)).toBe(true);
    expect(createdWindows).toHaveLength(2);
    await overlay.setHandsOff(true);
    expect(createdWindows[1]?.destroyed).toBe(true);
    expect(overlay.hasWindow).toBe(false);
    expect(await overlay.showStep(sampleStep)).toBe(false);
    await overlay.setHandsOff(false);

    // 5. Fullscreen Game Mode destroys active overlay and refuses new ones
    expect(await overlay.showStep(sampleStep)).toBe(true);
    expect(createdWindows).toHaveLength(3);
    await overlay.setGameActive(true);
    expect(createdWindows[2]?.destroyed).toBe(true);
    expect(overlay.hasWindow).toBe(false);
    await overlay.setGameActive(false);

    // 6. Protected game windowTitle refused synchronously even if guard wasn't polling
    expect(
      await overlay.showStep({
        ...sampleStep,
        windowTitle: "Counter-Strike 2",
      }),
    ).toBe(false);
    expect(overlay.hasWindow).toBe(false);

    // 7. Session end (null) destroys window immediately
    expect(await overlay.showStep(sampleStep)).toBe(true);
    const w4 = createdWindows[3];
    expect(overlay.hasWindow).toBe(true);
    await overlay.showStep(null);
    expect(w4?.destroyed).toBe(true);
    expect(overlay.hasWindow).toBe(false);

    // 8. Pure coordinate translation & KWin helper script safety checks
    expect(
      translateRectToOverlayLocal(
        { x: 5000, y: 100, width: 100, height: 40 },
        { x: 0, y: 0, width: 1920, height: 1080 },
      ),
    ).toBeNull();
    const kwinScript = buildKwinCoachOverlayHelperScript({
      appId: "astra-navi-desktop",
      title: COACH_OVERLAY_WINDOW_TITLE,
      ownPid: 4242,
    });
    expect(kwinScript).not.toMatch(/\b(?:print|console\.)/);
    expect(kwinScript).toContain("4242");
    expect(kwinScript).toContain("keepAbove = true");
  });

  it("renders coach.html overlay strictly via textContent with ARIA live-region, highlight ring, and strict CSP", async () => {
    const html = await readFile(join(ROOT, "src/renderer/coach.html"), "utf8");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'self'");
    expect(html).not.toContain("'unsafe-inline'");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');

    const win = new Window({ url: "http://127.0.0.1/coach.html" });
    win.document.write(html);
    const prevDoc = (globalThis as Record<string, unknown>)["document"];
    (globalThis as Record<string, unknown>)["document"] = win.document;
    cleanups.push(() => {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
      else (globalThis as Record<string, unknown>)["document"] = prevDoc;
      void win.happyDOM.close();
    });

    const payload: CoachOverlayRenderPayload = {
      sessionId: "dom-1",
      active: true,
      stepIndex: 0,
      totalSteps: 3,
      label: "<script>alert(1)</script> Export CSV",
      title: "Export CSV",
      instruction: "Click the highlighted button to export.",
      targetRect: { x: 240, y: 180, width: 160, height: 40 },
      windowTitle: "Calc",
      targetVerified: true,
      ariaAnnouncement: "Step 1 of 3: Export CSV.",
      reanchorRequired: false,
      viewport: { width: 1280, height: 720 },
    };

    const { computeCoachCardPosition, getCoachOverlayDebugSnapshot, renderCoachOverlay } =
      await loadCoachRendererMod();
    renderCoachOverlay(payload);

    const ring = win.document.getElementById("coach-highlight-ring") as unknown as HTMLElement;
    const card = win.document.getElementById("coach-step-card") as unknown as HTMLElement;
    const titleEl = win.document.getElementById("coach-step-title") as unknown as HTMLElement;
    const liveEl = win.document.getElementById("coach-aria-live") as unknown as HTMLElement;

    expect(ring.hidden).toBe(false);
    expect(ring.style.left).toBe("240px");
    expect(ring.style.top).toBe("180px");
    expect(card.hidden).toBe(false);
    // Strict textContent escaping — zero injected <script> nodes in title!
    expect(titleEl.querySelector("script")).toBeNull();
    expect(titleEl.textContent).toBe("<script>alert(1)</script> Export CSV");
    expect(liveEl.textContent).toBe("Step 1 of 3: Export CSV.");
    expect(getCoachOverlayDebugSnapshot().targetVerified).toBe(true);

    // Ungrounded step (targetRect: null) hides highlight ring while keeping step card visible!
    renderCoachOverlay({ ...payload, targetRect: null, targetVerified: false });
    expect(ring.hidden).toBe(true);
    expect(card.hidden).toBe(false);

    // Clearing overlay hides both ring and card!
    renderCoachOverlay(null);
    expect(ring.hidden).toBe(true);
    expect(card.hidden).toBe(true);
    expect(getCoachOverlayDebugSnapshot().active).toBe(false);

    // Card positioning flips above when target sits near bottom edge of viewport
    const posNearBottom = computeCoachCardPosition(
      { x: 400, y: 650, width: 160, height: 40 },
      { width: 1280, height: 720 },
    );
    expect(posNearBottom.top).toBeLessThan(650);
  });
});
