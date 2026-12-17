import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { withoutSecrets } from "./secrets.ts";

/**
 * Horizon-3 Zero-Regret Seams 4 & 5:
 * - Explicit **0-VRAM `SentinelPlane`** (always-on CPU/NPU sentinel workload registry wired into
 *   `src/core/resourceGovernor.ts` guaranteeing 0 GPU VRAM allocation and strict host RAM caps).
 * - **`DistributedInferenceFabric`** trait (wired into `src/core/llamaRpcTunnel.ts`, spanning
 *   `llama-rpc`, `prima_cpp`, and `exo` backends under strict loopback/trust/kill-switch invariants).
 * - **`SessionStateHandle`** abstraction + AES-256-GCM encrypted **`SemanticContextDelta`**
 *   handoff schema for sovereign cross-device continuity without raw KV/RAM leakage.
 */

// ─── 1. Explicit 0-VRAM Sentinel Plane ─────────────────────────────────────────

export type SentinelBackendKind =
  | "cpu-onnx"
  | "ort-cpu"
  | "npu"
  | "openvino-npu"
  | "onnxruntime-genai-npu"
  | "litert-lm-npu"
  | "llama-cpu-ternary"
  | "bitnet-cpu"
  | "deterministic-cpu";

export interface SentinelWorkloadSpec {
  id: string;
  label: string;
  backend: SentinelBackendKind;
  /** Estimated CPU RAM footprint in bytes. */
  estimatedRamBytes: number;
  /** Hard invariant: SentinelPlane workloads MUST ALWAYS allocate `0` GPU VRAM bytes. */
  vramBytes: 0;
  active: boolean;
}

export interface SentinelPlaneSnapshot {
  vramBytesAllocated: 0;
  totalRamBytes: number;
  ramBudgetBytes: number;
  withinRamBudget: boolean;
  activeWorkloads: SentinelWorkloadSpec[];
}

/**
 * Explicit 0-VRAM `SentinelPlane` governing always-on background perception/verification
 * sentinels (VAD, Moonshine STT, Care/CpuSpanVerifier, Vigil EFSM, wake-word) strictly on
 * CPU/NPU with hard `vramBytes === 0` enforcement and bounded CPU RAM budget.
 */
export class SentinelPlane {
  private readonly ramBudgetBytes: number;
  private readonly workloads = new Map<string, SentinelWorkloadSpec>();

  constructor(options: { ramBudgetBytes?: number } = {}) {
    this.ramBudgetBytes = Math.max(128 * 1024 * 1024, options.ramBudgetBytes ?? 1024 * 1024 * 1024);
  }

  registerWorkload(input: {
    id: string;
    label: string;
    backend: SentinelBackendKind;
    estimatedRamBytes: number;
    requestedVramBytes?: number;
  }): { admitted: boolean; reason: string; spec?: SentinelWorkloadSpec } {
    if (
      input.requestedVramBytes !== undefined &&
      (!Number.isFinite(input.requestedVramBytes) || input.requestedVramBytes !== 0)
    ) {
      return {
        admitted: false,
        reason: `SentinelPlane rejected "${input.id}": requested ${String(input.requestedVramBytes)} VRAM bytes (0-VRAM hard invariant violated).`,
      };
    }
    if (!Number.isFinite(input.estimatedRamBytes) || input.estimatedRamBytes < 0) {
      return {
        admitted: false,
        reason: `SentinelPlane rejected "${input.id}": invalid estimatedRamBytes (${String(input.estimatedRamBytes)}).`,
      };
    }
    const ram = Math.max(0, Math.round(input.estimatedRamBytes));
    const currentRam = this.totalRamBytes() - (this.workloads.get(input.id)?.estimatedRamBytes ?? 0);
    if (currentRam + ram > this.ramBudgetBytes) {
      return {
        admitted: false,
        reason: `SentinelPlane rejected "${input.id}": CPU RAM ${currentRam + ram} exceeds ceiling ${this.ramBudgetBytes}.`,
      };
    }
    const spec: SentinelWorkloadSpec = {
      id: input.id,
      label: input.label.slice(0, 80),
      backend: input.backend,
      estimatedRamBytes: ram,
      vramBytes: 0,
      active: true,
    };
    this.workloads.set(input.id, spec);
    return { admitted: true, reason: `Admitted "${input.id}" on 0-VRAM SentinelPlane (${input.backend}).`, spec };
  }

  unregisterWorkload(id: string): boolean {
    return this.workloads.delete(id);
  }

  totalRamBytes(): number {
    let sum = 0;
    for (const w of this.workloads.values()) {
      if (w.active) sum += w.estimatedRamBytes;
    }
    return sum;
  }

  snapshot(): SentinelPlaneSnapshot {
    const total = this.totalRamBytes();
    return {
      vramBytesAllocated: 0,
      totalRamBytes: total,
      ramBudgetBytes: this.ramBudgetBytes,
      withinRamBudget: total <= this.ramBudgetBytes,
      activeWorkloads: [...this.workloads.values()].filter((w) => w.active),
    };
  }
}

// ─── 2. DistributedInferenceFabric Trait (`llama-rpc` / `Prima.cpp` / `exo`) ───

export type DistributedInferenceBackendKind = "llama-rpc" | "prima_cpp" | "exo";

export interface DistributedFabricNode {
  nodeId: string;
  backend: DistributedInferenceBackendKind;
  /** Strictly loopback tunnel endpoint (`127.0.0.1:<port>` or `[::1]:<port>`). */
  loopbackEndpoint: string;
  /** True only when user explicitly consented to full-mirror payload trust on this LAN peer. */
  fullMirrorTrusted: boolean;
  /** Available VRAM bytes advertised by the peer node. */
  availableVramBytes: number;
  healthy: boolean;
}

export interface DistributedFabricStatus {
  fabricId: string;
  backend: DistributedInferenceBackendKind;
  lockedOrRevoked: boolean;
  activeNodes: DistributedFabricNode[];
  totalAvailableVramBytes: number;
}

/**
 * Horizon-3 zero-regret distributed inference fabric trait decoupling Astra's planner &
 * `llamaServerBackend` from any single multi-device transport (`llama-rpc`, `Prima.cpp`
 * memory-mapped ring parallelism, or `exo` homogeneous/heterogeneous LAN pools).
 */
export interface DistributedInferenceFabric {
  readonly fabricId: string;
  readonly backend: DistributedInferenceBackendKind;
  listNodes(): DistributedFabricNode[];
  status(): DistributedFabricStatus;
  resolveCliArgs(options: { handsOff?: boolean }): { ok: boolean; args: string[]; reason?: string };
  killAll(reason: string): Promise<{ closedCount: number }>;
}

// ─── 3. SessionStateHandle & Encrypted SemanticContextDelta Handoff ────────────

export interface SessionStateHandle {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly modelId: string;
  readonly stateKind: "kv_prefix_slot" | "deltanet_checkpoint" | "semantic_summary_only";
  /** Opaque digest identifying the exact immutable session state revision (never raw tensors). */
  readonly stateDigestSha256: string;
  readonly tokenCount: number;
  readonly updatedAt: string;
  readonly containsTaintedContext: boolean;
}

export const SemanticContextDeltaPayloadSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  deltaId: z.string().min(1).max(64),
  sourceSessionId: z.string().min(1).max(96),
  sourceDeviceId: z.string().min(1).max(96),
  targetDeviceId: z.string().min(1).max(96),
  baseStateDigestSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  createdAt: z.string().min(1).max(64),
  /** Scrubbed semantic summary bullets transferred across sovereign user devices. */
  summaryBullets: z.array(z.string().min(1).max(280)).max(32),
  /** Active task / open-loop intent references (zero secrets/PII paths). */
  activeIntentIds: z.array(z.string().min(1).max(96)).max(16).default([]),
  /** Taint flag propagates monotonically across device handoff (SA-4). */
  tainted: z.boolean().default(false),
});

export type SemanticContextDeltaPayload = z.infer<typeof SemanticContextDeltaPayloadSchema>;

export const EncryptedSemanticContextDeltaSchema = z.object({
  schemaVersion: z.literal(1),
  algorithm: z.literal("aes-256-gcm"),
  deltaId: z.string().min(1).max(64),
  sourceDeviceId: z.string().min(1).max(96),
  targetDeviceId: z.string().min(1).max(96),
  aadSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  ivBase64: z.string().min(12).max(64),
  authTagBase64: z.string().min(16).max(64),
  ciphertextBase64: z.string().min(4).max(65_536),
});

export type EncryptedSemanticContextDelta = z.infer<typeof EncryptedSemanticContextDeltaSchema>;

function buildDeltaAad(meta: {
  deltaId: string;
  sourceDeviceId: string;
  targetDeviceId: string;
}): Buffer {
  return Buffer.from(
    `astra-semantic-delta-v1|${meta.deltaId}|${meta.sourceDeviceId}|${meta.targetDeviceId}`,
    "utf8",
  );
}

/** Creates an immutable `SessionStateHandle` snapshot with deterministic SHA-256 state digest. */
export function createSessionStateHandle(input: {
  sessionId: string;
  deviceId: string;
  modelId: string;
  stateKind: SessionStateHandle["stateKind"];
  stateFingerprintSource: string;
  tokenCount: number;
  containsTaintedContext?: boolean;
  now?: () => Date;
}): SessionStateHandle {
  const stateDigestSha256 = createHash("sha256")
    .update(`${input.sessionId}|${input.modelId}|${input.stateFingerprintSource}`, "utf8")
    .digest("hex");
  return Object.freeze({
    sessionId: input.sessionId.slice(0, 96),
    deviceId: input.deviceId.slice(0, 96),
    modelId: input.modelId.slice(0, 128),
    stateKind: input.stateKind,
    stateDigestSha256,
    tokenCount: Math.max(0, Math.trunc(input.tokenCount)),
    updatedAt: (input.now ?? (() => new Date()))().toISOString(),
    containsTaintedContext: input.containsTaintedContext === true,
  });
}

/**
 * Scrubs and encrypts a `SemanticContextDeltaPayload` using AES-256-GCM with authenticated AAD
 * bound to `(deltaId, sourceDeviceId, targetDeviceId)` for sovereign cross-device handoff.
 */
export function sealSemanticContextDelta(
  input: Omit<SemanticContextDeltaPayload, "schemaVersion" | "deltaId" | "createdAt"> & {
    deltaId?: string;
    createdAt?: string;
  },
  keyBytes32: Buffer,
): EncryptedSemanticContextDelta {
  if (keyBytes32.length !== 32) {
    throw new Error("sealSemanticContextDelta requires a 32-byte AES-256 key.");
  }
  const deltaId = input.deltaId ?? `delta-${randomUUID().slice(0, 12)}`;
  const payload = SemanticContextDeltaPayloadSchema.parse({
    schemaVersion: 1,
    deltaId,
    sourceSessionId: input.sourceSessionId,
    sourceDeviceId: input.sourceDeviceId,
    targetDeviceId: input.targetDeviceId,
    baseStateDigestSha256: input.baseStateDigestSha256,
    createdAt: input.createdAt ?? new Date().toISOString(),
    summaryBullets: input.summaryBullets.map((b) => withoutSecrets(b).slice(0, 280)),
    activeIntentIds: input.activeIntentIds ?? [],
    tainted: input.tainted === true,
  });

  const iv = randomBytes(12);
  const aad = buildDeltaAad({
    deltaId: payload.deltaId,
    sourceDeviceId: payload.sourceDeviceId,
    targetDeviceId: payload.targetDeviceId,
  });
  const cipher = createCipheriv("aes-256-gcm", keyBytes32, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return {
    schemaVersion: 1,
    algorithm: "aes-256-gcm",
    deltaId: payload.deltaId,
    sourceDeviceId: payload.sourceDeviceId,
    targetDeviceId: payload.targetDeviceId,
    aadSha256: createHash("sha256").update(aad).digest("hex"),
    ivBase64: iv.toString("base64"),
    authTagBase64: authTag.toString("base64"),
    ciphertextBase64: encrypted.toString("base64"),
  };
}

/**
 * Verifies AAD binding and decrypts an `EncryptedSemanticContextDelta`. Fails closed on wrong
 * key, wrong `expectedTargetDeviceId`, tampered ciphertext, or tampered AAD metadata.
 */
export function openSemanticContextDelta(
  envelope: EncryptedSemanticContextDelta,
  keyBytes32: Buffer,
  options: { expectedTargetDeviceId?: string } = {},
): SemanticContextDeltaPayload {
  if (keyBytes32.length !== 32) {
    throw new Error("openSemanticContextDelta requires a 32-byte AES-256 key.");
  }
  const parsed = EncryptedSemanticContextDeltaSchema.parse(envelope);
  if (
    options.expectedTargetDeviceId !== undefined &&
    parsed.targetDeviceId !== options.expectedTargetDeviceId
  ) {
    throw new Error(
      `SemanticContextDelta target device mismatch: expected "${options.expectedTargetDeviceId}", got "${parsed.targetDeviceId}".`,
    );
  }
  const aad = buildDeltaAad({
    deltaId: parsed.deltaId,
    sourceDeviceId: parsed.sourceDeviceId,
    targetDeviceId: parsed.targetDeviceId,
  });
  const actualAadSha = createHash("sha256").update(aad).digest("hex");
  if (actualAadSha !== parsed.aadSha256) {
    throw new Error("SemanticContextDelta AAD digest mismatch.");
  }

  const ivBuf = Buffer.from(parsed.ivBase64, "base64");
  const tagBuf = Buffer.from(parsed.authTagBase64, "base64");
  if (ivBuf.length !== 12 || tagBuf.length !== 16) {
    throw new Error("SemanticContextDelta requires a 12-byte GCM IV and 16-byte authentication tag.");
  }

  const decipher = createDecipheriv("aes-256-gcm", keyBytes32, ivBuf);
  decipher.setAAD(aad);
  decipher.setAuthTag(tagBuf);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertextBase64, "base64")),
    decipher.final(),
  ]).toString("utf8");

  return SemanticContextDeltaPayloadSchema.parse(JSON.parse(decrypted) as unknown);
}
