import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AttentionArbiter,
  deriveAttentionState,
  detectFocusContext,
  parsePipeWireInputStreams,
} from "../src/core/attention.ts";
import { registerContinuityAndUxSubsystem } from "../src/core/crossDevice.ts";
import { Initiative } from "../src/core/initiative.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

describe("Focus-Aware Proactivity & Digest Batching (F7.3)", () => {
  it("classifies inMeeting, fullscreenEditor, and PipeWire Stream/Input/Audio streams as deep_focus", async () => {
    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
        activeApp: "zoom",
        inMeeting: true,
      }),
    ).toBe("deep_focus");

    expect(
      deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
        activeApp: "alacritty",
        fullscreenEditor: true,
      }),
    ).toBe("deep_focus");

    const pwJson = JSON.stringify([
      {
        id: 42,
        info: {
          state: "running",
          props: {
            "media.class": "Stream/Input/Audio",
            "application.name": "Discord",
            "media.name": "Voice Call",
          },
        },
      },
      {
        id: 43,
        info: {
          state: "suspended",
          props: {
            "media.class": "Stream/Input/Audio",
            "application.name": "Firefox",
          },
        },
      },
    ]);
    const inputStreams = parsePipeWireInputStreams(pwJson);
    expect(inputStreams).toHaveLength(1);
    expect(inputStreams[0]?.app).toBe("Discord");

    const mockAdapter = {
      windowManager: {
        layout: async () => ({
          width: 1920,
          height: 1080,
          windows: [
            {
              id: "1",
              app: "nvim",
              title: "main.ts",
              pid: 100,
              active: true,
              minimized: false,
              fullScreen: true,
              dialog: false,
              x: 0,
              y: 0,
              width: 1920,
              height: 1080,
            },
          ],
        }),
      },
      gameDetector: { activeFullscreenGame: async () => null },
      audioLoopback: { listStreams: async () => [] },
    } as unknown as PlatformAdapter;

    const probed = await detectFocusContext({
      adapter: mockAdapter,
      listPipeWireNodes: async () => pwJson,
    });
    expect(probed.inMeeting).toBe(true);
    expect(probed.fullscreenEditor).toBe(true);
    expect(deriveAttentionState(probed)).toBe("deep_focus");
  });

  it("takes a microphone in use for a call, and not a window whose title says input", async () => {
    // On Windows the adapter's entries are windows: Windows 11's own text input window among
    // them, titled "Windows Input Experience", had her think someone was always in a meeting.
    const windowsEntries = {
      windowManager: { layout: async () => ({ width: 1920, height: 1080, windows: [] }) },
      gameDetector: { activeFullscreenGame: async () => null },
      audioLoopback: {
        listStreams: async () => [
          { id: "1", app: "TextInputHost", mediaName: "Windows Input Experience" },
          { id: "2", app: "notepad", mediaName: "Input notes.txt - Notepad" },
        ],
      },
    } as unknown as PlatformAdapter;
    const atDesk = await detectFocusContext({ adapter: windowsEntries });
    expect(atDesk.inMeeting).toBe(false);
    expect(deriveAttentionState(atDesk)).toBe("idle_at_desk");

    // A capture stream from an app that is no meeting app: a microphone in use all the same.
    const recording = JSON.stringify([
      {
        id: 7,
        type: "PipeWire:Interface:Node",
        info: {
          state: "running",
          props: {
            "media.class": "Stream/Input/Audio",
            "application.name": "OBS",
            "media.name": "Mic",
          },
        },
      },
    ]);
    const onAir = await detectFocusContext({
      adapter: windowsEntries,
      listPipeWireNodes: async () => recording,
    });
    expect(onAir.inMeeting).toBe(true);
  });

  it("enforces sliding-window interruption budget and rolls excess timely alerts into digest while keeping critical unblocked", () => {
    let nowMs = 100_000;
    const arbiter = new AttentionArbiter({
      now: () => new Date(nowMs),
      maxInterruptionsPerHour: 2,
      budgetWindowMs: 60 * 60_000,
    });

    const idle = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 5,
      phoneOnLan: false,
      activeApp: "firefox",
    };

    const actions: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      nowMs += 1_000;
      actions.push(
        arbiter.route({ id: `t${i}`, kind: "alert", urgency: "timely", text: `Ping ${i}` }, idle)
          .action,
      );
    }
    expect(actions).toEqual(["deliver_desktop", "deliver_desktop", "queue_digest", "queue_digest"]);
    expect(arbiter.queuedCount).toBe(2);

    // Critical alert still passes immediately
    const crit = arbiter.route(
      { id: "c1", kind: "alert", urgency: "critical", text: "Battery critical" },
      idle,
    );
    expect(crit.action).toBe("deliver_desktop");

    // Advance past 1h window -> budget resets
    nowMs += 61 * 60_000;
    const afterWindow = arbiter.route(
      { id: "t5", kind: "alert", urgency: "timely", text: "Ping 5" },
      idle,
    );
    expect(afterWindow.action).toBe("deliver_desktop");
  });

  it("wires AttentionArbiter into Initiative via attachAttentionArbiter and flushes digest cleanly", async () => {
    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    let inMeeting = true;

    const arbiter = new AttentionArbiter({ maxInterruptionsPerHour: 2 });
    const initiative = new Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
    });

    initiative.attachAttentionArbiter(arbiter, () => ({
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
      inMeeting,
    }));

    expect(
      initiative.raise({
        kind: "alert",
        text: "Build finished",
        requested: false,
        key: "build-1",
      }),
    ).toBe(true);
    expect(
      initiative.raise({
        kind: "briefing",
        text: "Calendar reminder",
        requested: false,
        key: "cal-1",
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveries).toHaveLength(0);
    expect(arbiter.queuedCount).toBe(2);

    inMeeting = false;
    const flushed = initiative.flushAttentionDigest("After your meeting:");
    expect(flushed.count).toBe(2);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.text).toContain("Build finished");
    expect(deliveries[0]?.text).toContain("Calendar reminder");
  });

  it("carries a build's lineage from Initiative into the digest, so a fixed build is told once", async () => {
    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    let inMeeting = true;
    const arbiter = new AttentionArbiter();
    const initiative = new Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
    });
    initiative.attachAttentionArbiter(arbiter, () => ({
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
      inMeeting,
    }));
    const lineage = {
      workspace: "/tmp/astra-digest-test/orbit",
      branch: "experimental",
      target: "orbit:test",
      run: "run-41",
      label: "Orbit",
    };
    initiative.raise({
      kind: "mission",
      requested: false,
      key: "build:orbit:red",
      text: "Watched build failed.",
      plain: "Orbit (npm) failed: app.ts:3 broken import",
      buildLineage: { ...lineage, outcome: "failed", sequence: 1 },
    });
    // Resent without a key, so Initiative's own repeat check cannot catch it; it gets a new ID.
    initiative.raise({
      kind: "mission",
      requested: false,
      text: "Watched build failed.",
      plain: "Orbit (npm) failed: app.ts:3 broken import",
      buildLineage: { ...lineage, outcome: "failed", sequence: 1 },
    });
    initiative.raise({
      kind: "mission",
      requested: false,
      key: "build:orbit:green",
      text: "Watched build recovered.",
      plain: "Orbit (npm) recovered to green.",
      buildLineage: { ...lineage, outcome: "passed", sequence: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveries).toHaveLength(0);
    expect(arbiter.queuedDigest().map((item) => item.buildLineage?.outcome)).toEqual([
      "failed",
      "failed",
      "passed",
    ]);
    expect(arbiter.queuedDigest().map((item) => item.stale === true)).toEqual([false, true, false]);

    inMeeting = false;
    const flushed = initiative.flushAttentionDigest("After your meeting:");
    expect(flushed.count).toBe(3);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.text).toContain("Orbit on experimental passed after a retry.");
    expect(deliveries[0]?.text).not.toContain("broken import");
  });

  it("does not double-count synchronous AttentionArbiter budget across raise() and drain()", async () => {
    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    const raisedKeys: string[] = [];
    const arbiter = new AttentionArbiter({
      interruptionBudget: 1,
      budgetWindowMs: 60_000,
    });
    const initiative = new Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      onRaised: (key) => raisedKeys.push(key),
      attentionArbiter: arbiter,
      attentionSignals: () => ({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
      }),
    });

    expect(
      initiative.raise({
        kind: "alert",
        text: "First timely alert",
        requested: false,
        key: "timely-1",
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 25));

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.text).toBe("First timely alert");
    expect(arbiter.queuedCount).toBe(0);
    expect(raisedKeys).toEqual(["timely-1"]);

    expect(
      initiative.raise({
        kind: "alert",
        text: "Second timely alert",
        requested: false,
        key: "timely-2",
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 25));

    expect(deliveries).toHaveLength(1);
    expect(arbiter.queuedCount).toBe(1);
    expect(raisedKeys).toEqual(["timely-1"]);
  });

  it("calls onRaised / told once when route_mobile or overlay_non_intrusive delivers a keyed event", async () => {
    const syncRaised: string[] = [];
    const mobileItems: string[] = [];
    const overlayItems: string[] = [];
    let screenLocked = true;
    let gameActive = false;

    const syncInit = new Initiative({
      deliver: () => undefined,
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      onRaised: (key) => syncRaised.push(key),
      attentionArbiter: new AttentionArbiter({ interruptionBudget: 5 }),
      attentionSignals: () => ({
        gameActive,
        voiceActive: false,
        screenLocked,
        idleSeconds: 0,
        phoneOnLan: true,
      }),
      onRouteMobile: (item) => mobileItems.push(item.text),
      onOverlayNotice: (item) => overlayItems.push(item.text),
    });

    syncInit.raise({ kind: "alert", text: "Mobile ping", requested: false, key: "k-mob" });
    expect(mobileItems).toEqual(["Mobile ping"]);
    expect(syncRaised).toEqual(["k-mob"]);

    screenLocked = false;
    gameActive = true;
    syncInit.raise({
      kind: "alert",
      urgency: "critical",
      text: "Critical overlay",
      requested: false,
      key: "k-ovl",
    });
    expect(overlayItems).toEqual(["Critical overlay"]);
    expect(syncRaised).toEqual(["k-mob", "k-ovl"]);

    // Async signal path via drain()
    const asyncRaised: string[] = [];
    const asyncMobile: string[] = [];
    const asyncOverlay: string[] = [];
    let asyncLocked = true;
    let asyncGame = false;
    const asyncInit = new Initiative({
      deliver: () => undefined,
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      onRaised: (key) => asyncRaised.push(key),
      attentionArbiter: new AttentionArbiter({ interruptionBudget: 5 }),
      attentionSignals: async () => ({
        gameActive: asyncGame,
        voiceActive: false,
        screenLocked: asyncLocked,
        idleSeconds: 0,
        phoneOnLan: true,
      }),
      onRouteMobile: (item) => asyncMobile.push(item.text),
      onOverlayNotice: (item) => asyncOverlay.push(item.text),
    });

    asyncInit.raise({ kind: "alert", text: "Async mobile", requested: false, key: "k-amob" });
    await new Promise((r) => setTimeout(r, 25));
    expect(asyncMobile).toEqual(["Async mobile"]);
    expect(asyncRaised).toEqual(["k-amob"]);

    asyncLocked = false;
    asyncGame = true;
    asyncInit.raise({
      kind: "alert",
      urgency: "critical",
      text: "Async overlay",
      requested: false,
      key: "k-aovl",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(asyncOverlay).toEqual(["Async overlay"]);
    expect(asyncRaised).toEqual(["k-amob", "k-aovl"]);
  });

  it("never leaks unhandledRejection or crashes on async rejecting or sync throwing attentionSignals", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const deliveries: string[] = [];
      let asyncCalls = 0;
      const asyncRejectInit = new Initiative({
        deliver: (text) => deliveries.push(text),
        whenFree: async () => undefined,
        doNotDisturb: () => false,
        attentionArbiter: new AttentionArbiter({ interruptionBudget: 2 }),
        attentionSignals: async () => {
          asyncCalls += 1;
          throw new Error("Transient PipeWire/DBus probe error");
        },
      });

      expect(
        asyncRejectInit.raise({
          kind: "alert",
          text: "Fallback after async reject",
          requested: false,
          key: "rej-1",
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 35));
      expect(deliveries).toEqual(["Fallback after async reject"]);
      expect(asyncCalls).toBe(1);

      const syncDeliveries: string[] = [];
      const syncThrowInit = new Initiative({
        deliver: (text) => syncDeliveries.push(text),
        whenFree: async () => undefined,
        doNotDisturb: () => false,
        attentionArbiter: new AttentionArbiter({ interruptionBudget: 2 }),
        attentionSignals: () => {
          throw new Error("Synchronous probe crash");
        },
      });

      expect(
        syncThrowInit.raise({
          kind: "alert",
          text: "Fallback after sync throw",
          requested: false,
          key: "sync-throw-1",
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 35));
      expect(syncDeliveries).toEqual(["Fallback after sync throw"]);

      const dir = mkdtempSync(join(tmpdir(), "astra-init-rej-"));
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      registerContinuityAndUxSubsystem(daemon, {
        getSignals: async () => {
          throw new Error("Transient daemon probe error");
        },
      });
      await daemon.start();
      try {
        const daemonInitiative = daemon.getInitiative();
        expect(daemonInitiative).not.toBeNull();
        expect(
          daemonInitiative?.raise({
            kind: "alert",
            text: "Daemon subsystem probe fallback",
            requested: false,
          }),
        ).toBe(true);
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        await daemon.stop();
        rmSync(dir, { recursive: true, force: true });
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("an alert routed to a channel nobody can take waits instead of being lost", () => {
  type Signals = {
    gameActive: boolean;
    voiceActive: boolean;
    screenLocked: boolean;
    idleSeconds: number;
    phoneOnLan: boolean;
  };
  const atDesk = (): Signals => ({
    gameActive: false,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: true,
  });

  function setup(asyncSignals: boolean) {
    let signals: Signals = atDesk();
    const delivered: string[] = [];
    const arbiter = new AttentionArbiter({ interruptionBudget: 5, focusFlushDelayMs: 10 });
    const initiative = new Initiative({
      deliver: (text) => delivered.push(text),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      attentionArbiter: arbiter,
      attentionSignals: asyncSignals ? async () => signals : () => signals,
      // Neither a phone route, an overlay nor a plain notice is hooked up, as in the daemon.
    });
    return {
      arbiter,
      initiative,
      delivered,
      set: (next: Partial<Signals>) => {
        signals = { ...atDesk(), ...next };
      },
      current: () => signals,
    };
  }

  for (const asyncSignals of [false, true]) {
    it(`keeps an away-from-desk alert for when the user is back (${asyncSignals ? "async" : "sync"} signals)`, async () => {
      const { arbiter, initiative, delivered, set, current } = setup(asyncSignals);
      set({ screenLocked: true });
      initiative.raise({
        kind: "mission",
        urgency: "timely",
        requested: false,
        text: "The Orbit build failed.",
        key: "build-orbit-red",
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(delivered).toEqual([]);
      expect(arbiter.queuedDigest().map((item) => item.text)).toEqual(["The Orbit build failed."]);

      // Unlocking: coming back to the desk tells what waited.
      set({ screenLocked: false });
      expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("While you were away:");
      expect(delivered[0]).toContain("The Orbit build failed.");
      expect(arbiter.queuedCount).toBe(0);
    });
  }

  it("keeps a critical in-game alert with no overlay or notice, and tells it after the game", async () => {
    const { arbiter, initiative, delivered, set, current } = setup(false);
    set({ gameActive: true });
    initiative.raise({
      kind: "alert",
      urgency: "critical",
      requested: false,
      text: "Disk nearly full.",
      key: "disk-full",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toEqual([]);
    expect(arbiter.queuedCount).toBe(1);

    set({ gameActive: false });
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("While you were playing:");
    expect(delivered[0]).toContain("Disk nearly full.");
  });

  it("sees the return to the desk even when an alert was routed just before it", async () => {
    const { arbiter, initiative, delivered, set, current } = setup(false);
    set({ screenLocked: true });
    arbiter.observeSignals(current());
    initiative.raise({
      kind: "mission",
      urgency: "timely",
      requested: false,
      text: "The Orbit build failed.",
      key: "build-orbit-red-2",
    });
    expect(arbiter.queuedCount).toBe(1);

    // An alert routed with fresher signals, already back at the desk, before the bus notices.
    set({});
    arbiter.route(
      { id: "other", kind: "alert", urgency: "digestible", text: "Unrelated note." },
      current(),
    );
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered.join("\n")).toContain("The Orbit build failed.");
  });

  it("counts the return from being away even when the user talks to her first", async () => {
    const { arbiter, initiative, delivered, set, current } = setup(false);
    set({ screenLocked: true });
    arbiter.observeSignals(current());
    initiative.raise({
      kind: "mission",
      urgency: "timely",
      requested: false,
      text: "The Orbit build failed.",
      key: "build-orbit-red-3",
    });
    set({ voiceActive: true });
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(false);
    set({});
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered.join("\n")).toContain("While you were away:");
  });

  it("still tells what waited when the user starts talking right after coming back", async () => {
    const { arbiter, initiative, delivered, set, current } = setup(false);
    set({ screenLocked: true });
    arbiter.observeSignals(current());
    initiative.raise({
      kind: "mission",
      urgency: "timely",
      requested: false,
      text: "The Orbit build failed.",
      key: "build-orbit-red-4",
    });
    set({});
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
    // Talking before the short wait is up holds the news back, but must not drop it.
    set({ voiceActive: true });
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(false);
    set({});
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered.join("\n")).toContain("While you were away:");
    expect(delivered.join("\n")).toContain("The Orbit build failed.");
  });

  it("does not reopen a return once what waited has been told another way", () => {
    const { arbiter, initiative, set, current } = setup(false);
    set({ screenLocked: true });
    arbiter.observeSignals(current());
    initiative.raise({
      kind: "mission",
      urgency: "timely",
      requested: false,
      text: "The Orbit build failed.",
      key: "build-orbit-red-5",
    });
    set({});
    arbiter.observeSignals(current());
    set({ voiceActive: true });
    arbiter.observeSignals(current());
    // The user asks what they missed while talking, so the digest is read out there.
    expect(arbiter.flushDigest().count).toBe(1);
    set({});
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(false);
    // Something held later, at the desk, is not announced as news from the time away.
    arbiter.holdInDigest({ id: "later", kind: "alert", urgency: "digestible", text: "Later." });
    expect(arbiter.observeSignals(current()).autoFlushScheduled).toBe(false);
  });

  it("still sends to the phone when a phone route exists, and keeps nothing back", () => {
    const mobile: string[] = [];
    const arbiter = new AttentionArbiter({ interruptionBudget: 5 });
    const initiative = new Initiative({
      deliver: () => undefined,
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      attentionArbiter: arbiter,
      attentionSignals: () => ({ ...atDesk(), screenLocked: true }),
      onRouteMobile: (item) => mobile.push(item.text),
    });
    initiative.raise({
      kind: "alert",
      urgency: "timely",
      requested: false,
      text: "Ping",
      key: "p",
    });
    expect(mobile).toEqual(["Ping"]);
    expect(arbiter.queuedCount).toBe(0);
  });
});

describe("a keyed alert told with the digest is written down as told, and one let go is not (R51)", () => {
  type Signals = {
    gameActive: boolean;
    voiceActive: boolean;
    screenLocked: boolean;
    idleSeconds: number;
    phoneOnLan: boolean;
  };
  const atDesk = (): Signals => ({
    gameActive: false,
    voiceActive: false,
    screenLocked: false,
    idleSeconds: 0,
    phoneOnLan: false,
  });

  function setup(asyncSignals: boolean, maxDigest?: number) {
    let signals: Signals = { ...atDesk(), screenLocked: true };
    const delivered: string[] = [];
    const told: string[] = [];
    const arbiter = new AttentionArbiter({
      interruptionBudget: 5,
      focusFlushDelayMs: 10,
      ...(maxDigest === undefined ? {} : { maxDigest }),
    });
    const initiative = new Initiative({
      deliver: (text) => delivered.push(text),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      attentionArbiter: arbiter,
      attentionSignals: asyncSignals ? async () => signals : () => signals,
      onRaised: (key) => told.push(key),
    });
    const alert = (key: string, text: string) =>
      initiative.raise({ kind: "alert", urgency: "digestible", requested: false, text, key });
    /** He unlocks the screen: back at the desk, which tells what waited. */
    const comeBack = async (): Promise<void> => {
      signals = atDesk();
      expect(arbiter.observeSignals(signals).autoFlushScheduled).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
    };
    return { arbiter, initiative, delivered, told, alert, comeBack };
  }

  for (const asyncSignals of [false, true]) {
    it(`writes a digested keyed alert down only once the digest is told (${asyncSignals ? "async" : "sync"} signals)`, async () => {
      const { arbiter, delivered, told, alert, comeBack } = setup(asyncSignals);
      expect(alert("code-fix:a:1:ready", "I fixed a bug.")).toBe(true);
      expect(alert("repair:tool:web_search", "Web search stopped.")).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(arbiter.queuedCount).toBe(2);
      expect(delivered).toEqual([]);
      expect(told).toEqual([]);

      await comeBack();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain("While you were away:");
      expect(delivered[0]).toContain("I fixed a bug.");
      expect(delivered[0]).toContain("Web search stopped.");
      expect(told).toEqual(["code-fix:a:1:ready", "repair:tool:web_search"]);
    });
  }

  it("never writes down a keyed alert the full digest let go, and lets it be raised again", async () => {
    const { arbiter, initiative, delivered, told, alert, comeBack } = setup(false, 1);
    expect(alert("old", "The older alert.")).toBe(true);
    expect(alert("new", "The newer alert.")).toBe(true);
    expect(arbiter.queuedDigest().map((item) => item.text)).toEqual(["The newer alert."]);

    await comeBack();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("The newer alert.");
    expect(delivered[0]).not.toContain("The older alert.");
    expect(told).toEqual(["new"]);
    // It was never told, so it is not a repeat; the one told is.
    expect(alert("old", "The older alert.")).toBe(true);
    expect(initiative.raise({ kind: "alert", requested: false, text: "x", key: "new" })).toBe(
      false,
    );
  });
});
