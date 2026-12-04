import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { assertFileExists, REPO_ROOT } from "../../helpers/contractProbe.ts";
import type { IsolatedE2eEnv } from "./envIsolation.ts";

export interface AstraCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface AstraCliResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  json<T = unknown>(): T;
}

function killChildProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct kill if process group no longer exists or EPERM
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if process already exited
  }
}

function destroyChildPipes(child: ReturnType<typeof spawn>): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();
}

function terminateChild(child: ReturnType<typeof spawn>, isClosed: () => boolean): Promise<void> {
  if (isClosed()) {
    return Promise.resolve();
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    killChildProcessTree(child, "SIGKILL");
    destroyChildPipes(child);
    return Promise.resolve();
  }
  return new Promise((resolveDone) => {
    let settled = false;
    let exitPipeTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;

    const onClose = (): void => {
      finish();
    };

    const onExit = (): void => {
      if (exitPipeTimer) return;
      exitPipeTimer = setTimeout(() => {
        if (!settled && !isClosed()) {
          killChildProcessTree(child, "SIGKILL");
          destroyChildPipes(child);
        }
        finish();
      }, 150);
      exitPipeTimer.unref();
    };

    const forceTimer = setTimeout(() => {
      if (isClosed()) {
        finish();
        return;
      }
      killChildProcessTree(child, "SIGKILL");
      destroyChildPipes(child);
      postKillTimer = setTimeout(() => {
        finish();
      }, 500);
      postKillTimer.unref();
    }, 1_500);
    forceTimer.unref();

    function finish(): void {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      if (exitPipeTimer) clearTimeout(exitPipeTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      child.removeListener("close", onClose);
      child.removeListener("exit", onExit);
      resolveDone();
    }

    child.once("close", onClose);
    child.once("exit", onExit);

    killChildProcessTree(child, "SIGTERM");
  });
}

export async function runNodeScript(
  env: IsolatedE2eEnv,
  scriptPath: string,
  args: readonly string[],
  options: AstraCliOptions = {},
): Promise<AstraCliResult> {
  const absScript = isAbsolute(scriptPath) ? scriptPath : resolve(REPO_ROOT, scriptPath);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const startedAt = Date.now();

  const child = spawn(process.execPath, [absScript, ...args], {
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    cwd: options.cwd ?? env.workspaceDir,
    env: env.env(options.env),
  });

  let closed = false;

  env.onDispose(async () => {
    await terminateChild(child, () => closed);
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  // Ignore benign EPIPE / ERR_STREAM_DESTROYED when the child exits before consuming all stdin.
  child.stdin?.on("error", () => undefined);
  if (options.stdin !== undefined) {
    child.stdin?.write(options.stdin, "utf8");
  }
  child.stdin?.end();

  return new Promise<AstraCliResult>((resolveResult, rejectResult) => {
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeDestroyTimer: ReturnType<typeof setTimeout> | undefined;

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      killChildProcessTree(child, "SIGTERM");
      killEscalationTimer = setTimeout(() => {
        if (!closed) {
          killChildProcessTree(child, "SIGKILL");
        }
        pipeDestroyTimer = setTimeout(() => {
          if (!settled) {
            destroyChildPipes(child);
          }
        }, 200);
        pipeDestroyTimer.unref();
      }, 1_500);
      killEscalationTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (pipeDestroyTimer) clearTimeout(pipeDestroyTimer);
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      closed = true;
      cleanupTimers();
      rejectResult(error);
    });

    child.once("close", (exitCode, signal) => {
      closed = true;
      if (settled) return;
      settled = true;
      cleanupTimers();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const durationMs = Date.now() - startedAt;
      resolveResult({
        exitCode,
        signal,
        stdout,
        stderr,
        durationMs,
        json<T = unknown>(): T {
          return JSON.parse(stdout) as T;
        },
      });
    });
  });
}

export async function runAstraCli(
  env: IsolatedE2eEnv,
  args: readonly string[],
  options: AstraCliOptions = {},
): Promise<AstraCliResult> {
  const absCli = assertFileExists("src/cli/index.ts", "AstraCli");
  return runNodeScript(env, absCli, args, options);
}
