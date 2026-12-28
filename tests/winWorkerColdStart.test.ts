import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    await vi.waitFor(() => {
      expect(killCalled).toBe(true);
    });
  });
});

/**
 * The helper reads a request, answers it and only then reads the next. Six slow browser windows
 * asked at once kept the look's own picture waiting past its limit, and the look failed.
 */
describe("requests that wait for the worker's turn", () => {
  /** A worker that takes one request at a time and, by `ms`, so long for each verb. */
  function serialWorker(ms: Readonly<Record<string, number>>, asked: string[]): FakeWorker {
    const worker = new EventEmitter() as FakeWorker;
    worker.stdin = new PassThrough();
    worker.stdout = new PassThrough();
    worker.stderr = new PassThrough();
    worker.killed = false;
    worker.exitCode = null;
    worker.kill = () => {
      if (worker.killed) return false;
      worker.killed = true;
      worker.exitCode = 1;
      worker.emit("exit", null, "SIGTERM");
      return true;
    };
    let turn = Promise.resolve();
    worker.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const { id, verb } = JSON.parse(line) as { id: string; verb: string };
        turn = turn.then(async () => {
          if (worker.killed) return;
          asked.push(verb);
          await new Promise((resolve) => setTimeout(resolve, ms[verb] ?? 0));
          if (!worker.killed)
            worker.stdout.write(`${JSON.stringify({ id, ok: true, data: verb })}\n`);
        });
      }
    });
    return worker;
  }
  function start(
    ms: Readonly<Record<string, number>>,
    requestTimeoutMs = 5_000,
    startAllowanceMs = 0,
  ) {
    const asked: string[] = [];
    let spawned = 0;
    const worker = new PersistentWinWorker({
      command: "win-hands.exe",
      args: ["--serve"],
      requestTimeoutMs,
      startAllowanceMs,
      spawnProcess: () => {
        spawned += 1;
        return serialWorker(ms, asked) as never;
      },
    });
    return { worker, asked, spawned: () => spawned };
  }

  it("are dropped once their answer is of no use, so the next is not kept waiting", async () => {
    const { worker, asked, spawned } = start({ controls: 150 });
    try {
      const reads = Array.from({ length: 6 }, () => worker.call("controls", {}, 100));
      const settled = Promise.allSettled(reads);
      expect(await worker.call("capture", {})).toBe("capture");
      const answers = await settled;
      // The first had its turn at once and is waited for; the others never reached the helper.
      expect(answers.map((answer) => answer.status)).toEqual([
        "fulfilled",
        ...Array.from({ length: 5 }, () => "rejected"),
      ]);
      expect(asked).toEqual(["controls", "capture"]);
      expect(spawned()).toBe(1);
    } finally {
      worker.dispose();
    }
  });

  it("are all answered in turn when nothing limits them", async () => {
    const { worker, asked } = start({ controls: 20 });
    try {
      const verbs = ["controls", "controls", "click", "capture"];
      expect(await Promise.all(verbs.map((verb) => worker.call(verb, {})))).toEqual(verbs);
      expect(asked).toEqual(verbs);
    } finally {
      worker.dispose();
    }
  });

  it("outlive a request that hung if they only read; a click does not come late", async () => {
    const { worker, asked, spawned } = start({ controls: 60_000 }, 150);
    try {
      const answers = await Promise.allSettled([
        worker.call("controls", {}),
        worker.call("click", {}),
        worker.call("capture", {}),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual(["rejected", "rejected", "fulfilled"]);
      expect(asked).toEqual(["controls", "capture"]);
      expect(spawned()).toBe(2);
    } finally {
      worker.dispose();
    }
  });

  describe("with the real limits", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
    afterEach(() => void vi.useRealTimers());
    /** When each of these requests, asked at once, was answered or failed, in seconds. */
    async function settledAt(worker: PersistentWinWorker, verbs: readonly string[]) {
      const start = Date.now();
      const all = Promise.all(
        verbs.map((verb) =>
          worker.call(verb, {}).then(
            () => ({ ok: true, at: (Date.now() - start) / 1_000 }),
            () => ({ ok: false, at: (Date.now() - start) / 1_000 }),
          ),
        ),
      );
      await vi.advanceTimersByTimeAsync(400_000);
      return await all;
    }

    it("fail together when each new worker hangs as well", async () => {
      const { worker, spawned } = start({ controls: 1e9 }, 10_000, 20_000);
      const settled = await settledAt(worker, Array.from({ length: 8 }, () => "controls"));
      worker.dispose();
      // The first has had all the time a starting worker gets; the others share the next one's.
      expect(settled.map(({ at }) => at)).toEqual([30, ...Array.from({ length: 7 }, () => 40)]);
      expect(settled.some(({ ok }) => ok)).toBe(false);
      expect(spawned()).toBe(2);
    });

    it("are not cut short behind others that are answered in time", async () => {
      const { worker, spawned } = start({ controls: 9_000 }, 10_000, 20_000);
      const settled = await settledAt(worker, Array.from({ length: 5 }, () => "controls"));
      worker.dispose();
      expect(settled).toEqual([9, 18, 27, 36, 45].map((at) => ({ ok: true, at })));
      expect(spawned()).toBe(1);
    });
  });

  it("all fail when the worker is disposed", async () => {
    const { worker } = start({ controls: 60_000 });
    const answers = Promise.allSettled([worker.call("controls", {}), worker.call("capture", {})]);
    worker.dispose();
    expect((await answers).map((answer) => answer.status)).toEqual(["rejected", "rejected"]);
  });
});
