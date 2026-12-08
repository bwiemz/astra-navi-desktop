import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileDurably } from "./durableFile.ts";

/**
 * Why Safe Mode was asked for, as a code from this fixed set. The file is readable, so it
 * holds the code and the sentence the user reads is made from it when it is shown
 * (`safeModeReasonText`): nothing typed, no error message and no path is ever written into it.
 *
 * - `tray`: the user chose Restart in Safe Mode from the system tray.
 */
export const SAFE_MODE_REASONS = ["tray"] as const;
export type SafeModeReason = (typeof SAFE_MODE_REASONS)[number];

/**
 * Closed set of graphics backend fallback codes when opt-in WebGPU fails initialization
 * or suffers device loss and automatically falls back to WebGL2 (`EM-1B`).
 * No free text, error strings, GPU driver paths, or PII are ever persisted.
 */
export const WEBGPU_FALLBACK_REASONS = [
  "init-failed",
  "device-lost",
  "unsupported-adapter",
  "shader-compile-failed",
] as const;
export type WebGpuFallbackReason = (typeof WEBGPU_FALLBACK_REASONS)[number];

const WEBGPU_FALLBACK_REASON_TEXT: Readonly<Record<WebGpuFallbackReason, string>> = {
  "init-failed":
    "Opt-in WebGPU failed to initialize; automatically switched back to WebGL2.",
  "device-lost":
    "Opt-in WebGPU graphics device was lost; automatically switched back to WebGL2.",
  "unsupported-adapter":
    "WebGPU adapter/WGSL capability probe failed; staying on WebGL2.",
  "shader-compile-failed":
    "Opt-in WebGPU WGSL shader compilation failed; automatically switched back to WebGL2.",
};

export function isWebGpuFallbackReason(value: unknown): value is WebGpuFallbackReason {
  return (WEBGPU_FALLBACK_REASONS as readonly unknown[]).includes(value);
}

/** Human-readable explanation generated solely from a closed fallback code. */
export function webGpuFallbackReasonText(reason: WebGpuFallbackReason): string {
  return WEBGPU_FALLBACK_REASON_TEXT[reason];
}

export interface WebGpuFallbackState {
  backend: "webgl2" | "webgpu";
  webgpuDisabled: boolean;
  fallbackReason: WebGpuFallbackReason | null;
  failureCount: number;
}

const DEFAULT_WEBGPU_STATE: WebGpuFallbackState = {
  backend: "webgl2",
  webgpuDisabled: false,
  fallbackReason: null,
  failureCount: 0,
};

const SAFE_MODE_REASON_TEXT: Readonly<Record<SafeModeReason, string>> = {
  tray: "Restarted in Safe Mode from the system tray. Optional background hooks are paused until you clear Safe Mode.",
};

function isSafeModeReason(value: unknown): value is SafeModeReason {
  return (SAFE_MODE_REASONS as readonly unknown[]).includes(value);
}

/** The sentence shown for a code. */
export function safeModeReasonText(reason: SafeModeReason): string {
  return SAFE_MODE_REASON_TEXT[reason];
}

/**
 * What the file holds, and all it may hold. It has to be readable before her key is (it is
 * what stops a start that keeps crashing), so it says nothing of the user: a count of
 * interrupted starts (a whole number, 0 or more), a yes or no, and `manualReason`, either
 * null or one of `SAFE_MODE_REASONS`. An older version also wrote when she last started and
 * was last well, and the reason as a sentence; those are gone at the next start.
 */
export interface StartupState {
  consecutiveCrashes: number;
  safeMode: boolean;
  manualReason: SafeModeReason | null;
}

export interface BootStartStatus {
  safeMode: boolean;
  consecutiveCrashes: number;
  reason: string | null;
}

const DEFAULT_STATE: StartupState = {
  consecutiveCrashes: 0,
  safeMode: false,
  manualReason: null,
};

/** More interrupted starts than this are counted as this many: the count stays a small number. */
const MAX_COUNTED_CRASHES = 1_000;

/**
 * Startup crash-loop guard storing `startup-state.json` (`0o600`).
 * After >= 2 consecutive unrecovered crashes before reaching healthy uptime, activates
 * Safe Mode so optional background hooks (watch, hands, PC audio, notices, station) stay paused.
 */
export class StartupGuard {
  readonly file: string;
  readonly graphicsStateFile: string;
  private readonly crashThreshold: number;

  constructor(
    dataDirPath: string,
    crashThreshold = 2,
    options?: { graphicsStateDir?: string },
  ) {
    this.file = join(dataDirPath, "startup-state.json");
    this.graphicsStateFile = join(
      options?.graphicsStateDir ?? dataDirPath,
      "gpu-backend-state.json",
    );
    this.crashThreshold = Math.max(2, crashThreshold);
  }

  private async readState(): Promise<StartupState> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<
        Record<keyof StartupState, unknown>
      >;
      const crashes = raw.consecutiveCrashes;
      return {
        consecutiveCrashes:
          typeof crashes === "number" && Number.isFinite(crashes) && crashes >= 0
            ? Math.min(Math.trunc(crashes), MAX_COUNTED_CRASHES)
            : 0,
        safeMode: raw.safeMode === true,
        // A code is kept as it is. Any other text is an older version's sentence, written
        // when Safe Mode was asked for from the tray (the one place that asked for it then):
        // it becomes that code, and its words are never shown or written again.
        manualReason: isSafeModeReason(raw.manualReason)
          ? raw.manualReason
          : typeof raw.manualReason === "string"
            ? "tray"
            : null,
      };
    } catch {
      return { ...DEFAULT_STATE };
    }
  }

  /** Writes exactly the three fields, each checked again here: nothing else reaches the file. */
  private async writeState(state: StartupState): Promise<void> {
    const clean: StartupState = {
      consecutiveCrashes: Math.min(
        Math.max(0, Math.trunc(state.consecutiveCrashes) || 0),
        MAX_COUNTED_CRASHES,
      ),
      safeMode: state.safeMode === true,
      manualReason: isSafeModeReason(state.manualReason) ? state.manualReason : null,
    };
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFileDurably(this.file, `${JSON.stringify(clean, null, 2)}\n`);
  }

  async recordBootStart(): Promise<BootStartStatus> {
    const prev = await this.readState();
    const consecutiveCrashes = Math.min(prev.consecutiveCrashes + 1, MAX_COUNTED_CRASHES);
    const safeMode = prev.safeMode || consecutiveCrashes >= this.crashThreshold;
    await this.writeState({
      consecutiveCrashes,
      safeMode,
      manualReason: prev.manualReason,
    });
    return {
      safeMode,
      consecutiveCrashes,
      reason: safeMode
        ? prev.manualReason
          ? safeModeReasonText(prev.manualReason)
          : `Safe Mode active after ${consecutiveCrashes} consecutive interrupted startups. Optional background hooks (Screen Watch, Desktop Hands, PC Audio, Notification Watch, and Station auto-start) are paused until you clear Safe Mode.`
        : null,
    };
  }

  async markBootHealthy(): Promise<void> {
    const prev = await this.readState();
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: prev.safeMode,
      manualReason: prev.manualReason,
    });
  }

  /** Asks for Safe Mode at the next start, for `reason` (a code; anything else counts as `tray`). */
  async requestSafeModeNextBoot(reason: SafeModeReason = "tray"): Promise<void> {
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: true,
      manualReason: isSafeModeReason(reason) ? reason : "tray",
    });
  }

  async exitSafeMode(): Promise<void> {
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: false,
      manualReason: null,
    });
  }

  /**
   * Reads durable graphics backend fallback state (never creates a file on default WebGL2 boot).
   */
  async getWebGpuFallbackState(): Promise<WebGpuFallbackState> {
    try {
      const raw = JSON.parse(await readFile(this.graphicsStateFile, "utf8")) as Partial<
        Record<keyof WebGpuFallbackState, unknown>
      >;
      const count = raw.failureCount;
      const fallbackReason = isWebGpuFallbackReason(raw.fallbackReason)
        ? raw.fallbackReason
        : typeof raw.fallbackReason === "string"
          ? "init-failed"
          : null;
      const webgpuDisabled = raw.webgpuDisabled === true || fallbackReason !== null;
      return {
        backend: webgpuDisabled ? "webgl2" : raw.backend === "webgpu" ? "webgpu" : "webgl2",
        webgpuDisabled,
        fallbackReason,
        failureCount:
          typeof count === "number" && Number.isFinite(count) && count >= 0
            ? Math.min(Math.trunc(count), MAX_COUNTED_CRASHES)
            : 0,
      };
    } catch {
      return { ...DEFAULT_WEBGPU_STATE };
    }
  }

  /** True when a prior WebGPU init failure or device loss latched automatic WebGL2 fallback. */
  async shouldSkipWebGpu(): Promise<boolean> {
    const state = await this.getWebGpuFallbackState();
    return state.webgpuDisabled;
  }

  /**
   * Durably records an automatic WebGPU -> WebGL2 fallback using closed reason codes only
   * (zero free-text error strings, written via `writeFileDurably`, never `fs.writeFileSync`).
   */
  async recordWebGpuFallback(reason: WebGpuFallbackReason = "init-failed"): Promise<WebGpuFallbackState> {
    const prev = await this.getWebGpuFallbackState();
    const cleanReason: WebGpuFallbackReason = isWebGpuFallbackReason(reason)
      ? reason
      : "init-failed";
    const clean: WebGpuFallbackState = {
      backend: "webgl2",
      webgpuDisabled: true,
      fallbackReason: cleanReason,
      failureCount: Math.min(prev.failureCount + 1, MAX_COUNTED_CRASHES),
    };
    await mkdir(dirname(this.graphicsStateFile), { recursive: true, mode: 0o700 });
    await writeFileDurably(this.graphicsStateFile, `${JSON.stringify(clean, null, 2)}\n`);
    return clean;
  }

  /** Clears a persisted WebGPU fallback latch when the user explicitly opts back into WebGPU. */
  async clearWebGpuFallback(): Promise<WebGpuFallbackState> {
    const clean: WebGpuFallbackState = { ...DEFAULT_WEBGPU_STATE };
    await mkdir(dirname(this.graphicsStateFile), { recursive: true, mode: 0o700 });
    await writeFileDurably(this.graphicsStateFile, `${JSON.stringify(clean, null, 2)}\n`);
    return clean;
  }
}
