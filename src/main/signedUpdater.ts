import { execFile, type ExecException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileDurably } from "../core/durableFile.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import { openNoFollow, openNoFollowSync } from "../core/noFollowOpen.ts";
import { withoutSecrets } from "../core/secrets.ts";
import {
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  UpdateFloorStore,
  downloadPinnedArtifact,
  effectiveManifestFreshness,
  selectManifestArtifact,
  stageVerifiedBytesAtomically,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type PinnedOriginRule,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimeManifest,
  type SignedRuntimePlatform,
  type UpdateFloorState,
} from "../core/signedRuntimeManifest.ts";
import { isInsideDataDir, userCacheDir } from "../core/transientDirs.ts";
import {
  IN_APP_UPDATE_DISABLED_CHANNELS,
  checkSignedRuntimeUpdate,
  detectManagedDistributionChannel,
  type ManagedDistributionChannel,
  type SignedRuntimeUpdateCheckResult,
} from "../core/updateCheck.ts";

/**
 * Dual-Verified Delta Auto-Updater Controller (`P4-6b`).
 *
 * Security & reliability invariants:
 * 1. Dual cryptographic verification on every staged installer:
 *    - Ed25519 `SignedRuntimeManifest` + `<= 30d` expiry + sealed `update-floor.enc` TUF rollback floor
 *    - Pinned HTTPS download (blocking cross-origin redirects) + constant-time `timingSafeEqual` SHA-256
 *    - Atomic `openNoFollow` staging OUTSIDE sealed `dataDir` + pre-spawn SHA-256 re-hash
 *    - OS native signature verification (`Authenticode` + pinned `publisherName` + RFC 3161 timestamp
 *      on Windows, `codesign --verify --deep --strict` on macOS, Ed25519 + SHA-256 on Linux).
 * 2. Strict `UpdateInhibitor` deferral: NEVER restarts mid-voice-session, mid-call, mid-game,
 *    or during an active mission.
 * 3. Crash-rollback safety: offers automatic rollback after 2 unclean boots within 15 seconds.
 * 4. Storefront/package-manager respect: auto-disables on `flatpak`, `msix`, `steam`, `itch`,
 *    `homebrew`, `deb`, `rpm`, `aur`.
 * 5. Zero external npm dependencies (pure Node/Electron DI hooks for `p4-integrator`).
 */

export const CRASH_ROLLBACK_WINDOW_MS = 15_000 as const;
export const CRASH_ROLLBACK_THRESHOLD = 2 as const;
const OS_VERIFY_TIMEOUT_MS = 15_000;
const MAX_BOOT_HEALTH_BYTES = 16 * 1024;

export type UpdateInhibitorKind =
  | "voice-session"
  | "call-hushing"
  | "game-mode"
  | "mission-active";

export interface UpdateInhibitorRecord {
  readonly id: string;
  readonly kind: UpdateInhibitorKind;
  readonly detail?: string;
  readonly acquiredAt: number;
}

export interface UpdateInhibitorLease extends UpdateInhibitorRecord {
  release(): void;
}

/**
 * Tracks active user sessions (`voice-session`, `call-hushing`, `game-mode`, `mission-active`)
 * that strictly inhibit update restarts.
 */
export class UpdateInhibitorRegistry {
  private readonly active = new Map<string, UpdateInhibitorRecord>();
  private readonly listeners = new Set<(records: readonly UpdateInhibitorRecord[]) => void>();
  private readonly nowMs: () => number;

  constructor(nowMs: () => number = Date.now) {
    this.nowMs = nowMs;
  }

  acquireInhibitor(kind: UpdateInhibitorKind, detail?: string): UpdateInhibitorLease {
    const id = `${kind}:${randomUUID()}`;
    const record: UpdateInhibitorRecord = {
      id,
      kind,
      ...(detail ? { detail } : {}),
      acquiredAt: this.nowMs(),
    };
    this.active.set(id, record);
    this.notify();

    let released = false;
    return {
      ...record,
      release: () => {
        if (released) return;
        released = true;
        if (this.active.delete(id)) {
          this.notify();
        }
      },
    };
  }

  releaseInhibitor(id: string): boolean {
    const removed = this.active.delete(id);
    if (removed) this.notify();
    return removed;
  }

  isInhibited(): boolean {
    return this.active.size > 0;
  }

  getActiveInhibitors(): readonly UpdateInhibitorRecord[] {
    return [...this.active.values()];
  }

  onChange(listener: (records: readonly UpdateInhibitorRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snapshot = this.getActiveInhibitors();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

// ---------- OS Native Signature Verifier Hook ----------

export type ExecFileHook = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
) => unknown;

export interface OsSignatureVerificationResult {
  ok: boolean;
  verifier: "authenticode" | "codesign" | "ed25519-linux" | "custom";
  signer?: string;
  teamId?: string;
  timestamped?: boolean;
  reason?: string;
}

export type OsSignatureVerifier = (
  stagedFilePath: string,
  artifact: SignedRuntimeArtifact,
  platform: NodeJS.Platform,
) => Promise<OsSignatureVerificationResult>;

function execFilePromise(
  runExec: ExecFileHook,
  file: string,
  args: readonly string[],
  timeout = OS_VERIFY_TIMEOUT_MS,
): Promise<{ error: ExecException | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    try {
      runExec(file, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
        resolvePromise({
          error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      });
    } catch (err) {
      resolvePromise({
        error: err as ExecException,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function defaultExecFileHook(
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
): void {
  execFile(file, [...args], options, callback);
}

/**
 * Verifies OS native code signature for a staged update artifact:
 * - `win32`: Authenticode (`Get-AuthenticodeSignature`) requiring `Status == "Valid"`,
 *   RFC 3161 `TimeStamperCertificate`, and pinned `publisherName` when configured.
 * - `darwin`: `codesign --verify --deep --strict` plus optional `TeamIdentifier` pin check.
 * - `linux`: Ed25519 manifest signature + `openNoFollow` constant-time SHA-256 pre-spawn check.
 */
export async function verifyOsNativeSignature(
  stagedFilePath: string,
  artifact: SignedRuntimeArtifact,
  options: {
    platform?: NodeJS.Platform;
    expectedWinPublisherName?: string;
    expectedAppleTeamId?: string;
    runExecFile?: ExecFileHook;
  } = {},
): Promise<OsSignatureVerificationResult> {
  const platform = options.platform ?? process.platform;
  const runExec = options.runExecFile ?? defaultExecFileHook;

  if (platform === "win32") {
    if (artifact.osSignaturePolicy !== "authenticode") {
      return {
        ok: false,
        verifier: "authenticode",
        reason: `Windows update requires osSignaturePolicy="authenticode" (got "${artifact.osSignaturePolicy}").`,
      };
    }
    const encodedPath = Buffer.from(stagedFilePath, "utf8").toString("base64");
    const psScript = [
      `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPath}'))`,
      "$s = Get-AuthenticodeSignature -FilePath $p",
      "@{ Status = [string]$s.Status; StatusMessage = [string]$s.StatusMessage; Subject = if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' }; HasTimestamp = ($null -ne $s.TimeStamperCertificate) } | ConvertTo-Json -Compress",
    ].join("; ");
    const encodedCommand = Buffer.from(psScript, "utf16le").toString("base64");

    const res = await execFilePromise(runExec, "powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodedCommand,
    ]);
    if (res.error) {
      return {
        ok: false,
        verifier: "authenticode",
        reason: `Authenticode signature probe failed: ${withoutSecrets(
          (res.stderr || res.error.message).trim(),
        )}`,
      };
    }
    let parsed: {
      Status?: unknown;
      StatusMessage?: unknown;
      Subject?: unknown;
      HasTimestamp?: unknown;
    };
    try {
      parsed = JSON.parse(res.stdout.trim()) as typeof parsed;
    } catch {
      return {
        ok: false,
        verifier: "authenticode",
        reason: "Could not parse Authenticode signature probe JSON output.",
      };
    }
    const status = typeof parsed.Status === "string" ? parsed.Status : "";
    const subject = typeof parsed.Subject === "string" ? parsed.Subject : "";
    const hasTimestamp = parsed.HasTimestamp === true;
    if (status !== "Valid") {
      return {
        ok: false,
        verifier: "authenticode",
        signer: subject,
        timestamped: hasTimestamp,
        reason: `Windows Authenticode verification failed (Status=${status || "Unknown"}).`,
      };
    }
    if (!hasTimestamp) {
      return {
        ok: false,
        verifier: "authenticode",
        signer: subject,
        timestamped: false,
        reason: "Windows Authenticode signature is missing an RFC 3161 timestamp.",
      };
    }
    const pinnedPublisher = (artifact.publisherName ?? options.expectedWinPublisherName ?? "").trim();
    if (pinnedPublisher && !subject.toLowerCase().includes(pinnedPublisher.toLowerCase())) {
      return {
        ok: false,
        verifier: "authenticode",
        signer: subject,
        timestamped: true,
        reason: `Windows Authenticode publisher mismatch: expected "${pinnedPublisher}", got "${withoutSecrets(subject)}".`,
      };
    }
    return {
      ok: true,
      verifier: "authenticode",
      signer: subject,
      timestamped: true,
    };
  }

  if (platform === "darwin") {
    if (artifact.osSignaturePolicy !== "codesign-notarized") {
      return {
        ok: false,
        verifier: "codesign",
        reason: `macOS update requires osSignaturePolicy="codesign-notarized" (got "${artifact.osSignaturePolicy}").`,
      };
    }
    const verifyRes = await execFilePromise(runExec, "/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      stagedFilePath,
    ]);
    if (verifyRes.error) {
      return {
        ok: false,
        verifier: "codesign",
        reason: `macOS codesign verification failed: ${withoutSecrets(
          (verifyRes.stderr || verifyRes.stdout || verifyRes.error.message).trim(),
        )}`,
      };
    }
    const expectedTeam = (artifact.appleTeamId ?? options.expectedAppleTeamId ?? "").trim();
    let observedTeam: string | undefined;
    let observedSigner: string | undefined;
    if (expectedTeam) {
      const infoRes = await execFilePromise(runExec, "/usr/bin/codesign", [
        "-dv",
        "--verbose=4",
        stagedFilePath,
      ]);
      const combined = `${infoRes.stdout}\n${infoRes.stderr}`;
      const teamMatch = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(combined);
      const authMatch = /^Authority=(.+)$/m.exec(combined);
      observedTeam = teamMatch?.[1];
      observedSigner = authMatch?.[1]?.trim();
      if (infoRes.error || observedTeam !== expectedTeam) {
        return {
          ok: false,
          verifier: "codesign",
          ...(observedSigner ? { signer: observedSigner } : {}),
          ...(observedTeam ? { teamId: observedTeam } : {}),
          reason: `macOS codesign TeamIdentifier mismatch: expected "${expectedTeam}", got "${observedTeam ?? "missing"}".`,
        };
      }
    }
    return {
      ok: true,
      verifier: "codesign",
      ...(observedSigner ? { signer: observedSigner } : {}),
      ...(observedTeam ? { teamId: observedTeam } : {}),
      timestamped: true,
    };
  }

  // Linux: Ed25519 SignedRuntimeManifest + openNoFollow pre-spawn SHA-256 re-check
  const preSpawn = await verifyPinnedBinaryBeforeSpawn(stagedFilePath, {
    expectedSha256: artifact.sha256,
    platform,
    ...(artifact.sizeBytes !== undefined ? { expectedSizeBytes: artifact.sizeBytes } : {}),
  });
  if (!preSpawn.ok) {
    return {
      ok: false,
      verifier: "ed25519-linux",
      reason: preSpawn.reason,
    };
  }
  return {
    ok: true,
    verifier: "ed25519-linux",
    signer: "ed25519-signed-runtime-manifest",
  };
}

// ---------- Crash-Rollback Safety (2 crashes within 15s) ----------

export interface BootHealthState {
  version: 1;
  activeBoot: {
    version: string;
    startedAtMs: number;
    healthy: boolean;
  } | null;
  consecutiveRapidCrashes: number;
  rapidCrashTimestampsMs: number[];
  previousStableVersion: string | null;
}

export interface RollbackAssessment {
  rollbackRecommended: boolean;
  consecutiveRapidCrashes: number;
  threshold: number;
  windowMs: number;
  currentVersion: string | null;
  previousStableVersion: string | null;
  reason: string | null;
}

export class BootCrashTracker {
  private state: BootHealthState = {
    version: 1,
    activeBoot: null,
    consecutiveRapidCrashes: 0,
    rapidCrashTimestampsMs: [],
    previousStableVersion: null,
  };
  private readonly nowMs: () => number;
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly stateFilePath: string | null;
  private readonly forbiddenDataDir: string | null;

  constructor(options: {
    nowMs?: () => number;
    windowMs?: number;
    threshold?: number;
    /** Optional path OUTSIDE sealed `dataDir` (e.g. `<stagingDir>/boot-health.json`). */
    stateFilePath?: string;
    dataDir?: string;
  } = {}) {
    this.nowMs = options.nowMs ?? Date.now;
    this.windowMs = options.windowMs ?? CRASH_ROLLBACK_WINDOW_MS;
    this.threshold = options.threshold ?? CRASH_ROLLBACK_THRESHOLD;
    this.stateFilePath = options.stateFilePath ? resolve(options.stateFilePath) : null;
    this.forbiddenDataDir = options.dataDir ? resolve(options.dataDir) : null;
  }

  private parseLoadedBootHealth(rawText: string): void {
    const raw = JSON.parse(rawText) as Partial<BootHealthState>;
    if (raw.version === 1) {
      this.state = {
        version: 1,
        activeBoot: raw.activeBoot ?? null,
        consecutiveRapidCrashes:
          typeof raw.consecutiveRapidCrashes === "number" &&
          Number.isInteger(raw.consecutiveRapidCrashes) &&
          raw.consecutiveRapidCrashes >= 0
            ? raw.consecutiveRapidCrashes
            : 0,
        rapidCrashTimestampsMs: Array.isArray(raw.rapidCrashTimestampsMs)
          ? raw.rapidCrashTimestampsMs.filter((n): n is number => typeof n === "number")
          : [],
        previousStableVersion:
          typeof raw.previousStableVersion === "string" ? raw.previousStableVersion : null,
      };
    }
  }

  loadFromDiskSync(): BootHealthState {
    if (!this.stateFilePath) return this.getState();
    let fd: number | null = null;
    try {
      fd = openNoFollowSync(this.stateFilePath, fsConstants.O_RDONLY);
      const st = fstatSync(fd);
      if (st.isFile() && st.size <= MAX_BOOT_HEALTH_BYTES) {
        this.parseLoadedBootHealth(readFileSync(fd, "utf8"));
      }
    } catch {
      // Missing or unreadable -> retain clean in-memory state.
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }
    return this.getState();
  }

  async loadFromDisk(): Promise<BootHealthState> {
    if (!this.stateFilePath) return this.getState();
    try {
      const handle = await openNoFollow(this.stateFilePath, fsConstants.O_RDONLY);
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > MAX_BOOT_HEALTH_BYTES) return this.getState();
        this.parseLoadedBootHealth(await handle.readFile("utf8"));
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      // Missing or unreadable -> retain clean in-memory state.
    }
    return this.getState();
  }

  private async persist(): Promise<void> {
    if (!this.stateFilePath) return;
    if (this.forbiddenDataDir && (await isInsideDataDir(this.stateFilePath, this.forbiddenDataDir))) {
      throw new Error("Refused writing boot-health state inside sealed dataDir.");
    }
    const parentDir = dirname(this.stateFilePath);
    const parentStat = await lstat(parentDir).catch(() => null);
    if (parentStat?.isSymbolicLink()) {
      throw new Error("Refused symlinked parent directory for boot-health state.");
    }
    if (parentStat && !parentStat.isDirectory()) {
      throw new Error("Boot-health state parent path exists and is not a directory.");
    }
    await mkdir(parentDir, { recursive: true, mode: 0o700 });

    // Refuse symlink at the target path via openNoFollow / lstat before durable replacement.
    const targetStat = await lstat(this.stateFilePath).catch(() => null);
    if (targetStat) {
      if (targetStat.isSymbolicLink()) {
        throw new Error("Refused symlink at boot-health state path.");
      }
      if (!targetStat.isFile()) {
        throw new Error("Refused non-regular file at boot-health state path.");
      }
      const existingHandle = await openNoFollow(this.stateFilePath, fsConstants.O_RDONLY);
      await existingHandle.close().catch(() => undefined);
    }

    await writeFileDurably(
      this.stateFilePath,
      `${JSON.stringify(this.state, null, 2)}\n`,
      0o600,
    );
  }

  /**
   * Records a boot start. If the previous boot was never marked healthy and elapsed time
   * since its start is `<= 15s` (`windowMs`), records a rapid crash toward rollback detection.
   */
  recordBootAttempt(options: {
    version: string;
    previousStableVersion?: string | null;
    nowMs?: number;
  }): RollbackAssessment {
    const now = options.nowMs ?? this.nowMs();
    if (options.previousStableVersion !== undefined) {
      this.state.previousStableVersion = options.previousStableVersion;
    }

    const prev = this.state.activeBoot;
    if (prev && !prev.healthy) {
      const elapsed = now - prev.startedAtMs;
      if (elapsed >= 0 && elapsed <= this.windowMs) {
        this.state.consecutiveRapidCrashes += 1;
        this.state.rapidCrashTimestampsMs.push(now);
      } else {
        // Previous boot ran longer than 15s before exiting — not a boot crash loop.
        this.state.consecutiveRapidCrashes = 0;
        this.state.rapidCrashTimestampsMs = [];
      }
    }

    this.state.activeBoot = {
      version: options.version,
      startedAtMs: now,
      healthy: false,
    };
    return this.shouldOfferRollback();
  }

  /**
   * Explicitly records a crash observed during the active boot attempt (within `<= 15s`).
   * Clears `activeBoot` so the next `recordBootAttempt` does not double-count the same crash.
   */
  recordBootCrash(nowMs?: number): RollbackAssessment {
    const now = nowMs ?? this.nowMs();
    const active = this.state.activeBoot;
    if (active && !active.healthy) {
      const elapsed = now - active.startedAtMs;
      if (elapsed >= 0 && elapsed <= this.windowMs) {
        this.state.consecutiveRapidCrashes += 1;
        this.state.rapidCrashTimestampsMs.push(now);
      } else {
        this.state.consecutiveRapidCrashes = 0;
        this.state.rapidCrashTimestampsMs = [];
      }
      this.state.activeBoot = { ...active, healthy: true };
    }
    return this.shouldOfferRollback();
  }

  /** Marks the current boot healthy (clearing any prior rapid crash streak). */
  markBootHealthy(): void {
    if (this.state.activeBoot) {
      this.state.activeBoot = { ...this.state.activeBoot, healthy: true };
    }
    this.state.consecutiveRapidCrashes = 0;
    this.state.rapidCrashTimestampsMs = [];
  }

  shouldOfferRollback(): RollbackAssessment {
    const recommended = this.state.consecutiveRapidCrashes >= this.threshold;
    const currentVersion = this.state.activeBoot?.version ?? null;
    return {
      rollbackRecommended: recommended,
      consecutiveRapidCrashes: this.state.consecutiveRapidCrashes,
      threshold: this.threshold,
      windowMs: this.windowMs,
      currentVersion,
      previousStableVersion: this.state.previousStableVersion,
      reason: recommended
        ? `Detected ${this.state.consecutiveRapidCrashes} crashes within ${Math.round(this.windowMs / 1000)}s of boot; rollback${
            this.state.previousStableVersion ? ` to v${this.state.previousStableVersion}` : ""
          } is recommended.`
        : null,
    };
  }

  getState(): BootHealthState {
    return {
      ...this.state,
      activeBoot: this.state.activeBoot ? { ...this.state.activeBoot } : null,
      rapidCrashTimestampsMs: [...this.state.rapidCrashTimestampsMs],
    };
  }

  async flush(): Promise<void> {
    await this.persist();
  }
}

// ---------- Dual-Verified Delta Auto-Updater Controller ----------

export type AutoUpdaterPhase =
  | "idle"
  | "disabled"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "staged"
  | "deferred"
  | "restarting"
  | "error";

export interface StagedUpdateInfo {
  version: string;
  sequenceNumber: number;
  artifactId: string;
  stagedPath: string;
  sha256: string;
  isDelta: boolean;
  blockmapVerified: boolean;
  osSignature: OsSignatureVerificationResult;
  stagedAt: string;
}

export interface AutoUpdaterStatus {
  phase: AutoUpdaterPhase;
  channel: ManagedDistributionChannel;
  currentVersion: string;
  latestVersion: string | null;
  staged: StagedUpdateInfo | null;
  deferredRestart: boolean;
  activeInhibitors: readonly UpdateInhibitorRecord[];
  rollback: RollbackAssessment;
  lastError: string | null;
}

export interface AutoUpdaterOptions {
  currentVersion: string;
  encryptedStore?: EncryptedStore | null;
  floorStore?: UpdateFloorStore | null;
  /** Staging directory OUTSIDE sealed `dataDir` (defaults to `<userCacheDir>/updates`). */
  stagingDir?: string;
  /** Sealed `dataDir` path (used to assert stagingDir never enters `dataDir`). */
  dataDir?: string;
  manifestUrl?: string;
  pinnedManifestOrigins?: readonly PinnedOriginRule[];
  pinnedArtifactOrigins?: Readonly<
    Partial<Record<"app" | "wasmtime" | "llama-server" | "companion", readonly PinnedOriginRule[]>>
  >;
  allowedRedirectOrigins?: readonly string[];
  trustedPublicKeysPem?: readonly string[];
  expectedWinPublisherName?: string;
  expectedAppleTeamId?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  execPath?: string;
  windowsStore?: boolean;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  osSignatureVerifier?: OsSignatureVerifier;
  runExecFile?: ExecFileHook;
  /** Automatically apply a deferred restart as soon as all inhibitors clear (default `false`). */
  autoApplyWhenInhibitorsClear?: boolean;
  launchInstallerAndQuit?: (staged: StagedUpdateInfo) => Promise<void> | void;
  onStateChange?: (status: AutoUpdaterStatus) => void;
  onDeferredRestartReady?: (staged: StagedUpdateInfo) => void;
  onRollbackRecommended?: (assessment: RollbackAssessment) => void;
}

export type StageUpdateResult =
  | { ok: true; staged: StagedUpdateInfo; floor: UpdateFloorState | null }
  | { ok: false; code: string; reason: string };

export type ApplyUpdateResult =
  | { status: "restarting"; staged: StagedUpdateInfo }
  | {
      status: "deferred";
      staged: StagedUpdateInfo;
      activeInhibitors: readonly UpdateInhibitorRecord[];
      reason: string;
    }
  | { status: "error"; reason: string };

function normalizePlatform(p: NodeJS.Platform): SignedRuntimePlatform | null {
  if (p === "linux" || p === "win32" || p === "darwin") return p;
  return null;
}

function normalizeArch(a: string): SignedRuntimeArch | null {
  if (a === "x64" || a === "arm64") return a;
  return null;
}

function safeArtifactFileName(artifact: SignedRuntimeArtifact): string {
  const urlPath = new URL(artifact.url).pathname;
  const rawBase = basename(urlPath).replace(/[^A-Za-z0-9._-]/g, "_");
  const clean = rawBase && rawBase !== "." && rawBase !== ".." ? rawBase : `${artifact.id}.bin`;
  return `${artifact.version}-${clean}`;
}

export class AutoUpdaterController {
  readonly inhibitors: UpdateInhibitorRegistry;
  readonly bootTracker: BootCrashTracker;

  private readonly options: AutoUpdaterOptions;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly nowMs: () => number;
  private readonly floorStore: UpdateFloorStore | null;
  private readonly unsubInhibitors: () => void;
  /** Boot-health saves run one after another; this settles once the last one has ended. */
  private bootSaves: Promise<void> = Promise.resolve();

  private phase: AutoUpdaterPhase = "idle";
  private channel: ManagedDistributionChannel;
  private latestVersion: string | null = null;
  private lastManifest: SignedRuntimeManifest | null = null;
  private staged: StagedUpdateInfo | null = null;
  private deferredRestart = false;
  private lastError: string | null = null;

  constructor(options: AutoUpdaterOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.nowMs = options.nowMs ?? Date.now;
    this.inhibitors = new UpdateInhibitorRegistry(this.nowMs);
    this.floorStore =
      options.floorStore ??
      (options.encryptedStore
        ? new UpdateFloorStore({ encryptedStore: options.encryptedStore, nowMs: this.nowMs })
        : null);
    this.channel = detectManagedDistributionChannel(options.env, options.exists, {
      ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
      platform: this.platform,
      ...(options.windowsStore !== undefined ? { windowsStore: options.windowsStore } : {}),
    });
    if (IN_APP_UPDATE_DISABLED_CHANNELS.has(this.channel)) {
      this.phase = "disabled";
    }
    this.bootTracker = new BootCrashTracker({
      nowMs: this.nowMs,
      ...(options.stagingDir ? { stateFilePath: join(options.stagingDir, "boot-health.json") } : {}),
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    });
    if (options.stagingDir) {
      this.bootTracker.loadFromDiskSync();
    }

    this.unsubInhibitors = this.inhibitors.onChange((active) => {
      if (active.length === 0 && this.deferredRestart && this.staged) {
        this.options.onDeferredRestartReady?.(this.staged);
        if (this.options.autoApplyWhenInhibitorsClear === true) {
          void this.requestRestartForUpdate();
        }
      }
      this.emitState();
    });
  }

  /** Acquires a restart inhibitor (`voice-session`, `call-hushing`, `game-mode`, `mission-active`). */
  acquireInhibitor(kind: UpdateInhibitorKind, detail?: string): UpdateInhibitorLease {
    return this.inhibitors.acquireInhibitor(kind, detail);
  }

  /** Records a boot attempt and notifies `onRollbackRecommended` if 2 crashes occurred within 15s. */
  recordBootAttempt(previousStableVersion?: string | null): RollbackAssessment {
    const assessment = this.bootTracker.recordBootAttempt({
      version: this.options.currentVersion,
      ...(previousStableVersion !== undefined ? { previousStableVersion } : {}),
    });
    if (this.options.stagingDir) {
      void this.queueBootSave().catch(() => undefined);
    }
    if (assessment.rollbackRecommended) {
      this.options.onRollbackRecommended?.(assessment);
    }
    this.emitState();
    return assessment;
  }

  recordBootCrash(nowMs?: number): RollbackAssessment {
    const assessment = this.bootTracker.recordBootCrash(nowMs);
    if (this.options.stagingDir) {
      void this.queueBootSave().catch(() => undefined);
    }
    if (assessment.rollbackRecommended) {
      this.options.onRollbackRecommended?.(assessment);
    }
    this.emitState();
    return assessment;
  }

  markBootHealthy(): void {
    this.bootTracker.markBootHealthy();
    if (this.options.stagingDir) {
      void this.queueBootSave().catch(() => undefined);
    }
    this.emitState();
  }

  async flushBootHealth(): Promise<void> {
    await this.queueBootSave();
  }

  /**
   * Resolves once every boot-health save started so far has ended, whether it worked or not.
   * The saves run in the background, so a caller about to delete `stagingDir` waits on this
   * first; a save still in flight would otherwise make the folder again.
   */
  whenSaved(): Promise<void> {
    return this.bootSaves;
  }

  /** Saves after any save already queued, so two writes of the same file never overlap. */
  private queueBootSave(): Promise<void> {
    const save = this.bootSaves.then(() => this.bootTracker.flush());
    this.bootSaves = save.catch(() => undefined);
    return save;
  }

  shouldOfferRollback(): RollbackAssessment {
    return this.bootTracker.shouldOfferRollback();
  }

  getStatus(): AutoUpdaterStatus {
    return {
      phase: this.phase,
      channel: this.channel,
      currentVersion: this.options.currentVersion,
      latestVersion: this.latestVersion,
      staged: this.staged ? { ...this.staged } : null,
      deferredRestart: this.deferredRestart,
      activeInhibitors: this.inhibitors.getActiveInhibitors(),
      rollback: this.bootTracker.shouldOfferRollback(),
      lastError: this.lastError,
    };
  }

  async checkForUpdate(): Promise<SignedRuntimeUpdateCheckResult> {
    this.channel = detectManagedDistributionChannel(this.options.env, this.options.exists, {
      ...(this.options.execPath !== undefined ? { execPath: this.options.execPath } : {}),
      platform: this.platform,
      ...(this.options.windowsStore !== undefined ? { windowsStore: this.options.windowsStore } : {}),
    });
    if (IN_APP_UPDATE_DISABLED_CHANNELS.has(this.channel)) {
      this.phase = "disabled";
      this.emitState();
    } else {
      this.phase = "checking";
      this.lastError = null;
      this.emitState();
    }

    const result = await checkSignedRuntimeUpdate({
      currentVersion: this.options.currentVersion,
      ...(this.options.manifestUrl ? { manifestUrl: this.options.manifestUrl } : {}),
      ...(this.options.pinnedManifestOrigins
        ? { pinnedManifestOrigins: this.options.pinnedManifestOrigins }
        : {}),
      ...(this.options.trustedPublicKeysPem
        ? { trustedPublicKeysPem: this.options.trustedPublicKeysPem }
        : {}),
      ...(this.floorStore ? { floorStore: this.floorStore, recordFloor: false } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.exists ? { exists: this.options.exists } : {}),
      ...(this.options.execPath ? { execPath: this.options.execPath } : {}),
      platform: this.platform,
      arch: this.arch,
      ...(this.options.windowsStore !== undefined
        ? { windowsStore: this.options.windowsStore }
        : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      nowMs: this.nowMs,
    });

    if (result.status === "disabled") {
      this.phase = "disabled";
      this.lastError = null;
    } else if (result.status === "error") {
      this.phase = "error";
      this.lastError = result.reason ?? "Update check failed.";
    } else if (result.status === "up-to-date") {
      this.phase = "up-to-date";
      this.latestVersion = result.latestVersion ?? this.options.currentVersion;
      this.lastManifest = result.manifest ?? null;
      this.lastError = null;
    } else {
      this.phase = "available";
      this.latestVersion = result.latestVersion ?? null;
      this.lastManifest = result.manifest ?? null;
      this.lastError = null;
    }
    this.emitState();
    return result;
  }

  private async resolveSafeStagingDir(): Promise<string> {
    const dir = resolve(
      this.options.stagingDir ??
        join(
          userCacheDir({
            platform: this.platform,
            ...(this.options.env ? { env: this.options.env } : {}),
          }),
          "updates",
        ),
    );
    const dataDir = this.options.dataDir ?? this.options.encryptedStore?.dataDir;
    if (dataDir && (await isInsideDataDir(dir, dataDir))) {
      throw new Error(`Refused update staging directory inside sealed dataDir (${dir}).`);
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Downloads, stages, and dual-verifies an app update artifact from a `SignedRuntimeManifest`:
   * 1. Re-verifies Ed25519 signature, `<= 30d` expiry, and sealed `update-floor.enc` floor.
   * 2. Downloads over pinned HTTPS origin (blocking cross-origin redirects) & checks SHA-256.
   * 3. Verifies optional delta blockmap SHA-256 when delta metadata is present.
   * 4. Stages atomically via `openNoFollow` + `writeFileDurably` outside `dataDir`.
   * 5. Runs `verifyPinnedBinaryBeforeSpawn` AND OS native signature verification.
   * 6. Advances `update-floor.enc` monotonically ONLY after dual verification passes.
   */
  async stageUpdate(
    rawManifest: unknown = this.lastManifest,
    explicitArtifact?: SignedRuntimeArtifact,
  ): Promise<StageUpdateResult> {
    if (IN_APP_UPDATE_DISABLED_CHANNELS.has(this.channel)) {
      return {
        ok: false,
        code: "CHANNEL_DISABLED",
        reason: `In-app updates are disabled on ${this.channel} distribution channel.`,
      };
    }

    const currentFloor = this.floorStore ? await this.floorStore.load() : null;
    const verified = verifySignedRuntimeManifest(rawManifest, {
      currentVersion: this.options.currentVersion,
      trustedPublicKeysPem:
        this.options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
      floorState: currentFloor,
      nowMs: this.nowMs,
      ...(this.options.pinnedArtifactOrigins
        ? { pinnedArtifactOrigins: this.options.pinnedArtifactOrigins }
        : {}),
    });
    if (!verified.ok) {
      this.phase = "error";
      this.lastError = verified.reason;
      this.emitState();
      return { ok: false, code: verified.code, reason: verified.reason };
    }

    const runtimePlatform = normalizePlatform(this.platform);
    const runtimeArch = normalizeArch(this.arch);
    const artifact =
      explicitArtifact ??
      (runtimePlatform && runtimeArch
        ? selectManifestArtifact(verified.manifest, {
            kind: "app",
            platform: runtimePlatform,
            arch: runtimeArch,
            deltaFromVersion: this.options.currentVersion,
          })
        : null);

    if (!artifact || artifact.kind !== "app") {
      const reason = `No signed app update artifact found for ${this.platform}-${this.arch}.`;
      this.phase = "error";
      this.lastError = reason;
      this.emitState();
      return { ok: false, code: "ARTIFACT_NOT_FOUND", reason };
    }

    // Ensure explicitArtifact actually belongs to the verified manifest!
    if (
      !verified.manifest.artifacts.some(
        (a) => a.id === artifact.id && a.url === artifact.url && a.sha256 === artifact.sha256,
      )
    ) {
      return {
        ok: false,
        code: "ARTIFACT_NOT_IN_MANIFEST",
        reason: "Refused artifact that is not signed inside the verified SignedRuntimeManifest.",
      };
    }

    this.phase = "downloading";
    this.lastError = null;
    this.emitState();

    // Verify optional delta blockmap first when applying a delta package.
    let blockmapVerified = false;
    if (artifact.blockmapUrl && artifact.blockmapSha256) {
      const bmDl = await downloadPinnedArtifact({
        url: artifact.blockmapUrl,
        expectedSha256: artifact.blockmapSha256,
        kind: "app",
        ...(this.options.pinnedArtifactOrigins?.app
          ? { pinnedOrigins: this.options.pinnedArtifactOrigins.app }
          : {}),
        ...(this.options.allowedRedirectOrigins
          ? { allowedRedirectOrigins: this.options.allowedRedirectOrigins }
          : {}),
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        maxBytes: 16 * 1024 * 1024,
      });
      if (!bmDl.ok) {
        this.phase = "error";
        this.lastError = `Delta blockmap verification failed: ${bmDl.reason}`;
        this.emitState();
        return { ok: false, code: bmDl.code, reason: this.lastError };
      }
      blockmapVerified = true;
    }

    // Download the update artifact strictly from pinned HTTPS origin with SHA-256 verification.
    const downloaded = await downloadPinnedArtifact({
      url: artifact.url,
      expectedSha256: artifact.sha256,
      kind: "app",
      ...(this.options.pinnedArtifactOrigins?.app
        ? { pinnedOrigins: this.options.pinnedArtifactOrigins.app }
        : {}),
      ...(this.options.allowedRedirectOrigins
        ? { allowedRedirectOrigins: this.options.allowedRedirectOrigins }
        : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    if (!downloaded.ok) {
      this.phase = "error";
      this.lastError = downloaded.reason;
      this.emitState();
      return { ok: false, code: downloaded.code, reason: downloaded.reason };
    }

    let stagingDir: string;
    try {
      stagingDir = await this.resolveSafeStagingDir();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.phase = "error";
      this.lastError = reason;
      this.emitState();
      return { ok: false, code: "UNSAFE_STAGING_DIR", reason };
    }

    const stagedPath = join(stagingDir, safeArtifactFileName(artifact));
    const stagedWrite = await stageVerifiedBytesAtomically(
      stagedPath,
      downloaded.bytes,
      artifact.sha256,
      {
        mode: this.platform === "win32" ? 0o600 : 0o700,
        platform: this.platform,
      },
    );
    if (!stagedWrite.ok) {
      await rm(stagedPath, { force: true }).catch(() => undefined);
      this.phase = "error";
      this.lastError = stagedWrite.reason;
      this.emitState();
      return { ok: false, code: "STAGING_FAILED", reason: stagedWrite.reason };
    }

    // Dual Verification Gate 2: OS Native Code Signature Verification
    const osVerifier: OsSignatureVerifier =
      this.options.osSignatureVerifier ??
      ((filePath, art, plat) =>
        verifyOsNativeSignature(filePath, art, {
          platform: plat,
          ...(this.options.expectedWinPublisherName
            ? { expectedWinPublisherName: this.options.expectedWinPublisherName }
            : {}),
          ...(this.options.expectedAppleTeamId
            ? { expectedAppleTeamId: this.options.expectedAppleTeamId }
            : {}),
          ...(this.options.runExecFile ? { runExecFile: this.options.runExecFile } : {}),
        }));

    const osSig = await osVerifier(stagedPath, artifact, this.platform);
    if (!osSig.ok) {
      await rm(stagedPath, { force: true }).catch(() => undefined);
      const reason = osSig.reason ?? "OS native signature verification failed.";
      this.phase = "error";
      this.lastError = reason;
      this.emitState();
      return { ok: false, code: "OS_SIGNATURE_FAILED", reason };
    }

    // Advance sealed anti-rollback floor monotonically once dual verification passes.
    let updatedFloor: UpdateFloorState | null = currentFloor;
    if (this.floorStore) {
      const freshness = effectiveManifestFreshness(verified.manifest);
      updatedFloor = await this.floorStore.advanceFloor({
        sequenceNumber: freshness.sequenceNumber,
        rootSequenceNumber: verified.manifest.sequenceNumber,
        minInstalledVersion: verified.manifest.appVersion,
        lastManifestIssuedAt: freshness.issuedAt,
      });
    }

    const stagedInfo: StagedUpdateInfo = {
      version: verified.manifest.appVersion,
      sequenceNumber: verified.manifest.sequenceNumber,
      artifactId: artifact.id,
      stagedPath,
      sha256: stagedWrite.sha256,
      isDelta: artifact.deltaFromVersion !== undefined,
      blockmapVerified,
      osSignature: osSig,
      stagedAt: new Date(this.nowMs()).toISOString(),
    };
    this.staged = stagedInfo;
    this.latestVersion = verified.manifest.appVersion;
    this.phase = this.inhibitors.isInhibited() ? "deferred" : "staged";
    this.lastError = null;
    this.emitState();

    return { ok: true, staged: stagedInfo, floor: updatedFloor };
  }

  /**
   * Attempts to apply the staged update and restart.
   * - ALWAYS re-verifies the staged binary via `openNoFollow` + `timingSafeEqual` SHA-256 first.
   * - STRICTLY defers if ANY `UpdateInhibitor` (`voice-session`, `call-hushing`, `game-mode`,
   *   `mission-active`) is held — NEVER performs silent mid-call or mid-game restarts!
   */
  async requestRestartForUpdate(): Promise<ApplyUpdateResult> {
    if (!this.staged) {
      return { status: "error", reason: "No verified update is currently staged." };
    }

    // Pre-spawn openNoFollow + SHA-256 re-check against on-disk tampering or symlink swap.
    const preSpawn = await verifyPinnedBinaryBeforeSpawn(this.staged.stagedPath, {
      expectedSha256: this.staged.sha256,
      platform: this.platform,
    });
    if (!preSpawn.ok) {
      this.staged = null;
      this.deferredRestart = false;
      this.phase = "error";
      this.lastError = preSpawn.reason;
      this.emitState();
      return { status: "error", reason: preSpawn.reason };
    }

    const active = this.inhibitors.getActiveInhibitors();
    if (active.length > 0) {
      this.deferredRestart = true;
      this.phase = "deferred";
      this.emitState();
      const kinds = [...new Set(active.map((i) => i.kind))].join(", ");
      return {
        status: "deferred",
        staged: { ...this.staged },
        activeInhibitors: active,
        reason: `Update restart deferred while active inhibitor(s) held: ${kinds}.`,
      };
    }

    this.deferredRestart = false;
    this.phase = "restarting";
    this.emitState();

    if (this.options.launchInstallerAndQuit) {
      await this.options.launchInstallerAndQuit({ ...this.staged });
    }
    return { status: "restarting", staged: { ...this.staged } };
  }

  dispose(): void {
    this.unsubInhibitors();
  }

  private emitState(): void {
    if (!this.options.onStateChange) return;
    try {
      this.options.onStateChange(this.getStatus());
    } catch {
      // Keep updater resilient to observer errors.
    }
  }
}

// ---------- Integrator Hook for `src/main/index.ts` ----------

export interface RegisterAutoUpdaterDeps extends AutoUpdaterOptions {
  /** Optional previous stable version for boot crash-rollback recommendations. */
  previousStableVersion?: string | null;
  /** Optional IPC registration helper (e.g. `ipcMain.handle`) wired by `p4-integrator`. */
  registerIpcHandle?: (
    channel: string,
    handler: (...args: unknown[]) => Promise<unknown> | unknown,
  ) => void;
}

export interface RegisteredAutoUpdaterHandle {
  readonly controller: AutoUpdaterController;
  acquireInhibitor: (kind: UpdateInhibitorKind, detail?: string) => UpdateInhibitorLease;
  getStatus: () => AutoUpdaterStatus;
  checkForUpdate: () => Promise<SignedRuntimeUpdateCheckResult>;
  requestRestartForUpdate: () => Promise<ApplyUpdateResult>;
  markBootHealthy: () => void;
  dispose: () => void;
}

/**
 * Clean main-process registration hook for `p4-integrator` to wire into `src/main/index.ts`.
 * Records the current boot attempt for 2-crash-in-15s rollback detection, optionally registers
 * `updater:*` IPC handlers, and exposes `acquireInhibitor(...)` for voice/call/game/mission subsystems.
 */
export function registerAutoUpdater(deps: RegisterAutoUpdaterDeps): RegisteredAutoUpdaterHandle {
  const controller = new AutoUpdaterController(deps);
  controller.recordBootAttempt(deps.previousStableVersion);

  if (deps.registerIpcHandle) {
    deps.registerIpcHandle("updater:status", () => controller.getStatus());
    deps.registerIpcHandle("updater:check", () => controller.checkForUpdate());
    deps.registerIpcHandle("updater:restart", () => controller.requestRestartForUpdate());
  }

  return {
    controller,
    acquireInhibitor: (kind, detail) => controller.acquireInhibitor(kind, detail),
    getStatus: () => controller.getStatus(),
    checkForUpdate: () => controller.checkForUpdate(),
    requestRestartForUpdate: () => controller.requestRestartForUpdate(),
    markBootHealthy: () => controller.markBootHealthy(),
    dispose: () => controller.dispose(),
  };
}
