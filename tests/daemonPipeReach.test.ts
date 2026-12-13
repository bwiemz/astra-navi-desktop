import type * as NodeChildProcess from "node:child_process";
import type * as NodeNet from "node:net";
import { chmodSync, linkSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whether her daemon is running, as her CLI finds out: no daemon is said to be running only when
 * that is certain, and a check that could not be made is never taken for that.
 *
 * On Windows the daemon listens on a named pipe, and a client checks (with Windows' own
 * PowerShell, which compiles a little C# once per process) that the pipe's server runs as this
 * account before it sends the daemon's token. That check used to run before every connection, even when
 * no pipe was there; and a check that failed or timed out was read as "not running", so
 * `astra recovery-key use` and every command that falls back to a copy of her own went ahead
 * beside a daemon that was running.
 *
 * Here Windows is stood in for: the platform is forced, a pipe name is served by a socket in a
 * temporary folder (on a real Windows, by the pipe itself), and Windows' own whoami.exe and
 * PowerShell are stood in by answers the test chooses. Nothing is started for real.
 */

const SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER_SID = "S-1-5-21-4444444444-5555555555-6666666666-1002";
const TOKEN = "t".repeat(64);

const fake = vi.hoisted(() => ({
  /** The real platform, read before any test forces another. */
  realWin32: process.platform === "win32",
  /** Where a pipe name is served by a socket (not on a real Windows). */
  pipeDir: "",
  /** Each pipe PowerShell was asked about, in order, with the bytes its server had then. */
  asked: [] as { pipe: string; bytesSeen: number }[],
  /** What PowerShell answers: the owner's SID, or a failure. */
  powershell: "ours" as "ours" | "theirs" | "timeout",
  /** Bytes the stood-in server has received so far. */
  bytesSeen: 0,
  /** How many PowerShells were started. */
  started: 0,
}));

const PIPE_PREFIX = "\\\\.\\pipe\\";

/** Where a pipe name is served: itself on a real Windows, a socket in the test's folder elsewhere. */
function servedAt(path: string): string {
  if (fake.realWin32 || !path.startsWith(PIPE_PREFIX)) return path;
  return join(fake.pipeDir, path.slice(PIPE_PREFIX.length));
}

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeNet>();
  return {
    ...actual,
    createConnection: (path: string, ...rest: [() => void] | []) =>
      actual.createConnection(servedAt(path), ...rest),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const { FakePipeOwnerPowerShell } = await import("./helpers/fakePipeOwnerPowerShell.ts");
  const isPowerShell = (file: unknown): boolean =>
    typeof file === "string" && file.toLowerCase().endsWith("\\powershell.exe");
  const isWhoami = (file: unknown): boolean =>
    typeof file === "string" && file.toLowerCase().endsWith("\\whoami.exe");
  const spawn = (...args: Parameters<typeof actual.spawn>): unknown => {
    if (!isPowerShell(args[0])) return actual.spawn(...args);
    fake.started += 1;
    return new FakePipeOwnerPowerShell((pipe) => {
      fake.asked.push({ pipe, bytesSeen: fake.bytesSeen });
      if (fake.powershell === "timeout") {
        // What a check that runs out of time ends in: the helper kills PowerShell. (The helper's
        // own timer is tested in tests/windowsPipeOwner.test.ts.)
        return { exit: { code: null, signal: "SIGTERM" } };
      }
      return { sid: fake.powershell === "ours" ? SID : OTHER_SID };
    });
  };
  const execFileSync = (...args: Parameters<typeof actual.execFileSync>): unknown => {
    if (isWhoami(args[0])) return `"desktop-0\\zorbly","${SID}"\r\n`;
    return actual.execFileSync(...args);
  };
  return { ...actual, spawn, execFileSync };
});

import { createServer, type Server } from "node:net";
import { runCli, type CliOutputStream } from "../src/cli/index.ts";
import type { OsKeyringProbeResult } from "../src/core/secrets.ts";
import { DaemonIpcClient, DaemonNotRunningError } from "../src/daemon/ipcServer.ts";
import { resetWindowsPipeOwnerHelperForTest } from "../src/daemon/windowsPipeOwner.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const ENV_KEYS = ["SystemRoot", "SYSTEMROOT"] as const;
const savedEnv = new Map<string, string | undefined>();
const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  fake.pipeDir = tempDir("astra-pipes-");
  fake.asked = [];
  fake.powershell = "ours";
  fake.bytesSeen = 0;
  fake.started = 0;
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(async () => {
  await resetWindowsPipeOwnerHelperForTest();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function onWindows(): void {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  process.env["SystemRoot"] = "C:\\Windows";
}

/** A pipe name of its own for each test. */
function pipeName(): string {
  return `${PIPE_PREFIX}astranavi-daemon-test-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Serves `pipe`: counts what it is sent and answers each request line with `{"result":"pong"}`,
 * or, with `hangUp`, closes the connection instead (a daemon that is stopping).
 */
async function serve(
  pipe: string,
  options: { hangUp?: boolean } = {},
): Promise<{ lines: string[] }> {
  const lines: string[] = [];
  const server = createServer((socket) => {
    let buffered = "";
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      fake.bytesSeen += chunk.length;
      buffered += chunk.toString("utf8");
      let nl = buffered.indexOf("\n");
      while (nl >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        nl = buffered.indexOf("\n");
        lines.push(line);
        if (options.hangUp) {
          socket.destroy();
          return;
        }
        const id = (JSON.parse(line) as { id: number }).id;
        socket.write(`${JSON.stringify({ id, result: "pong" })}\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(servedAt(pipe), () => done());
  });
  return { lines };
}

function tokenFile(): string {
  const file = join(tempDir("astra-token-"), "daemon.token");
  writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
  return file;
}

function capture(isTTY = false): { stream: CliOutputStream; text: () => string } {
  let text = "";
  return {
    stream: {
      isTTY,
      write: (chunk: string) => {
        text += chunk;
      },
    },
    text: () => text,
  };
}

/** No OS keyring: never the real one. */
const NO_OS_KEYRING: OsKeyringProbeResult = {
  available: false,
  backendName: "none",
  probe: { platform: "win32", safeStorageAvailable: false, hasSecretService: false },
};

function noInput(): NodeJS.ReadableStream {
  const stream = new PassThrough();
  stream.end("");
  return stream;
}

describe("on Windows, a client of her daemon", () => {
  it("finds a missing pipe certain to mean no daemon, without starting PowerShell", async () => {
    onWindows();
    const client = new DaemonIpcClient({ socketPath: pipeName(), tokenFile: tokenFile() });
    await expect(client.connect()).rejects.toBeInstanceOf(DaemonNotRunningError);
    expect(fake.asked).toEqual([]);
  });

  it("checks the owner of a pipe that answers before it sends anything, and only then the token", async () => {
    onWindows();
    const pipe = pipeName();
    const server = await serve(pipe);
    const client = new DaemonIpcClient({ socketPath: pipe, tokenFile: tokenFile() });
    try {
      await expect(client.call("ping")).resolves.toBe("pong");
    } finally {
      await client.close();
    }
    // Asked once, about this pipe, while it had been sent nothing.
    expect(fake.asked).toEqual([{ pipe, bytesSeen: 0 }]);
    expect(server.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      { id: 1, token: TOKEN, method: "ping", params: {} },
    ]);
  });

  it("takes an owner check that timed out for 'cannot tell', never for 'no daemon', and sends nothing", async () => {
    onWindows();
    fake.powershell = "timeout";
    const pipe = pipeName();
    const server = await serve(pipe);
    const client = new DaemonIpcClient({ socketPath: pipe, tokenFile: tokenFile() });
    const failed = await client.connect().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(DaemonNotRunningError);
    expect(fake.asked).toHaveLength(1);
    expect(fake.bytesSeen).toBe(0);
    expect(server.lines).toEqual([]);
  });

  it("refuses a pipe served by another account, sending it nothing", async () => {
    onWindows();
    fake.powershell = "theirs";
    const pipe = pipeName();
    const server = await serve(pipe);
    const client = new DaemonIpcClient({ socketPath: pipe, tokenFile: tokenFile() });
    const failed = await client.call("ping").then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(failed)).toMatch(/does not match/);
    expect(failed).not.toBeInstanceOf(DaemonNotRunningError);
    expect(fake.bytesSeen).toBe(0);
    expect(server.lines).toEqual([]);
  });

  it("checks the pipe once for calls made while it is connecting", async () => {
    onWindows();
    const pipe = pipeName();
    const server = await serve(pipe);
    const client = new DaemonIpcClient({ socketPath: pipe, tokenFile: tokenFile() });
    try {
      await expect(Promise.all([client.call("ping"), client.call("ping")])).resolves.toEqual([
        "pong",
        "pong",
      ]);
    } finally {
      await client.close();
    }
    expect(fake.asked).toHaveLength(1);
    expect(server.lines).toHaveLength(2);
  });

  it("starts PowerShell once for every connection it makes, and checks each one afresh", async () => {
    onWindows();
    const pipe = pipeName();
    const server = await serve(pipe);
    const token = tokenFile();
    for (let i = 0; i < 3; i += 1) {
      const client = new DaemonIpcClient({ socketPath: pipe, tokenFile: token });
      try {
        await expect(client.call("ping")).resolves.toBe("pong");
      } finally {
        await client.close();
      }
    }
    expect(fake.started).toBe(1);
    expect(fake.asked.map((a) => a.pipe)).toEqual([pipe, pipe, pipe]);
    expect(server.lines).toHaveLength(3);
  });

  it("starts a new PowerShell after one that failed, rather than reusing it", async () => {
    onWindows();
    const pipe = pipeName();
    await serve(pipe);
    const token = tokenFile();
    fake.powershell = "timeout";
    const first = new DaemonIpcClient({ socketPath: pipe, tokenFile: token });
    await expect(first.connect()).rejects.toThrow(/SIGTERM/);
    fake.powershell = "ours";
    const second = new DaemonIpcClient({ socketPath: pipe, tokenFile: token });
    try {
      await expect(second.call("ping")).resolves.toBe("pong");
    } finally {
      await second.close();
    }
    expect(fake.started).toBe(2);
  });
});

describe("on Windows, her CLI when it cannot tell whether her daemon is running", () => {
  async function untellable(): Promise<{ pipe: string; token: string }> {
    onWindows();
    fake.powershell = "timeout";
    const pipe = pipeName();
    await serve(pipe);
    return { pipe, token: tokenFile() };
  }

  it("refuses astra recovery-key use, changing nothing", async () => {
    const { pipe, token } = await untellable();
    const dataDir = tempDir("astra-reach-data-");
    writeFileSync(join(dataDir, "key-slots.json"), "{}\n");
    const err = capture();
    const code = await runCli(["recovery-key", "use"], {
      stdout: capture().stream,
      stderr: err.stream,
      stdin: noInput(),
      dataDir,
      osKeyring: () => NO_OS_KEYRING,
      createClient: () => new DaemonIpcClient({ socketPath: pipe, tokenFile: token }),
      createDaemon: () => {
        throw new Error("recovery-key use must not start a daemon");
      },
    });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/Could not tell whether Astra Navi is running/);
    expect(err.text()).toMatch(/Nothing was changed/);
    expect(readdirSync(dataDir)).toEqual(["key-slots.json"]);
    expect(fake.bytesSeen).toBe(0);
  });

  it("runs no copy of her own beside the one that may be running", async () => {
    const { pipe, token } = await untellable();
    let started = 0;
    const err = capture();
    const code = await runCli(["health", "--json"], {
      stdout: capture().stream,
      stderr: err.stream,
      createClient: () => new DaemonIpcClient({ socketPath: pipe, tokenFile: token }),
      createDaemon: () => {
        started += 1;
        throw new Error("no copy of her own may be started here");
      },
    });
    expect(code).toBe(1);
    expect(started).toBe(0);
    expect(err.text()).toMatch(/Could not tell whether Astra Navi is running/);
  });

  it("says in astra daemon status that it cannot tell, and why, not that she is stopped", async () => {
    const { pipe, token } = await untellable();
    const out = capture();
    const code = await runCli(["daemon", "status", "--json"], {
      stdout: out.stream,
      stderr: capture().stream,
      createClient: () => new DaemonIpcClient({ socketPath: pipe, tokenFile: token }),
    });
    expect(code).toBe(2);
    const status = JSON.parse(out.text()) as { running: unknown; reason?: unknown };
    expect(status.running).toBeNull();
    expect(String(status.reason)).toMatch(/\S/);
  });

  it("says in astra daemon status that it cannot tell when her daemon hangs up unasked", async () => {
    onWindows();
    const pipe = pipeName();
    await serve(pipe, { hangUp: true });
    const out = capture();
    const code = await runCli(["daemon", "status", "--json"], {
      stdout: out.stream,
      stderr: capture().stream,
      createClient: () => new DaemonIpcClient({ socketPath: pipe, tokenFile: tokenFile() }),
    });
    expect(code).toBe(2);
    expect(JSON.parse(out.text())).toMatchObject({
      running: null,
      reason: expect.stringMatching(/did not answer/) as unknown,
    });
  });

  it("with no pipe at all goes ahead at once, starting no PowerShell", async () => {
    onWindows();
    const dataDir = tempDir("astra-reach-none-");
    const err = capture();
    const code = await runCli(["recovery-key", "use"], {
      stdout: capture().stream,
      stderr: err.stream,
      stdin: noInput(),
      dataDir,
      osKeyring: () => NO_OS_KEYRING,
      createClient: () => new DaemonIpcClient({ socketPath: pipeName(), tokenFile: tokenFile() }),
    });
    // Past the daemon check: it asks for the key, and none was given.
    expect(code).toBe(1);
    expect(err.text()).toMatch(/No recovery key was given/);
    expect(fake.asked).toEqual([]);
  });
});

describe.skipIf(fake.realWin32)("on Linux and macOS, a client of her daemon", () => {
  it("finds no socket, or a socket nobody listens on, certain to mean no daemon", async () => {
    const dir = tempDir("astra-sock-");
    const missing = new DaemonIpcClient({
      socketPath: join(dir, "daemon.sock"),
      tokenFile: tokenFile(),
    });
    await expect(missing.connect()).rejects.toBeInstanceOf(DaemonNotRunningError);

    // A socket a crashed daemon left behind: there, but nothing listens.
    const stale = join(dir, "stale.sock");
    const server = createServer();
    await new Promise<void>((done) => server.listen(stale, () => done()));
    // Closing a server removes its socket file: keep a copy of it, as a crash would.
    const left = join(dir, "left.sock");
    linkSync(stale, left);
    await new Promise<void>((done) => server.close(() => done()));
    chmodSync(left, 0o600);
    const leftClient = new DaemonIpcClient({ socketPath: left, tokenFile: tokenFile() });
    await expect(leftClient.connect()).rejects.toBeInstanceOf(DaemonNotRunningError);
  });

  it("takes a socket it may not trust for 'cannot tell', never for 'no daemon'", async () => {
    const dir = tempDir("astra-sock-unsafe-");
    const path = join(dir, "daemon.sock");
    const server = createServer();
    servers.push(server);
    await new Promise<void>((done) => server.listen(path, () => done()));
    chmodSync(path, 0o666);
    const client = new DaemonIpcClient({ socketPath: path, tokenFile: tokenFile() });
    const failed = await client.connect().then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(failed)).toMatch(/permissions/);
    expect(failed).not.toBeInstanceOf(DaemonNotRunningError);
  });
});
