import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { getScryptInvocationCount } from "../src/core/cryptoPrimitives.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const SPAWN_STARTED = "tracing:child_process.spawn:start";
/** How often the event loop is looked at, and how late a look must be to count as a block. */
const LOOP_TICK_MS = 100;
const LOOP_BLOCK_MS = 250;
/**
 * How long her boot may run with the event loop free before it counts as hung. A stdio transport
 * that blocks boot waits on stdin, so the loop stays free and this runs out. Time the loop spends
 * blocked by her own synchronous work (scrypt, SQLite, sync file writes, `whoami.exe`) is not
 * counted: on a starved Windows runner that work alone took about 12.8 s of a 15 s wall-clock guard
 * (the boot reports of #246 and #248), and start finished a few seconds later.
 */
const GUARD_FREE_MS = 15_000;
/**
 * The guard also runs out after this long by the clock, whatever the loop did: on a runner so
 * starved that free time barely builds, a boot that is also hung still prints its report before
 * the test's own 90 s limit (50 s, plus the 20 s the report waits for start, plus the stop).
 */
const GUARD_WALL_MS = 50_000;

type SyncSpawn = "execFileSync" | "spawnSync" | "execSync";
const SYNC_SPAWNS: readonly SyncSpawn[] = ["execFileSync", "spawnSync", "execSync"];
/** The builtin's own exports object: replacing a function here, then syncing, reaches every importer. */
const childProcess = createRequire(import.meta.url)("node:child_process") as Record<
  SyncSpawn,
  (...args: unknown[]) => unknown
>;

/**
 * What her boot was doing, for the report printed when the guard runs out; nothing is printed when
 * the test passes. A program started asynchronously comes from Node's own spawn channel. One run
 * synchronously (`whoami.exe` for her pipe's account, on Windows) is not on that channel: those are
 * timed by wrapping child_process's sync functions for the length of the boot.
 */
function watchBoot(): {
  now: () => number;
  /** Time the event loop has been free since the boot began: wall time less its blocks. */
  freeMs: () => number;
  /** Resolves once the loop has been free for `freeMs` in all, or `wallMs` has passed by the clock. */
  untilFree: (freeMs: number, wallMs: number) => Promise<"hung">;
  report: (moments: Record<string, string>) => string;
  end: () => void;
} {
  const startedAt = performance.now();
  const now = (): number => Math.round(performance.now() - startedAt);
  const scryptBefore = getScryptInvocationCount();

  const syncRuns: { what: string; from: number; ms: number; ok: boolean }[] = [];
  const originals = new Map<SyncSpawn, (...args: unknown[]) => unknown>();
  for (const name of SYNC_SPAWNS) {
    const original = childProcess[name];
    originals.set(name, original);
    childProcess[name] = function (this: unknown, ...args: unknown[]): unknown {
      const from = performance.now();
      let ok = false;
      try {
        const out = original.apply(this, args);
        // spawnSync reports a failure in what it returns; the other two throw.
        const result = out as { error?: unknown; status?: number | null } | null;
        ok = name !== "spawnSync" || (result?.error === undefined && result?.status === 0);
        return out;
      } finally {
        const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
        syncRuns.push({
          what: [name, String(args[0]), ...argv].join(" "),
          from: Math.round(from - startedAt),
          ms: Math.round(performance.now() - from),
          ok,
        });
      }
    };
  }
  syncBuiltinESMExports();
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
  let free = 0;
  let waiting: { freeMs: number; wallMs: number; resolve: (hung: "hung") => void } | null = null;
  let lastLook = performance.now();
  const look = setInterval(() => {
    const at = performance.now();
    const since = at - lastLook;
    const late = since - LOOP_TICK_MS;
    if (late > LOOP_BLOCK_MS) blocks.push({ at: now(), ms: Math.round(late) });
    // Only a tick's worth counts as free: anything later than that, the loop was held.
    free += Math.min(since, LOOP_TICK_MS);
    lastLook = at;
    if (waiting && (free >= waiting.freeMs || at - startedAt >= waiting.wallMs)) {
      waiting.resolve("hung");
      waiting = null;
    }
  }, LOOP_TICK_MS);
  look.unref();

  return {
    now,
    freeMs: () => Math.round(free),
    untilFree: (freeMs, wallMs) =>
      new Promise<"hung">((resolve) => {
        waiting = { freeMs, wallMs, resolve };
      }),
    report: (moments) =>
      [
        "",
        "[boot report] her boot ran past the guard. Times are ms from the start of start().",
        ...Object.entries(moments).map(([moment, what]) => `  ${moment}: ${what}`),
        `  scrypt runs: ${getScryptInvocationCount() - scryptBefore}`,
        `  programs started (${children.length}):`,
        ...children.map(
          (child) =>
            `    ${child.from} -> ${child.to === undefined ? "still running" : `${child.to} (${child.how ?? "?"})`}: ${child.what}`,
        ),
        `  programs run synchronously (${syncRuns.length}):`,
        ...syncRuns.map(
          (run) => `    ${run.from}, ${run.ms} ms${run.ok ? "" : " (failed)"}: ${run.what}`,
        ),
        `  event loop blocked over ${LOOP_BLOCK_MS} ms (${blocks.length}):`,
        ...blocks.map((block) => `    ${block.ms} ms, noticed at ${block.at}`),
        "",
      ].join("\n"),
    end: () => {
      clearInterval(look);
      unsubscribe(SPAWN_STARTED, onSpawn);
      for (const [name, original] of originals) childProcess[name] = original;
      syncBuiltinESMExports();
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
    // A 15 s wall-clock guard ran out too (run 49259001511, then #246 and #248): their boot
    // reports showed about 12.8 s of it was the event loop blocked by her own synchronous start
    // work, not a wait. So the guard counts only time the loop was free (GUARD_FREE_MS, capped by
    // the clock at GUARD_WALL_MS), and when it runs out, what her boot was doing is printed.
    const watch = watchBoot();
    const moments: Record<string, string> = {};
    let booted: "booted" | "hung" | undefined;
    try {
      const starting = daemon.start();
      booted = await Promise.race([
        starting.then(() => "booted" as const),
        watch.untilFree(GUARD_FREE_MS, GUARD_WALL_MS),
      ]);
      if (booted === "hung") {
        moments["guard ran out"] =
          `${watch.now()} (loop free for ${watch.freeMs()}), with pending: ${pendingWork() || "nothing"}`;
        // A start that is only slow still finishes: given 20 s more, it says which this was.
        moments["start"] = await Promise.race([
          starting.then(
            () => `finished at ${watch.now()} (loop free for ${watch.freeMs()})`,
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
    // 90 s on every platform: room for the guard (15 s of free loop, at most 50 s by the clock),
    // the 20 s the report waits for start after it and a slow stop, so a real hang fails on the
    // guard's message, not on this limit.
  }, 90_000);
});
