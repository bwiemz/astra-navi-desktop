import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  daemonAddressFor,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface DaemonIpcServerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  getToken(): string;
}

interface DaemonIpcClientLike {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

interface DaemonIpcModuleLike extends Record<string, unknown> {
  DaemonIpcServer?: new (options: {
    socketPath?: string;
    tokenFile?: string;
    token?: string;
    handlers: Record<string, () => unknown>;
  }) => DaemonIpcServerLike;
  DaemonIpcClient?: new (options: { socketPath?: string; tokenFile?: string }) => DaemonIpcClientLike;
  normalizeIpcSocketPath?: (rawPath: string, platform: NodeJS.Platform) => string;
}

interface AstraDaemonLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon?: new (options: Record<string, unknown>) => AstraDaemonLike;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — DaemonIpcServer Startup Collision & Bad-Frame Teardown", () => {
  it("preserves live daemon tokenFile when a second colliding DaemonIpcServer fails to start, and stops chunk parsing on destroyed sockets", async () => {
    const sb = await makeSandbox("t5-daemon-ipc-collision");
    const ipcMod = await probeContractTarget<DaemonIpcModuleLike>(CONTRACT_TARGETS.daemonIpcServer);
    if (
      typeof ipcMod.DaemonIpcServer !== "function" ||
      typeof ipcMod.DaemonIpcClient !== "function" ||
      typeof ipcMod.normalizeIpcSocketPath !== "function"
    ) {
      throw new Error("Missing DaemonIpcServer, DaemonIpcClient or normalizeIpcSocketPath.");
    }

    const socketPath = join(sb.tmpDir, "daemon.sock");
    // Where a raw client reaches the server, as the product's own client does: on Windows the
    // named pipe it names after the path (normalizeIpcSocketPath), not a file at the path.
    const address = daemonAddressFor(socketPath, ipcMod.normalizeIpcSocketPath);
    const tokenFile = join(sb.dataDir, "daemon.token");
    const tokenOne = "TOKEN_ONE_1111111111111111";
    const tokenTwo = "TOKEN_TWO_2222222222222222";

    const d1 = new ipcMod.DaemonIpcServer({
      socketPath,
      tokenFile,
      token: tokenOne,
      handlers: {
        health: () => ({ ok: true, instance: "d1" }),
      },
    });
    await d1.start();
    sb.onDispose(() => d1.stop());

    const tokenBefore = (await readFile(tokenFile, "utf8")).trim();
    expect(tokenBefore).toBe(tokenOne);

    const d2 = new ipcMod.DaemonIpcServer({
      socketPath,
      tokenFile,
      token: tokenTwo,
      handlers: {
        health: () => ({ ok: true, instance: "d2" }),
      },
    });

    await expect(d2.start()).rejects.toThrow(/already active/i);

    const tokenAfter = (await readFile(tokenFile, "utf8")).trim();
    expect(tokenAfter).toBe(tokenOne);
    expect(tokenAfter).not.toBe(tokenTwo);

    // Live d1 must remain reachable via DaemonIpcClient reading tokenFile
    const client = new ipcMod.DaemonIpcClient({ socketPath, tokenFile });
    sb.onDispose(() => client.close());
    const health = await client.call<{ ok: boolean; instance: string }>("health");
    expect(health).toEqual({ ok: true, instance: "d1" });

    // Multi-frame chunk where first frame has wrong token must destroy socket and only emit 1 error response
    const responses = await new Promise<string[]>((resolve, reject) => {
      const sock = createConnection(address.connectTo, () => {
        const frame1 = JSON.stringify({ id: 1, token: "wrong-token", method: "health" });
        const frame2 = JSON.stringify({ id: 2, token: tokenOne, method: "health" });
        sock.write(`${frame1}\n${frame2}\n`);
      });
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
      });
      sock.on("close", () => {
        resolve(buf.split("\n").map((s) => s.trim()).filter(Boolean));
      });
      sock.on("error", reject);
    });
    expect(responses).toHaveLength(1);
    expect(JSON.parse(responses[0] ?? "{}")).toMatchObject({
      id: 1,
      error: { code: -32001, message: "Unauthorized" },
    });
  });

  it("handles concurrent AstraDaemon.start() calls sharing dataDir without StartupGuard startup-state.json.tmp ENOENT races", async () => {
    const sb = await makeSandbox("t5-daemon-startup-race");
    const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>(
      CONTRACT_TARGETS.daemonRuntime,
    );
    if (typeof runtimeMod.AstraDaemon !== "function") {
      throw new Error("Missing AstraDaemon export.");
    }

    const sharedDataDir = join(sb.dataDir, "shared-race");
    const d1 = new runtimeMod.AstraDaemon({
      dataDirOverride: sharedDataDir,
      socketPath: join(sb.tmpDir, "race1.sock"),
      tokenFile: join(sb.tmpDir, "race1.token"),
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    const d2 = new runtimeMod.AstraDaemon({
      dataDirOverride: sharedDataDir,
      socketPath: join(sb.tmpDir, "race2.sock"),
      tokenFile: join(sb.tmpDir, "race2.token"),
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    sb.onDispose(async () => {
      await Promise.allSettled([d1.stop(), d2.stop()]);
    });

    const results = await Promise.allSettled([d1.start(), d2.start()]);
    for (const r of results) {
      if (r.status === "rejected") {
        expect(String(r.reason)).not.toMatch(/ENOENT|startup-state\.json\.tmp/i);
      }
      expect(r.status).toBe("fulfilled");
    }
  });
});
