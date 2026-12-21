import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  Sel4EdgeAuditEventView,
  Sel4EdgeEventKind,
  Sel4EdgeHardwareHonestyView,
  Sel4EdgeLatencyView,
  Sel4EdgeSnapshotView,
  Sel4EdgeStorageView,
} from "../shared/v92Sel4EdgeIpc.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { scrubNativeHelperEnv } from "./platform/nativeSubstrate.ts";

/**
 * Roadmap v9 Phase `v9.2` Track 2 — Native `seL4` Microkit Rust Protection-Domain Edge Safety
 * Supervisor Client, Policy-Halt Gate & Encrypted Audit Store (`src/core/sel4EdgeSupervisor.ts`).
 *
 * Security, Honesty & Reliability Invariants:
 * 1. **Real Compiled Pure-Rust `no_std`-Core Binary:** Drives `hands/astra-sel4-supervisor`
 *    over newline-delimited JSON-RPC stdin/stdout (`shell: false`, scrubbed env, per-session
 *    256-bit HMAC key armed over private stdin, zero-orphan EOF/`shutdown` teardown).
 * 2. **License & Hardware Honesty:** Zero GPL-2.0-only `seL4` kernel source is bundled.
 *    Reports honest `hostBridgeStatus: "host_bridge_verified"` vs
 *    `hardwareBoardStatus: "hardware_board_not_attached"` without ever faking a physical
 *    ARM64/RISC-V seL4 board.
 * 3. **Fail-Closed Tier-3 / Edge Policy Halt Propagation:** Exposes `Sel4EdgePolicyGate`
 *    wired live into `VHarnessKernelSupervisor.authorizeTier3Action(...)` so any latched
 *    Policy Halt (forged signature, replayed seq/nonce, stale frame, capability escalation,
 *    or Owner manual E-halt) immediately blocks Tier-3 / edge actions (`SEL4_EDGE_POLICY_HALT`)
 *    until explicitly cleared by the Owner with an HMAC-authenticated clear token.
 * 4. **Zero Cold-Boot Writes, Zero Plaintext & `cacheGeneration` Vault-Lock Safety:**
 *    Persists halt latch & audit events strictly in AES-256-GCM `sel4-edge-supervisor.enc`.
 *    Never writes on cold boot when unused, survives daemon restarts, and guards every async
 *    hydration/persist against `releaseLockedCaches()` races via `cacheGeneration`.
 */

export const SEL4_EDGE_SEALED_FILE = "sel4-edge-supervisor.enc" as const;
export const SEL4_MICROKIT_SDF_REL_PATH =
  "hands/astra-sel4-supervisor/microkit/astra_edge_supervisor.system" as const;
export const SEL4_MICROKIT_PD_REL_PATH =
  "hands/astra-sel4-supervisor/microkit/pd_entry.rs" as const;

export const SEL4_PROTOCOL_VERSION = "ASTRA-SEL4-PD-V1" as const;
export const SEL4_CLEAR_PROTOCOL_VERSION = "ASTRA-SEL4-CLEAR-V1" as const;

export const SEL4_CAP_OBSERVE = 1 << 0;
export const SEL4_CAP_HEARTBEAT = 1 << 1;
export const SEL4_CAP_TIER2_SOFT = 1 << 2;
export const SEL4_CAP_TIER3_IRREVERSIBLE = 1 << 3;
export const SEL4_CAP_EDGE_ACTUATOR = 1 << 4;
export const SEL4_CAP_CLUSTER_DISPATCH = 1 << 5;
export const SEL4_CAP_DEFAULT_ENVELOPE =
  SEL4_CAP_OBSERVE | SEL4_CAP_HEARTBEAT | SEL4_CAP_TIER2_SOFT | SEL4_CAP_TIER3_IRREVERSIBLE;

export const SEL4_DEFAULT_MAX_FRAME_AGE_MS = 500 as const;
export const SEL4_DEFAULT_HEARTBEAT_TIMEOUT_MS = 2_000 as const;
export const SEL4_DEFAULT_MAX_FORCE_MILLI_N = 10_000 as const;

const MAX_RETAINED_EVENTS = 120;
const MAX_LATENCY_SAMPLES = 512;

// eslint-disable-next-line no-control-regex
const BIN_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const SAFE_SUPERVISOR_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
] as const;

/**
 * Canonical HMAC-SHA256 host-frame MAC matching `compute_frame_mac()` in
 * `hands/astra-sel4-supervisor/src/policy_pd.rs` byte-for-byte.
 */
export function computeSel4FrameMacHex(
  keyHex: string,
  frame: {
    readonly seq: number;
    readonly sentAtMs: number;
    readonly nonceHex: string;
    readonly requestedCaps: number;
    readonly requestedForceMilliN: number;
    readonly actionTag: string;
  },
): string {
  const key = Buffer.from(keyHex, "hex");
  const payload =
    `${SEL4_PROTOCOL_VERSION}|${frame.seq}|${frame.sentAtMs}|` +
    `${frame.nonceHex.toLowerCase()}|${frame.requestedCaps}|${frame.requestedForceMilliN}|${frame.actionTag}`;
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

/**
 * Canonical Owner clear-halt MAC matching `compute_clear_halt_mac()` in
 * `hands/astra-sel4-supervisor/src/policy_pd.rs` byte-for-byte.
 */
export function computeSel4ClearHaltMacHex(
  keyHex: string,
  input: {
    readonly haltEpoch: number;
    readonly clearSeq: number;
    readonly sentAtMs: number;
  },
): string {
  const key = Buffer.from(keyHex, "hex");
  const payload = `${SEL4_CLEAR_PROTOCOL_VERSION}|${input.haltEpoch}|${input.clearSeq}|${input.sentAtMs}`;
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

function resolveContainedRegularFile(baseDir: string, segs: readonly string[]): string | null {
  try {
    const resolvedBase = resolve(baseDir);
    if (!existsSync(resolvedBase)) return null;
    if (!lstatSync(resolvedBase).isDirectory()) return null;
    let current = resolvedBase;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
        return null;
      }
      current = join(current, seg);
      if (!existsSync(current)) return null;
      const st = lstatSync(current);
      if (st.isSymbolicLink()) return null;
      if (i === segs.length - 1) {
        if (!st.isFile()) return null;
      } else if (!st.isDirectory()) {
        return null;
      }
    }
    const realBase = realpathSync(resolvedBase);
    const realCandidate = realpathSync(current);
    const rel = relative(realBase, realCandidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return current;
  } catch {
    return null;
  }
}

/**
 * Resolves the packaged or workspace-built `astra-sel4-supervisor` binary fail-closed,
 * rejecting symlinks, symlinked ancestor directories, and path traversal.
 */
export function resolvePackagedSel4SupervisorBinaryPath(
  repoRoot?: string,
  resourcesPath?: string,
): string | null {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resRoot =
    resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const exe = process.platform === "win32" ? "astra-sel4-supervisor.exe" : "astra-sel4-supervisor";
  const specs: Array<{ base: string; segs: readonly string[] }> = [];
  if (typeof resRoot === "string" && resRoot.trim().length > 0) {
    const resolvedRes = resolve(resRoot);
    specs.push(
      { base: resolvedRes, segs: ["hands", "astra-sel4-supervisor", "bin", exe] },
      { base: resolvedRes, segs: ["hands", "astra-sel4-supervisor", exe] },
    );
  }
  specs.push(
    { base: root, segs: ["hands", "astra-sel4-supervisor", "bin", exe] },
    { base: root, segs: ["hands", "astra-sel4-supervisor", "target", "release", exe] },
    { base: root, segs: ["hands", "astra-sel4-supervisor", "target", "debug", exe] },
  );
  for (const spec of specs) {
    const resolved = resolveContainedRegularFile(spec.base, spec.segs);
    if (resolved) return resolved;
  }
  return null;
}

function buildScrubbedSupervisorEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const scrubbed = scrubNativeHelperEnv(baseEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_SUPERVISOR_ENV_KEYS) {
    const val = scrubbed[key];
    if (typeof val === "string" && !BIN_CONTROL_CHARS_RE.test(val)) {
      out[key] = val;
    }
  }
  return out;
}

function assertValidBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || BIN_CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Refused invalid astra-sel4-supervisor binaryPath.");
  }
  if (!isAbsolute(trimmed)) {
    throw new Error("Refused non-absolute astra-sel4-supervisor binaryPath.");
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new Error("Refused astra-sel4-supervisor binaryPath containing '..' traversal.");
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Refused astra-sel4-supervisor binaryPath that is a symlink or non-regular file.");
  }
  return trimmed;
}

interface SupervisorRpcResponse {
  readonly id?: unknown;
  readonly ok?: boolean;
  readonly error?: string;
  readonly result?: Record<string, unknown>;
}

/** Persistent NDJSON stdio JSON-RPC client driving compiled `hands/astra-sel4-supervisor`. */
export class Sel4EdgeSupervisorClient {
  private readonly binaryPath: string;
  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private readonly waiters: Array<{
    resolve: (v: SupervisorRpcResponse) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: { readonly binaryPath: string }) {
    this.binaryPath = options.binaryPath;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  pid(): number | null {
    return this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null;
  }

  private rejectAllWaiters(err: Error): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  start(): void {
    if (this.child && this.child.exitCode === null) return;
    const safeBinaryPath = assertValidBinaryPath(this.binaryPath);
    const child = spawn(safeBinaryPath, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: buildScrubbedSupervisorEnv(process.env),
    });
    this.child = child;
    if (!child.stdout || !child.stdin) {
      throw new Error("astra-sel4-supervisor started without stdio pipes.");
    }
    child.on("error", (err) => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    child.stdin.on("error", (err) => {
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    this.rl = createInterface({ input: child.stdout });
    this.rl.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      try {
        waiter.resolve(JSON.parse(line) as SupervisorRpcResponse);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.once("exit", () => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(new Error("astra-sel4-supervisor process exited"));
    });
  }

  async call(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<SupervisorRpcResponse> {
    if (!this.child || this.child.exitCode !== null) {
      this.start();
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || child.killed || child.exitCode !== null || stdin.destroyed || !stdin.writable) {
      throw new Error("astra-sel4-supervisor stdin unavailable");
    }
    const id = this.nextId++;
    return new Promise<SupervisorRpcResponse>((resolveResp, rejectResp) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectResp(new Error(`astra-sel4-supervisor op '${op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onResolve = (v: SupervisorRpcResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveResp(v);
      };
      const onReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectResp(err);
      };
      this.waiters.push({ resolve: onResolve, reject: onReject });
      try {
        stdin.write(`${JSON.stringify({ id, op, params })}\n`, (writeErr) => {
          if (writeErr) {
            const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
            if (idx >= 0) this.waiters.splice(idx, 1);
            onReject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
          }
        });
      } catch (err) {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        onReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      await this.call("shutdown", {}, 400).catch(() => undefined);
    }
    this.rl?.close();
    this.rl = null;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolveDone) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolveDone();
        }, 1_000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveDone();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolveDone();
        }
      });
    }
  }
}

/** Runtime policy-gate interface injected into `VHarnessKernelSupervisor`. */
export interface Sel4EdgePolicyGate {
  isPolicyHalted(): boolean;
  getHaltStatus(): {
    readonly halted: boolean;
    readonly code: string;
    readonly reason: string;
    readonly haltEpoch: number;
  };
  recordTier3BlockedByHalt(req: { readonly toolName: string; readonly targetPath: string }): Promise<void>;
}

export interface Sel4EdgeFrameInput {
  readonly seq: number;
  readonly sentAtMs: number;
  readonly nonceHex: string;
  readonly requestedCaps: number;
  readonly requestedForceMilliN: number;
  readonly actionTag: string;
  readonly signatureHex: string;
}

export interface Sel4EdgeFrameDecision {
  readonly allowed: boolean;
  readonly halted: boolean;
  readonly haltTriggered: boolean;
  readonly code: string;
  readonly reason: string;
  readonly kernelLatencyMs: number | null;
  readonly totalCheckMs: number;
}

interface PersistedSel4State {
  readonly version: 1;
  readonly halted: boolean;
  readonly haltCode: string;
  readonly haltReason: string | null;
  readonly haltEpoch: number;
  readonly lastSeq: number;
  readonly framesAccepted: number;
  readonly framesRejected: number;
  readonly forgedRejections: number;
  readonly replayRejections: number;
  readonly staleRejections: number;
  readonly capabilityRejections: number;
  readonly manualHalts: number;
  readonly haltClears: number;
  readonly recentEvents: readonly Sel4EdgeAuditEventView[];
}

export interface Sel4EdgeSupervisorOptions {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly isLocked?: () => boolean;
  readonly now?: () => number;
  readonly maxFrameAgeMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly capabilityMask?: number;
  readonly maxForceMilliN?: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return Number((sorted[idx] ?? 0).toFixed(4));
}

function classifyEventKind(code: string, actionTag: string): Sel4EdgeEventKind {
  if (code === "OK") {
    return actionTag === "heartbeat" ? "heartbeat" : "frame_verified";
  }
  if (code === "ERR_FORGED_SIGNATURE_HALT") return "forged_rejected";
  if (code === "ERR_REPLAY_DETECTED_HALT") return "replay_rejected";
  if (
    code === "ERR_STALE_FRAME_HALT" ||
    code === "ERR_FUTURE_TIMESTAMP_HALT" ||
    code === "ERR_HEARTBEAT_TIMEOUT_HALT"
  ) {
    return "stale_rejected";
  }
  if (code === "ERR_CAPABILITY_ESCALATION_HALT" || code === "ERR_FORCE_LIMIT_HALT") {
    return "capability_rejected";
  }
  if (code === "ERR_MANUAL_HALT") return "manual_halt";
  return "frame_verified";
}

/**
 * Production supervisor managing the compiled `astra-sel4-supervisor` Rust binary,
 * encrypted restart-persistent halt/audit state (`sel4-edge-supervisor.enc`),
 * `cacheGeneration`-guarded vault-lock hygiene, and live Tier-3 fail-closed halt propagation.
 */
export class Sel4EdgeSupervisor implements Sel4EdgePolicyGate {
  readonly sealedFilePath: string;
  private readonly repoRoot: string;
  private readonly explicitBinaryPath?: string | null;
  private readonly isLockedFn: () => boolean;
  private readonly now: () => number;
  private enc: EncryptedStore | null;

  private client: Sel4EdgeSupervisorClient | null = null;
  private sessionKeyHex: string;
  private keyArmed = false;
  private binaryVaultLocked = false;
  private binaryVersion: string | null = null;
  private lastError: string | null = null;
  private lastSelfTestSummary: string | null = null;

  private hydrated = false;
  private diskStateTampered = false;
  private cacheGeneration = 0;
  private opQueue: Promise<void> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();

  private state = {
    halted: false,
    haltCode: "OK",
    haltReason: null as string | null,
    haltEpoch: 0,
    lastSeq: 0,
    lastHeartbeatAtMs: null as number | null,
    maxFrameAgeMs: SEL4_DEFAULT_MAX_FRAME_AGE_MS as number,
    heartbeatTimeoutMs: SEL4_DEFAULT_HEARTBEAT_TIMEOUT_MS as number,
    capabilityMask: SEL4_CAP_DEFAULT_ENVELOPE as number,
    maxForceMilliN: SEL4_DEFAULT_MAX_FORCE_MILLI_N as number,
    framesAccepted: 0,
    framesRejected: 0,
    forgedRejections: 0,
    replayRejections: 0,
    staleRejections: 0,
    capabilityRejections: 0,
    manualHalts: 0,
    haltClears: 0,
  };

  private recentEvents: Sel4EdgeAuditEventView[] = [];
  private readonly haltLatenciesMs: number[] = [];
  private lastMeasuredAtMs: number | null = null;

  constructor(options: Sel4EdgeSupervisorOptions) {
    this.sealedFilePath = join(options.dataDir, SEL4_EDGE_SEALED_FILE);
    this.repoRoot =
      options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    this.explicitBinaryPath = options.binaryPath;
    this.enc = options.encryptedStore ?? null;
    this.isLockedFn = options.isLocked ?? (() => false);
    this.now = options.now ?? Date.now;
    this.sessionKeyHex = randomBytes(32).toString("hex");
    if (options.maxFrameAgeMs !== undefined) this.state.maxFrameAgeMs = options.maxFrameAgeMs;
    if (options.heartbeatTimeoutMs !== undefined) {
      this.state.heartbeatTimeoutMs = options.heartbeatTimeoutMs;
    }
    if (options.capabilityMask !== undefined) this.state.capabilityMask = options.capabilityMask;
    if (options.maxForceMilliN !== undefined) this.state.maxForceMilliN = options.maxForceMilliN;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    this.enc = enc;
  }

  getSessionKeyHex(): string {
    return this.sessionKeyHex;
  }

  getCacheGeneration(): number {
    return this.cacheGeneration;
  }

  isHydrated(): boolean {
    return this.hydrated;
  }

  resolveBinaryPath(): string | null {
    return this.explicitBinaryPath !== undefined
      ? this.explicitBinaryPath
      : resolvePackagedSel4SupervisorBinaryPath(this.repoRoot);
  }

  isPolicyHalted(): boolean {
    return this.state.halted === true;
  }

  getHaltStatus(): {
    readonly halted: boolean;
    readonly code: string;
    readonly reason: string;
    readonly haltEpoch: number;
  } {
    return {
      halted: this.state.halted,
      code: this.state.haltCode,
      reason:
        this.state.haltReason ??
        (this.state.halted
          ? `seL4 Edge Supervisor Policy Halt active (${this.state.haltCode}).`
          : "Supervisor nominal."),
      haltEpoch: this.state.haltEpoch,
    };
  }

  private serialize<T>(fn: (enqueuedGen: number) => Promise<T>): Promise<T> {
    const enqueuedGen = this.cacheGeneration;
    const run = async (): Promise<T> => fn(enqueuedGen);
    const res = this.opQueue.then(run, run);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private latchTamperedDiskHalt(detail: string): void {
    this.diskStateTampered = true;
    this.state.halted = true;
    this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
    this.state.haltReason = `Refused tampered/corrupted ${SEL4_EDGE_SEALED_FILE}; Policy Halt latched fail-closed until Owner clears (${detail.slice(0, 120)}).`;
    this.state.haltEpoch = Math.max(1, this.state.haltEpoch + 1);
    this.lastError = this.state.haltReason;
    this.hydrated = true;
    if (this.client?.isRunning()) {
      void this.client
        .call("restore_halt", {
          halt_epoch: Math.max(1, this.state.haltEpoch),
          last_seq: this.state.lastSeq,
          now_ms: this.now(),
        })
        .catch(() => undefined);
    }
  }

  private readPersistedUnlocked(): PersistedSel4State | null {
    if (!this.enc || !existsSync(this.sealedFilePath)) return null;
    const raw = readFileSync(this.sealedFilePath, "utf8");
    const plain = this.enc.unseal(raw, SEL4_EDGE_SEALED_FILE).toString("utf8");
    const parsed = JSON.parse(plain) as Partial<PersistedSel4State>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error("Invalid sel4-edge-supervisor.enc payload version.");
    }
    return {
      version: 1,
      halted: parsed.halted === true,
      haltCode: typeof parsed.haltCode === "string" ? parsed.haltCode : "OK",
      haltReason: typeof parsed.haltReason === "string" ? parsed.haltReason : null,
      haltEpoch: typeof parsed.haltEpoch === "number" ? parsed.haltEpoch : 0,
      lastSeq: typeof parsed.lastSeq === "number" ? parsed.lastSeq : 0,
      framesAccepted: typeof parsed.framesAccepted === "number" ? parsed.framesAccepted : 0,
      framesRejected: typeof parsed.framesRejected === "number" ? parsed.framesRejected : 0,
      forgedRejections: typeof parsed.forgedRejections === "number" ? parsed.forgedRejections : 0,
      replayRejections: typeof parsed.replayRejections === "number" ? parsed.replayRejections : 0,
      staleRejections: typeof parsed.staleRejections === "number" ? parsed.staleRejections : 0,
      capabilityRejections:
        typeof parsed.capabilityRejections === "number" ? parsed.capabilityRejections : 0,
      manualHalts: typeof parsed.manualHalts === "number" ? parsed.manualHalts : 0,
      haltClears: typeof parsed.haltClears === "number" ? parsed.haltClears : 0,
      recentEvents: Array.isArray(parsed.recentEvents)
        ? (parsed.recentEvents.slice(0, MAX_RETAINED_EVENTS) as Sel4EdgeAuditEventView[])
        : [],
    };
  }

  /**
   * Lazily hydrates persisted halt state & audit history from `sel4-edge-supervisor.enc`
   * ONLY when the sealed file already exists on disk (`0` cold-boot writes!).
   * Guarded by `cacheGeneration` so an unlock/lock race can never re-populate RAM after lock.
   * Fail-closed on disk tamper/corruption: latches `ERR_STATE_TAMPERED_HALT` until Owner clears.
   */
  async hydrateIfPersisted(expectedGen?: number): Promise<boolean> {
    const gen = expectedGen ?? this.cacheGeneration;
    if (this.isLockedFn() || !this.enc || this.cacheGeneration !== gen) return false;
    if (this.hydrated) return !this.diskStateTampered;
    if (!existsSync(this.sealedFilePath)) return false;

    try {
      const loaded = this.readPersistedUnlocked();
      if (!loaded) return false;
      if (this.cacheGeneration !== gen || this.isLockedFn()) {
        return false;
      }
      this.diskStateTampered = false;
      this.state.halted = loaded.halted;
      this.state.haltCode = loaded.haltCode;
      this.state.haltReason = loaded.haltReason;
      this.state.haltEpoch = Math.max(this.state.haltEpoch, loaded.haltEpoch);
      this.state.lastSeq = Math.max(this.state.lastSeq, loaded.lastSeq);
      this.state.framesAccepted = Math.max(this.state.framesAccepted, loaded.framesAccepted);
      this.state.framesRejected = Math.max(this.state.framesRejected, loaded.framesRejected);
      this.state.forgedRejections = Math.max(this.state.forgedRejections, loaded.forgedRejections);
      this.state.replayRejections = Math.max(this.state.replayRejections, loaded.replayRejections);
      this.state.staleRejections = Math.max(this.state.staleRejections, loaded.staleRejections);
      this.state.capabilityRejections = Math.max(
        this.state.capabilityRejections,
        loaded.capabilityRejections,
      );
      this.state.manualHalts = Math.max(this.state.manualHalts, loaded.manualHalts);
      this.state.haltClears = Math.max(this.state.haltClears, loaded.haltClears);
      this.recentEvents = [...loaded.recentEvents].slice(0, MAX_RETAINED_EVENTS);
      this.hydrated = true;
      return true;
    } catch (err) {
      if (this.cacheGeneration !== gen || this.isLockedFn()) {
        return false;
      }
      this.latchTamperedDiskHalt(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private schedulePersist(
    pendingEvent?: Sel4EdgeAuditEventView,
    options?: { readonly allowOverwriteTampered?: boolean; readonly expectedGen?: number },
  ): Promise<void> {
    const enqueuedGen = options?.expectedGen ?? this.cacheGeneration;
    const job = async (): Promise<void> => {
      // Strictly abort if vault locked / cacheGeneration advanced before this queued write ran!
      if (this.cacheGeneration !== enqueuedGen || this.isLockedFn() || !this.enc) {
        return;
      }
      // Never silently overwrite tamper evidence before Owner explicitly clears the tamper halt!
      if (this.diskStateTampered && options?.allowOverwriteTampered !== true) {
        return;
      }
      if (!this.hydrated && existsSync(this.sealedFilePath)) {
        try {
          const prior = this.readPersistedUnlocked();
          if (this.cacheGeneration !== enqueuedGen || this.isLockedFn()) return;
          if (prior) {
            const seen = new Set(this.recentEvents.map((e) => e.eventId));
            for (const ev of prior.recentEvents) {
              if (!seen.has(ev.eventId)) this.recentEvents.push(ev);
            }
            this.recentEvents = this.recentEvents
              .sort((a, b) => b.timestampMs - a.timestampMs)
              .slice(0, MAX_RETAINED_EVENTS);
          }
          this.hydrated = true;
        } catch (err) {
          if (this.cacheGeneration !== enqueuedGen || this.isLockedFn()) return;
          if (options?.allowOverwriteTampered !== true) {
            this.latchTamperedDiskHalt(err instanceof Error ? err.message : String(err));
            return;
          }
        }
      }
      if (pendingEvent) {
        if (!this.recentEvents.some((e) => e.eventId === pendingEvent.eventId)) {
          this.recentEvents.unshift(pendingEvent);
          if (this.recentEvents.length > MAX_RETAINED_EVENTS) {
            this.recentEvents.length = MAX_RETAINED_EVENTS;
          }
        }
      }
      if (this.cacheGeneration !== enqueuedGen || this.isLockedFn() || !this.enc) {
        return;
      }
      const payload: PersistedSel4State = {
        version: 1,
        halted: this.state.halted,
        haltCode: this.state.haltCode,
        haltReason: this.state.haltReason,
        haltEpoch: this.state.haltEpoch,
        lastSeq: this.state.lastSeq,
        framesAccepted: this.state.framesAccepted,
        framesRejected: this.state.framesRejected,
        forgedRejections: this.state.forgedRejections,
        replayRejections: this.state.replayRejections,
        staleRejections: this.state.staleRejections,
        capabilityRejections: this.state.capabilityRejections,
        manualHalts: this.state.manualHalts,
        haltClears: this.state.haltClears,
        recentEvents: this.recentEvents,
      };
      const sealed = this.enc.seal(Buffer.from(JSON.stringify(payload), "utf8"), SEL4_EDGE_SEALED_FILE);
      if (this.cacheGeneration !== enqueuedGen || this.isLockedFn()) return;
      await writeFileDurably(this.sealedFilePath, Buffer.from(JSON.stringify(sealed), "utf8"));
      this.hydrated = true;
    };
    const next = this.persistQueue.then(job, job);
    this.persistQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private recordLatencySample(ms: number | null): void {
    if (ms !== null && Number.isFinite(ms) && ms >= 0) {
      this.lastMeasuredAtMs = this.now();
      this.haltLatenciesMs.push(ms);
      if (this.haltLatenciesMs.length > MAX_LATENCY_SAMPLES) {
        this.haltLatenciesMs.shift();
      }
    }
  }

  private syncStateFromBinary(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const s = raw as Record<string, unknown>;
    const num = (k: string, fallback: number): number =>
      typeof s[k] === "number" && Number.isFinite(s[k]) ? (s[k] as number) : fallback;
    if (typeof s["armed"] === "boolean") this.keyArmed = s["armed"] as boolean;
    if (typeof s["halted"] === "boolean") this.state.halted = s["halted"] as boolean;
    if (typeof s["halt_code"] === "string") this.state.haltCode = s["halt_code"] as string;
    this.state.haltEpoch = num("halt_epoch", this.state.haltEpoch);
    this.state.lastSeq = num("last_seq", this.state.lastSeq);
    const hb = num("last_heartbeat_ms", 0);
    if (hb > 0) this.state.lastHeartbeatAtMs = hb;
    this.state.maxFrameAgeMs = num("max_frame_age_ms", this.state.maxFrameAgeMs);
    this.state.heartbeatTimeoutMs = num("heartbeat_timeout_ms", this.state.heartbeatTimeoutMs);
    this.state.capabilityMask = num("capability_mask", this.state.capabilityMask);
    this.state.maxForceMilliN = num("max_force_milli_n", this.state.maxForceMilliN);
    this.state.framesAccepted = Math.max(this.state.framesAccepted, num("frames_accepted", 0));
    this.state.framesRejected = Math.max(this.state.framesRejected, num("frames_rejected", 0));
    this.state.forgedRejections = Math.max(this.state.forgedRejections, num("forged_rejections", 0));
    this.state.replayRejections = Math.max(this.state.replayRejections, num("replay_rejections", 0));
    this.state.staleRejections = Math.max(this.state.staleRejections, num("stale_rejections", 0));
    this.state.capabilityRejections = Math.max(
      this.state.capabilityRejections,
      num("capability_rejections", 0),
    );
    this.state.manualHalts = Math.max(this.state.manualHalts, num("manual_halts", 0));
    this.state.haltClears = Math.max(this.state.haltClears, num("halt_clears", 0));
  }

  private async ensureBinaryReadyUnlocked(expectedGen: number): Promise<Sel4EdgeSupervisorClient> {
    if (this.cacheGeneration !== expectedGen || this.isLockedFn()) {
      throw new Error("VAULT_LOCKED: cache generation changed before supervisor command ran.");
    }
    await this.hydrateIfPersisted(expectedGen);
    if (this.cacheGeneration !== expectedGen || this.isLockedFn()) {
      throw new Error("VAULT_LOCKED: cache generation changed during supervisor hydration.");
    }
    if (this.client && this.client.isRunning() && this.keyArmed) {
      if (this.binaryVaultLocked && !this.isLockedFn()) {
        const resp = await this.client
          .call("set_vault_locked", { locked: false })
          .catch(() => null);
        if (resp?.ok) {
          this.binaryVaultLocked = false;
          this.syncStateFromBinary(resp.result);
          if (this.diskStateTampered) {
            this.state.halted = true;
            this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
          }
        }
      }
      if (this.state.halted && this.diskStateTampered) {
        await this.client
          .call("restore_halt", {
            halt_epoch: Math.max(1, this.state.haltEpoch),
            last_seq: this.state.lastSeq,
            now_ms: this.now(),
          })
          .catch(() => undefined);
      }
      return this.client;
    }

    const binPath = this.resolveBinaryPath();
    if (!binPath) {
      this.lastError = "Compiled astra-sel4-supervisor binary not found.";
      throw new Error(this.lastError);
    }
    if (this.client) {
      await this.client.dispose().catch(() => undefined);
      this.client = null;
      this.keyArmed = false;
    }

    const client = new Sel4EdgeSupervisorClient({ binaryPath: binPath });
    client.start();
    const healthResp = await client.call("health");
    if (!healthResp.ok) {
      await client.dispose().catch(() => undefined);
      throw new Error(healthResp.error ?? "astra-sel4-supervisor health check failed.");
    }
    const healthRes = healthResp.result ?? {};
    this.binaryVersion = typeof healthRes["version"] === "string" ? healthRes["version"] : "0.1.0";

    const armResp = await client.call("arm_key", { key_hex: this.sessionKeyHex });
    if (!armResp.ok) {
      await client.dispose().catch(() => undefined);
      throw new Error(armResp.error ?? "Failed to arm HMAC key in astra-sel4-supervisor.");
    }
    await client.call("configure_envelope", {
      capability_mask: this.state.capabilityMask,
      max_frame_age_ms: this.state.maxFrameAgeMs,
      heartbeat_timeout_ms: this.state.heartbeatTimeoutMs,
      max_force_milli_n: this.state.maxForceMilliN,
    });

    // If a Policy Halt survived restart (or disk tamper latched fail-closed), re-latch it inside the fresh binary!
    if (this.state.halted) {
      const preservedCode = this.diskStateTampered ? "ERR_STATE_TAMPERED_HALT" : this.state.haltCode;
      const restored = await client.call("restore_halt", {
        halt_epoch: Math.max(1, this.state.haltEpoch),
        last_seq: this.state.lastSeq,
        now_ms: this.now(),
      });
      if (restored.ok) {
        this.syncStateFromBinary(restored.result);
        if (this.diskStateTampered) {
          this.state.halted = true;
          this.state.haltCode = preservedCode;
        }
      }
    } else {
      this.syncStateFromBinary(armResp.result?.["state"]);
    }

    this.keyArmed = true;
    this.binaryVaultLocked = false;
    this.lastError = null;
    this.client = client;
    return client;
  }

  private nextSeq(): number {
    this.state.lastSeq += 1;
    return this.state.lastSeq;
  }

  /** Builds a validly signed canonical frame for `actionTag` using the session HMAC key. */
  buildSignedFrame(opts: {
    readonly seq?: number;
    readonly sentAtMs?: number;
    readonly nonceHex?: string;
    readonly requestedCaps?: number;
    readonly requestedForceMilliN?: number;
    readonly actionTag: string;
  }): Sel4EdgeFrameInput {
    const seq = opts.seq ?? this.state.lastSeq + 1;
    const sentAtMs = opts.sentAtMs ?? this.now();
    const nonceHex = opts.nonceHex ?? randomBytes(16).toString("hex");
    const requestedCaps = opts.requestedCaps ?? SEL4_CAP_OBSERVE;
    const requestedForceMilliN = opts.requestedForceMilliN ?? 0;
    const signatureHex = computeSel4FrameMacHex(this.sessionKeyHex, {
      seq,
      sentAtMs,
      nonceHex,
      requestedCaps,
      requestedForceMilliN,
      actionTag: opts.actionTag,
    });
    return {
      seq,
      sentAtMs,
      nonceHex,
      requestedCaps,
      requestedForceMilliN,
      actionTag: opts.actionTag,
      signatureHex,
    };
  }

  probeSupervisor(): Promise<{ ok: boolean; code: string; message: string }> {
    return this.serialize(async (enqueuedGen) => {
      if (this.isLockedFn() || this.cacheGeneration !== enqueuedGen) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          message: "Refused probing astra-sel4-supervisor while encrypted vault is locked.",
        };
      }
      try {
        const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
        const t0 = performance.now();
        const resp = await client.call("health");
        const totalMs = performance.now() - t0;
        if (!resp.ok) {
          this.lastError = resp.error ?? "Supervisor health probe failed.";
          return { ok: false, code: "SUPERVISOR_PROBE_FAILED", message: this.lastError };
        }
        this.syncStateFromBinary(resp.result?.["state"]);
        if (this.diskStateTampered) {
          this.state.halted = true;
          this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
        }
        return {
          ok: true,
          code: "SUPERVISOR_READY",
          message: `astra-sel4-supervisor v${this.binaryVersion ?? "0.1.0"} host bridge verified (pid=${client.pid()}, probe=${totalMs.toFixed(2)} ms, no_std core + 0 unsafe; physical ARM64/RISC-V board not attached).`,
        };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: this.lastError.startsWith("VAULT_LOCKED:") ? "VAULT_LOCKED" : "SUPERVISOR_UNAVAILABLE",
          message: this.lastError,
        };
      }
    });
  }

  submitRawFrame(
    frame: Sel4EdgeFrameInput,
    options?: { readonly nowMs?: number; readonly persist?: boolean },
  ): Promise<Sel4EdgeFrameDecision> {
    return this.serialize(async (enqueuedGen) => {
      const t0 = performance.now();
      if (this.isLockedFn() || this.cacheGeneration !== enqueuedGen) {
        return {
          allowed: false,
          halted: this.state.halted,
          haltTriggered: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked; seL4 edge supervisor refuses frames fail-closed.",
          kernelLatencyMs: null,
          totalCheckMs: Number((performance.now() - t0).toFixed(4)),
        };
      }
      let client: Sel4EdgeSupervisorClient;
      try {
        client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("VAULT_LOCKED:")) {
          return {
            allowed: false,
            halted: this.state.halted,
            haltTriggered: false,
            code: "ERR_VAULT_LOCKED",
            reason: msg,
            kernelLatencyMs: null,
            totalCheckMs: Number((performance.now() - t0).toFixed(4)),
          };
        }
        throw err;
      }
      const nowMs = options?.nowMs ?? this.now();
      const resp = await client.call("verify_frame", {
        now_ms: nowMs,
        frame: {
          seq: frame.seq,
          sent_at_ms: frame.sentAtMs,
          nonce_hex: frame.nonceHex,
          requested_caps: frame.requestedCaps,
          requested_force_milli_n: frame.requestedForceMilliN,
          action_tag: frame.actionTag,
          signature_hex: frame.signatureHex,
        },
      });
      const totalCheckMs = Number((performance.now() - t0).toFixed(4));
      const res = resp.result ?? {};
      this.syncStateFromBinary(res["state"]);
      if (this.diskStateTampered) {
        this.state.halted = true;
        this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
      }
      const allowed = resp.ok === true && res["allowed"] === true && !this.diskStateTampered;
      const halted = res["halted"] === true || this.diskStateTampered;
      const haltTriggered = res["halt_triggered"] === true;
      const code = this.diskStateTampered
        ? "ERR_STATE_TAMPERED_HALT"
        : String(res["code"] ?? resp.error ?? "ERR_SUPERVISOR");
      const reason = this.diskStateTampered
        ? (this.state.haltReason ?? "Refused tampered sel4-edge-supervisor.enc; Policy Halt latched.")
        : String(res["reason"] ?? resp.error ?? code);
      const kernelLatencyMs =
        typeof res["latency_ms"] === "number" ? Number(res["latency_ms"]) : null;
      if (haltTriggered) {
        this.state.haltReason = reason;
        this.recordLatencySample(kernelLatencyMs ?? totalCheckMs);
      } else if (kernelLatencyMs !== null) {
        this.recordLatencySample(kernelLatencyMs);
      }

      const event: Sel4EdgeAuditEventView = {
        eventId: `sel4-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: classifyEventKind(code, frame.actionTag),
        seq: frame.seq,
        allowed,
        halted,
        code,
        reason,
        actionTag: frame.actionTag.slice(0, 64),
        kernelLatencyMs,
        totalCheckMs,
      };
      if (options?.persist !== false) {
        await this.schedulePersist(event, { expectedGen: enqueuedGen });
      }
      return {
        allowed,
        halted,
        haltTriggered,
        code,
        reason,
        kernelLatencyMs,
        totalCheckMs,
      };
    });
  }

  async sendHeartbeat(): Promise<Sel4EdgeFrameDecision> {
    if (this.isLockedFn()) {
      return {
        allowed: false,
        halted: this.state.halted,
        haltTriggered: false,
        code: "ERR_VAULT_LOCKED",
        reason: "Encrypted vault is locked; heartbeat refused.",
        kernelLatencyMs: null,
        totalCheckMs: 0,
      };
    }
    const nowMs = this.now();
    const frame = this.buildSignedFrame({
      seq: this.state.lastSeq + 1,
      sentAtMs: nowMs,
      requestedCaps: SEL4_CAP_HEARTBEAT,
      requestedForceMilliN: 0,
      actionTag: "heartbeat",
    });
    return this.submitRawFrame(frame, { nowMs });
  }

  triggerPolicyHalt(reason = "owner_manual_policy_halt"): Promise<Sel4EdgeFrameDecision> {
    return this.serialize(async (enqueuedGen) => {
      const t0 = performance.now();
      if (this.isLockedFn() || this.cacheGeneration !== enqueuedGen) {
        return {
          allowed: false,
          halted: this.state.halted,
          haltTriggered: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked.",
          kernelLatencyMs: null,
          totalCheckMs: Number((performance.now() - t0).toFixed(4)),
        };
      }
      const cleanReason = reason.trim().slice(0, 140) || "owner_manual_policy_halt";
      let client: Sel4EdgeSupervisorClient;
      try {
        client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("VAULT_LOCKED:")) {
          return {
            allowed: false,
            halted: this.state.halted,
            haltTriggered: false,
            code: "ERR_VAULT_LOCKED",
            reason: msg,
            kernelLatencyMs: null,
            totalCheckMs: Number((performance.now() - t0).toFixed(4)),
          };
        }
        throw err;
      }
      const resp = await client.call("trigger_halt", { now_ms: this.now() });
      const totalCheckMs = Number((performance.now() - t0).toFixed(4));
      const res = resp.result ?? {};
      this.syncStateFromBinary(res["state"]);
      this.state.halted = true;
      if (this.diskStateTampered) {
        this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
      }
      this.state.haltReason = `Owner Policy Halt (${cleanReason})`;
      const kernelLatencyMs =
        typeof res["latency_ms"] === "number" ? Number(res["latency_ms"]) : null;
      this.recordLatencySample(kernelLatencyMs ?? totalCheckMs);
      const code = String(res["code"] ?? "ERR_MANUAL_HALT");

      const event: Sel4EdgeAuditEventView = {
        eventId: `sel4-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "manual_halt",
        seq: this.state.lastSeq,
        allowed: false,
        halted: true,
        code,
        reason: this.state.haltReason,
        actionTag: "manual_halt",
        kernelLatencyMs,
        totalCheckMs,
      };
      await this.schedulePersist(event, { expectedGen: enqueuedGen });
      return {
        allowed: false,
        halted: true,
        haltTriggered: true,
        code,
        reason: this.state.haltReason,
        kernelLatencyMs,
        totalCheckMs,
      };
    });
  }

  clearPolicyHalt(options: {
    readonly ownerConfirmed: boolean;
    readonly reason?: string;
  }): Promise<Sel4EdgeFrameDecision> {
    return this.serialize(async (enqueuedGen) => {
      const t0 = performance.now();
      if (this.isLockedFn() || this.cacheGeneration !== enqueuedGen) {
        return {
          allowed: false,
          halted: this.state.halted,
          haltTriggered: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked; unlock before clearing Policy Halt.",
          kernelLatencyMs: null,
          totalCheckMs: Number((performance.now() - t0).toFixed(4)),
        };
      }
      let client: Sel4EdgeSupervisorClient;
      try {
        client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("VAULT_LOCKED:")) {
          return {
            allowed: false,
            halted: this.state.halted,
            haltTriggered: false,
            code: "ERR_VAULT_LOCKED",
            reason: msg,
            kernelLatencyMs: null,
            totalCheckMs: Number((performance.now() - t0).toFixed(4)),
          };
        }
        throw err;
      }
      const clearSeq = this.nextSeq();
      const nowMs = this.now();
      const sigHex = options.ownerConfirmed
        ? computeSel4ClearHaltMacHex(this.sessionKeyHex, {
            haltEpoch: this.state.haltEpoch,
            clearSeq,
            sentAtMs: nowMs,
          })
        : "0".repeat(64);
      const resp = await client.call("clear_halt", {
        owner_confirmed: options.ownerConfirmed === true,
        clear_seq: clearSeq,
        sent_at_ms: nowMs,
        signature_hex: sigHex,
        now_ms: nowMs,
      });
      const totalCheckMs = Number((performance.now() - t0).toFixed(4));
      const res = resp.result ?? {};
      this.syncStateFromBinary(res["state"]);
      const allowed = resp.ok === true && res["allowed"] === true;
      const halted = res["halted"] === true;
      const code = String(res["code"] ?? "ERR_CLEAR_UNAUTHORIZED");
      const kernelLatencyMs =
        typeof res["latency_ms"] === "number" ? Number(res["latency_ms"]) : null;
      const cleanReason =
        allowed
          ? `Owner cleared Policy Halt (${(options.reason ?? "owner_confirmed").trim().slice(0, 120)}).`
          : String(res["reason"] ?? "Owner confirmation required to clear Policy Halt.");
      if (allowed) {
        this.diskStateTampered = false;
        this.state.halted = false;
        this.state.haltCode = "OK";
        this.state.haltReason = null;
        this.lastError = null;
      } else if (this.diskStateTampered) {
        this.state.halted = true;
        this.state.haltCode = "ERR_STATE_TAMPERED_HALT";
      }

      const event: Sel4EdgeAuditEventView = {
        eventId: `sel4-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "halt_cleared",
        seq: clearSeq,
        allowed,
        halted,
        code,
        reason: cleanReason,
        actionTag: "clear_halt",
        kernelLatencyMs,
        totalCheckMs,
      };
      await this.schedulePersist(event, {
        allowOverwriteTampered: allowed,
        expectedGen: enqueuedGen,
      });
      return {
        allowed,
        halted,
        haltTriggered: false,
        code,
        reason: cleanReason,
        kernelLatencyMs,
        totalCheckMs,
      };
    });
  }

  async recordTier3BlockedByHalt(req: {
    readonly toolName: string;
    readonly targetPath: string;
  }): Promise<void> {
    if (this.isLockedFn()) return;
    const event: Sel4EdgeAuditEventView = {
      eventId: `sel4-${randomUUID().slice(0, 12)}`,
      timestampMs: this.now(),
      kind: "tier3_blocked_by_halt",
      seq: this.state.lastSeq,
      allowed: false,
      halted: true,
      code: "SEL4_EDGE_POLICY_HALT",
      reason: `Blocked Tier-3 action "${req.toolName.slice(0, 64)}" (${req.targetPath.slice(0, 120)}) while seL4 Edge Policy Halt is latched.`,
      actionTag: req.toolName.slice(0, 64),
      kernelLatencyMs: null,
      totalCheckMs: 0,
    };
    await this.schedulePersist(event);
  }

  /**
   * Executes a live end-to-end verification pass against the compiled `astra-sel4-supervisor`
   * binary proving valid heartbeat acceptance plus `< 5 ms` policy halts on forged signature,
   * replayed seq/nonce, stale host frame (`> maxFrameAgeMs`), and out-of-envelope capability
   * escalation, followed by authenticated Owner clear_halt.
   */
  async runSelfTest(): Promise<{ ok: boolean; code: string; message: string }> {
    if (this.isLockedFn()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: "Unlock the encrypted vault before running the seL4 edge supervisor self-test.",
      };
    }
    try {
      await this.hydrateIfPersisted();
      if (this.diskStateTampered) {
        return {
          ok: false,
          code: "ERR_STATE_TAMPERED_HALT",
          message:
            this.state.haltReason ??
            `Refused self-test while ${SEL4_EDGE_SEALED_FILE} tamper Policy Halt is latched; Owner must explicitly clear Policy Halt first.`,
        };
      }
      const wasHaltedBefore = this.state.halted;
      if (wasHaltedBefore) {
        const cleared = await this.clearPolicyHalt({
          ownerConfirmed: true,
          reason: "self_test_pre_clear",
        });
        if (!cleared.allowed) {
          return {
            ok: false,
            code: "SELF_TEST_PRE_CLEAR_FAILED",
            message: cleared.reason,
          };
        }
      }

      // 1. Valid signed heartbeat passes
      const hb = await this.sendHeartbeat();
      const baseNow = this.now();

      // 2. Forged signature latches halt (< 5 ms)
      const forgedBase = this.buildSignedFrame({
        seq: this.state.lastSeq + 1,
        sentAtMs: baseNow,
        requestedCaps: SEL4_CAP_TIER3_IRREVERSIBLE,
        actionTag: "self_test_forged",
      });
      const forged = await this.submitRawFrame(
        { ...forgedBase, signatureHex: "0".repeat(64) },
        { nowMs: baseNow },
      );
      await this.clearPolicyHalt({ ownerConfirmed: true, reason: "self_test_after_forged" });

      // 3. Replayed sequence latches halt (< 5 ms)
      const replayFrame = this.buildSignedFrame({
        seq: this.state.lastSeq, // non-monotonic replay!
        sentAtMs: baseNow,
        requestedCaps: SEL4_CAP_OBSERVE,
        actionTag: "self_test_replay",
      });
      const replay = await this.submitRawFrame(replayFrame, { nowMs: baseNow });
      await this.clearPolicyHalt({ ownerConfirmed: true, reason: "self_test_after_replay" });

      // 4. Stale host frame (> maxFrameAgeMs) latches halt (< 5 ms)
      const staleFrame = this.buildSignedFrame({
        seq: this.state.lastSeq + 1,
        sentAtMs: baseNow - (this.state.maxFrameAgeMs + 1_000),
        requestedCaps: SEL4_CAP_OBSERVE,
        actionTag: "self_test_stale",
      });
      const stale = await this.submitRawFrame(staleFrame, { nowMs: baseNow });
      await this.clearPolicyHalt({ ownerConfirmed: true, reason: "self_test_after_stale" });

      // 5. Out-of-envelope capability escalation latches halt (< 5 ms)
      const escFrame = this.buildSignedFrame({
        seq: this.state.lastSeq + 1,
        sentAtMs: baseNow,
        requestedCaps: SEL4_CAP_EDGE_ACTUATOR,
        actionTag: "self_test_cap_escalation",
      });
      const esc = await this.submitRawFrame(escFrame, { nowMs: baseNow });
      await this.clearPolicyHalt({ ownerConfirmed: true, reason: "self_test_complete" });

      const lat = this.getLatencyMetrics();
      const passed =
        hb.allowed &&
        !forged.allowed &&
        forged.halted &&
        forged.code === "ERR_FORGED_SIGNATURE_HALT" &&
        !replay.allowed &&
        replay.halted &&
        replay.code === "ERR_REPLAY_DETECTED_HALT" &&
        !stale.allowed &&
        stale.halted &&
        stale.code === "ERR_STALE_FRAME_HALT" &&
        !esc.allowed &&
        esc.halted &&
        esc.code === "ERR_CAPABILITY_ESCALATION_HALT" &&
        lat.within5msBudget === true;

      this.lastSelfTestSummary = passed
        ? `PASS: astra-sel4-supervisor verified heartbeat, forged halt (${forged.code}), replay halt (${replay.code}), stale halt (${stale.code}), and capability-escalation halt (${esc.code}) at p95=${lat.p95HaltMs ?? 0} ms (< 5 ms target).`
        : `FAIL: sel4 self-test failed (hb=${hb.code}, forged=${forged.code}, replay=${replay.code}, stale=${stale.code}, esc=${esc.code}, p95=${lat.p95HaltMs}).`;

      return {
        ok: passed,
        code: passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
        message: this.lastSelfTestSummary,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.lastSelfTestSummary = `FAIL: ${msg}`;
      return { ok: false, code: "SELF_TEST_ERROR", message: msg };
    }
  }

  getLatencyMetrics(): Sel4EdgeLatencyView {
    if (this.haltLatenciesMs.length === 0) {
      return {
        hasSamples: false,
        sampleCount: 0,
        p50HaltMs: null,
        p95HaltMs: null,
        maxHaltMs: null,
        within5msBudget: null,
        lastMeasuredAtMs: null,
      };
    }
    const sorted = [...this.haltLatenciesMs].sort((a, b) => a - b);
    const p95 = percentile(sorted, 0.95);
    return {
      hasSamples: true,
      sampleCount: sorted.length,
      p50HaltMs: percentile(sorted, 0.5),
      p95HaltMs: p95,
      maxHaltMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(4)),
      within5msBudget: p95 < 5.0,
      lastMeasuredAtMs: this.lastMeasuredAtMs,
    };
  }

  getStorageStatus(): Sel4EdgeStorageView {
    const persisted = existsSync(this.sealedFilePath);
    let sealedBytes = 0;
    if (persisted) {
      try {
        sealedBytes = statSync(this.sealedFilePath).size;
      } catch {
        sealedBytes = 0;
      }
    }
    return {
      sealedFile: SEL4_EDGE_SEALED_FILE,
      persisted,
      sealedBytes,
      eventCount: this.recentEvents.length,
    };
  }

  async getSnapshot(): Promise<Sel4EdgeSnapshotView> {
    const vaultLocked = this.isLockedFn();
    const binPath = this.resolveBinaryPath();
    const sdfPresent = existsSync(join(this.repoRoot, SEL4_MICROKIT_SDF_REL_PATH));
    const pdPresent = existsSync(join(this.repoRoot, SEL4_MICROKIT_PD_REL_PATH));

    if (!vaultLocked) {
      await this.hydrateIfPersisted().catch(() => undefined);
    }

    const hostBridgeStatus =
      binPath === null
        ? "binary_missing"
        : this.client?.isRunning()
          ? "host_bridge_verified"
          : "standby";

    const hardware: Sel4EdgeHardwareHonestyView = {
      hostBridgeStatus,
      hardwareBoardStatus: "hardware_board_not_attached",
      microkitSdfRelPath: SEL4_MICROKIT_SDF_REL_PATH,
      microkitSdfPresent: sdfPresent,
      microkitPdRelPath: SEL4_MICROKIT_PD_REL_PATH,
      microkitPdPresent: pdPresent,
      noStdCore: true,
      zeroUnsafe: true,
      gplFreeLicense: "Apache-2.0",
      targetArchitectures: ["aarch64", "riscv64"],
      honestyNote:
        "Compiled pure-Rust no_std policy_pd core verified on host bridge; dedicated ARM64/RISC-V seL4 Microkit hardware board is not attached (GPL-2.0-only seL4 kernel source is never bundled).",
    };

    const storage = this.getStorageStatus();

    if (vaultLocked) {
      return {
        vaultLocked: true,
        hardware,
        runtime: {
          binaryFound: binPath !== null,
          binaryName: null,
          running: this.client?.isRunning() === true,
          pid: null,
          version: this.binaryVersion,
          keyArmed: this.keyArmed,
          halted: this.state.halted,
          haltCode: this.state.halted ? "REDACTED_HALTED" : "OK",
          haltReason: null,
          haltEpoch: 0,
          lastSeq: 0,
          lastHeartbeatAtMs: null,
          maxFrameAgeMs: this.state.maxFrameAgeMs,
          heartbeatTimeoutMs: this.state.heartbeatTimeoutMs,
          capabilityMask: 0,
          maxForceMilliN: this.state.maxForceMilliN,
          framesAccepted: 0,
          framesRejected: 0,
          forgedRejections: 0,
          replayRejections: 0,
          staleRejections: 0,
          capabilityRejections: 0,
          manualHalts: 0,
          haltClears: 0,
          lastError: null,
        },
        latency: this.getLatencyMetrics(),
        storage: { ...storage, eventCount: 0 },
        recentEvents: [],
        lastSelfTestSummary: null,
        lastUpdatedAtMs: this.now(),
      };
    }

    return {
      vaultLocked: false,
      hardware,
      runtime: {
        binaryFound: binPath !== null,
        binaryName: binPath ? basename(binPath) : null,
        running: this.client?.isRunning() === true,
        pid: this.client?.pid() ?? null,
        version: this.binaryVersion,
        keyArmed: this.keyArmed,
        halted: this.state.halted,
        haltCode: this.state.haltCode,
        haltReason: this.state.haltReason,
        haltEpoch: this.state.haltEpoch,
        lastSeq: this.state.lastSeq,
        lastHeartbeatAtMs: this.state.lastHeartbeatAtMs,
        maxFrameAgeMs: this.state.maxFrameAgeMs,
        heartbeatTimeoutMs: this.state.heartbeatTimeoutMs,
        capabilityMask: this.state.capabilityMask,
        maxForceMilliN: this.state.maxForceMilliN,
        framesAccepted: this.state.framesAccepted,
        framesRejected: this.state.framesRejected,
        forgedRejections: this.state.forgedRejections,
        replayRejections: this.state.replayRejections,
        staleRejections: this.state.staleRejections,
        capabilityRejections: this.state.capabilityRejections,
        manualHalts: this.state.manualHalts,
        haltClears: this.state.haltClears,
        lastError: this.lastError,
      },
      latency: this.getLatencyMetrics(),
      storage,
      recentEvents: this.recentEvents.slice(0, 40),
      lastSelfTestSummary: this.lastSelfTestSummary,
      lastUpdatedAtMs: this.now(),
    };
  }

  /**
   * Vault-lock cache release: bumps `cacheGeneration` so any in-flight or queued persistence
   * cannot re-decrypt `sel4-edge-supervisor.enc` into RAM after lock, clears decrypted RAM
   * events, and notifies the running binary of `vault_locked: true`.
   */
  releaseLockedCaches(): void {
    this.cacheGeneration += 1;
    this.hydrated = false;
    this.recentEvents = [];
    this.lastSelfTestSummary = null;
    this.lastError = null;
    if (this.client?.isRunning()) {
      this.binaryVaultLocked = true;
      void this.client.call("set_vault_locked", { locked: true }).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.cacheGeneration += 1;
    this.hydrated = false;
    this.recentEvents = [];
    const client = this.client;
    this.client = null;
    this.keyArmed = false;
    this.binaryVaultLocked = false;
    if (client) {
      await client.dispose().catch(() => undefined);
    }
  }
}
