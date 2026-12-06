import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonIpcClient, normalizeIpcSocketPath } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { isListening } from "./helpers/localIpc.ts";

/**
 * A request over the daemon socket can start a turn that goes off the machine. Until the safety
 * subsystem has started, no cost audit is attached to her brain, so such a turn would leave no
 * record. The socket therefore opens only once every subsystem has started.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("daemon socket opening", () => {
  it("accepts no request until every subsystem, the cost audit included, has started", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-ipc-order-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });

    // Registered before start, so it starts first; the built-in subsystems (safety among them)
    // start after it. While it holds, startup is under way and not finished.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    daemon.registerSubsystem("hold-startup", {
      start: async () => {
        entered();
        await held;
      },
    });

    // Where the daemon listens: the socket file here, the named pipe it maps to on Windows,
    // where there is no file to look for.
    const endpoint = normalizeIpcSocketPath(socketPath);
    const starting = daemon.start();
    try {
      await holding;
      expect(await isListening(endpoint)).toBe(false);
      if (process.platform !== "win32") expect(existsSync(socketPath)).toBe(false);
      release();
      await starting;

      expect(await isListening(endpoint)).toBe(true);
      if (process.platform !== "win32") expect(existsSync(socketPath)).toBe(true);
      const client = new DaemonIpcClient({ socketPath, tokenFile });
      const health = await client.call<{ subsystems: Record<string, { ok: boolean }> }>("health");
      expect(health.subsystems["safety"]?.ok).toBe(true);
      expect(daemon.getBrain()?.getSafetyServices().costAudit).toBe(
        daemon.getSafetyHandle()?.costAudit,
      );
      expect(daemon.getSafetyHandle()?.costAudit).toBeDefined();
    } finally {
      release();
      await starting.catch(() => undefined);
      await daemon.stop();
    }
  });

  it("a second daemon on a socket already in use fails to start, stops what it started, and leaves the first serving", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-ipc-busy-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    const first = new AstraDaemon({
      dataDirOverride: join(dir, "first"),
      workspaceDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    await first.start();
    const second = new AstraDaemon({
      dataDirOverride: join(dir, "second"),
      workspaceDirOverride: dir,
      socketPath,
      tokenFile: join(dir, "second.token"),
      skipBackgroundTimers: true,
    });
    const stopped: string[] = [];
    second.registerSubsystem("records-stop", {
      start: () => undefined,
      stop: () => {
        stopped.push("records-stop");
      },
    });
    try {
      await expect(second.start()).rejects.toThrow(/already active/);
      expect(stopped).toEqual(["records-stop"]);
      expect(second.getIpcServer()).toBeNull();

      const client = new DaemonIpcClient({ socketPath, tokenFile });
      const health = await client.call<{ ok: boolean }>("health");
      expect(health.ok).toBe(true);
    } finally {
      await second.stop().catch(() => undefined);
      await first.stop();
    }
  });
});
