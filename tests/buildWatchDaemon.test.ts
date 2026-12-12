import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitmentSubject } from "../src/core/commitments.ts";
import type { WatchSummary } from "../src/core/buildWatchSupervisor.ts";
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

async function listWatches(daemon: AstraDaemon): Promise<WatchSummary[]> {
  const res = (await daemon.invokeRpc("watches.list")) as { ok: boolean; watches: WatchSummary[] };
  return res.watches;
}

describe("build watches in the daemon", () => {
  it("lists no watches at first", async () => {
    const root = await tempDir();
    const daemon = makeDaemon(root);
    await daemon.start();
    expect(await listWatches(daemon)).toEqual([]);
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
    // The watch's own cancel marks the inbox item stopped during the hook, and the inbox reads
    // its status after the hook, so it reports "already_stopped"; the stop is confirmed (ok).
    expect(res.ok).toBe(true);
    expect(res.stopOutcome).toBe("already_stopped");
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
});
