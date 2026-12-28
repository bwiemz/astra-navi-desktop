/** The managed server got ready ahead of a message is put away again when none comes. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
} from "../src/core/llamaServerBackend.ts";

class StandInServer extends EventEmitter {
  readonly stderr = new Readable({ read: () => undefined });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean {
    if (this.exitCode !== null) return false;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
    return true;
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const IDLE_MS = 10 * 60_000;

describe("the managed server got ready ahead of a message", () => {
  it("stops after the usual idle time, counted from the last sign of one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-server-warm-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const [binaryPath, modelPath] = [join(dir, "llama-server"), join(dir, "brain.gguf")];
    await writeFile(binaryPath, "", { mode: 0o755 });
    await writeFile(modelPath, "GGUF");
    const http = createServer((request, response) => {
      request.resume();
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ status: "ok", tokens: [1], choices: [] }));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => http.close(resolve)));
    const backend = new ManagedLlamaServerBackend({
      config: { enabled: true, binaryPath, modelPath, dataDir: join(dir, "data") },
      idleUnloadMs: IDLE_MS,
      slot0PrewarmProvider: () => ({ systemPrompt: "You are a helper." }),
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput("  --jinja", bin, 1),
      allocatePort: async () => (http.address() as AddressInfo).port,
      spawnImpl: () => new StandInServer() as unknown as ChildProcess,
    });
    cleanups.push(() => backend.dispose());

    await backend.prewarmSlot0Prefix();
    expect(backend.status().running).toBe(true);
    const countdowns = vi.spyOn(globalThis, "setTimeout");
    await backend.prewarmSlot0Prefix();
    const countdown = countdowns.mock.calls.find(([, delay]) => delay === IDLE_MS);
    countdowns.mockRestore();
    expect(backend.status().running).toBe(true);
    (countdown?.[0] as (() => void) | undefined)?.();
    await vi.waitFor(() => expect(backend.status().running).toBe(false));
  });
});
