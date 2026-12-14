/**
 * The PowerShell that tells a client who serves the daemon's pipe on Windows. It compiles a small
 * C# type to ask, which takes seconds, and once took more than the 20 s limit on a busy CI
 * runner. It used to be started and compiled again for every connect; now one per process
 * answers every check over stdin/stdout. Most of these tests stand in for PowerShell
 * (tests/helpers/fakePipeOwnerPowerShell.ts). The last runs the real script against a real pipe,
 * on Windows only (the Windows CI unit job runs it).
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { windowsSystemProgram } from "../src/core/windowsPrograms.ts";
import { resolveCurrentWindowsUserSid } from "../src/daemon/ipcServer.ts";
import {
  PIPE_OWNER_HELPER_SCRIPT,
  queryWindowsPipeServerOwnerSid,
  spawnPipeOwnerPowerShell,
  WindowsPipeOwnerHelper,
  type PipeOwnerChild,
} from "../src/daemon/windowsPipeOwner.ts";
import { fakePipeOwnerSpawn, type FakeAnswer } from "./helpers/fakePipeOwnerPowerShell.ts";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const PIPE_A = "\\\\.\\pipe\\astranavi-daemon-a";
const PIPE_B = "\\\\.\\pipe\\astranavi-daemon-b";

const owner = (): FakeAnswer => ({ sid: SID });

describe("the pipe owner helper", () => {
  it("starts PowerShell once and answers every check through it", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    await expect(helper.ownerSid(PIPE_B)).resolves.toBe(SID);
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    expect(helper.startedCount).toBe(1);
    expect(fake.children[0]?.asked).toEqual([PIPE_A, PIPE_B, PIPE_A]);
    expect(fake.started).toEqual([
      {
        file: POWERSHELL,
        args: ["-NoProfile", "-NonInteractive", "-Command", PIPE_OWNER_HELPER_SCRIPT],
      },
    ]);
    helper.close();
  });

  it("compiles the type once, before it reads any pipe, and reads until stdin closes", () => {
    const addType = PIPE_OWNER_HELPER_SCRIPT.indexOf("Add-Type");
    const loop = PIPE_OWNER_HELPER_SCRIPT.indexOf("while ($true)");
    expect(addType).toBeGreaterThan(-1);
    expect(loop).toBeGreaterThan(addType);
    expect(PIPE_OWNER_HELPER_SCRIPT.match(/Add-Type/g)).toHaveLength(1);
    expect(PIPE_OWNER_HELPER_SCRIPT).toContain("[Console]::In.ReadLine()");
    expect(PIPE_OWNER_HELPER_SCRIPT).toContain("if ($null -eq $line) { break }");
    expect(PIPE_OWNER_HELPER_SCRIPT).toContain("GetNamedPipeServerProcessId");
  });

  it("asks about one pipe at a time, in the order asked", async () => {
    const fake = fakePipeOwnerSpawn(() => "silent");
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    const first = helper.ownerSid(PIPE_A);
    const second = helper.ownerSid(PIPE_B);
    await sleep(10);
    const child = fake.children[0];
    expect(child?.asked).toEqual([PIPE_A]);
    child?.reply(`ok ${SID}`);
    await expect(first).resolves.toBe(SID);
    await sleep(10);
    expect(child?.asked).toEqual([PIPE_A, PIPE_B]);
    child?.reply("ok S-1-5-21-9");
    await expect(second).resolves.toBe("S-1-5-21-9");
    helper.close();
  });

  it("refuses a check Windows refused, and keeps the same PowerShell for the next", async () => {
    let refuse = true;
    const fake = fakePipeOwnerSpawn(() =>
      refuse ? { refuse: "All pipe instances are busy." } : owner(),
    );
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(/All pipe instances are busy/);
    refuse = false;
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    expect(helper.startedCount).toBe(1);
    helper.close();
  });

  it("stops a PowerShell that runs out of time, and starts a new one for the next check", async () => {
    let hang = true;
    const fake = fakePipeOwnerSpawn(() => (hang ? "silent" : owner()));
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, {
      spawnFn: fake.spawnFn,
      timeoutMs: 40,
    });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(/took longer than/);
    expect(fake.children[0]?.killed).toBe(true);
    hang = false;
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    expect(helper.startedCount).toBe(2);
    helper.close();
  });

  it("does not refuse a waiting check because the one before it ran out of time", async () => {
    let calls = 0;
    const fake = fakePipeOwnerSpawn(() => (calls++ === 0 ? "silent" : owner()));
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, {
      spawnFn: fake.spawnFn,
      timeoutMs: 60,
    });
    const first = helper.ownerSid(PIPE_A);
    await sleep(25);
    const second = helper.ownerSid(PIPE_B);
    await expect(first).rejects.toThrow(/took longer than/);
    await expect(second).resolves.toBe(SID);
    expect(fake.children[1]?.asked).toEqual([PIPE_B]);
    helper.close();
  });

  it("refuses the check of a PowerShell that ends, with what it wrote, and starts anew", async () => {
    let die = true;
    const fake = fakePipeOwnerSpawn(() =>
      die
        ? { exit: { code: 1, stderr: "Add-Type : Cannot add type. Compilation errors." } }
        : owner(),
    );
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    const failed = helper.ownerSid(PIPE_A);
    await expect(failed).rejects.toThrow(/ended with exit code 1/);
    await expect(failed).rejects.toThrow(/Cannot add type/);
    die = false;
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    expect(helper.startedCount).toBe(2);
    helper.close();
  });

  it("keeps what PowerShell wrote to stderr even when it arrives after the exit", async () => {
    const fake = fakePipeOwnerSpawn(() => ({
      exit: { code: 1, stderr: "Add-Type : Cannot add type.", stderrAfterExit: true },
    }));
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(
      /ended with exit code 1: Add-Type : Cannot add type\./,
    );
    helper.close();
  });

  it("never credits a late answer from a stopped PowerShell to the next pipe's check", async () => {
    const fake = fakePipeOwnerSpawn(() => "silent");
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, {
      spawnFn: fake.spawnFn,
      timeoutMs: 40,
    });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(/took longer than/);
    const next = helper.ownerSid(PIPE_B);
    await sleep(10);
    const [stopped, current] = fake.children;
    expect(stopped?.killed).toBe(true);
    expect(current?.asked).toEqual([PIPE_B]);
    // The stopped one answers at last, with the SID that suits it.
    stopped?.reply("ok S-1-5-21-6666666666-6666666666-6666666666-500");
    await sleep(10);
    current?.reply(`ok ${SID}`);
    await expect(next).resolves.toBe(SID);
    helper.close();
  });

  it("moves a waiting check to a new PowerShell when the one answering ends", async () => {
    let calls = 0;
    const fake = fakePipeOwnerSpawn(() =>
      calls++ === 0 ? { exit: { code: 1, stderr: "boom" } } : owner(),
    );
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    const first = helper.ownerSid(PIPE_A);
    const second = helper.ownerSid(PIPE_B);
    await expect(first).rejects.toThrow(/boom/);
    await expect(second).resolves.toBe(SID);
    expect(fake.children[1]?.asked).toEqual([PIPE_B]);
    helper.close();
  });

  it.each([
    ["a bare SID", SID],
    ["an ok that is not a SID", "ok S-1-5-21-1 ; echo forged"],
    ["anything else", "Hello"],
  ])("stops a PowerShell that answers with %s", async (_what, line) => {
    const fake = fakePipeOwnerSpawn(() => ({ raw: line }));
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(/not one/);
    expect(fake.children[0]?.killed).toBe(true);
    helper.close();
  });

  it("passes on an empty SID for the caller to refuse", async () => {
    const fake = fakePipeOwnerSpawn(() => ({ raw: "ok " }));
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe("");
    helper.close();
  });

  it("refuses the check when PowerShell cannot be started", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, {
      spawnFn: (file, args) => {
        fake.spawnFn(file, args);
        const child = fake.children.at(-1);
        if (!child) throw new Error("no stand-in was made");
        setImmediate(() => child.emit("error", new Error("spawn powershell.exe ENOENT")));
        return child;
      },
    });
    // The start fails before the stand-in's answer could arrive; that answer is then ignored.
    const result = helper.ownerSid(PIPE_A);
    await expect(result).rejects.toThrow(/could not be started \(spawn powershell.exe ENOENT\)/);
    helper.close();
  });

  it("lets PowerShell go once idle, by closing its stdin, and never holds the process open", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn, idleMs: 30 });
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    const child = fake.children[0];
    expect(child?.unrefCalled).toBe(true);
    expect(child?.ended).toBe(false);
    await sleep(80);
    expect(child?.ended).toBe(true);
    expect(child?.killed).toBe(false);
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    expect(helper.startedCount).toBe(2);
    helper.close();
  });

  it("refuses unanswered checks when closed, killing a PowerShell still at work", async () => {
    const fake = fakePipeOwnerSpawn(() => "silent");
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    const asking = helper.ownerSid(PIPE_A);
    const waiting = helper.ownerSid(PIPE_B);
    await sleep(10);
    helper.close();
    await expect(asking).rejects.toThrow(/stopped before it answered/);
    await expect(waiting).rejects.toThrow(/stopped before it answered/);
    expect(fake.children[0]?.killed).toBe(true);
  });

  it("resolves close() once the PowerShell it let go has ended, not before", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    const child = fake.children[0];
    let closed = false;
    child?.on("close", () => {
      closed = true;
    });
    await helper.close();
    expect(child?.ended).toBe(true);
    expect(closed).toBe(true);
    expect(child?.killed).toBe(false);
  });

  it("also waits for a PowerShell let go before close(), as after a timeout", async () => {
    const fake = fakePipeOwnerSpawn(() => "silent");
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn, timeoutMs: 20 });
    await expect(helper.ownerSid(PIPE_A)).rejects.toThrow(/longer than/);
    const child = fake.children[0];
    let closed = false;
    child?.on("close", () => {
      closed = true;
    });
    // Killed on the timeout; its "close" is still to come when close() is called.
    expect(child?.killed).toBe(true);
    expect(closed).toBe(false);
    await helper.close();
    expect(closed).toBe(true);
  });

  it("kills a PowerShell that has not ended when close() has waited long enough", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, { spawnFn: fake.spawnFn });
    await expect(helper.ownerSid(PIPE_A)).resolves.toBe(SID);
    const child = fake.children[0];
    // Deaf to its stdin closing, as a PowerShell hung somewhere would be.
    child?.stdin.removeAllListeners("end");
    const started = performance.now();
    await helper.close(50);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(child?.ended).toBe(false);
    expect(child?.killed).toBe(true);
  });

  it("resolves close() at once when it never started PowerShell", async () => {
    const helper = new WindowsPipeOwnerHelper(POWERSHELL, {
      spawnFn: fakePipeOwnerSpawn(owner).spawnFn,
    });
    await expect(helper.close(60_000)).resolves.toBeUndefined();
  });
});

describe("starting PowerShell for real", () => {
  it("starts it in its own folder, hidden, with all three streams piped", () => {
    const calls: { file: string; args: readonly string[]; options: unknown }[] = [];
    const child = spawnPipeOwnerPowerShell(POWERSHELL, ["-NoProfile"], (file, args, options) => {
      calls.push({ file, args, options });
      return fakePipeOwnerSpawn(owner).spawnFn(file, args);
    });
    expect(child).toBeDefined();
    expect(calls).toEqual([
      {
        file: POWERSHELL,
        args: ["-NoProfile"],
        options: {
          cwd: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      },
    ]);
  });
});

describe("queryWindowsPipeServerOwnerSid", () => {
  it("asks Windows' own PowerShell, named from SystemRoot, and lets a PowerShell of its own go", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const env = { SystemRoot: "C:\\Windows", PATH: "C:\\Program Files\\Git\\usr\\bin" };
    await expect(
      queryWindowsPipeServerOwnerSid(PIPE_A, { env, spawnFn: fake.spawnFn }),
    ).resolves.toBe(SID);
    expect(fake.started.map((s) => s.file)).toEqual([POWERSHELL]);
    await sleep(10);
    expect(fake.children[0]?.ended).toBe(true);
    expect(fake.children[0]?.killed).toBe(false);
  });

  it("starts nothing under a SystemRoot that is refused", async () => {
    const fake = fakePipeOwnerSpawn(owner);
    const env = { SystemRoot: "\\\\fileserver\\share\\Windows" };
    await expect(
      queryWindowsPipeServerOwnerSid(PIPE_A, { env, spawnFn: fake.spawnFn }),
    ).rejects.toThrow(/SystemRoot/);
    expect(fake.started).toEqual([]);
  });
});

describe.runIf(process.platform === "win32")("the pipe owner helper, on this Windows", () => {
  it("gives this account's SID for a pipe this process serves, starting PowerShell once for three checks, and ends it when let go", async () => {
    const pipe = `\\\\.\\pipe\\astranavi-owner-test-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
    // Each check opens the pipe for its attributes and closes it again.
    const server = createServer((socket) => socket.on("error", () => undefined));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(pipe, () => resolve());
    });
    const children: PipeOwnerChild[] = [];
    const ended: Promise<{ code: number | null; signal: string | null }>[] = [];
    const helper = new WindowsPipeOwnerHelper(windowsSystemProgram("powershell.exe", process.env), {
      // Started exactly as for real; kept, to see it end.
      spawnFn: (file, args) => {
        const child = spawnPipeOwnerPowerShell(file, args);
        children.push(child);
        ended.push(
          new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))),
        );
        return child;
      },
    });
    try {
      const expected = resolveCurrentWindowsUserSid().toUpperCase();
      const took: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const started = performance.now();
        expect((await helper.ownerSid(pipe)).toUpperCase()).toBe(expected);
        took.push(Math.round(performance.now() - started));
      }
      // Shown in the CI log: the first includes starting PowerShell and compiling the type.
      console.log(`pipe owner checks took ${took.join(" ms, ")} ms`);
      // Still the PowerShell that answered the first: it did not end after answering.
      expect(helper.startedCount).toBe(1);
      // The later checks skip the compile; a busy runner still gets plenty of room.
      expect(Math.max(took[1] ?? Infinity, took[2] ?? Infinity)).toBeLessThan(5_000);
      // Let go while idle, it is told to end by closing its stdin, and it must: the same is how
      // it ends after 30 s idle, and when this process exits. close() would kill it only after
      // longer than the 15 s it is given here, so an end by a signal means it did not end.
      const closing = helper.close(20_000);
      const end = await Promise.race([
        ended[0],
        sleep(15_000).then(() => "still running 15 s after its stdin closed" as const),
      ]);
      expect(end).toEqual({ code: 0, signal: null });
      await closing;
      expect(children).toHaveLength(1);
    } finally {
      await helper.close();
      for (const child of children) child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});

describe("the Windows PowerShell CI starts before the Windows unit tests", () => {
  // The first powershell.exe on a fresh runner, and its first Add-Type, take seconds; started
  // inside a test, that cold start counted against a pipe-owner check's 20 s and ran past it.
  it("is started, with an Add-Type, in verify-windows-unit before vitest runs", () => {
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const jobStart = ci.indexOf("\n  verify-windows-unit:\n");
    expect(jobStart, "ci.yml has no verify-windows-unit job").toBeGreaterThan(-1);
    const nextJob = ci.slice(jobStart + 1).search(/\n {2}[\w-]+:\n/);
    const job = nextJob === -1 ? ci.slice(jobStart) : ci.slice(jobStart, jobStart + 1 + nextJob);
    const warmUp = job.search(
      /run: powershell\.exe -NoProfile -NonInteractive -Command "Add-Type /,
    );
    expect(
      warmUp,
      "verify-windows-unit no longer starts powershell.exe before the tests",
    ).toBeGreaterThan(-1);
    expect(warmUp).toBeLessThan(job.indexOf("npx vitest run"));
  });
});
