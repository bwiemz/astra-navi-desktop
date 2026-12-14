import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const SPAWN_STARTED = "tracing:child_process.spawn:start";
/** How often the event loop is looked at, and how late a look must be to count as a block. */
const LOOP_TICK_MS = 100;
const LOOP_BLOCK_MS = 250;

/**
 * What her boot was doing, for the report printed when the guard runs out; nothing is printed when
 * the test passes. A program started asynchronously comes from Node's own spawn channel. One run
 * synchronously (`whoami.exe` for her pipe's account, on Windows) is not on that channel, and shows
 * instead as a block of the event loop, since nothing else runs while it does.
 */
function watchBoot(): {
  now: () => number;
  report: (moments: Record<string, string>) => string;
  end: () => void;
} {
  const startedAt = performance.now();
  const now = (): number => Math.round(performance.now() - startedAt);
  const children: { what: string; from: number; to?: number; how?: string }[] = [];
  const onSpawn = (message: unknown): void => {
    const { process: child, options } = message as {
      process?: ChildProcess;
      options?: { file?: string; args?: readonly string[] };
    };
    const entry: (typeof children)[number] = {
      what: [options?.file ?? "?", ...(options?.args ?? []).slice(1)].join(" "),
      from: now(),
    };
    children.push(entry);
    child?.once("exit", (code, signal) => {
      entry.to = now();
      entry.how = signal ?? `code ${String(code)}`;
    });
  };
  subscribe(SPAWN_STARTED, onSpawn);

  const blocks: { at: number; ms: number }[] = [];
  let lastLook = performance.now();
  const look = setInterval(() => {
    const late = performance.now() - lastLook - LOOP_TICK_MS;
    if (late > LOOP_BLOCK_MS) blocks.push({ at: now(), ms: Math.round(late) });
    lastLook = performance.now();
  }, LOOP_TICK_MS);
  look.unref();

  return {
    now,
    report: (moments) =>
      [
        "",
        "[boot report] her boot ran past the guard. Times are ms from the start of start().",
        ...Object.entries(moments).map(([moment, what]) => `  ${moment}: ${what}`),
        `  programs started (${children.length}):`,
        ...children.map(
          (child) =>
            `    ${child.from} -> ${child.to === undefined ? "still running" : `${child.to} (${child.how ?? "?"})`}: ${child.what}`,
        ),
        `  event loop blocked over ${LOOP_BLOCK_MS} ms (${blocks.length}):`,
        ...blocks.map((block) => `    ${block.ms} ms, noticed at ${block.at}`),
        "",
      ].join("\n"),
    end: () => {
      clearInterval(look);
      unsubscribe(SPAWN_STARTED, onSpawn);
    },
  };
}

/** Node's live handles and requests by kind: a program, a file read or a lookup still pending. */
function pendingWork(): string {
  const counts = new Map<string, number>();
  for (const kind of process.getActiveResourcesInfo())
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${kind} x${count}`).join(", ");
}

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
    // Once, start ran past this 15 s guard too (run 49259001511), with nothing in the log to say
    // what it was waiting for: when the guard runs out, what her boot was doing is printed.
    const watch = watchBoot();
    const moments: Record<string, string> = {};
    let booted: "booted" | "hung" | undefined;
    try {
      const starting = daemon.start();
      booted = await Promise.race([
        starting.then(() => "booted" as const),
        new Promise<"hung">((resolve) => {
          setTimeout(() => resolve("hung"), 15_000).unref();
        }),
      ]);
      if (booted === "hung") {
        moments["guard ran out"] = `${watch.now()}, with pending: ${pendingWork() || "nothing"}`;
        // A start that is only slow still finishes: given 20 s more, it says which this was.
        moments["start"] = await Promise.race([
          starting.then(
            () => `finished at ${watch.now()}`,
            (error: unknown) => `failed at ${watch.now()}: ${String(error)}`,
          ),
          new Promise<string>((resolve) => {
            setTimeout(() => resolve(`still running at ${watch.now()}`), 20_000).unref();
          }),
        ]);
      }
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
      const stopFrom = watch.now();
      try {
        await daemon.stop();
      } finally {
        // Printed even when the stop throws, the run it was needed for.
        if (booted === "hung") {
          moments["stop"] = `${stopFrom} -> ${watch.now()}`;
          process.stderr.write(watch.report(moments));
        }
        watch.end();
      }
    }
    // 90 s on every platform: room for the 15 s guard, the 20 s the report waits for start after
    // it and a slow stop, so a real hang fails on the guard's message, not on this limit.
  }, 90_000);
});
