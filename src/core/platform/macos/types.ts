import type { ChildProcess } from "node:child_process";
import type { AntiCheatBoundaryGuard } from "../../antiCheatGuard.ts";
import type { Control } from "../../hands.ts";
import type {
  NativeSubstrateAdapterConfig,
  NativeSubstrateSupervisor,
} from "../nativeSubstrate.ts";

export type MacOsCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export type MacOsSpawnCommand = (
  command: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
) => ChildProcess;

export interface MacOsAdapterOptions {
  runCommand?: MacOsCommandRunner;
  spawnCommand?: MacOsSpawnCommand;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
  env?: NodeJS.ProcessEnv;
  darwinHandsBinaryPath?: string | null;
  appRoot?: string;
  checkFileExists?: (path: string) => boolean;
  validateBinaryPath?: MacOsAudioCaptureResolveDeps["validateBinaryPath"];
  resolvePathExecutable?: MacOsAudioCaptureResolveDeps["resolvePathExecutable"];
  allowedBinaryRoots?: readonly string[];
}

export interface MacOsAxControlRecord extends Control {
  axRole: string;
  axSubrole?: string;
  axPath?: number[];
  axIndex?: number;
}

export type ResolvedMacOsKeyStroke =
  | { kind: "keyCode"; keyCode: number; modifiers: string[]; repeat: number }
  | { kind: "keystroke"; key: string; modifiers: string[]; repeat: number };

export type MacOsAudioCaptureSource = "mic" | "system";
export type MacOsAudioCaptureFormat = "s16le" | "f32le";
export type MacOsAudioCaptureBackend = "darwin-hands" | "rec" | "sox" | "ffmpeg";

export interface MacOsAudioCaptureOptions {
  rate?: number;
  channels?: number;
  format?: MacOsAudioCaptureFormat;
  /** Optional AVFoundation audio input index or device name used only for the `ffmpeg` fallback. */
  avfoundationInput?: string;
  /** Additional PIDs (e.g. Electron audio/TTS worker PIDs) to exclude from macOS CoreAudio Process Tap. */
  excludePids?: readonly number[];
  /** Exclude the current host process (`process.pid`) on system audio capture (default `true`). */
  excludeSelfPid?: boolean;
}

export interface MacOsAudioCapturePlan {
  backend: MacOsAudioCaptureBackend;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  source: MacOsAudioCaptureSource;
  rate: number;
  channels: number;
  format: MacOsAudioCaptureFormat;
  excludePids?: number[];
}

export interface MacOsAudioCaptureResolveDeps {
  /** Explicit `darwin-hands` binary path; pass `null` to skip native lookup and test fallbacks. */
  darwinHandsBinaryPath?: string | null;
  appRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkExists?: (path: string) => boolean;
  validateBinaryPath?: (
    binaryPath: string,
  ) => { ok: true; resolvedPath: string } | { ok: false; reason: string };
  resolvePathExecutable?: (name: string, env: NodeJS.ProcessEnv) => string | null;
  allowedBinaryRoots?: readonly string[];
  selfPid?: number;
}
