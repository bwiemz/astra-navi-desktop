/**
 * Who serves a Windows named pipe, asked of Windows' own PowerShell.
 *
 * A client checks that her pipe's server runs as this account before it sends the token (see
 * `verifyWindowsPipeServerOwner` in ipcServer.ts). Node cannot ask Windows that, so PowerShell
 * does, with a small C# type (Add-Type) that opens the pipe for its attributes only, reads the
 * server's process id, and gives that process's account SID.
 *
 * Compiling the type starts the C# compiler and takes seconds, and on a busy PC it ran past the
 * 20 s limit. It used to happen on every connect. Now one PowerShell per process compiles it once
 * and then answers each pipe it is asked about over stdin/stdout, so only the first check in a
 * process pays for it. The check itself is the same, and still made afresh at every connect.
 *
 * Nothing is written to disk: a compiled copy kept in a folder another account could write to
 * would run as this one.
 */
import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { windowsSystemProgram } from "../core/windowsPrograms.ts";
import { diagNow, pipeDiag } from "./pipeDiag.ts";

/** The C# that asks: open the pipe (attributes only), its server's process id, its token's user. */
const OWNER_TYPE = `using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
public static class AstraPipeOwner {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetNamedPipeServerProcessId(SafeFileHandle Pipe, out uint ServerProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
  public static string GetOwnerSid(string path) {
    using (var hPipe = CreateFile(path, 0x00000080, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (hPipe.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      uint pid;
      if (!GetNamedPipeServerProcessId(hPipe, out pid)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      IntPtr hProc = OpenProcess(0x1000, false, pid);
      if (hProc == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try {
        IntPtr hTok;
        if (!OpenProcessToken(hProc, 0x0008, out hTok)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
          using (var id = new WindowsIdentity(hTok)) { return id.User != null ? id.User.Value : ""; }
        } finally { CloseHandle(hTok); }
      } finally { CloseHandle(hProc); }
    }
  }
}`;

/**
 * The PowerShell that answers. It compiles the type once, then reads one pipe path per line
 * (UTF-8, base64) and writes one line back for each: `ok <SID>`, or `err <message, base64>` when
 * Windows refused. It ends when its stdin closes, as it does when this process exits.
 */
export const PIPE_OWNER_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::Error.WriteLine('diag ps-start ' + [DateTime]::UtcNow.ToString('o')); [Console]::Error.Flush()
Add-Type -TypeDefinition @"
${OWNER_TYPE}
"@
[Console]::Error.WriteLine('diag compiled ' + [DateTime]::UtcNow.ToString('o')); [Console]::Error.Flush()
$utf8 = [System.Text.Encoding]::UTF8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  [Console]::Error.WriteLine('diag got-line ' + [DateTime]::UtcNow.ToString('o')); [Console]::Error.Flush()
  try {
    $pipePath = $utf8.GetString([System.Convert]::FromBase64String($line.Trim()))
    [Console]::Out.WriteLine('ok ' + [AstraPipeOwner]::GetOwnerSid($pipePath))
  } catch {
    [Console]::Out.WriteLine('err ' + [System.Convert]::ToBase64String($utf8.GetBytes([string]$_.Exception.Message)))
  }
  [Console]::Out.Flush()
}
`;

/**
 * How long one check may take, counted from when it is asked. The first in a process includes
 * starting PowerShell and compiling the type, which takes seconds and more on a busy PC. A check
 * that runs out of time does not connect, and the CLI then stops rather than start a second of
 * her on the same data.
 */
export const PIPE_OWNER_CHECK_TIMEOUT_MS = 20_000;

/** How long PowerShell is kept after its last answer before it is let go. */
export const PIPE_OWNER_HELPER_IDLE_MS = 30_000;

/** How long `close()` waits for a PowerShell it let go to end before it kills it. */
export const PIPE_OWNER_HELPER_CLOSE_WAIT_MS = 5_000;

/** What is used of a started PowerShell; `child_process.spawn` gives one. */
export interface PipeOwnerChild {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(): boolean;
  unref(): void;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export type PipeOwnerSpawn = (file: string, args: readonly string[]) => PipeOwnerChild;

/**
 * How PowerShell is started for real (exported so a Windows test can watch the very child). It
 * works in its own folder: it lives on for a while after its last check, and on Windows a
 * process's working folder cannot be removed while it runs.
 */
export function spawnPipeOwnerPowerShell(
  file: string,
  args: readonly string[],
  start: StartPipeOwnerProcess = (program, programArgs, options) =>
    spawn(program, [...programArgs], options),
): PipeOwnerChild {
  return start(file, args, {
    cwd: win32.dirname(file),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** How a process is started, given to `spawnPipeOwnerPowerShell` by a test that checks how. */
export type StartPipeOwnerProcess = (
  file: string,
  args: readonly string[],
  options: { cwd: string; windowsHide: boolean; stdio: ["pipe", "pipe", "pipe"] },
) => PipeOwnerChild;

const SID_RE = /^S-1-\d+(?:-\d+)*$/;
const STDERR_KEEP = 2048;

interface Ask {
  readonly pipePath: string;
  readonly resolve: (sid: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  /** DIAG: when it was asked and when it was written to PowerShell. */
  readonly askedAt: number;
  writtenAt?: number;
}

/** Lets go of a stream's or a child's hold on the event loop, where it has one. */
function unrefHandle(handle: unknown): void {
  const maybe = handle as { unref?: () => void } | null;
  if (maybe && typeof maybe.unref === "function") maybe.unref();
}

/**
 * One PowerShell that answers pipe-owner checks one at a time, started at the first check and
 * started again after it ends, fails or is let go. It never keeps this process alive on its own:
 * only a check that is waiting for its answer does.
 */
export class WindowsPipeOwnerHelper {
  private child: PipeOwnerChild | null = null;
  private stdoutBuf = "";
  private stderrTail = "";
  private readonly waiting: Ask[] = [];
  private asking: Ask | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Each PowerShell let go that has not ended yet, with when it ends. */
  private readonly leaving = new Map<PipeOwnerChild, Promise<void>>();
  private spawned = 0;
  /** DIAG: the current PowerShell's start, pid, the stderr marks seen, and stdout bytes. */
  private diagSpawnAt = 0;
  private diagPid: number | undefined;
  private diagSeen: Record<string, number> = {};
  private diagStderrBuf = "";
  private diagStdoutBytes = 0;
  private readonly program: string;
  private readonly options: { spawnFn?: PipeOwnerSpawn; timeoutMs?: number; idleMs?: number };

  constructor(
    program: string,
    options: { spawnFn?: PipeOwnerSpawn; timeoutMs?: number; idleMs?: number } = {},
  ) {
    this.program = program;
    this.options = options;
  }

  /** How many PowerShells this helper has started. */
  get startedCount(): number {
    return this.spawned;
  }

  /** The SID of the account that serves `pipePath`, or a rejection saying why it is not known. */
  ownerSid(pipePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timeoutMs = this.options.timeoutMs ?? PIPE_OWNER_CHECK_TIMEOUT_MS;
      const ask: Ask = {
        pipePath,
        resolve,
        reject,
        settled: false,
        askedAt: diagNow(),
        timer: setTimeout(() => this.timedOut(ask, timeoutMs), timeoutMs),
      };
      pipeDiag("ask", {
        pipe: pipePath,
        waiting: this.waiting.length,
        asking: this.asking !== null,
        hasChild: this.child !== null,
        spawned: this.spawned,
      });
      this.waiting.push(ask);
      this.next();
    });
  }

  /**
   * Lets PowerShell go and refuses every check not yet answered. Resolves once every PowerShell
   * this helper let go has ended, killing any still running after `waitMs`; never rejects.
   */
  async close(waitMs = PIPE_OWNER_HELPER_CLOSE_WAIT_MS): Promise<void> {
    pipeDiag("helper-close", { asking: this.asking !== null, waiting: this.waiting.length });
    this.clearIdle();
    // A PowerShell still working on a check may be stuck, so it is killed rather than told to end.
    const stuck = this.asking !== null;
    const pending = [...(this.asking ? [this.asking] : []), ...this.waiting.splice(0)];
    this.asking = null;
    for (const ask of pending) {
      this.settle(ask, new Error("The pipe owner check was stopped before it answered."));
    }
    this.letGo(stuck);
    if (this.leaving.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(this.leaving.values()),
      new Promise<void>((done) => {
        timer = setTimeout(done, waitMs);
      }),
    ]);
    clearTimeout(timer);
    for (const child of this.leaving.keys()) child.kill();
  }

  private next(): void {
    if (this.asking) return;
    const ask = this.waiting.shift();
    if (!ask) {
      this.startIdle();
      return;
    }
    this.clearIdle();
    let child: PipeOwnerChild;
    const newChild = this.child === null;
    try {
      child = this.child ?? this.start();
    } catch (error) {
      this.settle(ask, error instanceof Error ? error : new Error(String(error)));
      this.next();
      return;
    }
    this.asking = ask;
    child.stdin.write(`${Buffer.from(ask.pipePath, "utf8").toString("base64")}\n`);
    ask.writtenAt = diagNow();
    pipeDiag("write", {
      pipe: ask.pipePath,
      sinceAskMs: Math.round(ask.writtenAt - ask.askedAt),
      newChild,
      sinceSpawnMs: Math.round(ask.writtenAt - this.diagSpawnAt),
    });
  }

  private start(): PipeOwnerChild {
    const spawnFn = this.options.spawnFn ?? spawnPipeOwnerPowerShell;
    const spawnBegin = diagNow();
    const child = spawnFn(this.program, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      PIPE_OWNER_HELPER_SCRIPT,
    ]);
    this.spawned += 1;
    this.child = child;
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.diagSpawnAt = diagNow();
    this.diagPid = (child as unknown as { pid?: number }).pid;
    this.diagSeen = {};
    this.diagStderrBuf = "";
    this.diagStdoutBytes = 0;
    const diagPid = this.diagPid;
    const diagSpawnAt = this.diagSpawnAt;
    pipeDiag("spawn", { pid: diagPid, syncMs: Math.round(this.diagSpawnAt - spawnBegin), n: this.spawned });
    (child as unknown as NodeJS.EventEmitter).on("spawn", () => {
      pipeDiag("spawned", { pid: diagPid, sinceSpawnMs: Math.round(diagNow() - diagSpawnAt) });
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.diagStdoutBytes += chunk.length;
      if (this.child === child) this.heard(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_KEEP);
        this.diagStderrBuf += chunk;
        let nl = this.diagStderrBuf.indexOf("\n");
        while (nl !== -1) {
          const line = this.diagStderrBuf.slice(0, nl).replace(/\r$/, "");
          this.diagStderrBuf = this.diagStderrBuf.slice(nl + 1);
          const m = /^diag (\S+) (\S+)$/.exec(line);
          if (m) {
            const since = Math.round(diagNow() - this.diagSpawnAt);
            this.diagSeen[m[1] as string] = since;
            pipeDiag("ps", { pid: diagPid, mark: m[1], psTime: m[2], sinceSpawnMs: since });
          }
          nl = this.diagStderrBuf.indexOf("\n");
        }
      }
    });
    // Writing to a PowerShell that has just ended fails here; its exit says why.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      pipeDiag("child-error", { pid: diagPid, message: error.message, current: this.child === child });
      if (this.child === child) this.ended(`could not be started (${error.message})`);
    });
    // "close", not "exit": "exit" can come before the last of stderr is read, and stderr is
    // where PowerShell says why it ended (a type that would not compile, say).
    child.on("close", (code, signal) => {
      pipeDiag("child-close", {
        pid: diagPid,
        code,
        signal,
        sinceSpawnMs: Math.round(diagNow() - diagSpawnAt),
        current: this.child === child,
      });
      if (this.child === child) {
        this.ended(signal ? `ended on ${signal}` : `ended with exit code ${String(code)}`);
      }
    });
    // Waiting for PowerShell does not keep this process alive; a check's own timer does.
    unrefHandle(child);
    unrefHandle(child.stdin);
    unrefHandle(child.stdout);
    unrefHandle(child.stderr);
    return child;
  }

  private heard(chunk: string): void {
    this.stdoutBuf += chunk;
    let newline = this.stdoutBuf.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuf.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(newline + 1);
      this.answer(line);
      if (!this.child) return;
      newline = this.stdoutBuf.indexOf("\n");
    }
  }

  private answer(line: string): void {
    const ask = this.asking;
    if (ask) {
      const now = diagNow();
      pipeDiag("answer", {
        pipe: ask.pipePath,
        kind: line.slice(0, 3).trim(),
        sinceAskMs: Math.round(now - ask.askedAt),
        sinceWriteMs: ask.writtenAt === undefined ? null : Math.round(now - ask.writtenAt),
        seen: this.diagSeen,
      });
    }
    if (!ask) {
      this.broken(`said something when nothing was asked: ${JSON.stringify(line.slice(0, 80))}`);
      return;
    }
    if (line.startsWith("ok ")) {
      const sid = line.slice(3).trim();
      if (sid === "" || SID_RE.test(sid)) {
        this.asking = null;
        this.settle(ask, null, sid);
        this.next();
        return;
      }
    } else if (line.startsWith("err ")) {
      const why = Buffer.from(line.slice(4).trim(), "base64").toString("utf8").trim();
      this.asking = null;
      this.settle(
        ask,
        new Error(`Windows did not say who serves ${ask.pipePath}: ${why || "no reason given"}`),
      );
      this.next();
      return;
    }
    this.broken(`gave an answer that is not one: ${JSON.stringify(line.slice(0, 80))}`);
  }

  private timedOut(ask: Ask, timeoutMs: number): void {
    if (ask.settled) return;
    const now = diagNow();
    const state = {
      pipe: ask.pipePath,
      wasAsking: this.asking === ask,
      sinceAskMs: Math.round(now - ask.askedAt),
      sinceWriteMs: ask.writtenAt === undefined ? null : Math.round(now - ask.writtenAt),
      hasChild: this.child !== null,
      pid: this.diagPid,
      sinceSpawnMs: Math.round(now - this.diagSpawnAt),
      seen: this.diagSeen,
      stdoutBytes: this.diagStdoutBytes,
      waiting: this.waiting.length,
      spawned: this.spawned,
      stderrTail: this.stderrTail.slice(-600),
    };
    pipeDiag("timeout", state);
    const error = new Error(
      `The check of who serves ${ask.pipePath} took longer than ${String(timeoutMs / 1000)} s. [diag ${JSON.stringify(state)}]`,
    );
    if (this.asking === ask) {
      // PowerShell may be stuck; it is stopped, and the next check starts a new one.
      this.asking = null;
      this.settle(ask, error);
      this.letGo(true);
      this.next();
      return;
    }
    const at = this.waiting.indexOf(ask);
    if (at !== -1) this.waiting.splice(at, 1);
    this.settle(ask, error);
  }

  /** PowerShell ended or could not start: the check it had is refused, the rest go to a new one. */
  private ended(how: string): void {
    const stderr = this.stderrTail.trim();
    this.child = null;
    this.clearIdle();
    const ask = this.asking;
    this.asking = null;
    if (ask) {
      this.settle(
        ask,
        new Error(
          `PowerShell, asked who serves ${ask.pipePath}, ${how}${stderr ? `: ${stderr}` : "."}`,
        ),
      );
    }
    this.next();
  }

  /** PowerShell said something it should not: it is stopped, and its check refused. */
  private broken(what: string): void {
    const ask = this.asking;
    this.asking = null;
    if (ask) this.settle(ask, new Error(`PowerShell, asked who serves ${ask.pipePath}, ${what}.`));
    this.letGo(true);
    this.next();
  }

  private settle(ask: Ask, error: Error | null, sid = ""): void {
    if (ask.settled) return;
    ask.settled = true;
    clearTimeout(ask.timer);
    if (error) ask.reject(error);
    else ask.resolve(sid);
  }

  /** Ends PowerShell: by closing its stdin when it is idle, by killing it when it may be stuck. */
  private letGo(kill = false): void {
    pipeDiag("let-go", { kill, hasChild: this.child !== null, pid: this.diagPid });
    const child = this.child;
    this.child = null;
    this.stdoutBuf = "";
    if (!child) return;
    // Its "close" has not come yet: the one that did would have cleared `this.child`.
    this.leaving.set(
      child,
      new Promise<void>((done) => {
        child.on("close", () => {
          this.leaving.delete(child);
          done();
        });
      }),
    );
    if (kill) child.kill();
    else child.stdin.end();
  }

  private startIdle(): void {
    if (!this.child || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.asking && this.waiting.length === 0) this.letGo();
    }, this.options.idleMs ?? PIPE_OWNER_HELPER_IDLE_MS);
    unrefHandle(this.idleTimer);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

const shared = new Map<string, WindowsPipeOwnerHelper>();

/**
 * The SID of the account the pipe's server runs as, asked of Windows' own PowerShell by full
 * path (see `windowsSystemProgram`): a `powershell.exe` found first on PATH could answer with the
 * SID the check wants to hear. One PowerShell per process answers every check; given a
 * `spawnFn`, a PowerShell of its own is started for this one check and let go after it.
 */
export async function queryWindowsPipeServerOwnerSid(
  pipePath: string,
  options?: { env?: NodeJS.ProcessEnv; spawnFn?: PipeOwnerSpawn },
): Promise<string> {
  const powershell = windowsSystemProgram("powershell.exe", options?.env ?? process.env);
  if (options?.spawnFn) {
    const own = new WindowsPipeOwnerHelper(powershell, { spawnFn: options.spawnFn });
    try {
      return await own.ownerSid(pipePath);
    } finally {
      void own.close();
    }
  }
  let helper = shared.get(powershell);
  if (!helper) {
    helper = new WindowsPipeOwnerHelper(powershell);
    shared.set(powershell, helper);
  }
  return helper.ownerSid(pipePath);
}

/**
 * Lets go of the shared PowerShell and waits for it to end, so a test starts from none and a
 * test file does not leave it running.
 */
export async function resetWindowsPipeOwnerHelperForTest(): Promise<void> {
  const helpers = [...shared.values()];
  shared.clear();
  await Promise.all(helpers.map((helper) => helper.close()));
}
