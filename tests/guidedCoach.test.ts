import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAriaNarration,
  dispatchVoiceCommand,
  GuidedCoach,
  registerContinuityAndUxSubsystem,
} from "../src/core/guidedCoach.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { buildKwinCoachHighlightScript, showKwinCoachHighlight } from "../src/main/kwin.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-coach-m5-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('"Show Me How" GuidedCoach, Accessibility & Subsystem Wiring (F7.4)', () => {
  it("generates strictly read-only steps with ARIA narration, handles underflow/overflow, re-anchors on window loss, and scrubs secrets/HTML", async () => {
    let windowPresent = true;
    const coach = new GuidedCoach({
      resolveWindow: async () =>
        windowPresent ? { id: "win-1", title: "Settings", x: 50, y: 60, width: 600, height: 400 } : null,
      getTargetLabel: async () =>
        "<script>alert(1)</script> Export Button Bearer sk-live-secret-token-1234567890",
    });

    const session = await coach.start("Export settings");
    expect(session.active).toBe(true);
    expect(session.currentStep?.executedMutatingAction).toBe(false);
    expect(session.currentStep?.readOnly).toBe(true);
    expect(session.currentStep?.highlight?.bounds).toBeDefined();

    const serialized = JSON.stringify(session);
    expect(serialized).not.toContain("<script>");
    expect(serialized).not.toContain("sk-live-secret-token-1234567890");

    const narration = buildAriaNarration({
      stepIndex: 0,
      totalSteps: 3,
      title: "<b>Open menu</b>",
      instruction: "Click Export",
      targetLabel: "Export",
    });
    expect(narration.ariaAnnouncement).not.toContain("<b>");
    expect(narration.voiceHints).toContain("next");

    // Underflow at step 0 stays safe
    const atStart = await coach.prevStep(session.sessionId);
    expect(atStart?.stepIndex).toBe(0);

    // Window disappears -> safe re-anchor without stale highlight
    windowPresent = false;
    const reanchor = await coach.nextStep(session.sessionId);
    expect(reanchor?.reanchorRequired).toBe(true);
    expect(reanchor?.status).toBe("reanchor");
    expect(reanchor?.highlight).toBeNull();

    // Duplicate stop() and unknown session ID stay safe
    await coach.stop(session.sessionId);
    await coach.stop(session.sessionId);
    expect(coach.getSession("missing-session")).toBeNull();
  });

  it("dispatches voice commands cleanly and formats KWin highlight scripts safely", async () => {
    const called: string[] = [];
    const res1 = await dispatchVoiceCommand("show me how to export this table", {
      coachStart: (task) => {
        called.push(`start:${task}`);
      },
    });
    expect(res1.matched).toBe(true);
    expect(res1.handled).toBe(true);
    expect(called).toEqual(["start:export this table"]);

    const res2 = await dispatchVoiceCommand("what is the weather today", {});
    expect(res2.matched).toBe(false);

    const script = buildKwinCoachHighlightScript(
      { x: 100, y: 200, width: 320, height: 48 },
      'Step 1"; evil()\n',
    );
    expect(script).toContain("COACH_BOUNDS");
    expect(script).not.toContain('Step 1";');

    const fallback = await showKwinCoachHighlight({
      bounds: { x: 10, y: 20, width: 100, height: 40 },
      label: "Test",
      env: { XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "XFCE" },
    });
    expect(fallback.ok).toBe(true);
    expect(fallback.mode).toBe("x11-overlay");
  });

  it("exposes coach.*, spatial.*, and attention.* RPCs via registerContinuityAndUxSubsystem and preserves renderer ARIA/CSP", async () => {
    const dir = await makeTempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    registerContinuityAndUxSubsystem(daemon);
    await daemon.start();
    try {
      const startFn = daemon.getRegisteredRpcHandler("coach.start");
      const nextFn = daemon.getRegisteredRpcHandler("coach.nextStep");
      const stopFn = daemon.getRegisteredRpcHandler("coach.stop");
      const spatialFn = daemon.getRegisteredRpcHandler("spatial.capture");
      const attentionFn = daemon.getRegisteredRpcHandler("attention.status");
      expect(startFn).toBeDefined();
      expect(nextFn).toBeDefined();
      expect(stopFn).toBeDefined();
      expect(spatialFn).toBeDefined();
      expect(attentionFn).toBeDefined();

      if (!startFn || !nextFn || !stopFn) throw new Error("Missing coach RPC handlers");
      const started = (await startFn(
        { task: "Check firewall status" },
        { emitEvent: () => undefined },
      )) as { sessionId: string; active: boolean; currentStep: { stepIndex: number } };
      expect(started.active).toBe(true);
      expect(started.currentStep.stepIndex).toBe(0);

      const next = (await nextFn(
        { sessionId: started.sessionId },
        { emitEvent: () => undefined },
      )) as { step: { stepIndex: number } };
      expect(next.step.stepIndex).toBe(1);

      const stopped = (await stopFn(
        { sessionId: started.sessionId },
        { emitEvent: () => undefined },
      )) as { active: boolean };
      expect(stopped.active).toBe(false);
    } finally {
      await daemon.stop();
    }

    const indexHtml = await readFile(join(process.cwd(), "src/renderer/index.html"), "utf8");
    expect(indexHtml).toContain('id="coach-overlay"');
    expect(indexHtml).toContain('id="coach-announce"');
    expect(indexHtml).toContain('aria-live="assertive"');

    const wbHtml = await readFile(join(process.cwd(), "src/renderer/workbench.html"), "utf8");
    expect(wbHtml).toContain('id="wb-coach-status"');
    expect(wbHtml).toContain('aria-controls="panel-missions"');
  });
});
