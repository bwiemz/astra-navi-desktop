import { existsSync, lstatSync } from "node:fs";
import { posix } from "node:path";
import { resolveBundledRoot } from "../../paths.ts";
import type { PlatformAudioStream } from "../adapter.ts";
import {
  resolveNativeDarwinHandsBinary,
  scrubNativeHelperEnv,
  validateNativeBinaryPath,
} from "../nativeSubstrate.ts";
import { MACOS_CONTROL_CHAR_RE } from "./parsers.ts";
import type {
  MacOsAudioCaptureFormat,
  MacOsAudioCaptureOptions,
  MacOsAudioCapturePlan,
  MacOsAudioCaptureResolveDeps,
  MacOsAudioCaptureSource,
} from "./types.ts";

/** Parses macOS `system_profiler SPAudioDataType -json` output into audio stream metadata. */
export function parseCoreAudioDevices(rawJson: string): PlatformAudioStream[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  const sections = Array.isArray(parsed["SPAudioDataType"]) ? parsed["SPAudioDataType"] : [];
  const streams: PlatformAudioStream[] = [];
  for (const sec of sections) {
    if (typeof sec !== "object" || sec === null) continue;
    const items = Array.isArray((sec as Record<string, unknown>)["_items"])
      ? ((sec as Record<string, unknown>)["_items"] as unknown[])
      : [];
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const dev = item as Record<string, unknown>;
      const name = typeof dev["_name"] === "string" ? dev["_name"].trim() : "";
      if (!name) continue;
      streams.push({
        id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        app: typeof dev["coreaudio_device_manufacturer"] === "string" ? dev["coreaudio_device_manufacturer"] : "CoreAudio",
        mediaName: name,
      });
    }
  }
  return streams;
}

export const MACOS_CAPTURE_MIN_RATE = 8_000;
export const MACOS_CAPTURE_MAX_RATE = 48_000;
export const MACOS_CAPTURE_DEFAULT_RATE = 16_000;
export const MACOS_CAPTURE_MIN_CHANNELS = 1;
export const MACOS_CAPTURE_MAX_CHANNELS = 2;
export const MACOS_CAPTURE_DEFAULT_CHANNELS = 1;

const AVFOUNDATION_INPUT_RE = /^[A-Za-z0-9_.\s-]{1,64}$/;

/** Clamps macOS capture sample rate into `[8000..48000]` Hz (default `16000`). */
export function clampMacOsCaptureRate(rate?: number): number {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return MACOS_CAPTURE_DEFAULT_RATE;
  }
  return Math.max(MACOS_CAPTURE_MIN_RATE, Math.min(MACOS_CAPTURE_MAX_RATE, Math.round(rate)));
}

/** Clamps macOS capture channel count into `[1..2]` (default `1`). */
export function clampMacOsCaptureChannels(channels?: number): number {
  if (typeof channels !== "number" || !Number.isFinite(channels)) {
    return MACOS_CAPTURE_DEFAULT_CHANNELS;
  }
  return Math.max(
    MACOS_CAPTURE_MIN_CHANNELS,
    Math.min(MACOS_CAPTURE_MAX_CHANNELS, Math.round(channels)),
  );
}

/**
 * Normalizes a requested audio capture source onto `"system"` or `"mic"`.
 * Maps Linux/PipeWire defaults (`"@DEFAULT_MONITOR@"`, `"default"`) to `"system"` and
 * `"@DEFAULT_SOURCE@"` / `"microphone"` to `"mic"`, rejecting control chars and flag injection.
 */
export function normalizeMacOsCaptureSource(source?: string): MacOsAudioCaptureSource {
  if (source === undefined) return "system";
  if (MACOS_CONTROL_CHAR_RE.test(source)) {
    throw new Error("Audio capture source must not contain control characters.");
  }
  const trimmed = source.trim();
  if (!trimmed) return "system";
  if (trimmed.startsWith("-")) {
    throw new Error(`Refused flag-like audio capture source "${trimmed}".`);
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "system" ||
    lower === "loopback" ||
    lower === "@default_monitor@" ||
    lower === "default" ||
    lower === "monitor" ||
    lower === "desktop"
  ) {
    return "system";
  }
  if (
    lower === "mic" ||
    lower === "microphone" ||
    lower === "input" ||
    lower === "@default_source@" ||
    lower === "default-mic"
  ) {
    return "mic";
  }
  throw new Error(
    `Unsupported macOS audio capture source "${trimmed}". Expected "mic" or "system".`,
  );
}

function validateAvfoundationInput(input?: string): string {
  if (input === undefined) return "0";
  if (MACOS_CONTROL_CHAR_RE.test(input)) {
    throw new Error("AVFoundation input identifier must not contain control characters.");
  }
  const trimmed = input.trim();
  if (!trimmed) return "0";
  if (trimmed.startsWith("-") || !AVFOUNDATION_INPUT_RE.test(trimmed)) {
    throw new Error(`Invalid AVFoundation audio input identifier "${trimmed}".`);
  }
  return trimmed;
}

/**
 * Searches absolute directories in POSIX `PATH` for an executable binary.
 * Ignores relative PATH entries (such as `.`) and refuses traversal or non-executable files.
 */
export function findExecutableOnMacOsPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  checkExists?: (path: string) => boolean,
): string | null {
  if (!name || MACOS_CONTROL_CHAR_RE.test(name) || name.includes("/") || name.includes("\\")) {
    return null;
  }
  const rawPath = env["PATH"] ?? "";
  if (!rawPath) return null;
  for (const rawDir of rawPath.split(":")) {
    const dir = rawDir.trim();
    if (!dir || !dir.startsWith("/") || dir.split("/").includes("..")) {
      continue;
    }
    // A macOS path, joined the POSIX way whatever system makes the plan: the bare `join` is
    // this machine's, and on Windows named `\opt\homebrew\bin\rec`.
    const candidate = posix.join(dir, name);
    if (checkExists) {
      if (checkExists(candidate)) return candidate;
      continue;
    }
    try {
      const st = lstatSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o002) === 0) {
        return candidate;
      }
      // Allow Homebrew/system symlinked CLI wrappers (e.g. /opt/homebrew/bin/ffmpeg -> ../Cellar/...)
      // as long as the resolved target exists; native darwin-hands still uses strict rejectSymlinks.
      if (st.isSymbolicLink() && existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // candidate absent
    }
  }
  return null;
}

/**
 * Resolves the macOS CoreAudio capture command plan:
 * 1. Native `darwin-hands capture-audio` binary (strictly validated with `validateNativeBinaryPath`)
 * 2. Fallback `rec` (SoX) on `PATH`
 * 3. Fallback `sox` on `PATH`
 * 4. Fallback `ffmpeg -f avfoundation` on `PATH`
 *
 * Scrubs `DYLD_*` / `LD_*` loader variables from the child environment and NEVER invokes Linux `parec`.
 */
export function resolveMacOsAudioCapturePlan(
  source?: string,
  options: MacOsAudioCaptureOptions = {},
  deps: MacOsAudioCaptureResolveDeps = {},
): MacOsAudioCapturePlan {
  const normalizedSource = normalizeMacOsCaptureSource(source);
  const rate = clampMacOsCaptureRate(options.rate);
  const channels = clampMacOsCaptureChannels(options.channels);
  const format: MacOsAudioCaptureFormat = options.format === "f32le" ? "f32le" : "s16le";
  const baseEnv = deps.env ?? process.env;
  const cleanEnv = scrubNativeHelperEnv(baseEnv);

  const checkExists = deps.checkExists ?? existsSync;
  const validateBinary =
    deps.validateBinaryPath ??
    ((binPath: string) =>
      validateNativeBinaryPath(binPath, {
        // The file is looked at on this machine's disk (`checkDisk`), so it is judged by this
        // machine's rules: on a Mac, macOS's. Judged by macOS's elsewhere, a Windows path was
        // "not absolute", and a Windows file, which keeps no POSIX modes and reads as 0o666,
        // would have been refused as world-writable.
        platform: process.platform,
        checkDisk: true,
        rejectSymlinks: true,
        ...(deps.allowedBinaryRoots ? { allowedRoots: deps.allowedBinaryRoots } : {}),
      }));

  let nativeRejectReason: string | null = null;
  let candidateNative: string | null = null;
  if (deps.darwinHandsBinaryPath !== null) {
    if (typeof deps.darwinHandsBinaryPath === "string" && deps.darwinHandsBinaryPath.trim()) {
      candidateNative = deps.darwinHandsBinaryPath.trim();
    } else {
      const root = deps.appRoot ?? resolveBundledRoot(process.cwd());
      const envOverride = baseEnv["ASTRA_NAVI_DARWIN_HANDS_BIN"];
      candidateNative = resolveNativeDarwinHandsBinary(root, envOverride, checkExists);
    }
  }

  if (candidateNative) {
    const validation = validateBinary(candidateNative);
    if (validation.ok) {
      const seenExcludePids = new Set<number>();
      const effectiveExcludePids: number[] = [];
      const addExcludePid = (pid: number | undefined): void => {
        if (
          typeof pid === "number" &&
          Number.isInteger(pid) &&
          pid > 0 &&
          pid <= 0x7fffffff &&
          !seenExcludePids.has(pid)
        ) {
          seenExcludePids.add(pid);
          effectiveExcludePids.push(pid);
        }
      };
      const includeSelf =
        options.excludeSelfPid !== undefined
          ? options.excludeSelfPid
          : normalizedSource === "system";
      if (includeSelf) {
        addExcludePid(deps.selfPid ?? process.pid);
      }
      if (options.excludePids) {
        for (const pid of options.excludePids) {
          addExcludePid(pid);
        }
      }

      const args = [
        "capture-audio",
        "--rate",
        String(rate),
        "--channels",
        String(channels),
        "--source",
        normalizedSource,
        ...(format !== "s16le" ? ["--format", format] : []),
        ...effectiveExcludePids.flatMap((pid) => ["--exclude-pid", String(pid)]),
      ];
      return {
        backend: "darwin-hands",
        command: validation.resolvedPath,
        args,
        env: cleanEnv,
        source: normalizedSource,
        rate,
        channels,
        format,
        ...(effectiveExcludePids.length > 0 ? { excludePids: effectiveExcludePids } : {}),
      };
    }
    nativeRejectReason = validation.reason;
  }

  const findOnPath =
    deps.resolvePathExecutable ??
    ((name: string, env: NodeJS.ProcessEnv) =>
      findExecutableOnMacOsPath(name, env, deps.checkExists));

  const soxSampleFlags =
    format === "f32le"
      ? ["-b", "32", "-e", "floating-point"]
      : ["-b", "16", "-e", "signed-integer"];

  const recBin = findOnPath("rec", cleanEnv);
  if (recBin) {
    return {
      backend: "rec",
      command: recBin,
      args: [
        "-q",
        "-t",
        "raw",
        ...soxSampleFlags,
        "-L",
        "-r",
        String(rate),
        "-c",
        String(channels),
        "-",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const soxBin = findOnPath("sox", cleanEnv);
  if (soxBin) {
    return {
      backend: "sox",
      command: soxBin,
      args: [
        "-q",
        "-d",
        "-t",
        "raw",
        ...soxSampleFlags,
        "-L",
        "-r",
        String(rate),
        "-c",
        String(channels),
        "-",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const ffmpegBin = findOnPath("ffmpeg", cleanEnv);
  if (ffmpegBin) {
    const avInput = validateAvfoundationInput(options.avfoundationInput);
    return {
      backend: "ffmpeg",
      command: ffmpegBin,
      args: [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "avfoundation",
        "-i",
        `:${avInput}`,
        "-ac",
        String(channels),
        "-ar",
        String(rate),
        "-f",
        format,
        "pipe:1",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const rejectNote = nativeRejectReason ? ` (native binary rejected: ${nativeRejectReason})` : "";
  throw new Error(
    `macOS CoreAudio capture is unavailable: native darwin-hands binary was not found${rejectNote} and no fallback recorder ("rec", "sox", or "ffmpeg") is installed on PATH. Build hands/darwin-hands-native ("swift build -c release") or install SoX ("brew install sox") or FFmpeg ("brew install ffmpeg").`,
  );
}
