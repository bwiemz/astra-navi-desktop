import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import type { CliDeps, SpawnedDaemon } from "../src/cli/index/types.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { hostToolRequired } from "./helpers/hostTools.ts";
import { REPO_ROOT } from "./helpers/moduleGraph.ts";
import { testLimit } from "./helpers/testLimit.ts";

let root: string;
const servers: DaemonIpcServer[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "an-start-"));
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  await rm(root, { recursive: true, force: true });
});

describe("astra daemon start, told what the daemon it starts does", () => {
  const files = (): { socketPath: string; tokenFile: string } => ({
    socketPath: join(root, "daemon.sock"),
    tokenFile: join(root, "daemon.token"),
  });
  const answers = async (): Promise<void> => {
    const server = new DaemonIpcServer({ ...files(), dataDir: root, handlers: {} });
    servers.push(server);
    await server.start();
  };
  const never = (): Promise<string> => new Promise(() => undefined);

  async function start(
    spawnDetachedDaemon: (cliPath: string) => SpawnedDaemon,
    extra: Partial<CliDeps> = {},
  ): Promise<{ code: number; report: Record<string, unknown> }> {
    let text = "";
    const code = await runCli(["daemon", "start", "--json"], {
      stdout: { write: (chunk) => void (text += chunk) },
      stderr: { write: () => undefined },
      createClient: () => new DaemonIpcClient(files()),
      spawnDetachedDaemon,
      ...extra,
    });
    return { code, report: JSON.parse(text) as Record<string, unknown> };
  }

  it("says so once the daemon answers, not before", async () => {
    let answering = false;
    const spawned = vi.fn<(cliPath: string) => SpawnedDaemon>(() => {
      setTimeout(() => {
        answering = true;
        void answers();
      }, 400);
      return { pid: 4242, ended: never() };
    });
    const { code, report } = await start(spawned);
    expect(answering).toBe(true);
    expect({ code, report }).toEqual({
      code: 0,
      report: { started: true, running: true, pid: 4242 },
    });
    // The very program that runs now: there is no index.ts beside the built one.
    expect(spawned).toHaveBeenCalledExactlyOnceWith(join(REPO_ROOT, "src", "cli", "index.ts"));
  });

  it("says that it did not start when it ends", async () => {
    const { code, report } = await start(() => ({
      pid: 4242,
      ended: Promise.resolve("it ended with exit code 1"),
    }));
    expect(code).toBe(1);
    expect(report).toMatchObject({ started: false, running: false, pid: null });
    expect(report["reason"]).toContain("it ended with exit code 1");
    expect(report["reason"]).toContain("astra daemon start --foreground");
  });

  it("says that it cannot tell when it neither answers nor ends", async () => {
    const { code, report } = await start(() => ({ pid: 4242, ended: never() }), {
      daemonStartWaitMs: 250,
    });
    expect(code).toBe(2);
    expect(report).toMatchObject({ started: null, running: null, pid: 4242 });
  });

  it("starts no second one beside one that runs", async () => {
    await answers();
    const spawned = vi.fn((): SpawnedDaemon => ({ pid: 1, ended: never() }));
    const { code, report } = await start(spawned);
    expect({ code, report }).toEqual({
      code: 0,
      report: { started: false, running: true, pid: null },
    });
    expect(spawned).not.toHaveBeenCalled();
  });

  it("starts none beside one that may be running", async () => {
    await answers();
    const spawned = vi.fn((): SpawnedDaemon => ({ pid: 1, ended: never() }));
    const { code, report } = await start(spawned, {
      createClient: () =>
        new DaemonIpcClient({ ...files(), tokenFile: join(root, "no-such.token") }),
    });
    expect(code).toBe(2);
    expect(report).toMatchObject({ started: false, running: null });
    expect(spawned).not.toHaveBeenCalled();
  });
});

const BUILT = join(REPO_ROOT, "out", "cli", "index.js");
const programs = [
  { name: "from source", entry: join(REPO_ROOT, "src", "cli", "index.ts"), skip: false },
  // As in noUnreferencedModules.test.ts: skipped without a build, except in CI on Linux.
  { name: "as built", entry: BUILT, skip: !existsSync(BUILT) && !hostToolRequired() },
];

describe.each(programs)("the astra program $name", ({ entry, skip }) => {
  /** Runs it as in a login of its own: no data folder named, and nothing of this desktop. */
  async function astra(...args: string[]): Promise<{ code: number; out: string }> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      XDG_RUNTIME_DIR: join(root, "run"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      ASTRA_NAVI_PASSPHRASE: "for this test only",
      // Left out of the environment the program gets.
      ASTRA_NAVI_DATA_DIR: undefined,
      AI_CHAN_DATA_DIR: undefined,
      ASTRA_NAVI_CACHE_DIR: undefined,
      ASTRA_NAVI_RUNTIME_DIR: undefined,
      ASTRA_NAVI_DAEMON_SOCKET: undefined,
      DBUS_SESSION_BUS_ADDRESS: undefined,
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
      NODE_OPTIONS: undefined,
      NODE_V8_COVERAGE: undefined,
    };
    return await new Promise((resolve) => {
      execFile(process.execPath, [entry, ...args], { env, cwd: root }, (error, stdout, stderr) => {
        const code = typeof error?.code === "number" ? error.code : error ? -1 : 0;
        resolve({ code, out: stdout + stderr });
      });
    });
  }

  it.skipIf(skip)(
    "starts her daemon in the background, finds it and stops it",
    async () => {
      expect(existsSync(entry), "in CI on Linux, `npm run build` runs before this suite").toBe(true);
      await mkdir(join(root, "run"), { mode: 0o700 });
      const before = await astra("daemon", "status");
      expect(before).toEqual({ code: 1, out: "AstraDaemon is not running.\n" });
      try {
        const started = await astra("daemon", "start");
        expect(started.out).toMatch(/^Started AstraDaemon in background \(pid=\d+\)\.\n$/);
        expect(started.code).toBe(0);
        const status = await astra("daemon", "status");
        expect(status.out).toMatch(/^AstraDaemon is running \(pid=\d+\)/);
        expect(status.code).toBe(0);
        expect(/pid=(\d+)/.exec(status.out)?.[1]).toBe(/pid=(\d+)/.exec(started.out)?.[1]);
        expect(await astra("daemon", "start")).toEqual({
          code: 0,
          out: "AstraDaemon is already running.\n",
        });
      } finally {
        const stopped = await astra("daemon", "stop");
        expect(stopped).toEqual({ code: 0, out: "AstraDaemon shutdown requested.\n" });
      }
      await vi.waitFor(
        async () => expect((await astra("daemon", "status")).out).toContain("is not running"),
        { timeout: 30_000, interval: 250 },
      );
    },
    120_000,
  );
});

describe("the built program behind the entry", () => {
  const part = join(REPO_ROOT, "out", "cli", "program.js");

  // `runsOwnCli` knows her command by its entry's name, so nothing else may run as it.
  it.skipIf(!existsSync(part) && !hostToolRequired())(
    "runs no command when it is started itself",
    async () => {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(process.execPath, [part, "--help"], (error, stdout, stderr) =>
          error ? reject(error) : resolve(stdout + stderr),
        );
      });
      expect(out).toBe("");
    },
    testLimit(30_000),
  );
});
