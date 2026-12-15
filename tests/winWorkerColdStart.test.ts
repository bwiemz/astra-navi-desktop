import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { PersistentWinWorker } from "../src/core/platform/windows.ts";

/**
 * Her hands' worker on Windows answers its first request only once it has started: PowerShell's
 * own start and the script's compile. On a busy PC with a fresh profile that took some 10 s, the
 * usual limit for a request: the worker was killed while starting, the next request started
 * another, and no request was ever answered. A worker that has not answered yet gets more time.
 */

interface FakeWorker extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  exitCode: number | null;
  kill: () => boolean;
}

/** A worker that answers each request `delayMs` after it is asked. */
function slowWorker(delayMs: number, spawned: { count: number }): FakeWorker {
  spawned.count += 1;
  const worker = new EventEmitter() as FakeWorker;
  worker.stdin = new PassThrough();
  worker.stdout = new PassThrough();
  worker.stderr = new PassThrough();
  worker.killed = false;
  worker.exitCode = null;
  worker.kill = () => {
    worker.killed = true;
    worker.exitCode = 1;
    worker.emit("exit", null, "SIGTERM");
    return true;
  };
  let buffered = "";
  worker.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (let nl = buffered.indexOf("\n"); nl !== -1; nl = buffered.indexOf("\n")) {
      const { id } = JSON.parse(buffered.slice(0, nl)) as { id: string };
      buffered = buffered.slice(nl + 1);
      setTimeout(() => {
        if (!worker.killed)
          worker.stdout.write(`${JSON.stringify({ id, ok: true, data: "ok" })}\n`);
      }, delayMs);
    }
  });
  return worker;
}

describe("her hands' worker on Windows", () => {
  it("is given time to start before its first answer, and the usual limit after it", async () => {
    const spawned = { count: 0 };
    const worker = new PersistentWinWorker({
      command: "powershell.exe",
      args: ["-File", "win_hands.ps1", "-Serve"],
      requestTimeoutMs: 60,
      startAllowanceMs: 1_000,
      spawnProcess: () => slowWorker(200, spawned) as never,
    });
    try {
      // Starting: answered at 200 ms, past the 60 ms limit, within the allowance.
      expect(await worker.call("layout", {})).toBe("ok");
      // Started: the same 200 ms is now too long, as a hung worker's is.
      await expect(worker.call("layout", {})).rejects.toThrow(/timed out/);
      expect(spawned.count).toBe(1);
    } finally {
      worker.dispose();
    }
  });

  it("handles async stdin write EPIPE during cold-start dispose without an uncaught exception", async () => {
    let killCalled = false;
    const worker = new PersistentWinWorker({
      command: "powershell.exe",
      args: ["-File", "win_hands.ps1", "-Serve"],
      requestTimeoutMs: 500,
      startAllowanceMs: 1_000,
      spawnProcess: () => {
        const fake = new EventEmitter() as FakeWorker;
        fake.stdin = new PassThrough();
        fake.stdout = new PassThrough();
        fake.stderr = new PassThrough();
        fake.killed = false;
        fake.exitCode = null;
        fake.kill = () => {
          killCalled = true;
          fake.killed = true;
          fake.exitCode = 1;
          const epipe = Object.assign(new Error("write EPIPE"), {
            code: "EPIPE",
            errno: -4047,
            syscall: "write",
          });
          // Simulate Windows named-pipe async EPIPE firing after proc.kill().
          queueMicrotask(() => {
            fake.stdin.emit("error", epipe);
          });
          fake.emit("exit", 1, null);
          return true;
        };
        return fake as never;
      },
    });

    const pending = worker.call("layout", {});
    worker.dispose();
    await expect(pending).rejects.toThrow(/disposed|exited|EPIPE/i);
    await new Promise((r) => setTimeout(r, 20));
    expect(killCalled).toBe(true);
  });
});
