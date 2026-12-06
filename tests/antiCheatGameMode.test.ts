import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLanGameCopilotPlugin, execute as executeLanGameCopilot } from "../plugins/lan-game-copilot/index.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  AntiCheatBoundaryError,
  AntiCheatBoundaryGuard,
  buildCore0PinningPlan,
  classifyProtectedGame,
  Core0AffinityController,
  GameModeHudRouter,
  isForbiddenProcessMemoryPath,
  resolveGameModeHudRoute,
} from "../src/core/antiCheatGuard.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { createPlatformAdapter, type PlatformAdapter } from "../src/core/platform/adapter.ts";
import type { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { MacOsPlatformAdapter } from "../src/core/platform/macos.ts";
import { assertSafeDesktopDispatch } from "../src/core/platform/safety.ts";
import { WindowsPlatformAdapter } from "../src/core/platform/windows.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { shouldCheckGithubUpdates } from "../src/shared/edition.ts";
import type { DisplayWorkArea } from "../src/shared/spatialStage.ts";

class FakeHandsHelper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: Record<string, unknown>[] = [];
  readonly kill = vi.fn();
  inputEnded = false;

  constructor() {
    super();
    let pending = "";
    this.stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      let end = pending.indexOf("\n");
      while (end !== -1) {
        const req = JSON.parse(pending.slice(0, end)) as Record<string, unknown>;
        pending = pending.slice(end + 1);
        this.requests.push(req);
        this.stdout.write(`${JSON.stringify({ id: req["id"], ok: true, controls: true, input: true })}\n`);
        end = pending.indexOf("\n");
      }
    });
    this.stdin.on("end", () => {
      this.inputEnded = true;
      this.emit("exit", 0);
    });
  }
}

describe("Phase 3.4 Verifiable Anti-Cheat Safe Game Mode Boundary & Virtual-HID Lock", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "astra-anticheat-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("classifies protected kernel/competitive anti-cheat titles and refuses memory reads / DLL injection", () => {
    expect(classifyProtectedGame("VALORANT-Win64-Shipping.exe")).toMatchObject({
      protected: true,
      antiCheat: "Riot Vanguard",
    });
    expect(classifyProtectedGame("EasyAntiCheat_EOS.exe")).toMatchObject({
      protected: true,
      antiCheat: "Easy Anti-Cheat",
    });
    expect(classifyProtectedGame("BEService.exe")).toMatchObject({
      protected: true,
      antiCheat: "BattlEye",
    });
    expect(classifyProtectedGame("aces.exe")).toMatchObject({
      protected: true,
      antiCheat: "Easy Anti-Cheat",
    });
    expect(classifyProtectedGame("notepad.exe").protected).toBe(false);

    expect(isForbiddenProcessMemoryPath("/proc/4242/mem")).toBe(true);
    expect(isForbiddenProcessMemoryPath("/proc/self/maps")).toBe(true);
    expect(isForbiddenProcessMemoryPath("/dev/mem")).toBe(true);
    expect(isForbiddenProcessMemoryPath("\\\\.\\PhysicalDrive0")).toBe(true);
    expect(isForbiddenProcessMemoryPath("\\Device\\PhysicalMemory")).toBe(true);
    expect(isForbiddenProcessMemoryPath("\\\\?\\Device\\PhysicalMemory")).toBe(true);
    expect(isForbiddenProcessMemoryPath("/Device/PhysicalMemory")).toBe(true);
    expect(isForbiddenProcessMemoryPath("/tmp/telemetry/status.json")).toBe(false);
    expect(isForbiddenProcessMemoryPath("/home/user/notes.txt")).toBe(false);

    const guard = new AntiCheatBoundaryGuard();
    guard.enterGame("VALORANT-Win64-Shipping.exe", { fullscreen: true });

    expect(() => guard.assertNoMemoryRead("/proc/999/mem")).toThrow(AntiCheatBoundaryError);
    expect(() => guard.assertNoDllInjection("dxgi.dll")).toThrow(AntiCheatBoundaryError);

    const cleanReport = guard.verifyCompliance({});
    expect(cleanReport.compliant).toBe(true);
    expect(cleanReport.guarantees).toEqual({
      zeroGameMemoryReads: true,
      zeroDllInjection: true,
      hardVirtualHidLock: true,
    });
    expect(cleanReport.counters.memoryReadAttemptsBlocked).toBe(1);
    expect(cleanReport.counters.dllInjectionAttemptsBlocked).toBe(1);

    const dirtyReport = guard.verifyCompliance({ LD_PRELOAD: "/tmp/hook.so" });
    expect(dirtyReport.compliant).toBe(false);
    expect(dirtyReport.environmentViolations[0]).toMatch(/LD_PRELOAD/);
  });

  it("enforces 0 virtual HID calls, 0 helper spawns, and immediate helper rest during protected games", async () => {
    let activeOnGpu: string | null = null;
    let now = new Date("2026-11-30T20:00:00Z");
    const guard = new AntiCheatBoundaryGuard({ now: () => now });
    const games = new GameWatch({
      file: join(tempDir, "play-log.json"),
      antiCheatGuard: guard,
      look: async () => activeOnGpu,
      now: () => now,
    });

    const helpers: FakeHandsHelper[] = [];
    const hands = new Hands({
      script: "/unused/hands.py",
      antiCheatGuard: guard,
      start: () => {
        const helper = new FakeHandsHelper();
        helpers.push(helper);
        return helper as unknown as ChildProcessWithoutNullStreams;
      },
    });

    // 1. Before any game starts, virtual HID works normally and spawns 1 helper.
    await hands.pointer(0.5, 0.5, { button: "left", clicks: 1 });
    expect(helpers).toHaveLength(1);
    expect(helpers[0]?.requests.some((r) => r["op"] === "pointer")).toBe(true);

    // 2. Protected game (Vanguard / Valorant) appears -> IMMEDIATELY locks virtual HID and rests active helper!
    activeOnGpu = "VALORANT-Win64-Shipping.exe";
    await games.look();
    expect(guard.isVirtualHidLocked()).toBe(true);
    expect(games.isVirtualHidLocked()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(helpers[0]?.inputEnded).toBe(true);

    // Confirm second look makes game confirmed active.
    now = new Date(now.getTime() + 30_000);
    await games.look();
    expect(games.current()?.game).toBe("VALORANT-Win64-Shipping.exe");

    // 3. Every virtual HID operation MUST fail closed with 0 new helper spawns and 0 sent requests!
    await expect(hands.pointer(0.2, 0.3, { button: "left", clicks: 1 })).rejects.toThrow(
      AntiCheatBoundaryError,
    );
    await expect(hands.scroll(3)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(hands.keys(["ctrl", "s"])).rejects.toThrow(AntiCheatBoundaryError);
    await expect(hands.press({ pid: 100, title: "Editor" }, { name: "Save" })).rejects.toThrow(
      AntiCheatBoundaryError,
    );
    await expect(
      hands.fill({ pid: 100, title: "Editor" }, { name: "Search" }, "abc"),
    ).rejects.toThrow(AntiCheatBoundaryError);

    expect(helpers).toHaveLength(1); // ZERO helpers spawned during game!
    expect(await hands.abilities()).toMatchObject({ controls: false, input: false });
    expect(helpers).toHaveLength(1);

    const compliance = games.complianceReport({});
    expect(compliance.compliant).toBe(true);
    expect(compliance.virtualHidLocked).toBe(true);
    expect(compliance.counters.virtualHidAttemptsBlocked).toBe(5);
    expect(compliance.guarantees.zeroGameMemoryReads).toBe(true);
    expect(compliance.guarantees.zeroDllInjection).toBe(true);

    // 4. Game ends (2 missing looks) -> virtual-HID lock releases cleanly and desktop input resumes.
    activeOnGpu = null;
    now = new Date(now.getTime() + 30_000);
    await games.look();
    now = new Date(now.getTime() + 30_000);
    await games.look();
    expect(games.current()).toBeNull();
    expect(guard.isVirtualHidLocked()).toBe(false);

    await hands.scroll(1);
    expect(helpers).toHaveLength(2);
    expect(helpers[1]?.requests[0]?.["op"]).toBe("scroll");

    await games.stop();
    await hands.dispose();
  });

  it("blocks HandsTools operate actions and PlatformAdapter inputInjector with 0 calls while locked", async () => {
    const guard = new AntiCheatBoundaryGuard();
    guard.enterGame("EasyAntiCheat_EOS.exe", { fullscreen: true });

    const pointerSpy = vi.fn(async () => undefined);
    const scrollSpy = vi.fn(async () => undefined);
    const keysSpy = vi.fn(async () => undefined);
    const typeSpy = vi.fn(async () => undefined);
    const actSpy = vi.fn(async () => true);

    const win: WindowDetail = {
      id: "w-1",
      app: "notepad.exe",
      title: "Notes",
      active: true,
      minimized: false,
      pid: 555,
      fullScreen: false,
      dialog: false,
      order: 1,
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    };
    const layout: DesktopLayout = { windows: [win], width: 1920, height: 1080 };

    const adapter = {
      platform: "win32",
      windowManager: {
        layout: vi.fn(async () => layout),
        windowAt: vi.fn(async () => ({ id: win.id, app: win.app, title: win.title })),
        act: actSpy,
      },
      accessibilityTree: {
        controls: vi.fn(async () => ({ window: "Notes", controls: [], more: 0, text: [] })),
        press: vi.fn(async () => ({ kind: "button", name: "Save" })),
        fill: vi.fn(async () => ({ field: "Body", now: "hi" })),
      },
      inputInjector: {
        pointer: pointerSpy,
        scroll: scrollSpy,
        keys: keysSpy,
        type: typeSpy,
      },
    } as unknown as PlatformAdapter;

    const hands = new Hands({ script: "/unused/hands.py", adapter, antiCheatGuard: guard });
    const host: ToolHost = {
      policy: () => ({
        workspace: tempDir,
        home: tempDir,
        windows: async () => [win],
        ownApps: ["astra-navi-desktop"],
      }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      ask: () => Promise.resolve(true),
      step: () => 1,
    };

    const tools = createHandsTools(host, {
      hands,
      adapter,
      antiCheatGuard: guard,
      scriptDir: tempDir,
      ownApps: ["astra-navi-desktop"],
    });
    const operate = tools[TOOLS.operate]?.handler as (input: Record<string, unknown>) => Promise<string>;

    const keyRes = await operate({ action: "key", window: "Notes", keys: "enter" });
    expect(keyRes).toMatch(/virtual-HID lock active/i);
    const typeRes = await operate({ action: "type", window: "Notes", text: "hello" });
    expect(typeRes).toMatch(/virtual-HID lock active/i);
    const scrollRes = await operate({ action: "scroll", window: "Notes", amount: 3 });
    expect(scrollRes).toMatch(/virtual-HID lock active/i);

    expect(pointerSpy).not.toHaveBeenCalled();
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(keysSpy).not.toHaveBeenCalled();
    expect(typeSpy).not.toHaveBeenCalled();
    expect(actSpy).not.toHaveBeenCalled();

    await hands.dispose();
  });

  it("wires one shared AntiCheatBoundaryGuard across AstraDaemon -> GameWatch, Reach, Hands, HandsTools, DesktopTools without paywall (F05a)", async () => {
    const sockPath = join(tempDir, "runtime-ac.sock");
    const tokenFile = join(tempDir, "runtime-ac.token");
    const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    process.env["ASTRA_NAVI_DATA_DIR"] = tempDir;

    const daemon = new AstraDaemon({
      dataDirOverride: tempDir,
      workspaceDirOverride: tempDir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
    });

    await daemon.start();
    try {
      const guard = daemon.getAntiCheatGuard();
      const gameWatch = daemon.getGameWatch();
      const reach = daemon.getReach();
      expect(guard).not.toBeNull();
      expect(gameWatch?.antiCheatGuard()).toBe(guard);
      expect(reach?.handsServices.antiCheatGuard).toBe(guard);
      expect(reach?.desktopExtras.antiCheatGuard).toBe(guard);
      expect(reach?.hands.hasAntiCheatGuard()).toBe(true);

      // Activating Safe Game Mode on the shared guard locks Reach's Hands immediately (even with skipBackgroundTimers)
      if (!guard || !reach) throw new Error("Expected daemon guard and reach to be initialized");
      guard.enterGame("VALORANT-Win64-Shipping.exe", { fullscreen: true });
      expect(reach.hands.isVirtualHidLocked()).toBe(true);
      await expect(reach.hands.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
      await expect(reach.hands.keys(["w"])).rejects.toThrow(AntiCheatBoundaryError);
      guard.exitGame();
      expect(reach.hands.isVirtualHidLocked()).toBe(false);
    } finally {
      await daemon.stop();
      if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
      else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
    }
  });

  it("fails closed synchronously on EAC/BattlEye/Vanguard BEFORE GameWatch 7s polling ticks across HandsTools, DesktopTools, safety.ts, and Hands (F05a)", async () => {
    const protectedTitles = [
      { app: "EasyAntiCheat_EOS.exe", title: "Apex Legends" },
      { app: "BEService.exe", title: "Escape from Tarkov" },
      { app: "VALORANT-Win64-Shipping.exe", title: "VALORANT" },
    ];

    for (const game of protectedTitles) {
      // Fresh unlocked guard (simulates before GameWatch 7s timer runs) AND no-guard paths.
      const guard = new AntiCheatBoundaryGuard();
      const pointerSpy = vi.fn(async () => undefined);
      const scrollSpy = vi.fn(async () => undefined);
      const keysSpy = vi.fn(async () => undefined);
      const typeSpy = vi.fn(async () => undefined);
      const actSpy = vi.fn(async () => true);
      const clipWriteSpy = vi.fn(async () => undefined);
      const pressSpy = vi.fn(async () => ({ kind: "button", name: "Play" }));
      const fillSpy = vi.fn(async () => ({ field: "Chat", now: "hi" }));

      const gameWin: WindowDetail = {
        id: "w-game",
        app: game.app,
        title: game.title,
        active: true,
        minimized: false,
        pid: 777,
        fullScreen: true,
        dialog: false,
        order: 2,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      };
      const notesWin: WindowDetail = {
        id: "w-notes",
        app: "notepad.exe",
        title: "Notes",
        active: false,
        minimized: false,
        pid: 555,
        fullScreen: false,
        dialog: false,
        order: 1,
        x: 0,
        y: 0,
        width: 800,
        height: 600,
      };
      const layout: DesktopLayout = { windows: [gameWin, notesWin], width: 1920, height: 1080 };

      const adapter = {
        platform: "win32",
        windowManager: {
          layout: vi.fn(async () => layout),
          windowAt: vi.fn(async () => ({ id: gameWin.id, app: gameWin.app, title: gameWin.title })),
          act: actSpy,
          lockScreen: vi.fn(async () => undefined),
        },
        accessibilityTree: {
          controls: vi.fn(async () => ({ window: gameWin.title, controls: [], more: 0, text: [] })),
          press: pressSpy,
          fill: fillSpy,
        },
        inputInjector: {
          pointer: pointerSpy,
          scroll: scrollSpy,
          keys: keysSpy,
          type: typeSpy,
        },
        clipboard: {
          read: vi.fn(async () => ""),
          write: clipWriteSpy,
        },
      } as unknown as PlatformAdapter;

      // 1. assertSafeDesktopDispatch blocks protected target or protected foreground synchronously even without guard.
      expect(
        assertSafeDesktopDispatch({
          handsOff: false,
          action: "click",
          targetWindow: notesWin,
          actualForeground: gameWin,
        }).allowed,
      ).toBe(false);
      expect(
        assertSafeDesktopDispatch({
          handsOff: false,
          action: "type",
          targetWindow: gameWin,
          actualForeground: gameWin,
        }).allowed,
      ).toBe(false);

      // 2. Direct Hands calls fail closed synchronously when protected target is given (even without guard).
      const unguardedHands = new Hands({ script: "/unused/hands.py", adapter });
      await expect(unguardedHands.press({ pid: 777, title: game.title, app: game.app }, { name: "Play" })).rejects.toThrow(
        AntiCheatBoundaryError,
      );
      await expect(
        unguardedHands.fill({ pid: 777, title: game.title, app: game.app }, { name: "Chat" }, "gg"),
      ).rejects.toThrow(AntiCheatBoundaryError);
      await expect(unguardedHands.pointer(0.5, 0.5, undefined, { app: game.app })).rejects.toThrow(
        AntiCheatBoundaryError,
      );
      await expect(unguardedHands.keys(["w"], 1, { app: game.app })).rejects.toThrow(
        AntiCheatBoundaryError,
      );
      await unguardedHands.dispose();

      // 3. HandsTools & DesktopTools block before bringForward / act / clipboard write!
      const hands = new Hands({ script: "/unused/hands.py", adapter, antiCheatGuard: guard });
      const host: ToolHost = {
        policy: () => ({
          workspace: tempDir,
          home: tempDir,
          windows: async () => layout.windows,
          ownApps: ["astra-navi-desktop"],
        }),
        memory: undefined as never,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: () => Promise.resolve(true),
        step: () => 1,
      };
      const handsTools = createHandsTools(host, {
        hands,
        adapter,
        antiCheatGuard: guard,
        scriptDir: tempDir,
        ownApps: ["astra-navi-desktop"],
      });
      const desktopTools = createDesktopTools(host, {
        adapter,
        antiCheatGuard: guard,
        scriptDir: tempDir,
        ownApps: ["astra-navi-desktop"],
      });

      const operate = handsTools[TOOLS.operate]?.handler as (i: Record<string, unknown>) => Promise<string>;
      const windowsTool = desktopTools[TOOLS.windows]?.handler as (i: Record<string, unknown>) => Promise<string>;
      const clipboardTool = desktopTools[TOOLS.clipboard]?.handler as (i: Record<string, unknown>) => Promise<string>;

      // Targeting the game directly OR targeting Notes while the game is foregrounded MUST fail closed.
      await expect(operate({ action: "type", window: game.title, text: "hi" })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(operate({ action: "key", window: "Notes", keys: "enter" })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(operate({ action: "scroll", window: "Notes", amount: 2 })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(operate({ action: "controls", window: game.title })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(windowsTool({ action: "focus", window: game.title })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(windowsTool({ action: "minimize", window: "Notes" })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );
      await expect(clipboardTool({ action: "write", text: "blocked" })).resolves.toMatch(
        /Anti-Cheat Safe Game Mode/i,
      );

      expect(actSpy).not.toHaveBeenCalled();
      expect(pointerSpy).not.toHaveBeenCalled();
      expect(scrollSpy).not.toHaveBeenCalled();
      expect(keysSpy).not.toHaveBeenCalled();
      expect(typeSpy).not.toHaveBeenCalled();
      expect(pressSpy).not.toHaveBeenCalled();
      expect(fillSpy).not.toHaveBeenCalled();
      expect(clipWriteSpy).not.toHaveBeenCalled();

      await hands.dispose();
    }
  });

  it("blocks Windows, Linux, and macOS PlatformAdapter virtual-HID & window actions when AntiCheatBoundaryGuard is locked (F05a)", async () => {
    const guard = new AntiCheatBoundaryGuard();
    guard.enterGame("BEService.exe", { fullscreen: true });

    const winRun = vi.fn(async () => "true");
    const winAdapter = new WindowsPlatformAdapter({
      scriptPath: "hands/win_hands.ps1",
      runScript: winRun,
      antiCheatGuard: guard,
    });
    await expect(winAdapter.inputInjector.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(winAdapter.inputInjector.keys(["ctrl", "a"])).rejects.toThrow(AntiCheatBoundaryError);
    await expect(winAdapter.inputInjector.type("abc")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(winAdapter.inputInjector.scroll(2)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(winAdapter.windowManager.act("10", "focus")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(winAdapter.accessibilityTree.press({ pid: 1, title: "App" }, { name: "Ok" })).rejects.toThrow(
      AntiCheatBoundaryError,
    );
    await expect(winAdapter.clipboard.write("x")).rejects.toThrow(AntiCheatBoundaryError);
    expect(winRun).not.toHaveBeenCalled();

    const macRun = vi.fn(async () => ({ stdout: "true", stderr: "" }));
    const macAdapter = new MacOsPlatformAdapter({
      runCommand: macRun,
      antiCheatGuard: guard,
    });
    await expect(macAdapter.inputInjector.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(macAdapter.inputInjector.keys(["cmd", "c"])).rejects.toThrow(AntiCheatBoundaryError);
    await expect(macAdapter.inputInjector.type("abc")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(macAdapter.inputInjector.scroll(1)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(macAdapter.windowManager.act("123:App", "focus")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(macAdapter.clipboard.write("x")).rejects.toThrow(AntiCheatBoundaryError);
    expect(macRun).not.toHaveBeenCalled();

    const linuxRunner = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const linuxCreated = createPlatformAdapter({
      platform: "linux",
      scriptDir: tempDir,
      antiCheatGuard: guard,
    }) as LinuxPlatformAdapter;
    await expect(linuxCreated.inputInjector.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(linuxCreated.inputInjector.keys(["ctrl", "v"])).rejects.toThrow(AntiCheatBoundaryError);
    await expect(linuxCreated.inputInjector.type("abc")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(linuxCreated.inputInjector.scroll(1)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(linuxCreated.windowManager.act("w1", "focus")).rejects.toThrow(AntiCheatBoundaryError);
    await expect(linuxCreated.clipboard.write("x")).rejects.toThrow(AntiCheatBoundaryError);
    expect(linuxRunner).not.toHaveBeenCalled();
    linuxCreated.dispose();
  });
});

describe("Phase 3.4 Opt-In Core-0 Helper Affinity Pinning & Monitor-2 / Mobile Station HUD Routing", () => {
  it("keeps Core-0 pinning opt-in, pins ONLY Astra-owned helper PIDs, refuses external/game PIDs, and restores cleanly", async () => {
    const execCalls: { bin: string; args: readonly string[] }[] = [];
    const priorityCalls: { pid: number; prio: number }[] = [];
    const guard = new AntiCheatBoundaryGuard();

    const controller = new Core0AffinityController({
      enabled: false, // default opt-in off
      platform: "linux",
      selfPid: 1001,
      guard,
      execFileFn: async (bin, args) => {
        execCalls.push({ bin, args });
        return { stdout: "", stderr: "" };
      },
      getPriorityFn: () => 0,
      setPriorityFn: (pid, prio) => {
        priorityCalls.push({ pid, prio });
      },
    });
    controller.registerHelperPid(1002);

    // Disabled by default -> zero OS calls.
    const disabledRes = await controller.pinHelperProcess(1001);
    expect(disabledRes.applied).toBe(false);
    expect(execCalls).toHaveLength(0);
    expect(priorityCalls).toHaveLength(0);

    // Attempting to touch an unregistered / game PID (e.g. 9999) is ALWAYS blocked!
    await expect(controller.pinHelperProcess(9999)).rejects.toThrow(AntiCheatBoundaryError);
    expect(guard.verifyCompliance({}).counters.externalProcessPinAttemptsBlocked).toBe(1);
    expect(execCalls).toHaveLength(0);

    // Opt-in enabled -> pins ONLY registered Astra PIDs (1001 & 1002) to Core 0 with lowered priority.
    controller.setEnabled(true);
    const results = await controller.pinAllOwnedHelpers();
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.applied && r.priorityApplied && r.affinityApplied)).toBe(true);
    expect(execCalls).toEqual([
      { bin: "taskset", args: ["-cp", "0", "1001"] },
      { bin: "taskset", args: ["-cp", "0", "1002"] },
    ]);
    expect(priorityCalls).toEqual([
      { pid: 1001, prio: 10 },
      { pid: 1002, prio: 10 },
    ]);

    // Restore on game exit puts original priority and full CPU affinity back.
    const restored = await controller.restoreAll();
    expect(restored).toBe(2);
    expect(priorityCalls.slice(-2)).toEqual([
      { pid: 1001, prio: 0 },
      { pid: 1002, prio: 0 },
    ]);
    expect(execCalls.slice(-2)).toEqual([
      { bin: "taskset", args: ["-cp", "0-1023", "1001"] },
      { bin: "taskset", args: ["-cp", "0-1023", "1002"] },
    ]);

    // Cross-platform plan verification (win32 & darwin).
    const winPlan = buildCore0PinningPlan(4321, "win32", {
      coreIndex: 0,
      priority: "low",
      env: { SystemRoot: "C:\\Windows" },
    });
    expect(winPlan.affinitySupported).toBe(true);
    expect(winPlan.command?.bin).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(winPlan.command?.args.join(" ")).toContain("Get-Process -Id 4321");
    expect(winPlan.command?.args.join(" ")).toContain("ProcessorAffinity = 1");
    expect(winPlan.command?.args.join(" ")).toContain("PriorityClass = 'Idle'");

    const macPlan = buildCore0PinningPlan(4321, "darwin", { priority: "below-normal" });
    expect(macPlan.affinitySupported).toBe(false);
    expect(macPlan.command).toBeNull();
  });

  it("shifts HUD status/alerts cleanly off Monitor 1 to Monitor 2, Mobile Station, or quiet-hold", () => {
    const primaryDisplay: DisplayWorkArea = {
      id: "monitor-1",
      x: 0,
      y: 0,
      width: 2560,
      height: 1440,
      primary: true,
    };
    const dualDisplays: DisplayWorkArea[] = [
      primaryDisplay,
      { id: "monitor-2", x: 2560, y: 0, width: 1920, height: 1080, primary: false },
    ];
    const singleDisplay: DisplayWorkArea[] = [primaryDisplay];

    // Idle -> stays on Monitor 1.
    const idle = resolveGameModeHudRoute({
      gameActive: false,
      displays: dualDisplays,
      mobileStationConnected: true,
    });
    expect(idle.route).toBe("monitor-1-normal");
    expect(idle.suppressMonitor1Overlay).toBe(false);

    // Dual monitor + fullscreen game -> Monitor 2, Monitor 1 overlay suppressed.
    const dual = resolveGameModeHudRoute({
      gameActive: true,
      gameName: "War Thunder",
      fullscreen: true,
      displays: dualDisplays,
      mobileStationConnected: true,
    });
    expect(dual.route).toBe("monitor-2");
    expect(dual.targetDisplayId).toBe("monitor-2");
    expect(dual.suppressMonitor1Overlay).toBe(true);
    expect(dual.forwardToMobileStation).toBe(true);

    // Single monitor + Mobile Station -> Mobile Station.
    const mobile = resolveGameModeHudRoute({
      gameActive: true,
      gameName: "Elden Ring",
      fullscreen: true,
      displays: singleDisplay,
      mobileStationConnected: true,
    });
    expect(mobile.route).toBe("mobile-station");
    expect(mobile.suppressMonitor1Overlay).toBe(true);
    expect(mobile.forwardToMobileStation).toBe(true);

    // Single monitor + no Mobile Station -> quiet-hold holds non-urgent alerts and passes urgent ones.
    const router = new GameModeHudRouter({
      displays: singleDisplay,
      mobileStationConnected: false,
    });
    const transitions: string[] = [];
    router.onRouteChange((s) => transitions.push(s.route));
    router.setGameState(true, { gameName: "CS2", fullscreen: true });
    expect(router.currentState().route).toBe("quiet-hold");
    expect(transitions).toEqual(["quiet-hold"]);

    const held = router.routeAlert({ id: "a1", title: "Backup", body: "Done", urgent: false });
    expect(held.held).toBe(true);
    expect(held.delivered).toBe(false);

    const urgent = router.routeAlert({ id: "a2", title: "Temp", body: "95C", urgent: true });
    expect(urgent.delivered).toBe(true);
    expect(router.flushHeldAlerts()).toHaveLength(1);
  });
});

describe("Phase 3.4 Read-Only Official Game Telemetry Plugin Safety (`plugins/lan-game-copilot/`)", () => {
  let tempDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "astra-telemetry-ok-"));
    outsideDir = await mkdtemp(join(tmpdir(), "astra-telemetry-out-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("reads official War Thunder localhost:8111 JSON strictly read-only with outsideText & 0 memory reads", async () => {
    const requestedUrls: string[] = [];
    const plugin = createLanGameCopilotPlugin({
      httpGetJson: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith("/state")) {
          return {
            valid: true,
            "IAS, km/h": 542,
            "TAS, km/h": 598,
            "H, m": 3250,
            M: 0.52,
            "throttle 1, %": 94,
            "Mfuel, kg": 420,
            "Mfuel0, kg": 600,
            "oil temp 1, C": 88,
            "water temp 1, C": 92,
            "gear, %": 0,
            "flaps, %": 0,
          };
        }
        return { type: "f-16c_block_50" };
      },
    });

    const res = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "war-thunder",
      host: "127.0.0.1",
      port: 8111,
    });
    expect(requestedUrls).toEqual([
      "http://127.0.0.1:8111/state",
      "http://127.0.0.1:8111/indicators",
    ]);
    expect(res["readOnly"]).toBe(true);
    expect(res["outsideText"]).toBe(true);
    expect(res["safetyBoundary"]).toMatchObject({
      readOnly: true,
      zeroMemoryReads: true,
      zeroDllInjection: true,
      transport: "http-get-localhost",
    });
    expect(res["summary"]).toContain("f-16c_block_50");
    expect(res["summary"]).toContain("542 km/h");
    expect((res["metrics"] as Record<string, unknown>)["fuelPct"]).toBe(70);

    // War Thunder refuses non-loopback hosts and file reads.
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "war-thunder",
        host: "192.168.1.40",
      }),
    ).rejects.toThrow(/loopback/i);
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "war-thunder",
        host: "8.8.8.8",
      }),
    ).rejects.toThrow(/non-LAN/i);
  });

  it("supports RimWorld, Minecraft, and Factorio read-only file bridges while blocking /proc, symlinks & traversal", async () => {
    const rimPath = join(tempDir, "rimworld-status.json");
    const mcPath = join(tempDir, "latest.log");
    const facPath = join(tempDir, "telemetry.json");
    const secretPath = join(outsideDir, "secret.json");
    const escapedLink = join(tempDir, "escape.json");

    await writeFile(
      rimPath,
      JSON.stringify({
        colonyName: "New Horizon",
        colonists: 9,
        averageMoodPct: 78,
        foodDays: 14.5,
        powerNetW: 1200,
        raidActive: true,
        biome: "Temperate Forest",
        weather: "Rain",
      }),
      "utf8",
    );
    await writeFile(mcPath, "[20:01:02] [Server]: Done!\n[20:05:11] [Server]: Alex joined the game\n", "utf8");
    await writeFile(
      facPath,
      JSON.stringify({
        playersOnline: 3,
        ups: 59.8,
        rocketsLaunched: 12,
        powerSatisfactionPct: 98,
        evolutionPct: 44.2,
        alerts: 1,
      }),
      "utf8",
    );
    await writeFile(secretPath, JSON.stringify({ secret: "nope" }), "utf8");
    await symlink(secretPath, escapedLink);

    const plugin = createLanGameCopilotPlugin({
      approvedTelemetryDirs: [tempDir],
    });

    const rim = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "rimworld",
      filePath: rimPath,
    });
    expect(rim["outsideText"]).toBe(true);
    expect(rim["readOnly"]).toBe(true);
    expect(rim["summary"]).toContain("New Horizon");
    expect(rim["summary"]).toContain("[THREAT ACTIVE]");
    expect(rim["safetyBoundary"]).toMatchObject({ zeroMemoryReads: true, transport: "file-readonly" });

    const mc = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "minecraft",
      filePath: mcPath,
    });
    expect(mc["outsideText"]).toBe(true);
    expect(mc["summary"]).toContain("Alex joined the game");

    const fac = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "factorio",
      filePath: facPath,
    });
    expect(fac["outsideText"]).toBe(true);
    expect((fac["metrics"] as Record<string, unknown>)["rocketsLaunched"]).toBe(12);

    // Anti-cheat & security refusals: /proc memory reads, NT kernel device paths, symlink escape, traversal, unapproved files, WAN hosts.
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "factorio",
        filePath: "/proc/1234/mem",
      }),
    ).rejects.toThrow(/memory path/i);
    for (const ntPath of [
      "\\Device\\PhysicalMemory",
      "\\\\?\\Device\\PhysicalMemory",
      "/Device/PhysicalMemory",
      "/./PhysicalDrive0",
    ]) {
      await expect(
        plugin.handleTool("plugin:game.official_telemetry", {
          game: "factorio",
          filePath: ntPath,
        }),
      ).rejects.toThrow(/memory path/i);
    }
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "factorio",
        filePath: escapedLink,
      }),
    ).rejects.toThrow(/outside approved/i);
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "rimworld",
        filePath: join(tempDir, "..", "outside.json"),
      }),
    ).rejects.toThrow(/outside approved/i);
    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "minecraft",
        host: "1.1.1.1",
      }),
    ).rejects.toThrow(/non-LAN/i);
  });

  it("Tier-5 T5-05: blocks sensitive paths (.env, .ssh/id_rsa, *.key, *.pem, credentials*, ProgramData/ssh), symlinks to .env, non-telemetry extensions, and untrusted args.approvedTelemetryDirs in execute()", async () => {
    const envPath = join(tempDir, ".env");
    const envLocalPath = join(tempDir, ".env.local");
    const sshDir = join(tempDir, ".ssh");
    const idRsaPath = join(sshDir, "id_rsa");
    const pemPath = join(tempDir, "cert.pem");
    const keyPath = join(tempDir, "server.key");
    const credsPath = join(tempDir, "credentials.json");
    const progSshDir = join(tempDir, "ProgramData", "ssh");
    const progSshFile = join(progSshDir, "sshd.yaml");
    const mdPath = join(tempDir, "notes.md");
    const symlinkToEnv = join(tempDir, "telemetry.json");
    const validLogPath = join(tempDir, "latest.log");

    await mkdir(sshDir, { recursive: true });
    await mkdir(progSshDir, { recursive: true });
    await writeFile(envPath, "API_TOKEN=secret\n", "utf8");
    await writeFile(envLocalPath, "API_TOKEN=secret\n", "utf8");
    await writeFile(idRsaPath, "PRIVATE KEY\n", "utf8");
    await writeFile(pemPath, "PEM\n", "utf8");
    await writeFile(keyPath, "KEY\n", "utf8");
    await writeFile(credsPath, JSON.stringify({ secret: "pw" }), "utf8");
    await writeFile(progSshFile, "AllowUsers root\n", "utf8");
    await writeFile(mdPath, "# Notes\n", "utf8");
    await writeFile(validLogPath, "[Server]: OK\n", "utf8");
    await symlink(envPath, symlinkToEnv);

    const plugin = createLanGameCopilotPlugin({
      approvedTelemetryDirs: [tempDir],
    });

    for (const blockedPath of [
      envPath,
      envLocalPath,
      idRsaPath,
      pemPath,
      keyPath,
      credsPath,
      progSshFile,
      mdPath,
      symlinkToEnv,
    ]) {
      await expect(
        plugin.handleTool("plugin:game.official_telemetry", {
          game: "minecraft",
          filePath: blockedPath,
        }),
        blockedPath,
      ).rejects.toThrow(/sensitive|unsupported|refused/i);
    }

    // execute() ignores untrusted caller/LLM args["approvedTelemetryDirs"]
    await expect(
      executeLanGameCopilot(
        {
          tool: "plugin:game.official_telemetry",
          args: {
            game: "minecraft",
            filePath: validLogPath,
            approvedTelemetryDirs: [tempDir],
          },
        },
        { action: "plugin:game.official_telemetry" },
      ),
    ).rejects.toThrow(/no approved read-only telemetry directories/i);

    // Host-supplied context.approvedTelemetryDirs permits valid telemetry.log while still blocking .env
    const okRes = await executeLanGameCopilot(
      {
        tool: "plugin:game.official_telemetry",
        args: { game: "minecraft", filePath: validLogPath },
      },
      { action: "plugin:game.official_telemetry", approvedTelemetryDirs: [tempDir] },
    );
    expect(okRes["summary"]).toContain("[Server]: OK");
  });
});

describe("Supporter Edition Open-Core Boundary Alignment Verification", () => {
  it("lets the edition reach only the update channel and the support bundle label, never a feature", () => {
    // The claim needs no running feature to look at which edition this is, so a Community
    // build has everything. Scan the shipped source for every import of the edition module
    // and every read of ASTRA_NAVI_EDITION.
    const srcDir = join(import.meta.dirname, "..", "src");
    const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx|mts|js|mjs)$/.test(file))
      .map((file) => file.split("\\").join("/"));
    const importsOfEdition: Record<string, string[]> = {};
    const readsEditionVar: string[] = [];
    const editionImport =
      /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["'][^"']*\/edition(?:\.[jt]s)?["']/g;
    for (const file of files) {
      const source = readFileSync(join(srcDir, file), "utf8");
      if (source.includes("ASTRA_NAVI_EDITION")) readsEditionVar.push(file);
      if (file === "shared/edition.ts" || !/\/edition(\.[jt]s)?["']/.test(source)) continue;
      const names: string[] = [];
      for (const match of source.matchAll(editionImport)) {
        const typeOnly = match[1] !== undefined;
        for (const raw of (match[2] ?? "").split(",")) {
          const name = raw.trim();
          if (name) names.push(typeOnly ? `type ${name}` : name);
        }
      }
      importsOfEdition[file] = names.sort();
    }

    expect(readsEditionVar).toEqual(["shared/edition.ts"]);
    expect(importsOfEdition).toEqual({
      "core/updateCheck.ts": [
        "detectDistributionChannel",
        "shouldCheckGithubUpdates",
        "type UpdateCheckResult",
      ],
      "main/settingsIpc.ts": [
        "detectDistributionChannel",
        "resolveEdition",
        "shouldCheckGithubUpdates",
      ],
      "preload/settings.ts": ["type UpdateCheckResult"],
      "shared/settings.ts": ["type UpdateCheckResult"],
    });
    // In settingsIpc the edition itself is read once, as a label in the support bundle.
    const settingsIpc = readFileSync(join(srcDir, "main", "settingsIpc.ts"), "utf8");
    const editionReads = settingsIpc
      .split("\n")
      .filter((line) => line.includes("resolveEdition("))
      .map((line) => line.trim());
    expect(editionReads).toEqual(["edition: resolveEdition(),"]);
    // What a Supporter build changes at run time: it skips the GitHub update check, because
    // store builds are updated by the store.
    const noFlatpak = () => false;
    expect(shouldCheckGithubUpdates({ ASTRA_NAVI_EDITION: "supporter" }, noFlatpak)).toBe(false);
    expect(shouldCheckGithubUpdates({ ASTRA_NAVI_EDITION: "community" }, noFlatpak)).toBe(true);
  });
});
