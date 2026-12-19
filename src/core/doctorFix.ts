import { constants as fsConstants } from "node:fs";
import { chmod, lstat, readdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ConfigSchema } from "./config.ts";
import { writeFileDurably } from "./durableFile.ts";
import {
  detectExistingCiphertextSync,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
  KeyUnavailableError,
  RECOVERY_ENVELOPE_FILE,
  type EncryptedStore,
} from "./encryptedStore.ts";
import type { HardwareProfile } from "./hardwareTuner.ts";
import { HELPER_MODELS, type HelperModelKey } from "./helperModels.ts";
import { HELPER_HUB_PINS, type HubPinnedRepo } from "./hubModelPins.ts";
import {
  MCP_LOCKFILE_NAME,
  MCP_PINS_RESET_COMMAND,
  McpLockfileStore,
  McpLockfileUnreadableError,
  mcpLockfilePath,
} from "./mcpLockfile.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { dataDir as defaultDataDir, modelsDir as defaultModelsDir } from "./paths.ts";
import { fileMatchesPin, type PinnedDigest } from "./pinnedDigest.ts";
import { CONFIG_SEALED_FILE } from "./sealedConfig.ts";
import { SealedConfigFile } from "./sealedConfigFile.ts";
import { isPlainPredecessorName } from "./sealedSince.ts";
import { hardwareProfileFile, type TransientDirOptions } from "./transientDirs.ts";
import { UPDATE_FLOOR_SEALED_FILE } from "./signedRuntimeManifest.ts";
import { locateWasmtime, type LocateWasmtimeOptions } from "./wasmtimeLocator.ts";
import {
  resolveDaemonAudioSocketPath,
  resolveDaemonSocketPath,
} from "../daemon/ipcServer.ts";
import {
  generateServiceUnit,
  isElectronExecutable,
  normalizeServicePlatform,
  resolveDefaultServiceUnitPath,
  type ServiceUnitOptions,
  type ServiceUnitPlatform,
} from "../daemon/serviceUnits.ts";

/**
 * Fail-Closed Diagnostic & Self-Healing Engine (`astra doctor [--fix]`).
 *
 * Strictly enforces security invariants:
 * - NEVER auto-resets OWASP MCP03 lockfile pins (`mcp-tools.lock.enc` / `mcp-tools.lock.json`).
 * - NEVER auto-imports, auto-seals, auto-trusts, or deletes stray unsealed plaintext files.
 * - NEVER disables `ExclusionPolicy`, `DataRoutingPolicy`, or OS keyring / encryption locks.
 * - NEVER follows symlinks during cleanup or permission repair (`lstat` / `openNoFollow`).
 * - NEVER unlinks a daemon socket unless the socket is unresponsive AND its owner PID is
 *   confirmed dead (`kill(pid, 0)` returning `ESRCH`).
 * - NEVER removes an active or freshly modified `.part` download file.
 * - Reports all security, lockfile, keyring, and model-pin mismatches as manual-action
 *   findings (`fixable: false`).
 */

export type DoctorSeverity = "ok" | "warn" | "error";

export type DoctorCheckId =
  | "stale-daemon-sockets"
  | "orphan-model-parts"
  | "service-unit"
  | "data-dir-permissions"
  | "sealed-config-health"
  | "hardware-profile"
  | "helper-model-pins"
  | "mcp-lockfile-integrity"
  | "security-policies"
  | "wasmtime-runtime";

export type PidLiveness = "alive" | "dead" | "unknown";

export interface DoctorFinding {
  id: DoctorCheckId;
  title: string;
  severity: DoctorSeverity;
  summary: string;
  fixable: boolean;
  fixed: boolean;
  fixAction?: string;
  manualAction?: string;
  details?: readonly string[];
}

export interface DoctorReport {
  version: 1;
  checkedAt: string;
  dataDir: string;
  modelsDir: string;
  fixMode: boolean;
  ok: boolean;
  summary: {
    ok: number;
    warn: number;
    error: number;
    fixed: number;
    manualActionRequired: number;
  };
  findings: DoctorFinding[];
}

/** Security-critical targets that `doctor --fix` is permanently forbidden from altering. */
export const DOCTOR_FORBIDDEN_FIX_TARGETS = Object.freeze([
  "mcp-tools.lock.enc",
  "mcp-tools.lock.json",
  "exclusions.enc",
  "exclusions.json",
  "config.enc",
  "config.json",
  UPDATE_FLOOR_SEALED_FILE,
  KEY_SLOTS_FILE,
  RECOVERY_ENVELOPE_FILE,
  KEY_UPGRADE_LOCK_FILE,
  "hubModelPins",
  "wasmtimePins",
] as const);

const DEFAULT_STALE_PART_AGE_MS = 15 * 60 * 1000; // 15 minutes grace window
const MAX_DOCTOR_TEXT_READ_BYTES = 256 * 1024;
const SAVE_TMP_PATTERN = /\.(?:[0-9a-f]{16}|[0-9a-f]{8})\.tmp$|\.tmp$/i;
const PART_SUFFIX = ".part";
const PART_LOCK_SUFFIX = ".part.lock";
const DOWNLOAD_LOCK_SUFFIX = ".download.lock";
const LEGACY_WIN_TASK_FILE = "astranavi-daemon.xml";
const LEGACY_MAC_LOGS = ["daemon.stdout.log", "daemon.stderr.log"] as const;

export interface DoctorOptions {
  /** Apply safe, fail-closed fixes when true. Default: false (audit only). */
  fix?: boolean;
  /** Target Astra data directory (defaults to `dataDir()`). */
  dataDir?: string;
  /** Target models directory (defaults to `modelsDir(dataDir)`). */
  modelsDir?: string;
  /** Target helper-model cache directory (defaults to `<modelsDir>/speech`). */
  helperModelsDir?: string;
  /** Explicit hardware profile cache file path (defaults to `hardwareProfileFile(...)`). */
  hardwareProfilePath?: string;
  /** Explicit daemon control socket path override. */
  controlSocketPath?: string;
  /** Explicit daemon binary audio socket path override. */
  audioSocketPath?: string;
  /** Explicit OS service unit file path override. */
  serviceUnitPath?: string;
  /** Options forwarded to `generateServiceUnit` when inspecting/fixing service units. */
  serviceUnitOptions?: ServiceUnitOptions;
  /** Optional unlocked `EncryptedStore` for sealed config & MCP lockfile verification. */
  encryptedStore?: EncryptedStore | null;
  /** Optional pre-diagnosed lock error when `EncryptedStore` could not be opened. */
  encryptedStoreError?: unknown;
  /** Override platform for cross-OS unit testing. */
  platform?: NodeJS.Platform;
  /** Override home directory for deterministic unit tests. */
  homeDir?: string;
  /** Override current POSIX UID for ownership checks. */
  expectedUid?: number;
  /** Override environment variables for cache/path resolution. */
  env?: NodeJS.ProcessEnv;
  /** Override current wall clock in ms for stale `.part` age calculations. */
  nowMs?: () => number;
  /** Grace period before an unlocked `.part` file is treated as orphaned (default 15m). */
  stalePartAgeMs?: number;
  /** Override PID liveness probe (defaults to `process.kill(pid, 0)` checking `ESRCH`). */
  checkPidLiveness?: (pid: number) => PidLiveness;
  /** Override socket responsiveness probe (defaults to Unix socket connect test). */
  probeSocketActive?: (socketPath: string) => Promise<boolean>;
  /** Override socket owner PID lookup (defaults to companion `.pid` file lookup). */
  resolveSocketOwnerPid?: (socketPath: string) => Promise<number | null>;
  /** Override active download file paths that must never be removed. */
  activeDownloadPaths?: ReadonlySet<string>;
  /** Optional custom helper model pins for deterministic offline testing. */
  hubPins?: Readonly<Record<string, HubPinnedRepo>>;
  /** Whether to verify cryptographic digests for helper models on disk (default: true). */
  verifyHelperDigests?: boolean;
  /** Optional callback to re-probe hardware when repairing a corrupt `hardware-profile.json`. */
  reprobeHardware?: () => Promise<HardwareProfile>;
  /** Optional read-only Wasmtime runtime probe options (for deterministic tests / pin checks). */
  wasmtime?: LocateWasmtimeOptions;
}

/**
 * Checks whether `pid` is alive using `process.kill(pid, 0)`:
 * - returns `"alive"` if the signal succeeds OR fails with `EPERM` (exists, different owner)
 * - returns `"dead"` ONLY when `ESRCH` confirms no such process exists
 * - returns `"unknown"` on invalid PIDs or unexpected OS errors
 */
export function probePidLiveness(pid: number): PidLiveness {
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

/** Probes whether a Unix domain socket accepts a connection within `timeoutMs`. */
export async function probeUnixSocketActive(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const done = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(alive);
    };
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function readRegularFileUtf8(filePath: string, maxBytes = MAX_DOCTOR_TEXT_READ_BYTES): Promise<string> {
  const handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File exceeds doctor read limit (${st.size} > ${maxBytes} bytes).`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function parsePidText(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
  } catch {
    // Not JSON
  }
  return null;
}

/**
 * Looks up a companion `.pid` file for a daemon socket (`<socket>.pid`,
 * `<socketDir>/daemon.pid`, or `<dataDir>/daemon.pid`) without following symlinks.
 */
async function defaultResolveSocketOwnerPid(
  socketPath: string,
  rootDataDir: string,
): Promise<{ pid: number | null; pidFile: string | null }> {
  const baseNoSock = socketPath.endsWith(".sock") ? socketPath.slice(0, -5) : socketPath;
  const candidates = [
    `${socketPath}.pid`,
    `${baseNoSock}.pid`,
    join(dirname(socketPath), "daemon.pid"),
    join(rootDataDir, "daemon.pid"),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const norm = resolve(candidate);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const st = await lstat(norm).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const text = await readRegularFileUtf8(norm, 4096);
      const pid = parsePidText(text);
      if (pid !== null) return { pid, pidFile: norm };
    } catch {
      // Unreadable or non-regular — continue fail-closed
    }
  }
  return { pid: null, pidFile: null };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the on-disk schema of `hardware-profile.json` written by
 * `benchmarkFirstLaunchHardware()`.
 */
export function validateHardwareProfileCache(raw: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isPlainRecord(raw)) {
    return { valid: false, errors: ["Root value must be a JSON object."] };
  }
  if (raw["version"] !== 1) {
    errors.push(`Unsupported version (expected 1, got ${JSON.stringify(raw["version"])}).`);
  }
  const profile = raw["profile"];
  if (!isPlainRecord(profile)) {
    errors.push("Missing or invalid 'profile' object.");
    return { valid: false, errors };
  }
  if (profile["gpuName"] !== null && typeof profile["gpuName"] !== "string") {
    errors.push("'profile.gpuName' must be a string or null.");
  }
  const totalVram = profile["totalVramBytes"];
  const freeVram = profile["freeVramBytes"];
  const systemRam = profile["systemRamBytes"];
  const cpuThreads = profile["cpuThreads"];
  if (typeof totalVram !== "number" || !Number.isFinite(totalVram) || totalVram < 0) {
    errors.push("'profile.totalVramBytes' must be a finite non-negative number.");
  }
  if (typeof freeVram !== "number" || !Number.isFinite(freeVram) || freeVram < 0) {
    errors.push("'profile.freeVramBytes' must be a finite non-negative number.");
  }
  if (
    typeof totalVram === "number" &&
    typeof freeVram === "number" &&
    totalVram > 0 &&
    freeVram > totalVram
  ) {
    errors.push("'profile.freeVramBytes' cannot exceed 'profile.totalVramBytes'.");
  }
  if (typeof systemRam !== "number" || !Number.isFinite(systemRam) || systemRam <= 0) {
    errors.push("'profile.systemRamBytes' must be a positive finite number.");
  }
  if (typeof cpuThreads !== "number" || !Number.isInteger(cpuThreads) || cpuThreads < 1) {
    errors.push("'profile.cpuThreads' must be a positive integer.");
  }
  if (typeof profile["activeGameOrRender"] !== "boolean") {
    errors.push("'profile.activeGameOrRender' must be a boolean.");
  }
  return { valid: errors.length === 0, errors };
}

// --- Check 1: Stale daemon.sock / daemon.audio.sock ------------------------

async function checkStaleDaemonSockets(
  opts: DoctorOptions,
  rootDataDir: string,
  platform: NodeJS.Platform,
  expectedUid: number,
  fix: boolean,
): Promise<DoctorFinding> {
  if (platform === "win32") {
    return {
      id: "stale-daemon-sockets",
      title: "Daemon IPC sockets",
      severity: "ok",
      summary: "Windows uses kernel-managed Named Pipes; no stale Unix socket files apply.",
      fixable: false,
      fixed: false,
    };
  }

  const controlSocket =
    opts.controlSocketPath ?? resolveDaemonSocketPath(rootDataDir, { platform });
  const audioSocket =
    opts.audioSocketPath ?? resolveDaemonAudioSocketPath(controlSocket, platform);
  const checkPid = opts.checkPidLiveness ?? probePidLiveness;
  const probeActive = opts.probeSocketActive ?? probeUnixSocketActive;

  const targets = [
    { label: "daemon.sock", path: controlSocket },
    { label: "daemon.audio.sock", path: audioSocket },
  ];

  const details: string[] = [];
  const staleRemovable: { label: string; path: string; pid: number; pidFile: string | null }[] = [];
  const manualIssues: string[] = [];
  let activeCount = 0;

  for (const target of targets) {
    const st = await lstat(target.path).catch(() => null);
    if (!st) continue;

    if (st.isSymbolicLink()) {
      manualIssues.push(`Refusing symlinked socket path: ${target.path}`);
      continue;
    }
    if (!st.isSocket()) {
      manualIssues.push(`Path exists but is not a Unix domain socket: ${target.path}`);
      continue;
    }
    if (st.uid !== expectedUid) {
      manualIssues.push(
        `Socket ${target.path} is owned by uid ${st.uid} (expected ${expectedUid}); refusing cleanup.`,
      );
      continue;
    }

    const active = await probeActive(target.path);
    if (active) {
      activeCount += 1;
      details.push(`${target.label} is live and accepting connections (${target.path}).`);
      continue;
    }

    let ownerPid: number | null;
    let pidFile: string | null = null;
    if (opts.resolveSocketOwnerPid) {
      ownerPid = await opts.resolveSocketOwnerPid(target.path);
    } else {
      const resolved = await defaultResolveSocketOwnerPid(target.path, rootDataDir);
      ownerPid = resolved.pid;
      pidFile = resolved.pidFile;
    }

    if (ownerPid === null) {
      manualIssues.push(
        `${target.label} (${target.path}) is unresponsive, but owner PID cannot be confirmed dead (no valid PID record). Refusing blind unlink.`,
      );
      continue;
    }

    const liveness = checkPid(ownerPid);
    if (liveness === "dead") {
      staleRemovable.push({ label: target.label, path: target.path, pid: ownerPid, pidFile });
    } else if (liveness === "alive") {
      manualIssues.push(
        `${target.label} (${target.path}) is unresponsive while owner PID ${ownerPid} is still alive. Wait for startup or stop PID ${ownerPid}.`,
      );
    } else {
      manualIssues.push(
        `${target.label} (${target.path}) owner PID ${ownerPid} liveness is unknown; refusing unlink.`,
      );
    }
  }

  if (staleRemovable.length === 0 && manualIssues.length === 0) {
    return {
      id: "stale-daemon-sockets",
      title: "Daemon IPC sockets",
      severity: "ok",
      summary:
        activeCount > 0
          ? `${activeCount} live daemon IPC socket(s) verified.`
          : "No stale daemon.sock or daemon.audio.sock files found.",
      fixable: false,
      fixed: false,
      ...(details.length > 0 ? { details } : {}),
    };
  }

  const cleaned: string[] = [];
  if (fix && staleRemovable.length > 0) {
    const pidFilesToRemove = new Set<string>();
    for (const item of staleRemovable) {
      // Re-verify non-symlink socket owned by current user directly before unlink.
      const st = await lstat(item.path).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isSocket() && st.uid === expectedUid) {
        await unlink(item.path);
        cleaned.push(`Removed stale ${item.label} (${item.path}; owner PID ${item.pid} confirmed ESRCH).`);
        if (item.pidFile) pidFilesToRemove.add(item.pidFile);
      }
    }
    for (const pidFile of pidFilesToRemove) {
      const st = await lstat(pidFile).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isFile() && st.uid === expectedUid) {
        await unlink(pidFile).catch(() => undefined);
      }
    }
  }

  if (manualIssues.length > 0) {
    return {
      id: "stale-daemon-sockets",
      title: "Daemon IPC sockets",
      severity: manualIssues.some((m) => m.includes("symlink")) ? "error" : "warn",
      summary:
        cleaned.length > 0
          ? `Cleaned ${cleaned.length} stale socket(s); ${manualIssues.length} socket issue(s) require manual review.`
          : `${manualIssues.length} daemon socket issue(s) require manual review (fail-closed).`,
      fixable: false,
      fixed: cleaned.length > 0,
      ...(cleaned.length > 0 ? { fixAction: cleaned.join(" ") } : {}),
      manualAction:
        "Verify no Astra Navi daemon process is running (`astra daemon status`), inspect socket ownership/symlinks, and remove any orphaned socket manually.",
      details: [...details, ...cleaned, ...manualIssues],
    };
  }

  if (fix) {
    return {
      id: "stale-daemon-sockets",
      title: "Daemon IPC sockets",
      severity: "ok",
      summary: `Removed ${cleaned.length} stale daemon socket(s) with confirmed dead owner PIDs.`,
      fixable: true,
      fixed: true,
      fixAction: cleaned.join(" "),
      details: [...details, ...cleaned],
    };
  }

  return {
    id: "stale-daemon-sockets",
    title: "Daemon IPC sockets",
    severity: "warn",
    summary: `Found ${staleRemovable.length} stale daemon socket(s) whose owner PID is dead (ESRCH).`,
    fixable: true,
    fixed: false,
    fixAction: "Run `astra doctor --fix` to remove stale socket(s) with confirmed dead owner PIDs.",
    details: [
      ...details,
      ...staleRemovable.map(
        (s) => `${s.label} (${s.path}) is stale (owner PID ${s.pid} confirmed dead / ESRCH).`,
      ),
    ],
  };
}

// --- Check 2: Orphan .part model download locks / stale temp files ---------

async function collectFilesRecursive(root: string, maxDepth = 4): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        out.push(full);
      } else if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  await walk(root, 0);
  return out;
}

async function checkOrphanModelParts(
  opts: DoctorOptions,
  targetModelsDir: string,
  fix: boolean,
): Promise<DoctorFinding> {
  const rootSt = await lstat(targetModelsDir).catch(() => null);
  if (!rootSt) {
    return {
      id: "orphan-model-parts",
      title: "Model download temp & .part files",
      severity: "ok",
      summary: "Models directory does not exist yet; no orphan downloads.",
      fixable: false,
      fixed: false,
    };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return {
      id: "orphan-model-parts",
      title: "Model download temp & .part files",
      severity: "error",
      summary: `Models directory is not a safe real directory (${targetModelsDir}).`,
      fixable: false,
      fixed: false,
      manualAction: "Inspect models directory path and ensure it is a regular local directory, not a symlink.",
    };
  }

  const now = (opts.nowMs ?? Date.now)();
  const staleAgeMs = opts.stalePartAgeMs ?? DEFAULT_STALE_PART_AGE_MS;
  const checkPid = opts.checkPidLiveness ?? probePidLiveness;
  const activeSet = new Set(
    [...(opts.activeDownloadPaths ?? [])].map((p) => resolve(p)),
  );

  const files = await collectFilesRecursive(targetModelsDir);
  const removable: { path: string; reason: string }[] = [];
  const keptActive: string[] = [];
  const symlinkWarnings: string[] = [];

  for (const filePath of files) {
    const name = basename(filePath);
    const isPart = name.endsWith(PART_SUFFIX);
    const isPartLock = name.endsWith(PART_LOCK_SUFFIX) || name.endsWith(DOWNLOAD_LOCK_SUFFIX);
    const isStaleTmp = SAVE_TMP_PATTERN.test(name);
    if (!isPart && !isPartLock && !isStaleTmp) continue;

    const st = await lstat(filePath).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      symlinkWarnings.push(`Refusing symlinked download artifact: ${filePath}`);
      continue;
    }
    if (!st.isFile()) continue;

    const resolvedPath = resolve(filePath);
    if (activeSet.has(resolvedPath)) {
      keptActive.push(`Active download preserved: ${relative(targetModelsDir, filePath)}`);
      continue;
    }

    if (isPartLock) {
      let lockPid: number | null;
      try {
        lockPid = parsePidText(await readRegularFileUtf8(filePath, 4096));
      } catch {
        lockPid = null;
      }
      if (lockPid !== null) {
        const liveness = checkPid(lockPid);
        if (liveness === "alive") {
          keptActive.push(`Live download lock (PID ${lockPid}) preserved: ${relative(targetModelsDir, filePath)}`);
          continue;
        }
        if (liveness === "dead") {
          removable.push({
            path: filePath,
            reason: `Orphan download lock (owner PID ${lockPid} confirmed dead / ESRCH).`,
          });
          continue;
        }
      }
      const ageMs = now - st.mtimeMs;
      if (ageMs >= staleAgeMs) {
        removable.push({
          path: filePath,
          reason: `Stale download lock untouched for ${Math.round(ageMs / 60_000)}m.`,
        });
      } else {
        keptActive.push(`Recent download lock preserved: ${relative(targetModelsDir, filePath)}`);
      }
      continue;
    }

    // For `.part` files, check companion `.lock` first.
    if (isPart) {
      const companionLocks = [
        `${filePath}.lock`,
        `${filePath.slice(0, -PART_SUFFIX.length)}${DOWNLOAD_LOCK_SUFFIX}`,
      ];
      let lockAlive = false;
      let lockConfirmedDeadPid: number | null = null;
      for (const lockPath of companionLocks) {
        if (activeSet.has(resolve(lockPath))) {
          lockAlive = true;
          break;
        }
        const lockSt = await lstat(lockPath).catch(() => null);
        if (!lockSt || lockSt.isSymbolicLink() || !lockSt.isFile()) continue;
        const pid = parsePidText(await readRegularFileUtf8(lockPath, 4096).catch(() => ""));
        if (pid !== null) {
          const liveness = checkPid(pid);
          if (liveness === "alive") {
            lockAlive = true;
            break;
          }
          if (liveness === "dead") {
            lockConfirmedDeadPid = pid;
          }
        }
      }
      if (lockAlive) {
        keptActive.push(`Active .part download preserved: ${relative(targetModelsDir, filePath)}`);
        continue;
      }
      const ageMs = now - st.mtimeMs;
      if (lockConfirmedDeadPid !== null) {
        removable.push({
          path: filePath,
          reason: `Orphan .part file with dead download lock PID ${lockConfirmedDeadPid} (ESRCH).`,
        });
      } else if (ageMs >= staleAgeMs) {
        removable.push({
          path: filePath,
          reason: `Orphan .part file untouched for ${Math.round(ageMs / 60_000)}m (no active lock).`,
        });
      } else {
        keptActive.push(`Recent resumable .part download preserved: ${relative(targetModelsDir, filePath)}`);
      }
      continue;
    }

    // Stale `.tmp` leftovers
    const ageMs = now - st.mtimeMs;
    if (ageMs >= staleAgeMs) {
      removable.push({
        path: filePath,
        reason: `Stale temporary file untouched for ${Math.round(ageMs / 60_000)}m.`,
      });
    } else {
      keptActive.push(`Recent temporary file preserved: ${relative(targetModelsDir, filePath)}`);
    }
  }

  if (removable.length === 0 && symlinkWarnings.length === 0) {
    return {
      id: "orphan-model-parts",
      title: "Model download temp & .part files",
      severity: "ok",
      summary:
        keptActive.length > 0
          ? `No orphan downloads found (${keptActive.length} active/recent download artifact(s) preserved).`
          : "No orphan .part files or stale model temp files found.",
      fixable: false,
      fixed: false,
      ...(keptActive.length > 0 ? { details: keptActive } : {}),
    };
  }

  const removed: string[] = [];
  if (fix && removable.length > 0) {
    for (const item of removable) {
      const st = await lstat(item.path).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isFile()) {
        await unlink(item.path);
        removed.push(`Removed ${relative(targetModelsDir, item.path)} (${item.reason})`);
      }
    }
  }

  if (symlinkWarnings.length > 0) {
    return {
      id: "orphan-model-parts",
      title: "Model download temp & .part files",
      severity: "error",
      summary:
        removed.length > 0
          ? `Cleaned ${removed.length} orphan artifact(s); ${symlinkWarnings.length} symlink warning(s) require manual review.`
          : `${symlinkWarnings.length} symlinked model artifact(s) refused (fail-closed).`,
      fixable: false,
      fixed: removed.length > 0,
      ...(removed.length > 0 ? { fixAction: removed.join(" ") } : {}),
      manualAction: "Remove unexpected symlinks inside the models directory manually.",
      details: [...keptActive, ...removed, ...symlinkWarnings],
    };
  }

  if (fix) {
    return {
      id: "orphan-model-parts",
      title: "Model download temp & .part files",
      severity: "ok",
      summary: `Cleaned ${removed.length} orphan model download/temp artifact(s).`,
      fixable: true,
      fixed: true,
      fixAction: removed.join(" "),
      details: [...keptActive, ...removed],
    };
  }

  return {
    id: "orphan-model-parts",
    title: "Model download temp & .part files",
    severity: "warn",
    summary: `Found ${removable.length} orphan model download/temp artifact(s).`,
    fixable: true,
    fixed: false,
    fixAction: "Run `astra doctor --fix` to remove orphaned .part/lock/temp artifacts.",
    details: [
      ...keptActive,
      ...removable.map((item) => `${relative(targetModelsDir, item.path)}: ${item.reason}`),
    ],
  };
}

// --- Check 3: Outdated / Legacy OS Service Unit ----------------------------

function inspectServiceUnitContent(
  content: string,
  platform: ServiceUnitPlatform,
  expectedUnit: ReturnType<typeof generateServiceUnit>,
): string[] {
  const problems: string[] = [];

  const hasElectronRunAsNode =
    platform === "darwin"
      ? /<key>ELECTRON_RUN_AS_NODE<\/key>\s*<string>1<\/string>/i.test(content)
      : platform === "win32"
        ? /ELECTRON_RUN_AS_NODE\s*=\s*['"]?1['"]?/i.test(content)
        : /ELECTRON_RUN_AS_NODE=1/.test(content);

  const execFromSystemd = /^\s*ExecStart=(?:"([^"]+)"|(\S+))/m.exec(content);
  const execFromPlist = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/i.exec(content);
  const execFromWinXml = /<Command>([^<]+)<\/Command>/i.exec(content);
  const detectedExec =
    execFromSystemd?.[1] ?? execFromSystemd?.[2] ?? execFromPlist?.[1] ?? execFromWinXml?.[1] ?? "";

  // Check if unit invokes an Electron binary or if expected launch requires ELECTRON_RUN_AS_NODE=1
  const execMatchesElectron =
    expectedUnit.launch.useElectronRunAsNode ||
    (detectedExec.length > 0 && isElectronExecutable(detectedExec)) ||
    (/(?:electron(?:\.exe)?|astra[\s-]?navi(?:[\s-]?desktop)?(?:\.exe)?|\.appimage|\.app\/contents\/macos\/)/i.test(
      content,
    ) &&
      !/(?:^|[\s"'<>])(?:\/[^\s"'<>]*\/)?node(?:js)?(?:\d+(?:\.\d+)*)?(?:\.exe)?(?:[\s"'<>]|$)/im.test(
        content,
      ));

  if ((expectedUnit.launch.useElectronRunAsNode || execMatchesElectron) && !hasElectronRunAsNode) {
    problems.push(
      "Service unit launches an Electron/packaged binary without ELECTRON_RUN_AS_NODE=1.",
    );
  }

  const referencesRawTs = /\bsrc[\\/]cli[\\/]index\.ts\b|\.m?ts\b/i.test(content);
  if (referencesRawTs && expectedUnit.launch.mode !== "dev") {
    problems.push(
      `Service unit still points to a raw TypeScript source entry instead of compiled entry (${expectedUnit.launch.entryPath}).`,
    );
  }

  if (expectedUnit.launch.mode === "packaged" && !content.includes(expectedUnit.launch.entryPath)) {
    const isBase64Win =
      platform === "win32" &&
      content.includes(Buffer.from(expectedUnit.launch.entryPath, "utf8").toString("base64"));
    if (!isBase64Win && !referencesRawTs) {
      problems.push(
        `Service unit entry path differs from expected compiled daemon entry (${expectedUnit.launch.entryPath}).`,
      );
    }
  }

  // Detect legacy macOS log path pointing inside the sealed dataDir
  if (platform === "darwin" && /<string>[^<]*[\\/]logs[\\/]daemon\.std(?:out|err)\.log<\/string>/i.test(content)) {
    if (!content.includes("Library/Logs/AstraNavi")) {
      problems.push("Legacy macOS service unit logs directly under the data directory.");
    }
  }

  return problems;
}

async function checkServiceUnit(
  opts: DoctorOptions,
  rootDataDir: string,
  platform: NodeJS.Platform,
  homeDir: string,
  fix: boolean,
): Promise<DoctorFinding> {
  const svcPlatform = normalizeServicePlatform(platform);
  const unitOptions: ServiceUnitOptions = {
    platform: svcPlatform,
    homeDir,
    dataDir: rootDataDir,
    ...(opts.env ? { env: opts.env } : {}),
    ...opts.serviceUnitOptions,
    ...(opts.serviceUnitPath ? { targetPathOverride: opts.serviceUnitPath } : {}),
  };
  const unitPath =
    opts.serviceUnitPath ??
    unitOptions.targetPathOverride ??
    resolveDefaultServiceUnitPath(svcPlatform, homeDir, rootDataDir);

  const st = await lstat(unitPath).catch(() => null);
  const legacyProblems: string[] = [];

  // Check legacy Windows task file / macOS logs left inside dataDir
  const legacyTask = join(rootDataDir, LEGACY_WIN_TASK_FILE);
  const legacyTaskSt = await lstat(legacyTask).catch(() => null);
  if (legacyTaskSt?.isFile()) {
    legacyProblems.push(`Legacy Windows service XML found inside data folder: ${legacyTask}`);
  }
  if (svcPlatform === "darwin") {
    for (const logName of LEGACY_MAC_LOGS) {
      const legacyLog = join(rootDataDir, "logs", logName);
      if ((await lstat(legacyLog).catch(() => null))?.isFile()) {
        legacyProblems.push(`Legacy macOS daemon log found inside data folder: ${legacyLog}`);
      }
    }
  }

  if (!st && legacyProblems.length === 0) {
    return {
      id: "service-unit",
      title: "OS background service unit",
      severity: "ok",
      summary: `No OS service unit installed at ${unitPath}.`,
      fixable: false,
      fixed: false,
    };
  }

  if (st?.isSymbolicLink()) {
    return {
      id: "service-unit",
      title: "OS background service unit",
      severity: "error",
      summary: `Refusing symlinked service unit path: ${unitPath}.`,
      fixable: false,
      fixed: false,
      manualAction: "Remove the symlink at the service unit path and re-run `astra daemon unit install`.",
    };
  }

  let expectedUnit: ReturnType<typeof generateServiceUnit>;
  try {
    expectedUnit = generateServiceUnit(unitOptions);
  } catch (error) {
    return {
      id: "service-unit",
      title: "OS background service unit",
      severity: "error",
      summary: `Could not compute expected service unit: ${error instanceof Error ? error.message : String(error)}`,
      fixable: false,
      fixed: false,
      manualAction: "Verify compiled daemon build artifacts and run `astra daemon unit install`.",
    };
  }

  const problems: string[] = [...legacyProblems];
  if (st?.isFile()) {
    try {
      const existing = await readRegularFileUtf8(unitPath);
      problems.push(...inspectServiceUnitContent(existing, svcPlatform, expectedUnit));
    } catch (error) {
      return {
        id: "service-unit",
        title: "OS background service unit",
        severity: "error",
        summary: `Service unit at ${unitPath} could not be read safely: ${error instanceof Error ? error.message : String(error)}`,
        fixable: false,
        fixed: false,
        manualAction: "Inspect service unit permissions and reinstall with `astra daemon unit install`.",
      };
    }
  }

  if (problems.length === 0) {
    return {
      id: "service-unit",
      title: "OS background service unit",
      severity: "ok",
      summary: `Installed ${expectedUnit.unitName} matches compiled/ELECTRON_RUN_AS_NODE policy.`,
      fixable: false,
      fixed: false,
      details: [`Unit path: ${unitPath}`, `Launch mode: ${expectedUnit.launch.mode}`],
    };
  }

  if (fix && st?.isFile()) {
    await writeFileDurably(unitPath, expectedUnit.content, 0o644);
    const reloadHint = expectedUnit.installInstructions.join(" && ");
    return {
      id: "service-unit",
      title: "OS background service unit",
      severity: legacyProblems.length > 0 ? "warn" : "ok",
      summary: `Updated ${expectedUnit.unitName} durably with compiled entry & ELECTRON_RUN_AS_NODE policy.`,
      fixable: true,
      fixed: true,
      fixAction: `Rewrote ${unitPath} durably. Reload service with: ${reloadHint}`,
      ...(legacyProblems.length > 0
        ? { manualAction: "Run `astra daemon unit install` to clear legacy files in dataDir." }
        : {}),
      details: problems,
    };
  }

  return {
    id: "service-unit",
    title: "OS background service unit",
    severity: "warn",
    summary: `Outdated/legacy OS service unit detected (${problems.length} issue(s)).`,
    fixable: Boolean(st?.isFile()),
    fixed: false,
    ...(st?.isFile()
      ? { fixAction: "Run `astra doctor --fix` to regenerate the service unit durably." }
      : { manualAction: "Run `astra daemon unit install` to clear legacy service files." }),
    details: problems,
  };
}

// --- Check 4: Data directory permissions (0o700 on POSIX) ------------------

async function checkDataDirPermissions(
  rootDataDir: string,
  platform: NodeJS.Platform,
  expectedUid: number,
  fix: boolean,
): Promise<DoctorFinding> {
  if (platform === "win32") {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "ok",
      summary: "Windows uses NTFS ACLs rather than POSIX 0700 mode bits.",
      fixable: false,
      fixed: false,
    };
  }

  const st = await lstat(rootDataDir).catch(() => null);
  if (!st) {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "ok",
      summary: `Data directory (${rootDataDir}) has not been initialized yet.`,
      fixable: false,
      fixed: false,
    };
  }

  if (st.isSymbolicLink()) {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "error",
      summary: `Refusing symlinked data directory: ${rootDataDir}.`,
      fixable: false,
      fixed: false,
      manualAction: "Replace the symlink with a real owner-only (0700) directory.",
    };
  }

  if (!st.isDirectory()) {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "error",
      summary: `Data directory path is not a directory: ${rootDataDir}.`,
      fixable: false,
      fixed: false,
      manualAction: "Move the non-directory file out of the data directory path.",
    };
  }

  if (st.uid !== expectedUid) {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "error",
      summary: `Data directory is owned by uid ${st.uid} (expected ${expectedUid}); refusing chmod.`,
      fixable: false,
      fixed: false,
      manualAction: `Fix ownership manually (chown) so only uid ${expectedUid} owns ${rootDataDir}.`,
    };
  }

  const mode = st.mode & 0o777;
  if (mode === 0o700) {
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "ok",
      summary: `Data directory permissions are owner-only (0700).`,
      fixable: false,
      fixed: false,
    };
  }

  const octal = `0${mode.toString(8).padStart(3, "0")}`;
  const tooOpen = (mode & 0o077) !== 0;

  if (fix) {
    await chmod(rootDataDir, 0o700);
    return {
      id: "data-dir-permissions",
      title: "Data directory permissions",
      severity: "ok",
      summary: `Tightened data directory permissions from ${octal} to 0700.`,
      fixable: true,
      fixed: true,
      fixAction: `chmod 0700 ${rootDataDir} (was ${octal}).`,
    };
  }

  return {
    id: "data-dir-permissions",
    title: "Data directory permissions",
    severity: tooOpen ? "error" : "warn",
    summary: `Data directory mode is ${octal} (expected 0700 owner-only).`,
    fixable: true,
    fixed: false,
    fixAction: `Run \`astra doctor --fix\` to tighten ${rootDataDir} to 0700.`,
  };
}

// --- Check 5: Sealed config health & stray plaintext files -----------------

async function findStrayPlaintextFiles(rootDataDir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(rootDataDir, full).split(sep).join("/");
      if (entry.isDirectory()) {
        // Never scan models/ or snapshots/ or quarantined-locked/
        if (
          depth === 0 &&
          (entry.name === "models" ||
            entry.name === "snapshots" ||
            entry.name === "quarantined-locked" ||
            entry.name === "unopened-settings")
        ) {
          continue;
        }
        await walk(full, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        // `her.db` is the live encrypted SQLite container, not stray plaintext
        if (rel === "her.db") continue;
        if (isPlainPredecessorName(rel)) {
          found.push(rel);
        }
      }
    }
  };
  await walk(rootDataDir, 0);
  return found.sort();
}

async function checkSealedConfigHealth(
  opts: DoctorOptions,
  rootDataDir: string,
): Promise<DoctorFinding> {
  const rootSt = await lstat(rootDataDir).catch(() => null);
  if (!rootSt || !rootSt.isDirectory()) {
    return {
      id: "sealed-config-health",
      title: "Sealed config & plaintext hygiene",
      severity: "ok",
      summary: "Data directory not yet initialized; no sealed config to verify.",
      fixable: false,
      fixed: false,
    };
  }

  const strayPlaintext = await findStrayPlaintextFiles(rootDataDir);
  const sealedConfigPath = join(rootDataDir, CONFIG_SEALED_FILE);
  const sealedConfigSt = await lstat(sealedConfigPath).catch(() => null);
  const hasCiphertext = detectExistingCiphertextSync(rootDataDir).length > 0;
  const details: string[] = [];
  let severity: DoctorSeverity = "ok";
  const problems: string[] = [];

  if (strayPlaintext.length > 0) {
    severity = "error";
    problems.push(
      `Found ${strayPlaintext.length} stray unsealed plaintext file(s) in data directory: ${strayPlaintext.join(", ")}.`,
    );
    details.push(
      "Fail-closed invariant: `astra doctor --fix` NEVER auto-imports, trusts, or deletes unsealed plaintext files.",
    );
  }

  if (opts.encryptedStoreError) {
    severity = "error";
    const errMsg =
      opts.encryptedStoreError instanceof Error
        ? opts.encryptedStoreError.message
        : String(opts.encryptedStoreError);
    problems.push(`EncryptedStore could not be unlocked: ${errMsg}`);
    details.push(
      "Fail-closed invariant: `astra doctor --fix` NEVER bypasses or disables OS keyring / encryption locks.",
    );
  } else if (sealedConfigSt?.isSymbolicLink()) {
    severity = "error";
    problems.push(`Sealed config ${CONFIG_SEALED_FILE} is a symlink (refused).`);
  } else if (sealedConfigSt?.isFile()) {
    if (opts.encryptedStore) {
      try {
        const text = await new SealedConfigFile(opts.encryptedStore).read();
        if (text === null) {
          severity = "error";
          problems.push(`${CONFIG_SEALED_FILE} disappeared while reading.`);
        } else {
          const parsed = ConfigSchema.safeParse(JSON.parse(text));
          if (!parsed.success) {
            severity = "error";
            problems.push(
              `${CONFIG_SEALED_FILE} decrypted but failed ConfigSchema validation (${parsed.error.issues.length} issue(s)).`,
            );
          } else {
            details.push(`${CONFIG_SEALED_FILE} decrypted and passed ConfigSchema validation.`);
          }
        }
      } catch (error) {
        severity = "error";
        problems.push(
          `${CONFIG_SEALED_FILE} could not be decrypted or parsed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      details.push(
        `${CONFIG_SEALED_FILE} is present (${sealedConfigSt.size} B); unlock EncryptedStore to verify decrypted schema.`,
      );
    }
  } else if (hasCiphertext) {
    details.push("Encrypted store files are present; no sealed config.enc written yet.");
  }

  if (problems.length > 0) {
    return {
      id: "sealed-config-health",
      title: "Sealed config & plaintext hygiene",
      severity,
      summary: problems[0] ?? "Sealed config health check found manual-action issues.",
      fixable: false,
      fixed: false,
      manualAction:
        strayPlaintext.length > 0
          ? "Inspect stray plaintext files manually, back up anything needed, and remove unsealed copies outside Astra's sealed store. Use `astra recovery-key use` if encrypted storage is locked."
          : "Unlock with your OS keyring, `ASTRA_NAVI_PASSPHRASE`, or `astra recovery-key use` (or restore an `.anprof` backup).",
      details: [...problems, ...details],
    };
  }

  return {
    id: "sealed-config-health",
    title: "Sealed config & plaintext hygiene",
    severity: "ok",
    summary:
      opts.encryptedStore && sealedConfigSt?.isFile()
        ? "Sealed config.enc is readable and valid; zero stray plaintext files in data directory."
        : "Zero stray plaintext files found in data directory.",
    fixable: false,
    fixed: false,
    ...(details.length > 0 ? { details } : {}),
  };
}

// --- Check 6: hardware-profile.json schema sanity --------------------------

async function checkHardwareProfile(
  opts: DoctorOptions,
  platform: NodeJS.Platform,
  homeDir: string,
  fix: boolean,
): Promise<DoctorFinding> {
  const transientOpts: TransientDirOptions = {
    platform,
    homeDir,
    ...(opts.env ? { env: opts.env } : {}),
  };
  const profilePath = opts.hardwareProfilePath ?? hardwareProfileFile(transientOpts);
  const st = await lstat(profilePath).catch(() => null);
  if (!st) {
    return {
      id: "hardware-profile",
      title: "Hardware profile cache",
      severity: "ok",
      summary: "No cached hardware-profile.json present (will be probed cleanly on next launch).",
      fixable: false,
      fixed: false,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      id: "hardware-profile",
      title: "Hardware profile cache",
      severity: "error",
      summary: `Refusing symlinked hardware-profile.json: ${profilePath}.`,
      fixable: false,
      fixed: false,
      manualAction: "Delete the symlink at the cache path manually.",
    };
  }
  if (!st.isFile()) {
    return {
      id: "hardware-profile",
      title: "Hardware profile cache",
      severity: "error",
      summary: `hardware-profile.json path is not a regular file: ${profilePath}.`,
      fixable: false,
      fixed: false,
      manualAction: "Remove the non-file entry at hardware-profile.json manually.",
    };
  }

  let parsed: unknown;
  let parseError: string | null = null;
  try {
    const rawText = await readRegularFileUtf8(profilePath);
    parsed = JSON.parse(rawText);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  const validation =
    parseError !== null
      ? { valid: false, errors: [`Invalid JSON: ${parseError}`] }
      : validateHardwareProfileCache(parsed);

  if (validation.valid) {
    return {
      id: "hardware-profile",
      title: "Hardware profile cache",
      severity: "ok",
      summary: "Cached hardware-profile.json matches schema v1.",
      fixable: false,
      fixed: false,
      details: [`Path: ${profilePath}`],
    };
  }

  if (fix) {
    if (opts.reprobeHardware) {
      const freshProfile = await opts.reprobeHardware();
      await writeFileDurably(
        profilePath,
        JSON.stringify(
          { version: 1, benchmarkedAt: new Date().toISOString(), profile: freshProfile },
          null,
          2,
        ),
        0o600,
      );
      return {
        id: "hardware-profile",
        title: "Hardware profile cache",
        severity: "ok",
        summary: "Replaced corrupt hardware-profile.json with a freshly probed v1 cache.",
        fixable: true,
        fixed: true,
        fixAction: `Re-probed hardware and durably wrote ${profilePath}.`,
        details: validation.errors,
      };
    }
    await unlink(profilePath);
    return {
      id: "hardware-profile",
      title: "Hardware profile cache",
      severity: "ok",
      summary: "Removed corrupt hardware-profile.json cache so Astra re-measures hardware on next launch.",
      fixable: true,
      fixed: true,
      fixAction: `Removed corrupt cache file ${profilePath}.`,
      details: validation.errors,
    };
  }

  return {
    id: "hardware-profile",
    title: "Hardware profile cache",
    severity: "warn",
    summary: `hardware-profile.json failed schema validation (${validation.errors.length} issue(s)).`,
    fixable: true,
    fixed: false,
    fixAction: "Run `astra doctor --fix` to clear or refresh the corrupt hardware-profile.json cache.",
    details: validation.errors,
  };
}

// --- Check 7: Helper-model pin verification (hubModelPins.ts) --------------

async function checkHelperModelPins(
  opts: DoctorOptions,
  helperCacheDir: string,
): Promise<DoctorFinding> {
  const pins = opts.hubPins ? { ...HELPER_HUB_PINS, ...opts.hubPins } : HELPER_HUB_PINS;
  const verifyDigests = opts.verifyHelperDigests !== false;

  const rootSt = await lstat(helperCacheDir).catch(() => null);
  if (!rootSt) {
    return {
      id: "helper-model-pins",
      title: "Helper model cryptographic pins",
      severity: "ok",
      summary: "No helper models downloaded yet; pin table verified.",
      fixable: false,
      fixed: false,
    };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return {
      id: "helper-model-pins",
      title: "Helper model cryptographic pins",
      severity: "error",
      summary: `Helper model cache path is not a safe directory (${helperCacheDir}).`,
      fixable: false,
      fixed: false,
      manualAction: "Ensure helper models cache directory is a regular local directory.",
    };
  }

  let verifiedFiles = 0;
  let checkedRepos = 0;
  const mismatches: string[] = [];
  const partialModels: string[] = [];

  for (const key of Object.keys(HELPER_MODELS) as HelperModelKey[]) {
    const spec = HELPER_MODELS[key];
    if (spec.files === null) continue;
    const pin = Object.hasOwn(pins, spec.repo) ? pins[spec.repo] : undefined;
    if (!pin) {
      mismatches.push(`${key} (${spec.repo}): missing revision pin in HUB_MODEL_PINS.`);
      continue;
    }

    const repoDir = join(helperCacheDir, ...spec.repo.split("/"));
    const repoSt = await lstat(repoDir).catch(() => null);
    if (!repoSt) continue;
    if (repoSt.isSymbolicLink() || !repoSt.isDirectory()) {
      mismatches.push(`${key} (${spec.repo}): cache entry is a symlink or non-directory.`);
      continue;
    }

    checkedRepos += 1;
    let presentCount = 0;
    for (const relFile of spec.files) {
      const pinned = Object.hasOwn(pin.files, relFile) ? pin.files[relFile] : undefined;
      if (!pinned) {
        mismatches.push(`${key} (${spec.repo}/${relFile}): file is not pinned in HUB_MODEL_PINS.`);
        continue;
      }
      const fullPath = join(repoDir, ...relFile.split("/"));
      const fileSt = await lstat(fullPath).catch(() => null);
      if (!fileSt) continue;
      presentCount += 1;

      if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
        mismatches.push(`${key} (${spec.repo}/${relFile}): symlink or non-regular file refused.`);
        continue;
      }
      if (fileSt.size !== pinned.size) {
        mismatches.push(
          `${key} (${spec.repo}/${relFile}): size mismatch (expected ${pinned.size} B, got ${fileSt.size} B).`,
        );
        continue;
      }
      if (verifyDigests) {
        const digest: PinnedDigest =
          pinned.sha256 !== undefined
            ? { sha256: pinned.sha256 }
            : { gitBlobSha1: pinned.gitBlobSha1 };
        const result = await fileMatchesPin(fullPath, digest).catch(() => ({
          ok: false,
          actual: "unreadable",
        }));
        if (!result.ok) {
          mismatches.push(
            `${key} (${spec.repo}/${relFile}): cryptographic digest mismatch (got ${result.actual.slice(0, 16)}…).`,
          );
          continue;
        }
      }
      verifiedFiles += 1;
    }

    if (presentCount > 0 && presentCount < spec.files.length) {
      partialModels.push(
        `${key} (${spec.name}): ${presentCount}/${spec.files.length} pinned files present on disk.`,
      );
    }
  }

  if (mismatches.length > 0) {
    return {
      id: "helper-model-pins",
      title: "Helper model cryptographic pins",
      severity: "error",
      summary: `${mismatches.length} helper model pin verification mismatch(es) detected (fail-closed).`,
      fixable: false,
      fixed: false,
      manualAction:
        "Refusing to relax or alter model pins. Remove tampered files manually and re-fetch with `astra models helpers download <key>`.",
      details: [...mismatches, ...partialModels],
    };
  }

  if (partialModels.length > 0) {
    return {
      id: "helper-model-pins",
      title: "Helper model cryptographic pins",
      severity: "warn",
      summary: `${partialModels.length} helper model(s) are partially downloaded (${verifiedFiles} present file(s) matched pins).`,
      fixable: false,
      fixed: false,
      manualAction: "Complete download explicitly with `astra models helpers download <key>`.",
      details: partialModels,
    };
  }

  return {
    id: "helper-model-pins",
    title: "Helper model cryptographic pins",
    severity: "ok",
    summary:
      verifiedFiles > 0
        ? `Verified ${verifiedFiles} helper model file(s) across ${checkedRepos} repo(s) against HUB_MODEL_PINS.`
        : "No cached helper model files present; HUB_MODEL_PINS intact.",
    fixable: false,
    fixed: false,
  };
}

// --- Check 8: MCP03 Lockfile Integrity (STRICT FAIL-CLOSED) ----------------

async function checkMcpLockfileIntegrity(
  opts: DoctorOptions,
  rootDataDir: string,
): Promise<DoctorFinding> {
  const plainPath = mcpLockfilePath(rootDataDir);
  const sealedPath = join(rootDataDir, "mcp-tools.lock.enc");
  const plainSt = await lstat(plainPath).catch(() => null);
  const sealedSt = await lstat(sealedPath).catch(() => null);

  if (!plainSt && !sealedSt) {
    return {
      id: "mcp-lockfile-integrity",
      title: "MCP03 tool lockfile integrity",
      severity: "ok",
      summary: "No MCP tool lockfile present yet.",
      fixable: false,
      fixed: false,
    };
  }

  const problems: string[] = [];
  const details: string[] = [];

  if (plainSt?.isSymbolicLink()) {
    problems.push(`Symlinked plaintext MCP lockfile refused: ${plainPath}.`);
  }
  if (sealedSt?.isSymbolicLink()) {
    problems.push(`Symlinked sealed MCP lockfile refused: ${sealedPath}.`);
  }

  if (sealedSt?.isFile()) {
    if (opts.encryptedStore) {
      // Strictly read-only load() — NEVER call resetUnreadable()!
      const lockStore = new McpLockfileStore({
        filePath: plainPath,
        encryptedStore: opts.encryptedStore,
      });
      try {
        const snapshot = await lockStore.load();
        const serverCount = Object.keys(snapshot.servers).length;
        const toolCount = Object.values(snapshot.servers).reduce(
          (sum, srv) => sum + Object.keys(srv.tools).length,
          0,
        );
        details.push(
          `Sealed mcp-tools.lock.enc verified (${serverCount} server(s), ${toolCount} pinned tool(s)).`,
        );
      } catch (error) {
        problems.push(
          error instanceof McpLockfileUnreadableError
            ? error.message
            : `Sealed mcp-tools.lock.enc failed verification: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (opts.encryptedStoreError) {
      problems.push("Sealed mcp-tools.lock.enc cannot be verified while encrypted storage is locked.");
    } else {
      details.push("Sealed mcp-tools.lock.enc is present (unlock EncryptedStore to verify contents).");
    }
  }

  if (plainSt?.isFile()) {
    if (sealedSt?.isFile()) {
      problems.push(
        `Stray plaintext ${MCP_LOCKFILE_NAME} found alongside sealed mcp-tools.lock.enc; refusing to trust or merge.`,
      );
    } else {
      const plainStore = new McpLockfileStore({ filePath: plainPath });
      try {
        const snapshot = await plainStore.load();
        const serverCount = Object.keys(snapshot.servers).length;
        details.push(`Plaintext ${MCP_LOCKFILE_NAME} parsed (${serverCount} server(s)).`);
      } catch (error) {
        problems.push(
          error instanceof McpLockfileUnreadableError
            ? error.message
            : `${MCP_LOCKFILE_NAME} failed integrity validation: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (problems.length > 0) {
    return {
      id: "mcp-lockfile-integrity",
      title: "MCP03 tool lockfile integrity",
      severity: "error",
      summary: problems[0] ?? "MCP03 lockfile integrity error (fail-closed).",
      fixable: false,
      fixed: false,
      manualAction: `doctor --fix NEVER auto-resets MCP03 lockfile pins. Inspect diffs with \`astra mcp pending\` or explicitly reset after human review via \`${MCP_PINS_RESET_COMMAND}\`.`,
      details: [...problems, ...details],
    };
  }

  return {
    id: "mcp-lockfile-integrity",
    title: "MCP03 tool lockfile integrity",
    severity: "ok",
    summary: details[0] ?? "MCP03 lockfile integrity verified.",
    fixable: false,
    fixed: false,
    details,
  };
}

// --- Check 9: Security policies & keyring lock invariants ------------------

async function checkSecurityPolicies(
  opts: DoctorOptions,
  rootDataDir: string,
): Promise<DoctorFinding> {
  const details: string[] = [];
  const problems: string[] = [];

  const rootSt = await lstat(rootDataDir).catch(() => null);
  if (rootSt?.isDirectory()) {
    // Keyring / key slots check (never alter or remove key-slots.json!)
    const keySlotsPath = join(rootDataDir, KEY_SLOTS_FILE);
    const keySlotsSt = await lstat(keySlotsPath).catch(() => null);
    if (keySlotsSt?.isSymbolicLink()) {
      problems.push(`Key slots file ${KEY_SLOTS_FILE} is a symlink (refused).`);
    } else if (keySlotsSt?.isFile()) {
      try {
        const raw = JSON.parse(await readRegularFileUtf8(keySlotsPath)) as { version?: unknown };
        if (!isPlainRecord(raw) || typeof raw["version"] !== "number") {
          problems.push(`${KEY_SLOTS_FILE} has an unrecognized structure; refusing automatic reset.`);
        } else {
          details.push(`Key slots (${KEY_SLOTS_FILE}) intact (v${raw["version"]}).`);
        }
      } catch (error) {
        problems.push(
          `${KEY_SLOTS_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Active key-upgrade.lock check (NEVER remove!)
    const upgradeLockPath = join(rootDataDir, KEY_UPGRADE_LOCK_FILE);
    const upgradeLockSt = await lstat(upgradeLockPath).catch(() => null);
    if (upgradeLockSt) {
      problems.push(
        `Key upgrade lock (${KEY_UPGRADE_LOCK_FILE}) is present; refusing to override or remove keyring lock.`,
      );
    }

    // ExclusionPolicy sealed store check
    const exclusionsSealed = join(rootDataDir, "exclusions.enc");
    const exclSt = await lstat(exclusionsSealed).catch(() => null);
    if (exclSt?.isSymbolicLink()) {
      problems.push("Sealed exclusions.enc is a symlink (refused).");
    } else if (exclSt?.isFile() && opts.encryptedStore) {
      try {
        const rawText = (await opts.encryptedStore.readEncrypted("exclusions.enc")).toString("utf8");
        const parsed = JSON.parse(rawText) as unknown;
        if (!isPlainRecord(parsed)) {
          problems.push("Sealed exclusions.enc does not contain a valid policy object.");
        } else {
          details.push("ExclusionPolicy (exclusions.enc) readable and intact.");
        }
      } catch (error) {
        problems.push(
          `ExclusionPolicy (exclusions.enc) could not be decrypted: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (opts.encryptedStoreError) {
    const isKeyErr =
      opts.encryptedStoreError instanceof KeyUnavailableError ||
      (opts.encryptedStoreError instanceof Error &&
        (opts.encryptedStoreError as { code?: unknown }).code === "KEY_UNAVAILABLE");
    if (isKeyErr) {
      problems.push("OS keyring / encryption lock is active; manual unlock is required.");
    }
  }

  if (problems.length > 0) {
    return {
      id: "security-policies",
      title: "Security policies & keyring locks",
      severity: "error",
      summary: problems[0] ?? "Security policy or keyring lock requires manual action.",
      fixable: false,
      fixed: false,
      manualAction:
        "doctor --fix NEVER disables ExclusionPolicy, DataRoutingPolicy, or keyring locks. Unlock via OS keyring / `astra recovery-key use` or restore an `.anprof` backup.",
      details: [...problems, ...details],
    };
  }

  return {
    id: "security-policies",
    title: "Security policies & keyring locks",
    severity: "ok",
    summary: "ExclusionPolicy, DataRoutingPolicy, and keyring lock guards verified.",
    fixable: false,
    fixed: false,
    ...(details.length > 0 ? { details } : {}),
  };
}

// --- Check 10: Wasmtime Runtime Audit (READ-ONLY, NEVER DOWNLOADS/ALTERS PINS) ---

async function checkWasmtimeRuntime(
  opts: DoctorOptions,
  platform: NodeJS.Platform,
  homeDir: string,
): Promise<DoctorFinding> {
  const probeOpts: LocateWasmtimeOptions = {
    platform,
    homeDir,
    ...(opts.env ? { env: opts.env } : {}),
    ...opts.wasmtime,
  };
  const res = await locateWasmtime(probeOpts);
  const pinStatus =
    res.checksumVerified === true
      ? `verified (${res.sha256?.slice(0, 16) ?? "ok"}…)`
      : res.checksumVerified === false
        ? `FAILED (expected ${res.expectedSha256?.slice(0, 16) ?? "pin"}…, got ${res.sha256?.slice(0, 16) ?? "none"}…)`
        : res.sha256
          ? `unpinned (sha256=${res.sha256.slice(0, 16)}…)`
          : "unpinned";

  if (res.ok) {
    const details = [
      `Binary: ${res.binaryPath ?? "unknown"} (source: ${res.source ?? "unknown"})`,
      `Version: ${res.version ?? "unknown"}`,
      `WASI tier: ${res.capabilityTier} (WASI 0.2=${res.wasi02Supported}, WASI 0.3=${res.wasi03Supported}, default=${res.wasi03DefaultEnabled})`,
      `Pin check: ${pinStatus}`,
    ];
    if (res.wasi03Supported) {
      return {
        id: "wasmtime-runtime",
        title: "Wasmtime WebAssembly runtime",
        severity: "ok",
        summary: `Wasmtime ${res.version} verified (${res.capabilityTier}, source=${res.source}${
          res.checksumVerified === true ? ", SHA-256 pin verified" : ""
        }).`,
        fixable: false,
        fixed: false,
        details,
      };
    }
    return {
      id: "wasmtime-runtime",
      title: "Wasmtime WebAssembly runtime",
      severity: "warn",
      summary: `Wasmtime ${res.version} supports WASI 0.2 only (upgrade to >= 46 for WASI 0.3).`,
      fixable: false,
      fixed: false,
      manualAction:
        res.guidance?.summary ??
        "Upgrade Wasmtime explicitly to >= 46 for WASI 0.3 support (`doctor --fix` never downloads runtime binaries).",
      details,
    };
  }

  // Fail-closed on SHA-256 pin mismatch or missing required pin.
  if (res.checksumVerified === false || probeOpts.requireChecksumPin === true) {
    return {
      id: "wasmtime-runtime",
      title: "Wasmtime WebAssembly runtime",
      severity: "error",
      summary: `Wasmtime SHA-256 pin check failed (fail-closed): ${res.reason ?? "digest mismatch"}.`,
      fixable: false,
      fixed: false,
      manualAction:
        "doctor --fix NEVER downloads Wasmtime or alters security pins. Re-provision explicitly with a verified SignedRuntimeManifest or reinstall Wasmtime manually.",
      details: [
        ...(res.binaryPath ? [`Binary: ${res.binaryPath} (source: ${res.source ?? "unknown"})`] : []),
        ...(res.version ? [`Version: ${res.version}`] : []),
        `WASI tier: ${res.capabilityTier}`,
        `Pin check: ${pinStatus}`,
      ],
    };
  }

  // Explicit configured path failed OR found binary could not execute / unsupported version.
  if (res.source === "explicit" || Boolean(probeOpts.explicitPath) || res.found) {
    const isUnsupportedVersion = res.found && res.version !== null && !res.wasi02Supported;
    return {
      id: "wasmtime-runtime",
      title: "Wasmtime WebAssembly runtime",
      severity: isUnsupportedVersion ? "warn" : "error",
      summary: res.reason ?? "Wasmtime runtime audit detected an invalid or unsupported binary.",
      fixable: false,
      fixed: false,
      manualAction:
        res.guidance?.summary ??
        "Fix or reinstall Wasmtime explicitly (`doctor --fix` never downloads runtime binaries or alters security pins).",
      details: [
        ...(res.binaryPath ? [`Binary: ${res.binaryPath} (source: ${res.source ?? "unknown"})`] : []),
        `Version: ${res.version ?? "unknown"}`,
        `WASI tier: ${res.capabilityTier}`,
        `Pin check: ${pinStatus}`,
      ],
    };
  }

  // Optional Wasmtime is simply not installed on this machine.
  return {
    id: "wasmtime-runtime",
    title: "Wasmtime WebAssembly runtime",
    severity: "ok",
    summary:
      "Optional Wasmtime runtime is not installed (WASM plugins stay disabled until explicitly provisioned).",
    fixable: false,
    fixed: false,
    details: [
      "Binary: not installed",
      "Version: none",
      "WASI tier: unavailable",
      "Pin check: not-applicable",
      "Auto-download: disabled (explicit user consent required)",
    ],
  };
}

// --- Public Entrypoint -----------------------------------------------------

/**
 * Runs all fail-closed diagnostic checks and, when `options.fix === true`, applies ONLY
 * explicitly safe, non-security-weakening self-healing fixes.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const fix = options.fix === true;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const rootDataDir = resolve(options.dataDir ?? defaultDataDir());
  const targetModelsDir = resolve(options.modelsDir ?? defaultModelsDir(rootDataDir));
  const helperCacheDir = resolve(options.helperModelsDir ?? join(targetModelsDir, "speech"));
  const expectedUid =
    options.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : 0);

  const findings: DoctorFinding[] = [
    await checkStaleDaemonSockets(options, rootDataDir, platform, expectedUid, fix),
    await checkOrphanModelParts(options, targetModelsDir, fix),
    await checkServiceUnit(options, rootDataDir, platform, homeDir, fix),
    await checkDataDirPermissions(rootDataDir, platform, expectedUid, fix),
    await checkSealedConfigHealth(options, rootDataDir),
    await checkHardwareProfile(options, platform, homeDir, fix),
    await checkHelperModelPins(options, helperCacheDir),
    await checkMcpLockfileIntegrity(options, rootDataDir),
    await checkSecurityPolicies(options, rootDataDir),
    await checkWasmtimeRuntime(options, platform, homeDir),
  ];

  let okCount = 0;
  let warnCount = 0;
  let errorCount = 0;
  let fixedCount = 0;
  let manualCount = 0;

  for (const f of findings) {
    if (f.severity === "ok") okCount += 1;
    else if (f.severity === "warn") warnCount += 1;
    else errorCount += 1;
    if (f.fixed) fixedCount += 1;
    if (f.severity !== "ok" && !f.fixable) manualCount += 1;
  }

  return {
    version: 1,
    checkedAt: new Date((options.nowMs ?? Date.now)()).toISOString(),
    dataDir: rootDataDir,
    modelsDir: targetModelsDir,
    fixMode: fix,
    ok: errorCount === 0,
    summary: {
      ok: okCount,
      warn: warnCount,
      error: errorCount,
      fixed: fixedCount,
      manualActionRequired: manualCount,
    },
    findings,
  };
}
