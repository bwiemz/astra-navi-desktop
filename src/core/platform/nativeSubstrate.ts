import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, readSync, unlinkSync, writeSync } from "node:fs";
import type { Writable } from "node:stream";
import {
  decodeBinaryAudioPcmPayload,
  decodeSingleNativeFrame,
  encodeBinaryAudioPcmPayload,
  encodeNativeFrame,
  MAX_FRAME_BYTES,
  NATIVE_FRAME_MAGIC,
  NATIVE_FRAME_MAGIC_ASCII,
  NATIVE_HEADER_BYTES,
  NATIVE_PROTOCOL_VERSION,
  NATIVE_PROTOCOL_VERSION_V2,
  NativeFrameDecoder,
  NativeFrameFlags,
  NativeFrameType,
  NativeFramingError,
  NativePcmStreamFlags,
  PCM_HEADER_BYTES,
  SUPPORTED_NATIVE_PROTOCOL_VERSIONS,
} from "./nativeSubstrate/framing.ts";
import {
  consumeAndCommitActionImpl,
  enqueueActionCommandImpl,
  type ActionRingOpsContext,
} from "./nativeSubstrate/ringOps.ts";
import {
  buildSafeWinHandsPowerShellFallbackSpec,
  computeFileSha256,
  constantTimeTokenEqual,
  DANGEROUS_NATIVE_ENV_RE,
  resolveNativeDarwinHandsBinary,
  resolveNativeHelperBinary,
  scrubNativeHelperEnv,
  validateNativeBinaryPath,
  verifyNativeBinary,
} from "./nativeSubstrate/security.ts";
import {
  ACTION_COORD_FP_SCALE,
  ACTION_RING_OFFSET,
  ACTION_RING_SLOTS,
  ACTION_SLOT_BYTES,
  ActionCommandFlags,
  ActionCommandOpcode,
  ActionCommandStatus,
  ALL_SHMEM_SAFETY_FLAGS,
  ANHF_MAGIC_U32,
  assertValidUint32,
  CP_U32_CAPABILITY_BITS,
  CP_U32_CAPTURE_FPS,
  CP_U32_LEASE_STATE,
  CP_U32_LEASE_TARGET_PID,
  CP_U32_RING_HEAD,
  CP_U32_RING_TAIL,
  CP_U32_SAFETY_FLAGS,
  CP_U32_TAKEOVER_TIER,
  CP_U32_VERSION,
  CP_U64_EPOCH,
  CP_U64_LAST_ROI_HASH,
  CP_U64_LAST_TAKEOVER_NS,
  defaultNowNs,
  MAX_CAPTURE_FPS,
  SHMEM_CONTROL_PLANE_BYTES,
  SHMEM_CONTROL_PLANE_VERSION,
  SHMEM_REGION_BYTES,
  ShmemCapabilityBits,
  ShmemLeaseState,
  ShmemSafetyFlags,
  ShmemTakeoverTier,
  ShmemValidationError,
} from "./nativeSubstrate/shmemConstants.ts";
import {
  attachControlPlaneOsShmemFileImpl,
  createDefaultOsShmemFilePathImpl,
  readShmemExactBytesFile,
  resolveDefaultOsShmemDirImpl,
  syncControlPlaneFromOsFileImpl,
  writeShmemBytesFile,
} from "./nativeSubstrate/shmemFiles.ts";
import { handleIncomingNativeFrame } from "./nativeSubstrate/supervisorFrameHandler.ts";
import type {
  ActionCommandInput,
  ActionCommandOpcodeCode,
  ActionCommandStatusCode,
  ActionCommitReceipt,
  ActionEnqueueResult,
  ActionPreCommitHooks,
  BinaryAudioPcmChunk,
  BinaryPathValidationOptions,
  BinaryPathValidationResult,
  DecodedActionCommand,
  DecodedNativeFrame,
  NativeBinaryVerificationOptions,
  NativeBinaryVerificationResult,
  NativeCapabilitiesResult,
  NativeCursorAndWindowResult,
  NativeFrame,
  NativeFrameTypeCode,
  NativeHelloResult,
  NativeMediaPlayerInfo,
  NativeMediaStateResult,
  NativeMicActiveClient,
  NativeSignatureVerifier,
  NativeSpawnProcessFn,
  NativeSubstrateAdapterConfig,
  NativeSubstrateDiagnostics,
  NativeSubstrateEvent,
  NativeSubstrateState,
  PendingPcm,
  PendingPong,
  PendingRpc,
  ShmemControlPlaneSnapshot,
  ShmemLeaseStateCode,
  ShmemTakeoverTierCode,
  ZeroCopyCaptureDamageMeta,
  ZeroCopyDamageRect,
} from "./nativeSubstrate/types.ts";

export {
  ACTION_COORD_FP_SCALE,
  ACTION_RING_OFFSET,
  ACTION_RING_SLOTS,
  ACTION_SLOT_BYTES,
  ActionCommandFlags,
  ActionCommandOpcode,
  ActionCommandStatus,
  ALL_SHMEM_SAFETY_FLAGS,
  buildSafeWinHandsPowerShellFallbackSpec,
  computeFileSha256,
  constantTimeTokenEqual,
  DANGEROUS_NATIVE_ENV_RE,
  decodeBinaryAudioPcmPayload,
  decodeSingleNativeFrame,
  encodeBinaryAudioPcmPayload,
  encodeNativeFrame,
  MAX_CAPTURE_FPS,
  MAX_FRAME_BYTES,
  NATIVE_FRAME_MAGIC,
  NATIVE_FRAME_MAGIC_ASCII,
  NATIVE_HEADER_BYTES,
  NATIVE_PROTOCOL_VERSION,
  NATIVE_PROTOCOL_VERSION_V2,
  NativeFrameDecoder,
  NativeFrameFlags,
  NativeFrameType,
  NativeFramingError,
  NativePcmStreamFlags,
  PCM_HEADER_BYTES,
  resolveNativeDarwinHandsBinary,
  resolveNativeHelperBinary,
  scrubNativeHelperEnv,
  SHMEM_CONTROL_PLANE_BYTES,
  SHMEM_CONTROL_PLANE_VERSION,
  SHMEM_REGION_BYTES,
  ShmemCapabilityBits,
  ShmemLeaseState,
  ShmemSafetyFlags,
  ShmemTakeoverTier,
  ShmemValidationError,
  SUPPORTED_NATIVE_PROTOCOL_VERSIONS,
  validateNativeBinaryPath,
  verifyNativeBinary,
};

export type {
  ActionCommandInput,
  ActionCommandOpcodeCode,
  ActionCommandStatusCode,
  ActionCommitReceipt,
  ActionEnqueueResult,
  ActionPreCommitHooks,
  BinaryAudioPcmChunk,
  BinaryPathValidationOptions,
  BinaryPathValidationResult,
  DecodedActionCommand,
  DecodedNativeFrame,
  NativeBinaryVerificationOptions,
  NativeBinaryVerificationResult,
  NativeCapabilitiesResult,
  NativeCursorAndWindowResult,
  NativeFrame,
  NativeFrameTypeCode,
  NativeHelloResult,
  NativeMediaPlayerInfo,
  NativeMediaStateResult,
  NativeMicActiveClient,
  NativeSignatureVerifier,
  NativeSpawnProcessFn,
  NativeSubstrateAdapterConfig,
  NativeSubstrateDiagnostics,
  NativeSubstrateEvent,
  NativeSubstrateState,
  ShmemControlPlaneSnapshot,
  ShmemLeaseStateCode,
  ShmemTakeoverTierCode,
  ZeroCopyCaptureDamageMeta,
  ZeroCopyDamageRect,
};

export interface NativeSubstrateProbe {
  diagnostics(): NativeSubstrateDiagnostics;
  queryMediaState(): Promise<NativeMediaStateResult | null>;
  queryCursorAndWindow(): Promise<NativeCursorAndWindowResult | null>;
  controlPlane?(): ShmemControlPlane;
  actionRing?(): ActionCommandRing;
  dispose(): void;
}

export interface NativeSubstrateSupervisorOptions {
  platform?: "linux" | "win32" | "darwin";
  binaryPath?: string | null;
  extraArgs?: readonly string[];
  expectedSha256?: string;
  verifySignature?: NativeSignatureVerifier;
  checkDisk?: boolean;
  rejectSymlinks?: boolean;
  allowedRoots?: readonly string[];
  maxFrameBytes?: number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Maximum unexpected crashes inside `restartWindowMs` before failing over to degraded fallback. */
  maxRestarts?: number;
  restartWindowMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  backoffFactor?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * How the per-session 256-bit auth token is bound:
   * - `"fd3"`: private env-free POSIX FD 3 pipe (`--auth-fd 3`, never on argv, never in env)
   * - `"env-ephemeral"`: fresh per-session `ASTRA_HANDS_AUTH_TOKEN` on the scrubbed child env only
   *   (immediately wiped by `win-hands.exe` on startup before serving; never on argv)
   * - `"hello-only"`: authenticated first `HELLO` frame over private stdin (used in custom mocks)
   * - `"auto"`: `"fd3"` on linux/darwin, `"env-ephemeral"` on win32
   */
  authChannel?: "auto" | "fd3" | "env-ephemeral" | "hello-only";
  spawnProcess?: NativeSpawnProcessFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (event: NativeSubstrateEvent) => void;
  onAudioPcm?: (chunk: BinaryAudioPcmChunk) => void;
  onTakeover?: (signal: ShmemControlPlaneSnapshot) => void;
  onDegraded?: (reason: string) => void;
  /** Optional shared `ActionCommandRing` / `ShmemControlPlane` mirrored with the native helper. */
  actionRing?: ActionCommandRing;
  /** Optional explicit `0o600` OS shared-memory file path to attach for cross-process Rust `mmap`. */
  shmFilePath?: string;
  /**
   * Automatically create/attach an owner-only `0o600` OS SHM file and call `shm_attach`
   * when a native helper advertises `"shm_attach"` capability (default `true`).
   */
  autoAttachOsShm?: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/**
 * Persistent cross-OS native helper supervisor (`O-2b`).
 *
 * Manages a single authenticated persistent stdio process speaking the `ANHF` v1 length-prefixed
 * binary framing protocol across Linux (Rust), Windows (C# NativeAOT), and macOS (Swift):
 * - Never puts auth tokens on CLI argv (uses private env-free FD 3 on POSIX + constant-time `HELLO`).
 * - Scrubs `LD_*` / `DYLD_*` / loader variables before spawning.
 * - Verifies absolute binary path, rejects symlinks/UNC paths, and enforces pinned SHA-256 / signature hooks.
 * - Enforces exponential crash backoff + max restart budget so broken helpers degrade cleanly
 *   to existing §3 platform adapters without runaway restart storms.
 */
export class NativeSubstrateSupervisor {
  readonly platform: "linux" | "win32" | "darwin";
  private readonly binaryPath: string | null;
  private readonly extraArgs: readonly string[];
  private readonly expectedSha256?: string;
  private readonly verifySignature?: NativeSignatureVerifier;
  private readonly checkDisk: boolean;
  private readonly rejectSymlinks: boolean;
  private readonly allowedRoots?: readonly string[];
  private readonly maxFrameBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffFactor: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly authChannel: "auto" | "fd3" | "env-ephemeral" | "hello-only";
  private readonly spawnProcess: NativeSpawnProcessFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly onEvent?: (event: NativeSubstrateEvent) => void;
  private readonly onAudioPcm?: (chunk: BinaryAudioPcmChunk) => void;
  private readonly onTakeover?: (signal: ShmemControlPlaneSnapshot) => void;
  private readonly onDegraded?: (reason: string) => void;
  private readonly shmRing: ActionCommandRing;
  private readonly configuredShmFilePath?: string;
  private readonly autoAttachOsShm: boolean;

  private currentState: NativeSubstrateState = "idle";
  private child: ChildProcess | null = null;
  private decoder: NativeFrameDecoder;
  private startPromise: Promise<NativeHelloResult> | null = null;
  private verifiedSha256: string | null = null;
  private capabilitiesList: string[] = [];
  private degradedReason: string | null = null;
  private crashTimestamps: number[] = [];
  private lastBackoffMs = 0;
  private nextAllowedStartAt = 0;
  private rpcSeq = 0;
  private pingSeq = 0;

  private helloWaiter: {
    nonce: string;
    resolve: (res: NativeHelloResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingPongs: PendingPong[] = [];
  private readonly pendingPcmWaiters: PendingPcm[] = [];

  constructor(options: NativeSubstrateSupervisorOptions = {}) {
    this.platform =
      options.platform ??
      (process.platform === "win32"
        ? "win32"
        : process.platform === "darwin"
          ? "darwin"
          : "linux");
    this.binaryPath = options.binaryPath ?? null;
    this.extraArgs = options.extraArgs ?? [];
    this.expectedSha256 = options.expectedSha256;
    this.verifySignature = options.verifySignature;
    this.checkDisk = options.checkDisk ?? true;
    this.rejectSymlinks = options.rejectSymlinks ?? true;
    this.allowedRoots = options.allowedRoots;
    this.maxFrameBytes = Math.min(
      MAX_FRAME_BYTES,
      Math.max(1024, Math.trunc(options.maxFrameBytes ?? MAX_FRAME_BYTES)),
    );
    this.requestTimeoutMs = Math.max(50, Math.trunc(options.requestTimeoutMs ?? 8_000));
    this.handshakeTimeoutMs = Math.max(50, Math.trunc(options.handshakeTimeoutMs ?? 5_000));
    this.maxRestarts = Math.max(1, Math.trunc(options.maxRestarts ?? 4));
    this.restartWindowMs = Math.max(1_000, Math.trunc(options.restartWindowMs ?? 60_000));
    this.initialBackoffMs = Math.max(0, Math.trunc(options.initialBackoffMs ?? 150));
    this.maxBackoffMs = Math.max(this.initialBackoffMs, Math.trunc(options.maxBackoffMs ?? 5_000));
    this.backoffFactor = Math.max(1, options.backoffFactor ?? 2);
    this.baseEnv = options.env ?? process.env;
    this.authChannel = options.authChannel ?? "auto";
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, opts) =>
        spawn(command, [...args], {
          stdio: opts.stdio,
          env: opts.env,
          windowsHide: opts.windowsHide ?? true,
        }));
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onAudioPcm = options.onAudioPcm;
    this.onTakeover = options.onTakeover;
    this.onDegraded = options.onDegraded;
    this.shmRing = options.actionRing ?? new ActionCommandRing();
    this.configuredShmFilePath = options.shmFilePath;
    this.autoAttachOsShm = options.autoAttachOsShm !== false;
    if (this.configuredShmFilePath) {
      this.shmRing.attachOsShmemFile(this.configuredShmFilePath, { unlinkOnClose: false });
    }
    this.decoder = new NativeFrameDecoder(this.maxFrameBytes);
  }

  /** Returns the lock-free `64-byte` `ShmemControlPlane` (`ANHF v2`) bound to this supervisor. */
  controlPlane(): ShmemControlPlane {
    return this.shmRing.controlPlane;
  }

  /** Returns the 64-slot lock-free binary `ActionCommandRing` (`ANHF v2`) bound to this supervisor. */
  actionRing(): ActionCommandRing {
    return this.shmRing;
  }

  /**
   * Ensures the supervisor's `ActionCommandRing` / `ShmemControlPlane` is attached to a real
   * owner-only `0o600` OS shared-memory file for live cross-process Rust `mmap` synchronization.
   */
  ensureOsShmFile(filePath?: string): string {
    const existing = this.shmRing.controlPlane.shmFilePath();
    if (existing && (!filePath || filePath === existing)) {
      return existing;
    }
    const target = filePath ?? this.configuredShmFilePath;
    return this.shmRing.ensureOsShmemAttached({
      ...(target ? { filePath: target, unlinkOnClose: false } : { unlinkOnClose: true }),
      env: this.baseEnv,
    });
  }

  /** Returns the currently attached OS shared-memory file path, if any. */
  shmFilePath(): string | null {
    return this.shmRing.controlPlane.shmFilePath();
  }

  state(): NativeSubstrateState {
    return this.currentState;
  }

  diagnostics(): NativeSubstrateDiagnostics {
    return {
      platform: this.platform,
      state: this.currentState,
      binaryPath: this.binaryPath,
      verifiedSha256: this.verifiedSha256,
      activePid: this.child && !this.child.killed && this.child.exitCode === null ? (this.child.pid ?? null) : null,
      restartCount: this.pruneCrashTimestamps().length,
      maxRestarts: this.maxRestarts,
      backoffMs: this.lastBackoffMs,
      degradedReason: this.degradedReason,
      capabilities: [...this.capabilitiesList],
    };
  }

  private pruneCrashTimestamps(): number[] {
    const cutoff = this.now() - this.restartWindowMs;
    this.crashTimestamps = this.crashTimestamps.filter((ts) => ts >= cutoff);
    return this.crashTimestamps;
  }

  private markDegraded(reason: string): void {
    if (this.currentState === "disposed") return;
    this.currentState = "degraded";
    this.degradedReason = reason;
    this.onDegraded?.(reason);
  }

  private recordUnexpectedCrash(reason: string): void {
    if (this.currentState === "disposed" || this.currentState === "degraded") return;
    const recent = this.pruneCrashTimestamps();
    recent.push(this.now());
    const crashes = recent.length;
    if (crashes >= this.maxRestarts) {
      this.markDegraded(
        `Native helper exceeded max restart budget (${crashes}/${this.maxRestarts}): ${reason}`,
      );
      return;
    }
    const backoff = Math.min(
      this.maxBackoffMs,
      Math.round(this.initialBackoffMs * Math.pow(this.backoffFactor, Math.max(0, crashes - 1))),
    );
    this.lastBackoffMs = backoff;
    this.nextAllowedStartAt = this.now() + backoff;
    this.currentState = "backoff";
  }

  private failAllPending(reason: string): void {
    const err = new Error(reason);
    if (this.helloWaiter) {
      const hw = this.helloWaiter;
      this.helloWaiter = null;
      clearTimeout(hw.timer);
      hw.reject(err);
    }
    for (const [id, entry] of this.pendingRpc.entries()) {
      this.pendingRpc.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    while (this.pendingPongs.length > 0) {
      const pong = this.pendingPongs.shift();
      if (!pong) continue;
      clearTimeout(pong.timer);
      pong.reject(err);
    }
    while (this.pendingPcmWaiters.length > 0) {
      const waiter = this.pendingPcmWaiters.shift();
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private sendFrame(proc: ChildProcess, frame: NativeFrame): Promise<void> {
    const encoded = encodeNativeFrame(frame, this.maxFrameBytes);
    return new Promise<void>((resolvePromise, rejectPromise) => {
      if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
        rejectPromise(new Error("Native helper stdin is closed."));
        return;
      }
      proc.stdin.write(encoded, (err) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    });
  }


  private handleIncomingFrame(frame: DecodedNativeFrame): void {
    handleIncomingNativeFrame(
      {
        platform: this.platform,
        helloWaiter: this.helloWaiter,
        clearHelloWaiter: () => {
          this.helloWaiter = null;
        },
        setCapabilitiesList: (caps) => {
          this.capabilitiesList = caps;
        },
        pendingRpc: this.pendingRpc,
        pendingPongs: this.pendingPongs,
        pendingPcmWaiters: this.pendingPcmWaiters,
        now: this.now,
        onEvent: this.onEvent,
        onAudioPcm: this.onAudioPcm,
        onTakeover: this.onTakeover,
        markDegraded: (reason) => this.markDegraded(reason),
        failAllPending: (reason) => this.failAllPending(reason),
        applyRemoteControlPlaneBytes: (bytes) => {
          const remote = ShmemControlPlane.fromBytes(bytes);
          const snap = remote.snapshot();
          this.shmRing.controlPlane.applyRemoteSnapshot(snap);
          return snap;
        },
        currentControlPlaneSnapshot: () => this.shmRing.controlPlane.snapshot(),
      },
      frame,
    );
  }

  /**
   * Verifies the binary, starts the persistent helper in `serve` mode, and completes
   * the per-session constant-time `HELLO` authentication handshake.
   */
  async start(): Promise<NativeHelloResult> {
    if (this.currentState === "disposed") {
      throw new Error("NativeSubstrateSupervisor has been disposed.");
    }
    if (this.currentState === "degraded") {
      throw new Error(this.degradedReason ?? "Native helper is degraded.");
    }
    if (
      this.currentState === "ready" &&
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null
    ) {
      return {
        ok: true,
        authenticated: true,
        backend: `${this.platform}-hands-native`,
        platform: this.platform,
        version: "1.0.0",
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        capabilities: [...this.capabilitiesList],
      };
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<NativeHelloResult> {
    if (!this.binaryPath) {
      this.markDegraded("Native helper binary path is not configured.");
      throw new Error(this.degradedReason ?? "Native helper binary missing.");
    }

    // Wait out crash backoff delay before attempting respawn.
    const waitMs = this.nextAllowedStartAt - this.now();
    if (waitMs > 0) {
      await this.sleep(waitMs);
      if (this.currentState === "disposed") {
        throw new Error("NativeSubstrateSupervisor disposed during backoff.");
      }
      if (this.currentState === "degraded") {
        throw new Error(this.degradedReason ?? "Native helper degraded during backoff.");
      }
    }

    const verification = await verifyNativeBinary(this.binaryPath, {
      platform: this.platform,
      checkDisk: this.checkDisk,
      rejectSymlinks: this.rejectSymlinks,
      allowedRoots: this.allowedRoots,
      expectedSha256: this.expectedSha256,
      verifySignature: this.verifySignature,
    });
    if (!verification.ok) {
      this.markDegraded(verification.reason);
      throw new Error(verification.reason);
    }
    this.verifiedSha256 = verification.sha256 ?? null;

    this.currentState = "starting";
    const resolvedAuthChannel: "fd3" | "env-ephemeral" | "hello-only" =
      this.authChannel === "auto"
        ? this.platform === "win32"
          ? "env-ephemeral"
          : "fd3"
        : this.authChannel;
    const useFd3 = resolvedAuthChannel === "fd3";

    // 256-bit random per-session token — NEVER passed on CLI argv!
    const sessionToken = randomBytes(32).toString("hex");
    const nonce = randomBytes(16).toString("hex");

    const args = useFd3
      ? ["serve", "--auth-fd", "3", ...this.extraArgs]
      : ["serve", ...this.extraArgs];
    const stdio: StdioOptions = useFd3
      ? ["pipe", "pipe", "pipe", "pipe"]
      : ["pipe", "pipe", "pipe"];
    const scrubbedEnv = scrubNativeHelperEnv(this.baseEnv);
    if (resolvedAuthChannel === "env-ephemeral") {
      // Windows lacks POSIX FD 3 inheritance; `win-hands.exe serve` reads and immediately wipes
      // `ASTRA_HANDS_AUTH_TOKEN` from its process environment before serving or spawning probes.
      scrubbedEnv["ASTRA_HANDS_AUTH_TOKEN"] = sessionToken;
    }

    const proc = this.spawnProcess(verification.resolvedPath, args, {
      stdio,
      env: scrubbedEnv,
      windowsHide: true,
    });
    this.child = proc;
    this.decoder.reset();

    const stderrTail: string[] = [];
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderrTail.length < 8) stderrTail.push(chunk.slice(0, 400));
    });

    let terminated = false;
    const onTermination = (reason: string): void => {
      if (terminated) return;
      terminated = true;
      if (this.child === proc) {
        this.child = null;
      }
      this.failAllPending(reason);
      if (this.currentState !== "disposed" && this.currentState !== "degraded") {
        this.recordUnexpectedCrash(reason);
      }
    };

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      try {
        const frames = this.decoder.push(buf);
        for (const frame of frames) {
          this.handleIncomingFrame(frame);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        proc.kill("SIGTERM");
        onTermination(`Framing violation from native helper: ${msg}`);
      }
    });

    proc.on("error", (err) => {
      onTermination(err.message || "Native helper spawn error.");
    });
    proc.on("exit", (code, signal) => {
      const detail = stderrTail.join("").trim();
      onTermination(
        detail ||
          `Native helper exited unexpectedly (${signal ?? `code ${code ?? "unknown"}`}).`,
      );
    });

    // Deliver expected 256-bit token over private env-free FD 3 and immediately close FD 3.
    if (useFd3) {
      const fd3 = proc.stdio[3] as Writable | null | undefined;
      if (fd3 && typeof fd3.write === "function") {
        fd3.on("error", () => undefined);
        fd3.end(`${sessionToken}\n`, "utf8");
      }
    }

    const helloPromise = new Promise<NativeHelloResult>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.helloWaiter?.nonce === nonce) {
          this.helloWaiter = null;
        }
        proc.kill("SIGTERM");
        onTermination("Native helper HELLO handshake timed out.");
        rejectPromise(new Error("Native helper HELLO handshake timed out."));
      }, this.handshakeTimeoutMs);
      this.helloWaiter = {
        nonce,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      };
    });

    const helloPayload = Buffer.from(
      JSON.stringify({
        token: sessionToken,
        nonce,
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        client: "astra-navi-supervisor",
      }),
      "utf8",
    );

    try {
      await this.sendFrame(proc, {
        type: NativeFrameType.HELLO,
        flags: NativeFrameFlags.NONE,
        payload: helloPayload,
      });
      const result = await helloPromise;
      if (this.state() === "disposed") {
        proc.kill("SIGTERM");
        throw new Error("NativeSubstrateSupervisor disposed during handshake.");
      }
      this.currentState = "ready";
      if (this.autoAttachOsShm && result.capabilities.includes("shm_attach")) {
        try {
          const shmPath = this.ensureOsShmFile();
          await this.call("shm_attach", { path: shmPath }, Math.min(this.requestTimeoutMs, 2_500));
        } catch {
          // Graceful fallback when running against minimal mock helpers without real OS mmap.
        }
      }
      return result;
    } catch (err) {
      if (this.child === proc) {
        this.child = null;
      }
      if (!proc.killed && proc.exitCode === null) {
        proc.kill("SIGTERM");
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("AUTH_FAILED")) {
        this.markDegraded(msg);
      } else {
        onTermination(msg);
      }
      throw err;
    }
  }

  private async ensureReadyChild(): Promise<ChildProcess> {
    if (
      this.currentState !== "ready" ||
      !this.child ||
      this.child.killed ||
      this.child.exitCode !== null
    ) {
      await this.start();
    }
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      throw new Error("Native helper process is unavailable.");
    }
    return this.child;
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    const proc = await this.ensureReadyChild();
    const id = `ns-${++this.rpcSeq}`;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), "utf8");

    const responsePromise = new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        proc.kill("SIGTERM");
        if (this.child === proc) this.child = null;
        rejectPromise(new Error(`Native helper RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pendingRpc.set(id, {
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
    });

    try {
      await this.sendFrame(proc, {
        type: NativeFrameType.JSON_RPC_REQ,
        flags: NativeFrameFlags.NONE,
        payload,
      });
    } catch (err) {
      const waiter = this.pendingRpc.get(id);
      if (waiter) {
        this.pendingRpc.delete(id);
        clearTimeout(waiter.timer);
      }
      throw err;
    }

    return responsePromise;
  }

  async ping(timeoutMs: number = this.requestTimeoutMs): Promise<{ ok: boolean; latencyMs: number }> {
    const proc = await this.ensureReadyChild();
    const token = `ping-${++this.pingSeq}-${this.now()}`;
    const sentAt = this.now();

    const pongPromise = new Promise<{ ok: boolean; latencyMs: number }>((resolvePromise, rejectPromise) => {
      const entry: PendingPong = {
        expected: token,
        sentAt,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const idx = this.pendingPongs.indexOf(entry);
          if (idx >= 0) this.pendingPongs.splice(idx, 1);
          rejectPromise(new Error(`Native helper PING timed out after ${timeoutMs}ms.`));
        }, timeoutMs),
      };
      this.pendingPongs.push(entry);
    });

    await this.sendFrame(proc, {
      type: NativeFrameType.PING,
      flags: NativeFrameFlags.NONE,
      payload: Buffer.from(token, "utf8"),
    });

    return pongPromise;
  }

  async capabilities(): Promise<NativeCapabilitiesResult> {
    return this.call<NativeCapabilitiesResult>("capabilities", {});
  }

  async queryCursorAndWindow(): Promise<NativeCursorAndWindowResult> {
    return this.call<NativeCursorAndWindowResult>("cursor_and_window", {});
  }

  async queryMediaState(params: { excludePids?: number[] } = {}): Promise<NativeMediaStateResult> {
    return this.call<NativeMediaStateResult>("media_state", params);
  }

  /**
   * Requests a raw `BINARY_AUDIO_PCM` frame (zero base64 JSON!) from the native helper.
   * Supports both live capture probes and deterministic test-tone framing probes (`testToneFrames`).
   */
  async requestAudioPcmChunk(
    params: { source?: "loopback" | "mic"; durationMs?: number; testToneFrames?: number } = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<BinaryAudioPcmChunk | null> {
    await this.ensureReadyChild();
    let entry: PendingPcm | null = null;
    const pcmPromise = new Promise<BinaryAudioPcmChunk | null>((resolvePromise) => {
      entry = {
        resolve: (chunk) => resolvePromise(chunk),
        reject: () => resolvePromise(null),
        timer: setTimeout(() => {
          if (entry) {
            const idx = this.pendingPcmWaiters.indexOf(entry);
            if (idx >= 0) this.pendingPcmWaiters.splice(idx, 1);
          }
          resolvePromise(null);
        }, timeoutMs),
      };
      this.pendingPcmWaiters.push(entry);
    });

    const cleanupWaiter = (): void => {
      if (!entry) return;
      const idx = this.pendingPcmWaiters.indexOf(entry);
      if (idx >= 0) {
        this.pendingPcmWaiters.splice(idx, 1);
        clearTimeout(entry.timer);
      }
    };

    try {
      const ack = await this.call<{ streamed?: boolean }>("audio_pcm_probe", params, timeoutMs);
      if (!ack || ack.streamed !== true) {
        cleanupWaiter();
        return null;
      }
      return await pcmPromise;
    } catch (err) {
      cleanupWaiter();
      throw err;
    }
  }

  /**
   * Graceful §3 fallback wrapper: attempts `nativeOp` via the persistent binary-framed helper,
   * and cleanly degrades to `fallbackOp` whenever the binary is missing, fails SHA-256/signature
   * verification, fails auth, or crashes past the backoff/restart budget.
   */
  async withFallback<T>(
    nativeOp: (supervisor: NativeSubstrateSupervisor) => Promise<T>,
    fallbackOp: (reason: string) => Promise<T>,
  ): Promise<{ value: T; source: "native" | "fallback"; fallbackReason?: string }> {
    if (this.currentState === "disposed") {
      const reason = "Native helper supervisor is disposed.";
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
    if (!this.binaryPath || this.currentState === "degraded") {
      const reason = this.degradedReason ?? "Native helper binary is unavailable.";
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
    try {
      const value = await nativeOp(this);
      return { value, source: "native" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
  }

  /**
   * Pushes the current `64-byte` `ShmemControlPlane` (`ANHF v2`) frame over the persistent pipe
   * so the native helper atomically mirrors `control_epoch`, `safety_flags`, and lease bounds.
   */
  async pushShmemControlPlane(): Promise<void> {
    this.shmRing.controlPlane.syncFromOsFile();
    this.shmRing.controlPlane.syncToOsFile();
    const proc = await this.ensureReadyChild();
    await this.sendFrame(proc, {
      version: NATIVE_PROTOCOL_VERSION_V2,
      type: NativeFrameType.SHMEM_CONTROL,
      flags: NativeFrameFlags.NONE,
      payload: this.shmRing.controlPlane.toBytes(),
    });
  }

  /**
   * Queries native zero-copy compositor capture & dual-tier physical takeover status
   * (`shm_status` / `zero_copy_capture_status` RPC on `ANHF v2`-capable helpers).
   */
  async queryZeroCopyStatus(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("shm_status", {});
  }

  /** Cleanly terminates the persistent helper process and cancels all pending requests/timers. */
  dispose(): void {
    this.currentState = "disposed";
    this.failAllPending("NativeSubstrateSupervisor disposed.");
    const proc = this.child;
    this.child = null;
    this.decoder.reset();
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore broken pipe on shutdown
      }
      proc.kill("SIGTERM");
    }
    this.shmRing.closeOsShmemFile();
  }

  /**
   * Gracefully shuts down the persistent helper process and waits for it to exit
   * (escalating to `SIGKILL` only if it ignores `SIGTERM` past `timeoutMs`).
   */
  async shutdown(timeoutMs = 1_500): Promise<void> {
    const proc = this.child;
    if (
      this.currentState === "ready" &&
      proc &&
      !proc.killed &&
      proc.exitCode === null
    ) {
      await this.call("shutdown", {}, Math.min(timeoutMs, 1_000)).catch(() => undefined);
    }
    const waitExit =
      proc && proc.exitCode === null
        ? new Promise<void>((resolvePromise) => {
            let done = false;
            const finish = (): void => {
              if (done) return;
              done = true;
              clearTimeout(killTimer);
              resolvePromise();
            };
            const killTimer = setTimeout(() => {
              if (proc.exitCode === null) {
                try {
                  proc.kill("SIGKILL");
                } catch {
                  // process already gone
                }
              }
              finish();
            }, Math.max(100, timeoutMs));
            proc.once("close", finish);
            proc.once("exit", finish);
          })
        : Promise.resolve();
    this.dispose();
    await waitExit;
  }
}

/**
 * Deterministic 64-bit FNV-1a hash of a pre-commit ROI pixel/luma buffer.
 * Returns a non-zero `bigint` (mapping `0n -> 1n` so `0n` unambiguously denotes "unset").
 */
export function computeRoiHash64(roiBytes: Uint8Array | Buffer): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask64 = 0xffff_ffff_ffff_ffffn;
  for (let i = 0; i < roiBytes.byteLength; i += 1) {
    hash ^= BigInt(roiBytes[i] ?? 0);
    hash = (hash * prime) & mask64;
  }
  return hash === 0n ? 1n : hash;
}

/**
 * Lock-free `64-byte` cache-line-aligned `ShmemControlPlane` (`ANHF v2`).
 *
 * Uses `Atomics` on `SharedArrayBuffer` (`Uint32Array` & `BigUint64Array`) with exact
 * cross-language C/Rust/C#/Swift ABI alignment so physical takeover, anti-cheat lockout,
 * voice stop, and modal guard bits invalidate every in-flight HID command atomically
 * BEFORE the OS HID syscall executes.
 */
export class ShmemControlPlane {
  readonly buffer: SharedArrayBuffer;
  readonly byteOffset: number;
  private readonly bytes: Uint8Array;
  private readonly u32: Uint32Array;
  private readonly u64: BigUint64Array;
  private osShmFd: number | null = null;
  private osShmPath: string | null = null;
  private osShmUnlinkOnClose = false;
  private readonly osScratch64 = Buffer.allocUnsafe(SHMEM_CONTROL_PLANE_BYTES);

  constructor(
    backing?: SharedArrayBuffer,
    byteOffset = 0,
    options: { initialize?: boolean; shmFilePath?: string; unlinkOnClose?: boolean } = {},
  ) {
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % 8 !== 0) {
      throw new ShmemValidationError(
        "INVALID_OFFSET",
        `ShmemControlPlane byteOffset must be a non-negative 8-byte aligned integer (got ${byteOffset}).`,
      );
    }
    const sab = backing ?? new SharedArrayBuffer(SHMEM_CONTROL_PLANE_BYTES);
    if (byteOffset + SHMEM_CONTROL_PLANE_BYTES > sab.byteLength) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SharedArrayBuffer (${sab.byteLength} bytes) too small for 64-byte ShmemControlPlane at offset ${byteOffset}.`,
      );
    }
    this.buffer = sab;
    this.byteOffset = byteOffset;
    this.bytes = new Uint8Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES);
    this.u32 = new Uint32Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES / 4);
    this.u64 = new BigUint64Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES / 8);

    const shouldInit = options.initialize ?? backing === undefined;
    if (shouldInit) {
      this.bytes.fill(0);
      this.bytes.set(NATIVE_FRAME_MAGIC, 0);
      Atomics.store(this.u32, CP_U32_VERSION, SHMEM_CONTROL_PLANE_VERSION);
      Atomics.store(this.u64, CP_U64_EPOCH, 1n);
    } else {
      this.validateHeader();
    }
    if (options.shmFilePath) {
      this.attachOsShmemFile(options.shmFilePath, { unlinkOnClose: options.unlinkOnClose });
    }
  }

  /** Returns the attached cross-process OS `0o600` shared-memory file path, if attached. */
  shmFilePath(): string | null {
    return this.osShmPath;
  }

  /** Returns true when synchronized against a real cross-process OS shared-memory file. */
  isOsShmBacked(): boolean {
    return this.osShmFd !== null && this.osShmPath !== null;
  }

  /**
   * Ensures this control plane is attached to a real owner-only `0o600` cross-process OS
   * shared-memory file (`XDG_RUNTIME_DIR` / `/dev/shm` on Linux, per-user runtime dir on
   * macOS/Windows) suitable for concurrent `mmap` by Rust `astra-reflex` & `linux-hands`.
   */
  ensureOsShmemAttached(
    options: {
      filePath?: string;
      prefix?: string;
      unlinkOnClose?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): string {
    if (this.osShmFd !== null && this.osShmPath !== null) {
      if (!options.filePath || options.filePath === this.osShmPath) {
        return this.osShmPath;
      }
    }
    const targetPath =
      options.filePath ?? createDefaultOsShmemFilePath(options.prefix ?? "anhf-v2", options.env);
    return this.attachOsShmemFile(targetPath, {
      unlinkOnClose: options.unlinkOnClose ?? options.filePath === undefined,
    });
  }

  /**
   * Attaches this `ShmemControlPlane` to a symlink-proof owner-only `0o600` cross-process OS
   * shared-memory file (`4,160` bytes) via `openNoFollowSync`. All subsequent reads pull from
   * the shared OS kernel page cache (`pread`) and all mutations write straight back (`pwrite`
   * in-place, never truncating an active `mmap`'d region) so concurrent Rust `mmap` processes
   * observe every epoch / `TAKEOVER_ABORT` / `ANTICHEAT_HID_LOCKED` bit flip immediately.
   */

  /**
   * Attaches this `ShmemControlPlane` to a symlink-proof owner-only `0o600` cross-process OS
   * shared-memory file (`4,160` bytes) via `openNoFollowSync`.
   */
  attachOsShmemFile(filePath: string, options: { unlinkOnClose?: boolean } = {}): string {
    if (this.osShmFd !== null && this.osShmPath === filePath.trim()) {
      return this.osShmPath;
    }
    const { fd, safePath } = attachControlPlaneOsShmemFileImpl(filePath, {
      u32: this.u32,
      u64: this.u64,
      osScratch64: this.osScratch64,
      serializeHeaderInto: (out) => this.serializeHeaderInto(out),
      applyAuthoritativeHeaderBuffer: (buf) => this.applyAuthoritativeHeaderBuffer(buf),
      validateFromBytes: (probe) => ShmemControlPlane.fromBytes(probe).snapshot(),
    });
    this.closeOsShmemFile();
    this.osShmFd = fd;
    this.osShmPath = safePath;
    this.osShmUnlinkOnClose = options.unlinkOnClose === true;
    return safePath;
  }

  /** Pulls any newer cross-process Rust `mmap` state from the attached OS SHM file into SAB. */
  syncFromOsFile(): boolean {
    return syncControlPlaneFromOsFileImpl({
      fd: this.osShmFd,
      u32: this.u32,
      u64: this.u64,
      osScratch64: this.osScratch64,
      applyAuthoritativeHeaderBuffer: (buf) => this.applyAuthoritativeHeaderBuffer(buf),
    });
  }

  /** Writes the 64-byte control plane header in-place to the attached OS SHM file (never truncates). */
  syncToOsFile(): void {
    const fd = this.osShmFd;
    if (fd === null) return;
    this.serializeHeaderInto(this.osScratch64);
    try {
      writeSync(fd, this.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
    } catch {
      // Best-effort sync if descriptor was closed concurrently during teardown.
    }
  }

  /** Writes one 64-byte `ActionCommandRing` slot in-place into the attached OS SHM file. */
  writeRingSlotToOsFile(slotIndex: number, slotBytes: Uint8Array): void {
    const fd = this.osShmFd;
    if (fd === null) return;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) return;
    const offset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    try {
      writeSync(fd, slotBytes, 0, Math.min(ACTION_SLOT_BYTES, slotBytes.byteLength), offset);
    } catch {
      // ignore closed fd during teardown
    }
  }

  /** Reads one 64-byte `ActionCommandRing` slot from the attached OS SHM file into `out`. */
  readRingSlotFromOsFile(slotIndex: number, out: Uint8Array): boolean {
    const fd = this.osShmFd;
    if (fd === null) return false;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) return false;
    const offset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    try {
      const n = readSync(fd, out, 0, Math.min(ACTION_SLOT_BYTES, out.byteLength), offset);
      return n >= ACTION_SLOT_BYTES;
    } catch {
      return false;
    }
  }

  /** Closes the attached OS SHM descriptor (and unlinks the per-session file when owned). */
  closeOsShmemFile(): void {
    const fd = this.osShmFd;
    const path = this.osShmPath;
    const shouldUnlink = this.osShmUnlinkOnClose;
    this.osShmFd = null;
    this.osShmPath = null;
    this.osShmUnlinkOnClose = false;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore double-close
      }
    }
    if (shouldUnlink && path) {
      try {
        unlinkSync(path);
      } catch {
        // ignore already-removed SHM file
      }
    }
  }

  private applyAuthoritativeHeaderBuffer(buf: Buffer): void {
    const remoteEpoch = buf.readBigUInt64LE(8);
    const remoteFlags = (buf.readUInt32LE(16) >>> 0) & ALL_SHMEM_SAFETY_FLAGS;
    const rawLease = buf.readUInt32LE(20) >>> 0;
    const leaseState =
      rawLease <= ShmemLeaseState.LOCKED_ANTICHEAT ? rawLease : ShmemLeaseState.NONE;
    const targetPid = buf.readUInt32LE(24) >>> 0;
    const captureFps = Math.min(MAX_CAPTURE_FPS, buf.readUInt32LE(28) >>> 0);
    const lastTakeoverNs = buf.readBigUInt64LE(32);
    const ringHead = buf.readUInt32LE(40) >>> 0;
    const ringTail = buf.readUInt32LE(44) >>> 0;
    const rawTier = buf.readUInt32LE(48) >>> 0;
    const takeoverTier =
      rawTier <= ShmemTakeoverTier.X11_XI2 ? rawTier : ShmemTakeoverTier.NONE;
    const capBits = buf.readUInt32LE(52) >>> 0;
    const lastRoiHash = buf.readBigUInt64LE(56);

    Atomics.store(this.u32, CP_U32_SAFETY_FLAGS, remoteFlags);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, leaseState);
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, targetPid);
    Atomics.store(this.u32, CP_U32_CAPTURE_FPS, captureFps);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, lastTakeoverNs);
    Atomics.store(this.u32, CP_U32_RING_HEAD, ringHead);
    Atomics.store(this.u32, CP_U32_RING_TAIL, ringTail);
    Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, takeoverTier);
    Atomics.store(this.u32, CP_U32_CAPABILITY_BITS, capBits);
    Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, lastRoiHash);
    Atomics.store(this.u64, CP_U64_EPOCH, remoteEpoch);
  }

  private serializeHeaderInto(out: Buffer): void {
    out.writeUInt32LE(ANHF_MAGIC_U32, 0);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_VERSION) >>> 0, 4);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_EPOCH), 8);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0, 16);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0, 20);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0, 24);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0, 28);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS), 32);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0, 40);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0, 44);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0, 48);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0, 52);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_LAST_ROI_HASH), 56);
  }

  /** Verifies magic `"ANHF"` and `version === 2` fail-closed. */
  validateHeader(): void {
    const magicOk =
      this.bytes[0] === NATIVE_FRAME_MAGIC[0] &&
      this.bytes[1] === NATIVE_FRAME_MAGIC[1] &&
      this.bytes[2] === NATIVE_FRAME_MAGIC[2] &&
      this.bytes[3] === NATIVE_FRAME_MAGIC[3];
    if (!magicOk) {
      throw new ShmemValidationError("BAD_MAGIC", "Invalid ShmemControlPlane magic header.");
    }
    const version = Atomics.load(this.u32, CP_U32_VERSION);
    if (version !== SHMEM_CONTROL_PLANE_VERSION) {
      throw new ShmemValidationError(
        "UNSUPPORTED_VERSION",
        `Unsupported ShmemControlPlane version: ${version} (expected ${SHMEM_CONTROL_PLANE_VERSION}).`,
      );
    }
  }

  controlEpoch(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_EPOCH);
  }

  bumpControlEpoch(): bigint {
    this.syncFromOsFile();
    const next = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return next;
  }

  safetyFlags(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  setSafetyFlag(flag: number): number {
    const clean = assertValidUint32(flag, "safetyFlag", ALL_SHMEM_SAFETY_FLAGS);
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, clean);
    this.syncToOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  clearSafetyFlag(flag: number): number {
    const clean = assertValidUint32(flag, "safetyFlag", ALL_SHMEM_SAFETY_FLAGS);
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~clean >>> 0);
    this.syncToOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  leaseState(): ShmemLeaseStateCode {
    this.syncFromOsFile();
    return (Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0) as ShmemLeaseStateCode;
  }

  leaseTargetPid(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0;
  }

  activeCaptureFps(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0;
  }

  lastTakeoverNs(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS);
  }

  ringHead(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0;
  }

  ringTail(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0;
  }

  takeoverTier(): ShmemTakeoverTierCode {
    this.syncFromOsFile();
    return (Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0) as ShmemTakeoverTierCode;
  }

  capabilityBits(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0;
  }

  setCapabilityBits(bits: number): void {
    const clean = assertValidUint32(bits, "capabilityBits");
    this.syncFromOsFile();
    Atomics.store(this.u32, CP_U32_CAPABILITY_BITS, clean);
    this.syncToOsFile();
  }

  lastRoiHash(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_LAST_ROI_HASH);
  }

  setLastRoiHash(hash: bigint): void {
    if (hash < 0n || hash > 0xffff_ffff_ffff_ffffn) {
      throw new ShmemValidationError("INVALID_VALUE", "ROI hash must fit in uint64.");
    }
    this.syncFromOsFile();
    Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, hash);
    this.syncToOsFile();
  }

  /** Updates lease state, target PID, and capture FPS; refuses active states while anti-cheat locked. */
  setLeaseState(
    state: ShmemLeaseStateCode,
    targetPid?: number,
    captureFps?: number,
  ): { ok: boolean; reason?: string; epoch: bigint } {
    assertValidUint32(state, "leaseState", ShmemLeaseState.LOCKED_ANTICHEAT);
    this.syncFromOsFile();
    const activeRequested =
      state === ShmemLeaseState.ACTIVE_DESKTOP || state === ShmemLeaseState.ACTIVE_GAME_REFLEX;
    if (
      activeRequested &&
      ((Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0) &
        ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !==
        0
    ) {
      return {
        ok: false,
        reason: "Refused active lease while SHM ANTICHEAT_HID_LOCKED is set.",
        epoch: Atomics.load(this.u64, CP_U64_EPOCH),
      };
    }
    if (targetPid !== undefined) {
      Atomics.store(
        this.u32,
        CP_U32_LEASE_TARGET_PID,
        assertValidUint32(targetPid, "leaseTargetPid"),
      );
    }
    if (captureFps !== undefined) {
      Atomics.store(
        this.u32,
        CP_U32_CAPTURE_FPS,
        assertValidUint32(captureFps, "activeCaptureFps", MAX_CAPTURE_FPS),
      );
    }
    Atomics.store(this.u32, CP_U32_LEASE_STATE, state);
    if (activeRequested) {
      Atomics.and(
        this.u32,
        CP_U32_SAFETY_FLAGS,
        ~(
          ShmemSafetyFlags.TAKEOVER_ABORT |
          ShmemSafetyFlags.MODAL_GUARD_PAUSE |
          ShmemSafetyFlags.VOICE_PAUSE
        ) >>> 0,
      );
    }
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { ok: true, epoch };
  }

  /**
   * Hardware/OS physical user takeover path (`< 2 ms` hardware / `~6–15 ms` zero-priv Wayland):
   * Atomically sets `TAKEOVER_ABORT`, revokes active lease, records monotonic timestamp & tier,
   * and increments `control_epoch` so 100% of queued/in-flight HID commands abort pre-syscall.
   */
  triggerPhysicalTakeover(
    tier: ShmemTakeoverTierCode = ShmemTakeoverTier.LINUX_EVDEV_FASTPATH,
    nowNs: bigint = defaultNowNs(),
  ): { epoch: bigint; takeoverNs: bigint } {
    assertValidUint32(tier, "takeoverTier", ShmemTakeoverTier.X11_XI2);
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.TAKEOVER_ABORT);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.REVOKED_TAKEOVER);
    Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, tier);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch, takeoverNs: nowNs };
  }

  /**
   * Hard fail-closed anti-cheat lockout (`< 10 µs` SHM bit flip):
   * Sets `ANTICHEAT_HID_LOCKED`, transitions lease to `LOCKED_ANTICHEAT`, zeroes capture FPS
   * and target PID, clears `CAPTURE_ACTIVE`, and bumps `control_epoch`.
   */
  triggerAntiCheatLock(nowNs: bigint = defaultNowNs()): { epoch: bigint; lockNs: bigint } {
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.ANTICHEAT_HID_LOCKED);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.LOCKED_ANTICHEAT);
    Atomics.store(this.u32, CP_U32_CAPTURE_FPS, 0);
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, 0);
    Atomics.and(this.u32, CP_U32_CAPABILITY_BITS, ~ShmemCapabilityBits.CAPTURE_ACTIVE >>> 0);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch, lockNs: nowNs };
  }

  /** Clears `ANTICHEAT_HID_LOCKED` after the protected game process has exited. */
  releaseAntiCheatLock(): bigint {
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~ShmemSafetyFlags.ANTICHEAT_HID_LOCKED >>> 0);
    Atomics.compareExchange(
      this.u32,
      CP_U32_LEASE_STATE,
      ShmemLeaseState.LOCKED_ANTICHEAT,
      ShmemLeaseState.NONE,
    );
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return epoch;
  }

  /** Pauses pending actions fail-closed on unexpected UAC/password/banking/CJK modal popups. */
  triggerModalGuardPause(nowNs: bigint = defaultNowNs()): { epoch: bigint } {
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.MODAL_GUARD_PAUSE);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch };
  }

  clearModalGuardPause(): bigint {
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~ShmemSafetyFlags.MODAL_GUARD_PAUSE >>> 0);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return epoch;
  }

  /**
   * Mode-aware voice barge-in control:
   * - `ACTING_DESKTOP` (`mode = "desktop"`): pauses pending clicks immediately (`VOICE_PAUSE` + `PAUSED_VOICE`).
   * - `ACTING_GAME_REFLEX` (`mode = "game_reflex"`): keeps dodging autonomously while listening
   *   unless `explicitStop === true` (*"stop" / "pause" / "hands off"*), in which case it
   *   atomically sets `VOICE_PAUSE | TAKEOVER_ABORT` and bumps `control_epoch` immediately (`< 1 ms`).
   */
  triggerVoiceBargeIn(
    mode: "desktop" | "game_reflex",
    explicitStop: boolean,
    nowNs: bigint = defaultNowNs(),
  ): { paused: boolean; halted: boolean; epoch: bigint } {
    this.syncFromOsFile();
    if (mode === "game_reflex" && !explicitStop) {
      return { paused: false, halted: false, epoch: Atomics.load(this.u64, CP_U64_EPOCH) };
    }
    const flags = explicitStop
      ? ShmemSafetyFlags.VOICE_PAUSE | ShmemSafetyFlags.TAKEOVER_ABORT
      : ShmemSafetyFlags.VOICE_PAUSE;
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, flags);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.PAUSED_VOICE);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { paused: true, halted: explicitStop, epoch };
  }

  /** Mirrors a validated remote `ShmemControlPlaneSnapshot` (monotonically preserving safety locks). */
  applyRemoteSnapshot(remote: ShmemControlPlaneSnapshot): void {
    this.syncFromOsFile();
    const localEpoch = Atomics.load(this.u64, CP_U64_EPOCH);
    const targetEpoch = remote.controlEpoch > localEpoch ? remote.controlEpoch : localEpoch;
    Atomics.store(this.u64, CP_U64_EPOCH, targetEpoch);
    // Safety flags are fail-closed monotonic on remote takeover / anti-cheat lock bits.
    const criticalMask =
      ShmemSafetyFlags.TAKEOVER_ABORT |
      ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
      ShmemSafetyFlags.MODAL_GUARD_PAUSE;
    const mergedFlags =
      ((Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0) & criticalMask) |
      (remote.safetyFlags & ALL_SHMEM_SAFETY_FLAGS);
    Atomics.store(this.u32, CP_U32_SAFETY_FLAGS, mergedFlags >>> 0);
    if (
      (mergedFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0 ||
      remote.leaseState === ShmemLeaseState.LOCKED_ANTICHEAT
    ) {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.LOCKED_ANTICHEAT);
      Atomics.store(this.u32, CP_U32_CAPTURE_FPS, 0);
    } else if (
      (mergedFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0 ||
      remote.leaseState === ShmemLeaseState.REVOKED_TAKEOVER
    ) {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.REVOKED_TAKEOVER);
    } else {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, remote.leaseState);
      Atomics.store(
        this.u32,
        CP_U32_CAPTURE_FPS,
        Math.min(MAX_CAPTURE_FPS, remote.activeCaptureFps >>> 0),
      );
    }
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, remote.leaseTargetPid >>> 0);
    if (remote.lastTakeoverNs > Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS)) {
      Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, remote.lastTakeoverNs);
    }
    if (remote.takeoverTier !== ShmemTakeoverTier.NONE) {
      Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, remote.takeoverTier >>> 0);
    }
    if (remote.lastRoiHash !== 0n) {
      Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, remote.lastRoiHash);
    }
    this.syncToOsFile();
  }

  snapshot(): ShmemControlPlaneSnapshot {
    this.syncFromOsFile();
    this.validateHeader();
    return {
      magic: NATIVE_FRAME_MAGIC_ASCII,
      version: Atomics.load(this.u32, CP_U32_VERSION) >>> 0,
      controlEpoch: Atomics.load(this.u64, CP_U64_EPOCH),
      safetyFlags: Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0,
      leaseState: (Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0) as ShmemLeaseStateCode,
      leaseTargetPid: Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0,
      activeCaptureFps: Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0,
      lastTakeoverNs: Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS),
      ringHead: Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0,
      ringTail: Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0,
      takeoverTier: (Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0) as ShmemTakeoverTierCode,
      capabilityBits: Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0,
      lastRoiHash: Atomics.load(this.u64, CP_U64_LAST_ROI_HASH),
    };
  }

  /** Serializes the exact 64-byte little-endian `ShmemControlPlane` for SHM/pipe transport. */
  toBytes(): Buffer {
    const snap = this.snapshot();
    const out = Buffer.alloc(SHMEM_CONTROL_PLANE_BYTES);
    out.writeUInt32LE(ANHF_MAGIC_U32, 0);
    out.writeUInt32LE(snap.version, 4);
    out.writeBigUInt64LE(snap.controlEpoch, 8);
    out.writeUInt32LE(snap.safetyFlags >>> 0, 16);
    out.writeUInt32LE(snap.leaseState >>> 0, 20);
    out.writeUInt32LE(snap.leaseTargetPid >>> 0, 24);
    out.writeUInt32LE(snap.activeCaptureFps >>> 0, 28);
    out.writeBigUInt64LE(snap.lastTakeoverNs, 32);
    out.writeUInt32LE(snap.ringHead >>> 0, 40);
    out.writeUInt32LE(snap.ringTail >>> 0, 44);
    out.writeUInt32LE(snap.takeoverTier >>> 0, 48);
    out.writeUInt32LE(snap.capabilityBits >>> 0, 52);
    out.writeBigUInt64LE(snap.lastRoiHash, 56);
    return out;
  }

  /** Parses and strictly validates a 64-byte `ShmemControlPlane` buffer fail-closed. */
  static fromBytes(raw: Buffer | Uint8Array): ShmemControlPlane {
    if (raw.byteLength < SHMEM_CONTROL_PLANE_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `ShmemControlPlane buffer too short (${raw.byteLength} < ${SHMEM_CONTROL_PLANE_BYTES}).`,
      );
    }
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (
      buf[0] !== NATIVE_FRAME_MAGIC[0] ||
      buf[1] !== NATIVE_FRAME_MAGIC[1] ||
      buf[2] !== NATIVE_FRAME_MAGIC[2] ||
      buf[3] !== NATIVE_FRAME_MAGIC[3]
    ) {
      throw new ShmemValidationError("BAD_MAGIC", "Invalid ShmemControlPlane magic bytes.");
    }
    const version = buf.readUInt32LE(4);
    if (version !== SHMEM_CONTROL_PLANE_VERSION) {
      throw new ShmemValidationError(
        "UNSUPPORTED_VERSION",
        `Unsupported ShmemControlPlane version: ${version}.`,
      );
    }
    const fps = buf.readUInt32LE(28);
    if (fps > MAX_CAPTURE_FPS) {
      throw new ShmemValidationError(
        "INVALID_VALUE",
        `Out-of-bounds active_capture_fps (${fps} > ${MAX_CAPTURE_FPS}).`,
      );
    }
    const sab = new SharedArrayBuffer(SHMEM_CONTROL_PLANE_BYTES);
    new Uint8Array(sab).set(buf.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
    return new ShmemControlPlane(sab, 0, { initialize: false });
  }
}

/**
 * Lock-free 64-slot binary `ActionCommandRing` (`ANHF v2`) sharing a `4,160-byte`
 * `SharedArrayBuffer` with its `64-byte` `ShmemControlPlane`.
 *
 * Pre-commit validation structurally enforces:
 *   `cmd.epoch === control_epoch && safety_flags === 0 && preCommitRoiHashMatches`
 * immediately before invoking any OS HID syscall, guaranteeing `0` post-takeover clicks
 * and `0` mid-click modal misclicks.
 */
export class ActionCommandRing {
  readonly buffer: SharedArrayBuffer;
  readonly controlPlane: ShmemControlPlane;
  private readonly view: DataView;
  private readonly u32: Uint32Array;
  private readonly u64: BigUint64Array;
  private nextSeq = 1;

  constructor(
    backing?: SharedArrayBuffer,
    options: { initialize?: boolean; shmFilePath?: string; unlinkOnClose?: boolean } = {},
  ) {
    const sab = backing ?? new SharedArrayBuffer(SHMEM_REGION_BYTES);
    if (sab.byteLength < SHMEM_REGION_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `ActionCommandRing requires at least ${SHMEM_REGION_BYTES} bytes (got ${sab.byteLength}).`,
      );
    }
    this.buffer = sab;
    this.controlPlane = new ShmemControlPlane(sab, 0, {
      initialize: options.initialize ?? backing === undefined,
      ...(options.shmFilePath ? { shmFilePath: options.shmFilePath } : {}),
      ...(options.unlinkOnClose !== undefined ? { unlinkOnClose: options.unlinkOnClose } : {}),
    });
    this.view = new DataView(sab);
    this.u32 = new Uint32Array(sab);
    this.u64 = new BigUint64Array(sab);
  }

  /** Attaches this ring + control plane to an owner-only `0o600` cross-process OS SHM file. */
  attachOsShmemFile(filePath: string, options: { unlinkOnClose?: boolean } = {}): string {
    return this.controlPlane.attachOsShmemFile(filePath, options);
  }

  /** Ensures this ring + control plane is attached to a real `0o600` cross-process OS SHM file. */
  ensureOsShmemAttached(
    options: {
      filePath?: string;
      prefix?: string;
      unlinkOnClose?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): string {
    return this.controlPlane.ensureOsShmemAttached(options);
  }

  /** Closes the attached OS SHM file (and unlinks it if owned by this ring). */
  closeOsShmemFile(): void {
    this.controlPlane.closeOsShmemFile();
  }

  pendingCount(): number {
    const head = this.controlPlane.ringHead();
    const tail = this.controlPlane.ringTail();
    return (head - tail) >>> 0;
  }

  /** Enqueues one validated 64-byte binary command slot into the lock-free ring. */

  private opsContext(): ActionRingOpsContext {
    return {
      buffer: this.buffer,
      view: this.view,
      u32: this.u32,
      u64: this.u64,
      controlPlane: this.controlPlane,
      takeNextSeq: () => this.nextSeq++,
      readSlot: (slotIndex) => this.readSlot(slotIndex),
    };
  }

  /** Enqueues one validated 64-byte binary command slot into the lock-free ring. */
  enqueue(cmd: ActionCommandInput): ActionEnqueueResult {
    return enqueueActionCommandImpl(this.opsContext(), cmd);
  }

  /** Reads one slot by index `[0..63]` with strict bounds validation. */
  readSlot(slotIndex: number): DecodedActionCommand {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) {
      throw new ShmemValidationError(
        "INVALID_OFFSET",
        `ActionCommandRing slotIndex out of range: ${slotIndex}.`,
      );
    }
    const base = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    if (this.controlPlane.isOsShmBacked()) {
      const slotBuf = new Uint8Array(this.buffer, base, ACTION_SLOT_BYTES);
      this.controlPlane.readRingSlotFromOsFile(slotIndex, slotBuf);
    }
    const u32Base = base >>> 2;
    const u64Base = base >>> 3;
    const xNormFp = this.view.getInt32(base + 32, true);
    const yNormFp = this.view.getInt32(base + 36, true);
    return {
      slotIndex,
      epoch: Atomics.load(this.u64, u64Base + 0),
      expectedRoiHash: Atomics.load(this.u64, u64Base + 1),
      enqueuedNs: Atomics.load(this.u64, u64Base + 2),
      seq: this.view.getUint32(base + 24, true),
      opcode: this.view.getUint16(base + 28, true) as ActionCommandOpcodeCode,
      flags: this.view.getUint16(base + 30, true),
      xNormFp,
      yNormFp,
      xNorm: xNormFp / ACTION_COORD_FP_SCALE,
      yNorm: yNormFp / ACTION_COORD_FP_SCALE,
      buttonOrKeycode: this.view.getUint32(base + 40, true),
      aux: this.view.getInt32(base + 44, true),
      targetPid: this.view.getUint32(base + 48, true),
      status: Atomics.load(this.u32, u32Base + 13) as ActionCommandStatusCode,
      completedNs: Atomics.load(this.u64, u64Base + 7),
    };
  }

  /**
   * Consumes the next queued slot and enforces the full epoch + safety + ROI + modal
   * pre-commit fence strictly BEFORE invoking `executor`.
   */
  consumeAndCommit(
    executor: (cmd: DecodedActionCommand) => void,
    hooks: ActionPreCommitHooks = {},
  ): ActionCommitReceipt | null {
    return consumeAndCommitActionImpl(this.opsContext(), executor, hooks);
  }

  /** Serializes the entire `4,160-byte` SHM control plane + ring region for file/IPC handoff. */
  toRegionBytes(): Buffer {
    return Buffer.from(new Uint8Array(this.buffer, 0, SHMEM_REGION_BYTES));
  }

  /** Loads and strictly validates a `4,160-byte` SHM control plane + ring buffer. */
  static fromRegionBytes(raw: Buffer | Uint8Array): ActionCommandRing {
    if (raw.byteLength < SHMEM_REGION_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SHM region buffer too short (${raw.byteLength} < ${SHMEM_REGION_BYTES}).`,
      );
    }
    // Validate magic + version first fail-closed.
    ShmemControlPlane.fromBytes(raw.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
    const sab = new SharedArrayBuffer(SHMEM_REGION_BYTES);
    new Uint8Array(sab).set(raw.subarray(0, SHMEM_REGION_BYTES));
    return new ActionCommandRing(sab, { initialize: false });
  }
}

/**
 * Resolves a symlink-free, owner-only `0o700` per-user OS shared-memory runtime directory:
 * - Linux: `$XDG_RUNTIME_DIR/astra-navi` -> `/dev/shm/astra-navi-<uid>` -> `realpath(tmpdir)/astra-navi-shm-<uid>`
 * - macOS / Windows: per-user `realpath(tmpdir)/astra-navi-shm-<uid>`
 */
export function resolveDefaultOsShmemDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDefaultOsShmemDirImpl(env);
}

/** Allocates a unique symlink-free `0o600` OS shared-memory file path in the per-user runtime dir. */
export function createDefaultOsShmemFilePath(
  prefix = "anhf-v2",
  env: NodeJS.ProcessEnv = process.env,
): string {
  return createDefaultOsShmemFilePathImpl(prefix, env);
}

/**
 * Persists a `ShmemControlPlane` (`64` bytes) or full `ActionCommandRing` (`4,160` bytes)
 * to a symlink-proof owner-only file using `openNoFollow` (never follows links on any OS).
 */
export async function writeShmemRegionFile(
  filePath: string,
  source: ShmemControlPlane | ActionCommandRing,
): Promise<void> {
  const data = source instanceof ActionCommandRing ? source.toRegionBytes() : source.toBytes();
  await writeShmemBytesFile(filePath, data);
}

/**
 * Reads and validates a `64-byte` `ShmemControlPlane` from a symlink-proof file using `openNoFollow`.
 */
export async function readShmemControlPlaneFile(filePath: string): Promise<ShmemControlPlane> {
  const buf = await readShmemExactBytesFile(
    filePath,
    SHMEM_CONTROL_PLANE_BYTES,
    "SHM control plane file truncated",
  );
  return ShmemControlPlane.fromBytes(buf);
}

/**
 * Reads and validates a full `4,160-byte` `ActionCommandRing` region using `openNoFollow`.
 */
export async function readShmemRegionFile(filePath: string): Promise<ActionCommandRing> {
  const buf = await readShmemExactBytesFile(
    filePath,
    SHMEM_REGION_BYTES,
    "SHM region file truncated",
  );
  return ActionCommandRing.fromRegionBytes(buf);
}
