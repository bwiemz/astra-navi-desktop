import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { readLinuxGpuVram } from "./cardWatch.ts";
import { desktopIdle, type DesktopIdle } from "./idleCheck.ts";
import {
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  type DreamingWindowState,
} from "./memoryDreamer.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import { nvidiaSmiProgram, windowsSystemProgram } from "./windowsPrograms.ts";

const runExecFile = promisify(execFile);

export type CommandRunner = (
  program: string,
  args: readonly string[],
  options?: { signal?: AbortSignal },
) => Promise<string>;

async function defaultRunCommand(
  program: string,
  args: readonly string[],
  options?: { signal?: AbortSignal },
): Promise<string> {
  const { stdout } = await runExecFile(program, args, {
    timeout: 4_000,
    encoding: "utf8",
    windowsHide: true,
    // Her stop ends it: a busy Windows PC took seconds over the battery's PowerShell, which
    // went on running after she had stopped.
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  return stdout;
}

/**
 * Cross-platform AC power check:
 * - Linux: inspects `/sys/class/power_supply/` (`AC*`/`ADP*`/`ACAD*` `online`, `BAT*` `status`).
 *   Desktops without a `BAT*` directory return `true`.
 * - macOS (`darwin`): parses `pmset -g batt`.
 * - Windows (`win32`): queries `Win32_Battery` via Windows' own PowerShell, by its full path
 *   (`BatteryStatus`: 2 = AC); nothing is asked when it cannot be named (see windowsPrograms.ts).
 * Falls back to `true` on desktop hosts with no battery, and when it cannot tell.
 */
export async function isOnAcPower(options?: {
  platform?: NodeJS.Platform;
  powerSupplyDir?: string;
  runCommand?: CommandRunner;
  /** Where `SystemRoot` is read from on Windows; by default this process's. */
  env?: NodeJS.ProcessEnv;
  /** Ends a command still running when aborted (her stop); the answer is then "on AC". */
  signal?: AbortSignal;
}): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  const runner = options?.runCommand ?? defaultRunCommand;
  const signal = options?.signal;
  const run = (program: string, args: readonly string[]): Promise<string> =>
    runner(program, args, signal ? { signal } : undefined);

  if (platform === "linux") {
    const dir = options?.powerSupplyDir ?? "/sys/class/power_supply";
    try {
      const entries = await readdir(dir);
      let hasBattery = false;
      let sawAcOnline: boolean | null = null;
      let sawBatteryCharging: boolean | null = null;

      for (const entry of entries) {
        if (/^(?:AC|ADP|ACAD)/i.test(entry)) {
          const rawOnline = (await readFile(join(dir, entry, "online"), "utf8").catch(() => "")).trim();
          if (rawOnline === "1") sawAcOnline = true;
          else if (rawOnline === "0" && sawAcOnline === null) sawAcOnline = false;
        } else if (entry.startsWith("BAT")) {
          hasBattery = true;
          const status = (await readFile(join(dir, entry, "status"), "utf8").catch(() => "")).trim();
          if (status === "Charging" || status === "Full" || status === "Not charging") {
            sawBatteryCharging = true;
          } else if (status === "Discharging" && sawBatteryCharging === null) {
            sawBatteryCharging = false;
          }
        }
      }

      if (sawAcOnline !== null) return sawAcOnline;
      if (hasBattery && sawBatteryCharging !== null) return sawBatteryCharging;
      return true;
    } catch {
      return true;
    }
  }

  if (platform === "darwin") {
    try {
      const stdout = await run("pmset", ["-g", "batt"]);
      if (/AC Power/i.test(stdout)) return true;
      if (/Battery Power/i.test(stdout)) return false;
      return true;
    } catch {
      return true;
    }
  }

  if (platform === "win32") {
    try {
      const powershell = windowsSystemProgram("powershell.exe", options?.env ?? process.env);
      const stdout = await run(powershell, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object -ExpandProperty BatteryStatus) -join ','",
      ]);
      const statuses = stdout
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      if (statuses.length === 0) return true;
      // CIM Win32_Battery.BatteryStatus: 2 = AC power connected, 1 = discharging on battery.
      if (statuses.some((s) => s === 2 || s === 6 || s === 7 || s === 8 || s === 9)) return true;
      if (statuses.some((s) => s === 1 || s === 4 || s === 5)) return false;
      return true;
    } catch {
      return true;
    }
  }

  return true;
}

export interface DreamingProbeDeps {
  enabled: boolean;
  yieldToGames: boolean;
  gameActive: boolean;
  conversationActive: boolean;
  lastTurnEndedAtMs: number;
  platformAdapter?: PlatformAdapter | null;
  minIdleMinutes?: number;
  nowMs?: () => number;
  isOnAcPowerFn?: () => Promise<boolean>;
  /** Desktop idle time alone (no screen lock reading); `desktopIdleFn` wins when both are given. */
  sessionIdleMsFn?: () => Promise<number | null>;
  desktopIdleFn?: () => Promise<DesktopIdle>;
  readGpuTempFn?: () => Promise<number | null>;
  readGpuVramFn?: () => Promise<{
    freeBytes: number | null;
    totalBytes: number | null;
    busyPercent: number | null;
  } | null>;
  engineFreeVramBytesFn?: () => Promise<number | null>;
  /** Ends the commands the probe started when aborted (her stop). */
  signal?: AbortSignal;
}

async function defaultReadGpuTemp(
  runCommand: CommandRunner = defaultRunCommand,
  signal?: AbortSignal,
): Promise<number | null> {
  // No nvidia-smi that can be named by its full path: the temperature is not known.
  const smi = nvidiaSmiProgram();
  if (smi === null) return null;
  try {
    const out = await runCommand(
      smi,
      ["--query-gpu=temperature.gpu", "--format=csv,noheader,nounits"],
      signal ? { signal } : undefined,
    );
    const nums = out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return nums.length > 0 ? Math.max(...nums) : null;
  } catch {
    return null;
  }
}

export async function probeDreamingWindow(deps: DreamingProbeDeps): Promise<DreamingWindowState> {
  const now = (deps.nowMs ?? (() => Date.now()))();
  const minIdle = deps.minIdleMinutes ?? DEFAULT_DREAM_MIN_IDLE_MINUTES;

  const readDesktopIdle = async (): Promise<DesktopIdle> => {
    if (deps.desktopIdleFn) return deps.desktopIdleFn();
    if (!deps.sessionIdleMsFn) return desktopIdle();
    const idleMs = await deps.sessionIdleMsFn();
    return { idleMs, signal: idleMs === null ? "none" : "desktop" };
  };
  const [onAcPower, desktop, gpuTempC, adapterVram, linuxVram, engineFreeBytes] = await Promise.all(
    [
      deps.isOnAcPowerFn ? deps.isOnAcPowerFn() : isOnAcPower({ signal: deps.signal }),
      readDesktopIdle(),
      deps.readGpuTempFn
        ? deps.readGpuTempFn()
        : defaultReadGpuTemp(defaultRunCommand, deps.signal),
      deps.platformAdapter?.gameDetector.gpuVramStatus?.().catch(() => null) ??
        Promise.resolve(null),
      deps.readGpuVramFn
        ? deps.readGpuVramFn()
        : readLinuxGpuVram()
            .then((v) =>
              v
                ? {
                    freeBytes: v.freeVramBytes,
                    totalBytes: v.totalVramBytes,
                    busyPercent: v.utilizationPercent,
                  }
                : null,
            )
            .catch(() => null),
      deps.engineFreeVramBytesFn
        ? deps.engineFreeVramBytesFn().catch(() => null)
        : Promise.resolve(null),
    ],
  );

  const vramTotalBytes = adapterVram?.totalBytes ?? linuxVram?.totalBytes ?? null;
  const vramFreeBytes = adapterVram?.freeBytes ?? linuxVram?.freeBytes ?? engineFreeBytes ?? null;
  const gpuBusyPercent = linuxVram?.busyPercent ?? null;

  // Minutes since a chat turn really ended; null when there has been none since start, which
  // says nothing about whether anyone is at the desktop.
  const turnIdleMinutes =
    deps.lastTurnEndedAtMs > 0 ? Math.max(0, (now - deps.lastTurnEndedAtMs) / 60_000) : null;
  const desktopIdleMinutes =
    desktop.idleMs !== null && Number.isFinite(desktop.idleMs) ? desktop.idleMs / 60_000 : null;
  // What decides whether the user is away. Unknown means present: a desktop that reports
  // nothing never counts as idle. Only when it reports nothing at all does the last chat count.
  const idleSignal: NonNullable<DreamingWindowState["idleSignal"]> =
    desktopIdleMinutes !== null ? desktop.signal : turnIdleMinutes !== null ? "last-chat" : "none";
  const awayMinutes = desktopIdleMinutes ?? turnIdleMinutes;
  const idleMinutes =
    awayMinutes === null
      ? 0
      : desktopIdleMinutes !== null && turnIdleMinutes !== null
        ? Math.min(desktopIdleMinutes, turnIdleMinutes)
        : awayMinutes;

  const userAway =
    !deps.conversationActive && !deps.gameActive && awayMinutes !== null && awayMinutes >= minIdle;

  const vramYielded = Boolean(deps.yieldToGames && deps.gameActive);

  return {
    enabled: deps.enabled,
    localOnly: true,
    // Idle dreaming NEVER runs via cloud/off-machine inference.
    inferenceLocalityLeavesMachine: false,
    userAway,
    gameActive: deps.gameActive,
    vramYielded,
    conversationActive: deps.conversationActive,
    onAcPower,
    gpuTempC,
    vramFreeBytes,
    vramTotalBytes,
    gpuBusyPercent,
    idleMinutes,
    minIdleMinutes: minIdle,
    idleSignal,
  };
}
