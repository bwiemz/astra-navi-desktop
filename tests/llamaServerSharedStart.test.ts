import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ManagedLlamaServerBackend,
  type LlamaServerCapabilities,
} from "../src/core/llamaServerBackend.ts";

const servers = { running: 0, started: 0, most: 0, endAfterMs: 0 };

/** A stand-in for the program, which counts how many of it run at once. */
class Server extends EventEmitter {
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    servers.started += 1;
    servers.running += 1;
    servers.most = Math.max(servers.most, servers.running);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.signalCode !== null) return true;
    const end = (): void => {
      if (this.signalCode !== null) return;
      this.signalCode = signal;
      servers.running -= 1;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    };
    if (servers.endAfterMs === 0) end();
    else setTimeout(end, servers.endAfterMs);
    return true;
  }
}

const left: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of left.splice(0)) await close();
});

/** `ready` opens the server's health page; `atPort` runs when the start has come to its port. */
async function backend(atPort: () => void = () => undefined): Promise<{
  start: (signal?: AbortSignal) => Promise<unknown>;
  stop: () => Promise<void>;
  ready: () => void;
  waiting: () => number;
}> {
  Object.assign(servers, { running: 0, started: 0, most: 0, endAfterMs: 0 });
  const folder = await mkdtemp(join(tmpdir(), "astra-shared-start-"));
  const binaryPath = join(folder, "llama-server");
  const modelPath = join(folder, "model.gguf");
  await writeFile(binaryPath, "");
  await writeFile(modelPath, "gguf");
  let ready!: () => void;
  const healthy = new Promise<void>((open) => {
    ready = open;
  });
  let port = 21_500;
  const server = new ManagedLlamaServerBackend({
    config: () => ({
      enabled: true,
      binaryPath,
      modelPath,
      modelId: "one",
      mmprojPath: "",
      contextSize: 4096,
      gpuLayers: "99",
      flashAttention: false,
      kvCachePrecision: "q8_0",
      enableMtp: false,
      mtpDraftTokens: 0,
      cpuMoeLayers: null,
      parallelSlots: 1,
      kvUnified: false,
      speculativeMode: "none",
    }),
    spawnImpl: () => new Server() as unknown as ChildProcess,
    allocatePort: () => {
      atPort();
      return Promise.resolve(++port);
    },
    probeCapabilities: () =>
      Promise.resolve({ probed: true, binaryPath, mtimeMs: 0 } as LlamaServerCapabilities),
    fetchImpl: async (url) => {
      if (String(url).endsWith("/health")) await healthy;
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    },
  });
  left.push(async () => {
    ready();
    await server.dispose();
    await rm(folder, { recursive: true, force: true });
  });
  const inside = server as unknown as { readonly starting: { readonly waiters: number } | null };
  return {
    start: (signal) => server.ensureStarted(signal),
    stop: () => server.stop(),
    ready,
    waiting: () => inside.starting?.waiters ?? 0,
  };
}

const until = async (what: () => boolean): Promise<void> => {
  while (!what()) await new Promise((next) => setTimeout(next, 2));
};

describe("one start of the model server for all who wait for it", () => {
  it("is not started a second time after the one who began it gave up", async () => {
    const { start, ready, waiting } = await backend();
    const first = new AbortController();
    const began = start(first.signal);
    const waits = start();
    // Each looks at the model file before it joins. Nobody else would wait yet if the second were slow there.
    await until(() => servers.started === 1 && waiting() === 2);
    first.abort();
    await expect(began).rejects.toThrow(/cancelled/);
    const comesLater = start();
    await new Promise((next) => setTimeout(next, 20));
    ready();
    expect(await comesLater).toEqual(await waits);
    expect(servers).toMatchObject({ started: 1, running: 1 });
  });

  it("does not come up any more once nobody waits, however far the start had come", async () => {
    const gaveUp = new AbortController();
    let ports = 0;
    const { start, ready } = await backend(() => {
      ports += 1;
      if (ports === 1) setTimeout(() => gaveUp.abort(), 0);
    });
    ready();
    const began = start(gaveUp.signal);
    await began.catch(() => undefined);
    await start();
    expect(servers).toMatchObject({ running: 1, most: 1 });
  });

  it("waits for the one before, which takes a moment to end", async () => {
    const { start, stop, ready } = await backend();
    ready();
    await start();
    servers.endAfterMs = 60;
    void stop();
    await start();
    expect(servers).toMatchObject({ started: 2, running: 1, most: 1 });
  });

  it("is not begun for one who has given up already", async () => {
    const { start } = await backend();
    await expect(start(AbortSignal.abort())).rejects.toThrow(/cancelled/);
    await new Promise((next) => setTimeout(next, 20));
    expect(servers.started).toBe(0);
  });
});
