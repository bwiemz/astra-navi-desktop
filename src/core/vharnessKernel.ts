import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  VHarnessCTraceTagView,
  VHarnessFormalAttestationView,
  VHarnessLatencyMetricsView,
  VHarnessSnapshotView,
  VHarnessTicketAuditEntryView,
} from "../shared/v90VharnessIpc.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { scrubNativeHelperEnv } from "./platform/nativeSubstrate.ts";
import {
  buildDefaultCTraceTag,
  IMMUTABLE_SPEC_BLOCK_REASON,
  IMMUTABLE_TAP_SPEC_REL_PATH,
  IMMUTABLE_TAP_SPEC_SHA256,
  isImmutableFormalSpecPath,
  TapProofTicketIssuer,
  verifyImmutableTapSpecOnDisk,
  VHarnessAuditStore,
  type TapActionTier,
  type TapProofTicket,
} from "./tapProofTickets.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 1 — Native Verus-Verified `astra-vharness-kernel`
 * Process Client, Causal Supervisor & `TAP` Proof Ticket Gate (`src/core/vharnessKernel.ts`).
 *
 * Security & Reliability Invariants:
 * 1. **Real Compiled Microkernel:** Drives the compiled native Rust `astra-vharness-kernel`
 *    binary over newline-delimited JSON-RPC stdin/stdout (zero shell interpolation, scrubbed
 *    child environment, per-session 256-bit HMAC key passed over private stdin, zero orphans).
 * 2. **Fail-Closed Binary Containment:** Rejects symlinks, symlinked ancestor directories,
 *    and path traversal when resolving `astra-vharness-kernel(.exe)`.
 * 3. **Zero Cold-Boot Writes & Truthful Telemetry:** Never spawns the binary or writes
 *    `vharness-audit.enc` on cold daemon boot; reports `hasSamples: false` and `null` p50/p95
 *    latencies until real microkernel checks run.
 */

// eslint-disable-next-line no-control-regex
const BIN_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const SAFE_KERNEL_ENV_KEYS = [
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

export const VHARNESS_ATTESTATION_REL_PATH =
  "formal/attestations/vharness-kernel-formal-attestation.json" as const;

function resolveContainedRegularFile(baseDir: string, segs: readonly string[]): string | null {
  try {
    const resolvedBase = resolve(baseDir);
    if (!existsSync(resolvedBase)) return null;
    const baseSt = lstatSync(resolvedBase);
    if (!baseSt.isDirectory()) return null;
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
 * Resolves the packaged or workspace-built `astra-vharness-kernel` binary, rejecting
 * symlinks, symlinked ancestor directories, and path traversal fail-closed.
 */
export function resolvePackagedVHarnessBinaryPath(
  repoRoot?: string,
  resourcesPath?: string,
): string | null {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resRoot =
    resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const exe = process.platform === "win32" ? "astra-vharness-kernel.exe" : "astra-vharness-kernel";
  const specs: Array<{ base: string; segs: readonly string[] }> = [];
  if (typeof resRoot === "string" && resRoot.trim().length > 0) {
    const resolvedRes = resolve(resRoot);
    specs.push(
      { base: resolvedRes, segs: ["hands", "astra-vharness-kernel", "bin", exe] },
      { base: resolvedRes, segs: ["hands", "astra-vharness-kernel", exe] },
    );
  }
  specs.push(
    { base: root, segs: ["hands", "astra-vharness-kernel", "bin", exe] },
    { base: root, segs: ["hands", "astra-vharness-kernel", "target", "release", exe] },
    { base: root, segs: ["hands", "astra-vharness-kernel", "target", "debug", exe] },
  );
  for (const spec of specs) {
    const resolved = resolveContainedRegularFile(spec.base, spec.segs);
    if (resolved) return resolved;
  }
  return null;
}

export function buildScrubbedVHarnessEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const scrubbed = scrubNativeHelperEnv(baseEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_KERNEL_ENV_KEYS) {
    const val = scrubbed[key];
    if (typeof val === "string" && !BIN_CONTROL_CHARS_RE.test(val)) {
      out[key] = val;
    }
  }
  return out;
}

export function assertValidVHarnessBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || BIN_CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Refused invalid astra-vharness-kernel binaryPath (empty or control chars).");
  }
  if (!isAbsolute(trimmed)) {
    throw new Error("Refused non-absolute astra-vharness-kernel binaryPath.");
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new Error("Refused astra-vharness-kernel binaryPath containing '..' traversal.");
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(trimmed);
  } catch {
    throw new Error(`astra-vharness-kernel binary not found: ${trimmed}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Refused astra-vharness-kernel binaryPath that is a symlink or non-regular file.");
  }
  return trimmed;
}

interface KernelRpcResponse {
  readonly id?: unknown;
  readonly ok?: boolean;
  readonly error?: string;
  readonly result?: Record<string, unknown>;
}

/**
 * Persistent NDJSON stdio JSON-RPC client driving `hands/astra-vharness-kernel`.
 */
export class VHarnessKernelClient {
  private readonly binaryPath: string;
  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private readonly waiters: Array<{
    resolve: (v: KernelRpcResponse) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: { binaryPath: string }) {
    this.binaryPath = options.binaryPath;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  pid(): number | null {
    return this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null;
  }

  resolvedBinaryPath(): string {
    return this.binaryPath;
  }

  private rejectAllWaiters(err: Error): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  start(): void {
    if (this.child && this.child.exitCode === null) return;
    const safeBinaryPath = assertValidVHarnessBinaryPath(this.binaryPath);
    const env = buildScrubbedVHarnessEnv(process.env);
    const child = spawn(safeBinaryPath, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env,
    });
    this.child = child;
    if (!child.stdout || !child.stdin) {
      throw new Error("astra-vharness-kernel child process started without stdio pipes.");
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
        waiter.resolve(JSON.parse(line) as KernelRpcResponse);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.once("exit", () => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(new Error("astra-vharness-kernel process exited"));
    });
  }

  async call(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<KernelRpcResponse> {
    if (!this.child || this.child.exitCode !== null) {
      this.start();
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || child.killed || child.exitCode !== null || stdin.destroyed || !stdin.writable) {
      throw new Error("astra-vharness-kernel stdin unavailable");
    }
    const id = this.nextId++;
    return new Promise<KernelRpcResponse>((resolveResp, rejectResp) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectResp(new Error(`astra-vharness-kernel op '${op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onResolve = (v: KernelRpcResponse): void => {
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
      // Request clean EOF shutdown before SIGTERM/SIGKILL fallback so zero orphans remain.
      await this.call("shutdown", {}, 400).catch(() => undefined);
    }
    this.rl?.close();
    this.rl = null;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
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

export interface VHarnessTurnHandle {
  readonly epoch: number;
  readonly turnId: number;
  readonly nextCallbackSeq: () => number;
}

export interface VHarnessCallbackCheckResult {
  readonly allowed: boolean;
  readonly code: string;
  readonly reason: string;
  readonly kernelLatencyMs: number | null;
}

export interface VHarnessTicketGateDecision {
  readonly allowed: boolean;
  readonly code: string;
  readonly reason: string;
  readonly ticket: TapProofTicket | null;
  readonly kernelLatencyMs: number | null;
  readonly totalCheckMs: number;
}

/**
 * Runtime interface injected into `Brain`, `ToolHost`, and `DurableHtnEngine` so every
 * live Tier-3 irreversible action and cancelled-turn callback is checked by the real
 * Verus-verified `astra-vharness-kernel` binary.
 */
export interface TapProofTicketGate {
  beginTurn(source?: string): Promise<VHarnessTurnHandle>;
  cancelTurn(
    reason?: string,
    options?: { readonly spawnIfStopped?: boolean },
  ): Promise<{ cancelled: boolean; cancelledEpoch: number }>;
  finishTurn(handle: Pick<VHarnessTurnHandle, "epoch" | "turnId">): Promise<void>;
  isTurnCancelled(epoch: number): boolean;
  checkToolCallback(req: {
    readonly epoch: number;
    readonly turnId: number;
    readonly callbackSeq: number;
    readonly toolName: string;
  }): Promise<VHarnessCallbackCheckResult>;
  authorizeTier3Action(req: {
    readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
    readonly epoch?: number;
    readonly turnId?: number;
    readonly toolName: string;
    readonly targetPath: string;
    readonly baseDir?: string;
    readonly actionInput?: unknown;
    readonly tier?: TapActionTier;
    readonly ownerApproved: boolean;
    readonly ctrace?: Partial<VHarnessCTraceTagView>;
    readonly nowMs?: number;
    readonly ttlMs?: number;
  }): Promise<VHarnessTicketGateDecision>;
  verifyRawTicket(
    ticket: TapProofTicket,
    options?: {
      readonly source?: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
      readonly nowMs?: number;
    },
  ): Promise<VHarnessTicketGateDecision>;
  recordImmutableSpecAttempt(req: {
    readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
    readonly toolName: string;
    readonly targetPath: string;
  }): Promise<void>;
}

export interface VHarnessSel4EdgeGateView {
  isPolicyHalted(): boolean;
  getHaltStatus(): {
    readonly halted: boolean;
    readonly code: string;
    readonly reason: string;
    readonly haltEpoch: number;
  };
  recordTier3BlockedByHalt?(req: { readonly toolName: string; readonly targetPath: string }): Promise<void>;
}

export interface VHarnessSupervisorOptions {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly isLocked?: () => boolean;
  readonly now?: () => number;
  readonly getSel4EdgeGate?: () => VHarnessSel4EdgeGateView | null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return Number((sorted[idx] ?? 0).toFixed(4));
}

function readCommittedFormalAttestation(repoRoot: string): {
  verusVersion: string | null;
  verusVerifiedItems: number;
  verusErrors: number;
  zeroAdmitAssume: boolean;
  kaniHarnessCount: number;
  kernelCoreSha256Prefix: string | null;
  attestationCommitmentPrefix: string | null;
} {
  const abs = join(repoRoot, VHARNESS_ATTESTATION_REL_PATH);
  if (!existsSync(abs)) {
    return {
      verusVersion: null,
      verusVerifiedItems: 0,
      verusErrors: 0,
      zeroAdmitAssume: true,
      kaniHarnessCount: 0,
      kernelCoreSha256Prefix: null,
      attestationCommitmentPrefix: null,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
    const verus = (raw["verus"] ?? {}) as Record<string, unknown>;
    const kani = (raw["kani"] ?? {}) as Record<string, unknown>;
    const coreSha = typeof verus["kernelCoreSha256"] === "string" ? verus["kernelCoreSha256"] : null;
    const commitSha =
      typeof raw["proofCommitmentSha256"] === "string" ? raw["proofCommitmentSha256"] : null;
    return {
      verusVersion: typeof verus["version"] === "string" ? verus["version"] : null,
      verusVerifiedItems:
        typeof verus["verifiedItems"] === "number" ? verus["verifiedItems"] : 0,
      verusErrors: typeof verus["errors"] === "number" ? verus["errors"] : 0,
      zeroAdmitAssume: verus["zeroAdmitAssume"] !== false,
      kaniHarnessCount:
        typeof kani["harnessCount"] === "number" ? kani["harnessCount"] : 0,
      kernelCoreSha256Prefix: coreSha ? coreSha.slice(0, 16) : null,
      attestationCommitmentPrefix: commitSha ? commitSha.slice(0, 16) : null,
    };
  } catch {
    return {
      verusVersion: null,
      verusVerifiedItems: 0,
      verusErrors: 0,
      zeroAdmitAssume: true,
      kaniHarnessCount: 0,
      kernelCoreSha256Prefix: null,
      attestationCommitmentPrefix: null,
    };
  }
}

/**
 * Production supervisor for the Verus-verified `astra-vharness-kernel` binary & `TAP` proof gate.
 */
export class VHarnessKernelSupervisor implements TapProofTicketGate {
  private readonly repoRoot: string;
  private readonly explicitBinaryPath?: string | null;
  private readonly isLockedFn: () => boolean;
  private readonly now: () => number;
  private getSel4EdgeGate?: () => VHarnessSel4EdgeGateView | null;
  private readonly issuer: TapProofTicketIssuer;
  private readonly auditStore: VHarnessAuditStore;

  private client: VHarnessKernelClient | null = null;
  private signingKeyArmed = false;
  private kernelVaultLocked = false;
  private kernelVersion: string | null = null;
  private lastError: string | null = null;
  private lastSelfTestSummary: string | null = null;

  private state = {
    epoch: 0,
    activeTurnId: 0,
    cancelledEpoch: 0,
    turnActive: false,
    turnCancelled: false,
    noncesConsumed: 0,
    cancelRejections: 0,
    staleCallbackRejections: 0,
    ticketVerificationsOk: 0,
    ticketRejections: 0,
  };

  private readonly kernelLatenciesMs: number[] = [];
  private readonly totalCheckLatenciesMs: number[] = [];
  private lastMeasuredAtMs: number | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: VHarnessSupervisorOptions) {
    this.repoRoot =
      options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    this.explicitBinaryPath = options.binaryPath;
    this.isLockedFn = options.isLocked ?? (() => false);
    this.now = options.now ?? Date.now;
    this.getSel4EdgeGate = options.getSel4EdgeGate;
    this.issuer = new TapProofTicketIssuer({ now: this.now });
    this.auditStore = new VHarnessAuditStore({
      dataDir: options.dataDir,
      encryptedStore: options.encryptedStore ?? null,
    });
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    this.auditStore.setEncryptedStore(enc);
  }

  /** Connects the live v9.2 `Sel4EdgeSupervisor` halt gate to Tier-3 authorization. */
  setSel4EdgeGate(getter: (() => VHarnessSel4EdgeGateView | null) | undefined): void {
    this.getSel4EdgeGate = getter;
  }

  getIssuer(): TapProofTicketIssuer {
    return this.issuer;
  }

  getAuditStore(): VHarnessAuditStore {
    return this.auditStore;
  }

  resolveBinaryPath(): string | null {
    return this.explicitBinaryPath !== undefined
      ? this.explicitBinaryPath
      : resolvePackagedVHarnessBinaryPath(this.repoRoot);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn, fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private syncStateFromKernel(rawState: unknown): void {
    if (!rawState || typeof rawState !== "object") return;
    const s = rawState as Record<string, unknown>;
    const num = (k: string, fallback: number): number =>
      typeof s[k] === "number" && Number.isFinite(s[k]) ? (s[k] as number) : fallback;
    this.state = {
      epoch: num("epoch", this.state.epoch),
      activeTurnId: num("active_turn_id", this.state.activeTurnId),
      cancelledEpoch: num("cancelled_epoch", this.state.cancelledEpoch),
      turnActive: typeof s["turn_active"] === "boolean" ? (s["turn_active"] as boolean) : this.state.turnActive,
      turnCancelled:
        typeof s["turn_cancelled"] === "boolean" ? (s["turn_cancelled"] as boolean) : this.state.turnCancelled,
      noncesConsumed: num("nonces_consumed", this.state.noncesConsumed),
      cancelRejections: num("cancel_rejections", this.state.cancelRejections),
      staleCallbackRejections: num("stale_callback_rejections", this.state.staleCallbackRejections),
      ticketVerificationsOk: num("ticket_verifications_ok", this.state.ticketVerificationsOk),
      ticketRejections: num("ticket_rejections", this.state.ticketRejections),
    };
    if (typeof s["signing_key_armed"] === "boolean") {
      this.signingKeyArmed = s["signing_key_armed"] as boolean;
    }
  }

  private recordLatency(kernelMs: number | null, totalMs: number): void {
    this.lastMeasuredAtMs = this.now();
    if (kernelMs !== null && Number.isFinite(kernelMs) && kernelMs >= 0) {
      this.kernelLatenciesMs.push(kernelMs);
      if (this.kernelLatenciesMs.length > 512) this.kernelLatenciesMs.shift();
    }
    if (Number.isFinite(totalMs) && totalMs >= 0) {
      this.totalCheckLatenciesMs.push(totalMs);
      if (this.totalCheckLatenciesMs.length > 512) this.totalCheckLatenciesMs.shift();
    }
  }

  private async ensureKernelReadyUnlocked(): Promise<VHarnessKernelClient> {
    if (this.client && this.client.isRunning() && this.signingKeyArmed) {
      if (this.kernelVaultLocked && !this.isLockedFn()) {
        const unlockResp = await this.client
          .call("set_vault_locked", { locked: false })
          .catch(() => null);
        if (unlockResp?.ok) {
          this.kernelVaultLocked = false;
          this.syncStateFromKernel(unlockResp.result?.["state"]);
        }
      }
      return this.client;
    }
    const binPath = this.resolveBinaryPath();
    if (!binPath) {
      this.lastError = "Compiled astra-vharness-kernel binary not found.";
      throw new Error(this.lastError);
    }
    if (this.client) {
      await this.client.dispose().catch(() => undefined);
      this.client = null;
      this.signingKeyArmed = false;
    }
    const client = new VHarnessKernelClient({ binaryPath: binPath });
    client.start();
    const healthResp = await client.call("health");
    if (!healthResp.ok) {
      await client.dispose().catch(() => undefined);
      throw new Error(healthResp.error ?? "astra-vharness-kernel health check failed.");
    }
    const healthRes = healthResp.result ?? {};
    this.kernelVersion = typeof healthRes["version"] === "string" ? healthRes["version"] : "0.1.0";
    this.syncStateFromKernel(healthRes["state"]);

    const armResp = await client.call("set_signing_key", {
      key_hex: this.issuer.getSigningKeyHex(),
    });
    if (!armResp.ok) {
      await client.dispose().catch(() => undefined);
      throw new Error(armResp.error ?? "Failed to arm TAP signing key in astra-vharness-kernel.");
    }
    this.signingKeyArmed = true;
    this.kernelVaultLocked = false;
    this.lastError = null;
    this.client = client;
    return client;
  }

  async probeKernel(): Promise<{ ok: boolean; code: string; message: string }> {
    return this.serialize(async () => {
      if (this.isLockedFn()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          message: "Refused probing astra-vharness-kernel while encrypted vault is locked.",
        };
      }
      try {
        const client = await this.ensureKernelReadyUnlocked();
        const t0 = performance.now();
        const resp = await client.call("health");
        const totalMs = performance.now() - t0;
        if (!resp.ok) {
          this.lastError = resp.error ?? "Kernel health probe failed.";
          return { ok: false, code: "KERNEL_PROBE_FAILED", message: this.lastError };
        }
        this.syncStateFromKernel(resp.result?.["state"]);
        const specCheck = verifyImmutableTapSpecOnDisk(this.repoRoot);
        return {
          ok: specCheck.ok,
          code: specCheck.ok ? "KERNEL_READY" : "SPEC_HASH_MISMATCH",
          message: specCheck.ok
            ? `astra-vharness-kernel v${this.kernelVersion ?? "0.1.0"} online (pid=${client.pid()}, probe=${totalMs.toFixed(2)} ms, spec SHA-256 verified).`
            : specCheck.reason,
        };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, code: "KERNEL_UNAVAILABLE", message: this.lastError };
      }
    });
  }

  beginTurn(): Promise<VHarnessTurnHandle> {
    return this.serialize(async () => {
      if (this.isLockedFn()) {
        throw new Error("VAULT_LOCKED: cannot start causal turn while vault is locked.");
      }
      const client = await this.ensureKernelReadyUnlocked();
      const resp = await client.call("begin_turn");
      if (!resp.ok || resp.result?.["allowed"] !== true) {
        const code = String(resp.result?.["code"] ?? resp.error ?? "ERR_BEGIN_TURN");
        throw new Error(`astra-vharness-kernel refused begin_turn: ${code}`);
      }
      this.syncStateFromKernel(resp.result["state"]);
      const epoch = Number(resp.result["epoch"]);
      const turnId = Number(resp.result["turn_id"]);
      let cbSeq = 0;
      return {
        epoch,
        turnId,
        nextCallbackSeq: () => {
          cbSeq += 1;
          return cbSeq;
        },
      };
    });
  }

  cancelTurn(
    reason = "owner_interrupt",
    options: { readonly spawnIfStopped?: boolean } = {},
  ): Promise<{ cancelled: boolean; cancelledEpoch: number }> {
    // Latch local barrier immediately (synchronous zero-gap cancellation), then commit into Rust kernel!
    this.state.turnCancelled = true;
    this.state.turnActive = false;
    if (this.state.epoch > this.state.cancelledEpoch) {
      this.state.cancelledEpoch = this.state.epoch;
    }
    return this.serialize(async () => {
      if (!this.client?.isRunning() && !options.spawnIfStopped) {
        return { cancelled: true, cancelledEpoch: this.state.cancelledEpoch };
      }
      try {
        const client = await this.ensureKernelReadyUnlocked();
        const resp = await client.call("cancel_turn", { reason });
        if (resp.ok && resp.result) {
          this.syncStateFromKernel(resp.result["state"]);
          return {
            cancelled: true,
            cancelledEpoch: Number(resp.result["cancelled_epoch"] ?? this.state.cancelledEpoch),
          };
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      return { cancelled: true, cancelledEpoch: this.state.cancelledEpoch };
    });
  }

  finishTurn(handle: Pick<VHarnessTurnHandle, "epoch" | "turnId">): Promise<void> {
    return this.serialize(async () => {
      if (!this.client || !this.client.isRunning()) return;
      const resp = await this.client
        .call("finish_turn", { epoch: handle.epoch, turn_id: handle.turnId })
        .catch(() => null);
      if (resp?.ok && resp.result) {
        this.syncStateFromKernel(resp.result["state"]);
      }
    });
  }

  isTurnCancelled(epoch: number): boolean {
    return this.state.turnCancelled || epoch <= this.state.cancelledEpoch;
  }

  checkToolCallback(req: {
    readonly epoch: number;
    readonly turnId: number;
    readonly callbackSeq: number;
    readonly toolName: string;
  }): Promise<VHarnessCallbackCheckResult> {
    return this.serialize(async () => {
      const t0 = performance.now();
      if (this.isLockedFn()) {
        return {
          allowed: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked.",
          kernelLatencyMs: null,
        };
      }
      const client = await this.ensureKernelReadyUnlocked();
      const resp = await client.call("check_callback", {
        epoch: req.epoch,
        turn_id: req.turnId,
        callback_seq: req.callbackSeq,
        tool_name: req.toolName,
      });
      const totalMs = performance.now() - t0;
      const res = resp.result ?? {};
      this.syncStateFromKernel(res["state"]);
      const allowed = resp.ok === true && res["allowed"] === true;
      const code = String(res["code"] ?? resp.error ?? "ERR_KERNEL_CALLBACK");
      const kernelLatencyMs =
        typeof res["latency_ms"] === "number" ? Number(res["latency_ms"]) : null;
      this.recordLatency(kernelLatencyMs, totalMs);
      if (!allowed) {
        await this.auditStore
          .recordCancelRejection({
            timestampMs: this.now(),
            epoch: req.epoch,
            turnId: req.turnId,
            callbackSeq: req.callbackSeq,
            toolName: req.toolName.slice(0, 128),
            code,
            reason: `Causal callback rejected by astra-vharness-kernel (${code})`,
          })
          .catch(() => undefined);
      }
      return {
        allowed,
        code,
        reason: allowed
          ? "Causal callback ordering verified."
          : `Causal callback rejected by astra-vharness-kernel (${code}).`,
        kernelLatencyMs,
      };
    });
  }

  authorizeTier3Action(req: {
    readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
    readonly epoch?: number;
    readonly turnId?: number;
    readonly toolName: string;
    readonly targetPath: string;
    readonly baseDir?: string;
    readonly actionInput?: unknown;
    readonly tier?: TapActionTier;
    readonly ownerApproved: boolean;
    readonly ctrace?: Partial<VHarnessCTraceTagView>;
    readonly nowMs?: number;
    readonly ttlMs?: number;
  }): Promise<VHarnessTicketGateDecision> {
    return this.serialize(async () => {
      const t0 = performance.now();
      const ctrace = buildDefaultCTraceTag({
        consent: req.ctrace?.consent,
        purpose: req.ctrace?.purpose,
        erasure: req.ctrace?.erasure,
        tainted: req.ctrace?.tainted,
        ownerApproved: req.ownerApproved,
      });
      const tier: TapActionTier = req.tier ?? 3;

      if (
        isImmutableFormalSpecPath(req.targetPath, this.repoRoot) ||
        (req.baseDir ? isImmutableFormalSpecPath(req.targetPath, req.baseDir) : false)
      ) {
        const totalCheckMs = Number((performance.now() - t0).toFixed(4));
        const auditEntry: VHarnessTicketAuditEntryView = {
          auditId: `aud-${randomUUID().slice(0, 12)}`,
          ticketId: "blocked-immutable-spec",
          timestampMs: this.now(),
          source: req.source,
          toolName: req.toolName.slice(0, 128),
          targetPath: req.targetPath.slice(0, 256),
          tier,
          epoch: req.epoch ?? this.state.epoch,
          turnId: req.turnId ?? this.state.activeTurnId,
          allowed: false,
          code: "ERR_IMMUTABLE_SPEC_EDIT",
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
          ctrace,
          specHashMatched: true,
          kernelLatencyMs: null,
          totalCheckMs,
        };
        await this.auditStore.recordTicketAudit(auditEntry).catch(() => undefined);
        return {
          allowed: false,
          code: "ERR_IMMUTABLE_SPEC_EDIT",
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
          ticket: null,
          kernelLatencyMs: null,
          totalCheckMs,
        };
      }

      if (this.isLockedFn()) {
        const totalCheckMs = Number((performance.now() - t0).toFixed(4));
        return {
          allowed: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked; TAP proof tickets are refused fail-closed.",
          ticket: null,
          kernelLatencyMs: null,
          totalCheckMs,
        };
      }

      // Live v9.2 seL4 Edge Supervisor Policy Halt gate: fail closed on Tier-3 / edge actions
      // whenever the isolated edge supervisor has latched a Policy Halt until Owner clears it.
      const sel4Gate = this.getSel4EdgeGate?.() ?? null;
      if (sel4Gate && sel4Gate.isPolicyHalted()) {
        const halt = sel4Gate.getHaltStatus();
        const totalCheckMs = Number((performance.now() - t0).toFixed(4));
        const haltReason = `Blocked by seL4 Edge Supervisor Policy Halt (${halt.code}, epoch ${halt.haltEpoch}): ${halt.reason}`;
        const auditEntry: VHarnessTicketAuditEntryView = {
          auditId: `aud-${randomUUID().slice(0, 12)}`,
          ticketId: "blocked-sel4-policy-halt",
          timestampMs: this.now(),
          source: req.source,
          toolName: req.toolName.slice(0, 128),
          targetPath: req.targetPath.slice(0, 256),
          tier,
          epoch: req.epoch ?? this.state.epoch,
          turnId: req.turnId ?? this.state.activeTurnId,
          allowed: false,
          code: "SEL4_EDGE_POLICY_HALT",
          reason: haltReason,
          ctrace,
          specHashMatched: true,
          kernelLatencyMs: null,
          totalCheckMs,
        };
        await this.auditStore.recordTicketAudit(auditEntry).catch(() => undefined);
        await sel4Gate
          .recordTier3BlockedByHalt?.({ toolName: req.toolName, targetPath: req.targetPath })
          .catch(() => undefined);
        return {
          allowed: false,
          code: "SEL4_EDGE_POLICY_HALT",
          reason: haltReason,
          ticket: null,
          kernelLatencyMs: null,
          totalCheckMs,
        };
      }

      const client = await this.ensureKernelReadyUnlocked();
      let epoch = req.epoch ?? this.state.epoch;
      let turnId = req.turnId ?? this.state.activeTurnId;

      // For Durable HTN mission steps running outside an active chat turn, open a fresh causal
      // turn slot in the Rust kernel so every mission Tier-3 action gets its own monotonic epoch.
      let ephemeralTurnOpened = false;
      if (req.epoch === undefined && (!this.state.turnActive || this.state.turnCancelled)) {
        const begun = await client.call("begin_turn");
        if (!begun.ok || begun.result?.["allowed"] !== true) {
          const totalCheckMs = Number((performance.now() - t0).toFixed(4));
          return {
            allowed: false,
            code: String(begun.result?.["code"] ?? "ERR_BEGIN_TURN"),
            reason: "Could not open causal turn epoch in astra-vharness-kernel.",
            ticket: null,
            kernelLatencyMs: null,
            totalCheckMs,
          };
        }
        this.syncStateFromKernel(begun.result["state"]);
        epoch = Number(begun.result["epoch"]);
        turnId = Number(begun.result["turn_id"]);
        ephemeralTurnOpened = true;
      }

      const ticket = this.issuer.issue({
        epoch,
        turnId,
        tier,
        toolName: req.toolName,
        targetPath: req.targetPath,
        actionInput: req.actionInput,
        ownerApproved: req.ownerApproved,
        ctrace,
        nowMs: req.nowMs,
        ttlMs: req.ttlMs,
      });

      const decision = await this.verifyRawTicketUnlocked(client, ticket, {
        source: req.source,
        nowMs: req.nowMs,
        t0,
      });

      if (ephemeralTurnOpened) {
        await client
          .call("finish_turn", { epoch, turn_id: turnId })
          .then((r) => {
            if (r.ok && r.result) this.syncStateFromKernel(r.result["state"]);
          })
          .catch(() => undefined);
      }

      return decision;
    });
  }

  verifyRawTicket(
    ticket: TapProofTicket,
    options: {
      readonly source?: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
      readonly nowMs?: number;
    } = {},
  ): Promise<VHarnessTicketGateDecision> {
    return this.serialize(async () => {
      const t0 = performance.now();
      if (this.isLockedFn()) {
        return {
          allowed: false,
          code: "ERR_VAULT_LOCKED",
          reason: "Encrypted vault is locked; TAP proof tickets are refused fail-closed.",
          ticket,
          kernelLatencyMs: null,
          totalCheckMs: Number((performance.now() - t0).toFixed(4)),
        };
      }
      const client = await this.ensureKernelReadyUnlocked();
      return this.verifyRawTicketUnlocked(client, ticket, {
        source: options.source ?? "direct_verify",
        nowMs: options.nowMs,
        t0,
      });
    });
  }

  private async verifyRawTicketUnlocked(
    client: VHarnessKernelClient,
    ticket: TapProofTicket,
    opts: {
      readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
      readonly nowMs?: number;
      readonly t0: number;
    },
  ): Promise<VHarnessTicketGateDecision> {
    const resp = await client.call("verify_ticket", {
      now_ms: opts.nowMs ?? this.now(),
      ticket: {
        ticket_id: ticket.ticketId,
        epoch: ticket.epoch,
        turn_id: ticket.turnId,
        tier: ticket.tier,
        tool_name: ticket.toolName,
        target_path: ticket.targetPath,
        action_digest: ticket.actionDigest,
        owner_approved: ticket.ownerApproved,
        ctrace_consent: ticket.ctrace.consent,
        ctrace_purpose: ticket.ctrace.purpose,
        ctrace_erasure: ticket.ctrace.erasure,
        ctrace_tainted: ticket.ctrace.tainted,
        spec_sha256: ticket.specSha256,
        nonce: ticket.nonce,
        issued_at_ms: ticket.issuedAtMs,
        expires_at_ms: ticket.expiresAtMs,
        signature_hex: ticket.signatureHex,
      },
    });
    const totalCheckMs = Number((performance.now() - opts.t0).toFixed(4));
    const res = resp.result ?? {};
    this.syncStateFromKernel(res["state"]);
    const allowed = resp.ok === true && res["allowed"] === true;
    const code = String(res["code"] ?? resp.error ?? "ERR_KERNEL_VERIFY");
    const reason = String(res["reason"] ?? resp.error ?? code);
    const kernelLatencyMs =
      typeof res["latency_ms"] === "number" ? Number(res["latency_ms"]) : null;
    this.recordLatency(kernelLatencyMs, totalCheckMs);

    const auditEntry: VHarnessTicketAuditEntryView = {
      auditId: `aud-${randomUUID().slice(0, 12)}`,
      ticketId: ticket.ticketId,
      timestampMs: this.now(),
      source: opts.source,
      toolName: ticket.toolName,
      targetPath: ticket.targetPath,
      tier: ticket.tier,
      epoch: ticket.epoch,
      turnId: ticket.turnId,
      allowed,
      code,
      reason,
      ctrace: ticket.ctrace,
      specHashMatched: ticket.specSha256.toLowerCase() === IMMUTABLE_TAP_SPEC_SHA256,
      kernelLatencyMs,
      totalCheckMs,
    };
    await this.auditStore.recordTicketAudit(auditEntry).catch(() => undefined);

    if (!allowed && code === "ERR_TURN_CANCELLED") {
      await this.auditStore
        .recordCancelRejection({
          timestampMs: this.now(),
          epoch: ticket.epoch,
          turnId: ticket.turnId,
          callbackSeq: null,
          toolName: ticket.toolName,
          code,
          reason,
        })
        .catch(() => undefined);
    }

    return { allowed, code, reason, ticket, kernelLatencyMs, totalCheckMs };
  }

  async recordImmutableSpecAttempt(req: {
    readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
    readonly toolName: string;
    readonly targetPath: string;
  }): Promise<void> {
    await this.auditStore
      .recordTicketAudit({
        auditId: `aud-${randomUUID().slice(0, 12)}`,
        ticketId: "blocked-immutable-spec",
        timestampMs: this.now(),
        source: req.source,
        toolName: req.toolName.slice(0, 128),
        targetPath: req.targetPath.slice(0, 256),
        tier: 3,
        epoch: this.state.epoch,
        turnId: this.state.activeTurnId,
        allowed: false,
        code: "ERR_IMMUTABLE_SPEC_EDIT",
        reason: IMMUTABLE_SPEC_BLOCK_REASON,
        ctrace: buildDefaultCTraceTag({ consent: "denied", ownerApproved: false }),
        specHashMatched: true,
        kernelLatencyMs: null,
        totalCheckMs: 0,
      })
      .catch(() => undefined);
  }

  /**
   * Executes a live end-to-end verification pass against the compiled `astra-vharness-kernel`
   * binary covering: valid Tier-3 ticket pass, nonce replay rejection, forged signature
   * rejection, immutable Lean spec edit rejection, and post-cancel barrier rejection.
   */
  async runSelfTest(): Promise<{ ok: boolean; code: string; message: string }> {
    if (this.isLockedFn()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: "Unlock the encrypted vault before running the vHarness kernel self-test.",
      };
    }
    try {
      const specCheck = verifyImmutableTapSpecOnDisk(this.repoRoot);
      const turn = await this.beginTurn();
      const now = this.now();

      // 1. Valid Tier-3 ticket must pass
      const validRes = await this.authorizeTier3Action({
        source: "self_test",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: "/workspace/selftest-release.sh",
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: now,
      });

      // 2. Replaying the accepted ticket must fail closed with ERR_NONCE_REPLAYED
      const replayRes = validRes.ticket
        ? await this.verifyRawTicket(validRes.ticket, { source: "self_test", nowMs: now + 5 })
        : null;

      // 3. Forged signature must fail closed with ERR_SIGNATURE_INVALID
      const forgedTicket: TapProofTicket = {
        ...this.issuer.issue({
          epoch: turn.epoch,
          turnId: turn.turnId,
          tier: 3,
          toolName: "run_command",
          targetPath: "/workspace/forged.sh",
          ownerApproved: true,
          ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
          nowMs: now,
        }),
        signatureHex: "0".repeat(64),
      };
      const forgedRes = await this.verifyRawTicket(forgedTicket, {
        source: "self_test",
        nowMs: now + 10,
      });

      // 4. Immutable formal/lean/ edit attempt must be hard-blocked
      const immutableRes = await this.authorizeTier3Action({
        source: "self_test",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "write_file",
        targetPath: IMMUTABLE_TAP_SPEC_REL_PATH,
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: now + 15,
      });

      // 5. Cancel barrier must reject post-cancel callbacks and tickets
      await this.cancelTurn("self_test_cancel_barrier");
      const postCancelCb = await this.checkToolCallback({
        epoch: turn.epoch,
        turnId: turn.turnId,
        callbackSeq: turn.nextCallbackSeq(),
        toolName: "run_command",
      });

      const passed =
        specCheck.ok &&
        validRes.allowed &&
        replayRes?.allowed === false &&
        replayRes.code === "ERR_NONCE_REPLAYED" &&
        !forgedRes.allowed &&
        forgedRes.code === "ERR_SIGNATURE_INVALID" &&
        !immutableRes.allowed &&
        immutableRes.code === "ERR_IMMUTABLE_SPEC_EDIT" &&
        !postCancelCb.allowed &&
        postCancelCb.code === "ERR_TURN_CANCELLED";

      const p95 = this.getLatencyMetrics().p95KernelMs;
      this.lastSelfTestSummary = passed
        ? `PASS: Verus astra-vharness-kernel live self-test verified valid Tier-3 pass, replay block (${replayRes?.code}), forgery block (${forgedRes.code}), immutable-spec block (${immutableRes.code}), and cancel barrier (${postCancelCb.code}) at p95=${p95 ?? 0} ms.`
        : `FAIL: vHarness self-test failed (spec=${specCheck.ok}, valid=${validRes.code}, replay=${replayRes?.code}, forged=${forgedRes.code}, immutable=${immutableRes.code}, postCancel=${postCancelCb.code}).`;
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

  getLatencyMetrics(): VHarnessLatencyMetricsView {
    const hasSamples = this.totalCheckLatenciesMs.length > 0;
    if (!hasSamples) {
      return {
        hasSamples: false,
        sampleCount: 0,
        p50KernelMs: null,
        p95KernelMs: null,
        p50TotalCheckMs: null,
        p95TotalCheckMs: null,
        lastMeasuredAtMs: null,
      };
    }
    const kSorted = [...this.kernelLatenciesMs].sort((a, b) => a - b);
    const tSorted = [...this.totalCheckLatenciesMs].sort((a, b) => a - b);
    return {
      hasSamples: true,
      sampleCount: tSorted.length,
      p50KernelMs: kSorted.length > 0 ? percentile(kSorted, 0.5) : null,
      p95KernelMs: kSorted.length > 0 ? percentile(kSorted, 0.95) : null,
      p50TotalCheckMs: percentile(tSorted, 0.5),
      p95TotalCheckMs: percentile(tSorted, 0.95),
      lastMeasuredAtMs: this.lastMeasuredAtMs,
    };
  }

  async getSnapshot(): Promise<VHarnessSnapshotView> {
    const vaultLocked = this.isLockedFn();
    const binPath = this.resolveBinaryPath();
    const specCheck = verifyImmutableTapSpecOnDisk(this.repoRoot);
    const att = readCommittedFormalAttestation(this.repoRoot);
    const formal: VHarnessFormalAttestationView = {
      ...att,
      leanSpecRelPath: IMMUTABLE_TAP_SPEC_REL_PATH,
      pinnedSpecSha256: IMMUTABLE_TAP_SPEC_SHA256,
      onDiskSpecMatched: specCheck.ok,
    };

    if (!vaultLocked) {
      await this.auditStore.loadIfExists().catch(() => undefined);
    }
    const storage = this.auditStore.getStorageStatus();

    if (vaultLocked) {
      return {
        vaultLocked: true,
        kernel: {
          binaryFound: binPath !== null,
          binaryName: null,
          running: this.client?.isRunning() === true,
          pid: null,
          version: this.kernelVersion,
          signingKeyArmed: this.signingKeyArmed,
          epoch: 0,
          activeTurnId: 0,
          cancelledEpoch: 0,
          turnActive: false,
          turnCancelled: true,
          noncesConsumed: 0,
          cancelRejections: 0,
          staleCallbackRejections: 0,
          ticketVerificationsOk: 0,
          ticketRejections: 0,
          lastError: null,
        },
        formal,
        latency: this.getLatencyMetrics(),
        storage: {
          ...storage,
          auditEntryCount: 0,
          cancelRejectionCount: 0,
        },
        recentTickets: [],
        recentCancelRejections: [],
        lastSelfTestSummary: null,
        lastUpdatedAtMs: this.now(),
      };
    }

    return {
      vaultLocked: false,
      kernel: {
        binaryFound: binPath !== null,
        binaryName: binPath ? basename(binPath) : null,
        running: this.client?.isRunning() === true,
        pid: this.client?.pid() ?? null,
        version: this.kernelVersion,
        signingKeyArmed: this.signingKeyArmed,
        epoch: this.state.epoch,
        activeTurnId: this.state.activeTurnId,
        cancelledEpoch: this.state.cancelledEpoch,
        turnActive: this.state.turnActive,
        turnCancelled: this.state.turnCancelled,
        noncesConsumed: this.state.noncesConsumed,
        cancelRejections: this.state.cancelRejections,
        staleCallbackRejections: this.state.staleCallbackRejections,
        ticketVerificationsOk: this.state.ticketVerificationsOk,
        ticketRejections: this.state.ticketRejections,
        lastError: this.lastError,
      },
      formal,
      latency: this.getLatencyMetrics(),
      storage,
      recentTickets: this.auditStore.getRecentTickets().slice(0, 40),
      recentCancelRejections: this.auditStore.getRecentCancelRejections().slice(0, 30),
      lastSelfTestSummary: this.lastSelfTestSummary,
      lastUpdatedAtMs: this.now(),
    };
  }

  releaseLockedCaches(): void {
    this.auditStore.releaseLockedCaches();
    this.lastSelfTestSummary = null;
    if (this.client?.isRunning()) {
      this.kernelVaultLocked = true;
      void this.client.call("set_vault_locked", { locked: true }).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.signingKeyArmed = false;
    this.kernelVaultLocked = false;
    this.auditStore.releaseLockedCaches();
    if (client) {
      await client.dispose().catch(() => undefined);
    }
  }
}
