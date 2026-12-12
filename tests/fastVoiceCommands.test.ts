import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApp } from "../src/core/apps.ts";
import {
  clearFastVoiceTelemetry,
  FastVoiceTimerManager,
  getFastVoiceEarcon,
  getFastVoiceTelemetry,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  warmFastVoiceEarcons,
  type ActiveVoiceTimer,
  type FastVoiceAudioFrame,
  type FastVoiceLatencyTelemetry,
} from "../src/core/fastVoiceCommands.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { MissionInboxStore, type MissionInboxDeps } from "../src/core/missionInbox.ts";
import {
  planMission,
  type AnsweredFrom,
  type MissionCancelOutcome,
} from "../src/core/missionPlan.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { DaemonVoice } from "../src/core/voice/daemonVoice.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { standInVoice } from "./helpers/standInVoice.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  clearFastVoiceTelemetry();
  vi.restoreAllMocks();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const TEST_APPS: readonly DesktopApp[] = [
  {
    id: "code",
    name: "Visual Studio Code",
    description: "Code Editing",
    keywords: ["vscode", "vs code", "editor"],
  },
  {
    id: "com.epicgames.UnrealEditor",
    name: "Unreal Editor",
    description: "Unreal Engine 5",
    keywords: ["unreal", "ue5", "engine"],
  },
  {
    id: "firefox",
    name: "Firefox",
    description: "Web Browser",
    keywords: ["browser", "web"],
  },
];

describe("fastVoiceCommands", () => {
  it("parses everyday commands deterministically without hijacking normal conversation", () => {
    expect(parseFastVoiceCommand("set a 5 minute timer")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 5 * 60_000,
      label: "timer",
    });
    expect(parseFastVoiceCommand("timer 30 seconds for pasta")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 30_000,
      label: "pasta",
    });
    expect(parseFastVoiceCommand("Hey Astra, cancel the pasta timer!")).toEqual({
      kind: "timer",
      subcommand: "cancel",
      labelQuery: "pasta",
      all: false,
    });
    expect(parseFastVoiceCommand("cancel timer")).toEqual({
      kind: "timer",
      subcommand: "cancel",
      labelQuery: null,
      all: false,
    });
    expect(parseFastVoiceCommand("how much time left")).toEqual({
      kind: "timer",
      subcommand: "status",
      labelQuery: null,
    });

    expect(parseFastVoiceCommand("mute")).toEqual({ kind: "mute", muted: true, target: "all" });
    expect(parseFastVoiceCommand("mute mic")).toEqual({ kind: "mute", muted: true, target: "mic" });
    expect(parseFastVoiceCommand("mute Astra")).toEqual({
      kind: "mute",
      muted: true,
      target: "voice",
    });
    expect(parseFastVoiceCommand("unmute voice")).toEqual({
      kind: "mute",
      muted: false,
      target: "voice",
    });

    expect(parseFastVoiceCommand("stop")).toEqual({ kind: "stop" });
    expect(parseFastVoiceCommand("stop that")).toEqual({ kind: "stop" });
    expect(parseFastVoiceCommand("cancel that")).toEqual({ kind: "stop" });
    expect(parseFastVoiceCommand("belay that")).toEqual({ kind: "stop" });

    expect(parseFastVoiceCommand("undo that")).toEqual({ kind: "undo" });
    expect(parseFastVoiceCommand("undo last action")).toEqual({ kind: "undo" });

    expect(parseFastVoiceCommand("open VS Code")).toEqual({
      kind: "app_launch",
      query: "VS Code",
    });
    expect(parseFastVoiceCommand("launch Unreal")).toEqual({
      kind: "app_launch",
      query: "Unreal",
    });
    expect(parseFastVoiceCommand("open Firefox")).toEqual({
      kind: "app_launch",
      query: "Firefox",
    });

    expect(parseFastVoiceCommand("where were we?")).toEqual({
      kind: "task_status",
      variant: "where_were_we",
    });
    expect(parseFastVoiceCommand("task status")).toEqual({
      kind: "task_status",
      variant: "status",
    });
    expect(parseFastVoiceCommand("what are you doing")).toEqual({
      kind: "task_status",
      variant: "status",
    });

    // Must NOT hijack normal conversation or shell injection attempts!
    expect(parseFastVoiceCommand("Can you explain how a 5 minute timer works in Rust?")).toBeNull();
    expect(parseFastVoiceCommand("open Firefox; rm -rf /")).toBeNull();
    expect(parseFastVoiceCommand("launch $(whoami)")).toBeNull();
    expect(parseFastVoiceCommand("open https://example.com")).toBeNull();
    expect(parseFastVoiceCommand("open README.md")).toBeNull();
    expect(parseFastVoiceCommand("open a discussion about UE5 Lumen")).toBeNull();
  });

  it("pre-renders non-silent 24kHz PCM16 earcons for every cue kind", () => {
    warmFastVoiceEarcons();
    for (const kind of [
      "confirm",
      "timer_set",
      "stopped",
      "muted",
      "status",
      "timer_expired",
    ] as const) {
      const earcon = getFastVoiceEarcon(kind);
      expect(earcon.sampleRate).toBe(24_000);
      expect(earcon.channels).toBe(1);
      expect(earcon.pcm16le.length).toBeGreaterThan(200);
      let peak = 0;
      for (let i = 0; i + 1 < earcon.pcm16le.length; i += 2) {
        peak = Math.max(peak, Math.abs(earcon.pcm16le.readInt16LE(i)));
      }
      expect(peak).toBeGreaterThan(500);
    }
  });

  it("manages timers durably across restarts and emits expiration alerts", async () => {
    const dir = await tempDir("astra-timers-");
    const timerFile = join(dir, "voice-timers.json");
    let now = 1_700_000_000_000;
    const expired: ActiveVoiceTimer[] = [];

    const mgr1 = new FastVoiceTimerManager({
      file: timerFile,
      now: () => now,
      onExpired: (t) => expired.push(t),
    });
    await mgr1.start();
    cleanups.push(async () => mgr1.stop());

    const setRes = await tryHandleFastVoiceCommand("timer 30 seconds for pasta", {
      timers: mgr1,
    });
    expect(setRes.matched).toBe(true);
    if (!setRes.matched) throw new Error("expected match");
    expect(setRes.ok).toBe(true);
    expect(setRes.earcon).toBe("timer_set");
    expect(setRes.reply).toContain("30 seconds");
    expect(setRes.reply).toContain("pasta");
    expect(existsSync(timerFile)).toBe(true);

    // Reload into a brand-new manager instance to verify durable persistence!
    mgr1.stop();
    const mgr2 = new FastVoiceTimerManager({
      file: timerFile,
      now: () => now,
      onExpired: (t) => expired.push(t),
    });
    await mgr2.start();
    cleanups.push(async () => mgr2.stop());

    expect(mgr2.listActive()).toHaveLength(1);
    expect(mgr2.listActive()[0]?.label).toBe("pasta");

    // Advance 10 seconds and check remaining time
    now += 10_000;
    const leftRes = await tryHandleFastVoiceCommand("how much time left", { timers: mgr2 });
    expect(leftRes.matched).toBe(true);
    if (leftRes.matched) {
      expect(leftRes.reply).toContain("20 seconds");
      expect(leftRes.reply).toContain("pasta");
    }

    // Advance past expiration and verify expiration alert fires!
    now += 25_000;
    const fired = mgr2.tick();
    expect(fired).toHaveLength(1);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.label).toBe("pasta");

    // Set two timers and cancel the named one specifically
    await tryHandleFastVoiceCommand("set a 5 minute timer for tea", { timers: mgr2 });
    await tryHandleFastVoiceCommand("set a 10 minute timer for laundry", { timers: mgr2 });
    expect(mgr2.listActive()).toHaveLength(2);

    const cancelNamed = await tryHandleFastVoiceCommand("cancel the tea timer", { timers: mgr2 });
    expect(cancelNamed.matched).toBe(true);
    if (cancelNamed.matched) {
      expect(cancelNamed.ok).toBe(true);
      expect(cancelNamed.cancelledTimers?.map((t) => t.label)).toEqual(["tea"]);
    }
    expect(mgr2.listActive().map((t) => t.label)).toEqual(["laundry"]);
  });

  it("routes stop to interrupt active TTS + halt Mission Inbox task, and undo to real snapshotUndo rollback", async () => {
    const dir = await tempDir("astra-voice-stop-undo-");
    const targetFile = join(dir, "shader-config.txt");
    await writeFile(targetFile, "ORIGINAL_CONTENT\n", "utf8");

    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const snap = await undoMgr.capturePreChange({
      tool: "write_file",
      paths: [targetFile],
      reason: "Update shader config",
      workspace: dir,
    });
    await writeFile(targetFile, "MODIFIED_BY_TASK\n", "utf8");
    await undoMgr.recordPostChange(snap.snapshotId);

    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      snapshotUndo: undoMgr,
    });
    await inbox.upsertTask({
      taskId: "task-shader-1",
      title: "Update shader config",
      summary: "Adjusted lighting config",
      status: "running",
      progress: "Step 1/2",
      snapshotId: snap.snapshotId,
    });
    await inbox.recordVerifiedOutcome({
      taskId: "task-shader-1",
      label: "Config backup captured",
      detail: snap.snapshotId,
    });

    // Real DaemonVoice with gated stand-in engine so we prove stop interrupts active TTS!
    let unblockClause!: () => void;
    const gate = new Promise<void>((r) => {
      unblockClause = r;
    });
    const stand = standInVoice({ gate });
    const slowVoice = new DaemonVoice({
      cacheDir: join(dir, "speech"),
      settings: () => ({
        speak: "always",
        name: "af_heart",
        design: "bright",
        speed: 1,
        engine: "light",
        alwaysListening: false,
        otherNames: [],
        needsName: false,
      }),
      language: () => "en",
      loadEngine: stand.loadEngine,
    });
    cleanups.push(() => slowVoice.dispose());

    const activeSpeechOutcome = slowVoice
      .speak({
        text: "First long sentence. Second long sentence.",
      })
      .then(
        () => null,
        (err: unknown) => err,
      );
    await new Promise((r) => setTimeout(r, 15));

    const frames: FastVoiceAudioFrame[] = [];
    const telemetryLog: FastVoiceLatencyTelemetry[] = [];
    let turnInterrupted = false;

    const stopRes = await slowVoice.tryFastCommand("stop that", {
      missionInbox: inbox,
      interruptTurn: () => {
        turnInterrupted = true;
      },
      onAudioFrame: (f) => frames.push(f),
      onTelemetry: (t) => telemetryLog.push(t),
    });
    unblockClause();
    const activeErr = await activeSpeechOutcome;
    expect(activeErr).toBeInstanceOf(Error);
    expect((activeErr as Error).message).toMatch(/ended|interrupted/i);

    expect(stopRes.matched).toBe(true);
    if (!stopRes.matched) throw new Error("expected stop match");
    expect(stopRes.ok).toBe(true);
    expect(stopRes.earcon).toBe("stopped");
    expect(turnInterrupted).toBe(true);
    expect(inbox.snapshot().activeObjective?.status).toBe("stopped");
    expect(inbox.snapshot().lastActionableTaskId).toBe("task-shader-1");
    expect(frames).toHaveLength(1);
    expect(telemetryLog).toHaveLength(1);

    // Immediately say "undo that" -> rolls back the EXACT SAME task's file on disk!
    const undoRes = await slowVoice.tryFastCommand("undo that", {
      missionInbox: inbox,
      onAudioFrame: (f) => frames.push(f),
    });
    expect(undoRes.matched).toBe(true);
    if (!undoRes.matched) throw new Error("expected undo match");
    expect(undoRes.ok).toBe(true);
    expect(await readFile(targetFile, "utf8")).toBe("ORIGINAL_CONTENT\n");
    expect(inbox.snapshot().activeObjective?.status).toBe("undone");
  });

  it("enforces app launch lookup + permission checks and records active GameWatch telemetry", async () => {
    const dir = await tempDir("astra-voice-app-game-");
    const gameWatch = new GameWatch({
      file: join(dir, "play-log.json"),
      look: async () => "Cyberpunk2077.exe",
    });
    await gameWatch.start();
    await gameWatch.look();
    await gameWatch.look();
    cleanups.push(() => gameWatch.stop());

    const launched: string[] = [];
    const okLaunch = await tryHandleFastVoiceCommand("open VS Code", {
      gameWatch,
      listApps: async () => [...TEST_APPS],
      openApp: async (id) => {
        launched.push(id);
        return TEST_APPS.find((a) => a.id === id) as DesktopApp;
      },
      policyContext: { workspace: dir },
    });
    expect(okLaunch.matched).toBe(true);
    if (!okLaunch.matched) throw new Error("expected app_launch match");
    expect(okLaunch.ok).toBe(true);
    expect(launched).toEqual(["code"]);
    expect(okLaunch.telemetry.gameActive).toBe(true);
    expect(okLaunch.telemetry.gameName).toBe("Cyberpunk2077.exe");
    expect(okLaunch.telemetry.eosToFirstSoundMs).toBeLessThan(100);

    // Permission denied must block launch!
    const denied = await tryHandleFastVoiceCommand("launch Unreal", {
      gameWatch,
      listApps: async () => [...TEST_APPS],
      openApp: async (id) => {
        launched.push(id);
        return TEST_APPS.find((a) => a.id === id) as DesktopApp;
      },
      checkAppPermission: () => ({ decision: "refuse", reason: "Blocked by policy" }),
    });
    expect(denied.matched).toBe(true);
    if (denied.matched) {
      expect(denied.ok).toBe(false);
      expect(denied.reply).toContain("Blocked by policy");
    }
    expect(launched).toEqual(["code"]);

    // Telemetry buffer captured both invocations
    expect(getFastVoiceTelemetry().length).toBeGreaterThanOrEqual(2);
  });

  it("says a task stopped only when its cancel is confirmed, cutting speech first either way", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => warn.mockRestore());
    const dir = await tempDir("astra-voice-stop-confirmed-");
    const unconfirmed = `I've stopped talking. I couldn't confirm "Render" stopped.`;
    // The reviewer's three cancellation callbacks: success, returning false, throwing.
    const cases: {
      stopMission: NonNullable<MissionInboxDeps["stopMission"]>;
      ok: boolean;
      reply: string;
      status: string;
    }[] = [
      { stopMission: () => "cancelled", ok: true, reply: 'Stopped "Render".', status: "stopped" },
      { stopMission: () => false as never, ok: false, reply: unconfirmed, status: "running" },
      {
        stopMission: () => {
          throw new Error("mission board unreachable");
        },
        ok: false,
        reply: unconfirmed,
        status: "running",
      },
    ];
    for (const [index, expected] of cases.entries()) {
      const events: string[] = [];
      const inbox = new MissionInboxStore({
        file: join(dir, `inbox-${index}.json`),
        stopMission: (missionId, ctx) => {
          events.push("cancel");
          return expected.stopMission(missionId, ctx);
        },
      });
      await inbox.upsertTask({
        taskId: "mission:m-abc123",
        missionId: "m-abc123",
        title: "Render",
        status: "running",
        source: "mission",
      });
      const spoken: string[] = [];
      const res = await tryHandleFastVoiceCommand("stop", {
        missionInbox: inbox,
        stopSpeaking: () => events.push("speech-cut"),
        interruptTurn: () => events.push("turn-cut"),
        onAudioFrame: () => events.push("earcon"),
        speakShortPhrase: (text) => {
          spoken.push(text);
        },
      });
      if (!res.matched) throw new Error("expected stop match");
      expect(res.reply, `case ${index}`).toBe(expected.reply);
      expect(res.ok, `case ${index}`).toBe(expected.ok);
      expect(res.earcon).toBe("stopped");
      expect(spoken).toEqual([expected.reply]);
      // Speech is cut and the cue played before the cancel is even asked, whatever it answers.
      expect(events).toEqual(["speech-cut", "turn-cut", "earcon", "cancel"]);
      expect(inbox.snapshot().items[0]?.status, `case ${index}`).toBe(expected.status);
    }
  });

  it("does not claim to have stopped talking on a path that cuts no speech", async () => {
    const dir = await tempDir("astra-voice-stop-nospeech-");
    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      stopMission: () => "failed",
    });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status: "running",
      source: "mission",
    });
    const res = await tryHandleFastVoiceCommand("stop", { missionInbox: inbox });
    if (!res.matched) throw new Error("expected stop match");
    expect(res.reply).toBe(`I couldn't confirm "Render" stopped.`);
    expect(res.ok).toBe(false);
  });

  it("cuts speech without waiting for a slow cancel, and answers a repeated stop truthfully", async () => {
    const dir = await tempDir("astra-voice-stop-slow-");
    const events: string[] = [];
    let release: (outcome: MissionCancelOutcome) => void = () => undefined;
    let cancelAsked: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => (cancelAsked = resolve));
    let cancels = 0;
    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      stopMission: () => {
        cancels += 1;
        events.push("cancel");
        cancelAsked();
        return new Promise<MissionCancelOutcome>((resolve) => (release = resolve));
      },
    });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status: "running",
      source: "mission",
    });
    const pending = tryHandleFastVoiceCommand("stop", {
      missionInbox: inbox,
      stopSpeaking: () => events.push("speech-cut"),
    });
    await asked;
    // The cancel has not answered yet; speech was already cut.
    expect(events).toEqual(["speech-cut", "cancel"]);
    expect(inbox.snapshot().items[0]?.status).toBe("running");
    release("cancelled");
    const res = await pending;
    if (!res.matched) throw new Error("expected stop match");
    expect(res.reply).toBe('Stopped "Render".');

    // The reply was lost; the user says it again.
    const again = await tryHandleFastVoiceCommand("stop", {
      missionInbox: inbox,
      stopSpeaking: () => events.push("speech-cut"),
    });
    if (!again.matched) throw new Error("expected stop match");
    expect(again.reply).toBe('"Render" was already stopped.');
    expect(again.ok).toBe(true);
    expect(cancels).toBe(1);
  });

  it("routes the daemon's inbox stop to the mission board exactly once, credited to the phone", async () => {
    const root = await tempDir("astra-daemon-stop-once-");
    const events: string[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "stop-once-test-passphrase",
      uiBridge: { onVoiceStopSpeaking: () => events.push("speech-cut") },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const board = daemon.getMissionBoard();
    const inbox = daemon.getMissionInbox();
    if (!board || !inbox) throw new Error("expected the daemon's mission board and inbox");

    const outcomes: Record<string, MissionCancelOutcome> = {
      "m-abc123": "cancelled",
      "m-def456": "failed",
    };
    const cancels: { id: string; by: AnsweredFrom | undefined }[] = [];
    vi.spyOn(board, "cancel").mockImplementation(async (id, by) => {
      events.push("cancel");
      cancels.push({ id, by });
      return outcomes[id] ?? "missing";
    });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status: "running",
      source: "mission",
    });

    const res = await daemon.handleFastVoiceUtterance("stop", {
      source: "phone",
      deviceName: "Pixel 9",
    });
    if (!res.matched) throw new Error("expected stop match");
    expect(res.reply).toBe('Stopped "Render".');
    expect(cancels).toEqual([{ id: "m-abc123", by: { from: "device", name: "Pixel 9" } }]);
    expect(events.indexOf("speech-cut")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("speech-cut")).toBeLessThan(events.indexOf("cancel"));

    const again = await daemon.handleFastVoiceUtterance("stop", {
      source: "phone",
      deviceName: "Pixel 9",
    });
    if (!again.matched) throw new Error("expected stop match");
    expect(again.reply).toBe('"Render" was already stopped.');
    expect(cancels).toHaveLength(1);

    // A cancel the board could not confirm is not reported, or shown, as a stop.
    await inbox.upsertTask({
      taskId: "mission:m-def456",
      missionId: "m-def456",
      title: "Encode",
      status: "running",
      source: "mission",
    });
    const failed = await daemon.handleFastVoiceUtterance("stop", { source: "voice" });
    if (!failed.matched) throw new Error("expected stop match");
    expect(failed.reply).toBe(`I've stopped talking. I couldn't confirm "Encode" stopped.`);
    expect(failed.ok).toBe(false);
    expect(cancels.at(-1)).toEqual({ id: "m-def456", by: { from: "pc" } });
    expect(cancels).toHaveLength(2);
    expect(inbox.snapshot().items.find((item) => item.taskId === "mission:m-def456")?.status).toBe(
      "running",
    );
  });

  it("keeps a sensitive approval open when a phone's stop may not decline it, through the daemon's own hook", async () => {
    const root = await tempDir("astra-daemon-stop-sensitive-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "stop-sensitive-test-passphrase",
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const desk = daemon.getApprovalDesk();
    const inbox = daemon.getMissionInbox();
    if (!desk || !inbox) throw new Error("expected the daemon's approval desk and inbox");

    // A mission the board does not hold, asking a PC-only question.
    const made = planMission(
      { title: "Rotate keys", steps: [{ title: "Read the keyring", command: "ls /tmp/keys" }] },
      [],
      new Date("2026-12-11T10:00:00Z"),
    );
    if ("problem" in made) throw new Error(made.problem);
    const { mission } = made;
    const step = mission.steps[0];
    if (!step) throw new Error("expected a step");
    const takeDown = new AbortController();
    cleanups.push(async () => takeDown.abort());
    let answered: { allowed: boolean; by: AnsweredFrom } | null = null;
    void desk
      .ask(
        { mission, index: 0, step, sensitive: true, reason: "It reads a private place." },
        takeDown.signal,
      )
      .then(
        (answer) => (answered = answer),
        () => undefined,
      );
    const card = desk.allCards()[0];
    if (!card) throw new Error("expected the open card");
    await inbox.syncFromApprovalCard(card);
    expect(inbox.snapshot().nextDecision).toMatchObject({ approvalId: card.id, sensitive: true });

    const fromPhone = await daemon.handleFastVoiceUtterance("stop", {
      source: "phone",
      deviceName: "Pixel 9",
    });
    if (!fromPhone.matched) throw new Error("expected stop match");
    expect(fromPhone.reply).toBe(`I've stopped talking. I couldn't confirm "Rotate keys" stopped.`);
    expect(fromPhone.ok).toBe(false);
    // Still open at the PC, and still shown as waiting on every surface.
    expect(desk.allCards().map((open) => open.id)).toEqual([card.id]);
    expect(answered).toBeNull();
    expect(inbox.snapshot().items[0]?.status).toBe("waiting_decision");
    expect(inbox.snapshot().nextDecision?.approvalId).toBe(card.id);

    // At the PC the same stop may decline it: that settles it.
    const atPc = await daemon.handleFastVoiceUtterance("stop", { source: "voice" });
    if (!atPc.matched) throw new Error("expected stop match");
    expect(atPc.reply).toBe('Stopped "Rotate keys".');
    expect(desk.allCards()).toEqual([]);
    expect(answered).toEqual({ allowed: false, by: { from: "pc" } });
    expect(inbox.snapshot().items[0]?.status).toBe("stopped");
    expect(inbox.snapshot().nextDecision).toBeNull();
  });

  it("handles spoken fast voice commands inside AstraDaemon before any LLM call", async () => {
    const dataDir = await tempDir("astra-daemon-fast-voice-");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // No LLM configured — proving fast path runs 100% zero-LLM!
    const events: { event: string; params: unknown }[] = [];
    const reply = await daemon.sendChat(
      { text: "set a 2 minute timer for coffee", spoken: true },
      (event, params) => events.push({ event, params }),
    );
    expect(reply.ok).toBe(true);
    expect(reply.reply).toContain("2 minutes");
    expect(reply.reply).toContain("coffee");
    expect(events.some((e) => e.event === "voice.audio")).toBe(true);
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);

    const muteReply = await daemon.handleFastVoiceUtterance("mute mic");
    expect(muteReply.matched).toBe(true);
    expect(daemon.getVoiceMuteState().mic).toBe(true);
    expect(daemon.getFastVoiceTelemetry().length).toBeGreaterThanOrEqual(2);
  });

  it("wires voiceMuteState to actual TTS (voice.say / speak) and mic (hearSpeech / uiBridge) paths", async () => {
    const dataDir = await tempDir("astra-daemon-mute-wiring-");
    const muteCallbacks: { mic: boolean; voice: boolean }[] = [];
    const speakCalls: string[] = [];
    const transcribeCalls: number[] = [];

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      uiBridge: {
        onVoiceMuteChanged: (state) => muteCallbacks.push(state),
      },
      voiceOverrides: {
        loadEngine: async () => ({
          generate: async (text: string) => {
            speakCalls.push(text);
            return { audio: new Float32Array([0.1, -0.1, 0.2, -0.2]), sampling_rate: 24_000 };
          },
        }),
      },
      hearingOverrides: {
        transcriber: {
          modelMissing: () => false,
          transcribe: async (samples: Float32Array) => {
            transcribeCalls.push(samples.length);
            return "hello from mic";
          },
          rest: async () => undefined,
        },
      },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // Ensure voice.speak is enabled in config so TTS would speak when unmuted.
    await daemon.configSet("voice.speak", "always", { applyLive: true });

    // 1. Mute voice -> daemon.speak & voice.say RPC skip TTS engine and emit zero audio frames.
    await daemon.handleFastVoiceUtterance("mute voice");
    expect(daemon.getVoiceMuteState()).toEqual({ mic: false, voice: true });
    expect(muteCallbacks.at(-1)).toEqual({ mic: false, voice: true });

    const mutedSpeak = await daemon.speak({ text: "Should stay silent" });
    expect(mutedSpeak.samples.length).toBe(0);
    expect(speakCalls).toHaveLength(0);

    const sayEvents: unknown[] = [];
    const voiceSay = daemon.getRegisteredRpcHandler("voice.say");
    if (!voiceSay) throw new Error("Expected voice.say RPC handler");
    const mutedSayRes = (await voiceSay(
      { text: "Caption text still returned" },
      { emitEvent: (_ev, p) => sayEvents.push(p) },
    )) as { muted?: boolean; text?: string; bytes: number };
    expect(mutedSayRes.muted).toBe(true);
    expect(mutedSayRes.text).toBe("Caption text still returned");
    expect(mutedSayRes.bytes).toBe(0);
    expect(sayEvents).toHaveLength(0);
    expect(speakCalls).toHaveLength(0);

    // 2. Unmute voice -> voice.say resumes speaking!
    await daemon.handleFastVoiceUtterance("unmute voice");
    expect(daemon.getVoiceMuteState().voice).toBe(false);
    const unmutedSayRes = (await voiceSay(
      { text: "Now speaking aloud" },
      { emitEvent: (_ev, p) => sayEvents.push(p) },
    )) as { muted?: boolean; bytes: number };
    expect(unmutedSayRes.muted).toBeUndefined();
    expect(unmutedSayRes.bytes).toBeGreaterThan(0);
    expect(sayEvents.length).toBeGreaterThan(0);
    expect(speakCalls).toHaveLength(1);

    // 3. Mute mic -> hearSpeech skips transcription and uiBridge receives mic=true; unmute mic resumes!
    const pcmSample = Buffer.alloc(16_000 * 2); // 1 second 16kHz PCM16
    await daemon.handleFastVoiceUtterance("mute mic");
    expect(daemon.getVoiceMuteState().mic).toBe(true);
    expect(muteCallbacks.at(-1)).toEqual({ mic: true, voice: false });
    const mutedHeard = await daemon.hearSpeech(pcmSample, { rate: 16_000, channels: 1, width: 2 });
    expect(mutedHeard.text).toBe("");
    expect(transcribeCalls).toHaveLength(0);

    await daemon.handleFastVoiceUtterance("unmute mic");
    expect(daemon.getVoiceMuteState().mic).toBe(false);
    expect(muteCallbacks.at(-1)).toEqual({ mic: false, voice: false });
    const unmutedHeard = await daemon.hearSpeech(pcmSample, { rate: 16_000, channels: 1, width: 2 });
    expect(unmutedHeard.text).toBe("hello from mic");
    expect(transcribeCalls).toHaveLength(1);
  });
});
