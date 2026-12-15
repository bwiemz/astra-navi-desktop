import { sign, verify } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import { SealedDocument } from "./sealedFile.ts";

/**
 * Ed25519 Fenced Single-Writer `MissionBoard` Executor Lease & Idempotent Outbox Ledger (`C-3`).
 *
 * Guarantees at most one active PC executes a given mission at any fencing epoch:
 * - Every lease `{ missionId, ownerNodeId, epoch, leaseExpiresAtMs, checkpointSeq, signature }`
 *   is Ed25519-signed and monotonically fenced (`epoch <= current.epoch` rejected with `409`).
 * - Lease handoff (`transferLease`) requires a verified clean checkpoint and bumps `epoch + 1`.
 * - Idempotent outbox action ledger prevents duplicate external side-effects when an offline
 *   laptop reconnects after another PC already completed or stopped a step.
 * - `pcOnly` approvals strictly require `executorNodeId === localNodeId && authSource === "local_console"`
 *   (remote laptop/phone/watch are ALWAYS blocked with `403 pc-only-approval`).
 * - Persisted via `SealedDocument` (`mission-lease.enc`) + `writeFileDurably` (zero plaintext).
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const MISSION_LEASE_FILENAME = "mission-lease.enc";
export const DEFAULT_MISSION_LEASE_TTL_MS = 120_000;
export const MIN_MISSION_LEASE_TTL_MS = 5_000;
export const MAX_MISSION_LEASE_TTL_MS = 3_600_000;
const MAX_OUTBOX_LEDGER_ENTRIES = 2_000;

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const SIGNATURE_B64_RE = /^[A-Za-z0-9+/=]{16,256}$/;

export interface SignedMissionLease {
  missionId: string;
  ownerNodeId: string;
  /** Strictly monotonic fencing epoch (>= 1). */
  epoch: number;
  leaseExpiresAtMs: number;
  /** Durable mission checkpoint sequence (>= 0). */
  checkpointSeq: number;
  /** Base64 Ed25519 signature over canonical lease fields. */
  signature: string;
  /** Optional node ID of the outgoing owner that signed a handoff transfer lease. */
  signedByNodeId?: string;
}

export type StepExecutionOutcome =
  | "completed"
  | "stopped"
  | "failed"
  | "skipped"
  | "cancelled";

export interface StepExecutionRecord {
  missionId: string;
  stepId: string;
  epoch: number;
  actionDigest: string;
  outcome: StepExecutionOutcome;
  recordedByNodeId: string;
  recordedAtMs: number;
}

export interface RecordStepExecutionInput {
  missionId: string;
  stepId: string;
  epoch: number;
  actionDigest: string;
  outcome: StepExecutionOutcome;
  recordedByNodeId?: string;
  recordedAtMs?: number;
}

export interface ShouldReplayOutboxInput {
  missionId: string;
  stepId: string;
  epoch: number;
  actionDigest: string;
  /** Optional active-lease requirement: fails closed with `no-active-lease` when no lease exists. */
  requireActiveLease?: boolean;
  /** Optional wall-clock override for deterministic expiry checks. */
  nowMs?: number;
  /** Optional explicit hands-off override (merged with manager's live `isHandsOff` hook). */
  handsOff?: boolean;
  /** Optional explicit vault-locked override (merged with manager's live `isVaultLocked` hook). */
  vaultLocked?: boolean;
}

export type ShouldReplayOutboxReason =
  | "no-prior-execution"
  | "hands-off"
  | "vault-locked"
  | "stale-epoch"
  | "not-lease-owner"
  | "lease-expired"
  | "no-active-lease"
  | "already-completed-or-stopped"
  | "duplicate-action-digest";

export interface ShouldReplayOutboxResult {
  shouldReplay: boolean;
  reason: ShouldReplayOutboxReason;
  existing?: StepExecutionRecord;
}

export interface AssertCanExecuteActionInput {
  missionId: string;
  stepId: string;
  /** Optional fencing epoch; when supplied, fails closed if `< highestEpoch` (or `< 1`). */
  epoch?: number;
  actionDigest: string;
  /** When true, requires this node to hold a non-expired lease for `missionId`. */
  requireActiveLease?: boolean;
  /** Optional wall-clock override for deterministic lease expiry enforcement. */
  nowMs?: number;
  /** Optional explicit hands-off override (merged with manager's live `isHandsOff` hook). */
  handsOff?: boolean;
  /** Optional explicit vault-locked override (merged with manager's live `isVaultLocked` hook). */
  vaultLocked?: boolean;
}

export interface AssertCanExecuteActionResult {
  allowed: true;
  missionId: string;
  stepId: string;
  ownerNodeId: string;
  epoch: number;
  lease: SignedMissionLease | null;
}

export type CheckCanExecuteActionResult =
  | AssertCanExecuteActionResult
  | {
      allowed: false;
      code: Exclude<ShouldReplayOutboxReason, "no-prior-execution">;
      status: 403 | 409;
      reason: string;
      existing?: StepExecutionRecord;
    };

export type VerifyApplyLeaseResult =
  | {
      ok: true;
      status: 200;
      lease: SignedMissionLease;
    }
  | {
      ok: false;
      status: 400 | 401 | 409;
      code:
        | "invalid-lease"
        | "invalid-signature"
        | "stale-lease-epoch"
        | "stale-checkpoint"
        | "lease-expired";
      reason: string;
    };

export type PcOnlyApprovalAuthSource =
  | "local_console"
  | "remote_laptop"
  | "phone"
  | "watch"
  | "station"
  | "lan_peer"
  | "tailscale_peer"
  | string;

export interface PcOnlyApprovalCheckInput {
  executorNodeId: string;
  localNodeId: string;
  authSource: PcOnlyApprovalAuthSource;
}

export type PcOnlyApprovalDecision =
  | { allowed: true; status: 200 }
  | { allowed: false; status: 403; code: "pc-only-approval"; reason: string };

export class MissionLeaseError extends Error {
  readonly code: string;
  readonly status: 400 | 401 | 403 | 409;

  constructor(code: string, status: 400 | 401 | 403 | 409, message: string) {
    super(message);
    this.name = "MissionLeaseError";
    this.code = code;
    this.status = status;
  }
}

export class PcOnlyApprovalError extends MissionLeaseError {
  constructor(reason: string) {
    super("pc-only-approval", 403, reason);
    this.name = "PcOnlyApprovalError";
  }
}

/**
 * Hard gate for `pcOnly` mission steps: returns `true` STRICTLY when the executing PC matches
 * the local PC AND approval comes directly from the local console (`authSource === "local_console"`).
 * Remote laptops, phones, watches, and network peers are ALWAYS rejected.
 */
export function canApprovePcOnlyStep(input: PcOnlyApprovalCheckInput): boolean {
  if (!input || typeof input !== "object") return false;
  const executor = typeof input.executorNodeId === "string" ? input.executorNodeId.trim() : "";
  const local = typeof input.localNodeId === "string" ? input.localNodeId.trim() : "";
  if (!executor || !local) return false;
  return executor === local && input.authSource === "local_console";
}

/** Evaluates a `pcOnly` step approval with explicit HTTP `403 pc-only-approval` refusal metadata. */
export function evaluatePcOnlyStepApproval(input: PcOnlyApprovalCheckInput): PcOnlyApprovalDecision {
  if (canApprovePcOnlyStep(input)) {
    return { allowed: true, status: 200 };
  }
  const source = typeof input.authSource === "string" ? input.authSource : "unknown";
  return {
    allowed: false,
    status: 403,
    code: "pc-only-approval",
    reason:
      input.executorNodeId?.trim() !== input.localNodeId?.trim()
        ? `pcOnly step can only be approved on executor PC "${input.executorNodeId}" (local PC is "${input.localNodeId}").`
        : `pcOnly step strictly requires local_console approval on the executing PC (rejected authSource="${source}").`,
  };
}

/** Throws `PcOnlyApprovalError` (HTTP `403`, code `"pc-only-approval"`) when denied. */
export function assertPcOnlyStepApproval(input: PcOnlyApprovalCheckInput): void {
  const decision = evaluatePcOnlyStepApproval(input);
  if (!decision.allowed) {
    throw new PcOnlyApprovalError(decision.reason);
  }
}

const SignedMissionLeaseSchema = z.object({
  missionId: z.string().regex(SAFE_ID_RE),
  ownerNodeId: z.string().regex(SAFE_ID_RE),
  epoch: z.number().int().min(1),
  leaseExpiresAtMs: z.number().finite(),
  checkpointSeq: z.number().int().min(0),
  signature: z.string().regex(SIGNATURE_B64_RE),
  signedByNodeId: z.string().regex(SAFE_ID_RE).optional(),
});

const StepExecutionOutcomeSchema = z.enum([
  "completed",
  "stopped",
  "failed",
  "skipped",
  "cancelled",
]);

const StepExecutionRecordSchema = z.object({
  missionId: z.string().regex(SAFE_ID_RE),
  stepId: z.string().regex(SAFE_ID_RE),
  epoch: z.number().int().min(1),
  actionDigest: z.string().min(1).max(256),
  outcome: StepExecutionOutcomeSchema,
  recordedByNodeId: z.string().regex(SAFE_ID_RE),
  recordedAtMs: z.number().finite(),
});

const PersistedLeaseStateSchema = z.object({
  version: z.literal(1),
  leases: z.array(SignedMissionLeaseSchema).default([]),
  maxSeenEpochs: z.record(z.string().min(1).max(160), z.number().int().min(0)).default({}),
  outboxLedger: z.array(StepExecutionRecordSchema).default([]),
});

function leaseSigningBytes(lease: Omit<SignedMissionLease, "signature">): Buffer {
  return canonicalJsonBytes({
    type: "astranavi-mission-lease-v1",
    missionId: lease.missionId,
    ownerNodeId: lease.ownerNodeId,
    epoch: lease.epoch,
    leaseExpiresAtMs: lease.leaseExpiresAtMs,
    checkpointSeq: lease.checkpointSeq,
    ...(lease.signedByNodeId ? { signedByNodeId: lease.signedByNodeId } : {}),
  });
}

/** Signs a mission executor lease payload with an Ed25519 private key PEM. */
export function signMissionLease(
  unsigned: Omit<SignedMissionLease, "signature">,
  privateKeyPem: string,
): SignedMissionLease {
  const payload: Omit<SignedMissionLease, "signature"> = {
    missionId: unsigned.missionId.trim(),
    ownerNodeId: unsigned.ownerNodeId.trim(),
    epoch: Math.trunc(unsigned.epoch),
    leaseExpiresAtMs: Math.trunc(unsigned.leaseExpiresAtMs),
    checkpointSeq: Math.trunc(unsigned.checkpointSeq),
    ...(unsigned.signedByNodeId ? { signedByNodeId: unsigned.signedByNodeId.trim() } : {}),
  };
  const signature = sign(null, leaseSigningBytes(payload), privateKeyPem).toString("base64");
  return { ...payload, signature };
}

/** Cryptographically verifies a `SignedMissionLease` Ed25519 signature against `peerPublicKeyPem`. */
export function verifyMissionLeaseSignature(
  lease: SignedMissionLease,
  peerPublicKeyPem: string,
): boolean {
  const parsed = SignedMissionLeaseSchema.safeParse(lease);
  if (!parsed.success) return false;
  try {
    const clean = parsed.data;
    return verify(
      null,
      leaseSigningBytes({
        missionId: clean.missionId,
        ownerNodeId: clean.ownerNodeId,
        epoch: clean.epoch,
        leaseExpiresAtMs: clean.leaseExpiresAtMs,
        checkpointSeq: clean.checkpointSeq,
        ...(clean.signedByNodeId ? { signedByNodeId: clean.signedByNodeId } : {}),
      }),
      peerPublicKeyPem,
      Buffer.from(clean.signature, "base64"),
    );
  } catch {
    return false;
  }
}

export interface MissionExecutorLeaseManagerOptions {
  nodeId: string;
  privateKeyPem: string;
  publicKeyPem: string;
  /** Optional injectable file path (defaults to `<encryptedStore.dataDir>/mission-lease.json` when sealed). */
  filePath?: string;
  /** Optional `EncryptedStore` sealing state into `mission-lease.enc` (zero plaintext on disk). */
  encryptedStore?: EncryptedStore | null;
  /** Default lease TTL in ms (clamped between 5 s and 60 min; default 120 s). */
  defaultLeaseTtlMs?: number;
  /** Optional peer Ed25519 public key map or resolver for remote lease verification. */
  peerPublicKeys?: Record<string, string> | ((nodeId: string) => string | null);
  /** Optional live hands-off predicate; fails closed when active. */
  isHandsOff?: () => boolean;
  /** Optional live vault-locked predicate; fails closed when active. */
  isVaultLocked?: () => boolean;
  /** Injectable monotonic wall-clock override for deterministic tests. */
  now?: () => number;
}

const TERMINAL_STEP_OUTCOMES: ReadonlySet<StepExecutionOutcome> = new Set([
  "completed",
  "stopped",
  "cancelled",
]);

function clampLeaseTtlMs(raw: number | undefined, fallback: number): number {
  const candidate = raw === undefined ? fallback : Math.trunc(raw);
  if (!Number.isFinite(candidate)) return fallback;
  return Math.max(MIN_MISSION_LEASE_TTL_MS, Math.min(MAX_MISSION_LEASE_TTL_MS, candidate));
}

function cloneLease(lease: SignedMissionLease): SignedMissionLease {
  return { ...lease };
}

function cloneExecution(record: StepExecutionRecord): StepExecutionRecord {
  return { ...record };
}

export class MissionExecutorLeaseManager {
  readonly nodeId: string;
  readonly publicKeyPem: string;
  readonly filePath: string | null;
  private readonly privateKeyPem: string;
  private readonly sealed: SealedDocument | null;
  private readonly defaultLeaseTtlMs: number;
  private readonly peerPublicKeys?: Record<string, string> | ((nodeId: string) => string | null);
  private readonly isHandsOffFn?: () => boolean;
  private readonly isVaultLockedFn?: () => boolean;
  private handsOffActive = false;
  private vaultLockedActive = false;
  private readonly now: () => number;
  private readonly leases = new Map<string, SignedMissionLease>();
  private readonly maxSeenEpochs = new Map<string, number>();
  private readonly outboxLedger: StepExecutionRecord[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

  constructor(options: MissionExecutorLeaseManagerOptions) {
    const cleanNodeId = options.nodeId.trim();
    if (!SAFE_ID_RE.test(cleanNodeId)) {
      throw new MissionLeaseError("invalid-node-id", 400, `Invalid mission lease nodeId "${options.nodeId}".`);
    }
    this.nodeId = cleanNodeId;
    this.privateKeyPem = options.privateKeyPem;
    this.publicKeyPem = options.publicKeyPem;
    this.defaultLeaseTtlMs = clampLeaseTtlMs(
      options.defaultLeaseTtlMs,
      DEFAULT_MISSION_LEASE_TTL_MS,
    );
    this.peerPublicKeys = options.peerPublicKeys;
    this.isHandsOffFn = options.isHandsOff;
    this.isVaultLockedFn = options.isVaultLocked;
    this.now = options.now ?? (() => Date.now());

    const resolvedPlainPath =
      options.filePath ??
      (options.encryptedStore ? join(options.encryptedStore.dataDir, "mission-lease.json") : null);
    this.filePath = resolvedPlainPath;
    this.sealed =
      options.encryptedStore && resolvedPlainPath
        ? new SealedDocument(resolvedPlainPath, options.encryptedStore, MISSION_LEASE_FILENAME)
        : null;
  }

  /** Loads persisted leases and outbox execution ledger from sealed/durable storage. */
  async load(): Promise<void> {
    if (!this.sealed && !this.filePath) {
      this.loaded = true;
      return;
    }
    try {
      const raw = this.sealed
        ? await this.sealed.read()
        : this.filePath
          ? await readFile(this.filePath, "utf8")
          : null;
      if (raw === null) {
        this.loaded = true;
        return;
      }
      const parsed = PersistedLeaseStateSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        // Refused, as bad JSON is, and never read as empty: the fencing epochs would start
        // over, so an epoch could go backwards, and a step already run could run again.
        // `loaded` stays false, so each later caller is refused the same way.
        const fileName = this.sealed?.sealedName ?? this.filePath ?? MISSION_LEASE_FILENAME;
        throw new Error(
          `Her mission leases ("${fileName}") cannot be read, so they were not started over: ` +
            "their fencing epochs and the record of steps already run would be lost. To start " +
            "them over, move that file out of her data folder.",
          { cause: parsed.error },
        );
      }
      this.leases.clear();
      this.maxSeenEpochs.clear();
      this.outboxLedger.length = 0;

      for (const [missionId, epoch] of Object.entries(parsed.data.maxSeenEpochs)) {
        this.maxSeenEpochs.set(missionId, epoch);
      }
      for (const lease of parsed.data.leases) {
        this.leases.set(lease.missionId, cloneLease(lease));
        const prev = this.maxSeenEpochs.get(lease.missionId) ?? 0;
        if (lease.epoch > prev) this.maxSeenEpochs.set(lease.missionId, lease.epoch);
      }
      for (const rec of parsed.data.outboxLedger.slice(-MAX_OUTBOX_LEDGER_ENTRIES)) {
        this.outboxLedger.push(cloneExecution(rec));
      }
      this.loaded = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
      this.loaded = true;
    }
  }

  /** Idempotently loads persisted lease state once, coalescing concurrent callers. */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.load().finally(() => {
        this.loadPromise = null;
      });
    }
    await this.loadPromise;
  }

  /** Waits for any pending durable persistence writes to finish. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  private persist(): Promise<void> {
    if (!this.sealed && !this.filePath) return Promise.resolve();
    const payload = `${JSON.stringify(
      {
        version: 1,
        leases: [...this.leases.values()],
        maxSeenEpochs: Object.fromEntries(this.maxSeenEpochs.entries()),
        outboxLedger: this.outboxLedger.slice(-MAX_OUTBOX_LEDGER_ENTRIES),
      },
      null,
      2,
    )}\n`;
    const sealed = this.sealed;
    const filePath = this.filePath;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (sealed) {
          await sealed.write(payload);
          return;
        }
        if (filePath) {
          await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
          await writeFileDurably(filePath, payload);
        }
      });
    return this.writeChain;
  }

  private resolvePeerPublicKey(signerNodeId: string, explicitPeerKey?: string): string | null {
    if (explicitPeerKey && explicitPeerKey.trim()) return explicitPeerKey.trim();
    if (signerNodeId === this.nodeId) return this.publicKeyPem;
    if (!this.peerPublicKeys) return null;
    if (typeof this.peerPublicKeys === "function") {
      return this.peerPublicKeys(signerNodeId);
    }
    return this.peerPublicKeys[signerNodeId] ?? null;
  }

  /** Returns the current lease for `missionId`, or `null` when none exists. */
  getLease(missionId: string): SignedMissionLease | null {
    const found = this.leases.get(missionId.trim());
    return found ? cloneLease(found) : null;
  }

  /** Returns all tracked mission leases. */
  listLeases(): SignedMissionLease[] {
    return [...this.leases.values()].map(cloneLease);
  }

  /** True when this local PC holds a non-expired executor lease for `missionId`. */
  isLocalExecutor(missionId: string): boolean {
    const lease = this.leases.get(missionId.trim());
    return (
      lease !== undefined &&
      lease.ownerNodeId === this.nodeId &&
      lease.leaseExpiresAtMs > this.now()
    );
  }

  /**
   * Acquires (or renews) a single-writer Ed25519-signed executor lease for `missionId`,
   * bumping its strictly monotonic fencing `epoch`.
   */
  async acquireLease(
    missionId: string,
    checkpointSeq: number,
    options: { ttlMs?: number } = {},
  ): Promise<SignedMissionLease> {
    const cleanId = missionId.trim();
    if (!SAFE_ID_RE.test(cleanId)) {
      throw new MissionLeaseError("invalid-mission-id", 400, `Invalid missionId "${missionId}".`);
    }
    const cleanCheckpoint = Math.trunc(checkpointSeq);
    if (!Number.isSafeInteger(cleanCheckpoint) || cleanCheckpoint < 0) {
      throw new MissionLeaseError(
        "invalid-checkpoint",
        400,
        "checkpointSeq must be a non-negative integer.",
      );
    }
    const nowMs = this.now();
    const current = this.leases.get(cleanId);
    if (current) {
      if (current.ownerNodeId !== this.nodeId && current.leaseExpiresAtMs > nowMs) {
        throw new MissionLeaseError(
          "lease-held-by-peer",
          409,
          `Mission "${cleanId}" is actively leased by "${current.ownerNodeId}" until ${current.leaseExpiresAtMs}.`,
        );
      }
      if (cleanCheckpoint < current.checkpointSeq) {
        throw new MissionLeaseError(
          "stale-checkpoint",
          409,
          `Cannot acquire lease for "${cleanId}" with checkpointSeq ${cleanCheckpoint} < ${current.checkpointSeq}.`,
        );
      }
    }

    const nextEpoch = Math.max(current?.epoch ?? 0, this.maxSeenEpochs.get(cleanId) ?? 0) + 1;
    const ttlMs = clampLeaseTtlMs(options.ttlMs, this.defaultLeaseTtlMs);
    const signed = signMissionLease(
      {
        missionId: cleanId,
        ownerNodeId: this.nodeId,
        epoch: nextEpoch,
        leaseExpiresAtMs: nowMs + ttlMs,
        checkpointSeq: cleanCheckpoint,
      },
      this.privateKeyPem,
    );
    this.leases.set(cleanId, signed);
    this.maxSeenEpochs.set(cleanId, nextEpoch);
    await this.persist();
    return cloneLease(signed);
  }

  /**
   * Verifies a remote `SignedMissionLease`'s Ed25519 signature and monotonic fencing epoch:
   * - Invalid/missing signature -> `{ ok: false, code: "invalid-signature", status: 401 }`
   * - Stale `epoch <= current.epoch` -> `{ ok: false, code: "stale-lease-epoch", status: 409 }`
   * - Valid higher epoch -> applies lease durably and returns `{ ok: true, status: 200, lease }`.
   */
  async verifyAndApplyRemoteLease(
    signedLease: SignedMissionLease,
    peerPublicKey?: string,
  ): Promise<VerifyApplyLeaseResult> {
    if (!signedLease || typeof signedLease !== "object" || Array.isArray(signedLease)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-lease",
        reason: "Mission lease must be an object.",
      };
    }

    const parsed = SignedMissionLeaseSchema.safeParse(signedLease);
    if (!parsed.success) {
      const sigIssue = parsed.error.issues.some((i) => i.path[0] === "signature");
      if (sigIssue) {
        return {
          ok: false,
          status: 401,
          code: "invalid-signature",
          reason: "Mission lease carries a missing or malformed Ed25519 signature.",
        };
      }
      return {
        ok: false,
        status: 400,
        code: "invalid-lease",
        reason: parsed.error.issues[0]?.message ?? "Malformed mission lease.",
      };
    }

    const lease = parsed.data;
    const signerNodeId = lease.signedByNodeId ?? lease.ownerNodeId;
    const keyPem = this.resolvePeerPublicKey(signerNodeId, peerPublicKey);
    if (!keyPem || !verifyMissionLeaseSignature(lease, keyPem)) {
      return {
        ok: false,
        status: 401,
        code: "invalid-signature",
        reason: `Invalid Ed25519 signature on mission lease for "${lease.missionId}" (signer "${signerNodeId}").`,
      };
    }

    const current = this.leases.get(lease.missionId);
    const highestEpoch = Math.max(current?.epoch ?? 0, this.maxSeenEpochs.get(lease.missionId) ?? 0);
    if (lease.epoch <= highestEpoch) {
      return {
        ok: false,
        status: 409,
        code: "stale-lease-epoch",
        reason: `Rejected stale mission lease epoch ${lease.epoch} <= current epoch ${highestEpoch} for "${lease.missionId}".`,
      };
    }

    if (current && lease.checkpointSeq < current.checkpointSeq) {
      return {
        ok: false,
        status: 409,
        code: "stale-checkpoint",
        reason: `Rejected mission lease with checkpointSeq ${lease.checkpointSeq} < current ${current.checkpointSeq}.`,
      };
    }

    if (lease.leaseExpiresAtMs <= this.now()) {
      return {
        ok: false,
        status: 409,
        code: "lease-expired",
        reason: `Rejected already-expired mission lease for "${lease.missionId}".`,
      };
    }

    this.leases.set(lease.missionId, cloneLease(lease));
    this.maxSeenEpochs.set(lease.missionId, lease.epoch);
    await this.persist();
    return { ok: true, status: 200, lease: cloneLease(lease) };
  }

  /**
   * Cleanly transfers executor ownership of `missionId` to `nextOwnerNodeId`:
   * - Requires this PC to hold an active non-expired lease for `missionId`.
   * - Requires a verified clean checkpoint (`checkpointClean !== false` and `verifiedCheckpointSeq >= current.checkpointSeq`).
   * - Bumps `epoch + 1`, signs the handoff lease with this PC's Ed25519 key, fences out this PC locally,
   *   and persists atomically before returning the transferable `SignedMissionLease`.
   */
  async transferLease(
    missionId: string,
    nextOwnerNodeId: string,
    verifiedCheckpointSeq: number,
    options: { checkpointClean?: boolean; ttlMs?: number } = {},
  ): Promise<SignedMissionLease> {
    const cleanId = missionId.trim();
    const cleanNextOwner = nextOwnerNodeId.trim();
    if (!SAFE_ID_RE.test(cleanId)) {
      throw new MissionLeaseError("invalid-mission-id", 400, `Invalid missionId "${missionId}".`);
    }
    if (!SAFE_ID_RE.test(cleanNextOwner) || cleanNextOwner === this.nodeId) {
      throw new MissionLeaseError(
        "invalid-next-owner",
        400,
        `Transfer requires a valid remote nextOwnerNodeId (got "${nextOwnerNodeId}").`,
      );
    }
    if (options.checkpointClean === false) {
      throw new MissionLeaseError(
        "dirty-checkpoint",
        409,
        `Refused lease transfer for "${cleanId}": checkpoint is not clean.`,
      );
    }
    const cleanCheckpoint = Math.trunc(verifiedCheckpointSeq);
    if (!Number.isSafeInteger(cleanCheckpoint) || cleanCheckpoint < 0) {
      throw new MissionLeaseError(
        "invalid-checkpoint",
        400,
        "verifiedCheckpointSeq must be a non-negative integer.",
      );
    }

    const nowMs = this.now();
    const current = this.leases.get(cleanId);
    if (!current || current.ownerNodeId !== this.nodeId) {
      throw new MissionLeaseError(
        "not-lease-owner",
        409,
        `Local PC "${this.nodeId}" does not hold the active lease for "${cleanId}".`,
      );
    }
    if (current.leaseExpiresAtMs <= nowMs) {
      throw new MissionLeaseError(
        "lease-expired",
        409,
        `Cannot transfer expired lease for "${cleanId}"; re-acquire with clean checkpoint first.`,
      );
    }
    if (cleanCheckpoint < current.checkpointSeq) {
      throw new MissionLeaseError(
        "stale-checkpoint",
        409,
        `Cannot transfer "${cleanId}" with checkpointSeq ${cleanCheckpoint} < current ${current.checkpointSeq}.`,
      );
    }

    const nextEpoch = Math.max(current.epoch, this.maxSeenEpochs.get(cleanId) ?? 0) + 1;
    const ttlMs = clampLeaseTtlMs(options.ttlMs, this.defaultLeaseTtlMs);
    const transferred = signMissionLease(
      {
        missionId: cleanId,
        ownerNodeId: cleanNextOwner,
        epoch: nextEpoch,
        leaseExpiresAtMs: nowMs + ttlMs,
        checkpointSeq: cleanCheckpoint,
        signedByNodeId: this.nodeId,
      },
      this.privateKeyPem,
    );
    this.leases.set(cleanId, transferred);
    this.maxSeenEpochs.set(cleanId, nextEpoch);
    await this.persist();
    return cloneLease(transferred);
  }

  /**
   * Records a mission step execution in the durable idempotent outbox ledger so a reconnecting
   * offline PC never replays an external side-effect already completed or stopped on another PC.
   */
  async recordStepExecution(input: RecordStepExecutionInput): Promise<StepExecutionRecord> {
    const cleanMissionId = input.missionId.trim();
    const cleanStepId = input.stepId.trim();
    const cleanDigest = input.actionDigest.trim();
    const cleanEpoch = Math.trunc(input.epoch);
    const recordedByNodeId = (input.recordedByNodeId?.trim() || this.nodeId).trim();
    const recordedAtMs = input.recordedAtMs ?? this.now();

    const parsed = StepExecutionRecordSchema.safeParse({
      missionId: cleanMissionId,
      stepId: cleanStepId,
      epoch: cleanEpoch,
      actionDigest: cleanDigest,
      outcome: input.outcome,
      recordedByNodeId,
      recordedAtMs,
    });
    if (!parsed.success) {
      throw new MissionLeaseError(
        "invalid-outbox-record",
        400,
        parsed.error.issues[0]?.message ?? "Invalid step execution record.",
      );
    }

    const record = parsed.data;
    const existingIdx = this.outboxLedger.findIndex(
      (entry) =>
        entry.missionId === record.missionId &&
        entry.stepId === record.stepId &&
        entry.actionDigest === record.actionDigest &&
        entry.epoch === record.epoch,
    );
    if (existingIdx >= 0) {
      this.outboxLedger[existingIdx] = record;
    } else {
      this.outboxLedger.push(record);
      if (this.outboxLedger.length > MAX_OUTBOX_LEDGER_ENTRIES) {
        this.outboxLedger.splice(0, this.outboxLedger.length - MAX_OUTBOX_LEDGER_ENTRIES);
      }
    }
    const prevEpoch = this.maxSeenEpochs.get(record.missionId) ?? 0;
    if (record.epoch > prevEpoch) {
      this.maxSeenEpochs.set(record.missionId, record.epoch);
    }
    await this.persist();
    return cloneExecution(record);
  }

  /** Merges step execution ledger entries received from a peer PC on reconnect. */
  async mergeRemoteStepExecutions(records: readonly StepExecutionRecord[]): Promise<number> {
    let added = 0;
    for (const raw of records) {
      const parsed = StepExecutionRecordSchema.safeParse(raw);
      if (!parsed.success) continue;
      const rec = parsed.data;
      const dup = this.outboxLedger.some(
        (entry) =>
          entry.missionId === rec.missionId &&
          entry.stepId === rec.stepId &&
          entry.epoch === rec.epoch &&
          entry.actionDigest === rec.actionDigest &&
          entry.outcome === rec.outcome,
      );
      if (dup) continue;
      this.outboxLedger.push(rec);
      const prevEpoch = this.maxSeenEpochs.get(rec.missionId) ?? 0;
      if (rec.epoch > prevEpoch) this.maxSeenEpochs.set(rec.missionId, rec.epoch);
      added += 1;
    }
    if (this.outboxLedger.length > MAX_OUTBOX_LEDGER_ENTRIES) {
      this.outboxLedger.splice(0, this.outboxLedger.length - MAX_OUTBOX_LEDGER_ENTRIES);
    }
    if (added > 0) await this.persist();
    return added;
  }

  /** Updates local hands-off kill-switch state observed by execution-time lease checks. */
  setHandsOff(active: boolean): void {
    this.handsOffActive = active === true;
  }

  /** Updates local vault-lock state observed by execution-time lease checks. */
  setVaultLocked(locked: boolean): void {
    this.vaultLockedActive = locked === true;
  }

  /**
   * Non-throwing execution-time Multi-PC lease & idempotent outbox evaluation.
   * Fails closed whenever:
   * 1. `handsOff` or `vaultLocked` is active (`403`),
   * 2. `epoch` is stale (`< highestEpoch`) (`409`),
   * 3. `currentLease` is owned by another node (`not-lease-owner`, `409`),
   * 4. `currentLease` is expired (`leaseExpiresAtMs <= nowMs`, `lease-expired`, `409`),
   * 5. `requireActiveLease === true` and this node has no active lease (`no-active-lease`, `409`), OR
   * 6. `(missionId, stepId)` already reached a terminal completion/stop (`already-completed-or-stopped`)
   *    or exact `(missionId, stepId, actionDigest)` already ran (`duplicate-action-digest`) (`409`).
   */
  checkCanExecuteAction(input: AssertCanExecuteActionInput): CheckCanExecuteActionResult {
    const missionId = input.missionId.trim();
    const stepId = input.stepId.trim();
    const actionDigest = input.actionDigest.trim();
    const nowMs = input.nowMs ?? this.now();

    if (input.handsOff === true || this.handsOffActive || this.isHandsOffFn?.() === true) {
      return {
        allowed: false,
        code: "hands-off",
        status: 403,
        reason: `Refused executing "${missionId}/${stepId}": hands-off mode is active.`,
      };
    }
    if (input.vaultLocked === true || this.vaultLockedActive || this.isVaultLockedFn?.() === true) {
      return {
        allowed: false,
        code: "vault-locked",
        status: 403,
        reason: `Refused executing "${missionId}/${stepId}": encrypted vault is locked.`,
      };
    }

    const currentLease = this.leases.get(missionId);
    const highestEpoch = Math.max(currentLease?.epoch ?? 0, this.maxSeenEpochs.get(missionId) ?? 0);
    if (input.epoch !== undefined) {
      const epoch = Math.trunc(input.epoch);
      if (!Number.isSafeInteger(epoch) || epoch < 1 || (highestEpoch > 0 && epoch < highestEpoch)) {
        return {
          allowed: false,
          code: "stale-epoch",
          status: 409,
          reason: `Refused executing "${missionId}/${stepId}": fencing epoch ${input.epoch} is stale (highest seen ${highestEpoch}).`,
        };
      }
    }

    if (currentLease) {
      if (currentLease.ownerNodeId !== this.nodeId) {
        return {
          allowed: false,
          code: "not-lease-owner",
          status: 409,
          reason: `Refused executing "${missionId}/${stepId}": active lease is owned by "${currentLease.ownerNodeId}", not local node "${this.nodeId}".`,
        };
      }
      if (currentLease.leaseExpiresAtMs <= nowMs) {
        return {
          allowed: false,
          code: "lease-expired",
          status: 409,
          reason: `Refused executing "${missionId}/${stepId}": lease expired at ${currentLease.leaseExpiresAtMs} (now=${nowMs}).`,
        };
      }
    } else if (input.requireActiveLease === true) {
      return {
        allowed: false,
        code: "no-active-lease",
        status: 409,
        reason: `Refused executing "${missionId}/${stepId}": no active Multi-PC lease held by "${this.nodeId}".`,
      };
    }

    for (let i = this.outboxLedger.length - 1; i >= 0; i -= 1) {
      const entry = this.outboxLedger[i];
      if (!entry || entry.missionId !== missionId || entry.stepId !== stepId) continue;
      if (TERMINAL_STEP_OUTCOMES.has(entry.outcome)) {
        return {
          allowed: false,
          code: "already-completed-or-stopped",
          status: 409,
          reason: `Refused executing "${missionId}/${stepId}": step already reached terminal outcome "${entry.outcome}" on "${entry.recordedByNodeId}".`,
          existing: cloneExecution(entry),
        };
      }
      if (entry.actionDigest === actionDigest) {
        return {
          allowed: false,
          code: "duplicate-action-digest",
          status: 409,
          reason: `Refused executing "${missionId}/${stepId}": actionDigest "${actionDigest}" was already executed.`,
          existing: cloneExecution(entry),
        };
      }
    }

    const resolvedEpoch =
      input.epoch !== undefined ? Math.trunc(input.epoch) : Math.max(1, highestEpoch);
    return {
      allowed: true,
      missionId,
      stepId,
      ownerNodeId: this.nodeId,
      epoch: resolvedEpoch,
      lease: currentLease ? cloneLease(currentLease) : null,
    };
  }

  /**
   * Execution-time Multi-PC lease guard: throws `MissionLeaseError` (`403` / `409`) whenever
   * execution MUST fail closed (`hands-off`, `vault-locked`, `stale-epoch`, `not-lease-owner`,
   * `lease-expired`, `no-active-lease`, `already-completed-or-stopped`, `duplicate-action-digest`).
   */
  assertCanExecuteAction(input: AssertCanExecuteActionInput): AssertCanExecuteActionResult {
    const decision = this.checkCanExecuteAction(input);
    if (!decision.allowed) {
      throw new MissionLeaseError(decision.code, decision.status, decision.reason);
    }
    return decision;
  }

  /**
   * Idempotent outbox guard: decides whether a queued external action may execute/replay.
   * Blocks replay whenever:
   * 1. `handsOff` or `vaultLocked` is active.
   * 2. The action's fencing `epoch` is stale (`< currentLease.epoch` or `< maxSeenEpoch`).
   * 3. Another PC currently owns the active lease for `missionId`.
   * 4. The current lease for `missionId` has expired (`leaseExpiresAtMs <= nowMs`).
   * 5. `requireActiveLease` is true and no active lease is held locally.
   * 6. The `(missionId, stepId)` was already `completed`, `stopped`, or `cancelled`.
   * 7. The exact `(missionId, stepId, actionDigest)` already ran.
   */
  shouldReplayOutboxAction(input: ShouldReplayOutboxInput): ShouldReplayOutboxResult {
    const decision = this.checkCanExecuteAction({
      missionId: input.missionId,
      stepId: input.stepId,
      epoch: input.epoch,
      actionDigest: input.actionDigest,
      ...(input.requireActiveLease !== undefined
        ? { requireActiveLease: input.requireActiveLease }
        : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.handsOff !== undefined ? { handsOff: input.handsOff } : {}),
      ...(input.vaultLocked !== undefined ? { vaultLocked: input.vaultLocked } : {}),
    });
    if (!decision.allowed) {
      return {
        shouldReplay: false,
        reason: decision.code,
        ...(decision.existing ? { existing: decision.existing } : {}),
      };
    }
    return { shouldReplay: true, reason: "no-prior-execution" };
  }

  /** Lists recorded step executions (optionally filtered by `missionId`). */
  listStepExecutions(missionId?: string): StepExecutionRecord[] {
    const clean = missionId?.trim();
    const filtered = clean
      ? this.outboxLedger.filter((entry) => entry.missionId === clean)
      : this.outboxLedger;
    return filtered.map(cloneExecution);
  }

  /** Evaluates the `pcOnly` approval gate for `missionId` using the active lease's executor node. */
  checkPcOnlyApproval(missionId: string, authSource: PcOnlyApprovalAuthSource): PcOnlyApprovalDecision {
    const lease = this.leases.get(missionId.trim());
    const executorNodeId = lease?.ownerNodeId ?? this.nodeId;
    return evaluatePcOnlyStepApproval({
      executorNodeId,
      localNodeId: this.nodeId,
      authSource,
    });
  }
}

/** Clean factory helper for wiring `MissionExecutorLeaseManager` into the daemon runtime. */
export function createMissionExecutorLeaseManager(
  options: MissionExecutorLeaseManagerOptions,
): MissionExecutorLeaseManager {
  return new MissionExecutorLeaseManager(options);
}

/** Clean RPC registrar helper so `runtime.ts` can wire mission lease RPCs in one call. */
export function buildMissionLeaseRpcHandlers(
  getManager: () => MissionExecutorLeaseManager | null,
): Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown> {
  const requireManager = (): MissionExecutorLeaseManager => {
    const mgr = getManager();
    if (!mgr) throw new MissionLeaseError("uninitialized", 400, "MissionExecutorLeaseManager is not initialized.");
    return mgr;
  };
  return {
    "missionLease.list": async () => {
      const mgr = getManager();
      if (mgr) await mgr.ensureLoaded();
      return {
        initialized: Boolean(mgr),
        nodeId: mgr?.nodeId ?? null,
        leases: mgr?.listLeases() ?? [],
      };
    },
    "missionLease.acquire": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"] : "";
      const checkpointSeq = typeof params["checkpointSeq"] === "number" ? params["checkpointSeq"] : 0;
      const ttlMs = typeof params["ttlMs"] === "number" ? params["ttlMs"] : undefined;
      return mgr.acquireLease(missionId, checkpointSeq, ttlMs !== undefined ? { ttlMs } : {});
    },
    "missionLease.transfer": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"] : "";
      const nextOwnerNodeId =
        typeof params["nextOwnerNodeId"] === "string" ? params["nextOwnerNodeId"] : "";
      const verifiedCheckpointSeq =
        typeof params["verifiedCheckpointSeq"] === "number" ? params["verifiedCheckpointSeq"] : -1;
      const checkpointClean = params["checkpointClean"] !== false;
      return mgr.transferLease(missionId, nextOwnerNodeId, verifiedCheckpointSeq, {
        checkpointClean,
      });
    },
    "missionLease.applyRemote": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const lease = params["lease"] as SignedMissionLease;
      // Strictly verify against pinned peerPublicKeys only — NEVER trust caller-supplied keys.
      return mgr.verifyAndApplyRemoteLease(lease);
    },
    "missionLease.checkPcOnly": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"] : "";
      const authSource = typeof params["authSource"] === "string" ? params["authSource"] : "unknown";
      return mgr.checkPcOnlyApproval(missionId, authSource);
    },
    "missionLease.outboxStatus": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"] : undefined;
      return { executions: mgr.listStepExecutions(missionId) };
    },
    "missionLease.assertCanExecute": async (params) => {
      const mgr = requireManager();
      await mgr.ensureLoaded();
      const missionId = typeof params["missionId"] === "string" ? params["missionId"] : "";
      const stepId = typeof params["stepId"] === "string" ? params["stepId"] : "";
      const actionDigest = typeof params["actionDigest"] === "string" ? params["actionDigest"] : "";
      const epoch = typeof params["epoch"] === "number" ? params["epoch"] : undefined;
      const requireActiveLease = params["requireActiveLease"] === true;
      return mgr.assertCanExecuteAction({
        missionId,
        stepId,
        actionDigest,
        ...(epoch !== undefined ? { epoch } : {}),
        requireActiveLease,
      });
    },
  };
}
