import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionTransactionRunner } from "../src/core/actionTransaction.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { CoActHybridRouter } from "../src/core/coactRouter.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import type { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { rememberSomMarks } from "../src/core/operateRules.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { SemanticResolver } from "../src/core/semanticBridge.ts";
import type { Sight, TextSpot } from "../src/core/sight.ts";
import { buildSomMarks } from "../src/core/som.ts";

const SCRIPTS = "/tmp/astra-rel-p0-desktop-scripts";
const OWN = ["ai-chan-desktop"];

function makeWindow(over: Partial<WindowDetail> & { id: string; app: string }): WindowDetail {
  return {
    title: over.app,
    active: false,
    minimized: false,
    pid: 1000,
    fullScreen: false,
    dialog: false,
    order: 1,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    ...over,
  };
}

const BASE_KATE = makeWindow({
  id: "{kate}",
  app: "org.kde.kate",
  title: "notes.txt — Kate",
  pid: 4242,
  active: true,
  order: 5,
  x: 100,
  y: 100,
  width: 800,
  height: 600,
});

const HERS = makeWindow({
  id: "{me}",
  app: "ai-chan-desktop",
  title: "AI-chan Desktop",
  pid: 9001,
  order: 9,
  x: 1700,
  y: 550,
  width: 280,
  height: 430,
});

interface WorldState {
  layout: DesktopLayout;
  windowAtImpl: (x: number, y: number) => { id: string; app: string; title: string } | null;
  handsOff: boolean;
  tainted: number;
  pointerCalls: Array<{
    x: number;
    y: number;
    click?: { button: "left" | "right" | "middle"; clicks: number };
  }>;
  pressCalls: Array<{ target: { pid: number; title: string }; control: { name?: string; which?: number } }>;
  fillCalls: Array<{ target: { pid: number; title: string }; control: { name?: string; which?: number }; text: string }>;
  keyCalls: Array<{ combo: readonly string[]; times: number }>;
  scrollCalls: number[];
}

function defaultHitTest(layout: DesktopLayout, x: number, y: number) {
  const sorted = [...layout.windows].sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  for (const w of sorted) {
    if (w.minimized) continue;
    if (x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height) {
      return { id: w.id, app: w.app, title: w.title };
    }
  }
  return null;
}

interface E2eHarnessOptions {
  initialWindows?: WindowDetail[];
  /** Pass `false` to omit `actionTransactionRunner` from `HandsServices` (default `true`). */
  attachTransactionRunner?: boolean;
  /** Pass `false` to omit `adapter` from `HandsServices` (exercises clipboard paste `type` path). */
  attachAdapter?: boolean;
  regroundOnWindowMove?: boolean;
  resolver?: boolean;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  findOnScreen?: (phrase: string) => Promise<TextSpot[]>;
  groundTargetInWindow?: (args: {
    window: WindowDetail;
    desktop: { width: number; height: number };
    targetDescription: string;
  }) => Promise<{
    grounded: boolean;
    coordinate?: { normX: number; normY: number };
    modelUsed?: string;
    skippedScreenshot?: boolean;
    outsideTextTainted?: boolean;
  }>;
  onPointer?: (
    x: number,
    y: number,
    click?: { button: "left" | "right" | "middle"; clicks: number },
  ) => void;
  onPress?: () => { kind: string; name: string; on?: boolean };
  onFill?: (text: string) => { field: string; now: string };
  onKeys?: () => void;
  controlsList?: () => Promise<{
    window: string;
    controls: Array<{
      n: number;
      kind: string;
      name: string;
      rect?: { x: number; y: number; width: number; height: number };
    }>;
    more: number;
    text: string[];
  }>;
}

function createHarness(options: E2eHarnessOptions = {}) {
  const world: WorldState = {
    layout: {
      windows: options.initialWindows ? options.initialWindows.map((w) => ({ ...w })) : [{ ...BASE_KATE }, { ...HERS }],
      width: 2000,
      height: 1000,
    },
    windowAtImpl: (x, y) => defaultHitTest(world.layout, x, y),
    handsOff: false,
    tainted: 0,
    pointerCalls: [],
    pressCalls: [],
    fillCalls: [],
    keyCalls: [],
    scrollCalls: [],
  };

  const runner = new ActionTransactionRunner();

  const controlsMock = vi.fn(
    options.controlsList ??
      (async () => ({
        window: "notes.txt — Kate",
        controls: [],
        more: 0,
        text: [],
      })),
  );
  const pressMock = vi.fn(
    async (
      target: { pid: number; title: string },
      control: { name?: string; which?: number },
    ) => {
      world.pressCalls.push({ target, control });
      return options.onPress ? options.onPress() : { kind: "button", name: control.name ?? "OK" };
    },
  );
  const fillMock = vi.fn(
    async (
      target: { pid: number; title: string },
      control: { name?: string; which?: number },
      text: string,
    ) => {
      world.fillCalls.push({ target, control, text });
      return options.onFill ? options.onFill(text) : { field: control.name ?? "Field", now: text };
    },
  );
  const pointerMock = vi.fn(
    async (
      x: number,
      y: number,
      click?: { button: "left" | "right" | "middle"; clicks: number },
    ) => {
      world.pointerCalls.push({ x, y, click });
      options.onPointer?.(x, y, click);
    },
  );
  const keysMock = vi.fn(async (combo: readonly string[], times = 1) => {
    world.keyCalls.push({ combo, times });
    options.onKeys?.();
  });
  const scrollMock = vi.fn(async (notches: number) => {
    world.scrollCalls.push(notches);
  });

  const adapter = {
    platform: "linux" as const,
    windowManager: {
      layout: vi.fn(async () => ({
        width: world.layout.width,
        height: world.layout.height,
        windows: world.layout.windows.map((w) => ({ ...w })),
      })),
      windowAt: vi.fn(async (x: number, y: number) => world.windowAtImpl(x, y)),
      act: vi.fn(async () => true),
      lockScreen: vi.fn(async () => undefined),
    },
    accessibilityTree: {
      controls: controlsMock,
      press: pressMock,
      fill: fillMock,
    },
    inputInjector: {
      pointer: pointerMock,
      keys: keysMock,
      type: vi.fn(async () => undefined),
      scroll: scrollMock,
    },
    screenCapture: {
      captureWindow: vi.fn(async () => undefined),
      captureScreen: vi.fn(async () => undefined),
    },
    audioLoopback: {
      isAvailable: vi.fn(async () => false),
      listStreams: vi.fn(async () => []),
    },
    systemNotices: {
      isAvailable: vi.fn(async () => false),
    },
    gameDetector: {
      activeFullscreenGame: vi.fn(async () => null),
    },
  } as unknown as PlatformAdapter;

  const hands = {
    controls: controlsMock,
    press: pressMock,
    fill: fillMock,
    pointer: pointerMock,
    keys: keysMock,
    scroll: scrollMock,
  } as unknown as Hands;

  const sight = {
    findOnScreen: vi.fn(
      async (phrase: string) =>
        options.findOnScreen ? options.findOnScreen(phrase) : [],
    ),
    hasVisualGrounder: () => Boolean(options.groundTargetInWindow),
    ...(options.groundTargetInWindow
      ? {
          groundTargetInWindow: vi.fn(options.groundTargetInWindow),
        }
      : {}),
  } as unknown as Sight;

  const host: ToolHost = {
    policy: (): PolicyContext => ({
      workspace: SCRIPTS,
      home: SCRIPTS,
      readOutsideText: world.tainted > 0,
      windows: async () => world.layout.windows.map((w) => ({ ...w })),
      ownApps: OWN,
    }),
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      world.tainted += 1;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    audit: () => undefined,
    ask: async () => true,
    step: () => 1,
  };

  const tools = createHandsTools(host, {
    hands,
    ...(options.attachAdapter === false ? {} : { adapter }),
    sight,
    scriptDir: SCRIPTS,
    ownApps: OWN,
    ...(options.attachTransactionRunner === false ? {} : { actionTransactionRunner: runner }),
    isHandsOff: () => world.handsOff,
    ...(options.antiCheatGuard ? { antiCheatGuard: options.antiCheatGuard } : {}),
    ...(options.regroundOnWindowMove ? { regroundOnWindowMove: true } : {}),
    ...(options.resolver ? { semanticResolver: new SemanticResolver() } : {}),
  });

  const operateHandler = tools[TOOLS.operate]?.handler as (
    input: Record<string, unknown>,
  ) => Promise<string>;

  const operate = async (input: Record<string, unknown>): Promise<string> => {
    let result: string | undefined;
    let err: unknown;
    let done = false;
    operateHandler(input).then(
      (v) => {
        result = v;
        done = true;
      },
      (e: unknown) => {
        err = e;
        done = true;
      },
    );
    for (let i = 0; i < 100 && !done; i += 1) {
      await vi.advanceTimersByTimeAsync(50);
    }
    if (err !== undefined) throw err;
    if (result === undefined) throw new Error("operate did not settle");
    return result;
  };

  return { world, runner, operate, adapter, hands, host, sight };
}

beforeEach(() => {
  vi.useFakeTimers();
  rememberSomMarks("{kate}", []);
});

afterEach(() => {
  rememberSomMarks("{kate}", []);
  vi.useRealTimers();
});

describe("Wave A Track 1 (CLM-185): Fresh Desktop Geometry & Accurate Action Receipts", () => {
  it("1. stationary target window executes click at exact coordinates with accurate 1-click receipt", async () => {
    const { world, runner, operate } = createHarness({
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 }, // (500, 400) inside kate [100..900, 100..700]
        modelUsed: "qwen3.5-9b-2pass",
      }),
    });

    const out = await operate({ action: "click", window: "kate", name: "Deploy" });
    expect(out).toContain('Clicked "Deploy" in org.kde.kate via visual grounder');
    expect(out).not.toContain("Nothing was clicked");
    expect(world.pointerCalls).toEqual([
      { x: 0.25, y: 0.4, click: { button: "left", clicks: 1 } },
    ]);

    const receipts = runner.getMetricsSnapshot().recentReceipts;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      ok: true,
      actionExecuted: true,
      executedClicks: 1,
      hidInjectionsExecuted: 1,
      focusChangedAfterClick: false,
      classification: "expected_reached",
    });
  });

  it("2. another application covering target blocks pre-act with 0 clicks and reports 'Nothing was clicked'", async () => {
    const popup = makeWindow({
      id: "{popup}",
      app: "plasmashell",
      title: "Notification",
      pid: 7001,
      active: false,
      order: 10,
      x: 400,
      y: 300,
      width: 300,
      height: 200,
    });
    const { world, runner, operate } = createHarness({
      initialWindows: [{ ...BASE_KATE }, popup, { ...HERS }],
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 }, // (500, 400) covered by plasmashell popup
        modelUsed: "qwen3.5-9b-2pass",
      }),
    });

    const out = await operate({ action: "click", window: "kate", name: "Save" });
    expect(out).toBe("Nothing was clicked: another window (plasmashell) is covering that spot.");
    expect(world.pointerCalls).toHaveLength(0);

    const receipt = runner.getMetricsSnapshot().recentReceipts[0];
    expect(receipt).toMatchObject({
      ok: false,
      actionExecuted: false,
      executedClicks: 0,
      hidInjectionsExecuted: 0,
    });
  });

  it("3a. target window moves 100px (plus dx/dy & resize variants) -> fresh live geometry blocks stale click with 0 clicks", async () => {
    const variants: Array<{ label: string; mutate: (w: WindowDetail) => WindowDetail; minDelta: number }> = [
      {
        label: "horizontal +100px move (stale click point still inside shifted window)",
        mutate: (w) => ({ ...w, x: w.x + 100 }),
        minDelta: 100,
      },
      {
        label: "diagonal dx=-80, dy=+120 move",
        mutate: (w) => ({ ...w, x: w.x - 80, y: w.y + 120 }),
        minDelta: 120,
      },
      {
        label: "window resize width +160px, height +110px",
        mutate: (w) => ({ ...w, width: w.width + 160, height: w.height + 110 }),
        minDelta: 160,
      },
    ];

    for (const variant of variants) {
      const { world, runner, operate } = createHarness({
        groundTargetInWindow: async () => {
          // Simulate window moving/resizing while visual grounding ran!
          // Note: for +100px move (x: 200..1000), stale point (500, 400) STILL hits kate in windowAt(),
          // so ONLY fresh live bounds inspection can detect and block the stale coordinate!
          world.layout = {
            ...world.layout,
            windows: world.layout.windows.map((w) =>
              w.id === BASE_KATE.id ? variant.mutate(w) : w,
            ),
          };
          return {
            grounded: true,
            coordinate: { normX: 0.25, normY: 0.4 },
            modelUsed: "qwen3.5-9b-2pass",
          };
        },
      });

      const out = await operate({ action: "click", window: "kate", name: "Run" });
      expect(out, variant.label).toMatch(/^Nothing was clicked:/);
      expect(out, variant.label).toContain("window movement");
      expect(world.pointerCalls, variant.label).toHaveLength(0);

      const receipt = runner.getMetricsSnapshot().recentReceipts[0];
      expect(receipt, variant.label).toMatchObject({
        ok: false,
        actionExecuted: false,
        executedClicks: 0,
        hidInjectionsExecuted: 0,
        classification: "focus_stolen_or_moved",
        replanAction: "pre_act_blocked",
      });
      expect(receipt?.preActVerdict.boundsDeltaPx, variant.label).toBeGreaterThanOrEqual(
        variant.minDelta,
      );
    }
  });

  it("3b. safe re-grounding when replanning is enabled clicks 0 times at stale coordinates and 1 time at fresh bounds across visual grounder, OCR, SoM & A11y", async () => {
    // (i) Visual grounder safe re-grounding on +100px move
    let groundCalls = 0;
    const vg = createHarness({
      regroundOnWindowMove: true,
      groundTargetInWindow: async ({ window }) => {
        groundCalls += 1;
        const normX = (window.x + 400) / 2000;
        const normY = (window.y + 300) / 1000;
        if (groundCalls === 1) {
          // Move window +100px right right after Pass 1 grounding!
          vg.world.layout = {
            ...vg.world.layout,
            windows: vg.world.layout.windows.map((w) =>
              w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
            ),
          };
        }
        return {
          grounded: true,
          coordinate: { normX, normY },
          modelUsed: "qwen3.5-9b-2pass",
        };
      },
    });
    const vgOut = await vg.operate({ action: "click", window: "kate", name: "Compile" });
    expect(vgOut).toContain('Clicked "Compile" in org.kde.kate');
    expect(groundCalls).toBe(2);
    // 0 clicks at stale (500/2000 = 0.25), 1 click at fresh (600/2000 = 0.30)!
    expect(vg.world.pointerCalls).toEqual([
      { x: 0.3, y: 0.4, click: { button: "left", clicks: 1 } },
    ]);
    expect(vg.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: true,
      actionExecuted: true,
      executedClicks: 1,
      replanAction: "requeried_bounds_retry",
    });

    // (ii) OCR findOnScreen blocks stale click by default when window moves +100px after OCR,
    //      and safely re-finds + clicks once at fresh coords when regroundOnWindowMove=true
    const ocrBlocked = createHarness({
      findOnScreen: async () => {
        ocrBlocked.world.layout = {
          ...ocrBlocked.world.layout,
          windows: ocrBlocked.world.layout.windows.map((w) =>
            w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
          ),
        };
        return [{ line: "Edit", near: "Edit", x: 0.25, y: 0.3 }];
      },
    });
    const ocrBlockedOut = await ocrBlocked.operate({ action: "click", window: "kate", name: "Edit" });
    expect(ocrBlockedOut).toMatch(/^Nothing was clicked:/);
    expect(ocrBlocked.world.pointerCalls).toHaveLength(0);

    let ocrCalls = 0;
    const ocrReground = createHarness({
      regroundOnWindowMove: true,
      findOnScreen: async () => {
        ocrCalls += 1;
        if (ocrCalls === 1) {
          ocrReground.world.layout = {
            ...ocrReground.world.layout,
            windows: ocrReground.world.layout.windows.map((w) =>
              w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
            ),
          };
          return [{ line: "Edit", near: "Edit", x: 0.25, y: 0.3 }];
        }
        return [{ line: "Edit", near: "Edit", x: 0.3, y: 0.3 }];
      },
    });
    const ocrRegroundOut = await ocrReground.operate({ action: "click", window: "kate", name: "Edit" });
    expect(ocrRegroundOut).toContain('Clicked on "Edit" in org.kde.kate');
    expect(ocrCalls).toBe(2);
    expect(ocrReground.world.pointerCalls).toEqual([
      { x: 0.3, y: 0.3, click: { button: "left", clicks: 1 } },
    ]);

    // (iii) Set-of-Mark captured via look_at_screen detects +100px move between look_at_screen and operate,
    //       blocks stale click by default, safely translates when regroundOnWindowMove=true, and still blocks on resize!
    const somMarks = buildSomMarks({
      window: { x: 100, y: 100, width: 800, height: 600 },
      desktop: { width: 2000, height: 1000 },
      controls: [],
      ocrBoxes: [
        {
          text: "Inspect",
          line: "Inspect",
          near: "Inspect",
          left: 100,
          top: 80,
          right: 180,
          bottom: 120,
          confidence: 0.95,
        },
      ],
    });
    const somH = createHarness();
    const deskTools = createDesktopTools(somH.host, {
      sight: {
        lookAtWindowWithSom: vi.fn(async () => ({
          description: "Kate editor",
          text: "Inspect",
          marks: somMarks,
        })),
        lookAtScreen: vi.fn(),
      } as unknown as Sight,
      hands: somH.hands,
      adapter: somH.adapter,
      ownApps: OWN,
      scriptDir: SCRIPTS,
    });
    const lookTool = deskTools[TOOLS.lookAtScreen] as unknown as {
      handler(input: { window?: string }): Promise<string>;
    };
    await lookTool.handler({ window: "kate" });
    // Now move Kate +100px before clicking SoM target #1!
    somH.world.layout = {
      ...somH.world.layout,
      windows: somH.world.layout.windows.map((w) =>
        w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
      ),
    };
    const somBlockedOut = await somH.operate({ action: "click", window: "kate", which: 1 });
    expect(somBlockedOut).toMatch(/^Nothing was clicked:/);
    expect(somH.world.pointerCalls).toHaveLength(0);

    // Pure translation with regroundOnWindowMove=true translates window-relative mark box safely (+100px -> x=340 -> normX=0.17)
    const somTranslateH = createHarness({ regroundOnWindowMove: true });
    rememberSomMarks("{kate}", somMarks, Date.now(), { x: 100, y: 100, width: 800, height: 600 });
    somTranslateH.world.layout = {
      ...somTranslateH.world.layout,
      windows: somTranslateH.world.layout.windows.map((w) =>
        w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
      ),
    };
    const somTranslateOut = await somTranslateH.operate({ action: "click", window: "kate", which: 1 });
    expect(somTranslateOut).toContain('Clicked [1] text "Inspect" in org.kde.kate');
    expect(somTranslateH.world.pointerCalls).toHaveLength(1);
    expect(somTranslateH.world.pointerCalls[0]?.x).toBeCloseTo(340 / 2000, 4);
    expect(somTranslateH.world.pointerCalls[0]?.y).toBeCloseTo(200 / 1000, 4);

    // Resize blocks even when regroundOnWindowMove=true (child layout may reflow)
    const somResizeH = createHarness({ regroundOnWindowMove: true });
    rememberSomMarks("{kate}", somMarks, Date.now(), { x: 100, y: 100, width: 800, height: 600 });
    somResizeH.world.layout = {
      ...somResizeH.world.layout,
      windows: somResizeH.world.layout.windows.map((w) =>
        w.id === BASE_KATE.id ? { ...w, width: 960 } : w,
      ),
    };
    const somResizeOut = await somResizeH.operate({ action: "click", window: "kate", which: 1 });
    expect(somResizeOut).toMatch(/^Nothing was clicked:/);
    expect(somResizeH.world.pointerCalls).toHaveLength(0);

    // (iv) A11y double-click blocks stale control rect when window moves +100px during bringForward,
    //      and safely re-queries fresh control rect when regroundOnWindowMove=true
    const a11yMove = createHarness({
      resolver: true,
      controlsList: async () => {
        a11yMove.world.layout = {
          ...a11yMove.world.layout,
          windows: a11yMove.world.layout.windows.map((w) =>
            w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
          ),
        };
        return {
          window: "notes.txt — Kate",
          controls: [
            { n: 1, kind: "button", name: "Item", rect: { x: 200, y: 200, width: 80, height: 30 } },
          ],
          more: 0,
          text: [],
        };
      },
    });
    const a11yOut = await a11yMove.operate({
      action: "click",
      window: "kate",
      name: "Item",
      how: "double",
    });
    expect(a11yOut).toMatch(/^Nothing was clicked:/);
    expect(a11yMove.world.pointerCalls).toHaveLength(0);

    let a11yListCalls = 0;
    const a11yReground = createHarness({
      resolver: true,
      regroundOnWindowMove: true,
      controlsList: async () => {
        a11yListCalls += 1;
        if (a11yListCalls === 1) {
          a11yReground.world.layout = {
            ...a11yReground.world.layout,
            windows: a11yReground.world.layout.windows.map((w) =>
              w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
            ),
          };
          return {
            window: "notes.txt — Kate",
            controls: [
              { n: 1, kind: "button", name: "Item", rect: { x: 200, y: 200, width: 80, height: 30 } },
            ],
            more: 0,
            text: [],
          };
        }
        return {
          window: "notes.txt — Kate",
          controls: [
            { n: 1, kind: "button", name: "Item", rect: { x: 300, y: 200, width: 80, height: 30 } },
          ],
          more: 0,
          text: [],
        };
      },
    });
    const a11yRegroundOut = await a11yReground.operate({
      action: "click",
      window: "kate",
      name: "Item",
      how: "double",
    });
    expect(a11yRegroundOut).toContain('Clicked (double) the button "Item" in org.kde.kate');
    expect(a11yReground.world.pointerCalls).toEqual([
      { x: 340 / 2000, y: 215 / 1000, click: { button: "left", clicks: 2 } },
    ]);

    // (v) CoActHybridRouter blocks stale GUI window bounds pre-act with actionExecuted=false
    //     and accurately reports actionExecuted=true on post-action sensitive modal / benign focus shift
    const router = new CoActHybridRouter();
    let a11yRan = 0;
    const coactRes = await router.routeAndExecute({
      intent: "Click toolbar Save button",
      targetDescription: "Save",
      action: "click",
      a11yList: {
        window: "notes.txt — Kate",
        controls: [{ n: 1, kind: "button", name: "Save", rect: { x: 200, y: 200, width: 60, height: 24 } }],
        more: 0,
        text: [],
      },
      window: { x: 100, y: 100, width: 800, height: 600 },
      getLiveWindow: async () => ({
        id: "{kate}",
        pid: 4242,
        app: "org.kde.kate",
        title: "notes.txt — Kate",
        x: 220,
        y: 100,
        width: 800,
        height: 600,
      }),
      executeA11y: async () => {
        a11yRan += 1;
        return "clicked";
      },
    });
    expect(coactRes.ok).toBe(false);
    expect(coactRes.actionExecuted).toBe(false);
    expect(coactRes.staleGeometryBlocked).toBe(true);
    expect(coactRes.boundsDeltaPx).toBe(120);
    expect(a11yRan).toBe(0);

    const coactPostModal = await router.routeAndExecute({
      intent: "Click toolbar Save button",
      targetDescription: "Save",
      action: "click",
      a11yList: {
        window: "notes.txt — Kate",
        controls: [{ n: 1, kind: "button", name: "Save", rect: { x: 200, y: 200, width: 60, height: 24 } }],
        more: 0,
        text: [],
      },
      window: { x: 100, y: 100, width: 800, height: 600 },
      getLiveWindow: async () => ({
        id: "{kate}",
        pid: 4242,
        app: "org.kde.kate",
        title: "notes.txt — Kate",
        x: 100,
        y: 100,
        width: 800,
        height: 600,
      }),
      executeA11y: async () => {
        a11yRan += 1;
        return "clicked";
      },
      getLivePostActionWindow: async () => ({
        id: "{bank}",
        pid: 9999,
        app: "chromium",
        title: "Chase Online Banking — Confirm Wire Transfer",
        x: 100,
        y: 100,
        width: 1000,
        height: 700,
      }),
    });
    expect(coactPostModal.ok).toBe(false);
    expect(coactPostModal.actionExecuted).toBe(true);
    expect(coactPostModal.focusChangedAfterAction).toBe(true);
    expect(coactPostModal.outsideTextTainted).toBe(true);
    expect(coactPostModal.error).toContain("Action already executed");
    expect(a11yRan).toBe(1);
  });

  it("4. focus changes to a benign window AFTER clicking -> 1 click executed, accurate receipt, NEVER 'Nothing was clicked', 0 duplicate clicks", async () => {
    const firefox = makeWindow({
      id: "{ff}",
      app: "firefox",
      title: "Project Docs — Mozilla Firefox",
      pid: 8888,
      active: true,
      order: 12,
      x: 150,
      y: 120,
      width: 1100,
      height: 750,
    });

    const { world, runner, operate } = createHarness({
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 },
        modelUsed: "qwen3.5-9b-2pass",
      }),
      onPointer: () => {
        // Clicking the button legitimately opened/focused Firefox!
        world.layout = {
          ...world.layout,
          windows: [{ ...BASE_KATE, active: false }, firefox, { ...HERS }],
        };
      },
    });

    const out = await operate({ action: "click", window: "kate", name: "Open Docs" });
    expect(out).not.toContain("Nothing was clicked");
    expect(out).toContain('Clicked "Open Docs" in org.kde.kate');
    expect(out).toContain("1 click executed");
    expect(out).toContain("Project Docs — Mozilla Firefox");
    expect(out).toContain("firefox");
    expect(world.pointerCalls).toHaveLength(1); // 0 duplicate clicks!

    const receipt = runner.getMetricsSnapshot().recentReceipts[0];
    expect(receipt).toMatchObject({
      ok: true,
      attempts: 1,
      actionExecuted: true,
      executedClicks: 1,
      hidInjectionsExecuted: 1,
      focusChangedAfterClick: true,
      classification: "expected_reached",
      postActionFocusWindow: expect.objectContaining({
        id: "{ff}",
        pid: 8888,
        app: "firefox",
        title: "Project Docs — Mozilla Firefox",
      }),
    });

    // Also verify A11y press that opens a benign dialog in the same app (same PID, new window id)
    const prefsDialog = makeWindow({
      id: "{kate-prefs}",
      app: "org.kde.kate",
      title: "Configure — Kate",
      pid: 4242,
      active: true,
      dialog: true,
      order: 12,
      x: 260,
      y: 220,
      width: 500,
      height: 400,
    });
    const a11yH = createHarness({
      onPress: () => {
        a11yH.world.layout = {
          ...a11yH.world.layout,
          windows: [{ ...BASE_KATE, active: false }, prefsDialog, { ...HERS }],
        };
        return { kind: "button", name: "Settings" };
      },
    });
    const pressOut = await a11yH.operate({ action: "press", window: "kate", name: "Settings" });
    expect(pressOut).not.toContain("Nothing was pressed");
    expect(pressOut).toContain('Pressed the button "Settings" in org.kde.kate');
    expect(pressOut).toContain("Configure — Kate");
    expect(a11yH.world.pressCalls).toHaveLength(1);
    expect(a11yH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: true,
      actionExecuted: true,
      focusChangedAfterClick: true,
    });
  });

  it("5. focus changes to a sensitive modal (UAC / banking / CJK password) AFTER clicking -> 1 click executed, visualTaintLatched=true, paused fail-closed, NEVER 'Nothing was clicked', 0 duplicate clicks", async () => {
    const modals: WindowDetail[] = [
      makeWindow({
        id: "{uac}",
        app: "consent.exe",
        title: "User Account Control — Allow this app to make changes?",
        pid: 101,
        active: true,
        dialog: true,
        order: 20,
        x: 350,
        y: 250,
        width: 520,
        height: 300,
      }),
      makeWindow({
        id: "{bank}",
        app: "chromium",
        title: "Chase Online Banking — Confirm Wire Transfer",
        pid: 102,
        active: true,
        order: 20,
        x: 150,
        y: 120,
        width: 1100,
        height: 750,
      }),
      makeWindow({
        id: "{cjk-ja}",
        app: "polkit-kde-authentication-agent-1",
        title: "管理者パスワード — 認証が必要です",
        pid: 103,
        active: true,
        dialog: true,
        order: 20,
        x: 350,
        y: 250,
        width: 480,
        height: 260,
      }),
      makeWindow({
        id: "{cjk-zh}",
        app: "kdesu",
        title: "管理员密码确认",
        pid: 104,
        active: true,
        dialog: true,
        order: 20,
        x: 350,
        y: 250,
        width: 480,
        height: 260,
      }),
    ];

    for (const modal of modals) {
      const { world, runner, operate } = createHarness({
        groundTargetInWindow: async () => ({
          grounded: true,
          coordinate: { normX: 0.25, normY: 0.4 },
          modelUsed: "qwen3.5-9b-2pass",
        }),
        onPointer: () => {
          // Sensitive modal pops up right AFTER the 1 click executes!
          world.layout = {
            ...world.layout,
            windows: [{ ...BASE_KATE, active: false }, modal, { ...HERS }],
          };
        },
      });

      const out = await operate({ action: "click", window: "kate", name: "Continue" });
      expect(out, modal.title).not.toContain("Nothing was clicked");
      expect(out, modal.title).toContain("1 click was executed");
      expect(out, modal.title).toContain("paused fail-closed");
      expect(out, modal.title).toContain("Do not click again");
      expect(world.pointerCalls, modal.title).toHaveLength(1); // 0 duplicate clicks!
      expect(world.tainted, modal.title).toBeGreaterThan(0);

      const receipt = runner.getMetricsSnapshot().recentReceipts[0];
      expect(receipt, modal.title).toMatchObject({
        ok: false,
        attempts: 1,
        actionExecuted: true,
        executedClicks: 1,
        hidInjectionsExecuted: 1,
        focusChangedAfterClick: true,
        classification: "unexpected_modal",
        replanAction: "fail_closed_pause_modal",
        visualTaintLatched: true,
        requiresUserConfirmation: true,
        postActionFocusWindow: expect.objectContaining({
          id: modal.id,
          app: modal.app,
          title: modal.title,
        }),
      });
    }

    // Also verify A11y fill when a sensitive modal pops up AFTER fill executed
    const cjkModal = modals[2] as WindowDetail;
    const fillH = createHarness({
      onFill: (text) => {
        fillH.world.layout = {
          ...fillH.world.layout,
          windows: [{ ...BASE_KATE, active: false }, cjkModal, { ...HERS }],
        };
        return { field: "Host", now: text };
      },
    });
    const fillOut = await fillH.operate({
      action: "fill",
      window: "kate",
      name: "Host",
      text: "staging.local",
    });
    expect(fillOut).not.toContain("Nothing was filled in");
    expect(fillOut).toContain('Filled in the field "Host"');
    expect(fillOut).toContain("paused fail-closed");
    expect(fillH.world.fillCalls).toHaveLength(1);
    expect(fillH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: true,
      classification: "unexpected_modal",
      visualTaintLatched: true,
      requiresUserConfirmation: true,
    });
  });

  it("6. pre-act focus steal, anti-cheat lock, handsOff & pre-act sensitive modal execute 0 clicks and report 'Nothing was clicked'", async () => {
    // 6a. Pre-act TOCTOU focus steal during grounding
    const thief = makeWindow({
      id: "{thief}",
      app: "discord",
      title: "Incoming Call — Discord",
      pid: 9111,
      active: true,
      order: 20,
      x: 1100,
      y: 200,
      width: 600,
      height: 500,
    });
    const stealH = createHarness({
      groundTargetInWindow: async () => {
        stealH.world.layout = {
          ...stealH.world.layout,
          windows: [{ ...BASE_KATE, active: false }, thief, { ...HERS }],
        };
        return {
          grounded: true,
          coordinate: { normX: 0.25, normY: 0.4 },
          modelUsed: "qwen3.5-9b-2pass",
        };
      },
    });
    const stealOut = await stealH.operate({ action: "click", window: "kate", name: "Apply" });
    expect(stealOut).toMatch(/^Nothing was clicked:/);
    expect(stealH.world.pointerCalls).toHaveLength(0);
    expect(stealH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: false,
      executedClicks: 0,
      hidInjectionsExecuted: 0,
      classification: "focus_stolen_or_moved",
    });

    // 6b. Anti-Cheat Safe Game Mode engages mid-step right before click
    const antiCheat = new AntiCheatBoundaryGuard();
    const acH = createHarness({
      antiCheatGuard: antiCheat,
      groundTargetInWindow: async () => {
        antiCheat.enterGame("Valorant", { fullscreen: true, pid: 7777 });
        return {
          grounded: true,
          coordinate: { normX: 0.25, normY: 0.4 },
          modelUsed: "qwen3.5-9b-2pass",
        };
      },
    });
    const acOut = await acH.operate({ action: "click", window: "kate", name: "Apply" });
    expect(acOut).toMatch(/^Nothing was clicked:/);
    expect(acOut).toContain("Anti-Cheat Safe Game Mode");
    expect(acH.world.pointerCalls).toHaveLength(0);
    expect(acH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: false,
      executedClicks: 0,
      hidInjectionsExecuted: 0,
      classification: "pre_act_blocked",
    });

    // 6c. Hands-off engages mid-step right before click
    const hoH = createHarness({
      groundTargetInWindow: async () => {
        hoH.world.handsOff = true;
        return {
          grounded: true,
          coordinate: { normX: 0.25, normY: 0.4 },
          modelUsed: "qwen3.5-9b-2pass",
        };
      },
    });
    const hoOut = await hoH.operate({ action: "click", window: "kate", name: "Apply" });
    expect(hoOut).toMatch(/^Nothing was clicked:/);
    expect(hoOut).toContain("Hands off");
    expect(hoH.world.pointerCalls).toHaveLength(0);
    expect(hoH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: false,
      executedClicks: 0,
      hidInjectionsExecuted: 0,
      classification: "pre_act_blocked",
    });

    // 6d. Sensitive modal intercepts focus BEFORE click
    const preModal = makeWindow({
      id: "{pre-uac}",
      app: "polkit-agent",
      title: "Authentication Required — sudo password",
      pid: 505,
      active: true,
      dialog: true,
      order: 25,
      x: 400,
      y: 250,
      width: 480,
      height: 260,
    });
    const preModalH = createHarness({
      groundTargetInWindow: async () => {
        preModalH.world.layout = {
          ...preModalH.world.layout,
          windows: [{ ...BASE_KATE, active: false }, preModal, { ...HERS }],
        };
        return {
          grounded: true,
          coordinate: { normX: 0.25, normY: 0.4 },
          modelUsed: "qwen3.5-9b-2pass",
        };
      },
    });
    const preModalOut = await preModalH.operate({ action: "click", window: "kate", name: "Apply" });
    expect(preModalOut).toMatch(/^Nothing was clicked:/);
    expect(preModalH.world.pointerCalls).toHaveLength(0);
    expect(preModalH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: false,
      executedClicks: 0,
      hidInjectionsExecuted: 0,
      classification: "unexpected_modal",
      visualTaintLatched: true,
      requiresUserConfirmation: true,
    });
  });

  it("7. covers dialog-close focus drop, double-click executedClicks=2, live windowAt bounds drift, key post-act transitions & scroll fresh geometry", async () => {
    // 7a. Clicking "OK" closes the dialog completely (post-act liveWindow = null):
    //     1 click executed, ok=true, focusChangedAfterClick=true, NEVER "Nothing was clicked", 0 duplicates
    const closeH = createHarness({
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 },
        modelUsed: "qwen3.5-9b-2pass",
      }),
      onPointer: () => {
        closeH.world.layout = { ...closeH.world.layout, windows: [{ ...HERS }] };
      },
    });
    const closeOut = await closeH.operate({ action: "click", window: "kate", name: "OK" });
    expect(closeOut).not.toContain("Nothing was clicked");
    expect(closeOut).toContain("1 click executed");
    expect(closeOut).toContain("Focus moved");
    expect(closeH.world.pointerCalls).toHaveLength(1);
    expect(closeH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: true,
      actionExecuted: true,
      executedClicks: 1,
      focusChangedAfterClick: true,
    });

    // 7b. Double-click records executedClicks=2 and reports 2 clicks executed on benign focus transition
    const dblH = createHarness({
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 },
        modelUsed: "qwen3.5-9b-2pass",
      }),
      onPointer: () => {
        dblH.world.layout = {
          ...dblH.world.layout,
          windows: [
            { ...BASE_KATE, active: false },
            makeWindow({
              id: "{viewer}",
              app: "okular",
              title: "report.pdf — Okular",
              pid: 6060,
              active: true,
              order: 12,
              x: 200,
              y: 120,
            }),
            { ...HERS },
          ],
        };
      },
    });
    const dblOut = await dblH.operate({
      action: "click",
      window: "kate",
      name: "report.pdf",
      how: "double",
    });
    expect(dblOut).not.toContain("Nothing was clicked");
    expect(dblOut).toContain("2 clicks executed");
    expect(dblOut).toContain("report.pdf — Okular");
    expect(dblH.world.pointerCalls).toHaveLength(1);
    expect(dblH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: true,
      actionExecuted: true,
      executedClicks: 2,
      hidInjectionsExecuted: 1,
      focusChangedAfterClick: true,
    });

    // 7c. If windowAt itself carries fresh moved bounds (+120px) even before layout refreshes,
    //     fresh windowAt bounds still block the stale click (0 clicks executed)
    const waBoundsH = createHarness({
      groundTargetInWindow: async () => ({
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 },
        modelUsed: "qwen3.5-9b-2pass",
      }),
    });
    waBoundsH.world.windowAtImpl = () =>
      ({
        id: BASE_KATE.id,
        app: BASE_KATE.app,
        title: BASE_KATE.title,
        pid: BASE_KATE.pid,
        x: BASE_KATE.x + 120,
        y: BASE_KATE.y,
        width: BASE_KATE.width,
        height: BASE_KATE.height,
      }) as { id: string; app: string; title: string };
    const waOut = await waBoundsH.operate({ action: "click", window: "kate", name: "Submit" });
    expect(waOut).toMatch(/^Nothing was clicked:/);
    expect(waBoundsH.world.pointerCalls).toHaveLength(0);
    expect(waBoundsH.runner.getMetricsSnapshot().recentReceipts[0]?.preActVerdict.boundsDeltaPx).toBe(
      120,
    );

    // 7d. Pressing Enter that opens a sensitive modal pauses fail-closed AND reports key was sent
    const keyH = createHarness({
      onKeys: () => {
        keyH.world.layout = {
          ...keyH.world.layout,
          windows: [
            { ...BASE_KATE, active: false },
            makeWindow({
              id: "{sudo-modal}",
              app: "polkit-agent",
              title: "Authentication Required — sudo password",
              pid: 555,
              active: true,
              dialog: true,
              order: 20,
              x: 400,
              y: 260,
              width: 480,
              height: 240,
            }),
            { ...HERS },
          ],
        };
      },
    });
    const keyOut = await keyH.operate({ action: "key", window: "kate", keys: "enter" });
    expect(keyOut).not.toContain("Nothing was pressed");
    expect(keyOut).toContain("Pressed enter in org.kde.kate");
    expect(keyOut).toContain("paused fail-closed");
    expect(keyH.world.keyCalls).toHaveLength(1);
    expect(keyH.runner.getMetricsSnapshot().recentReceipts[0]).toMatchObject({
      ok: false,
      actionExecuted: true,
      classification: "unexpected_modal",
      visualTaintLatched: true,
      requiresUserConfirmation: true,
    });

    // 7e. Scroll uses fresh post-focus geometry (centered on moved window, not stale coordinates)
    //     and blocks if the window moves again between bringForward and scroll execution!
    let layoutCalls = 0;
    const scrollH = createHarness();
    const origLayout = scrollH.adapter.windowManager.layout as ReturnType<typeof vi.fn>;
    origLayout.mockImplementation(async () => {
      layoutCalls += 1;
      // Call 1 (operate entry): x=100; Call 2+ (bringForwardFresh & pre-act): x=300 (center 700, 400)
      const x = layoutCalls >= 2 ? 300 : 100;
      return {
        width: 2000,
        height: 1000,
        windows: [{ ...BASE_KATE, x }, { ...HERS }],
      };
    });
    scrollH.world.windowAtImpl = (x, y) =>
      x >= 300 && x < 1100 && y >= 100 && y < 700
        ? { id: BASE_KATE.id, app: BASE_KATE.app, title: BASE_KATE.title }
        : null;
    const scrollOut = await scrollH.operate({ action: "scroll", window: "kate", amount: 5 });
    expect(scrollOut).toContain("Scrolled down in org.kde.kate");
    // Fresh center of x=300..1100, y=100..700 is (700, 400) -> (0.35, 0.4)
    expect(scrollH.world.pointerCalls).toEqual([{ x: 0.35, y: 0.4, click: undefined }]);
    expect(scrollH.world.scrollCalls).toEqual([5]);

    // If window shifts 200px AFTER bringForwardFresh right before scroll executes -> 0 scrolls
    let moveCalls = 0;
    const scrollMoveH = createHarness();
    const moveLayout = scrollMoveH.adapter.windowManager.layout as ReturnType<typeof vi.fn>;
    moveLayout.mockImplementation(async () => {
      moveCalls += 1;
      const x = moveCalls >= 3 ? 300 : 100;
      return {
        width: 2000,
        height: 1000,
        windows: [{ ...BASE_KATE, x }, { ...HERS }],
      };
    });
    const scrollBlocked = await scrollMoveH.operate({ action: "scroll", window: "kate", amount: 5 });
    expect(scrollBlocked).toMatch(/^Nothing was scrolled:/);
    expect(scrollBlocked).toContain("window movement");
    expect(scrollMoveH.world.scrollCalls).toHaveLength(0);
  });

  it("8. closes #1155 verifier regressions: CoActHybridRouter sensitive modals & maximized focus-steals, plus operate(type/key) post-act modal pause without external runner", async () => {
    const router = new CoActHybridRouter();
    const saveA11y = {
      window: "Draft.md",
      controls: [{ n: 1, kind: "button", name: "Save", rect: { x: 120, y: 120, width: 60, height: 24 } }],
      more: 0,
      text: [],
    };

    // 8a. CoActHybridRouter blocks UAC, Polkit, password managers, CJK & NFKC/ZWSP modals pre-act (0 executions)
    const sensitiveLiveWindows = [
      { id: "m1", pid: 101, app: "consent.exe", title: "User Account Control", x: 100, y: 100, width: 800, height: 600 },
      { id: "m2", pid: 102, app: "polkit-kde-authentication-agent-1", title: "Authentication Required", x: 100, y: 100, width: 800, height: 600 },
      { id: "m3", pid: 103, app: "keepassxc", title: "Vault.kdbx — KeePassXC", x: 100, y: 100, width: 800, height: 600 },
      { id: "m4", pid: 104, app: "1Password", title: "Unlock 1Password", x: 100, y: 100, width: 800, height: 600 },
      { id: "m5", pid: 105, app: "polkit-agent", title: "管理者パスワード", x: 100, y: 100, width: 800, height: 600 },
      { id: "m6", pid: 106, app: "dialog", title: "Ａｕｔｈｅｎｔｉｃａｔｉｏｎ\u200b Required", x: 100, y: 100, width: 800, height: 600 },
    ];
    let preBlockedRuns = 0;
    for (const modalWin of sensitiveLiveWindows) {
      const res = await router.routeAndExecute({
        intent: "Click toolbar Save button",
        targetDescription: "Save",
        action: "click",
        a11yList: saveA11y,
        window: { x: 100, y: 100, width: 800, height: 600 },
        getLiveWindow: async () => modalWin,
        executeA11y: async () => {
          preBlockedRuns += 1;
          return "clicked";
        },
      });
      expect(res.ok, modalWin.title).toBe(false);
      expect(res.actionExecuted, modalWin.title).toBe(false);
      expect(res.outsideTextTainted, modalWin.title).toBe(true);
    }
    expect(preBlockedRuns).toBe(0);

    // Also blocks visual_grounding tier in CoActHybridRouter when getLiveWindow returns UAC/Polkit
    let vgCalls = 0;
    const vgRouter = new CoActHybridRouter({
      visualGrounder: {
        groundElement: async () => {
          vgCalls += 1;
          return { grounded: true, coordinate: { x: 200, y: 200, normX: 0.1, normY: 0.2, confidence: 0.9, coordinateSpace: "normalized-1000" }, reason: "ok" };
        },
      } as unknown as NonNullable<ConstructorParameters<typeof CoActHybridRouter>[0]>["visualGrounder"],
    });
    const vgModal = await vgRouter.routeAndExecute({
      intent: "Click custom canvas node",
      action: "click",
      requiresVisualCanvas: true,
      safety: { windowApp: "Blender", windowTitle: "Scene.blend" },
      window: { x: 100, y: 100, width: 800, height: 600 },
      visualFallback: {
        imagePng: Buffer.from([0]),
        imageSize: { width: 800, height: 600 },
        targetDescription: "canvas node",
      },
      getLiveWindow: async () => ({
        id: "w-uac",
        pid: 101,
        app: "consent.exe",
        title: "User Account Control",
        x: 100,
        y: 100,
        width: 800,
        height: 600,
      }),
    });
    expect(vgModal.ok).toBe(false);
    expect(vgModal.actionExecuted).toBe(false);
    expect(vgModal.outsideTextTainted).toBe(true);
    expect(vgCalls).toBe(0);

    // Also blocks post-act UAC modal in CoActHybridRouter with actionExecuted=true & outsideTextTainted=true
    let postActRuns = 0;
    const postUac = await router.routeAndExecute({
      intent: "Click toolbar Save button",
      targetDescription: "Save",
      action: "click",
      safety: { windowApp: "TestEditor", windowTitle: "Draft.md" },
      a11yList: saveA11y,
      window: { x: 100, y: 100, width: 800, height: 600 },
      getLiveWindow: async () => ({
        id: "w-ed",
        pid: 4242,
        app: "TestEditor",
        title: "Draft.md",
        x: 100,
        y: 100,
        width: 800,
        height: 600,
      }),
      executeA11y: async () => {
        postActRuns += 1;
        return "clicked";
      },
      getLivePostActionWindow: async () => ({
        id: "w-uac",
        pid: 101,
        app: "consent.exe",
        title: "User Account Control",
        x: 400,
        y: 250,
        width: 500,
        height: 300,
      }),
    });
    expect(postUac.ok).toBe(false);
    expect(postUac.actionExecuted).toBe(true);
    expect(postUac.outsideTextTainted).toBe(true);
    expect(postUac.focusChangedAfterAction).toBe(true);
    expect(postUac.error).toContain("Action already executed");
    expect(postActRuns).toBe(1);

    // 8b. CoActHybridRouter blocks same-size/maximized focus steal (boundsDeltaPx === 0) AND when request.window is omitted
    let stealRuns = 0;
    const maximizedSteal = await router.routeAndExecute({
      intent: "Click toolbar Save button",
      targetDescription: "Save",
      action: "click",
      safety: { windowApp: "TestEditor", windowTitle: "Draft.md" },
      a11yList: saveA11y,
      window: { x: 0, y: 0, width: 1920, height: 1080 },
      getLiveWindow: async () => ({
        id: "win-terminal",
        pid: 8888,
        app: "Konsole",
        title: "root@workstation",
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      }),
      executeA11y: async () => {
        stealRuns += 1;
        return "clicked";
      },
    });
    expect(maximizedSteal.ok).toBe(false);
    expect(maximizedSteal.actionExecuted).toBe(false);
    expect(maximizedSteal.staleGeometryBlocked).toBe(true);

    const omittedWindowSteal = await router.routeAndExecute({
      intent: "Click toolbar Save button",
      targetDescription: "Save",
      action: "click",
      supportsSemanticPress: true,
      safety: { windowApp: "TestEditor", windowId: "w-ed", windowPid: 4242 },
      a11yList: saveA11y,
      getLiveWindow: async () => ({
        id: "win-terminal",
        pid: 8888,
        app: "Konsole",
        title: "root@workstation",
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      }),
      executeA11y: async () => {
        stealRuns += 1;
        return "clicked";
      },
    });
    expect(omittedWindowSteal.ok).toBe(false);
    expect(omittedWindowSteal.actionExecuted).toBe(false);
    expect(omittedWindowSteal.staleGeometryBlocked).toBe(true);
    expect(stealRuns).toBe(0);

    // 8c. operate(key) & operate(type) WITH services.actionTransactionRunner OMITTED still pause
    //     fail-closed and call host.noteOutsideText() when UAC appears post-action!
    const uacModal = makeWindow({
      id: "{uac-post}",
      app: "consent.exe",
      title: "User Account Control",
      pid: 707,
      active: true,
      dialog: true,
      order: 30,
      x: 420,
      y: 260,
      width: 500,
      height: 300,
    });

    const keyNoRunner = createHarness({
      attachTransactionRunner: false,
      onKeys: () => {
        keyNoRunner.world.layout = {
          ...keyNoRunner.world.layout,
          windows: [{ ...BASE_KATE, active: false }, uacModal, { ...HERS }],
        };
      },
    });
    const keyOut = await keyNoRunner.operate({ action: "key", window: "kate", keys: "enter" });
    expect(keyOut).not.toContain("Nothing was pressed");
    expect(keyOut).toContain("Pressed enter in org.kde.kate");
    expect(keyOut).toContain("paused fail-closed");
    expect(keyNoRunner.world.tainted).toBeGreaterThan(0);
    expect(keyNoRunner.world.keyCalls).toHaveLength(1);

    const typeNoRunner = createHarness({ attachTransactionRunner: false });
    const origType = typeNoRunner.adapter.inputInjector.type as ReturnType<typeof vi.fn>;
    origType.mockImplementationOnce(async () => {
      typeNoRunner.world.layout = {
        ...typeNoRunner.world.layout,
        windows: [{ ...BASE_KATE, active: false }, uacModal, { ...HERS }],
      };
    });
    const typeOut = await typeNoRunner.operate({ action: "type", window: "kate", text: "hello" });
    expect(typeOut).not.toContain("Nothing was typed");
    expect(typeOut).toContain("Typed 5 characters into org.kde.kate");
    expect(typeOut).toContain("paused fail-closed");
    expect(typeNoRunner.world.tainted).toBeGreaterThan(0);
    expect(origType).toHaveBeenCalledTimes(1);
  });
});
