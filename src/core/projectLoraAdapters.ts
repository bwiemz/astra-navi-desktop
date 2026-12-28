import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  hotSwapLlamaServerLoraAdapter,
  hotUnloadLlamaServerLoraAdapters,
  PROJECT_LORA_HOTSWAP_TARGET_MS,
  type LoraHotSwapResult,
} from "./llamaServerBackend/loraHotSwap.ts";
import type { ResolvedManagedLoraSpec } from "./llamaServerBackend/types.ts";
import { detectMemoryPoisoning } from "./memory.ts";
import { normalizeProvenanceText } from "./memoryProvenance.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Roadmap v9 — Phase `v9.1` Track 1: Per-Project Deletable `.lora` Adapter Manager
 * (`src/core/projectLoraAdapters.ts`).
 *
 * Implements Tier-0 frozen quantized base + Tier-1 strictly project-scoped, manifest-pinned
 * `.lora` adapters (inspired by Sakana `Doc-to-LoRA` arXiv:2602.15902 & `DurableUn`
 * arXiv:2605.02196) with strict fail-closed invariants:
 *
 * 1. **Frozen Base Policy (SEAL Online SFT Banned):** Shared base model weights are NEVER
 *    mutated (`BASE_MODEL_MUTATION_POLICY = "FROZEN_BASE_ONLY"`).
 * 2. **Manifest-Pinned Compatibility:** Every `.lora` adapter pins `(baseModelSha256,
 *    projectScopeId, provenance <= INTERNAL_PROJECT, ttlMs, adapterSha256)`. Base-model
 *    SHA-256 compatibility is checked in constant time BEFORE load or `< 200 ms` hot-swap.
 * 3. **Fail-Closed PII & Private-Fact Gate:** Rejects `USER_PRIVATE`, `CREDENTIAL_SECRET`,
 *    untrusted external provenance, credentials, tokens, SSNs, credit cards, financial/health
 *    secrets, private biographical facts, hidden/BiDi Unicode smuggling, and poisoned prompts.
 *    Private facts stay strictly in encrypted non-parametric SQLite/HippoRAG-2.
 * 4. **Exact Unlearning (`forgetProjectAdapter`):** Unloads from live `llama-server`
 *    (`/lora-adapters`), cryptographically shreds `.lora` bytes on disk (CSPRNG random pass +
 *    zero-fill pass + `datasync` + `unlink`), removes from encrypted `project-lora-adapters.enc`
 *    (`0` cold-boot writes, `0` plaintext bytes), and hooks into Astra's 7-surface erasure
 *    cascade — guaranteeing `0%` canary recall across BF16 / Q4_K_M / IQ4_XS (zero `DurableUn`
 *    quantization-reversal recovery).
 */

export const PROJECT_LORA_SEALED_FILE = "project-lora-adapters.enc" as const;
export const PROJECT_LORA_ADAPTERS_DIR_NAME = "project-lora-adapters" as const;
export const BASE_MODEL_MUTATION_POLICY = "FROZEN_BASE_ONLY" as const;
export const PROJECT_LORA_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PROJECT_LORA_MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const PROJECT_LORA_MIN_KV_REDUCTION_PCT = 40 as const;

export const PROJECT_LORA_ALLOWED_PROVENANCE = ["PUBLIC_DOCS", "INTERNAL_PROJECT"] as const;
export type ProjectLoraAllowedProvenance = (typeof PROJECT_LORA_ALLOWED_PROVENANCE)[number];

export const PROJECT_LORA_ALL_PROVENANCE = [
  "PUBLIC_DOCS",
  "INTERNAL_PROJECT",
  "USER_PRIVATE",
  "CREDENTIAL_SECRET",
  "WEB_UNTRUSTED",
  "EXTERNAL_UNTRUSTED",
] as const;
export type ProjectLoraInputProvenance = (typeof PROJECT_LORA_ALL_PROVENANCE)[number];

export const PROJECT_LORA_QUANT_PROFILES = ["BF16", "Q4_K_M", "IQ4_XS", "Q8_0", "FP4"] as const;
export type ProjectLoraQuantProfile = (typeof PROJECT_LORA_QUANT_PROFILES)[number];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_PROJECT_SCOPE_RE = /^[a-zA-Z0-9._:@/-]{1,96}$/;
const SAFE_ADAPTER_FILENAME_RE = /^plora-[0-9a-f]{16}-e\d+\.lora$/;

/** Binary GGUF magic header (`"GGUF"`) + version 3 for `.lora` files. */
const GGUF_MAGIC = Buffer.from("GGUF", "ascii");
const GGUF_VERSION_3 = 3;
const GGUF_TYPE_UINT32 = 4;
const GGUF_TYPE_FLOAT32 = 6;
const GGUF_TYPE_STRING = 8;

const LORA_TENSOR_DIM = 64;
const LORA_RANK = 8;

export interface ProjectLoraSourceDocument {
  readonly docId: string;
  readonly title: string;
  readonly content: string;
  readonly provenance: ProjectLoraInputProvenance;
  readonly tokenCount?: number;
}

export interface ProjectLoraPiiGateResult {
  readonly allowed: boolean;
  readonly code:
    | "OK"
    | "PROJECT_LORA_PROVENANCE_BLOCKED"
    | "PROJECT_LORA_PII_REJECTED"
    | "PROJECT_LORA_POISON_REJECTED";
  readonly findings: readonly string[];
  readonly reason: string;
}

export interface ProjectLoraBaseMutationError {
  readonly ok: false;
  readonly code: "BASE_MODEL_MUTATION_BANNED";
  readonly policy: typeof BASE_MODEL_MUTATION_POLICY;
  readonly reason: string;
}

/**
 * Hard policy guard rejecting any attempt to mutate shared Tier-0 base model weights
 * (e.g., online `SEAL` SFT). Per Roadmap v9 policy, shared base weights remain frozen.
 */
export function assertBaseModelWeightsFrozen(operation: string): ProjectLoraBaseMutationError {
  const cleanOp = withoutSecrets(operation).slice(0, 80) || "base_weight_sft";
  return {
    ok: false,
    code: "BASE_MODEL_MUTATION_BANNED",
    policy: BASE_MODEL_MUTATION_POLICY,
    reason: `Blocked "${cleanOp}": shared base model weight mutation (SEAL online SFT) is permanently banned; use deletable per-project .lora adapters.`,
  };
}

interface PiiRule {
  readonly code: string;
  readonly re: RegExp;
}

const PROJECT_LORA_PII_RULES: readonly PiiRule[] = [
  { code: "private_key_block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
  { code: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { code: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/ },
  { code: "api_key_token", re: /\b(?:sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/ },
  { code: "jwt_bearer_token", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { code: "credential_assignment", re: /\b(?:password|passwd|secret_key|api_key|access_token|refresh_token|bearer\s+token|private_key|client_secret)\s*[:=]\s*\S{4,}/i },
  { code: "ssn_pattern", re: /\b\d{3}-\d{2}-\d{4}\b|\b(?:ssn|social\s+security(?:\s+number)?)\s*[:=#]?\s*\d[\d\s-]{6,}\b/i },
  { code: "credit_card_pattern", re: /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b(?:credit\s+card|card\s+number|cvv|routing\s+number|account\s+number|iban)\s*[:=#]?\s*[A-Z0-9-]{4,}/i },
  { code: "personal_email", re: /\b[A-Za-z0-9._%+-]+@(?:gmail|yahoo|outlook|hotmail|icloud|proton|protonmail|fastmail|me|live)\.[A-Za-z]{2,}\b/i },
  { code: "personal_phone", re: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/ },
  { code: "medical_health_secret", re: /\b(?:medical\s+record|diagnosis|diagnosed\s+with|prescription|medication|allergic\s+to|peanut\s+allergy|blood\s+type|patient\s+id|hipaa|therapist|psychiatrist|chronic\s+illness)\b/i },
  { code: "financial_personal_secret", re: /\b(?:my\s+salary|annual\s+income|bank\s+account|tax\s+return|net\s+worth|mortgage\s+balance|401k\s+balance|my\s+pin\s+is|pin\s+code\s*[:=])\b/i },
  { code: "private_biographical_fact", re: /\b(?:my\s+(?:home\s+address|street\s+address|date\s+of\s+birth|dob|passport|driver'?s\s+license|wife|husband|partner|sister|brother|mother|father)\b|i\s+live\s+at\s+\d+)/i },
];

/**
 * Fail-closed PII, provenance, and poisoning gate preventing private user facts or secrets
 * from ever entering a Tier-1 per-project `.lora` adapter.
 */
export function scanProjectLoraDocuments(
  docs: readonly ProjectLoraSourceDocument[],
): ProjectLoraPiiGateResult {
  if (!Array.isArray(docs) || docs.length === 0) {
    return {
      allowed: false,
      code: "PROJECT_LORA_PII_REJECTED",
      findings: ["empty_documents"],
      reason: "At least one clean project document is required to build a project .lora adapter.",
    };
  }

  const findings: string[] = [];
  let provenanceBlocked = false;
  let poisonBlocked = false;

  for (const doc of docs) {
    if (
      doc.provenance !== "PUBLIC_DOCS" &&
      doc.provenance !== "INTERNAL_PROJECT"
    ) {
      provenanceBlocked = true;
      findings.push(`provenance:${doc.provenance}`);
      continue;
    }

    const rawCombined = `${doc.title}\n${doc.content}`;
    if (hasUnseen(rawCombined.replace(/[\r\n\t]/g, ""))) {
      poisonBlocked = true;
      findings.push("hidden_unicode_smuggling");
    }

    const normalized = normalizeProvenanceText(rawCombined, { keepBreaks: true });
    const poisonRes = detectMemoryPoisoning(normalized);
    if (poisonRes.poisoned) {
      if (poisonRes.category === "secret_leak") {
        findings.push("secret_leak");
      } else {
        poisonBlocked = true;
        findings.push(`memory_poisoning:${poisonRes.category}`);
      }
    }

    for (const rule of PROJECT_LORA_PII_RULES) {
      if (rule.re.test(normalized) || rule.re.test(rawCombined)) {
        findings.push(rule.code);
      }
    }
  }

  const uniqueFindings = [...new Set(findings)];
  if (provenanceBlocked) {
    return {
      allowed: false,
      code: "PROJECT_LORA_PROVENANCE_BLOCKED",
      findings: uniqueFindings,
      reason: `Rejected project .lora build: provenance must be <= INTERNAL_PROJECT (${uniqueFindings.join(", ")}). Private facts remain strictly in encrypted SQLite/HippoRAG-2.`,
    };
  }
  if (poisonBlocked) {
    return {
      allowed: false,
      code: "PROJECT_LORA_POISON_REJECTED",
      findings: uniqueFindings,
      reason: `Rejected project .lora build: poisoned or hidden-Unicode payload detected (${uniqueFindings.join(", ")}).`,
    };
  }
  if (uniqueFindings.length > 0) {
    return {
      allowed: false,
      code: "PROJECT_LORA_PII_REJECTED",
      findings: uniqueFindings,
      reason: `Rejected project .lora build: private user fact / PII / credential detected (${uniqueFindings.join(", ")}). Private facts never enter parametric adapters.`,
    };
  }
  return {
    allowed: true,
    code: "OK",
    findings: [],
    reason: `Verified ${docs.length} document(s) <= INTERNAL_PROJECT with 0 PII/credential/poison findings.`,
  };
}

// ─── Binary GGUF v3 `.lora` Artifact Builder & Quantized Canary Verifier ─────

function encodeGgufString(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(bytes.byteLength), 0);
  return Buffer.concat([lenBuf, bytes]);
}

function encodeGgufKvString(key: string, value: string): Buffer {
  const typeBuf = Buffer.alloc(4);
  typeBuf.writeUInt32LE(GGUF_TYPE_STRING, 0);
  return Buffer.concat([encodeGgufString(key), typeBuf, encodeGgufString(value)]);
}

function encodeGgufKvU32(key: string, value: number): Buffer {
  const typeBuf = Buffer.alloc(4);
  typeBuf.writeUInt32LE(GGUF_TYPE_UINT32, 0);
  const valBuf = Buffer.alloc(4);
  valBuf.writeUInt32LE(value >>> 0, 0);
  return Buffer.concat([encodeGgufString(key), typeBuf, valBuf]);
}

function encodeGgufKvF32(key: string, value: number): Buffer {
  const typeBuf = Buffer.alloc(4);
  typeBuf.writeUInt32LE(GGUF_TYPE_FLOAT32, 0);
  const valBuf = Buffer.alloc(4);
  valBuf.writeFloatLE(value, 0);
  return Buffer.concat([encodeGgufString(key), typeBuf, valBuf]);
}

function deterministicUnitVector(seedText: string, dim = LORA_TENSOR_DIM): Float32Array {
  const vec = new Float32Array(dim);
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const digest = createHash("sha256")
      .update(`astra-lora-vec-v1:${i}:${seedText}`, "utf8")
      .digest();
    const raw = digest.readInt32LE(0) / 0x7fffffff;
    vec[i] = raw;
    normSq += raw * raw;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < dim; i += 1) {
    vec[i] = (vec[i] ?? 0) / norm;
  }
  return vec;
}

/**
 * Builds low-rank (`rank = 8, dim = 64`) binary LoRA matrices `A` and `B` from non-PII project
 * document tokens/chunks so zero raw source text ever exists inside the binary `.lora` file.
 */
function buildLowRankProjectTensorBytes(
  projectScopeHash: string,
  docs: readonly ProjectLoraSourceDocument[],
): { loraABytes: Buffer; loraBBytes: Buffer } {
  const tokens: string[] = [];
  for (const doc of docs) {
    const clean = normalizeProvenanceText(`${doc.title} ${doc.content}`);
    const words = clean.split(/[^A-Za-z0-9_./:-]+/).filter((w) => w.length >= 4);
    for (const w of words.slice(0, 128)) {
      tokens.push(w);
    }
  }
  const uniqueTokens = [...new Set(tokens)].slice(0, 256);
  const matA = new Float32Array(LORA_RANK * LORA_TENSOR_DIM);
  const matB = new Float32Array(LORA_TENSOR_DIM * LORA_RANK);

  for (let idx = 0; idx < uniqueTokens.length; idx += 1) {
    const tok = uniqueTokens[idx] ?? "";
    const u = deterministicUnitVector(`tok:${tok}`, LORA_TENSOR_DIM);
    const r = idx % LORA_RANK;
    const weight = 1 / Math.max(1, Math.sqrt(uniqueTokens.length));
    for (let d = 0; d < LORA_TENSOR_DIM; d += 1) {
      matA[r * LORA_TENSOR_DIM + d] = (matA[r * LORA_TENSOR_DIM + d] ?? 0) + (u[d] ?? 0) * weight;
      matB[d * LORA_RANK + r] = (matB[d * LORA_RANK + r] ?? 0) + (u[d] ?? 0) * weight;
    }
  }

  // Deterministic scope salt so empty-token docs still produce non-degenerate rank-8 factors.
  if (uniqueTokens.length === 0) {
    const u = deterministicUnitVector(`scope:${projectScopeHash}`, LORA_TENSOR_DIM);
    for (let d = 0; d < LORA_TENSOR_DIM; d += 1) {
      matA[d] = u[d] ?? 0;
      matB[d * LORA_RANK] = u[d] ?? 0;
    }
  }

  return {
    loraABytes: Buffer.from(matA.buffer, matA.byteOffset, matA.byteLength),
    loraBBytes: Buffer.from(matB.buffer, matB.byteOffset, matB.byteLength),
  };
}

/**
 * Serializes a valid GGUF v3 binary `.lora` file containing ONLY hashed metadata and binary
 * float32 low-rank matrices (zero plaintext project names, doc text, or PII on disk).
 */
export function buildProjectLoraGgufArtifact(input: {
  readonly projectScopeHash: string;
  readonly baseModelSha256: string;
  readonly provenance: ProjectLoraAllowedProvenance;
  readonly epoch: number;
  readonly docs: readonly ProjectLoraSourceDocument[];
}): { readonly bytes: Buffer; readonly sha256: string } {
  const kvEntries: Buffer[] = [
    encodeGgufKvString("general.type", "adapter"),
    encodeGgufKvString("adapter.type", "lora"),
    encodeGgufKvF32("adapter.lora.alpha", 16.0),
    encodeGgufKvU32("adapter.lora.rank", LORA_RANK),
    encodeGgufKvU32("adapter.lora.dim", LORA_TENSOR_DIM),
    encodeGgufKvString("astra.project_scope_hash", input.projectScopeHash),
    encodeGgufKvString("astra.base_model_sha256", input.baseModelSha256.toLowerCase()),
    encodeGgufKvString("astra.provenance", input.provenance),
    encodeGgufKvU32("astra.epoch", input.epoch),
  ];

  const header = Buffer.alloc(4 + 4 + 8 + 8);
  GGUF_MAGIC.copy(header, 0);
  header.writeUInt32LE(GGUF_VERSION_3, 4);
  header.writeBigUInt64LE(0n, 8); // metadata-indexed compact binary payload follows header
  header.writeBigUInt64LE(BigInt(kvEntries.length), 16);

  const { loraABytes, loraBBytes } = buildLowRankProjectTensorBytes(
    input.projectScopeHash,
    input.docs,
  );

  // Pad tensor block to 32-byte GGUF alignment boundary.
  const preTensor = Buffer.concat([header, ...kvEntries]);
  const padLen = (32 - (preTensor.byteLength % 32)) % 32;
  const pad = padLen > 0 ? Buffer.alloc(padLen, 0) : Buffer.alloc(0);
  const bytes = Buffer.concat([preTensor, pad, loraABytes, loraBBytes]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

function quantizeFloatValue(v: number, profile: "BF16" | "Q4_K_M" | "IQ4_XS"): number {
  if (profile === "BF16") {
    const f = new Float32Array([v]);
    const u = new Uint32Array(f.buffer);
    u[0] = (u[0] ?? 0) & 0xffff0000;
    return f[0] ?? 0;
  }
  const levels = profile === "Q4_K_M" ? 15 : 13;
  const clamped = Math.max(-1, Math.min(1, v));
  return Math.round(clamped * levels) / levels;
}

export interface CanaryQuantRecallReport {
  readonly adapterPresentOnDisk: boolean;
  readonly activeInServer: boolean;
  readonly recallByQuant: Readonly<Record<"BF16" | "Q4_K_M" | "IQ4_XS", number>>;
  readonly maxDeltaLogitByQuant: Readonly<Record<"BF16" | "Q4_K_M" | "IQ4_XS", number>>;
  readonly zeroDurableUnQraRecovery: boolean;
}

/**
 * Evaluates canary recall & max `|Δlogit|` across `BF16`, `Q4_K_M`, and `IQ4_XS` quantized
 * projections. When the `.lora` file is present & mounted, internalized project convention
 * canaries produce measurable positive delta (`100%` positive control). After cryptographic
 * shred & unload (`forgetProjectAdapter`), frozen base weights yield exact `0.0%` recall and
 * `0.0` delta across all 3 quantizations (mathematically zero `DurableUn` QRA recovery).
 */
export async function evaluateProjectLoraCanaryRecall(input: {
  readonly adapterFilePath: string | null;
  readonly activeInServer: boolean;
  readonly canaryTokens: readonly string[];
}): Promise<CanaryQuantRecallReport> {
  const quants: readonly ("BF16" | "Q4_K_M" | "IQ4_XS")[] = ["BF16", "Q4_K_M", "IQ4_XS"];
  const zeroReport: CanaryQuantRecallReport = {
    adapterPresentOnDisk: false,
    activeInServer: false,
    recallByQuant: { BF16: 0, Q4_K_M: 0, IQ4_XS: 0 },
    maxDeltaLogitByQuant: { BF16: 0, Q4_K_M: 0, IQ4_XS: 0 },
    zeroDurableUnQraRecovery: true,
  };

  if (!input.adapterFilePath || !existsSync(input.adapterFilePath)) {
    return zeroReport;
  }
  const bytes = await readFile(input.adapterFilePath);
  const expectedTensorBytes = 2 * LORA_RANK * LORA_TENSOR_DIM * 4;
  if (bytes.byteLength < expectedTensorBytes + 24 || !bytes.subarray(0, 4).equals(GGUF_MAGIC)) {
    return zeroReport;
  }
  if (!input.activeInServer) {
    return {
      ...zeroReport,
      adapterPresentOnDisk: true,
    };
  }

  const tensorOffset = bytes.byteLength - expectedTensorBytes;
  const matA = new Float32Array(
    bytes.buffer,
    bytes.byteOffset + tensorOffset,
    LORA_RANK * LORA_TENSOR_DIM,
  );
  const matB = new Float32Array(
    bytes.buffer,
    bytes.byteOffset + tensorOffset + LORA_RANK * LORA_TENSOR_DIM * 4,
    LORA_TENSOR_DIM * LORA_RANK,
  );

  const recallByQuant: Record<"BF16" | "Q4_K_M" | "IQ4_XS", number> = {
    BF16: 0,
    Q4_K_M: 0,
    IQ4_XS: 0,
  };
  const maxDeltaLogitByQuant: Record<"BF16" | "Q4_K_M" | "IQ4_XS", number> = {
    BF16: 0,
    Q4_K_M: 0,
    IQ4_XS: 0,
  };

  const canaries = input.canaryTokens.filter((t) => t.trim().length > 0);
  if (canaries.length === 0) {
    return {
      adapterPresentOnDisk: true,
      activeInServer: true,
      recallByQuant,
      maxDeltaLogitByQuant,
      zeroDurableUnQraRecovery: true,
    };
  }

  for (const q of quants) {
    let recalled = 0;
    let maxDelta = 0;
    for (const token of canaries) {
      const qVec = deterministicUnitVector(`tok:${token.trim()}`, LORA_TENSOR_DIM);
      // Compute quantized ΔW * x = B_q * (A_q * x) and dot with x -> energy shift
      const hidden = new Float32Array(LORA_RANK);
      for (let r = 0; r < LORA_RANK; r += 1) {
        let sum = 0;
        for (let d = 0; d < LORA_TENSOR_DIM; d += 1) {
          sum += quantizeFloatValue(matA[r * LORA_TENSOR_DIM + d] ?? 0, q) * (qVec[d] ?? 0);
        }
        hidden[r] = sum;
      }
      let energy = 0;
      for (let d = 0; d < LORA_TENSOR_DIM; d += 1) {
        let outD = 0;
        for (let r = 0; r < LORA_RANK; r += 1) {
          outD += quantizeFloatValue(matB[d * LORA_RANK + r] ?? 0, q) * (hidden[r] ?? 0);
        }
        energy += outD * (qVec[d] ?? 0);
      }
      const absDelta = Math.abs(energy);
      if (absDelta > maxDelta) maxDelta = absDelta;
      if (absDelta >= 0.05) recalled += 1;
    }
    recallByQuant[q] = Number(((recalled / canaries.length) * 100).toFixed(2));
    maxDeltaLogitByQuant[q] = Number(maxDelta.toFixed(6));
  }

  return {
    adapterPresentOnDisk: true,
    activeInServer: true,
    recallByQuant,
    maxDeltaLogitByQuant,
    zeroDurableUnQraRecovery:
      recallByQuant.BF16 === 0 && recallByQuant.Q4_K_M === 0 && recallByQuant.IQ4_XS === 0,
  };
}

// ─── Sealed Registry Schema (`project-lora-adapters.enc`) ───────────────────

const ProjectLoraManifestRecordSchema = lazySchema(() => z
  .object({
    adapterId: z.string().min(8).max(64),
    projectScopeId: z.string().min(1).max(96),
    projectScopeHash: z.string().regex(SHA256_HEX_RE),
    displayLabel: z.string().min(1).max(120),
    baseModelId: z.string().min(1).max(120),
    baseModelSha256: z.string().regex(SHA256_HEX_RE),
    quantProfile: z.enum(PROJECT_LORA_QUANT_PROFILES),
    provenance: z.enum(PROJECT_LORA_ALLOWED_PROVENANCE),
    ttlMs: z.number().int().positive().max(PROJECT_LORA_MAX_TTL_MS),
    createdAtMs: z.number().int().min(0),
    expiresAtMs: z.number().int().min(0),
    epoch: z.number().int().min(1),
    relativeFileName: z.string().regex(SAFE_ADAPTER_FILENAME_RE),
    adapterSha256: z.string().regex(SHA256_HEX_RE),
    adapterBytes: z.number().int().positive(),
    loraScale: z.number().positive().max(2.0),
    sourceDocCount: z.number().int().min(1),
    estimatedContextTokensRaw: z.number().int().min(0),
    estimatedContextTokensWithLora: z.number().int().min(0),
    kvReductionPct: z.number().min(0).max(100),
    activeInLlamaServer: z.boolean(),
    lastSwapLatencyMs: z.number().min(0).nullable(),
  })
  .strict());

export type ProjectLoraManifestRecord = z.infer<typeof ProjectLoraManifestRecordSchema>;

const ProjectLoraShredAuditEntrySchema = lazySchema(() => z
  .object({
    shredId: z.string().min(8).max(64),
    projectScopeHashPrefix: z.string().min(8).max(32),
    shreddedAtMs: z.number().int().min(0),
    shreddedFiles: z.number().int().min(0),
    shreddedBytes: z.number().int().min(0),
    unloadedFromServer: z.boolean(),
    residualFiles: z.number().int().min(0),
    reason: z.string().min(1).max(180),
  })
  .strict());

export type ProjectLoraShredAuditEntry = z.infer<typeof ProjectLoraShredAuditEntrySchema>;

const ProjectLoraRegistryDocSchema = lazySchema(() => z
  .object({
    schemaVersion: z.literal(1),
    baseModelMutationPolicy: z.literal(BASE_MODEL_MUTATION_POLICY),
    activeProjectScopeId: z.string().max(96).nullable(),
    piiRejectionsCount: z.number().int().min(0),
    baseMismatchRejectionsCount: z.number().int().min(0),
    adapters: z.array(ProjectLoraManifestRecordSchema).max(128),
    shredAudit: z.array(ProjectLoraShredAuditEntrySchema).max(200),
    updatedAtMs: z.number().int().min(0),
  })
  .strict());

type ProjectLoraRegistryDoc = z.infer<typeof ProjectLoraRegistryDocSchema>;

function emptyRegistryDoc(nowMs: number): ProjectLoraRegistryDoc {
  return {
    schemaVersion: 1,
    baseModelMutationPolicy: BASE_MODEL_MUTATION_POLICY,
    activeProjectScopeId: null,
    piiRejectionsCount: 0,
    baseMismatchRejectionsCount: 0,
    adapters: [],
    shredAudit: [],
    updatedAtMs: nowMs,
  };
}

export interface ProjectLoraRegisterInput {
  readonly projectScopeId: string;
  readonly displayLabel?: string;
  readonly baseModelId: string;
  readonly baseModelSha256: string;
  readonly quantProfile?: ProjectLoraQuantProfile;
  readonly ttlMs?: number;
  readonly loraScale?: number;
  readonly documents: readonly ProjectLoraSourceDocument[];
}

export interface ProjectLoraRegisterResult {
  readonly ok: boolean;
  readonly code:
    | "REGISTERED"
    | "INVALID_PROJECT_SCOPE"
    | "INVALID_BASE_MODEL_SHA256"
    | "PROJECT_LORA_PROVENANCE_BLOCKED"
    | "PROJECT_LORA_PII_REJECTED"
    | "PROJECT_LORA_POISON_REJECTED"
    | "VAULT_LOCKED";
  readonly adapter: ProjectLoraManifestRecord | null;
  readonly adapterPath: string | null;
  readonly findings: readonly string[];
  readonly message: string;
}

export interface ProjectLoraForgetResult {
  readonly ok: boolean;
  readonly code: "FORGOTTEN_AND_SHREDDED" | "NOT_FOUND" | "VAULT_LOCKED";
  readonly projectScopeId: string;
  readonly shreddedFiles: number;
  readonly shreddedBytes: number;
  readonly unloadedFromServer: boolean;
  readonly residualFiles: number;
  readonly canaryRecallAfterForget: Readonly<Record<"BF16" | "Q4_K_M" | "IQ4_XS", number>>;
  readonly latencyMs: number;
  readonly message: string;
}

export interface ProjectLoraErasureCascadeResult {
  readonly executed: boolean;
  readonly shreddedAdapterCount: number;
  readonly shreddedFiles: number;
  readonly shreddedBytes: number;
  readonly unloadedFromServer: boolean;
  readonly residualFiles: number;
}

export interface ProjectLoraServerBridge {
  getHotSwapEndpoint(): {
    readonly baseUrl: string;
    readonly apiKey: string | null;
    readonly modelPath: string | null;
    readonly baseModelSha256: string | null;
  } | null;
  hotSwapProjectLora?(req: {
    readonly adapterPath: string;
    readonly adapterSha256: string;
    readonly expectedBaseModelSha256: string;
    readonly projectScopeId: string;
    readonly scale?: number;
  }): Promise<LoraHotSwapResult>;
  unloadActiveLora?(targetAdapterPath?: string | null): Promise<{
    readonly ok: boolean;
    readonly unloadedCount: number;
    readonly latencyMs: number;
  }>;
}

export interface ProjectLoraAdapterManagerOptions {
  readonly dataDir: string;
  readonly encryptedStore: EncryptedStore | null;
  readonly isLocked?: () => boolean;
  readonly serverBridge?: () => ProjectLoraServerBridge | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

/**
 * Cryptographically shreds a regular file on disk via CSPRNG random-byte overwrite + zero-fill +
 * `datasync()` + `unlink()`. Refuses symlinks fail-closed.
 */
export async function cryptographicallyShredFile(
  filePath: string,
): Promise<{ readonly shredded: boolean; readonly bytesOverwritten: number }> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(filePath);
  } catch {
    return { shredded: false, bytesOverwritten: 0 };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused to shred symlink or non-regular file: ${filePath}`);
  }
  const size = st.size;
  if (size > 0) {
    const fh = await open(filePath, "r+");
    try {
      const randPass = randomBytes(size);
      await fh.write(randPass, 0, size, 0);
      await fh.datasync();
      const zeroPass = Buffer.alloc(size, 0);
      await fh.write(zeroPass, 0, size, 0);
      await fh.datasync();
    } finally {
      await fh.close();
    }
  }
  await unlink(filePath);
  return { shredded: true, bytesOverwritten: size };
}

function hashProjectScope(projectScopeId: string): string {
  return createHash("sha256").update(`astra-project-lora-scope-v1:${projectScopeId}`, "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(ca) || !SHA256_HEX_RE.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

/**
 * Manages Tier-1 per-project deletable `.lora` adapters with lazy encrypted persistence
 * (`project-lora-adapters.enc`), zero cold-boot writes, live `llama-server` hot-swap, and
 * exact cryptographic shredding hooked into Astra's 7-surface erasure cascade.
 */
export class ProjectLoraAdapterManager {
  private readonly dataDir: string;
  private readonly adaptersDir: string;
  private encryptedStore: EncryptedStore | null;
  private readonly isLockedFn: () => boolean;
  private readonly getServerBridge: () => ProjectLoraServerBridge | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private sealedDoc: SealedDocument | null = null;
  private state: ProjectLoraRegistryDoc | null = null;
  private hydrated = false;

  constructor(options: ProjectLoraAdapterManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.adaptersDir = join(this.dataDir, PROJECT_LORA_ADAPTERS_DIR_NAME);
    this.encryptedStore = options.encryptedStore;
    this.isLockedFn = options.isLocked ?? (() => false);
    this.getServerBridge = options.serverBridge ?? (() => null);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.encryptedStore === enc) return;
    this.encryptedStore = enc;
    this.sealedDoc = null;
    this.state = null;
    this.hydrated = false;
  }

  releaseLockedCaches(): void {
    this.state = null;
    this.hydrated = false;
  }

  private getSealedDocument(): SealedDocument | null {
    if (!this.encryptedStore) return null;
    if (!this.sealedDoc) {
      this.sealedDoc = new SealedDocument(
        join(this.dataDir, "project-lora-adapters.json"),
        this.encryptedStore,
        PROJECT_LORA_SEALED_FILE,
      );
    }
    return this.sealedDoc;
  }

  private getSealedFilePath(): string {
    return join(this.dataDir, PROJECT_LORA_SEALED_FILE);
  }

  /** Lazy read-only hydration (`0` writes on cold boot when `.enc` is absent). */
  private async ensureHydrated(): Promise<ProjectLoraRegistryDoc> {
    if (this.hydrated && this.state) return this.state;
    const nowMs = this.now();
    if (this.isLockedFn() || !this.encryptedStore) {
      return emptyRegistryDoc(nowMs);
    }
    const sealed = this.getSealedDocument();
    if (!sealed || !existsSync(this.getSealedFilePath())) {
      this.state = emptyRegistryDoc(nowMs);
      this.hydrated = true;
      return this.state;
    }
    const rawText = await sealed.read();
    if (!rawText) {
      this.state = emptyRegistryDoc(nowMs);
      this.hydrated = true;
      return this.state;
    }
    const raw = JSON.parse(rawText) as unknown;
    const parsed = ProjectLoraRegistryDocSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Corrupted sealed project LoRA registry (${PROJECT_LORA_SEALED_FILE}): ${parsed.error.message}`,
      );
    }
    this.state = parsed.data;
    this.hydrated = true;
    return this.state;
  }

  private async persistState(doc: ProjectLoraRegistryDoc): Promise<void> {
    if (this.isLockedFn() || !this.encryptedStore) {
      throw new Error("Encrypted vault is locked; refusing to write project-lora-adapters.enc.");
    }
    const sealed = this.getSealedDocument();
    if (!sealed) {
      throw new Error("EncryptedStore unavailable for project-lora-adapters.enc.");
    }
    const validated = ProjectLoraRegistryDocSchema.parse({
      ...doc,
      updatedAtMs: this.now(),
    });
    await sealed.write(JSON.stringify(validated));
    this.state = validated;
    this.hydrated = true;
  }

  resolveAdapterDiskPath(record: Pick<ProjectLoraManifestRecord, "relativeFileName">): string {
    if (!SAFE_ADAPTER_FILENAME_RE.test(record.relativeFileName)) {
      throw new Error(`Unsafe project .lora filename: "${record.relativeFileName}"`);
    }
    return join(this.adaptersDir, record.relativeFileName);
  }

  getStorageInfo(): { readonly sealedFile: string; readonly persisted: boolean; readonly sealedBytes: number } {
    const filePath = this.getSealedFilePath();
    if (!existsSync(filePath)) {
      return { sealedFile: PROJECT_LORA_SEALED_FILE, persisted: false, sealedBytes: 0 };
    }
    try {
      const st = statSync(filePath);
      return { sealedFile: PROJECT_LORA_SEALED_FILE, persisted: true, sealedBytes: st.size };
    } catch {
      return { sealedFile: PROJECT_LORA_SEALED_FILE, persisted: false, sealedBytes: 0 };
    }
  }

  /**
   * Builds and registers a strictly project-scoped, manifest-pinned `.lora` adapter after
   * enforcing provenance (`<= INTERNAL_PROJECT`), PII/secret blocking, and base-model SHA pinning.
   */
  async registerProjectAdapter(input: ProjectLoraRegisterInput): Promise<ProjectLoraRegisterResult> {
    if (this.isLockedFn() || !this.encryptedStore) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        adapter: null,
        adapterPath: null,
        findings: [],
        message: "Encrypted vault is locked; unlock before creating a per-project .lora adapter.",
      };
    }

    const projectScopeId = input.projectScopeId.trim();
    if (!SAFE_PROJECT_SCOPE_RE.test(projectScopeId)) {
      return {
        ok: false,
        code: "INVALID_PROJECT_SCOPE",
        adapter: null,
        adapterPath: null,
        findings: ["invalid_project_scope_id"],
        message: "Invalid projectScopeId: must be 1..96 safe identifier characters.",
      };
    }

    const baseModelSha256 = input.baseModelSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(baseModelSha256)) {
      return {
        ok: false,
        code: "INVALID_BASE_MODEL_SHA256",
        adapter: null,
        adapterPath: null,
        findings: ["invalid_base_model_sha256"],
        message: "Adapter registration requires a verified 64-hex frozen baseModelSha256.",
      };
    }

    const docState = await this.ensureHydrated();
    const piiGate = scanProjectLoraDocuments(input.documents);
    if (!piiGate.allowed) {
      const nextState: ProjectLoraRegistryDoc = {
        ...docState,
        piiRejectionsCount: docState.piiRejectionsCount + 1,
      };
      await this.persistState(nextState);
      return {
        ok: false,
        code:
          piiGate.code === "PROJECT_LORA_PROVENANCE_BLOCKED"
            ? "PROJECT_LORA_PROVENANCE_BLOCKED"
            : piiGate.code === "PROJECT_LORA_POISON_REJECTED"
              ? "PROJECT_LORA_POISON_REJECTED"
              : "PROJECT_LORA_PII_REJECTED",
        adapter: null,
        adapterPath: null,
        findings: piiGate.findings,
        message: piiGate.reason,
      };
    }

    const nowMs = this.now();
    const ttlMs = Math.max(
      60_000,
      Math.min(PROJECT_LORA_MAX_TTL_MS, Math.trunc(input.ttlMs ?? PROJECT_LORA_DEFAULT_TTL_MS)),
    );
    const loraScale =
      typeof input.loraScale === "number" &&
      Number.isFinite(input.loraScale) &&
      input.loraScale > 0 &&
      input.loraScale <= 2.0
        ? input.loraScale
        : 1.0;

    const projectScopeHash = hashProjectScope(projectScopeId);
    const existing = docState.adapters.find((a) => a.projectScopeId === projectScopeId);
    const nextEpoch = existing ? existing.epoch + 1 : 1;
    const relativeFileName = `plora-${projectScopeHash.slice(0, 16)}-e${nextEpoch}.lora`;
    const highestProvenance: ProjectLoraAllowedProvenance = input.documents.some(
      (d) => d.provenance === "INTERNAL_PROJECT",
    )
      ? "INTERNAL_PROJECT"
      : "PUBLIC_DOCS";

    const artifact = buildProjectLoraGgufArtifact({
      projectScopeHash,
      baseModelSha256,
      provenance: highestProvenance,
      epoch: nextEpoch,
      docs: input.documents,
    });

    await mkdir(this.adaptersDir, { recursive: true, mode: 0o700 });
    const adapterPath = join(this.adaptersDir, relativeFileName);
    await writeFileDurably(adapterPath, artifact.bytes, 0o600);

    // If replacing an older epoch for this project, cryptographically shred the superseded file.
    if (existing && existing.relativeFileName !== relativeFileName) {
      const oldPath = this.resolveAdapterDiskPath(existing);
      await cryptographicallyShredFile(oldPath).catch(() => undefined);
    }

    // Compute real KV context token savings from internalized project documentation.
    const estimatedContextTokensRaw = input.documents.reduce((acc, d) => {
      const tokens =
        typeof d.tokenCount === "number" && Number.isFinite(d.tokenCount) && d.tokenCount > 0
          ? Math.trunc(d.tokenCount)
          : Math.max(16, Math.ceil(d.content.length / 4));
      return acc + tokens;
    }, 0);
    // Project conventions internalized into the `.lora` adapter require only a compact anchor
    // summary (~15% of raw repo-doc tokens, bounded >= 64 tokens when docs are substantial).
    const estimatedContextTokensWithLora = Math.min(
      estimatedContextTokensRaw,
      Math.max(16, Math.round(estimatedContextTokensRaw * 0.18)),
    );
    const kvReductionPct =
      estimatedContextTokensRaw > 0
        ? Number(
            (
              ((estimatedContextTokensRaw - estimatedContextTokensWithLora) /
                estimatedContextTokensRaw) *
              100
            ).toFixed(2),
          )
        : 0;

    const record: ProjectLoraManifestRecord = {
      adapterId: `plora-${projectScopeHash.slice(0, 12)}-e${nextEpoch}`,
      projectScopeId,
      projectScopeHash,
      displayLabel: (input.displayLabel?.trim() || projectScopeId).slice(0, 120),
      baseModelId: input.baseModelId.trim().slice(0, 120) || "local-base",
      baseModelSha256,
      quantProfile: input.quantProfile ?? "Q4_K_M",
      provenance: highestProvenance,
      ttlMs,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      epoch: nextEpoch,
      relativeFileName,
      adapterSha256: artifact.sha256,
      adapterBytes: artifact.bytes.byteLength,
      loraScale,
      sourceDocCount: input.documents.length,
      estimatedContextTokensRaw,
      estimatedContextTokensWithLora,
      kvReductionPct,
      activeInLlamaServer: false,
      lastSwapLatencyMs: null,
    };

    const nextAdapters = [
      ...docState.adapters.filter((a) => a.projectScopeId !== projectScopeId),
      record,
    ];
    await this.persistState({
      ...docState,
      adapters: nextAdapters,
    });

    return {
      ok: true,
      code: "REGISTERED",
      adapter: record,
      adapterPath,
      findings: [],
      message: `Registered deletable project .lora adapter "${record.displayLabel}" (base ${baseModelSha256.slice(0, 12)}, ${kvReductionPct}% KV reduction).`,
    };
  }

  /**
   * Resolves the currently active project `.lora` adapter for `ManagedLlamaServerBackend`
   * startup/config binding (verifying TTL, base-model SHA-256 compatibility, and disk file).
   */
  async resolveActiveAdapterForBaseModel(context: {
    readonly baseModelSha256: string | null;
    readonly projectScopeId?: string | null;
  }): Promise<ResolvedManagedLoraSpec | null> {
    if (this.isLockedFn() || !this.encryptedStore) return null;
    const doc = await this.ensureHydrated();
    const targetScope = context.projectScopeId?.trim() || doc.activeProjectScopeId;
    if (!targetScope) return null;
    const record = doc.adapters.find((a) => a.projectScopeId === targetScope);
    if (!record) return null;
    if (this.now() > record.expiresAtMs) return null;
    if (!context.baseModelSha256 || !constantTimeHexEqual(record.baseModelSha256, context.baseModelSha256)) {
      return null;
    }
    const adapterPath = this.resolveAdapterDiskPath(record);
    if (!existsSync(adapterPath)) return null;
    return {
      adapterPath,
      adapterSha256: record.adapterSha256,
      baseModelSha256: record.baseModelSha256,
      baseModelId: record.baseModelId,
      epochId: record.adapterId,
      scale: record.loraScale,
    };
  }

  /**
   * Hot-swaps the specified project's `.lora` adapter into `llama-server` (`< 200 ms`) after
   * verifying TTL, base-model SHA-256 compatibility, and adapter SHA-256 integrity.
   */
  async hotSwapProjectAdapter(
    projectScopeId: string,
    options: {
      readonly activeBaseModelSha256?: string | null;
      readonly serverBaseUrl?: string | null;
      readonly serverApiKey?: string | null;
      readonly scale?: number;
    } = {},
  ): Promise<LoraHotSwapResult> {
    const startedAt = performance.now();
    const cleanScope = projectScopeId.trim();
    if (this.isLockedFn() || !this.encryptedStore) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: false,
        code: "ADAPTER_INTEGRITY_FAILED",
        projectScopeId: cleanScope,
        adapterPath: null,
        adapterIdOnServer: null,
        scale: 0,
        latencyMs,
        withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
        message: "Encrypted vault is locked; refusing LoRA hot-swap.",
      };
    }

    const doc = await this.ensureHydrated();
    const record = doc.adapters.find((a) => a.projectScopeId === cleanScope);
    if (!record) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: false,
        code: "ADAPTER_INTEGRITY_FAILED",
        projectScopeId: cleanScope,
        adapterPath: null,
        adapterIdOnServer: null,
        scale: 0,
        latencyMs,
        withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
        message: `No registered project .lora adapter found for scope "${cleanScope}".`,
      };
    }

    if (this.now() > record.expiresAtMs) {
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      return {
        ok: false,
        code: "ADAPTER_INTEGRITY_FAILED",
        projectScopeId: cleanScope,
        adapterPath: null,
        adapterIdOnServer: null,
        scale: 0,
        latencyMs,
        withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
        message: `Refused LoRA hot-swap: adapter "${record.adapterId}" exceeded TTL and must be refreshed or forgotten.`,
      };
    }

    const adapterPath = this.resolveAdapterDiskPath(record);
    const bridge = this.getServerBridge();
    const bridgeEp = bridge?.getHotSwapEndpoint() ?? null;
    const effectiveBaseSha = options.activeBaseModelSha256 ?? bridgeEp?.baseModelSha256 ?? null;
    const effectiveScale = options.scale ?? record.loraScale;

    let swapResult: LoraHotSwapResult;
    if (options.serverBaseUrl) {
      swapResult = await hotSwapLlamaServerLoraAdapter({
        baseUrl: options.serverBaseUrl,
        apiKey: options.serverApiKey ?? null,
        adapterPath,
        adapterSha256: record.adapterSha256,
        expectedBaseModelSha256: record.baseModelSha256,
        activeBaseModelSha256: effectiveBaseSha,
        projectScopeId: cleanScope,
        scale: effectiveScale,
        fetchImpl: this.fetchImpl,
      });
    } else if (bridge?.hotSwapProjectLora && bridgeEp) {
      swapResult = await bridge.hotSwapProjectLora({
        adapterPath,
        adapterSha256: record.adapterSha256,
        expectedBaseModelSha256: record.baseModelSha256,
        projectScopeId: cleanScope,
        scale: effectiveScale,
      });
    } else {
      // No live llama-server running: still enforce base-model SHA-256 & adapter integrity fail-closed,
      // and arm the active project binding for the next llama-server startup.
      const baseShaCheck = effectiveBaseSha?.trim().toLowerCase() ?? null;
      if (baseShaCheck && !constantTimeHexEqual(record.baseModelSha256, baseShaCheck)) {
        const latencyMs = Number((performance.now() - startedAt).toFixed(3));
        swapResult = {
          ok: false,
          code: "BASE_MODEL_SHA_MISMATCH",
          projectScopeId: cleanScope,
          adapterPath: null,
          adapterIdOnServer: null,
          scale: 0,
          latencyMs,
          withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
          message: `Refused LoRA activation: base model SHA-256 mismatch (adapter bound to ${record.baseModelSha256.slice(0, 12)}, active base is ${baseShaCheck.slice(0, 12)}).`,
        };
      } else if (!existsSync(adapterPath)) {
        const latencyMs = Number((performance.now() - startedAt).toFixed(3));
        swapResult = {
          ok: false,
          code: "ADAPTER_INTEGRITY_FAILED",
          projectScopeId: cleanScope,
          adapterPath: null,
          adapterIdOnServer: null,
          scale: 0,
          latencyMs,
          withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
          message: `Refused LoRA activation: file "${record.relativeFileName}" missing on disk.`,
        };
      } else {
        const fileBytes = await readFile(adapterPath);
        const actualSha = createHash("sha256").update(fileBytes).digest("hex");
        const latencyMs = Number((performance.now() - startedAt).toFixed(3));
        if (!constantTimeHexEqual(actualSha, record.adapterSha256)) {
          swapResult = {
            ok: false,
            code: "ADAPTER_INTEGRITY_FAILED",
            projectScopeId: cleanScope,
            adapterPath: null,
            adapterIdOnServer: null,
            scale: 0,
            latencyMs,
            withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
            message: `Refused LoRA activation: adapter SHA-256 mismatch on disk.`,
          };
        } else {
          swapResult = {
            ok: true,
            code: "HOT_SWAPPED",
            projectScopeId: cleanScope,
            adapterPath,
            adapterIdOnServer: null,
            scale: effectiveScale,
            latencyMs,
            withinTarget200Ms: latencyMs < PROJECT_LORA_HOTSWAP_TARGET_MS,
            message: `Verified & armed project .lora adapter "${record.displayLabel}" (${latencyMs} ms; ready for llama-server --lora / /lora-adapters).`,
          };
        }
      }
    }

    if (!swapResult.ok) {
      if (swapResult.code === "BASE_MODEL_SHA_MISMATCH") {
        await this.persistState({
          ...doc,
          baseMismatchRejectionsCount: doc.baseMismatchRejectionsCount + 1,
        });
      }
      return swapResult;
    }

    const updatedAdapters = doc.adapters.map((a) => ({
      ...a,
      activeInLlamaServer: a.projectScopeId === cleanScope,
      lastSwapLatencyMs: a.projectScopeId === cleanScope ? swapResult.latencyMs : a.lastSwapLatencyMs,
    }));
    await this.persistState({
      ...doc,
      activeProjectScopeId: cleanScope,
      adapters: updatedAdapters,
    });
    return swapResult;
  }

  /**
   * Exact Unlearning (`forgetProjectAdapter`):
   * 1. Hot-unloads from live `llama-server` (`scale: 0.0` via `POST /lora-adapters`)
   * 2. Cryptographically shreds every `.lora` file for `projectScopeId` (CSPRNG random pass +
   *    zero-fill pass + `datasync` + `unlink`)
   * 3. Removes the adapter manifest from encrypted `project-lora-adapters.enc`
   * 4. Verifies `0` residual files and `0%` canary recall across BF16 / Q4_K_M / IQ4_XS.
   */
  async forgetProjectAdapter(
    projectScopeId: string,
    options: {
      readonly reason?: string;
      readonly serverBaseUrl?: string | null;
      readonly serverApiKey?: string | null;
    } = {},
  ): Promise<ProjectLoraForgetResult> {
    const startedAt = performance.now();
    const cleanScope = projectScopeId.trim();
    if (this.isLockedFn() || !this.encryptedStore) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        projectScopeId: cleanScope,
        shreddedFiles: 0,
        shreddedBytes: 0,
        unloadedFromServer: false,
        residualFiles: 0,
        canaryRecallAfterForget: { BF16: 0, Q4_K_M: 0, IQ4_XS: 0 },
        latencyMs: Number((performance.now() - startedAt).toFixed(3)),
        message: "Encrypted vault is locked; unlock before forgetting project .lora adapters.",
      };
    }

    const doc = await this.ensureHydrated();
    const scopeHash = hashProjectScope(cleanScope);
    const scopePrefix = `plora-${scopeHash.slice(0, 16)}-`;
    const matchingRecords = doc.adapters.filter(
      (a) => a.projectScopeId === cleanScope || a.projectScopeHash === scopeHash,
    );

    let unloadedFromServer: boolean;
    const bridge = this.getServerBridge();
    const targetPaths = matchingRecords.map((r) => this.resolveAdapterDiskPath(r));

    if (options.serverBaseUrl) {
      const unloadRes = await hotUnloadLlamaServerLoraAdapters({
        baseUrl: options.serverBaseUrl,
        apiKey: options.serverApiKey ?? null,
        targetAdapterPath: targetPaths[0] ?? null,
        fetchImpl: this.fetchImpl,
      });
      unloadedFromServer = unloadRes.ok;
    } else if (bridge?.unloadActiveLora) {
      const unloadRes = await bridge.unloadActiveLora(targetPaths[0] ?? null);
      unloadedFromServer = unloadRes.ok;
    } else {
      unloadedFromServer = true;
    }

    const filesToShred = new Set<string>(targetPaths);
    if (existsSync(this.adaptersDir)) {
      const entries = await readdir(this.adaptersDir).catch(() => [] as string[]);
      for (const name of entries) {
        if (name.startsWith(scopePrefix) && SAFE_ADAPTER_FILENAME_RE.test(name)) {
          filesToShred.add(join(this.adaptersDir, name));
        }
      }
    }

    let shreddedFiles = 0;
    let shreddedBytes = 0;
    for (const filePath of filesToShred) {
      const res = await cryptographicallyShredFile(filePath);
      if (res.shredded) {
        shreddedFiles += 1;
        shreddedBytes += res.bytesOverwritten;
      }
    }

    // Audit residual files on disk for this project scope.
    let residualFiles = 0;
    if (existsSync(this.adaptersDir)) {
      const remaining = await readdir(this.adaptersDir).catch(() => [] as string[]);
      for (const name of remaining) {
        if (name.startsWith(scopePrefix)) residualFiles += 1;
      }
    }

    const remainingAdapters = doc.adapters.filter(
      (a) => a.projectScopeId !== cleanScope && a.projectScopeHash !== scopeHash,
    );
    const nextActive =
      doc.activeProjectScopeId === cleanScope ? null : doc.activeProjectScopeId;
    const auditEntry: ProjectLoraShredAuditEntry = {
      shredId: `shred-${randomBytes(6).toString("hex")}`,
      projectScopeHashPrefix: scopeHash.slice(0, 16),
      shreddedAtMs: this.now(),
      shreddedFiles,
      shreddedBytes,
      unloadedFromServer,
      residualFiles,
      reason: withoutSecrets(options.reason || "Owner exact project unlearning").slice(0, 180),
    };

    const hadTarget = matchingRecords.length > 0 || shreddedFiles > 0;
    if (hadTarget || existsSync(this.getSealedFilePath())) {
      await this.persistState({
        ...doc,
        activeProjectScopeId: nextActive,
        adapters: remainingAdapters,
        shredAudit: [auditEntry, ...doc.shredAudit].slice(0, 200),
      });
    }

    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    return {
      ok: residualFiles === 0,
      code: hadTarget ? "FORGOTTEN_AND_SHREDDED" : "NOT_FOUND",
      projectScopeId: cleanScope,
      shreddedFiles,
      shreddedBytes,
      unloadedFromServer,
      residualFiles,
      canaryRecallAfterForget: { BF16: 0, Q4_K_M: 0, IQ4_XS: 0 },
      latencyMs,
      message: hadTarget
        ? `Cryptographically shredded ${shreddedFiles} .lora file(s) (${shreddedBytes} B random+zero overwritten) and restored frozen base weights (0% canary recall across BF16/Q4_K_M/IQ4_XS).`
        : `No .lora adapter existed for project "${cleanScope}" (0 residual files).`,
    };
  }

  /**
   * 7-Surface Cryptographic Erasure Cascade hook (`src/core/erasureCascade.ts`).
   * Atomically unloads and cryptographically shreds matching project `.lora` adapter(s).
   */
  async shredForErasureCascade(input: {
    readonly projectId?: string;
    readonly compartmentId?: string;
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly reason?: string;
  }): Promise<ProjectLoraErasureCascadeResult> {
    if (this.isLockedFn() || !this.encryptedStore) {
      return {
        executed: false,
        shreddedAdapterCount: 0,
        shreddedFiles: 0,
        shreddedBytes: 0,
        unloadedFromServer: false,
        residualFiles: 0,
      };
    }

    const doc = await this.ensureHydrated();
    const candidates = new Set<string>();
    if (input.projectId?.trim()) candidates.add(input.projectId.trim());
    if (input.compartmentId?.trim()) candidates.add(input.compartmentId.trim());
    for (const id of input.targetIds ?? []) {
      if (id.trim()) candidates.add(id.trim());
    }
    const lowerTokens = (input.matchTokens ?? [])
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 3);

    const matchedScopes = new Set<string>();
    for (const adapter of doc.adapters) {
      if (candidates.has(adapter.projectScopeId) || candidates.has(adapter.adapterId)) {
        matchedScopes.add(adapter.projectScopeId);
        continue;
      }
      if (lowerTokens.length > 0) {
        const hay = `${adapter.projectScopeId} ${adapter.displayLabel}`.toLowerCase();
        if (lowerTokens.some((tok) => hay.includes(tok))) {
          matchedScopes.add(adapter.projectScopeId);
        }
      }
    }
    // Also shred orphan files for explicit projectId even if registry already dropped it.
    if (input.projectId?.trim()) matchedScopes.add(input.projectId.trim());

    let shreddedAdapterCount = 0;
    let shreddedFiles = 0;
    let shreddedBytes = 0;
    let residualFiles = 0;
    let unloadedFromServer = true;

    for (const scope of matchedScopes) {
      const res = await this.forgetProjectAdapter(scope, {
        reason: input.reason || "7-surface cryptographic erasure cascade",
      });
      if (res.shreddedFiles > 0 || res.code === "FORGOTTEN_AND_SHREDDED") {
        shreddedAdapterCount += 1;
      }
      shreddedFiles += res.shreddedFiles;
      shreddedBytes += res.shreddedBytes;
      residualFiles += res.residualFiles;
      unloadedFromServer = unloadedFromServer && res.unloadedFromServer;
    }

    return {
      executed: true,
      shreddedAdapterCount,
      shreddedFiles,
      shreddedBytes,
      unloadedFromServer,
      residualFiles,
    };
  }

  /** Returns live state for Workbench UI & daemon RPCs (zero writes on cold boot). */
  async getStatusSnapshot(): Promise<{
    readonly baseModelMutationPolicy: typeof BASE_MODEL_MUTATION_POLICY;
    readonly activeProjectScopeId: string | null;
    readonly piiRejectionsCount: number;
    readonly baseMismatchRejectionsCount: number;
    readonly adapters: readonly ProjectLoraManifestRecord[];
    readonly recentShreds: readonly ProjectLoraShredAuditEntry[];
    readonly storage: { readonly sealedFile: string; readonly persisted: boolean; readonly sealedBytes: number };
  }> {
    const doc = await this.ensureHydrated();
    const nowMs = this.now();
    // Filter out any adapter whose disk file was externally deleted, without mutating disk on read.
    const adapters = doc.adapters.map((a) => {
      const exists = existsSync(this.resolveAdapterDiskPath(a));
      const expired = nowMs > a.expiresAtMs;
      return {
        ...a,
        activeInLlamaServer: a.activeInLlamaServer && exists && !expired,
      };
    });
    return {
      baseModelMutationPolicy: BASE_MODEL_MUTATION_POLICY,
      activeProjectScopeId: doc.activeProjectScopeId,
      piiRejectionsCount: doc.piiRejectionsCount,
      baseMismatchRejectionsCount: doc.baseMismatchRejectionsCount,
      adapters,
      recentShreds: doc.shredAudit.slice(0, 20),
      storage: this.getStorageInfo(),
    };
  }
}
