import { spawn, type ChildProcess } from "node:child_process";
import type { GameWatch } from "../../core/gameWatch.ts";
import { endsWithTheApp } from "../../core/helperLifeline.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import { windowsSystemProgram } from "../../core/windowsPrograms.ts";

export class SdftRunAbortedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SdftRunAbortedError";
  }
}

function killPosixGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Group may already be gone or process not a group leader.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

export function terminateTrainerChild(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === "win32") {
    if (typeof pid === "number" && pid > 0) {
      let taskkillPath: string | null;
      try {
        taskkillPath = windowsSystemProgram("taskkill.exe", process.env);
      } catch {
        taskkillPath = null;
      }
      if (taskkillPath) {
        try {
          const killer = spawn(taskkillPath, ["/T", "/F", "/PID", String(pid)], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.once("error", () => {
            try {
              child.kill("SIGTERM");
            } catch {
              // already exited
            }
          });
          killer.unref?.();
          return;
        } catch {
          // Fall through to direct kill.
        }
      }
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
    return;
  }

  if (typeof pid === "number" && pid > 0) {
    killPosixGroup(pid, "SIGTERM");
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // already exited
  }
  const forceTimer = setTimeout(() => {
    if (typeof pid === "number" && pid > 0) {
      killPosixGroup(pid, "SIGKILL");
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 1_500);
  forceTimer.unref?.();
}

export function spawnTrainerWithAbort(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBufferBytes: number;
    signal: AbortSignal;
    onChild?: (child: ChildProcess | null) => void;
  },
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal.aborted) {
    const reason =
      typeof options.signal.reason === "string"
        ? options.signal.reason
        : options.signal.reason instanceof Error
          ? options.signal.reason.message
          : "user activity resumed";
    return Promise.reject(new SdftRunAbortedError(reason));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const detached = process.platform !== "win32";
    const child = endsWithTheApp(
      spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        detached,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }),
      { group: detached },
    );
    options.onChild?.(child);
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let abortedReason: string | null = null;

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onAbort);
      options.onChild?.(null);
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onAbort = (): void => {
      abortedReason =
        typeof options.signal.reason === "string"
          ? options.signal.reason
          : options.signal.reason instanceof Error
            ? options.signal.reason.message
            : "user activity resumed";
      terminateTrainerChild(child);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      abortedReason = null;
      terminateTrainerChild(child);
      finishErr(new Error(`Overnight SDFT trainer timed out after ${options.timeoutMs} ms.`));
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    const capture = (target: Buffer[], chunk: Buffer, kind: "stdout" | "stderr"): void => {
      if (kind === "stdout") {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= options.maxBufferBytes) target.push(chunk);
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes <= options.maxBufferBytes) target.push(chunk);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => capture(stdoutChunks, chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderrChunks, chunk, "stderr"));

    child.once("error", (err) => {
      if (abortedReason !== null) {
        finishErr(new SdftRunAbortedError(abortedReason));
        return;
      }
      finishErr(err);
    });
    child.once("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortedReason !== null || options.signal.aborted) {
        if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
          killPosixGroup(child.pid, "SIGKILL");
        }
        rejectPromise(new SdftRunAbortedError(abortedReason ?? "user activity resumed"));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      rejectPromise(
        new Error(
          `Trainer exited with code=${code ?? "null"} signal=${sig ?? "null"}: ${stderr.slice(-300)}`,
        ),
      );
    });
  });
}

export interface SdftActivityWatcherOptions {
  minIdleMinutes: number;
  checkIntervalMs: number;
  signal: AbortSignal;
  getOsEventBus: () => OsContextEventBus | null;
  getGameWatch: () => GameWatch | null;
  isLocked: () => boolean;
  isHandsOff: () => boolean;
  isConversationActive: () => boolean;
  probeOvernightWindow?: () => Promise<{
    userIdleMinutes?: number;
    onAcPower?: boolean;
    gameActive?: boolean;
    conversationActive?: boolean;
  }>;
  onAbort: (reason: string) => void;
}

/** Subscribes to OS idle/lock/game/voice events and periodic window checks to abort active training. */
export function startSdftActivityWatcher(opts: SdftActivityWatcherOptions): () => void {
  const minIdleSeconds = Math.max(30, opts.minIdleMinutes * 60);
  const osBus = opts.getOsEventBus();
  const unsubOsBus = osBus
    ? osBus.subscribe((ev) => {
        if (ev.snapshot.screenLocked) {
          opts.onAbort("screen locked");
          return;
        }
        if (ev.snapshot.gamingActive) {
          opts.onAbort("game became active");
          return;
        }
        if (ev.snapshot.voiceActive) {
          opts.onAbort("voice session became active");
          return;
        }
        const idleDropped =
          (ev.snapshot.idleSignal !== "none" && ev.snapshot.idleSeconds < minIdleSeconds) ||
          (ev.previous !== null &&
            ev.previous.idleSeconds >= minIdleSeconds &&
            ev.snapshot.idleSeconds < ev.previous.idleSeconds);
        if (idleDropped) {
          opts.onAbort("user activity resumed");
        }
      })
    : null;
  let watcherBusy = false;
  const intervalMs = Math.max(25, Math.trunc(opts.checkIntervalMs));
  const timer = setInterval(() => {
    if (opts.signal.aborted || watcherBusy) return;
    if (opts.isLocked()) {
      opts.onAbort("encrypted storage or screen locked");
      return;
    }
    if (opts.isHandsOff()) {
      opts.onAbort("hands-off mode enabled");
      return;
    }
    if (opts.isConversationActive()) {
      opts.onAbort("conversation became active");
      return;
    }
    if (opts.getGameWatch()?.current()) {
      opts.onAbort("game became active");
      return;
    }
    if (!opts.probeOvernightWindow) return;
    watcherBusy = true;
    void opts
      .probeOvernightWindow()
      .then((probe) => {
        if (opts.signal.aborted) return;
        if (probe.userIdleMinutes !== undefined && probe.userIdleMinutes < opts.minIdleMinutes) {
          opts.onAbort("user activity resumed");
        } else if (probe.conversationActive === true) {
          opts.onAbort("conversation became active");
        } else if (probe.gameActive === true) {
          opts.onAbort("game became active");
        } else if (probe.onAcPower === false) {
          opts.onAbort("AC power disconnected");
        }
      })
      .catch(() => undefined)
      .finally(() => {
        watcherBusy = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    unsubOsBus?.();
  };
}
