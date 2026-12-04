import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoachOverlayPayload } from "../src/core/guidedCoach.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * README (R7): low-urgency suggestions are batched into a digest while a fullscreen editor,
 * game or meeting is in front, and "Show Me How" (`GuidedCoach`) highlights steps without
 * doing them. These drive the daemon's own `Initiative` (with the `AttentionArbiter` the
 * daemon attaches at start) and its own coach; only the desktop is a stand-in.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function frontWindow(app: string, title: string, fullScreen: boolean): Record<string, unknown> {
  return {
    id: "win-1",
    pid: 4242,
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
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "attention-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
      uiBridge: {
        // With no model downloaded, what she would say is shown to the user instead.
        onDeliverAlertFallback: (options) => told.push(options.plain),
        onShowNotice: (message) => told.push(message),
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
    expect(initiative.attentionArbiter).not.toBeNull();

    initiative.raise({ kind: "briefing", text: "Your weekly summary is ready.", requested: false });
    await vi.waitFor(async () => expect((await status()).queuedCount).toBe(1));
    expect(JSON.stringify((await status()).queuedDigest)).toContain("weekly summary");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(told).toEqual([]);

    // The same kind of news with a browser in front is told, not held.
    front = frontWindow("firefox", "News - Mozilla Firefox", false);
    initiative.raise({ kind: "briefing", text: "The backup finished.", requested: false });
    await vi.waitFor(() => expect(told.join(" ")).toContain("backup finished"));
    expect((await status()).queuedCount).toBe(1);
  });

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
  });
});
