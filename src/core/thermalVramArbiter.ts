import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { nvidiaSmiProgram } from "./windowsPrograms.ts";

/**
 * Continuous Cross-OS NVML / DXGI / Linux DRM Thermal & VRAM Arbiter (`P6-1` / `IA-6.2`).
 *
 * Design & Performance Invariants:
 * - **Zero native C++ addons at import** (pure Node `fs/promises` + bounded `execFile`, no shell).
 * - **Strictly lazy / zero idle overhead:** NEVER creates a `setInterval` or `setTimeout` at
 *   module import or constructor time. Polling starts ONLY when `start()` is explicitly called
 *   (e.g. during active local GPU inference/missions) and `stop()` immediately clears all timers.
 *   Active polling timers are always `.unref()`'d so they never pin process exit.
 * - **Hysteresis-debounced 5-state thermal & VRAM policy:**
 *   - `nominal`
 *   - `warm` (`>= 75°C` or `>= 85%` VRAM)
 *   - `throttle` (`>= 82°C` or `>= 92%` VRAM — reduce batch & yield auxiliary ONNX/vision)
 *   - `yield_stage` (`>= 86°C` or `>= 95%` VRAM — drop 3D Stage to 2D portrait)
 *   - `emergency_pause` (`>= 90°C` or `>= 98%` VRAM — pause dreaming/missions & yield GPU)
 *   With configurable cooldown recovery hysteresis (`>= 5°C` / `>= 5%` VRAM) preventing flapping.
 */

export type ThermalTelemetrySource = "nvml" | "linux-drm" | "windows-dxgi" | "custom" | "none";

export type ThermalVramState =
  | "nominal"
  | "warm"
  | "throttle"
  | "yield_stage"
  | "emergency_pause";

const STATE_ORDER: readonly ThermalVramState[] = [
  "nominal",
  "warm",
  "throttle",
  "yield_stage",
  "emergency_pause",
] as const;

const STATE_RANK: Readonly<Record<ThermalVramState, number>> = {
  nominal: 0,
  warm: 1,
  throttle: 2,
  yield_stage: 3,
  emergency_pause: 4,
};

export interface ThermalVramThresholdPair {
  readonly tempC: number;
  readonly vramPct: number;
}

export interface ThermalVramPolicyThresholds {
  readonly warm: ThermalVramThresholdPair;
  readonly throttle: ThermalVramThresholdPair;
  readonly yield_stage: ThermalVramThresholdPair;
  readonly emergency_pause: ThermalVramThresholdPair;
  /** Minimum temperature cooldown margin (°C) below a tier's entry threshold before stepping down (min `5`). */
  readonly tempHysteresisC: number;
  /** Minimum VRAM utilization recovery margin (%) below a tier's entry threshold before stepping down (min `5`). */
  readonly vramHysteresisPct: number;
}

export const DEFAULT_THERMAL_VRAM_THRESHOLDS: Readonly<ThermalVramPolicyThresholds> = {
  warm: { tempC: 75, vramPct: 85 },
  throttle: { tempC: 82, vramPct: 92 },
  yield_stage: { tempC: 86, vramPct: 95 },
  emergency_pause: { tempC: 90, vramPct: 98 },
  tempHysteresisC: 5,
  vramHysteresisPct: 5,
};

export const DEFAULT_THERMAL_POLL_INTERVAL_MS = 2_000;
const NVIDIA_SMI_TIMEOUT_MS = 3_000;
const NVIDIA_SMI_MAX_BUFFER = 256 * 1024;
const MIB_BYTES = 1024 * 1024;

export interface GpuThermalVramReading {
  gpuIndex: number;
  name: string | null;
  source: ThermalTelemetrySource;
  temperatureC: number | null;
  vramUsedMiB: number;
  vramTotalMiB: number;
  vramUtilizationPct: number;
  gpuUtilizationPct: number | null;
  powerDrawWatts: number | null;
  sampledAtMs: number;
}

export interface ThermalVramSnapshot {
  source: ThermalTelemetrySource;
  gpus: GpuThermalVramReading[];
  /** Highest-pressure GPU summary driving policy transitions (null when no GPU telemetry available). */
  primary: GpuThermalVramReading | null;
  maxTemperatureC: number | null;
  maxVramUtilizationPct: number;
  sampledAtMs: number;
}

export interface ThermalVramPolicyDirective {
  state: ThermalVramState;
  previousState: ThermalVramState;
  changed: boolean;
  /** Suggested inference batch multiplier (`1.0` nominal/warm, `0.5` throttle/yield_stage, `0` emergency_pause). */
  batchScale: number;
  yieldAuxiliaryOnnxAndVision: boolean;
  yieldStageTo2d: boolean;
  pauseDreamingAndMissions: boolean;
  yieldGpuInference: boolean;
  maxTemperatureC: number | null;
  maxVramUtilizationPct: number;
  reason: string;
  evaluatedAtMs: number;
}

export interface WindowsDxgiGpuAdapterTelemetry {
  name?: string | null;
  /** Dedicated VRAM currently in use (bytes). */
  dedicatedUsageBytes?: number;
  /** Dedicated VRAM total capacity or OS budget (bytes). */
  dedicatedBudgetBytes?: number;
  dedicatedLimitBytes?: number;
  /** Alternative MiB fields for WMI/Perf adapter outputs. */
  vramUsedMiB?: number;
  vramTotalMiB?: number;
  temperatureC?: number | null;
  utilizationPct?: number | null;
  powerDrawWatts?: number | null;
}

export type WindowsDxgiTelemetryPayload =
  | WindowsDxgiGpuAdapterTelemetry
  | readonly WindowsDxgiGpuAdapterTelemetry[]
  | { readonly adapters?: readonly WindowsDxgiGpuAdapterTelemetry[] };

export type TelemetryExecFileFn = (
  command: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
) => Promise<{ stdout: string; stderr: string }>;

function defaultTelemetryExecFile(
  command: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
      });
    });
  });
}

function parseOptionalMetricFloat(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^\[?(?:n\/a|not supported|unknown)\]?$/i.test(trimmed)) return null;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(0, Math.min(100, value)).toFixed(2));
}

function computeVramPct(usedMiB: number, totalMiB: number): number {
  if (!Number.isFinite(totalMiB) || totalMiB <= 0) return 0;
  const safeUsed = Number.isFinite(usedMiB) && usedMiB > 0 ? usedMiB : 0;
  return clampPct((safeUsed / totalMiB) * 100);
}

/**
 * Parses `nvidia-smi --query-gpu=temperature.gpu,memory.used,memory.total,utilization.gpu,power.draw --format=csv,noheader,nounits`
 * (or 6-column variant prefixed with `name`). Handles fractional temperatures (e.g. `40.86` on
 * Blackwell GPUs) and `[N/A]` / `[Not Supported]` entries safely.
 */
export function parseNvidiaSmiTelemetryOutput(
  stdout: string,
  sampledAtMs = Date.now(),
): GpuThermalVramReading[] {
  const readings: GpuThermalVramReading[] = [];
  let gpuIndex = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;

    // Support both canonical 5-column query (`temp,used,total,util,power`) and 6-column (`name,temp,used,total,util,power`).
    const hasLeadingName =
      parts.length >= 6 && parseOptionalMetricFloat(parts[0]) === null && parts[0] !== "";
    const offset = hasLeadingName ? 1 : 0;
    const name = hasLeadingName ? (parts[0] ?? null) : null;

    const temperatureC = parseOptionalMetricFloat(parts[offset]);
    const usedMiB = parseOptionalMetricFloat(parts[offset + 1]);
    const totalMiB = parseOptionalMetricFloat(parts[offset + 2]);
    const gpuUtil = parseOptionalMetricFloat(parts[offset + 3]);
    const powerWatts = parseOptionalMetricFloat(parts[offset + 4]);

    if (totalMiB === null || totalMiB <= 0) continue;
    const safeUsedMiB = Math.max(0, Math.min(totalMiB, usedMiB ?? 0));
    readings.push({
      gpuIndex,
      name,
      source: "nvml",
      temperatureC: temperatureC !== null && temperatureC >= -40 && temperatureC <= 150 ? temperatureC : null,
      vramUsedMiB: Math.round(safeUsedMiB),
      vramTotalMiB: Math.round(totalMiB),
      vramUtilizationPct: computeVramPct(safeUsedMiB, totalMiB),
      gpuUtilizationPct: gpuUtil !== null ? clampPct(gpuUtil) : null,
      powerDrawWatts: powerWatts !== null && powerWatts >= 0 ? Number(powerWatts.toFixed(2)) : null,
      sampledAtMs,
    });
    gpuIndex += 1;
  }

  return readings;
}

/**
 * Queries NVIDIA GPU temperature, VRAM usage, utilization, and power draw strictly via `execFile`
 * (zero shell interpolation, bounded 3 s timeout, full-path resolved on Windows via `nvidiaSmiProgram()`).
 */
export async function readNvidiaSmiThermalVram(options?: {
  command?: string | null;
  timeoutMs?: number;
  execFileImpl?: TelemetryExecFileFn;
  platform?: NodeJS.Platform;
  now?: () => number;
}): Promise<GpuThermalVramReading[]> {
  const command =
    options?.command !== undefined
      ? options.command
      : nvidiaSmiProgram({ platform: options?.platform ?? process.platform });
  if (!command) return [];

  const timeout = Math.max(250, Math.min(10_000, Math.trunc(options?.timeoutMs ?? NVIDIA_SMI_TIMEOUT_MS)));
  const runner = options?.execFileImpl ?? defaultTelemetryExecFile;
  const nowFn = options?.now ?? (() => Date.now());

  try {
    const { stdout } = await runner(
      command,
      [
        "--query-gpu=temperature.gpu,memory.used,memory.total,utilization.gpu,power.draw",
        "--format=csv,noheader,nounits",
      ],
      {
        timeout,
        maxBuffer: NVIDIA_SMI_MAX_BUFFER,
        windowsHide: true,
      },
    );
    return parseNvidiaSmiTelemetryOutput(stdout, nowFn());
  } catch {
    return [];
  }
}

async function readTrimmedSysfs(path: string): Promise<string | null> {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

async function readNonNegativeSysfsNumber(path: string): Promise<number | null> {
  const raw = await readTrimmedSysfs(path);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads AMD/Intel GPU VRAM & temperature directly from Linux DRM sysfs (`0` subprocess overhead!):
 * `/sys/class/drm/card*\/device/{mem_info_vram_used,mem_info_vram_total,hwmon/hwmon*\/temp1_input}`
 * (with fallback to Intel `lmem_used_bytes`/`lmem_total_bytes` when `mem_info_vram_*` is absent).
 */
export async function readLinuxDrmThermalVram(options?: {
  drmRoot?: string;
  now?: () => number;
}): Promise<GpuThermalVramReading[]> {
  const drmRoot = options?.drmRoot ?? "/sys/class/drm";
  const nowFn = options?.now ?? (() => Date.now());
  let entries: string[];
  try {
    entries = await readdir(drmRoot);
  } catch {
    return [];
  }

  const cardDirs = entries
    .filter((name) => /^card\d+$/.test(name))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));

  const readings: GpuThermalVramReading[] = [];
  for (const card of cardDirs) {
    const devDir = join(drmRoot, card, "device");
    const totalPrimary = await readNonNegativeSysfsNumber(join(devDir, "mem_info_vram_total"));
    const totalBytes =
      totalPrimary !== null && totalPrimary > 0
        ? totalPrimary
        : await readNonNegativeSysfsNumber(join(devDir, "lmem_total_bytes"));
    if (totalBytes === null || totalBytes <= 0) continue;

    const usedPrimary = await readNonNegativeSysfsNumber(join(devDir, "mem_info_vram_used"));
    const usedRaw =
      usedPrimary !== null
        ? usedPrimary
        : await readNonNegativeSysfsNumber(join(devDir, "lmem_used_bytes"));
    const usedBytes = usedRaw !== null ? Math.max(0, Math.min(totalBytes, usedRaw)) : 0;

    let temperatureC: number | null = null;
    let powerDrawWatts: number | null = null;
    const hwmonRoot = join(devDir, "hwmon");
    const hwmonDirs = await readdir(hwmonRoot).catch(() => []);
    for (const hw of hwmonDirs.filter((d) => /^hwmon\d+$/.test(d)).sort()) {
      const hwDir = join(hwmonRoot, hw);
      const milliC = await readNonNegativeSysfsNumber(join(hwDir, "temp1_input"));
      if (milliC !== null && milliC > 0) {
        const temp = Number((milliC / 1000).toFixed(2));
        if (temp <= 150) {
          temperatureC = temperatureC === null ? temp : Math.max(temperatureC, temp);
        }
      }
      const microW =
        (await readNonNegativeSysfsNumber(join(hwDir, "power1_average"))) ??
        (await readNonNegativeSysfsNumber(join(hwDir, "power1_input")));
      if (microW !== null && microW > 0 && powerDrawWatts === null) {
        powerDrawWatts = Number((microW / 1_000_000).toFixed(2));
      }
    }

    const [productName, busyPercent] = await Promise.all([
      readTrimmedSysfs(join(devDir, "product_name")),
      readNonNegativeSysfsNumber(join(devDir, "gpu_busy_percent")),
    ]);

    const vramUsedMiB = Math.round(usedBytes / MIB_BYTES);
    const vramTotalMiB = Math.round(totalBytes / MIB_BYTES);
    readings.push({
      gpuIndex: Number(card.slice(4)),
      name: productName ?? card,
      source: "linux-drm",
      temperatureC,
      vramUsedMiB,
      vramTotalMiB,
      vramUtilizationPct: computeVramPct(usedBytes / MIB_BYTES, totalBytes / MIB_BYTES),
      gpuUtilizationPct: busyPercent !== null ? clampPct(busyPercent) : null,
      powerDrawWatts,
      sampledAtMs: nowFn(),
    });
  }

  return readings;
}

/**
 * Parses Windows DXGI / WMI / Perf telemetry JSON or structured adapter records into
 * normalized `GpuThermalVramReading[]` entries for Windows & unit-test parity.
 */
export function parseWindowsDxgiTelemetry(
  raw: string | WindowsDxgiTelemetryPayload,
  sampledAtMs = Date.now(),
): GpuThermalVramReading[] {
  let payload: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return [];
    }
  }

  let adapters: readonly WindowsDxgiGpuAdapterTelemetry[];
  if (Array.isArray(payload)) {
    adapters = payload as readonly WindowsDxgiGpuAdapterTelemetry[];
  } else if (payload && typeof payload === "object") {
    const rec = payload as { adapters?: unknown };
    if (Array.isArray(rec.adapters)) {
      adapters = rec.adapters as readonly WindowsDxgiGpuAdapterTelemetry[];
    } else {
      adapters = [payload as WindowsDxgiGpuAdapterTelemetry];
    }
  } else {
    return [];
  }

  const readings: GpuThermalVramReading[] = [];
  let idx = 0;
  for (const adapter of adapters) {
    if (!adapter || typeof adapter !== "object") continue;
    const totalMiB =
      typeof adapter.vramTotalMiB === "number" && Number.isFinite(adapter.vramTotalMiB) && adapter.vramTotalMiB > 0
        ? adapter.vramTotalMiB
        : typeof adapter.dedicatedLimitBytes === "number" && Number.isFinite(adapter.dedicatedLimitBytes) && adapter.dedicatedLimitBytes > 0
          ? adapter.dedicatedLimitBytes / MIB_BYTES
          : typeof adapter.dedicatedBudgetBytes === "number" && Number.isFinite(adapter.dedicatedBudgetBytes) && adapter.dedicatedBudgetBytes > 0
            ? adapter.dedicatedBudgetBytes / MIB_BYTES
            : 0;
    if (totalMiB <= 0) continue;

    const usedMiB =
      typeof adapter.vramUsedMiB === "number" && Number.isFinite(adapter.vramUsedMiB)
        ? adapter.vramUsedMiB
        : typeof adapter.dedicatedUsageBytes === "number" && Number.isFinite(adapter.dedicatedUsageBytes)
          ? adapter.dedicatedUsageBytes / MIB_BYTES
          : 0;
    const safeUsed = Math.max(0, Math.min(totalMiB, usedMiB));

    const temp =
      typeof adapter.temperatureC === "number" &&
      Number.isFinite(adapter.temperatureC) &&
      adapter.temperatureC >= -40 &&
      adapter.temperatureC <= 150
        ? Number(adapter.temperatureC.toFixed(2))
        : null;
    const util =
      typeof adapter.utilizationPct === "number" && Number.isFinite(adapter.utilizationPct)
        ? clampPct(adapter.utilizationPct)
        : null;
    const power =
      typeof adapter.powerDrawWatts === "number" &&
      Number.isFinite(adapter.powerDrawWatts) &&
      adapter.powerDrawWatts >= 0
        ? Number(adapter.powerDrawWatts.toFixed(2))
        : null;

    readings.push({
      gpuIndex: idx,
      name: typeof adapter.name === "string" && adapter.name.trim() ? adapter.name.trim() : null,
      source: "windows-dxgi",
      temperatureC: temp,
      vramUsedMiB: Math.round(safeUsed),
      vramTotalMiB: Math.round(totalMiB),
      vramUtilizationPct: computeVramPct(safeUsed, totalMiB),
      gpuUtilizationPct: util,
      powerDrawWatts: power,
      sampledAtMs,
    });
    idx += 1;
  }

  return readings;
}

/** Summarizes a list of per-GPU readings into a canonical `ThermalVramSnapshot`. */
export function buildThermalVramSnapshot(
  gpus: readonly GpuThermalVramReading[],
  sampledAtMs = Date.now(),
): ThermalVramSnapshot {
  if (gpus.length === 0) {
    return {
      source: "none",
      gpus: [],
      primary: null,
      maxTemperatureC: null,
      maxVramUtilizationPct: 0,
      sampledAtMs,
    };
  }

  let primary = gpus[0] ?? null;
  let maxTemp: number | null = null;
  let maxVramPct = 0;

  for (const gpu of gpus) {
    if (gpu.temperatureC !== null) {
      maxTemp = maxTemp === null ? gpu.temperatureC : Math.max(maxTemp, gpu.temperatureC);
    }
    if (gpu.vramUtilizationPct > maxVramPct) {
      maxVramPct = gpu.vramUtilizationPct;
    }
    if (primary) {
      const gpuPressure = Math.max(gpu.vramUtilizationPct, gpu.temperatureC ?? 0);
      const primaryPressure = Math.max(primary.vramUtilizationPct, primary.temperatureC ?? 0);
      if (gpuPressure > primaryPressure) {
        primary = gpu;
      }
    }
  }

  return {
    source: primary?.source ?? gpus[0]?.source ?? "none",
    gpus: gpus.map((g) => ({ ...g })),
    primary: primary ? { ...primary } : null,
    maxTemperatureC: maxTemp,
    maxVramUtilizationPct: clampPct(maxVramPct),
    sampledAtMs,
  };
}

export interface ReadLocalGpuThermalVramOptions {
  platform?: NodeJS.Platform;
  nvidiaSmiCommand?: string | null;
  drmRoot?: string;
  execFileImpl?: TelemetryExecFileFn;
  /** Optional Windows DXGI / WMI telemetry adapter returning raw JSON or structured records. */
  windowsDxgiProvider?: () =>
    | Promise<string | WindowsDxgiTelemetryPayload | null>
    | string
    | WindowsDxgiTelemetryPayload
    | null;
  /** Optional custom telemetry override (useful for tests or external monitors). */
  customProvider?: () => Promise<ThermalVramSnapshot> | ThermalVramSnapshot;
  now?: () => number;
}

/**
 * Performs a single on-demand cross-OS GPU thermal & VRAM probe (`0` timers created).
 * - Linux: NVIDIA NVML (`nvidia-smi` via `execFile`) + AMD/Intel DRM sysfs (`/sys/class/drm`, 0 subprocesses).
 * - Windows: NVIDIA NVML (`%SystemRoot%\System32\nvidia-smi.exe` via `nvidiaSmiProgram`) + optional DXGI/WMI provider.
 */
export async function readLocalGpuThermalVram(
  options: ReadLocalGpuThermalVramOptions = {},
): Promise<ThermalVramSnapshot> {
  const nowFn = options.now ?? (() => Date.now());
  if (options.customProvider) {
    return options.customProvider();
  }

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const [nvml, dxgiRaw] = await Promise.all([
      readNvidiaSmiThermalVram({
        command: options.nvidiaSmiCommand,
        execFileImpl: options.execFileImpl,
        platform: "win32",
        now: nowFn,
      }),
      options.windowsDxgiProvider
        ? Promise.resolve()
            .then(() => options.windowsDxgiProvider?.())
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const dxgi = dxgiRaw ? parseWindowsDxgiTelemetry(dxgiRaw, nowFn()) : [];
    const combined = nvml.length > 0 ? nvml : dxgi;
    return buildThermalVramSnapshot(combined, nowFn());
  }

  if (platform === "linux") {
    const [nvml, drm] = await Promise.all([
      readNvidiaSmiThermalVram({
        command: options.nvidiaSmiCommand,
        execFileImpl: options.execFileImpl,
        platform: "linux",
        now: nowFn,
      }),
      readLinuxDrmThermalVram({
        drmRoot: options.drmRoot,
        now: nowFn,
      }),
    ]);
    // Prefer NVML on NVIDIA systems (avoid double-counting); use DRM sysfs on AMD/Intel or multi-vendor rigs.
    const combined = nvml.length > 0 ? nvml : drm;
    return buildThermalVramSnapshot(combined, nowFn());
  }

  return buildThermalVramSnapshot([], nowFn());
}

function normalizeThresholds(
  partial?: Partial<ThermalVramPolicyThresholds>,
): ThermalVramPolicyThresholds {
  return {
    warm: partial?.warm ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.warm,
    throttle: partial?.throttle ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.throttle,
    yield_stage: partial?.yield_stage ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.yield_stage,
    emergency_pause: partial?.emergency_pause ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.emergency_pause,
    // Enforce >= 5°C / >= 5% VRAM cooldown hysteresis floor so policy never flaps.
    tempHysteresisC: Math.max(
      5,
      partial?.tempHysteresisC ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.tempHysteresisC,
    ),
    vramHysteresisPct: Math.max(
      5,
      partial?.vramHysteresisPct ?? DEFAULT_THERMAL_VRAM_THRESHOLDS.vramHysteresisPct,
    ),
  };
}

function thresholdForNonNominalState(
  state: Exclude<ThermalVramState, "nominal">,
  thresholds: ThermalVramPolicyThresholds,
): ThermalVramThresholdPair {
  return thresholds[state];
}

function directiveFlagsForState(state: ThermalVramState): {
  batchScale: number;
  yieldAuxiliaryOnnxAndVision: boolean;
  yieldStageTo2d: boolean;
  pauseDreamingAndMissions: boolean;
  yieldGpuInference: boolean;
} {
  switch (state) {
    case "nominal":
      return {
        batchScale: 1.0,
        yieldAuxiliaryOnnxAndVision: false,
        yieldStageTo2d: false,
        pauseDreamingAndMissions: false,
        yieldGpuInference: false,
      };
    case "warm":
      return {
        batchScale: 1.0,
        yieldAuxiliaryOnnxAndVision: false,
        yieldStageTo2d: false,
        pauseDreamingAndMissions: false,
        yieldGpuInference: false,
      };
    case "throttle":
      return {
        batchScale: 0.5,
        yieldAuxiliaryOnnxAndVision: true,
        yieldStageTo2d: false,
        pauseDreamingAndMissions: false,
        yieldGpuInference: false,
      };
    case "yield_stage":
      return {
        batchScale: 0.5,
        yieldAuxiliaryOnnxAndVision: true,
        yieldStageTo2d: true,
        pauseDreamingAndMissions: false,
        yieldGpuInference: false,
      };
    case "emergency_pause":
      return {
        batchScale: 0,
        yieldAuxiliaryOnnxAndVision: true,
        yieldStageTo2d: true,
        pauseDreamingAndMissions: true,
        yieldGpuInference: true,
      };
  }
}

/**
 * Pure, timer-free hysteresis state machine converting GPU thermal + VRAM snapshots into
 * monotonic, flap-resistant `ThermalVramPolicyDirective` decisions.
 */
export class ThermalVramPolicyEvaluator {
  private readonly thresholds: ThermalVramPolicyThresholds;
  private state: ThermalVramState = "nominal";
  private lastDirective: ThermalVramPolicyDirective;

  constructor(thresholds?: Partial<ThermalVramPolicyThresholds>, nowMs = 0) {
    this.thresholds = normalizeThresholds(thresholds);
    this.lastDirective = {
      state: "nominal",
      previousState: "nominal",
      changed: false,
      ...directiveFlagsForState("nominal"),
      maxTemperatureC: null,
      maxVramUtilizationPct: 0,
      reason: "GPU thermal and VRAM pressure nominal.",
      evaluatedAtMs: nowMs,
    };
  }

  getState(): ThermalVramState {
    return this.state;
  }

  getDirective(): ThermalVramPolicyDirective {
    return { ...this.lastDirective };
  }

  getThresholds(): ThermalVramPolicyThresholds {
    return { ...this.thresholds };
  }

  reset(nowMs = Date.now()): void {
    this.state = "nominal";
    this.lastDirective = {
      state: "nominal",
      previousState: "nominal",
      changed: false,
      ...directiveFlagsForState("nominal"),
      maxTemperatureC: null,
      maxVramUtilizationPct: 0,
      reason: "Thermal/VRAM policy reset to nominal.",
      evaluatedAtMs: nowMs,
    };
  }

  evaluate(snapshot: ThermalVramSnapshot): ThermalVramPolicyDirective {
    const temp = snapshot.maxTemperatureC;
    const vramPct = clampPct(snapshot.maxVramUtilizationPct);
    const prevState = this.state;
    const currentRank = STATE_RANK[prevState];

    // 1. Check escalation (immediate reaction to thermal or VRAM spikes).
    let escalationRank = 0;
    for (let r = STATE_ORDER.length - 1; r >= 1; r -= 1) {
      const candidate = STATE_ORDER[r] as Exclude<ThermalVramState, "nominal">;
      const pair = thresholdForNonNominalState(candidate, this.thresholds);
      const hitTemp = temp !== null && temp >= pair.tempC;
      const hitVram = vramPct >= pair.vramPct;
      if (hitTemp || hitVram) {
        escalationRank = r;
        break;
      }
    }

    let nextRank: number;
    if (escalationRank >= currentRank) {
      nextRank = escalationRank;
    } else {
      // 2. Hysteresis-debounced recovery: step down ONLY past levels where BOTH temp and VRAM
      // have cooled by at least `tempHysteresisC` (>= 5°C) and `vramHysteresisPct` (>= 5%).
      let retainedRank = 0;
      for (let r = currentRank; r >= 1; r -= 1) {
        const level = STATE_ORDER[r] as Exclude<ThermalVramState, "nominal">;
        const pair = thresholdForNonNominalState(level, this.thresholds);
        const tempStillWarm = temp !== null && temp > pair.tempC - this.thresholds.tempHysteresisC;
        const vramStillHigh = vramPct > pair.vramPct - this.thresholds.vramHysteresisPct;
        if (tempStillWarm || vramStillHigh) {
          retainedRank = r;
          break;
        }
      }
      nextRank = Math.max(escalationRank, retainedRank);
    }

    const nextState = STATE_ORDER[nextRank] ?? "nominal";
    const changed = nextState !== prevState;
    this.state = nextState;

    const tempStr = temp !== null ? `${temp.toFixed(1)}°C` : "temp n/a";
    const vramStr = `${vramPct.toFixed(1)}% VRAM`;
    const reason =
      nextState === "nominal"
        ? `GPU nominal (${tempStr}, ${vramStr}).`
        : nextState === "warm"
          ? `GPU warm (${tempStr}, ${vramStr}): monitoring closely.`
          : nextState === "throttle"
            ? `GPU throttle (${tempStr}, ${vramStr}): reducing batch scale to 0.5 and yielding auxiliary ONNX/vision.`
            : nextState === "yield_stage"
              ? `GPU high pressure (${tempStr}, ${vramStr}): dropping 3D Stage to 2D portrait and yielding auxiliary ONNX/vision.`
              : `GPU emergency pause (${tempStr}, ${vramStr}): pausing dreaming/missions and yielding GPU inference.`;

    this.lastDirective = {
      state: nextState,
      previousState: prevState,
      changed,
      ...directiveFlagsForState(nextState),
      maxTemperatureC: temp,
      maxVramUtilizationPct: vramPct,
      reason,
      evaluatedAtMs: snapshot.sampledAtMs,
    };
    return { ...this.lastDirective };
  }
}

export interface ThermalVramArbiterOptions extends ReadLocalGpuThermalVramOptions {
  /** Polling interval once `start()` is explicitly called (default `2_000 ms`, min `100 ms`). */
  pollIntervalMs?: number;
  /** Optional custom thresholds / hysteresis margins (cooldown floors strictly `>= 5°C` / `>= 5%`). */
  thresholds?: Partial<ThermalVramPolicyThresholds>;
  /** Optional callback invoked whenever the thermal/VRAM policy state transitions. */
  onTransition?: (
    directive: ThermalVramPolicyDirective,
    snapshot: ThermalVramSnapshot,
  ) => Promise<void> | void;
  /** Optional callback invoked after every poll with the latest directive + snapshot. */
  onSample?: (
    directive: ThermalVramPolicyDirective,
    snapshot: ThermalVramSnapshot,
  ) => Promise<void> | void;
}

/**
 * Strictly lazy continuous Thermal & VRAM Arbiter.
 *
 * NEVER starts a timer on import or instantiation (`isRunning() === false`).
 * Call `start()` ONLY when local GPU inference/missions begin, and `stop()` when idle.
 */
export class ThermalVramArbiter {
  private readonly opts: ThermalVramArbiterOptions;
  private readonly evaluator: ThermalVramPolicyEvaluator;
  private readonly pollIntervalMs: number;
  private readonly transitionListeners = new Set<
    (directive: ThermalVramPolicyDirective, snapshot: ThermalVramSnapshot) => Promise<void> | void
  >();
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private lastSnapshot: ThermalVramSnapshot | null = null;

  constructor(options: ThermalVramArbiterOptions = {}) {
    this.opts = options;
    this.pollIntervalMs = Math.max(
      100,
      Math.trunc(options.pollIntervalMs ?? DEFAULT_THERMAL_POLL_INTERVAL_MS),
    );
    this.evaluator = new ThermalVramPolicyEvaluator(options.thresholds);
    if (options.onTransition) {
      this.transitionListeners.add(options.onTransition);
    }
  }

  /** True ONLY while explicit demand-started polling is active. Always `false` after construction/stop. */
  isRunning(): boolean {
    return this.timer !== null;
  }

  getState(): ThermalVramState {
    return this.evaluator.getState();
  }

  getDirective(): ThermalVramPolicyDirective {
    return this.evaluator.getDirective();
  }

  getLastSnapshot(): ThermalVramSnapshot | null {
    return this.lastSnapshot
      ? {
          ...this.lastSnapshot,
          gpus: this.lastSnapshot.gpus.map((g) => ({ ...g })),
          primary: this.lastSnapshot.primary ? { ...this.lastSnapshot.primary } : null,
        }
      : null;
  }

  /** Subscribes to thermal/VRAM state transitions; returns an unsubscribe callback. */
  onTransition(
    listener: (
      directive: ThermalVramPolicyDirective,
      snapshot: ThermalVramSnapshot,
    ) => Promise<void> | void,
  ): () => void {
    this.transitionListeners.add(listener);
    return () => {
      this.transitionListeners.delete(listener);
    };
  }

  /** Evaluates an externally captured snapshot without starting any background polling timer. */
  async applySnapshot(snapshot: ThermalVramSnapshot): Promise<ThermalVramPolicyDirective> {
    this.lastSnapshot = snapshot;
    const directive = this.evaluator.evaluate(snapshot);
    await this.opts.onSample?.(directive, snapshot);
    if (directive.changed) {
      for (const listener of this.transitionListeners) {
        try {
          await listener(directive, snapshot);
        } catch {
          // Best-effort listener dispatch; never abort thermal arbitration.
        }
      }
    }
    return directive;
  }

  /** Performs a single on-demand telemetry read + policy evaluation (`0` timers created). */
  async pollNow(): Promise<{ snapshot: ThermalVramSnapshot; directive: ThermalVramPolicyDirective }> {
    const snapshot = await readLocalGpuThermalVram(this.opts);
    const directive = await this.applySnapshot(snapshot);
    return { snapshot, directive };
  }

  /**
   * Explicitly starts demand-driven background polling (e.g. during active local GPU inference
   * or background missions). The timer is `.unref()`'d so it never prevents clean exit.
   */
  start(intervalMs = this.pollIntervalMs): void {
    if (this.timer !== null) return;
    const effectiveInterval = Math.max(100, Math.trunc(intervalMs));
    this.timer = setInterval(() => {
      if (this.inFlight) return;
      this.inFlight = true;
      void this.pollNow()
        .catch(() => undefined)
        .finally(() => {
          this.inFlight = false;
        });
    }, effectiveInterval);
    this.timer.unref();
  }

  /** Immediately clears the polling interval timer and returns to zero idle overhead. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.stop();
    this.transitionListeners.clear();
  }
}
