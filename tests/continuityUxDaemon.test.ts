import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AttentionArbiter, AttentionRouteDecision } from "../src/core/attention.ts";
import type { CoachOverlayPayload } from "../src/core/guidedCoach.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { NO_SUCH_PID } from "./helpers/pointerOffDesktop.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * README (R7): low-urgency suggestions are batched into a digest while a fullscreen editor,
 * game or meeting is in front, and "Show Me How" (`GuidedCoach`) highlights steps without
 * doing them. These drive the daemon's own `Initiative` (with the `AttentionArbiter` the
 * daemon attaches at start) and its own coach; only the desktop is a stand-in.
 *
 * Each test starts a whole daemon, which takes several times as long on a loaded runner as on
 * an idle PC, so each has its own limit (`testLimit`, so Windows keeps 60 s).
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/**
 * Resolves with the arbiter's decision on the first item whose text contains `text`. The
 * daemon routes an event after it has read the desktop, on its own time, so a test waits for
 * the decision itself; a poll under a fixed bound gave up first on a slow runner.
 */
function decisionOn(arbiter: AttentionArbiter, text: string): Promise<AttentionRouteDecision> {
  const route = arbiter.route.bind(arbiter);
  return new Promise((resolve) => {
    arbiter.route = (item, signals) => {
      const decision = route(item, signals);
      if (item.text.includes(text)) resolve(decision);
      return decision;
    };
  });
}

function frontWindow(app: string, title: string, fullScreen: boolean): Record<string, unknown> {
  return {
    id: "win-1",
    pid: NO_SUCH_PID,
    app,
    title,
    active: true,
    minimized: false,
    fullScreen,
    dialog: false,
    order: 1,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
  };
}

describe("attention digest through AstraDaemon", () => {
  it("holds a low-urgency suggestion in the digest while a fullscreen editor is in front, and tells it with a browser in front", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-attention-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const told: string[] = [];
    const awaited: { text: string; resolve: () => void }[] = [];
    const tell = (message: string): void => {
      told.push(message);
      for (const wait of awaited) if (message.includes(wait.text)) wait.resolve();
    };
    /** Resolves once something containing `text` has been told. */
    const toldOf = (text: string): Promise<void> =>
      new Promise((resolve) => awaited.push({ text, resolve }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "attention-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
      uiBridge: {
        // With no model downloaded, what she would say is shown to the user instead.
        onDeliverAlertFallback: (options) => tell(options.plain),
        onShowNotice: (message) => tell(message),
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const adapter = daemon.getPlatformAdapter();
    const initiative = daemon.getInitiative();
    if (!adapter || !initiative) throw new Error("Expected the daemon's adapter and Initiative");
    let front = frontWindow("code", "main.ts - Visual Studio Code", true);
    const desktop = adapter as unknown as {
      windowManager: { layout: () => Promise<unknown> };
      gameDetector: { activeFullscreenGame: () => Promise<unknown> };
      audioLoopback: { listStreams: () => Promise<unknown> };
    };
    desktop.windowManager.layout = () =>
      Promise.resolve({ width: 1920, height: 1080, windows: [front] });
    desktop.gameDetector.activeFullscreenGame = () => Promise.resolve(null);
    desktop.audioLoopback.listStreams = () => Promise.resolve([]);
    const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
    const status = async () => {
      const handler = daemon.getRegisteredRpcHandler("attention.status");
      if (!handler) throw new Error("no attention.status handler");
      return (await handler({}, ctx)) as { queuedCount: number; queuedDigest: unknown };
    };

    // The daemon attached its own arbiter, the one attention.status reports on.
    const arbiter = initiative.attentionArbiter;
    if (!arbiter) throw new Error("Expected the daemon to attach its AttentionArbiter");

    const weekly = decisionOn(arbiter, "weekly summary");
    initiative.raise({ kind: "briefing", text: "Your weekly summary is ready.", requested: false });
    expect((await weekly).action).toBe("queue_digest");
    expect((await status()).queuedCount).toBe(1);
    expect(JSON.stringify((await status()).queuedDigest)).toContain("weekly summary");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(told).toEqual([]);

    // The same kind of news with a browser in front is told, not held. Telling it is still
    // a step after the decision (her model is looked for on disk first), so that is awaited too.
    front = frontWindow("firefox", "News - Mozilla Firefox", false);
    const backup = decisionOn(arbiter, "backup finished");
    const backupTold = toldOf("backup finished");
    initiative.raise({ kind: "briefing", text: "The backup finished.", requested: false });
    expect((await backup).action).toBe("deliver_desktop");
    await backupTold;
    expect(told.join(" ")).toContain("backup finished");
    expect((await status()).queuedCount).toBe(1);
  }, testLimit(30_000));

  it("runs a Show Me How session through the daemon's own coach RPCs and hands each step to the screen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-coach-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const shown: (CoachOverlayPayload | null)[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "coach-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
      uiBridge: { onCoachStep: (payload) => shown.push(payload) },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    // The desktop is a stand-in here too: a settings window in front, the pointer over it and
    // no controls to read. The real one costs a window manager call and a program or two for
    // each step, which on a loaded runner took longer than the test. On Linux the binder still
    // asks AT-SPI what is under the pointer, through a program given 0.75 s; it looks only in
    // the stand-in's process, which no program can be (NO_SUCH_PID), so it finds nothing.
    const adapter = daemon.getPlatformAdapter();
    const binder = daemon.getSpatialBinder();
    if (!adapter || !binder) throw new Error("Expected the daemon's adapter and spatial binder");
    const settings = frontWindow("systemsettings", "Firewall - System Settings", false);
    const desktop = adapter as unknown as {
      windowManager: { layout: () => Promise<unknown>; windowAt: () => Promise<unknown> };
      accessibilityTree: { controls: () => Promise<unknown> };
    };
    desktop.windowManager.layout = () =>
      Promise.resolve({ width: 1920, height: 1080, windows: [settings] });
    desktop.windowManager.windowAt = () => Promise.resolve(settings);
    desktop.accessibilityTree.controls = () =>
      Promise.resolve({ window: "Firewall - System Settings", controls: [], more: 0, text: [] });
    binder.setCursorProvider(() => ({ x: 960, y: 540 }));
    const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
    const rpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`no RPC handler for ${method}`);
      return handler(params, ctx);
    };

    const started = (await rpc("coach.start", { task: "Check firewall status" })) as {
      sessionId: string;
      currentStep: { stepIndex: number; readOnly: boolean; executedMutatingAction: boolean };
    };
    expect(started.currentStep).toMatchObject({
      stepIndex: 0,
      readOnly: true,
      executedMutatingAction: false,
    });
    await rpc("coach.nextStep", { sessionId: started.sessionId });
    await rpc("coach.stop", { sessionId: started.sessionId });

    // Each step went to the overlay with words for a screen reader; stopping clears it.
    const steps = shown.filter((payload): payload is CoachOverlayPayload => payload !== null);
    expect(steps.map((step) => step.stepIndex)).toEqual([0, 1]);
    for (const step of steps) expect(step.ariaAnnouncement.length).toBeGreaterThan(0);
    expect(shown.at(-1)).toBeNull();
  }, testLimit(30_000));
});
