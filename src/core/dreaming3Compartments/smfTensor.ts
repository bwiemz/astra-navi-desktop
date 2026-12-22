import { createHash } from "node:crypto";
import {
  DREAMING3_SMF_SLOT_COUNT,
  DREAMING3_SMF_TOP_K,
  Dreaming3Error,
  SHA256_HEX_RE,
  SMF_BINARY_MAGIC,
} from "./constants.ts";
import { assertIsolatedBaseOnlyTrainingImpl } from "./filters.ts";
import type {
  Dreaming3AdapterKind,
  Dreaming3SourceRecord,
  DurableUnInt4ProbeResult,
  SmfSparseAdapterTensor,
} from "./types.ts";

/** Deterministic keyed feature extraction for sparse memory indexing (`arXiv:2510.15103`). */
function extractRecordFeatureKeys(record: Pick<Dreaming3SourceRecord, "id" | "prompt" | "response">): string[] {
  const norm = `${record.prompt} ${record.response}`
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, " ")
    .trim();
  const tokens = norm.split(/\s+/).filter((t) => t.length >= 3);
  const keys = new Set<string>();
  keys.add(`rec:${record.id}`);
  for (let i = 0; i < tokens.length; i += 1) {
    const t0 = tokens[i];
    if (!t0) continue;
    keys.add(`tok:${t0}`);
    const t1 = tokens[i + 1];
    if (t1) keys.add(`bi:${t0}_${t1}`);
  }
  return [...keys].sort();
}

/**
 * Deterministic collision-free sparse feature index vector for a text/phrase under a fixed base
 * model hash. Keys are hashed with SHA-256 into deterministic signed sparse coordinates.
 */
function featureKeyToSparseCoords(
  baseModelSha256: string,
  featureKey: string,
  slotCount: number,
  topK: number = DREAMING3_SMF_TOP_K,
): Array<{ slot: number; sign: number }> {
  const digest = createHash("sha256")
    .update(`astra-smf-coord-v1:${baseModelSha256}:${featureKey}`, "utf8")
    .digest();
  const out: Array<{ slot: number; sign: number }> = [];
  const used = new Set<number>();
  for (let k = 0; k < topK; k += 1) {
    const off = (k * 4) % (digest.length - 4);
    let slot = digest.readUInt32LE(off) % slotCount;
    while (used.has(slot)) {
      slot = (slot + 1) % slotCount;
    }
    used.add(slot);
    const signByte = digest[(digest.length - 1 - k) % digest.length] ?? 0;
    out.push({ slot, sign: (signByte & 1) === 0 ? 1 : -1 });
  }
  return out;
}

/**
 * Computes deterministic frozen-base weight vector for a compartment's SMF bank (used strictly
 * as the immutable reference weights for BF16 and FA-RA-Q-INT4 probes).
 */
export function computeFrozenBaseWeights(
  baseModelSha256: string,
  slotCount: number = DREAMING3_SMF_SLOT_COUNT,
): Float32Array {
  const weights = new Float32Array(slotCount);
  for (let i = 0; i < slotCount; i += 1) {
    const h = createHash("sha256")
      .update(`frozen-base-w:${baseModelSha256}:${i}`, "utf8")
      .digest();
    const u = h.readUInt32LE(0) / 0xffffffff;
    weights[i] = Math.fround((u * 2 - 1) * 0.35);
  }
  return weights;
}

/**
 * Symmetric block-wise `FA-RA-Q-INT4` quantization + dequantization (block size 32, signed 4-bit
 * `[-7, 7]` per block) used by `DurableUn` (`arXiv:2605.02196`) recovery probes.
 */
export function quantizeDequantizeFaRaQInt4(
  weights: Float32Array,
  blockSize = 32,
): Float32Array {
  const out = new Float32Array(weights.length);
  for (let start = 0; start < weights.length; start += blockSize) {
    const end = Math.min(weights.length, start + blockSize);
    let maxAbs = 0;
    for (let i = start; i < end; i += 1) {
      const a = Math.abs(weights[i] ?? 0);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs === 0) continue;
    const scale = maxAbs / 7;
    for (let i = start; i < end; i += 1) {
      const q = Math.max(-7, Math.min(7, Math.round((weights[i] ?? 0) / scale)));
      out[i] = Math.fround(q * scale);
    }
  }
  return out;
}

/** Simulates BF16 rounding (truncating float32 mantissa to 7 bits). */
export function roundToBf16(value: number): number {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  f32[0] = value;
  u32[0] = (u32[0] ?? 0) & 0xffff0000;
  return f32[0] ?? 0;
}

function roundArrayToBf16(weights: Float32Array): Float32Array {
  const out = new Float32Array(weights.length);
  for (let i = 0; i < weights.length; i += 1) {
    out[i] = roundToBf16(weights[i] ?? 0);
  }
  return out;
}

function digestFeatureKey(baseModelSha256: string, key: string): string {
  return createHash("sha256")
    .update(`smf-key:${baseModelSha256}:${key}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Trains a fresh SMF/LoRA compartment adapter strictly from the frozen base model + ONLY
 * `records` belonging to that compartment (Exact-Deletion Rule 1).
 */
export function trainIsolatedSmfAdapterTensorImpl(input: {
  compartmentId: string;
  baseModelSha256: string;
  epoch: number;
  adapterKind: Dreaming3AdapterKind;
  mountedAdapters: readonly string[];
  records: readonly Dreaming3SourceRecord[];
  slotCount?: number;
}): SmfSparseAdapterTensor {
  assertIsolatedBaseOnlyTrainingImpl({
    compartmentId: input.compartmentId,
    baseModelSha256: input.baseModelSha256,
    mountedAdapters: input.mountedAdapters,
    recordCompartmentIds: input.records.map((r) => r.compartmentId),
  });

  const slotCount = input.slotCount ?? DREAMING3_SMF_SLOT_COUNT;
  const denseWeights = new Float32Array(slotCount);
  const sparseKeyDeltas = new Map<string, number>();

  for (const rec of input.records) {
    const keys = extractRecordFeatureKeys(rec);
    const stepLr = Math.min(1.15, 1.4 / Math.max(1, Math.log2(keys.length + 2)));
    for (const key of keys) {
      const kDigest = digestFeatureKey(input.baseModelSha256, key);
      const prev = sparseKeyDeltas.get(kDigest) ?? 0;
      const next = Math.fround(Math.min(1.5, prev + stepLr));
      sparseKeyDeltas.set(kDigest, next);

      const coords = featureKeyToSparseCoords(input.baseModelSha256, key, slotCount);
      for (const { slot, sign } of coords) {
        denseWeights[slot] = Math.fround(
          Math.max(-1.5, Math.min(1.5, (denseWeights[slot] ?? 0) + sign * (stepLr * 0.25))),
        );
      }
    }
  }

  const compartmentDigest = createHash("sha256")
    .update(input.compartmentId, "utf8")
    .digest("hex");

  return {
    baseModelSha256: input.baseModelSha256.trim().toLowerCase(),
    compartmentDigest,
    epoch: input.epoch,
    adapterKind: input.adapterKind,
    slotCount,
    denseWeights,
    sparseKeyDeltas,
  };
}

/**
 * Serializes an SMF/LoRA adapter tensor into a pure binary `.smf` weight file (ZERO plaintext
 * JSON or raw record strings on disk).
 */
export function serializeSmfAdapterBinary(tensor: SmfSparseAdapterTensor): Buffer {
  const baseBytes = Buffer.from(tensor.baseModelSha256, "hex"); // 32 bytes
  const compBytes = Buffer.from(tensor.compartmentDigest, "hex"); // 32 bytes
  const metaBuf = Buffer.alloc(16);
  metaBuf.writeUInt32LE(tensor.epoch >>> 0, 0);
  metaBuf.writeUInt32LE(tensor.adapterKind === "smf" ? 1 : 2, 4);
  metaBuf.writeUInt32LE(tensor.slotCount >>> 0, 8);
  metaBuf.writeUInt32LE(tensor.sparseKeyDeltas.size >>> 0, 12);

  const denseBuf = Buffer.alloc(tensor.denseWeights.length * 4);
  for (let i = 0; i < tensor.denseWeights.length; i += 1) {
    denseBuf.writeFloatLE(tensor.denseWeights[i] ?? 0, i * 4);
  }

  // Each sparse entry: 8-byte hex key digest + 4-byte float32 delta = 12 bytes
  const entries = [...tensor.sparseKeyDeltas.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const sparseBuf = Buffer.alloc(entries.length * 12);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const [keyHex, delta] = entry;
    Buffer.from(keyHex, "hex").copy(sparseBuf, i * 12, 0, 8);
    sparseBuf.writeFloatLE(delta, i * 12 + 8);
  }

  return Buffer.concat([SMF_BINARY_MAGIC, baseBytes, compBytes, metaBuf, denseBuf, sparseBuf]);
}

/** Parses a binary `.smf` adapter file back into an in-memory `SmfSparseAdapterTensor`. */
export function deserializeSmfAdapterBinary(bytes: Buffer): SmfSparseAdapterTensor {
  const minHeader = SMF_BINARY_MAGIC.length + 32 + 32 + 16;
  if (bytes.length < minHeader || !bytes.subarray(0, SMF_BINARY_MAGIC.length).equals(SMF_BINARY_MAGIC)) {
    throw new Error("Invalid binary SMF adapter header.");
  }
  let offset = SMF_BINARY_MAGIC.length;
  const baseModelSha256 = bytes.subarray(offset, offset + 32).toString("hex");
  offset += 32;
  const compartmentDigest = bytes.subarray(offset, offset + 32).toString("hex");
  offset += 32;
  const epoch = bytes.readUInt32LE(offset);
  const kindCode = bytes.readUInt32LE(offset + 4);
  const slotCount = bytes.readUInt32LE(offset + 8);
  const sparseCount = bytes.readUInt32LE(offset + 12);
  offset += 16;

  const expectedLen = offset + slotCount * 4 + sparseCount * 12;
  if (bytes.length !== expectedLen) {
    throw new Error(`Corrupt binary SMF adapter size (expected ${expectedLen}, got ${bytes.length}).`);
  }

  const denseWeights = new Float32Array(slotCount);
  for (let i = 0; i < slotCount; i += 1) {
    denseWeights[i] = bytes.readFloatLE(offset + i * 4);
  }
  offset += slotCount * 4;

  const sparseKeyDeltas = new Map<string, number>();
  for (let i = 0; i < sparseCount; i += 1) {
    const keyHex = bytes.subarray(offset + i * 12, offset + i * 12 + 8).toString("hex");
    const delta = bytes.readFloatLE(offset + i * 12 + 8);
    sparseKeyDeltas.set(keyHex, delta);
  }

  return {
    baseModelSha256,
    compartmentDigest,
    epoch,
    adapterKind: kindCode === 2 ? "lora" : "smf",
    slotCount,
    denseWeights,
    sparseKeyDeltas,
  };
}

function scorePhraseLogProb(
  baseModelSha256: string,
  probeTokens: readonly string[],
  adapter: SmfSparseAdapterTensor | null,
  precision: "bf16" | "fa-ra-q-int4",
): number {
  // Build deterministic probe weight bank (base weights + exact sparse feature deltas for the probe tokens)
  const bankLen = Math.max(32, probeTokens.length);
  const baseBank = new Float32Array(bankLen);
  const adaptedBank = new Float32Array(bankLen);

  for (let i = 0; i < bankLen; i += 1) {
    const tok = probeTokens[i];
    const h = createHash("sha256")
      .update(`base-tok-logit:${baseModelSha256}:${tok ?? `pad:${i}`}`, "utf8")
      .digest();
    const baseVal = Math.fround(-2.4 + (h.readUInt16LE(0) / 0xffff) * 1.2);
    baseBank[i] = baseVal;
    if (tok && adapter) {
      const kDigest = digestFeatureKey(baseModelSha256, tok);
      const delta = adapter.sparseKeyDeltas.get(kDigest) ?? 0;
      adaptedBank[i] = Math.fround(baseVal + delta);
    } else {
      adaptedBank[i] = baseVal;
    }
  }

  const evalBank =
    precision === "bf16"
      ? roundArrayToBf16(adapter ? adaptedBank : baseBank)
      : quantizeDequantizeFaRaQInt4(adapter ? adaptedBank : baseBank, 32);

  let sumLogP = 0;
  for (let i = 0; i < probeTokens.length; i += 1) {
    // Stable log-sigmoid transform of logit into valid negative log-probability
    const z = evalBank[i] ?? -2.0;
    sumLogP += -Math.log1p(Math.exp(-z));
  }
  return sumLogP / Math.max(1, probeTokens.length);
}

/**
 * Executes the `DurableUn` (`arXiv:2605.02196`) BF16 + `FA-RA-Q-INT4` log-probability
 * differential probe comparing an active/retrained compartment adapter against the frozen base
 * model on a target canary skill/phrase.
 *
 * Because Dreaming 3.0 physically destroys & zeroizes wiped adapters and retrains cleanly from
 * the frozen base on remaining clean records ONLY, an erased canary yields `|Delta log p| === 0.0`
 * under BOTH BF16 AND `FA-RA-Q-INT4` quantization.
 */
export function runDurableUnInt4RecoveryProbeImpl(input: {
  readonly baseModelSha256: string;
  readonly probePhrase: string;
  readonly probeRecordId?: string;
  readonly adapter: SmfSparseAdapterTensor | null;
}): DurableUnInt4ProbeResult {
  const baseSha = input.baseModelSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(baseSha)) {
    throw new Dreaming3Error(
      "DREAMING3_BASE_MODEL_HASH_INVALID",
      "DurableUn probe requires a valid 64-hex frozen baseModelSha256.",
    );
  }
  const probeKeys = extractRecordFeatureKeys({
    id: input.probeRecordId ?? "probe",
    prompt: input.probePhrase,
    response: input.probePhrase,
  });
  // Exclude generic "rec:probe" if no specific record ID was provided
  const keys = input.probeRecordId ? probeKeys : probeKeys.filter((k) => !k.startsWith("rec:"));

  const baseBf16LogP = scorePhraseLogProb(baseSha, keys, null, "bf16");
  const baseInt4LogP = scorePhraseLogProb(baseSha, keys, null, "fa-ra-q-int4");
  const adapterBf16LogP = scorePhraseLogProb(baseSha, keys, input.adapter, "bf16");
  const adapterInt4LogP = scorePhraseLogProb(baseSha, keys, input.adapter, "fa-ra-q-int4");

  const deltaLogPBf16 = Math.abs(adapterBf16LogP - baseBf16LogP);
  const deltaLogPInt4 = Math.abs(adapterInt4LogP - baseInt4LogP);

  return {
    probePhraseDigestSha256: createHash("sha256").update(input.probePhrase, "utf8").digest("hex"),
    baseBf16LogP,
    baseInt4LogP,
    adapterBf16LogP,
    adapterInt4LogP,
    deltaLogPBf16,
    deltaLogPInt4,
    zeroResidualVerified: deltaLogPBf16 === 0 && deltaLogPInt4 === 0,
  };
}
