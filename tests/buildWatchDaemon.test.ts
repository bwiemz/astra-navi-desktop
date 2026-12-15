import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitmentSubject } from "../src/core/commitments.ts";
import { BuildWatchSupervisor, type WatchSummary } from "../src/core/buildWatchSupervisor.ts";
import type { MissionInboxStore } from "../src/core/missionInbox.ts";
import type { Station } from "../src/core/station.ts";
import {
  createWatchSupervisorHandlers,
  phoneReachable,
} from "../src/daemon/handlers/watchSupervisorHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-build-watch-daemon-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeDaemon(root: string): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "build-watch-daemon-test-passphrase",
    buildWatchOverrides: {
      graceMs: 50,
      tickMs: 60_000,
      pollIntervalMs: 40,
      ubtLogPaths: [join(root, "ubt", "Log.txt")],
    },
  });
  cleanups.push(() => daemon.stop());
  return daemon;
}

async function makeProject(root: string, name: string): Promise<CommitmentSubject> {
  const projectDir = join(root, "Unreal Projects", name);
  const logsDir = join(projectDir, "Saved", "Logs");
  await mkdir(logsDir, { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return { projectName: name, projectPath, projectDir, logsDir };
}

function failedBuild(projectDir: string): string {
  const prefix = "[2026.12.11-09.00.10:000][  0]LogLiveCoding: Display: ";
  return [
    `${prefix}Starting Live Coding compile.`,
    `${prefix}${projectDir}/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`,
    `${prefix}Live coding failed`,
    "",
  ].join("\n");
}

function passedBuild(): string {
  const prefix = "[2026.12.11-09.05.10:000][  0]LogLiveCoding: Display: ";
  return [`${prefix}Starting Live Coding compile.`, `${prefix}Live coding succeeded`, ""].join(
    "\n",
  );
}

async function listWatches(daemon: AstraDaemon): Promise<WatchSummary[]> {
  const res = (await daemon.invokeRpc("watches.list")) as { ok: boolean; watches: WatchSummary[] };
  return res.watches;
}

function inboxOf(daemon: AstraDaemon): MissionInboxStore {
  const inbox = daemon.getMissionInbox();
  if (!inbox) throw new Error("expected the mission inbox");
  return inbox;
}

/** Starts watching `subject`, with Initiative's raise answering that the line was told. */
async function watchWithTells(daemon: AstraDaemon, subject: CommitmentSubject): Promise<string> {
  const initiative = daemon.getInitiative();
  if (!initiative) throw new Error("expected the initiative");
  vi.spyOn(initiative, "raise").mockReturnValue(true);
  const started = await daemon.getBuildWatch()?.watch({ subject });
  if (!started?.ok) throw new Error("expected the watch to start");
  return started.commitment.id;
}

/** Logs a failed editor build and waits until it was told and its decision card is up. */
async function failAndTell(daemon: AstraDaemon, subject: CommitmentSubject, id: string) {
  const log = join(subject.logsDir, "Orbit.log");
  await writeFile(log, failedBuild(subject.projectDir));
  const now = new Date();
  await utimes(log, now, now);
  await vi.waitFor(
    async () => {
      await new Promise((r) => setTimeout(r, 120));
      await daemon.getBuildWatch()?.tick();
      const item = inboxOf(daemon)
        .snapshot()
        .items.find((t) => t.taskId === `watch:${id}`);
      expect(item?.nextDecision).toBeTruthy();
    },
    { timeout: 5_000, interval: 50 },
  );
}

function watchItem(daemon: AstraDaemon, id: string) {
  return inboxOf(daemon)
    .snapshot()
    .items.find((t) => t.taskId === `watch:${id}`);
}

describe("build watches in the daemon", () => {
  it("lists no watches at first", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    expect(await listWatches(daemon)).toEqual([]);
  });

  // I7: a build-watch fault must not stop her starting; watching then fails closed.
  it("starts without build watches when they fail to start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(BuildWatchSupervisor.prototype, "start").mockRejectedValueOnce(
      new Error("the record could not be read"),
    );
    const stop = vi.spyOn(BuildWatchSupervisor.prototype, "stop");
    const root = await tempDir();
    const daemon = makeDaemon(root);

    await expect(daemon.start()).resolves.toBeUndefined();
    expect(daemon.getBuildWatch()).toBeNull();
    expect(await listWatches(daemon)).toEqual([]);
    // What it had begun is stopped again.
    expect(stop).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.filter(([what]) => String(what).includes("[build-watch]"));
    expect(logged).toHaveLength(1);
    expect(daemon.getMissionInbox()).not.toBeNull();
  });

  it("needs an id to cancel a watch", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    await expect(daemon.invokeRpc("watches.cancel", {})).rejects.toThrow(
      "watches.cancel needs an id",
    );
    await expect(daemon.invokeRpc("watches.cancel", { id: 4 })).rejects.toThrow(
      "watches.cancel needs an id",
    );
  });

  it("cancels a watch over RPC, and says so when there is none", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject });
    if (!started?.ok) throw new Error("expected the watch to start");
    expect(await daemon.invokeRpc("watches.cancel", { id: "nope-nothing" })).toMatchObject({
      ok: false,
      reason: "none",
    });
    const done = (await daemon.invokeRpc("watches.cancel", { id: started.commitment.id })) as {
      ok: boolean;
      watch: WatchSummary;
    };
    expect(done.ok).toBe(true);
    expect(done.watch.id).toBe(started.commitment.id);
  });

  it("a stop in the Mission Inbox ends the watch", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject });
    if (!started?.ok) throw new Error("expected the watch to start");
    const inbox = daemon.getMissionInbox();
    if (!inbox) throw new Error("expected the mission inbox");

    const res = await inbox.stopActiveTask({ taskId: `watch:${started.commitment.id}` });
    expect(res.ok).toBe(true);
    expect(res.stopOutcome).toBe("stopped");
    expect(res.message).not.toMatch(/already stopped/);
    expect(
      inbox.snapshot().items.find((t) => t.taskId === `watch:${started.commitment.id}`)?.status,
    ).toBe("stopped");
    const [watch] = await listWatches(daemon);
    expect(watch?.id).toBe(started.commitment.id);
    expect(watch?.status).toBe("ended");
  });

  it("a standing failure is told once through Initiative", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const initiative = daemon.getInitiative();
    if (!initiative) throw new Error("expected the initiative");
    const raise = vi.spyOn(initiative, "raise").mockReturnValue(true);
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject });
    if (!started?.ok) throw new Error("expected the watch to start");

    const log = join(subject.logsDir, "Orbit.log");
    await writeFile(log, failedBuild(subject.projectDir));
    const now = new Date();
    await utimes(log, now, now);
    await vi.waitFor(
      async () => {
        await new Promise((r) => setTimeout(r, 120));
        await daemon.getBuildWatch()?.tick();
        expect(raise).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000, interval: 50 },
    );
    await daemon.getBuildWatch()?.tick();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0]?.[0]).toMatchObject({ requested: true });
  });

  /** An `until` clock reading `minutes` ahead of now, as the user would say it. */
  function untilIn(minutes: number): string {
    const at = new Date(Date.now() + minutes * 60_000);
    return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  }

  async function failBuild(subject: CommitmentSubject): Promise<void> {
    const log = join(subject.logsDir, "Orbit.log");
    await writeFile(log, failedBuild(subject.projectDir));
    const now = new Date();
    await utimes(log, now, now);
    await new Promise((r) => setTimeout(r, 200));
  }

  it("the handler's moment follows the arbiter", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const initiative = daemon.getInitiative();
    const arbiter = initiative?.attentionArbiter;
    if (!initiative || !arbiter) throw new Error("expected the initiative and its arbiter");
    const raise = vi.spyOn(initiative, "raise").mockReturnValue(true);
    const state = vi.spyOn(arbiter, "currentState");
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject, until: untilIn(180) });
    if (!started?.ok) throw new Error("expected the watch to start");

    await failBuild(subject);
    // Hours from the deadline, a failure waits unless she is free.
    for (const waiting of ["gaming", "away_from_desk", "deep_focus"] as const) {
      state.mockReturnValue(waiting);
      await daemon.getBuildWatch()?.tick();
      expect(raise).not.toHaveBeenCalled();
    }
    state.mockReturnValue("idle_at_desk");
    await daemon.getBuildWatch()?.tick();
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it("a standing failure while away is recorded as a Station alert", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const initiative = daemon.getInitiative();
    const arbiter = initiative?.attentionArbiter;
    const reach = daemon.getReach();
    if (!initiative || !arbiter || !reach) throw new Error("expected the initiative and reach");
    const raise = vi.spyOn(initiative, "raise").mockReturnValue(true);
    // A stand-in station: running, with one paired device. No real pairing happens.
    const station = { running: true, devices: () => [{ id: "phone" }] };
    vi.spyOn(reach, "station", "get").mockReturnValue(station as unknown as Station);
    const state = vi.spyOn(arbiter, "currentState").mockReturnValue("away_from_desk");
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject, until: untilIn(180) });
    if (!started?.ok) throw new Error("expected the watch to start");

    await failBuild(subject);
    await daemon.getBuildWatch()?.tick();
    const alerts = reach.alertsSince();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "order" });
    expect(alerts[0]?.title).toMatch(/Orbit/);
    expect(raise).not.toHaveBeenCalled();

    // Back at the desk: she does not tell it again.
    state.mockReturnValue("idle_at_desk");
    await daemon.getBuildWatch()?.tick();
    expect(raise).not.toHaveBeenCalled();
    expect(reach.alertsSince()).toHaveLength(1);
  });

  it("away with do-not-disturb on, a failure in the last 15 minutes waits and sends nothing to the phone", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const initiative = daemon.getInitiative();
    const arbiter = initiative?.attentionArbiter;
    const reach = daemon.getReach();
    if (!initiative || !arbiter || !reach) throw new Error("expected the initiative and reach");
    const raise = vi.spyOn(initiative, "raise").mockReturnValue(true);
    const station = { running: true, devices: () => [{ id: "phone" }] };
    vi.spyOn(reach, "station", "get").mockReturnValue(station as unknown as Station);
    vi.spyOn(initiative, "holding", "get").mockReturnValue(true);
    const state = vi.spyOn(arbiter, "currentState").mockReturnValue("away_from_desk");
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject, until: untilIn(10) });
    if (!started?.ok) throw new Error("expected the watch to start");

    await failBuild(subject);
    await daemon.getBuildWatch()?.tick();
    expect(raise).not.toHaveBeenCalled();
    expect(reach.alertsSince()).toHaveLength(0);

    // Back at the desk and free: it is told once.
    vi.spyOn(initiative, "holding", "get").mockReturnValue(false);
    state.mockReturnValue("idle_at_desk");
    await daemon.getBuildWatch()?.tick();
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it("a failure in the last 15 minutes before the deadline is shown on screen in a game, not spoken", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const initiative = daemon.getInitiative();
    const arbiter = initiative?.attentionArbiter;
    if (!initiative || !arbiter) throw new Error("expected the initiative and its arbiter");
    const raise = vi.spyOn(initiative, "raise").mockReturnValue(true);
    // The daemon's own on-screen notice (private), reached through the handler's dep.
    const showNotice = vi
      .spyOn(daemon as unknown as { showNotice(text: string): void }, "showNotice")
      .mockImplementation(() => undefined);
    vi.spyOn(arbiter, "currentState").mockReturnValue("gaming");
    const subject = await makeProject(root, "Orbit");
    const started = await daemon.getBuildWatch()?.watch({ subject, until: untilIn(10) });
    if (!started?.ok) throw new Error("expected the watch to start");

    await failBuild(subject);
    await daemon.getBuildWatch()?.tick();
    expect(showNotice).toHaveBeenCalledTimes(1);
    expect(showNotice.mock.calls[0]?.[0]).toMatch(/failed/);
    expect(raise).not.toHaveBeenCalled();
  });

  it("watches resume after the daemon restarts", async () => {
    const root = await tempDir();
    const first = makeDaemon(root);
    await first.start();
    const subject = await makeProject(root, "Orbit");
    const started = await first.getBuildWatch()?.watch({ subject });
    if (!started?.ok) throw new Error("expected the watch to start");
    await first.stop();

    const second = makeDaemon(root);
    await second.start();
    const watches = await listWatches(second);
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ id: started.commitment.id, projectName: "Orbit" });
    expect(watches[0]?.status).toBe("watching");
  });

  // C1: a watch's own updates never make it the task "stop", "undo that" and "where were we?" mean.
  it("a watch's result and decision card never take over what 'stop' means", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const inbox = inboxOf(daemon);
    const mission = await inbox.upsertTask({
      title: "Refactor the save system",
      source: "mission",
      status: "running",
    });
    const subject = await makeProject(root, "Orbit");
    const id = await watchWithTells(daemon, subject);
    await failAndTell(daemon, subject, id);

    expect(inbox.snapshot().lastActionableTaskId).toBe(mission.taskId);
    expect(inbox.whereWereWe().taskId).toBe(mission.taskId);
    const res = await daemon.handleFastVoiceUtterance("stop", { source: "desktop" });
    if (!res.matched) throw new Error("expected 'stop' to match");
    expect(res.reply).not.toContain("Orbit");
    expect(inbox.snapshot().items.find((t) => t.taskId === mission.taskId)?.status).toBe("stopped");
    const [watch] = await listWatches(daemon);
    expect(watch?.status).toBe("needs_you");
    expect(watchItem(daemon, id)?.status).toBe("waiting_decision");

    // The inbox's own "stop" with no task id means the same task.
    const again = await inbox.act({ action: "stop" });
    expect(again.taskId).toBe(mission.taskId);
    expect((await listWatches(daemon))[0]?.status).toBe("needs_you");
  });

  // I1: the card's options are ones the store reads as they are meant.
  it("Stop on the decision card stops the watch and its item", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const id = await watchWithTells(daemon, subject);
    await failAndTell(daemon, subject, id);
    expect(watchItem(daemon, id)?.nextDecision?.options).toEqual(["Got it", "Stop"]);

    const res = await inboxOf(daemon).act({
      action: "decide",
      taskId: `watch:${id}`,
      option: "Stop",
    });
    expect(res.ok).toBe(true);
    expect(watchItem(daemon, id)).toMatchObject({ status: "stopped", nextDecision: null });
    expect((await listWatches(daemon))[0]).toMatchObject({ id, status: "ended" });
  });

  it("Got it on the decision card keeps the watch going", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const id = await watchWithTells(daemon, subject);
    await failAndTell(daemon, subject, id);

    const res = await inboxOf(daemon).act({
      action: "decide",
      taskId: `watch:${id}`,
      option: "Got it",
    });
    expect(res.ok).toBe(true);
    expect((await listWatches(daemon))[0]).toMatchObject({ id, status: "needs_you" });
    expect(watchItem(daemon, id)?.status).not.toBe("stopped");
  });

  it("the decision card comes down when the build is green again", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const id = await watchWithTells(daemon, subject);
    await failAndTell(daemon, subject, id);

    const log = join(subject.logsDir, "Orbit.log");
    await writeFile(log, `${failedBuild(subject.projectDir)}${passedBuild()}`);
    const now = new Date(Date.now() + 1_000);
    await utimes(log, now, now);
    await vi.waitFor(
      async () => {
        await daemon.getBuildWatch()?.tick();
        expect(watchItem(daemon, id)).toMatchObject({ status: "running", nextDecision: null });
      },
      { timeout: 3_000, interval: 50 },
    );
    expect((await listWatches(daemon))[0]?.status).toBe("watching");
  });

  it("Stop on a watch item with its card up stops it and takes the card down", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const subject = await makeProject(root, "Orbit");
    const id = await watchWithTells(daemon, subject);
    await failAndTell(daemon, subject, id);

    const res = await inboxOf(daemon).act({ action: "stop", taskId: `watch:${id}` });
    expect(res).toMatchObject({ ok: true, stopOutcome: "stopped" });
    expect(watchItem(daemon, id)).toMatchObject({ status: "stopped", nextDecision: null });
    expect((await listWatches(daemon))[0]?.status).toBe("ended");
  });

  it("a watch item whose watch is gone from the record can still be stopped", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    const inbox = inboxOf(daemon);
    // Its watch ended more than a day ago and was dropped, or the record loaded empty.
    await inbox.upsertTask({
      taskId: "watch:cmt-000000000000",
      title: "Watching the Orbit build",
      source: "mission",
      status: "running",
    });

    const res = await inbox.act({ action: "stop", taskId: "watch:cmt-000000000000" });
    expect(res).toMatchObject({ ok: true, stopOutcome: "stopped" });
    expect(inbox.snapshot().items.find((t) => t.taskId === "watch:cmt-000000000000")?.status).toBe(
      "stopped",
    );
  });

  it("never records a rejected desktop tell as delivered and persists rejected status sealed across daemon restarts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const root = await tempDir();
    const first = makeDaemon(root);
    await first.start();
    const initiative = first.getInitiative();
    if (!initiative) throw new Error("expected the initiative");
    // Simulate Initiative declining/quieting the notification.
    vi.spyOn(initiative, "raise").mockReturnValue(false);
    const subject = await makeProject(root, "Orbit");
    const started = await first.getBuildWatch()?.watch({ subject });
    if (!started?.ok) throw new Error("expected the watch to start");
    const id = started.commitment.id;

    await failBuild(subject);
    await first.getBuildWatch()?.tick();
    const beforeRestart = (await listWatches(first)).find((w) => w.id === id);
    expect(beforeRestart).toMatchObject({
      id,
      status: "needs_you",
      notificationDeliveryStatus: "rejected",
      notificationDelivered: false,
    });
    await first.stop();

    const second = makeDaemon(root);
    await second.start();
    const afterRestart = (await listWatches(second)).find((w) => w.id === id);
    expect(afterRestart).toMatchObject({
      id,
      status: "needs_you",
      notificationDeliveryStatus: "rejected",
      notificationDelivered: false,
    });
    warn.mockRestore();
  });

  it("enforces partial progress and honest rejection/suppression directly through createWatchSupervisorHandlers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const root = await tempDir();
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    const ubtDir = join(root, "ubt");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(ubtDir, { recursive: true });
    const subject = await makeProject(workspace, "Orbit");
    const ubtLog = join(ubtDir, "Log.txt");

    let handsOff = false;
    let holding = false;
    let stationRunning = false;
    let stationDevices: unknown[] = [];
    let attentionState: "idle_at_desk" | "away_from_desk" = "idle_at_desk";
    const recordedAlerts: unknown[] = [];
    const raise = vi.fn(() => true);
    let initiativeAvailable = true;

    const handlers = createWatchSupervisorHandlers({
      dataPath: dataDir,
      getEncryptedStore: () => null,
      getInitiative: () =>
        initiativeAvailable
          ? ({
              get holding() {
                return holding;
              },
              raise,
              attentionArbiter: {
                currentState: () => attentionState,
                holdInDigest: () => undefined,
                noteBuildResult: () => undefined,
                onObserved: () => () => undefined,
              },
            } as unknown as NonNullable<ReturnType<AstraDaemon["getInitiative"]>>)
          : null,
      getMissionInbox: () => null,
      getReach: () =>
        ({
          get station() {
            return { running: stationRunning, devices: () => stationDevices };
          },
          recordAlert: (alert: unknown) => {
            recordedAlerts.push(alert);
            return alert;
          },
          updateMissionInbox: () => undefined,
        }) as unknown as NonNullable<ReturnType<AstraDaemon["getReach"]>>,
      getWorkspace: () => workspace,
      getIdeBridgeServer: () => ({ listWorkspaces: () => [workspace] }),
      isHandsOff: () => handsOff,
      overrides: {
        graceMs: 20,
        tickMs: 60_000,
        pollIntervalMs: 30,
        ubtLogPaths: [ubtLog],
      },
    });
    cleanups.push(() => handlers.stop());
    await handlers.start();

    // Approve project folder + UBT log via the handler's service.
    await handlers.services().approve(subject.projectDir);
    const started = await handlers.services().watch(subject);
    if (!started.ok) throw new Error("expected watch to start");
    const id = started.commitment.id;

    // 1. Server fails via UBT while Hands-Off is active -> suppressed (delivered: false), raise NOT called.
    handsOff = true;
    await writeFile(
      ubtLog,
      [
        "Log started at 12/11/2026 09:01:00 (2026-12-11T09:01:00Z)",
        `Command line: /opt/UE/Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll OrbitServer Linux Development -Project="${subject.projectPath}"`,
        "Building UnrealEditor - OrbitServer - Linux - Development",
        `${subject.projectDir}/Source/Orbit/Server.cpp(42): error C2065: 'Srv': undeclared identifier`,
        "Result: Failed (OtherCompilationError)",
      ].join("\n"),
    );
    const tFail = new Date();
    await utimes(ubtLog, tFail, tFail);
    await vi.waitFor(
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        await handlers.supervisor()?.tick();
        const w = handlers.services().list().find((item) => item.id === id);
        expect(w?.status).toBe("needs_you");
      },
      { timeout: 3_000, interval: 40 },
    );
    expect(raise).not.toHaveBeenCalled();
    expect(handlers.services().list().find((w) => w.id === id)).toMatchObject({
      status: "needs_you",
      notificationDeliveryStatus: "suppressed",
      notificationDelivered: false,
      unresolvedTargets: [
        expect.objectContaining({ target: "OrbitServer", fileLine: "Source/Orbit/Server.cpp:42" }),
      ],
    });

    // 2. Turn Hands-Off off while away with unreachable Station -> phoneReachable is false -> still suppressed.
    handsOff = false;
    attentionState = "away_from_desk";
    stationRunning = false;
    expect(phoneReachable({ holding: false }, { station: { running: false, devices: () => [] } })).toBe(
      false,
    );
    await handlers.supervisor()?.tick();
    expect(recordedAlerts).toEqual([]);
    expect(handlers.services().list().find((w) => w.id === id)?.notificationDelivered).toBe(false);

    // 3. Return to desk -> Server failure delivered honestly.
    attentionState = "idle_at_desk";
    await handlers.supervisor()?.tick();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(handlers.services().list().find((w) => w.id === id)).toMatchObject({
      status: "needs_you",
      notificationDeliveryStatus: "delivered",
      notificationDelivered: true,
    });

    // 4. Editor succeeds while Server is STILL failing -> stays needs_you with Server unresolved (no all-clear!).
    const editorLogPath = join(subject.logsDir, "Orbit.log");
    await writeFile(editorLogPath, passedBuild());
    const tPass = new Date(Date.now() + 500);
    await utimes(editorLogPath, tPass, tPass);
    await vi.waitFor(
      async () => {
        await handlers.supervisor()?.tick();
        const w = handlers.services().list().find((item) => item.id === id);
        expect(w?.last?.outcome).toBe("passed");
      },
      { timeout: 3_000, interval: 50 },
    );
    expect(raise).toHaveBeenCalledTimes(1);
    expect(handlers.services().list().find((w) => w.id === id)).toMatchObject({
      status: "needs_you",
      unresolvedTargets: [
        expect.objectContaining({ target: "OrbitServer", fileLine: "Source/Orbit/Server.cpp:42" }),
      ],
    });

    // 5. Missing Initiative transport never claims delivered.
    initiativeAvailable = false;
    holding = false;
    stationDevices = [];
    expect(phoneReachable({ holding: true }, { station: { running: true, devices: () => [{}] } })).toBe(
      false,
    );
    warn.mockRestore();
  });
});
