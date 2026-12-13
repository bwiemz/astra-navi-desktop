import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";

describe("MCP server stdio transport never blocks daemon boot", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("boots a daemon whose saved config enables the stdio MCP server, refuses it with a clear error, and never reads the daemon's stdin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-mcp-stdio-boot-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        listeners: {
          mcpServer: { enabled: true, transport: "stdio", host: "127.0.0.1", port: 0 },
        },
      }),
      { mode: 0o600 },
    );

    const stdinDataListenersBefore = process.stdin.listenerCount("data");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    // A stdio transport that blocks boot never lets start finish, however long it is given; the
    // guard only has to outlast a slow start. On Windows CI this test took 1.3-2.3 s when it
    // passed, and 4.4 s and 11.6 s on busy runners, where a 3 s guard ran out without any hang.
    const booted = await Promise.race([
      daemon.start().then(() => "booted" as const),
      new Promise<"hung">((resolve) => {
        setTimeout(() => resolve("hung"), 15_000).unref();
      }),
    ]);
    try {
      expect(booted).toBe("booted");
      expect(daemon.getConfigStore().value.listeners.mcpServer.transport).toBe("stdio");
      const status = daemon.getListenersStatus().mcpServer;
      expect(status.running).toBe(false);
      expect(status.error).toMatch(/stdio/i);
      expect(status.error).toMatch(/http/i);
      expect(process.stdin.listenerCount("data")).toBe(stdinDataListenersBefore);

      // A hot reload with the same config fails the same way instead of hanging.
      await expect(daemon.syncListenersFromConfig()).rejects.toThrow(/stdio/i);
    } finally {
      await daemon.stop();
    }
    // 60 s on every platform (Windows' default, vitest.config.ts): room for the 15 s guard and a
    // slow stop after it, so a real hang fails on the guard's message, not on this limit.
  }, 60_000);
});
