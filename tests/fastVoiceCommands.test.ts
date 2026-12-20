import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApp } from "../src/core/apps.ts";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";
import {
  actsOverReadOut,
  classifyVoiceCommandOwnership,
  clearFastVoiceTelemetry,
  FastVoiceTimerManager,
  getFastVoiceEarcon,
  getFastVoiceTelemetry,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  warmFastVoiceEarcons,
  type ActiveVoiceTimer,
  type FastVoiceAudioFrame,
  type FastVoiceCommandContext,
  type FastVoiceCommandResult,
  type FastVoiceLatencyTelemetry,
  type FastVoiceMarks,
  MARKS_ONLY_AT_PC,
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
        vocabulary: [],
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
    const unmutedHeard = await daemon.hearSpeech(pcmSample, {
      rate: 16_000,
      channels: 1,
      width: 2,
    });
    expect(unmutedHeard.text).toBe("hello from mic");
    expect(transcribeCalls).toHaveLength(1);
  });
});

type MatchedFastResult = Extract<FastVoiceCommandResult, { matched: true }>;

function expectMatched(res: FastVoiceCommandResult): MatchedFastResult {
  if (!res.matched) throw new Error("expected the fast path to handle this");
  return res;
}

const MINUTE = 60_000;

describe("fast voice timers: corrections, fractions, several timers and edits", () => {
  const START = 1_700_000_000_000;

  async function timerRig(): Promise<{
    mgr: FastVoiceTimerManager;
    file: string;
    clock: { now: number };
  }> {
    const dir = await tempDir("astra-timer-edits-");
    const file = join(dir, "voice-timers.json");
    const clock = { now: START };
    const mgr = new FastVoiceTimerManager({ file, now: () => clock.now });
    await mgr.start();
    cleanups.push(async () => mgr.stop());
    return { mgr, file, clock };
  }

  async function fileText(file: string): Promise<string | null> {
    return existsSync(file) ? readFile(file, "utf8") : null;
  }

  it("lets a spoken correction replace the earlier time instead of adding to it", () => {
    const fifteen = { kind: "timer", subcommand: "set", durationMs: 15 * MINUTE, label: "timer" };
    expect(
      parseFastVoiceCommand("set a timer for ten minutes, actually make that fifteen minutes"),
    ).toEqual(fifteen);
    expect(parseFastVoiceCommand("set a timer for ten minutes, no, fifteen minutes")).toEqual(
      fifteen,
    );
    expect(parseFastVoiceCommand("set a timer for ten minutes I mean fifteen minutes")).toEqual(
      fifteen,
    );
    expect(parseFastVoiceCommand("set a timer for ten minutes, make that fifteen")).toEqual(
      fifteen,
    );
    expect(parseFastVoiceCommand("set a timer for ten minutes, wait, fifteen")).toEqual(fifteen);
    expect(parseFastVoiceCommand("set a timer for 10 minutes no 15 minutes")).toEqual(fifteen);
    expect(parseFastVoiceCommand("set a timer for ten minutes, actually fifteen")).toEqual(fifteen);
    // A correction may change the unit as well as the number.
    expect(parseFastVoiceCommand("set a timer for ten seconds, I mean ten minutes")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 10 * MINUTE,
      label: "timer",
    });
    // A bare corrected number takes the unit of the time it corrects.
    expect(parseFastVoiceCommand("set a timer for an hour and a half, no, two")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 120 * MINUTE,
      label: "timer",
    });
  });

  it("takes a correction said late in a long, rambling transcript", () => {
    expect(
      parseFastVoiceCommand(
        "okay so um set a timer for ten minutes for the pasta, the box says ten but uh, no wait, actually make that twelve minutes",
      ),
    ).toEqual({ kind: "timer", subcommand: "set", durationMs: 12 * MINUTE, label: "pasta" });
  });

  it("reads fractions and compound durations as one time", () => {
    const cases: readonly (readonly [string, number])[] = [
      ["set a timer for a minute and a half", 90_000],
      ["set a timer for one hour and twenty minutes", 80 * MINUTE],
      ["set a timer for an hour and a half", 90 * MINUTE],
      ["set a timer for two and a half minutes", 150_000],
      ["set a timer for half an hour", 30 * MINUTE],
      ["set a timer for a half hour", 30 * MINUTE],
      ["set a timer for 1 hour 20 minutes", 80 * MINUTE],
      ["set a timer for two minutes and thirty seconds", 150_000],
      ["set a timer for 1.5 hours", 90 * MINUTE],
      ["set a timer for twenty-five minutes", 25 * MINUTE],
      ["set a timer for a couple of minutes", 2 * MINUTE],
      ["set a 10min timer", 10 * MINUTE],
    ];
    for (const [said, durationMs] of cases) {
      expect(parseFastVoiceCommand(said), said).toEqual({
        kind: "timer",
        subcommand: "set",
        durationMs,
        label: "timer",
      });
    }
  });

  it("splits separate requests into separate timers, with their own labels", () => {
    expect(
      parseFastVoiceCommand("set a timer for five minutes and another for ten minutes"),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 5 * MINUTE, label: "timer" },
        { durationMs: 10 * MINUTE, label: "timer" },
      ],
    });
    expect(
      parseFastVoiceCommand("set a timer for 5 minutes and a second one for 10 minutes"),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 5 * MINUTE, label: "timer" },
        { durationMs: 10 * MINUTE, label: "timer" },
      ],
    });
    expect(
      parseFastVoiceCommand("set a pasta timer for ten minutes and a sauce timer for five minutes"),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 10 * MINUTE, label: "pasta" },
        { durationMs: 5 * MINUTE, label: "sauce" },
      ],
    });
    // The second request may leave the unit out; it takes the first request's unit.
    expect(
      parseFastVoiceCommand(
        "set a timer for ten minutes for pasta and another for five for the sauce",
      ),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 10 * MINUTE, label: "pasta" },
        { durationMs: 5 * MINUTE, label: "sauce" },
      ],
    });
    // A correction inside one request changes only that request.
    expect(
      parseFastVoiceCommand(
        "set a timer for five minutes and another for ten minutes, actually make that fifteen",
      ),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 5 * MINUTE, label: "timer" },
        { durationMs: 15 * MINUTE, label: "timer" },
      ],
    });
    expect(
      parseFastVoiceCommand("set two timers, one for 5 minutes and one for 10 minutes"),
    ).toEqual({
      kind: "timer",
      subcommand: "set_many",
      timers: [
        { durationMs: 5 * MINUTE, label: "timer" },
        { durationMs: 10 * MINUTE, label: "timer" },
      ],
    });
  });

  it("reads labels said before or after the time", () => {
    expect(parseFastVoiceCommand("a pasta timer for ten minutes")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 10 * MINUTE,
      label: "pasta",
    });
    expect(parseFastVoiceCommand("set a timer for ten minutes for the pasta")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 10 * MINUTE,
      label: "pasta",
    });
    expect(parseFastVoiceCommand("set a timer called tea for 4 minutes")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 4 * MINUTE,
      label: "tea",
    });
    // Politeness is not a name.
    expect(parseFastVoiceCommand("can you set a timer for 5 minutes for me please")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 5 * MINUTE,
      label: "timer",
    });
  });

  it("classifies edits as mutating and clarifications as not, for the approval and lock gates", () => {
    const mustParse = (said: string) => {
      const parsed = parseFastVoiceCommand(said);
      if (!parsed) throw new Error(`expected a parse for ${said}`);
      return parsed;
    };
    for (const said of [
      "set a timer for five minutes and another for ten minutes",
      "add 5 minutes to my timer",
      "change my timer to 15 minutes",
    ]) {
      expect(classifyVoiceCommandOwnership(mustParse(said)), said).toMatchObject({
        owner: "daemon_service",
        mutating: true,
        allowedWhenScreenLocked: false,
      });
    }
    expect(
      classifyVoiceCommandOwnership(mustParse("set a timer for five minutes and ten minutes")),
    ).toMatchObject({ mutating: false, canonicalCommand: "timer.clarify" });
    expect(classifyVoiceCommandOwnership("timer.extend").mutating).toBe(true);
    expect(classifyVoiceCommandOwnership("timer.clarify").mutating).toBe(false);
  });

  it("asks instead of guessing when the requests or the correction are unclear", () => {
    for (const said of [
      "set a timer for five minutes and ten minutes",
      "set a timer for ten minutes, actually",
      "set two timers for five minutes",
      "set a timer for 5 minutes and another",
      "set a timer for one hour and twenty minutes, no, thirty",
      // A number left hanging before a time is never silently dropped.
      "set a timer for 5 and 10 minutes",
      "set a timer for 10 or 15 minutes",
      "set timers for 5 and 10 minutes",
      "set timers for 5 minutes",
    ]) {
      const parsed = parseFastVoiceCommand(said);
      expect(parsed, said).toMatchObject({ kind: "timer", subcommand: "clarify" });
    }
    const unclear = parseFastVoiceCommand("set a timer for five minutes and ten minutes");
    if (unclear?.kind !== "timer" || unclear.subcommand !== "clarify") {
      throw new Error("expected a clarification");
    }
    expect(unclear.reply).toContain("5 minutes");
    expect(unclear.reply).toContain("10 minutes");
  });

  it("leaves what it cannot read confidently to the normal conversation path", () => {
    for (const said of [
      "set a timer for 5 minutes and remind me to stretch",
      "set a timer for a few minutes",
      "set a timer for ten",
      "add 5 minutes",
      "give it five more",
      "how do I add 5 minutes to my timer",
    ]) {
      expect(parseFastVoiceCommand(said), said).toBeNull();
    }
  });

  it("recognises extend, replace and cancel as edits of an existing timer", () => {
    expect(parseFastVoiceCommand("add 5 minutes to my timer")).toEqual({
      kind: "timer",
      subcommand: "extend",
      addMs: 5 * MINUTE,
      labelQuery: null,
      implicit: false,
    });
    expect(parseFastVoiceCommand("give it 5 more minutes")).toEqual({
      kind: "timer",
      subcommand: "extend",
      addMs: 5 * MINUTE,
      labelQuery: null,
      implicit: true,
    });
    expect(parseFastVoiceCommand("5 more minutes on the timer")).toMatchObject({
      subcommand: "extend",
      addMs: 5 * MINUTE,
      labelQuery: null,
    });
    expect(parseFastVoiceCommand("add another 2 minutes to the pasta timer")).toMatchObject({
      subcommand: "extend",
      addMs: 2 * MINUTE,
      labelQuery: "pasta",
    });
    expect(parseFastVoiceCommand("give the pasta timer two more minutes")).toMatchObject({
      subcommand: "extend",
      addMs: 2 * MINUTE,
      labelQuery: "pasta",
    });
    expect(parseFastVoiceCommand("change my timer to 15 minutes")).toEqual({
      kind: "timer",
      subcommand: "replace",
      durationMs: 15 * MINUTE,
      labelQuery: null,
    });
    expect(parseFastVoiceCommand("change the pasta timer to twelve minutes")).toEqual({
      kind: "timer",
      subcommand: "replace",
      durationMs: 12 * MINUTE,
      labelQuery: "pasta",
    });
    expect(parseFastVoiceCommand("add 5 minutes to my timer, no, 10")).toMatchObject({
      subcommand: "extend",
      addMs: 10 * MINUTE,
    });
    // "add a 5 minute timer" is still a new timer, not an edit.
    expect(parseFastVoiceCommand("add a 5 minute timer")).toMatchObject({
      subcommand: "set",
      durationMs: 5 * MINUTE,
    });
  });

  it("refuses out-of-range times plainly instead of handing them on or clamping them", () => {
    for (const said of [
      "set a timer for 25 hours",
      "set a timer for half a second",
      "change my timer to 30 hours",
    ]) {
      expect(parseFastVoiceCommand(said), said).toMatchObject({
        kind: "timer",
        subcommand: "clarify",
        reason: "out_of_range",
      });
    }
    expect(parseFastVoiceCommand("set a timer for 24 hours")).toMatchObject({
      subcommand: "set",
      durationMs: 24 * 60 * MINUTE,
    });
  });

  it("executes the reviewer's examples as one 15-minute timer, a 90-second timer and two timers", async () => {
    const { mgr, file } = await timerRig();

    const corrected = expectMatched(
      await tryHandleFastVoiceCommand(
        "set a timer for ten minutes, actually make that fifteen minutes",
        { timers: mgr },
      ),
    );
    expect(corrected.ok).toBe(true);
    expect(mgr.listActive().map((t) => t.durationMs)).toEqual([15 * MINUTE]);

    const fraction = expectMatched(
      await tryHandleFastVoiceCommand("set a timer for a minute and a half", { timers: mgr }),
    );
    expect(fraction.timer?.durationMs).toBe(90_000);
    expect(fraction.timer?.label).toBe("timer");

    const two = expectMatched(
      await tryHandleFastVoiceCommand("set a timer for five minutes and another for ten minutes", {
        timers: mgr,
      }),
    );
    expect(two.ok).toBe(true);
    expect(two.createdTimers?.map((t) => t.durationMs)).toEqual([5 * MINUTE, 10 * MINUTE]);
    expect(two.reply).toMatch(/2 timers/);
    expect(mgr.listActive().map((t) => t.durationMs)).toEqual([
      90_000,
      5 * MINUTE,
      10 * MINUTE,
      15 * MINUTE,
    ]);

    // All four survive a restart.
    mgr.stop();
    const reloaded = new FastVoiceTimerManager({ file, now: () => START });
    await reloaded.start();
    cleanups.push(async () => reloaded.stop());
    expect(reloaded.listActive()).toHaveLength(4);
  });

  it("extends only a uniquely identified timer: none says so, several asks, both with no effects", async () => {
    const { mgr, file } = await timerRig();

    // 0 timers: plain reply, nothing created, nothing written.
    const none = expectMatched(
      await tryHandleFastVoiceCommand("add 5 minutes to my timer", { timers: mgr }),
    );
    expect(none.ok).toBe(false);
    expect(none.reply).toBe("No timer is running.");
    expect(none.timer).toBeUndefined();
    expect(mgr.listActive()).toEqual([]);
    expect(existsSync(file)).toBe(false);

    // 1 timer: extended in place and persisted.
    await tryHandleFastVoiceCommand("set a 10 minute timer for pasta", { timers: mgr });
    const [pasta] = mgr.listActive();
    if (!pasta) throw new Error("expected the pasta timer");
    const extended = expectMatched(
      await tryHandleFastVoiceCommand("add 5 minutes to my timer", { timers: mgr }),
    );
    expect(extended.ok).toBe(true);
    expect(extended.reply).toMatch(/Added 5 minutes to the pasta timer/);
    expect(extended.reply).toMatch(/15 minutes left/);
    const afterExtend = mgr.listActive();
    expect(afterExtend).toHaveLength(1);
    expect(afterExtend[0]?.id).toBe(pasta.id);
    expect(Date.parse(afterExtend[0]?.expiresAt ?? "")).toBe(START + 15 * MINUTE);
    expect(JSON.parse((await fileText(file)) ?? "{}").timers[0].expiresAt).toBe(
      new Date(START + 15 * MINUTE).toISOString(),
    );

    // 2 timers, unnamed: asks which, changes nothing (memory or disk).
    await tryHandleFastVoiceCommand("set a 3 minute timer for tea", { timers: mgr });
    const beforeAsk = mgr.listActive();
    const diskBeforeAsk = await fileText(file);
    const ask = expectMatched(
      await tryHandleFastVoiceCommand("add 5 minutes to my timer", { timers: mgr }),
    );
    expect(ask.ok).toBe(false);
    expect(ask.needsClarification).toBe(true);
    expect(ask.reply).toMatch(/pasta/);
    expect(ask.reply).toMatch(/tea/);
    expect(ask.reply).toMatch(/which/i);
    expect(ask.earcon).toBe("status");
    expect(mgr.listActive()).toEqual(beforeAsk);
    expect(await fileText(file)).toBe(diskBeforeAsk);

    // 2 timers, named: only that one changes.
    const named = expectMatched(
      await tryHandleFastVoiceCommand("add 2 minutes to the tea timer", { timers: mgr }),
    );
    expect(named.ok).toBe(true);
    const byLabel = new Map(mgr.listActive().map((t) => [t.label, Date.parse(t.expiresAt)]));
    expect(byLabel.get("tea")).toBe(START + 5 * MINUTE);
    expect(byLabel.get("pasta")).toBe(START + 15 * MINUTE);

    // A label that matches nothing says so and changes nothing.
    const missing = expectMatched(
      await tryHandleFastVoiceCommand("add 2 minutes to the rice timer", { timers: mgr }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.reply).toBe("No rice timer is running.");
    expect(mgr.listActive()).toHaveLength(2);
  });

  it("extends from 'give it N more' only when a timer is running, and refuses results past the limit", async () => {
    const { mgr, clock } = await timerRig();

    // Nothing running (or no timer service at all): not hers to answer, the conversation gets it.
    expect(
      (await tryHandleFastVoiceCommand("give it 5 more minutes", { timers: mgr })).matched,
    ).toBe(false);
    expect(
      (await tryHandleFastVoiceCommand("give it 5 more minutes", { dryRun: true })).matched,
    ).toBe(false);

    await tryHandleFastVoiceCommand("set a timer for 20 hours", { timers: mgr });
    clock.now += MINUTE;
    const more = expectMatched(
      await tryHandleFastVoiceCommand("give it 5 more minutes", { timers: mgr }),
    );
    expect(more.ok).toBe(true);
    expect(Date.parse(mgr.listActive()[0]?.expiresAt ?? "")).toBe(
      START + 20 * 60 * MINUTE + 5 * MINUTE,
    );

    // 20h + 5m running, +5h would pass 24h left: refused, unchanged.
    const before = mgr.listActive();
    const tooLong = expectMatched(
      await tryHandleFastVoiceCommand("add 5 hours to the timer", { timers: mgr }),
    );
    expect(tooLong.ok).toBe(false);
    expect(tooLong.reply).toMatch(/24 hours/);
    expect(mgr.listActive()).toEqual(before);
  });

  it("replaces and cancels only a uniquely identified timer", async () => {
    const { mgr, clock } = await timerRig();

    const noneReplace = expectMatched(
      await tryHandleFastVoiceCommand("change my timer to 15 minutes", { timers: mgr }),
    );
    expect(noneReplace.ok).toBe(false);
    expect(noneReplace.reply).toBe("No timer is running.");
    const noneCancel = expectMatched(
      await tryHandleFastVoiceCommand("cancel my timer", { timers: mgr }),
    );
    expect(noneCancel.ok).toBe(false);
    expect(noneCancel.reply).toBe("No timer is running.");

    await tryHandleFastVoiceCommand("set a 10 minute timer for pasta", { timers: mgr });
    const [pasta] = mgr.listActive();
    clock.now += 3 * MINUTE;
    const replaced = expectMatched(
      await tryHandleFastVoiceCommand("change my timer to 15 minutes", { timers: mgr }),
    );
    expect(replaced.ok).toBe(true);
    expect(replaced.reply).toMatch(/pasta timer/);
    expect(mgr.listActive()[0]?.id).toBe(pasta?.id);
    expect(Date.parse(mgr.listActive()[0]?.expiresAt ?? "")).toBe(clock.now + 15 * MINUTE);

    await tryHandleFastVoiceCommand("set a 4 minute timer for tea", { timers: mgr });
    const beforeAsk = mgr.listActive();
    const askReplace = expectMatched(
      await tryHandleFastVoiceCommand("change my timer to 1 minute", { timers: mgr }),
    );
    expect(askReplace.needsClarification).toBe(true);
    const askCancel = expectMatched(
      await tryHandleFastVoiceCommand("cancel the timer", { timers: mgr }),
    );
    expect(askCancel.needsClarification).toBe(true);
    expect(askCancel.cancelledTimers ?? []).toEqual([]);
    expect(mgr.listActive()).toEqual(beforeAsk);

    const cancelTea = expectMatched(
      await tryHandleFastVoiceCommand("cancel the tea timer", { timers: mgr }),
    );
    expect(cancelTea.ok).toBe(true);
    expect(cancelTea.cancelledTimers?.map((t) => t.label)).toEqual(["tea"]);
    expect(mgr.listActive().map((t) => t.label)).toEqual(["pasta"]);

    const cancelOnly = expectMatched(
      await tryHandleFastVoiceCommand("cancel my timer", { timers: mgr }),
    );
    expect(cancelOnly.cancelledTimers?.map((t) => t.label)).toEqual(["pasta"]);
    expect(mgr.listActive()).toEqual([]);
  });

  it("previews in dry-run exactly what the live path then executes", async () => {
    const utterances = [
      "set a timer for ten minutes, actually make that fifteen minutes",
      "set a timer for a minute and a half",
      "set a timer for five minutes and another for ten minutes",
      "add 5 minutes to my timer",
      "add 2 minutes to the tea timer",
      "change the pasta timer to 12 minutes",
      "cancel the timer",
      "cancel the tea timer",
      "set a timer for five minutes and ten minutes",
      "set a timer for 25 hours",
    ];
    for (const said of utterances) {
      const { mgr, file } = await timerRig();
      await tryHandleFastVoiceCommand("set a 10 minute timer for pasta", { timers: mgr });
      await tryHandleFastVoiceCommand("set a 3 minute timer for tea", { timers: mgr });
      const before = mgr.listActive();
      const diskBefore = await fileText(file);

      const dry = expectMatched(
        await tryHandleFastVoiceCommand(said, { timers: mgr, dryRun: true }),
      );
      expect(dry.dryRun, said).toBe(true);
      expect(dry.reply, said).toMatch(/^\[Dry-run preview\] Would /);
      expect(dry.timerPlan, said).toBeDefined();
      expect(mgr.listActive(), said).toEqual(before);
      expect(await fileText(file), said).toBe(diskBefore);

      const live = expectMatched(await tryHandleFastVoiceCommand(said, { timers: mgr }));
      expect(live.timerPlan, said).toEqual(dry.timerPlan);
      expect(live.ok, said).toBe(dry.ok);
      if (live.timerPlan?.action === "ask" || live.timerPlan?.action === "decline") {
        expect(mgr.listActive(), said).toEqual(before);
        expect(await fileText(file), said).toBe(diskBefore);
      }
    }

    // With no timer service at all, the preview still names what the live path says.
    for (const said of [
      "set a timer for five minutes and ten minutes",
      "set a timer for 25 hours",
      "set a timer for 5 minutes",
      "add 5 minutes to my timer",
    ]) {
      const dry = expectMatched(await tryHandleFastVoiceCommand(said, { dryRun: true }));
      const live = expectMatched(await tryHandleFastVoiceCommand(said, {}));
      expect(live.timerPlan, said).toEqual(dry.timerPlan);
      expect(live.ok, said).toBe(dry.ok);
      expect(dry.reply.replace(/^\[Dry-run preview\] Would (?:ask|reply): /, ""), said).toBe(
        live.ok ? dry.reply : live.reply,
      );
    }
  });

  it("does not mistake idioms or partial names for times or targets", async () => {
    // "make that timer ..." edits the timer; it is not a correction of an earlier time.
    expect(parseFastVoiceCommand("make that timer 12 minutes")).toEqual({
      kind: "timer",
      subcommand: "replace",
      durationMs: 12 * MINUTE,
      labelQuery: null,
    });
    expect(parseFastVoiceCommand("make that pasta timer 12 minutes")).toMatchObject({
      subcommand: "replace",
      labelQuery: "pasta",
    });
    // "wait a second" / "hold on a second" is hesitation, never a 1-second timer.
    expect(parseFastVoiceCommand("set a timer for five minutes, hold on a second")).toMatchObject({
      subcommand: "clarify",
    });
    expect(parseFastVoiceCommand("set a timer for ten minutes, wait a second, make it 12")).toEqual(
      { kind: "timer", subcommand: "set", durationMs: 12 * MINUTE, label: "timer" },
    );
    expect(parseFastVoiceCommand("set a timer for ten minutes, wait one sec, 12 minutes")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 12 * MINUTE,
      label: "timer",
    });
    // A unit-less number far from the time it corrects (or follows) is not given that unit.
    for (const said of [
      "set a timer for an hour, no make it 20",
      "set a timer for an hour, actually 45",
      "set a timer for an hour and another for twenty",
    ]) {
      expect(parseFastVoiceCommand(said), said).toMatchObject({
        subcommand: "clarify",
        reason: "unclear_correction",
      });
    }
    // Hyphenated times, as speech-to-text often writes them.
    expect(parseFastVoiceCommand("set a 5-minute timer for tea")).toEqual({
      kind: "timer",
      subcommand: "set",
      durationMs: 5 * MINUTE,
      label: "tea",
    });
    expect(parseFastVoiceCommand("set a ten-minute timer")).toMatchObject({
      durationMs: 10 * MINUTE,
    });

    // A name matches whole words only: "tea" is not "steak", "egg" is not "eggplant".
    const { mgr } = await timerRig();
    await tryHandleFastVoiceCommand("set a 10 minute timer for steak", { timers: mgr });
    await tryHandleFastVoiceCommand("set a 20 minute timer for eggplant", { timers: mgr });
    const before = mgr.listActive();
    const tea = expectMatched(
      await tryHandleFastVoiceCommand("add 5 minutes to the tea timer", { timers: mgr }),
    );
    expect(tea.ok).toBe(false);
    expect(tea.reply).toBe("No tea timer is running.");
    const egg = expectMatched(
      await tryHandleFastVoiceCommand("cancel the egg timer", { timers: mgr }),
    );
    expect(egg.ok).toBe(false);
    expect(mgr.listActive()).toEqual(before);
    // A whole-word part of a longer name still finds it when it is the only match.
    await tryHandleFastVoiceCommand("set a 3 minute timer for pasta sauce", { timers: mgr });
    const sauce = expectMatched(
      await tryHandleFastVoiceCommand("cancel the pasta timer", { timers: mgr }),
    );
    expect(sauce.cancelledTimers?.map((t) => t.label)).toEqual(["pasta sauce"]);
  });

  it("matches a name for status exactly as it does for cancel and edits", async () => {
    const { mgr } = await timerRig();
    await tryHandleFastVoiceCommand("set a 10 minute timer for steak", { timers: mgr });
    await tryHandleFastVoiceCommand("set a 3 minute timer for tea", { timers: mgr });
    await tryHandleFastVoiceCommand("set a 7 minute timer for pasta sauce", { timers: mgr });

    const tea = expectMatched(
      await tryHandleFastVoiceCommand("how much time is left on the tea timer", { timers: mgr }),
    );
    expect(tea.reply).toBe("3 minutes left on the tea timer.");
    const teaPreview = expectMatched(
      await tryHandleFastVoiceCommand("check the tea timer", { timers: mgr, dryRun: true }),
    );
    expect(teaPreview.reply).toContain("3 minutes left on the tea timer.");
    expect(teaPreview.reply).not.toContain("steak");

    // Whole words of a longer name still match; part of a word never does.
    const pasta = expectMatched(
      await tryHandleFastVoiceCommand("check the pasta timer", { timers: mgr }),
    );
    expect(pasta.reply).toBe("7 minutes left on the pasta sauce timer.");
    const ste = expectMatched(
      await tryHandleFastVoiceCommand("check the ste timer", { timers: mgr }),
    );
    expect(ste.reply).toMatch(/^No active timer matching/);
  });

  it("refuses, with no side effects, timers past the running limit instead of evicting any", async () => {
    const { mgr, file } = await timerRig();
    for (let n = 0; n < 31; n += 1) mgr.setTimer(60 * MINUTE, `batch ${n}`);
    await mgr.flush();
    const before = mgr.listActive();
    const diskBefore = await fileText(file);

    // 31 running + 2 asked for > 32: refused whole, nothing set or evicted, preview agrees.
    const pair = "set a timer for five minutes and another for ten minutes";
    const dry = expectMatched(await tryHandleFastVoiceCommand(pair, { timers: mgr, dryRun: true }));
    const live = expectMatched(await tryHandleFastVoiceCommand(pair, { timers: mgr }));
    expect(live.ok).toBe(false);
    expect(live.reply).toMatch(/32 timers/);
    expect(live.reply).toMatch(/31/);
    expect(live.createdTimers).toBeUndefined();
    expect(live.timerPlan).toEqual(dry.timerPlan);
    expect(dry.reply).toBe(`[Dry-run preview] Would reply: ${live.reply}`);
    expect(mgr.listActive()).toEqual(before);
    expect(await fileText(file)).toBe(diskBefore);

    // One more fits exactly; the 33rd single timer is refused the same way.
    const fits = expectMatched(
      await tryHandleFastVoiceCommand("set a timer for 5 minutes", { timers: mgr }),
    );
    expect(fits.ok).toBe(true);
    expect(mgr.listActive()).toHaveLength(32);
    const full = mgr.listActive();
    const refused = expectMatched(
      await tryHandleFastVoiceCommand("set a timer for 6 minutes", { timers: mgr }),
    );
    expect(refused.ok).toBe(false);
    expect(refused.reply).toMatch(/32 timers/);
    expect(mgr.listActive()).toEqual(full);
  });

  it("never evicts a running timer because an overdue one has not been ticked yet", async () => {
    const dir = await tempDir("astra-timer-cap-");
    const clock = { now: START };
    const expired: ActiveVoiceTimer[] = [];
    const mgr = new FastVoiceTimerManager({
      file: join(dir, "voice-timers.json"),
      now: () => clock.now,
      onExpired: (t) => expired.push(t),
    });
    await mgr.start();
    cleanups.push(async () => mgr.stop());
    for (let n = 0; n < 31; n += 1) mgr.setTimer(60 * MINUTE, `long ${n}`);
    mgr.setTimer(10 * MINUTE, "short");
    // The short one is due by the fake clock; the real scheduler waits up to 30 s, so no tick ran.
    clock.now += 11 * MINUTE;
    const longOnes = mgr.listActive().map((t) => t.id);
    expect(longOnes).toHaveLength(31);

    const res = expectMatched(
      await tryHandleFastVoiceCommand("set a timer for 5 minutes", { timers: mgr }),
    );
    expect(res.ok).toBe(true);
    const nowActive = new Set(mgr.listActive().map((t) => t.id));
    expect(longOnes.every((id) => nowActive.has(id))).toBe(true);
    expect(nowActive.size).toBe(32);
    // The overdue timer was announced, not dropped in silence.
    expect(expired.map((t) => t.label)).toEqual(["short"]);
  });

  async function editRig(): Promise<{
    mgr: FastVoiceTimerManager;
    clock: { now: number };
    followUps: FastFollowUps;
    say: (words: string, extra?: FastVoiceCommandContext) => Promise<FastVoiceCommandResult>;
  }> {
    const { mgr, clock } = await timerRig();
    const followUps = new FastFollowUps({ now: () => clock.now });
    const say = (words: string, extra: FastVoiceCommandContext = {}) =>
      tryHandleFastVoiceCommand(words, { timers: mgr, followUps, ...extra });
    return { mgr, clock, followUps, say };
  }

  function named(mgr: FastVoiceTimerManager, label: string): ActiveVoiceTimer | undefined {
    return mgr.listActive().find((t) => t.label === label);
  }

  function leftOn(mgr: FastVoiceTimerManager, id: string | undefined): number | null {
    const timer = mgr.listActive().find((t) => t.id === id);
    return timer ? mgr.remainingMsOf(timer) : null;
  }

  describe("bare edits after a fast timer", () => {
    const UNCLEAR =
      "I couldn't tell which time you meant, so I didn't change anything. Please say it again.";
    const RANGE = "Timers can run from 1 second to 24 hours, so I left your timers as they were.";

    it("make that fifteen changes the timer just set, by id", async () => {
      for (const words of ["make that fifteen", "make that 15"]) {
        const { mgr, clock, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        clock.now += 5_000;
        const edit = expectMatched(await say(words));
        expect(edit.ok, words).toBe(true);
        expect(edit.reply, words).toBe("Changed the pasta timer to 15 minutes.");
        expect(mgr.listActive().map((t) => t.id)).toEqual([pasta?.id]);
        expect(Date.parse(mgr.listActive()[0]?.expiresAt ?? "")).toBe(clock.now + 15 * MINUTE);
      }
    });

    it("every edit marker binds", async () => {
      const { mgr, clock, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      const cases: readonly (readonly [string, number])[] = [
        ["make it 12", 12],
        ["actually 20", 20],
        ["change it to 8 minutes", 8],
        ["25 minutes instead", 25],
        ["no, 20", 20],
      ];
      for (const [words, minutes] of cases) {
        clock.now += 2_000;
        const edit = expectMatched(await say(words));
        expect(edit.reply, words).toBe(`Changed the pasta timer to ${minutes} minutes.`);
        expect(
          mgr.listActive().map((t) => t.id),
          words,
        ).toEqual([pasta?.id]);
        expect(leftOn(mgr, pasta?.id), words).toBe(minutes * MINUTE);
      }
    });

    it("takes a bare number in the unit he said, not the largest that fits", async () => {
      const { mgr, say } = await editRig();
      await say("set a 60 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      const edit = expectMatched(await say("make that 90"));
      expect(edit.reply).toBe("Changed the pasta timer to 1 hour 30 minutes.");
      expect(leftOn(mgr, pasta?.id)).toBe(90 * MINUTE);
      // A mixed time ("a minute and a half") gives no unit, so a bare number after it is unclear.
      await say("set a timer for a minute and a half for tea");
      const tea = named(mgr, "tea");
      expect(expectMatched(await say("make that two")).reply).toBe(UNCLEAR);
      expect(leftOn(mgr, tea?.id)).toBe(1.5 * MINUTE);
    });

    it("a lone number never binds", async () => {
      const { mgr, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const before = mgr.listActive();
      expect((await say("fifteen")).matched).toBe(false);
      expect(mgr.listActive()).toEqual(before);
    });

    it("only a pure time binds after a marker", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const before = mgr.listActive();
      for (const words of ["actually, make it shorter", "make it three paragraphs"]) {
        expect((await say(words)).matched, words).toBe(false);
      }
      // "No, cancel it" is never taken as a new length: the bound read leaves it alone, and it
      // parses or misses exactly as it does without the memory.
      expect(followUps.read("no, cancel it", mgr)).toBeNull();
      const noCancel = await say("no, cancel it");
      expect(noCancel.matched).toBe(parseFastVoiceCommand("no, cancel it") !== null);
      expect(noCancel.matched ? noCancel.timerPlan?.action : null).not.toBe("replace");
      expect(mgr.listActive()).toEqual(before);
    });

    it("a hold-on idiom leaves the bound timer alone", async () => {
      const { mgr, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      expect((await say("actually, one sec")).matched).toBe(false);
      expect(named(mgr, "pasta")?.expiresAt).toBe(pasta?.expiresAt);
      expect(mgr.listActive()).toEqual([pasta]);
    });

    it("binds at 59 s and not at 61 s", async () => {
      const { mgr, clock, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      clock.now += 59_000;
      const edit = expectMatched(await say("make that fifteen"));
      expect(edit.reply).toBe("Changed the pasta timer to 15 minutes.");
      expect(leftOn(mgr, pasta?.id)).toBe(15 * MINUTE);
      // The edit renewed the window: 89 s after the set, 30 s after the edit, it still binds.
      clock.now += 30_000;
      expect(expectMatched(await say("make that twenty")).reply).toBe(
        "Changed the pasta timer to 20 minutes.",
      );
      // 61 s after the last edit, nothing is bound any more.
      clock.now += 61_000;
      const before = mgr.listActive();
      expect((await say("make that twelve")).matched).toBe(false);
      expect(mgr.listActive()).toEqual(before);
    });

    it("a timer that fired is not running any more", async () => {
      const { mgr, clock, followUps, say } = await editRig();
      await say("set a 10 minute timer for tea");
      await say("set a 30 second timer for pasta");
      const tea = named(mgr, "tea");
      const pasta = named(mgr, "pasta");
      clock.now += 31_000;
      // Still bound to pasta, which is no longer running: the gone-id path, not a lookalike.
      expect(followUps.binding()?.timerId).toBe(pasta?.id);
      expect(mgr.listActive().map((t) => t.id)).toEqual([tea?.id]);
      const res = expectMatched(await say("make that 45"));
      expect(res.ok).toBe(false);
      expect(res.reply).toBe("The pasta timer isn't running any more.");
      expect(mgr.listActive()).toEqual([tea]);
      expect(followUps.binding()).toBeNull();
    });

    it("unclear and out of range change nothing", async () => {
      const { mgr, clock, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const before = mgr.listActive();
      const bound = followUps.binding();
      expect(bound).not.toBeNull();
      clock.now += 10_000;
      const unclear = expectMatched(await say("make that 900"));
      expect(unclear.ok).toBe(false);
      expect(unclear.reply).toBe(UNCLEAR);
      expect(mgr.listActive()).toEqual(before);
      // A reply that asks him to try again keeps the binding exactly as it was, not renewed.
      expect(followUps.binding()).toEqual(bound);
      const range = expectMatched(await say("make that 30 hours"));
      expect(range.ok).toBe(false);
      expect(range.reply).toBe(RANGE);
      expect(mgr.listActive()).toEqual(before);
      expect(followUps.binding()).toEqual(bound);
    });

    it("after an extend, a bare edit fixes the amount added", async () => {
      {
        const { mgr, say } = await editRig();
        await say("set a 20 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        const extended = expectMatched(await say("add 5 minutes to the pasta timer"));
        expect(extended.reply).toBe("Added 5 minutes to the pasta timer. 25 minutes left.");
        const fixed = expectMatched(await say("actually, make that ten"));
        expect(fixed.ok).toBe(true);
        expect(fixed.reply).toBe("Added 10 minutes to the pasta timer, not 5. 30 minutes left.");
        expect(mgr.listActive().map((t) => t.id)).toEqual([pasta?.id]);
        expect(leftOn(mgr, pasta?.id)).toBe(30 * MINUTE);
      }
      {
        const { mgr, say } = await editRig();
        await say("set a 20 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        await say("add 5 minutes to the pasta timer");
        const fewer = expectMatched(await say("make that two"));
        expect(fewer.reply).toBe("Added 2 minutes to the pasta timer, not 5. 22 minutes left.");
        expect(mgr.listActive().map((t) => t.id)).toEqual([pasta?.id]);
        expect(leftOn(mgr, pasta?.id)).toBe(22 * MINUTE);
      }
      {
        const { mgr, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        await say("add a minute to the pasta timer");
        const seconds = expectMatched(await say("make that 90 seconds"));
        expect(seconds.reply).toBe(
          "Added 1 minute 30 seconds to the pasta timer, not 1 minute. 11 minutes 30 seconds left.",
        );
        expect(leftOn(mgr, pasta?.id)).toBe(11.5 * MINUTE);
      }
    });

    it("N more extends the bound timer", async () => {
      const { mgr, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      const more = expectMatched(await say("make that five more"));
      expect(more.ok).toBe(true);
      expect(more.reply).toBe("Added 5 minutes to the pasta timer. 15 minutes left.");
      expect(leftOn(mgr, pasta?.id)).toBe(15 * MINUTE);
    });

    it("give it 5 more minutes goes to the bound timer when several run", async () => {
      const { mgr, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      const pasta = named(mgr, "pasta");
      const tea = named(mgr, "tea");
      // Without the memory it asks which one.
      const asked = expectMatched(
        await tryHandleFastVoiceCommand("give it 5 more minutes", { timers: mgr }),
      );
      expect(asked.needsClarification).toBe(true);
      const res = expectMatched(await say("give it 5 more minutes"));
      expect(res.needsClarification).toBeUndefined();
      expect(res.reply).toBe("Added 5 minutes to the tea timer. 25 minutes left.");
      expect(leftOn(mgr, tea?.id)).toBe(25 * MINUTE);
      expect(leftOn(mgr, pasta?.id)).toBe(10 * MINUTE);
    });

    it("her own lines never bind", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      const lines = [
        "Timer set for 10 minutes.",
        "Changed the pasta timer to 15 minutes.",
        "Added 10 minutes to the pasta timer, not 5. 30 minutes left.",
        "The pasta timer isn't running any more.",
        "One of the pasta timers isn't running any more, so I left them as they are.",
        "One of the timers isn't running any more, so I left them as they are.",
        UNCLEAR,
        RANGE,
        "Okay, I left them as they are.",
        "Okay, I'm still watching them.",
      ];
      // The read is live, so a null below is the line's doing.
      expect(followUps.read("make that fifteen", mgr)).not.toBeNull();
      for (const line of lines) expect(followUps.read(line, mgr), line).toBeNull();
      followUps.ask({
        kind: "timer",
        command: { kind: "cancel" },
        candidateIds: [pasta?.id ?? ""],
        labels: ["pasta"],
        spokenCount: 1,
      });
      expect(followUps.question()).not.toBeNull();
      for (const line of lines) expect(followUps.read(line, mgr), line).toBeNull();
    });

    it("what binds and what clears", async () => {
      const { mgr, clock, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const pasta = named(mgr, "pasta");
      expect(followUps.binding()?.timerId).toBe(pasta?.id);

      expectMatched(await say("how long is left on the timer"));
      expect(followUps.binding()?.timerId).toBe(pasta?.id);

      const held = followUps.binding();
      clock.now += 1_000;
      const preview = expectMatched(await say("make that fifteen", { dryRun: true }));
      expect(preview.reply).toBe("[Dry-run preview] Would change the pasta timer to 15 minutes.");
      expect(followUps.binding()).toEqual(held);
      expect(named(mgr, "pasta")).toEqual(pasta);

      expectMatched(await say("change the pasta timer to 12 minutes"));
      expect(followUps.binding()).toMatchObject({
        timerId: pasta?.id,
        action: "replace",
        durationMs: 12 * MINUTE,
        unit: "m",
        at: clock.now,
      });

      expectMatched(await say("set a timer for five minutes and another for ten minutes"));
      expect(followUps.isLive()).toBe(false);

      await say("set a 10 minute timer for tea");
      expect(followUps.binding()?.timerId).toBe(named(mgr, "tea")?.id);
      expectMatched(await say("cancel the tea timer"));
      expect(followUps.isLive()).toBe(false);

      await say("set a 10 minute timer for rice");
      expect(followUps.binding()?.timerId).toBe(named(mgr, "rice")?.id);
      expectMatched(await say("undo"));
      expect(followUps.isLive()).toBe(false);

      await say("set a 10 minute timer for eggs");
      expect(followUps.binding()?.timerId).toBe(named(mgr, "eggs")?.id);
      expectMatched(await say("stop"));
      expect(followUps.isLive()).toBe(false);
    });

    it("a status keeps the binding only when it was about the bound timer alone", async () => {
      {
        // Asked about another timer: a bare edit after it changes nothing.
        const { mgr, followUps, say } = await editRig();
        await say("set a 20 minute timer for tea");
        await say("set a 10 minute timer for pasta");
        expect(followUps.binding()?.timerId).toBe(named(mgr, "pasta")?.id);
        expect(expectMatched(await say("how long is left on the tea timer")).reply).toBe(
          "20 minutes left on the tea timer.",
        );
        expect(followUps.isLive()).toBe(false);
        const before = mgr.listActive();
        expect((await say("make that five")).matched).toBe(false);
        expect(mgr.listActive()).toEqual(before);
      }
      {
        // A status that lists several was about no one timer.
        const { mgr, followUps, say } = await editRig();
        await say("set a 20 minute timer for tea");
        await say("set a 10 minute timer for pasta");
        expect(expectMatched(await say("how long is left?")).reply).toBe(
          "2 timers running — pasta: 10 minutes; tea: 20 minutes.",
        );
        expect(followUps.isLive()).toBe(false);
        // Nor does the name of the bound timer, when another running timer has it too.
        await say("set a 5 minute timer for pasta");
        expect(followUps.binding()).not.toBeNull();
        expectMatched(await say("how long is left on the pasta timer"));
        expect(followUps.isLive()).toBe(false);
        const before = mgr.listActive();
        expect((await say("make that fifteen")).matched).toBe(false);
        expect(mgr.listActive()).toEqual(before);
      }
      {
        // About the bound timer alone, by its name or with no other running: the binding stays.
        const { mgr, followUps, say } = await editRig();
        await say("set a 20 minute timer for tea");
        await say("set a 10 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        const held = followUps.binding();
        expectMatched(await say("how long is left on the pasta timer"));
        expect(followUps.binding()).toEqual(held);
        expect(expectMatched(await say("make that five")).reply).toBe(
          "Changed the pasta timer to 5 minutes.",
        );
        expect(leftOn(mgr, pasta?.id)).toBe(5 * MINUTE);
      }
      {
        const { mgr, followUps, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        const held = followUps.binding();
        expect(expectMatched(await say("how long is left?")).reply).toBe(
          "10 minutes left on the pasta timer.",
        );
        expect(followUps.binding()).toEqual(held);
        expect(followUps.binding()?.timerId).toBe(named(mgr, "pasta")?.id);
      }
      {
        // Her open question stays through any status (R8): it names its own candidates.
        const { followUps, say } = await editRig();
        await say("set a 20 minute timer for tea");
        await say("set a 10 minute timer for pasta");
        await say("set a 30 minute timer for eggs");
        expectMatched(await say("cancel the timer"));
        const asked = followUps.question();
        expect(asked).not.toBeNull();
        expectMatched(await say("how long is left on the tea timer"));
        expectMatched(await say("how long is left?"));
        expect(followUps.question()).toEqual(asked);
      }
    });

    it("a bound edit meets the lock screen as the explicit one does", async () => {
      const { mgr, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      const before = mgr.listActive();
      const locked = { isScreenLocked: () => true };
      const bound = expectMatched(await say("make that fifteen", locked));
      const explicit = expectMatched(await say("change the pasta timer to 15 minutes", locked));
      expect(bound.ok).toBe(false);
      expect(bound.reply).toBe(explicit.reply);
      expect(mgr.listActive()).toEqual(before);
    });

    it("decorated words still bind", async () => {
      const decorations: readonly ((words: string) => string)[] = [
        (words) =>
          `${words} <pointed_element untrusted="true" x="10" y="20">Kitchen timer</pointed_element>`,
        (words) => `[Interrupted mid-sentence at word 3; user heard: "Timer set for"]\n${words}`,
      ];
      for (const decorate of decorations) {
        const { mgr, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        const pasta = named(mgr, "pasta");
        const words = decorate("make that fifteen");
        const edit = expectMatched(await say(words));
        expect(edit.reply, words).toBe("Changed the pasta timer to 15 minutes.");
        expect(leftOn(mgr, pasta?.id), words).toBe(15 * MINUTE);
      }
    });
  });

  describe("answers to which one", () => {
    const WHICH_OF_THREE = "3 timers are running: pasta, tea and eggs. Which one do you mean?";
    const WHICH_WATCH = "Which one: Orbit, Nova or disk space?";

    /** Two build watches and a standing order, as "stop watching" sees them; a cancel ends one. */
    function watchScene() {
      const followUps = new FastFollowUps({ now: () => START });
      const builds = [
        { id: "w-orbit", projectName: "Orbit", status: "watching" },
        { id: "w-nova", projectName: "Nova", status: "watching" },
      ];
      const orders = [{ id: "o-disk", title: "disk space" }];
      const cancelBuild = vi.fn(async (id: string) => {
        const build = builds.find((b) => b.id === id);
        if (!build) return { ok: false as const, reason: "none" as const, names: [] };
        build.status = "ended";
        return { ok: true as const, commitment: { subject: { projectName: build.projectName } } };
      });
      const cancelOrder = vi.fn((id: string) => {
        const at = orders.findIndex((o) => o.id === id);
        if (at >= 0) orders.splice(at, 1);
        return Promise.resolve(at >= 0);
      });
      const ctx: FastVoiceCommandContext = {
        followUps,
        buildWatch: {
          list: () => builds,
          describe: () => "",
          cancel: cancelBuild,
        } as unknown as NonNullable<FastVoiceCommandContext["buildWatch"]>,
        standingOrders: { list: () => orders, cancel: cancelOrder } as unknown as NonNullable<
          FastVoiceCommandContext["standingOrders"]
        >,
      };
      const say = (words: string) => tryHandleFastVoiceCommand(words, ctx);
      return { followUps, builds, cancelBuild, cancelOrder, say };
    }

    it("a label among the candidates finishes the command", async () => {
      for (const answer of ["the pasta one", "pasta", "the pasta timer"]) {
        const { mgr, followUps, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        await say("set a 30 minute timer for eggs");
        const [pasta, tea, eggs] = mgr.listActive();
        expect(expectMatched(await say("add 5 minutes to the timer")).reply).toBe(WHICH_OF_THREE);
        expect(followUps.question()).toMatchObject({
          kind: "timer",
          command: { kind: "extend", addMs: 5 * MINUTE, unit: "m" },
          candidateIds: [pasta?.id, tea?.id, eggs?.id],
          labels: ["pasta", "tea", "eggs"],
          spokenCount: 3,
        });
        const done = expectMatched(await say(answer));
        expect(done.ok, answer).toBe(true);
        expect(done.reply, answer).toBe("Added 5 minutes to the pasta timer. 15 minutes left.");
        expect(leftOn(mgr, pasta?.id), answer).toBe(15 * MINUTE);
        expect(leftOn(mgr, tea?.id), answer).toBe(20 * MINUTE);
        expect(leftOn(mgr, eggs?.id), answer).toBe(30 * MINUTE);
        // The question is spent, and the timer it finished on is the bound one now.
        expect(followUps.question(), answer).toBeNull();
        expect(followUps.binding()?.timerId, answer).toBe(pasta?.id);
      }
    });

    it("an answer previews in a dry run, and the timer it finished on binds", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      await say("set a 30 minute timer for eggs");
      const pasta = named(mgr, "pasta");
      await say("add 5 minutes to the timer");
      const held = followUps.question();
      const preview = expectMatched(await say("the pasta one", { dryRun: true }));
      expect(preview.reply).toBe(
        "[Dry-run preview] Would add 5 minutes to the pasta timer (15 minutes left).",
      );
      expect(followUps.question()).toEqual(held);
      expect(leftOn(mgr, pasta?.id)).toBe(10 * MINUTE);
      await say("the pasta one");
      // The question kept the unit of "5 minutes", so a bare "ten" fixes the amount added.
      expect(expectMatched(await say("make that ten")).reply).toBe(
        "Added 10 minutes to the pasta timer, not 5. 20 minutes left.",
      );
      expect(leftOn(mgr, pasta?.id)).toBe(20 * MINUTE);
    });

    it("same label twice asks again, then an ordinal binds", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 5 minute timer for pasta");
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      const [first, second, tea] = mgr.listActive();
      expect(expectMatched(await say("add 5 minutes to the timer")).reply).toBe(
        "3 timers are running: pasta with 5 minutes left, pasta with 10 minutes left and tea. Which one do you mean?",
      );
      const before = mgr.listActive();
      const again = expectMatched(await say("pasta"));
      expect(again.ok).toBe(false);
      expect(again.needsClarification).toBe(true);
      expect(again.reply).toBe(
        "2 timers are running: pasta with 5 minutes left and pasta with 10 minutes left. Which one do you mean?",
      );
      expect(mgr.listActive()).toEqual(before);
      expect(followUps.question()).toMatchObject({
        kind: "timer",
        command: { kind: "extend", addMs: 5 * MINUTE },
        candidateIds: [first?.id, second?.id],
        spokenCount: 2,
      });
      const done = expectMatched(await say("the second one"));
      expect(done.reply).toBe("Added 5 minutes to the pasta timer. 15 minutes left.");
      expect(leftOn(mgr, second?.id)).toBe(15 * MINUTE);
      expect(leftOn(mgr, first?.id)).toBe(5 * MINUTE);
      expect(leftOn(mgr, tea?.id)).toBe(20 * MINUTE);
    });

    it("ordinals count only the timers she named", async () => {
      {
        const { mgr, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        await say("set a 30 minute timer for eggs");
        const [pasta, tea, eggs] = mgr.listActive();
        expect(expectMatched(await say("add 5 minutes to the timer")).reply).toBe(WHICH_OF_THREE);
        const done = expectMatched(await say("the second one"));
        expect(done.reply).toBe("Added 5 minutes to the tea timer. 25 minutes left.");
        expect(done.timer?.id).toBe(tea?.id);
        expect(leftOn(mgr, pasta?.id)).toBe(10 * MINUTE);
        expect(leftOn(mgr, eggs?.id)).toBe(30 * MINUTE);
      }
      {
        // She named two: there is no third one, and the question is dropped.
        const { mgr, followUps, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        expect(expectMatched(await say("cancel the timer")).reply).toBe(
          "2 timers are running: pasta and tea. Which one do you mean?",
        );
        const before = mgr.listActive();
        expect((await say("the third one")).matched).toBe(false);
        expect(followUps.question()).toBeNull();
        expect((await say("pasta")).matched).toBe(false);
        expect(mgr.listActive()).toEqual(before);
      }
      {
        // Six running: she names four and "2 more", so the last one she named is not the last.
        const { mgr, followUps, say } = await editRig();
        const labels = ["pasta", "tea", "eggs", "rice", "beans", "soup"];
        for (const [i, label] of labels.entries()) {
          await say(`set a ${i + 1} minute timer for ${label}`);
        }
        expect(expectMatched(await say("cancel the timer")).reply).toBe(
          "6 timers are running: pasta, tea, eggs, rice and 2 more. Which one do you mean?",
        );
        expect(followUps.question()).toMatchObject({ spokenCount: 4 });
        const before = mgr.listActive();
        expect((await say("the last one")).matched).toBe(false);
        expect(followUps.question()).toBeNull();
        expect(mgr.listActive()).toEqual(before);
        // The fourth one she named still binds.
        await say("cancel the timer");
        expect(expectMatched(await say("the fourth one")).reply).toBe("Cancelled the rice timer.");
        expect(mgr.listActive().map((t) => t.label)).toEqual([
          "pasta",
          "tea",
          "eggs",
          "beans",
          "soup",
        ]);
      }
    });

    it("both or all of them only for cancel", async () => {
      {
        // Only her candidates: tea was not one of them.
        const { mgr, followUps, say } = await editRig();
        await say("set a 5 minute timer for pasta");
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        const tea = named(mgr, "tea");
        expectMatched(await say("cancel the pasta timer"));
        expect(followUps.question()).toMatchObject({ command: { kind: "cancel" }, spokenCount: 2 });
        const both = expectMatched(await say("both"));
        expect(both.ok).toBe(true);
        expect(both.reply).toBe("Cancelled 2 timers.");
        expect(mgr.listActive()).toEqual([tea]);
        expect(followUps.isLive()).toBe(false);
      }
      {
        // Each candidate still running: eggs fired before he answered.
        const { mgr, clock, say } = await editRig();
        await say("set a 30 second timer for eggs");
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        const [, pasta, tea] = mgr.listActive();
        expect(expectMatched(await say("cancel the timer")).reply).toBe(
          "3 timers are running: eggs, pasta and tea. Which one do you mean?",
        );
        clock.now += 31_000;
        const all = expectMatched(await say("all of them"));
        expect(all.reply).toBe("Cancelled 2 timers.");
        expect(all.cancelledTimers?.map((t) => t.id)).toEqual([pasta?.id, tea?.id]);
        expect(mgr.listActive()).toEqual([]);
      }
      {
        // Asked about adding time, "both" is no answer: nothing changes, and the question goes.
        const { mgr, followUps, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("add 5 minutes to the timer"));
        const before = mgr.listActive();
        expect((await say("both")).matched).toBe(false);
        expect(mgr.listActive()).toEqual(before);
        expect(followUps.question()).toBeNull();
      }
    });

    it("neither leaves them", async () => {
      const noThanks = [
        "neither",
        "none of them",
        "leave them",
        "leave it",
        // A leading "no" or "nah" is how it is most often said.
        "no, leave them",
        "No, leave them.",
        "no, neither",
        "nah, leave them",
      ];
      for (const words of noThanks) {
        const { mgr, followUps, say } = await editRig();
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("cancel the timer"));
        const before = mgr.listActive();
        const left = expectMatched(await say(words));
        expect(left.ok, words).toBe(true);
        expect(left.reply, words).toBe("Okay, I left them as they are.");
        expect(mgr.listActive(), words).toEqual(before);
        expect(followUps.isLive(), words).toBe(false);
      }
      for (const words of noThanks) {
        const { followUps, cancelBuild, cancelOrder, say } = watchScene();
        expect(expectMatched(await say("stop watching")).reply).toBe(WHICH_WATCH);
        const still = expectMatched(await say(words));
        expect(still.ok, words).toBe(true);
        expect(still.reply, words).toBe("Okay, I'm still watching them.");
        expect(cancelBuild, words).not.toHaveBeenCalled();
        expect(cancelOrder, words).not.toHaveBeenCalled();
        expect(followUps.isLive(), words).toBe(false);
      }
    });

    it("never mind stays a stop", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      expectMatched(await say("cancel the timer"));
      expect(followUps.question()).not.toBeNull();
      const before = mgr.listActive();
      expect(parseFastVoiceCommand("never mind")).toEqual({ kind: "stop" });
      expect(expectMatched(await say("never mind")).commandKind).toBe("stop");
      expect(followUps.isLive()).toBe(false);
      expect(mgr.listActive()).toEqual(before);
      expect((await say("pasta")).matched).toBe(false);
      expect(mgr.listActive()).toEqual(before);
    });

    it("a candidate that fired is not running any more", async () => {
      for (const answer of ["the pasta one", "the first one"]) {
        const { mgr, clock, followUps, say } = await editRig();
        await say("set a 30 second timer for pasta");
        await say("set a 10 minute timer for tea");
        await say("set a 20 minute timer for eggs");
        expect(expectMatched(await say("add 5 minutes to the timer")).reply).toBe(WHICH_OF_THREE);
        clock.now += 31_000;
        const others = mgr.listActive();
        expect(others.map((t) => t.label)).toEqual(["tea", "eggs"]);
        const res = expectMatched(await say(answer));
        expect(res.ok, answer).toBe(false);
        expect(res.reply, answer).toBe("The pasta timer isn't running any more.");
        // Nothing else is tried: tea and eggs are as they were, and the question is gone.
        expect(mgr.listActive(), answer).toEqual(others);
        expect(followUps.isLive(), answer).toBe(false);
        expect((await say("tea")).matched, answer).toBe(false);
        expect(mgr.listActive(), answer).toEqual(others);
      }
      {
        // "pasta" fitted two, and one has fired: he may have meant that one, so nothing is guessed,
        // and the other pasta timer still runs, so the reply does not say the pasta timer stopped.
        const { mgr, clock, followUps, say } = await editRig();
        await say("set a 30 second timer for pasta");
        await say("set a 10 minute timer for pasta");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("add 5 minutes to the timer"));
        clock.now += 31_000;
        const others = mgr.listActive();
        expect(others.map((t) => t.label)).toEqual(["pasta", "tea"]);
        const res = expectMatched(await say("pasta"));
        expect(res.ok).toBe(false);
        expect(res.reply).toBe(
          "One of the pasta timers isn't running any more, so I left them as they are.",
        );
        expect(mgr.listActive()).toEqual(others);
        expect(followUps.isLive()).toBe(false);
      }
      {
        // "pasta" fitted two with different names, and the spicy pasta one has fired. She names
        // them as he did: "the spicy pasta timers" is not what he said, and is no pair at all.
        const { mgr, clock, followUps, say } = await editRig();
        await say("set a 30 second timer for spicy pasta");
        await say("set a 10 minute timer for pasta sauce");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("add 5 minutes to the timer"));
        clock.now += 31_000;
        const others = mgr.listActive();
        expect(others.map((t) => t.label)).toEqual(["pasta sauce", "tea"]);
        const res = expectMatched(await say("pasta"));
        expect(res.ok).toBe(false);
        expect(res.reply).toBe(
          "One of the pasta timers isn't running any more, so I left them as they are.",
        );
        expect(mgr.listActive()).toEqual(others);
        expect(followUps.isLive()).toBe(false);
      }
      {
        // Two timers with no name fitted "the timer", and one has fired: "the timers", never
        // "the timer timers".
        const { mgr, clock, followUps, say } = await editRig();
        await say("set a 30 second timer");
        await say("set a 10 minute timer");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("add 5 minutes to the timer"));
        clock.now += 31_000;
        const others = mgr.listActive();
        expect(others.map((t) => t.label)).toEqual(["timer", "tea"]);
        const res = expectMatched(await say("the timer"));
        expect(res.ok).toBe(false);
        expect(res.reply).toBe(
          "One of the timers isn't running any more, so I left them as they are.",
        );
        expect(mgr.listActive()).toEqual(others);
        expect(followUps.isLive()).toBe(false);
      }
      {
        // Both pasta timers fired: then neither is running, and that is what she says.
        const { mgr, clock, followUps, say } = await editRig();
        await say("set a 30 second timer for pasta");
        await say("set a 40 second timer for pasta");
        await say("set a 20 minute timer for tea");
        expectMatched(await say("cancel the timer"));
        clock.now += 41_000;
        const others = mgr.listActive();
        const res = expectMatched(await say("pasta"));
        expect(res.ok).toBe(false);
        expect(res.reply).toBe("The pasta timer isn't running any more.");
        expect(mgr.listActive()).toEqual(others);
        expect(followUps.isLive()).toBe(false);
      }
      // The same for a watch that ended before he answered.
      const { builds, cancelBuild, cancelOrder, followUps, say } = watchScene();
      expect(expectMatched(await say("stop watching")).reply).toBe(WHICH_WATCH);
      const orbit = builds.find((b) => b.id === "w-orbit");
      if (orbit) orbit.status = "ended";
      const gone = expectMatched(await say("the first one"));
      expect(gone.ok).toBe(false);
      expect(gone.reply).toBe("I'm no longer watching the Orbit build.");
      expect(cancelBuild).not.toHaveBeenCalled();
      expect(cancelOrder).not.toHaveBeenCalled();
      expect(followUps.isLive()).toBe(false);
    });

    it("her question echoed back binds nothing", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      await say("set a 30 minute timer for eggs");
      const asked = expectMatched(await say("add 5 minutes to the timer"));
      expect(asked.reply).toBe(WHICH_OF_THREE);
      const before = mgr.listActive();
      expect(followUps.read(asked.reply, mgr)).toBeNull();
      expect((await say(asked.reply)).matched).toBe(false);
      expect(mgr.listActive()).toEqual(before);
      // Her watch question, echoed while it is open, binds nothing either.
      const watch = watchScene();
      const which = expectMatched(await watch.say("stop watching"));
      expect(which.reply).toBe(WHICH_WATCH);
      expect(watch.followUps.read(which.reply, null)).toBeNull();
      expect((await watch.say(which.reply)).matched).toBe(false);
      expect(watch.cancelBuild).not.toHaveBeenCalled();
      expect(watch.cancelOrder).not.toHaveBeenCalled();
    });

    it("anything else drops the question and goes on", async () => {
      const { mgr, followUps, say } = await editRig();
      await say("set a 10 minute timer for pasta");
      await say("set a 20 minute timer for tea");
      expectMatched(await say("add 5 minutes to the timer"));
      // A dry run changes nothing, so it does not drop the question either.
      expect((await say("what time is it", { dryRun: true })).matched).toBe(false);
      expect(followUps.question()).not.toBeNull();
      expect((await say("what time is it")).matched).toBe(false);
      expect(followUps.isLive()).toBe(false);
      const before = mgr.listActive();
      expect((await say("pasta")).matched).toBe(false);
      expect(mgr.listActive()).toEqual(before);
      // A command said in full runs as it does today, and takes the question's place.
      expectMatched(await say("add 5 minutes to the timer"));
      const rice = expectMatched(await say("set a 10 minute timer for rice"));
      expect(rice.reply).toBe("Timer set for 10 minutes for rice.");
      expect(followUps.binding()?.timerId).toBe(rice.timer?.id);
    });

    it("the watch question finishes by id", async () => {
      const { followUps, cancelBuild, cancelOrder, say } = watchScene();
      const asked = expectMatched(await say("stop watching"));
      expect(asked.reply).toBe(WHICH_WATCH);
      expect(asked.watchCandidates).toEqual([
        { id: "w-orbit", name: "Orbit", type: "build" },
        { id: "w-nova", name: "Nova", type: "build" },
        { id: "o-disk", name: "disk space", type: "order" },
      ]);
      expect(followUps.question()).toMatchObject({ kind: "watch", spokenCount: 3 });
      const done = expectMatched(await say("the second one"));
      expect(done.ok).toBe(true);
      expect(done.reply).toBe("Stopped watching the Nova build.");
      expect(cancelBuild).toHaveBeenCalledTimes(1);
      expect(cancelBuild).toHaveBeenCalledWith("w-nova");
      expect(cancelOrder).not.toHaveBeenCalled();
      expect(followUps.isLive()).toBe(false);
      // A label finishes on a standing order by its id too.
      expect(expectMatched(await say("stop watching")).reply).toBe(
        "Which one: Orbit or disk space?",
      );
      expect(expectMatched(await say("the disk space one")).reply).toBe(
        "Stopped keeping watch on disk space.",
      );
      expect(cancelOrder).toHaveBeenCalledWith("o-disk");
      expect(cancelBuild).toHaveBeenCalledTimes(1);
    });
  });
});

describe("fast voice: what she is watching, and stopping a watch", () => {
  type WatchCtx = NonNullable<Parameters<typeof tryHandleFastVoiceCommand>[1]>;
  type WatchStub = NonNullable<WatchCtx["buildWatch"]>;
  type OrdersStub = NonNullable<WatchCtx["standingOrders"]>;

  function summary(id: string, projectName: string, status: "watching" | "ended" = "watching") {
    return {
      id,
      projectName,
      branch: "main",
      status,
      endsAt: "2026-12-12T18:00:00.000Z",
      promise: "p",
    };
  }

  function stubWatch(names: string[]) {
    const cancel = vi.fn(async (idOrName: string) => {
      const wanted = idOrName.trim().toLowerCase();
      const matches = names.filter((n) => wanted === "" || n.toLowerCase() === wanted);
      const [only] = matches;
      if (matches.length === 1 && only) {
        return { ok: true as const, commitment: { subject: { projectName: only } } };
      }
      return {
        ok: false as const,
        reason: matches.length > 1 ? ("ambiguous" as const) : ("none" as const),
        names: matches.length > 1 ? matches : names,
      };
    });
    const watch = {
      list: () => names.map((n, i) => summary(`w${i}`, n)),
      describe: () =>
        names.length === 0
          ? "I'm not watching any builds."
          : names.map((n) => `I'm watching the ${n} build on main until 18:00.`).join(" "),
      cancel,
    };
    return { watch: watch as unknown as WatchStub, cancel };
  }

  function stubOrders(titles: string[]) {
    const cancel = vi.fn((id: string) => Promise.resolve(id !== ""));
    const orders = {
      list: () => titles.map((title, i) => ({ id: `o${i}`, title })),
      cancel,
    };
    return { orders: orders as unknown as OrdersStub, cancel };
  }

  async function say(
    utterance: string,
    ctx: Parameters<typeof tryHandleFastVoiceCommand>[1],
  ): Promise<{ reply: string; ok: boolean }> {
    const res = await tryHandleFastVoiceCommand(utterance, ctx);
    if (!res.matched) throw new Error(`expected "${utterance}" to match`);
    expect(res.commandKind).toBe("watch");
    return { reply: res.reply, ok: res.ok };
  }

  /** Left to the brain: she may mean the screen she's keeping an eye on, or nothing of hers. */
  async function leftToTheBrain(
    utterance: string,
    ctx: Parameters<typeof tryHandleFastVoiceCommand>[1],
  ): Promise<void> {
    const frames: unknown[] = [];
    const spoken: string[] = [];
    const res = await tryHandleFastVoiceCommand(utterance, {
      ...ctx,
      onAudioFrame: (frame) => frames.push(frame),
      speakShortPhrase: (reply) => {
        spoken.push(reply);
      },
    });
    expect(res, utterance).toEqual({ matched: false });
    expect(frames).toEqual([]);
    expect(spoken).toEqual([]);
  }

  it("parses every phrase, and leaves nearby phrases alone", () => {
    for (const phrase of [
      "what are you watching",
      "what are you watching?",
      "what are you keeping an eye on",
      "are you watching anything",
    ]) {
      expect(parseFastVoiceCommand(phrase), phrase).toEqual({ kind: "watch", subcommand: "list" });
    }
    const cancels: [string, string | null][] = [
      ["stop watching", null],
      ["stop watching the orbit build", "orbit"],
      ["stop watching orbit", "orbit"],
      ["you can stop watching the build", null],
      ["Stop watching the Orbit project.", "Orbit"],
    ];
    for (const [phrase, target] of cancels) {
      expect(parseFastVoiceCommand(phrase), phrase).toEqual({
        kind: "watch",
        subcommand: "cancel",
        target,
      });
    }
    expect(parseFastVoiceCommand("stop")).toEqual({ kind: "stop" });
    expect(parseFastVoiceCommand("stop the timer")?.kind).toBe("timer");
    expect(parseFastVoiceCommand("watch out")).toBeNull();
    expect(parseFastVoiceCommand("open watch")?.kind).toBe("app_launch");
  });

  it("classifies both as daemon-owned and refused on a locked screen", () => {
    expect(classifyVoiceCommandOwnership({ kind: "watch", subcommand: "list" })).toEqual({
      owner: "daemon_service",
      mutating: false,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: "watch.list",
    });
    expect(
      classifyVoiceCommandOwnership({ kind: "watch", subcommand: "cancel", target: null }),
    ).toEqual({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: "watch.cancel",
    });
  });

  it("lists build watches and standing orders", async () => {
    const { watch } = stubWatch(["Orbit"]);
    const { orders } = stubOrders(["the nightly backup", "disk space"]);
    expect((await say("what are you watching", { buildWatch: watch })).reply).toBe(
      "I'm watching the Orbit build on main until 18:00.",
    );
    expect(
      (await say("what are you watching?", { buildWatch: watch, standingOrders: orders })).reply,
    ).toBe(
      "I'm watching the Orbit build on main until 18:00. I'm also keeping watch on: the nightly backup, disk space.",
    );
    const none = stubWatch([]).watch;
    expect(
      (await say("what are you watching", { buildWatch: none, standingOrders: orders })).reply,
    ).toBe("I'm keeping watch on: the nightly backup, disk space.");
    // She may still be keeping an eye on the screen: only builds and orders are named.
    expect((await say("are you watching anything", { buildWatch: none })).reply).toBe(
      "I'm not watching any builds or standing orders.",
    );
  });

  it("cannot check without a supervisor", async () => {
    for (const phrase of ["what are you watching", "stop watching"]) {
      expect(await say(phrase, { buildWatch: null })).toEqual({
        reply: "I can't check that right now.",
        ok: false,
      });
    }
  });

  it("stops a named or the only build watch", async () => {
    const { watch, cancel } = stubWatch(["Orbit", "Nova"]);
    expect((await say("stop watching the orbit build", { buildWatch: watch })).reply).toBe(
      "Stopped watching the Orbit build.",
    );
    expect(cancel).toHaveBeenCalledWith("orbit");
    const solo = stubWatch(["Orbit"]);
    expect((await say("stop watching", { buildWatch: solo.watch })).reply).toBe(
      "Stopped watching the Orbit build.",
    );
    expect(solo.cancel).toHaveBeenCalledTimes(1);
  });

  it("falls back to a standing order by title, then by a whole word in the title", async () => {
    const { watch } = stubWatch(["Orbit"]);
    const { orders, cancel } = stubOrders(["Disk Space", "the nightly backup"]);
    const ctx = { buildWatch: watch, standingOrders: orders };
    expect((await say("stop watching disk space", ctx)).reply).toBe(
      "Stopped keeping watch on Disk Space.",
    );
    expect(cancel).toHaveBeenLastCalledWith("o0");
    expect((await say("stop watching the backup", ctx)).reply).toBe(
      "Stopped keeping watch on the nightly backup.",
    );
    expect(cancel).toHaveBeenLastCalledWith("o1");
    // A fragment of a word is not a match.
    const before = cancel.mock.calls.length;
    await leftToTheBrain("stop watching back", ctx);
    expect(cancel).toHaveBeenCalledTimes(before);
  });

  it("leaves a name that fits no watch to the brain", async () => {
    const { watch, cancel } = stubWatch(["Orbit"]);
    const { orders, cancel: cancelOrder } = stubOrders(["disk space"]);
    const ctx = { buildWatch: watch, standingOrders: orders };
    for (const phrase of ["stop watching Zephyr", "stop watching me", "stop watching the screen"]) {
      await leftToTheBrain(phrase, ctx);
    }
    expect(cancelOrder).not.toHaveBeenCalled();
    // The supervisor was asked about the name and found none: nothing was stopped.
    expect(cancel.mock.calls.map(([name]) => name)).toEqual(["Zephyr", "me", "screen"]);
  });

  it("with no name, counts builds and orders together", async () => {
    // Nothing of hers to stop: it may be the screen, so the brain has it.
    const empty = stubWatch([]);
    await leftToTheBrain("stop watching", { buildWatch: empty.watch });

    const onlyOrder = stubOrders(["disk space"]);
    expect(
      (await say("stop watching", { buildWatch: empty.watch, standingOrders: onlyOrder.orders }))
        .reply,
    ).toBe("Stopped keeping watch on disk space.");
    expect(onlyOrder.cancel).toHaveBeenCalledWith("o0");

    const two = stubWatch(["Orbit", "Nova"]);
    const orders = stubOrders(["disk space"]);
    expect(
      (await say("stop watching", { buildWatch: two.watch, standingOrders: orders.orders })).reply,
    ).toBe("Which one: Orbit, Nova or disk space?");
    const pair = stubWatch(["Orbit", "Nova"]);
    expect((await say("stop watching", { buildWatch: pair.watch })).reply).toBe(
      "Which one: Orbit or Nova?",
    );
    for (const spy of [two.cancel, orders.cancel, pair.cancel]) expect(spy).not.toHaveBeenCalled();

    const oneAndOne = stubWatch(["Orbit"]);
    expect(
      (await say("stop watching", { buildWatch: oneAndOne.watch, standingOrders: orders.orders }))
        .reply,
    ).toBe("Which one: Orbit or disk space?");
  });

  it("refuses both on a locked screen, changing nothing", async () => {
    const { watch, cancel } = stubWatch(["Orbit"]);
    const { orders, cancel: cancelOrder } = stubOrders(["disk space"]);
    const ctx = { buildWatch: watch, standingOrders: orders, isScreenLocked: () => true };
    for (const phrase of ["what are you watching", "stop watching orbit"]) {
      const res = await say(phrase, ctx);
      expect(res.ok).toBe(false);
      expect(res.reply).toMatch(/^Cannot (?:read out what I'm watching|stop a watch) while/);
      expect(res.reply).not.toContain("Orbit");
    }
    expect(cancel).not.toHaveBeenCalled();
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it("from the paired phone, both still work on a locked screen", async () => {
    const { watch, cancel } = stubWatch(["Orbit"]);
    const { orders } = stubOrders([]);
    const ctx = {
      buildWatch: watch,
      standingOrders: orders,
      isScreenLocked: () => true,
      source: "phone" as const,
    };
    const listed = await say("what are you watching", ctx);
    expect(listed).toEqual({
      reply: "I'm watching the Orbit build on main until 18:00.",
      ok: true,
    });
    const stopped = await say("stop watching orbit", ctx);
    expect(stopped).toEqual({ reply: "Stopped watching the Orbit build.", ok: true });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("a dry run gives the same replies and cancels nothing", async () => {
    const { watch, cancel } = stubWatch(["Orbit", "Nova"]);
    const { orders, cancel: cancelOrder } = stubOrders(["disk space"]);
    const ctx = { buildWatch: watch, standingOrders: orders, dryRun: true };
    expect((await say("stop watching orbit", ctx)).reply).toBe("Stopped watching the Orbit build.");
    expect((await say("stop watching disk space", ctx)).reply).toBe(
      "Stopped keeping watch on disk space.",
    );
    expect((await say("stop watching", ctx)).reply).toBe("Which one: Orbit, Nova or disk space?");
    await leftToTheBrain("stop watching nothing", ctx);
    expect(cancel).not.toHaveBeenCalled();
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it("the daemon answers 'what are you watching' without the brain", async () => {
    const root = await tempDir("astra-daemon-watch-voice-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "watch-voice-test-passphrase",
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const res = await daemon.handleFastVoiceUtterance("what are you watching", {
      source: "desktop",
    });
    if (!res.matched) throw new Error("expected a watch match");
    expect(res.reply).toBe("I'm not watching any builds or standing orders.");
  });
});

describe("fast voice commands on a locked screen", () => {
  /** Everything a fast command could touch, as stand-ins that record what was asked of them. */
  async function lockedScene(locked: { value: boolean }) {
    const dir = await tempDir("astra-voice-locked-");
    const timers = new FastVoiceTimerManager({ file: join(dir, "voice-timers.json") });
    await timers.start();
    cleanups.push(async () => timers.stop());
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });
    const effects: string[] = [];
    const spoken: string[] = [];
    const frames: FastVoiceAudioFrame[] = [];
    const undoSpy = vi.spyOn(inbox, "undoActiveTask");
    const statusSpy = vi.spyOn(inbox, "whereWereWe");
    const ctx = {
      isScreenLocked: () => locked.value,
      timers,
      missionInbox: inbox,
      listApps: async () => {
        effects.push("listApps");
        return [...TEST_APPS];
      },
      openApp: async (id: string) => {
        effects.push(`openApp:${id}`);
        return TEST_APPS.find((a) => a.id === id) as DesktopApp;
      },
      checkAppPermission: () => ({ decision: "allow" as const }),
      setMuted: (muted: boolean, target: "mic" | "voice" | "all") => {
        effects.push(`setMuted:${String(muted)}:${target}`);
      },
      setHandsOff: (enabled: boolean) => {
        effects.push(`setHandsOff:${String(enabled)}`);
      },
      stopSpeaking: () => {
        effects.push("stopSpeaking");
      },
      speakShortPhrase: (text: string) => {
        spoken.push(text);
      },
      onAudioFrame: (frame: FastVoiceAudioFrame) => frames.push(frame),
    };
    return { timers, effects, spoken, frames, undoSpy, statusSpy, ctx };
  }

  /** Commands the lock screen forbids, one per kind and variant the executor runs. */
  const FORBIDDEN_WHEN_LOCKED = [
    "set a 5 minute timer for tea",
    "cancel timer",
    "how much time left",
    "add 5 minutes to my timer",
    "undo that",
    "task status",
    "where were we?",
    "open VS Code",
    "unmute voice",
    "unmute",
    "resume hands",
  ];

  it("refuses, aloud and with no side effect, every command the lock screen forbids", async () => {
    const scene = await lockedScene({ value: true });
    for (const utterance of FORBIDDEN_WHEN_LOCKED) {
      const parsed = parseFastVoiceCommand(utterance);
      expect(parsed, utterance).not.toBeNull();
      if (!parsed) continue;
      expect(classifyVoiceCommandOwnership(parsed).allowedWhenScreenLocked, utterance).toBe(false);

      scene.spoken.length = 0;
      const framesBefore = scene.frames.length;
      const res = expectMatched(await tryHandleFastVoiceCommand(utterance, scene.ctx));
      expect(res.ok, utterance).toBe(false);
      expect(res.commandKind, utterance).toBe(parsed.kind);
      expect(res.reply, utterance).toMatch(/^Cannot .+ while the screen is locked\.$/);
      expect(res.earcon, utterance).toBe("stopped");
      // Said, not dropped: the refusal is spoken and a cue sounds.
      expect(scene.spoken, utterance).toEqual([res.reply]);
      expect(scene.frames.length, utterance).toBe(framesBefore + 1);
    }
    expect(scene.effects).toEqual([]);
    expect(scene.timers.listActive()).toEqual([]);
    expect(scene.undoSpy).not.toHaveBeenCalled();
    expect(scene.statusSpy).not.toHaveBeenCalled();
  });

  it("still runs what the lock screen allows: mute, stop and hands off", async () => {
    const scene = await lockedScene({ value: true });
    for (const utterance of ["mute voice", "stop", "hands off"]) {
      const parsed = parseFastVoiceCommand(utterance);
      if (!parsed) throw new Error(`expected "${utterance}" to parse`);
      expect(classifyVoiceCommandOwnership(parsed).allowedWhenScreenLocked, utterance).toBe(true);
      const res = expectMatched(await tryHandleFastVoiceCommand(utterance, scene.ctx));
      expect(res.reply, utterance).not.toMatch(/screen is locked/);
    }
    expect(scene.effects).toEqual(["setMuted:true:voice", "stopSpeaking", "setHandsOff:true"]);
  });

  it("runs the same commands normally once the screen is unlocked, reading the lock per command", async () => {
    const locked = { value: true };
    const scene = await lockedScene(locked);
    const refused = expectMatched(
      await tryHandleFastVoiceCommand("set a 5 minute timer for tea", scene.ctx),
    );
    expect(refused.ok).toBe(false);
    expect(scene.timers.listActive()).toEqual([]);

    locked.value = false;
    const timer = expectMatched(
      await tryHandleFastVoiceCommand("set a 5 minute timer for tea", scene.ctx),
    );
    expect(timer.ok).toBe(true);
    expect(scene.timers.listActive().map((t) => t.label)).toEqual(["tea"]);

    const launch = expectMatched(await tryHandleFastVoiceCommand("open VS Code", scene.ctx));
    expect(launch.ok).toBe(true);
    const unmute = expectMatched(await tryHandleFastVoiceCommand("unmute voice", scene.ctx));
    expect(unmute.ok).toBe(true);
    const resume = expectMatched(await tryHandleFastVoiceCommand("resume hands", scene.ctx));
    expect(resume.ok).toBe(true);
    expect(scene.effects).toEqual([
      "listApps",
      "openApp:code",
      "setMuted:false:voice",
      "setHandsOff:false",
    ]);
  });

  it("lets a paired phone keep working while the PC is locked, except turning hands-off off", async () => {
    const scene = await lockedScene({ value: true });
    const phone = { ...scene.ctx, source: "phone" as const };
    for (const utterance of [
      "set a 5 minute timer for tea",
      "how much time left",
      "where were we?",
      "open VS Code",
      "unmute voice",
    ]) {
      const res = expectMatched(await tryHandleFastVoiceCommand(utterance, phone));
      expect(res.ok, utterance).toBe(true);
      expect(res.reply, utterance).not.toMatch(/screen is locked/);
    }
    expect(scene.timers.listActive().map((t) => t.label)).toEqual(["tea"]);
    expect(scene.statusSpy).toHaveBeenCalled();
    expect(scene.effects).toEqual(["listApps", "openApp:code", "setMuted:false:voice"]);

    const resume = expectMatched(await tryHandleFastVoiceCommand("resume hands", phone));
    expect(resume.ok).toBe(false);
    expect(resume.reply).toBe("Cannot disable hands-off mode while the screen is locked.");
    expect(scene.effects).not.toContain("setHandsOff:false");

    // Any other source is the PC's own, and stays locked out.
    for (const source of ["voice", "desktop", "cli", "mission"] as const) {
      const res = expectMatched(
        await tryHandleFastVoiceCommand("how much time left", { ...scene.ctx, source }),
      );
      expect(res.ok, source).toBe(false);
      expect(res.reply, source).toBe("Cannot use timers while the screen is locked.");
    }
  });

  it("previews the refusal in dry-run instead of previewing the command", async () => {
    const scene = await lockedScene({ value: true });
    for (const utterance of ["set a 5 minute timer for tea", "open VS Code", "resume hands"]) {
      const res = expectMatched(
        await tryHandleFastVoiceCommand(utterance, { ...scene.ctx, dryRun: true }),
      );
      expect(res.ok, utterance).toBe(false);
      expect(res.dryRun, utterance).toBe(true);
      expect(res.reply, utterance).toMatch(
        /^\[Dry-run preview\] Would refuse .+ while the screen is locked\.$/,
      );
    }
    expect(scene.effects).toEqual([]);
    expect(scene.timers.listActive()).toEqual([]);
  });

  it("enforces the lock on the daemon's PC routes and leaves the phone working", async () => {
    const dataDir = await tempDir("astra-daemon-locked-voice-");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const screenLock = daemon.getRegisteredRpcHandler("screenLock.set");
    const fastCommand = daemon.getRegisteredRpcHandler("voice.fastCommand");
    if (!screenLock || !fastCommand) {
      throw new Error("Expected the screenLock.set and voice.fastCommand RPC handlers");
    }
    const rpc = { emitEvent: () => undefined };

    await screenLock({ locked: true }, rpc);
    const viaRpc = (await fastCommand({ utterance: "set a 2 minute timer for tea" }, rpc)) as {
      matched: boolean;
      ok?: boolean;
      reply?: string;
    };
    expect(viaRpc.matched).toBe(true);
    expect(viaRpc.ok).toBe(false);
    expect(viaRpc.reply).toMatch(/while the screen is locked/);

    const chatEvents: { event: string; params: unknown }[] = [];
    const viaChat = await daemon.sendChat(
      { text: "set a 2 minute timer for tea", spoken: true },
      (event, params) => chatEvents.push({ event, params }),
    );
    expect(viaChat.reply).toMatch(/while the screen is locked/);
    expect(chatEvents).toContainEqual({ event: "text", params: { delta: viaChat.reply } });
    expect(daemon.getFastVoiceTimers()?.listActive()).toEqual([]);

    // A paired phone, and an away turn sent on its behalf, still work while the PC is locked...
    const viaPhone = expectMatched(
      await daemon.handleFastVoiceUtterance("set a 2 minute timer for coffee", {
        source: "phone",
        deviceName: "Test phone",
      }),
    );
    expect(viaPhone.ok).toBe(true);
    expect(
      daemon
        .getFastVoiceTimers()
        ?.listActive()
        .map((t) => t.label),
    ).toEqual(["coffee"]);
    const viaAway = await daemon.sendChat({ text: "how much time left", spoken: true, away: true });
    expect(viaAway.reply).not.toMatch(/screen is locked/);
    expect(viaAway.reply).toMatch(/coffee/);
    // ...but may not turn hands-off mode off.
    const phoneResume = expectMatched(
      await daemon.handleFastVoiceUtterance("resume hands", { source: "phone" }),
    );
    expect(phoneResume.ok).toBe(false);
    expect(phoneResume.reply).toBe("Cannot disable hands-off mode while the screen is locked.");

    // Muting is allowed while locked; unmuting is not.
    expect(expectMatched(await daemon.handleFastVoiceUtterance("mute mic")).ok).toBe(true);
    const unmute = expectMatched(await daemon.handleFastVoiceUtterance("unmute mic"));
    expect(unmute.ok).toBe(false);
    expect(daemon.getVoiceMuteState().mic).toBe(true);

    await screenLock({ locked: false }, rpc);
    const unlocked = (await fastCommand({ utterance: "set a 2 minute timer for tea" }, rpc)) as {
      ok?: boolean;
    };
    expect(unlocked.ok).toBe(true);
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(2);
    expect(expectMatched(await daemon.handleFastVoiceUtterance("unmute mic")).ok).toBe(true);
    expect(daemon.getVoiceMuteState().mic).toBe(false);
  });
});

describe("fast voice: his marks (these two)", () => {
  function stubMarks(fail = false): { marks: FastVoiceMarks; asked: string[] } {
    const asked: string[] = [];
    const answer = async (line: string): Promise<string> => {
      asked.push(line);
      if (fail) throw new Error("the daemon is gone");
      return line;
    };
    return {
      asked,
      marks: {
        capture: async (label) => {
          await answer(`capture ${label ?? "next"}`);
        },
        forget: (which) => answer(`forget ${which}`),
        reanchor: (which) => answer(`reanchor ${which}`),
      },
    };
  }

  it("parses every phrase, and leaves nearby phrases alone", () => {
    const parsed: [string, unknown][] = [
      ["mark this", { kind: "mark_selection", label: null }],
      ["Mark that.", { kind: "mark_selection", label: null }],
      ["please mark this", { kind: "mark_selection", label: null }],
      ["Mark this as A.", { kind: "mark_selection", label: "A" }],
      ["mark that as b", { kind: "mark_selection", label: "B" }],
      ["forget A", { kind: "forget_marks", which: "A" }],
      ["Forget b.", { kind: "forget_marks", which: "B" }],
      ["clear both", { kind: "forget_marks", which: "both" }],
      ["Clear these two.", { kind: "forget_marks", which: "both" }],
      ["re-anchor A", { kind: "reanchor_marks", which: "A" }],
      ["reanchor B", { kind: "reanchor_marks", which: "B" }],
      ["Re-anchor both.", { kind: "reanchor_marks", which: "both" }],
    ];
    for (const [phrase, want] of parsed)
      expect(parseFastVoiceCommand(phrase), phrase).toEqual(want);
    for (const phrase of [
      "yes",
      "mark",
      "mark my words",
      "mark this as C",
      "mark this file as done",
      "forget it",
      "forget about it",
      "forget both",
      "clear",
      "anchor A",
      "re-anchor",
      "remember this",
    ]) {
      expect(parseFastVoiceCommand(phrase), phrase).toBeNull();
    }
    expect(parseFastVoiceCommand("clear the timer")?.kind).toBe("timer");
  });

  it("forgetting acts on a locked screen and over her read-out; marking and re-anchoring do not", () => {
    for (const cmd of [
      { kind: "mark_selection", label: null },
      { kind: "reanchor_marks", which: "A" },
    ] as const) {
      expect(classifyVoiceCommandOwnership(cmd)).toMatchObject({
        owner: "daemon_service",
        mutating: true,
        requiresDesktopLocalHook: true,
        allowedWhenScreenLocked: false,
      });
      expect(actsOverReadOut(cmd)).toBe(false);
    }
    const forget = { kind: "forget_marks", which: "both" } as const;
    expect(classifyVoiceCommandOwnership(forget)).toEqual({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
      canonicalCommand: "marks.forget",
    });
    expect(actsOverReadOut(forget)).toBe(true);
  });

  it("runs each through the desktop's marks; a capture's line is not said here", async () => {
    const { marks, asked } = stubMarks();
    const spoken: string[] = [];
    const ctx = { marks, speakShortPhrase: (text: string) => void spoken.push(text) };
    const captured = expectMatched(await tryHandleFastVoiceCommand("mark this as B", ctx));
    expect(captured).toMatchObject({ ok: true, reply: "", commandKind: "mark_selection" });
    expect(captured.earcon).toBe("confirm");
    expect(expectMatched(await tryHandleFastVoiceCommand("forget A", ctx)).reply).toBe("forget A");
    expect(expectMatched(await tryHandleFastVoiceCommand("re-anchor both", ctx)).reply).toBe(
      "reanchor both",
    );
    expect(asked).toEqual(["capture B", "forget A", "reanchor both"]);
    expect(spoken).toEqual(["forget A", "reanchor both"]);
  });

  it("refuses where his marks are not, and says so when they cannot be reached", async () => {
    for (const phrase of ["mark this", "forget A", "re-anchor A"]) {
      expect(expectMatched(await tryHandleFastVoiceCommand(phrase, {}))).toMatchObject({
        ok: false,
        reply: MARKS_ONLY_AT_PC,
        earcon: "stopped",
      });
    }
    const { marks } = stubMarks(true);
    expect(expectMatched(await tryHandleFastVoiceCommand("clear both", { marks }))).toMatchObject({
      ok: false,
      reply: "I couldn't reach your marks just now.",
    });
  });

  it("on a locked screen refuses marking and re-anchoring aloud, and still forgets", async () => {
    const { marks, asked } = stubMarks();
    const ctx = { marks, isScreenLocked: () => true };
    expect(expectMatched(await tryHandleFastVoiceCommand("mark this", ctx)).reply).toBe(
      "Cannot mark things while the screen is locked.",
    );
    expect(expectMatched(await tryHandleFastVoiceCommand("re-anchor A", ctx)).reply).toBe(
      "Cannot re-anchor marks while the screen is locked.",
    );
    expect(expectMatched(await tryHandleFastVoiceCommand("forget A", ctx))).toMatchObject({
      ok: true,
      reply: "forget A",
    });
    expect(asked).toEqual(["forget A"]);
  });

  it("a dry run previews and touches no mark", async () => {
    const { marks, asked } = stubMarks();
    const ctx = { marks, dryRun: true };
    expect(expectMatched(await tryHandleFastVoiceCommand("mark this as A", ctx)).reply).toBe(
      "[Dry-run preview] Would mark what you selected as A.",
    );
    expect(expectMatched(await tryHandleFastVoiceCommand("clear these two", ctx)).reply).toBe(
      "[Dry-run preview] Would forget both marks.",
    );
    expect(expectMatched(await tryHandleFastVoiceCommand("re-anchor B", ctx)).reply).toBe(
      "[Dry-run preview] Would re-anchor B.",
    );
    expect(asked).toEqual([]);
  });
});
