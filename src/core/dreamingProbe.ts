import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { readLinuxGpuVram } from "./cardWatch.ts";
import { sessionIdleMs } from "./idleCheck.ts";
import {
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  type DreamingWindowState,
} from "./memoryDreamer.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";

const runExecFile = promisify(execFile);

export type CommandRunner = (
  program: string,
  args: readonly string[],
) => Promise<string>;

async function defaultRunCommand(program: string, args: readonly string[]): Promise<string> {
  const { stdout } = await runExecFile(program, args, {
    timeout: 4_000,
    encoding: "utf8",
    windowsHide: true,
  });
  return stdout;
}

/**
 * Cross-platform AC power check:
 * - Linux: inspects `/sys/class/power_supply/` (`AC*`/`ADP*`/`ACAD*` `online`, `BAT*` `status`).
 *   Desktops without a `BAT*` directory return `true`.
 * - macOS (`darwin`): parses `pmset -g batt`.
 * - Windows (`win32`): queries `Win32_Battery` via PowerShell (`BatteryStatus`: 2 = AC).
 * Falls back to `true` on desktop hosts with no battery.
 */
export async function isOnAcPower(options?: {
  platform?: NodeJS.Platform;
  powerSupplyDir?: string;
  runCommand?: CommandRunner;
}): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  const run = options?.runCommand ?? defaultRunCommand;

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
      const stdout = await run("powershell.exe", [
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
  sessionIdleMsFn?: () => Promise<number | null>;
  readGpuTempFn?: () => Promise<number | null>;
  readGpuVramFn?: () => Promise<{
    freeBytes: number | null;
    totalBytes: number | null;
    busyPercent: number | null;
  } | null>;
  engineFreeVramBytesFn?: () => Promise<number | null>;
}

async function defaultReadGpuTemp(runCommand: CommandRunner = defaultRunCommand): Promise<number | null> {
  try {
    const out = await runCommand("nvidia-smi", [
      "--query-gpu=temperature.gpu",
      "--format=csv,noheader,nounits",
    ]);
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

  const [onAcPower, desktopIdleMs, gpuTempC, adapterVram, linuxVram, engineFreeBytes] =
    await Promise.all([
      deps.isOnAcPowerFn ? deps.isOnAcPowerFn() : isOnAcPower(),
      deps.sessionIdleMsFn ? deps.sessionIdleMsFn() : sessionIdleMs(),
      deps.readGpuTempFn ? deps.readGpuTempFn() : defaultReadGpuTemp(),
      deps.platformAdapter?.gameDetector.gpuVramStatus?.().catch(() => null) ?? Promise.resolve(null),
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
      deps.engineFreeVramBytesFn ? deps.engineFreeVramBytesFn().catch(() => null) : Promise.resolve(null),
    ]);

  const vramTotalBytes = adapterVram?.totalBytes ?? linuxVram?.totalBytes ?? null;
  const vramFreeBytes = adapterVram?.freeBytes ?? linuxVram?.freeBytes ?? engineFreeBytes ?? null;
  const gpuBusyPercent = linuxVram?.busyPercent ?? null;

  const turnIdleMinutes =
    deps.lastTurnEndedAtMs > 0
      ? Math.max(0, (now - deps.lastTurnEndedAtMs) / 60_000)
      : minIdle;
  const desktopIdleMinutes =
    desktopIdleMs !== null && Number.isFinite(desktopIdleMs) ? desktopIdleMs / 60_000 : null;
  const idleMinutes =
    desktopIdleMinutes !== null ? Math.min(desktopIdleMinutes, turnIdleMinutes) : turnIdleMinutes;

  const userAway =
    !deps.conversationActive &&
    !deps.gameActive &&
    (desktopIdleMinutes === null ? turnIdleMinutes >= minIdle : desktopIdleMinutes >= minIdle);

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
  };
}
