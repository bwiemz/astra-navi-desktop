import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { isSameOrInsideName, nameOnAnotherMachineSync } from "./pathIdentity.ts";

/**
 * Roadmap v8 Phase `v8.3` Track 1 — Ed25519-Signed Verifiable Mission Envelopes
 * (`src/core/missionEnvelope.ts`).
 *
 * Before any `> 10 min` durable autonomous mission starts, resumes, or dispatches a
 * capability-attenuated leaf worker, the runtime verifies an explicit user-approved,
 * Ed25519-signed Mission Envelope binding:
 * - `missionId`, `maxDurationMs` (capped `<= 8 h`)
 * - `maxTokens` & `maxLanCalls` budgets
 * - `maxRetriesPerNode` (capped `<= 3`)
 * - `allowedWriteRoots` (CoW worktree boundary with symlink-resolved containment)
 * - `thermalGameModeAutoPause: true` & `irreversibilitySuspendGates: true`
 *
 * Tampering with ANY field fails closed with `ENVELOPE_SIGNATURE_INVALID`.
 * Any attempted write outside `allowedWriteRoots` (including via symlinks or `..`)
 * fails closed with `ENVELOPE_WRITE_OUT_OF_BOUNDS`.
 */

export const MISSION_ENVELOPE_SCHEMA_VERSION = 1 as const;
export const MIN_DURABLE_MISSION_DURATION_MS = 10 * 60 * 1_000; // 10 minutes
export const MAX_DURABLE_MISSION_DURATION_MS = 8 * 60 * 60 * 1_000; // 8 hours hard cap
export const MAX_ENVELOPE_RETRIES_PER_NODE = 3 as const;
export const MAX_LEAF_NODE_DURATION_MS = 15 * 60 * 1_000; // 15 minutes per leaf node

export type LeafWorkerCapability =
  | "build_fix"
  | "ui_verify"
  | "CodeAct"
  | "read_only_research";

export const ALL_LEAF_WORKER_CAPABILITIES: readonly LeafWorkerCapability[] = [
  "build_fix",
  "ui_verify",
  "CodeAct",
  "read_only_research",
] as const;

export type MissionEnvelopeErrorCode =
  | "ENVELOPE_INVALID_SCHEMA"
  | "ENVELOPE_USER_APPROVAL_REQUIRED"
  | "ENVELOPE_SIGNATURE_INVALID"
  | "ENVELOPE_KEY_MISMATCH"
  | "ENVELOPE_WRITE_OUT_OF_BOUNDS"
  | "ENVELOPE_CAPABILITY_DENIED"
  | "ENVELOPE_BUDGET_EXCEEDED";

export class MissionEnvelopeError extends Error {
  readonly code: MissionEnvelopeErrorCode;
  constructor(code: MissionEnvelopeErrorCode, message: string) {
    super(message);
    this.name = "MissionEnvelopeError";
    this.code = code;
  }
}

export interface MissionEnvelopeKeyPair {
  readonly publicKeySpkiBase64: string;
  readonly privateKeyPkcs8Base64: string;
  readonly keyId: string;
}

export interface MissionEnvelopePayload {
  readonly version: typeof MISSION_ENVELOPE_SCHEMA_VERSION;
  readonly missionId: string;
  readonly title: string;
  readonly goal: string;
  readonly approvedByUser: true;
  readonly approvedAtMs: number;
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxLanCalls: number;
  readonly maxRetriesPerNode: number;
  readonly allowedWriteRoots: readonly string[];
  readonly thermalGameModeAutoPause: true;
  readonly irreversibilitySuspendGates: true;
  readonly allowedWorkerCapabilities: readonly LeafWorkerCapability[];
}

export interface SignedMissionEnvelope {
  readonly algorithm: "Ed25519";
  readonly keyId: string;
  readonly publicKeySpkiBase64: string;
  readonly canonicalSha256: string;
  readonly signatureBase64: string;
  readonly payload: MissionEnvelopePayload;
}

export interface CreateMissionEnvelopeInput {
  readonly missionId: string;
  readonly title: string;
  readonly goal: string;
  readonly approvedByUser: boolean;
  readonly approvedAtMs?: number;
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxLanCalls: number;
  readonly maxRetriesPerNode: number;
  readonly allowedWriteRoots: readonly string[];
  readonly thermalGameModeAutoPause?: boolean;
  readonly irreversibilitySuspendGates?: boolean;
  readonly allowedWorkerCapabilities?: readonly LeafWorkerCapability[];
}

export interface MissionBudgetUsage {
  readonly elapsedDurationMs: number;
  readonly tokensUsed: number;
  readonly lanCallsUsed: number;
}

export interface MissionBudgetCheckResult {
  readonly ok: boolean;
  readonly exceededField: "maxDurationMs" | "maxTokens" | "maxLanCalls" | null;
  readonly reason: string | null;
}

export interface EnvelopeWriteBoundsResult {
  readonly allowed: boolean;
  readonly normalizedPath: string;
  readonly matchedRoot: string | null;
  readonly reason: string | null;
}

/** Deterministic canonical JSON (sorted keys, undefined omitted) for Ed25519 signing. */
export function canonicalEnvelopeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalEnvelopeJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const entries = Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalEnvelopeJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function computeKeyId(publicKeySpkiBase64: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKeySpkiBase64, "base64"))
    .digest("hex")
    .slice(0, 16);
}

/** Generates a fresh Ed25519 keypair for signing & verifying Mission Envelopes. */
export function generateMissionEnvelopeKeyPair(): MissionEnvelopeKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeySpkiBase64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const privateKeyPkcs8Base64 = privateKey
    .export({ type: "pkcs8", format: "der" })
    .toString("base64");
  return {
    publicKeySpkiBase64,
    privateKeyPkcs8Base64,
    keyId: computeKeyId(publicKeySpkiBase64),
  };
}

/**
 * Resolves symlinks on the deepest existing ancestor of `targetPath`, then appends any
 * non-existent trailing path segments normalized cleanly. Prevents symlink escapes out of
 * CoW worktrees even when the leaf file has not been created yet.
 */
export function resolveRealPathWithMissingTail(targetPath: string): string {
  const abs = resolve(targetPath);
  const tailSegments: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      let realBase: string;
      try {
        realBase = realpathSync(cursor);
      } catch {
        realBase = cursor;
      }
      return tailSegments.length === 0
        ? normalize(realBase)
        : normalize(join(realBase, ...tailSegments.reverse()));
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return normalize(abs);
    }
    tailSegments.push(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }
}

function normalizeAllowedRoot(rawRoot: string): string {
  const trimmed = rawRoot.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      `allowedWriteRoots entries must be non-empty absolute paths (got "${rawRoot}").`,
    );
  }
  return resolveRealPathWithMissingTail(trimmed);
}

/** Validates envelope fields against hard v8.3 safety caps before signing or verifying. */
export function validateMissionEnvelopePayload(
  input: CreateMissionEnvelopeInput | MissionEnvelopePayload,
): MissionEnvelopePayload {
  if (input.approvedByUser !== true) {
    throw new MissionEnvelopeError(
      "ENVELOPE_USER_APPROVAL_REQUIRED",
      "Durable autonomous missions require explicit user approval (`approvedByUser: true`).",
    );
  }
  const missionId = typeof input.missionId === "string" ? input.missionId.trim() : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!missionId || missionId.length > 128) {
    throw new MissionEnvelopeError("ENVELOPE_INVALID_SCHEMA", "missionId must be 1..128 chars.");
  }
  if (!title || title.length > 200) {
    throw new MissionEnvelopeError("ENVELOPE_INVALID_SCHEMA", "title must be 1..200 chars.");
  }
  if (!goal || goal.length > 2_000) {
    throw new MissionEnvelopeError("ENVELOPE_INVALID_SCHEMA", "goal must be 1..2000 chars.");
  }
  if (
    !Number.isFinite(input.maxDurationMs) ||
    input.maxDurationMs <= 0 ||
    input.maxDurationMs > MAX_DURABLE_MISSION_DURATION_MS
  ) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      `maxDurationMs must be > 0 and <= 8h (${MAX_DURABLE_MISSION_DURATION_MS} ms), got ${String(input.maxDurationMs)}.`,
    );
  }
  if (!Number.isFinite(input.maxTokens) || input.maxTokens < 1_000 || input.maxTokens > 50_000_000) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      `maxTokens must be between 1,000 and 50,000,000 (got ${String(input.maxTokens)}).`,
    );
  }
  if (!Number.isFinite(input.maxLanCalls) || input.maxLanCalls < 0 || input.maxLanCalls > 50_000) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      `maxLanCalls must be between 0 and 50,000 (got ${String(input.maxLanCalls)}).`,
    );
  }
  if (
    !Number.isInteger(input.maxRetriesPerNode) ||
    input.maxRetriesPerNode < 0 ||
    input.maxRetriesPerNode > MAX_ENVELOPE_RETRIES_PER_NODE
  ) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      `maxRetriesPerNode must be an integer 0..${MAX_ENVELOPE_RETRIES_PER_NODE} (got ${String(input.maxRetriesPerNode)}).`,
    );
  }
  if (!Array.isArray(input.allowedWriteRoots) || input.allowedWriteRoots.length === 0) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      "allowedWriteRoots must include at least one CoW worktree root.",
    );
  }
  if (input.thermalGameModeAutoPause !== true) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      "thermalGameModeAutoPause must be true for durable autonomous missions.",
    );
  }
  if (input.irreversibilitySuspendGates !== true) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      "irreversibilitySuspendGates must be true for durable autonomous missions.",
    );
  }
  const capsRaw = input.allowedWorkerCapabilities ?? ALL_LEAF_WORKER_CAPABILITIES;
  if (!Array.isArray(capsRaw) || capsRaw.length === 0) {
    throw new MissionEnvelopeError(
      "ENVELOPE_INVALID_SCHEMA",
      "allowedWorkerCapabilities must be a non-empty array.",
    );
  }
  const validCapSet = new Set<string>(ALL_LEAF_WORKER_CAPABILITIES);
  const normalizedCaps: LeafWorkerCapability[] = [];
  for (const cap of capsRaw) {
    if (typeof cap !== "string" || !validCapSet.has(cap)) {
      throw new MissionEnvelopeError(
        "ENVELOPE_INVALID_SCHEMA",
        `Unknown worker capability "${String(cap)}".`,
      );
    }
    if (!normalizedCaps.includes(cap as LeafWorkerCapability)) {
      normalizedCaps.push(cap as LeafWorkerCapability);
    }
  }
  const normalizedRoots = [...new Set(input.allowedWriteRoots.map(normalizeAllowedRoot))].sort();
  const approvedAtMs =
    typeof input.approvedAtMs === "number" && Number.isFinite(input.approvedAtMs)
      ? Math.trunc(input.approvedAtMs)
      : Date.now();
  return {
    version: MISSION_ENVELOPE_SCHEMA_VERSION,
    missionId,
    title,
    goal,
    approvedByUser: true,
    approvedAtMs,
    maxDurationMs: Math.trunc(input.maxDurationMs),
    maxTokens: Math.trunc(input.maxTokens),
    maxLanCalls: Math.trunc(input.maxLanCalls),
    maxRetriesPerNode: input.maxRetriesPerNode,
    allowedWriteRoots: normalizedRoots,
    thermalGameModeAutoPause: true,
    irreversibilitySuspendGates: true,
    allowedWorkerCapabilities: normalizedCaps.sort(),
  };
}

/** Creates and Ed25519-signs a verifiable Mission Envelope. */
export function signMissionEnvelope(
  input: CreateMissionEnvelopeInput,
  keyPair: MissionEnvelopeKeyPair,
): SignedMissionEnvelope {
  const payload = validateMissionEnvelopePayload({
    ...input,
    thermalGameModeAutoPause: input.thermalGameModeAutoPause ?? true,
    irreversibilitySuspendGates: input.irreversibilitySuspendGates ?? true,
  });
  const canonical = canonicalEnvelopeJson(payload);
  const canonicalSha256 = sha256Hex(canonical);
  const privateKey = createPrivateKey({
    key: Buffer.from(keyPair.privateKeyPkcs8Base64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const sig = cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey);
  return {
    algorithm: "Ed25519",
    keyId: computeKeyId(keyPair.publicKeySpkiBase64),
    publicKeySpkiBase64: keyPair.publicKeySpkiBase64,
    canonicalSha256,
    signatureBase64: sig.toString("base64"),
    payload,
  };
}

/**
 * Verifies a SignedMissionEnvelope's schema, canonical digest, Ed25519 signature, and
 * optional pinned public key. Fails closed with `ENVELOPE_SIGNATURE_INVALID` (or
 * `ENVELOPE_KEY_MISMATCH`) on any mutation.
 */
export function verifyMissionEnvelope(
  envelope: SignedMissionEnvelope,
  expectedPublicKeySpkiBase64?: string,
): { readonly ok: true; readonly canonicalSha256: string; readonly keyId: string } {
  if (!envelope || typeof envelope !== "object" || envelope.algorithm !== "Ed25519") {
    throw new MissionEnvelopeError(
      "ENVELOPE_SIGNATURE_INVALID",
      "Mission Envelope missing Ed25519 signature envelope.",
    );
  }
  if (!envelope.payload || envelope.payload.version !== MISSION_ENVELOPE_SCHEMA_VERSION) {
    throw new MissionEnvelopeError(
      "ENVELOPE_SIGNATURE_INVALID",
      "Mission Envelope payload version mismatch or missing.",
    );
  }
  // Validate schema invariants (caps, approval, suspend gates, thermal auto-pause).
  validateMissionEnvelopePayload(envelope.payload);

  if (expectedPublicKeySpkiBase64) {
    const a = Buffer.from(envelope.publicKeySpkiBase64, "base64");
    const b = Buffer.from(expectedPublicKeySpkiBase64, "base64");
    if (a.length === 0 || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new MissionEnvelopeError(
        "ENVELOPE_KEY_MISMATCH",
        "Mission Envelope public key does not match the pinned daemon signing key.",
      );
    }
  }

  const canonical = canonicalEnvelopeJson(envelope.payload);
  const recomputedHash = sha256Hex(canonical);
  const expectedHashBuf = Buffer.from(envelope.canonicalSha256 || "", "utf8");
  const actualHashBuf = Buffer.from(recomputedHash, "utf8");
  if (
    expectedHashBuf.length !== actualHashBuf.length ||
    !timingSafeEqual(expectedHashBuf, actualHashBuf)
  ) {
    throw new MissionEnvelopeError(
      "ENVELOPE_SIGNATURE_INVALID",
      "Mission Envelope payload digest mismatch (envelope was tampered with).",
    );
  }

  let verified: boolean;
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(envelope.publicKeySpkiBase64, "base64"),
      format: "der",
      type: "spki",
    });
    const sigBuf = Buffer.from(envelope.signatureBase64, "base64");
    verified = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new MissionEnvelopeError(
      "ENVELOPE_SIGNATURE_INVALID",
      "Mission Envelope Ed25519 signature verification failed.",
    );
  }
  return {
    ok: true,
    canonicalSha256: recomputedHash,
    keyId: computeKeyId(envelope.publicKeySpkiBase64),
  };
}

/** Verifies signature + pinned key + capability before dispatching a leaf worker. */
export function verifyEnvelopeForLeafDispatch(
  envelope: SignedMissionEnvelope,
  capability: LeafWorkerCapability,
  expectedPublicKeySpkiBase64?: string,
): void {
  verifyMissionEnvelope(envelope, expectedPublicKeySpkiBase64);
  if (!envelope.payload.allowedWorkerCapabilities.includes(capability)) {
    throw new MissionEnvelopeError(
      "ENVELOPE_CAPABILITY_DENIED",
      `Leaf worker capability "${capability}" is not permitted by signed Mission Envelope "${envelope.payload.missionId}".`,
    );
  }
}

/**
 * Checks whether `candidatePath` (after symlink resolution on existing ancestors) is
 * strictly contained within one of the signed envelope's `allowedWriteRoots`.
 */
export function checkPathWithinMissionEnvelope(
  envelope: SignedMissionEnvelope,
  candidatePath: string,
): EnvelopeWriteBoundsResult {
  const trimmed = candidatePath.trim();
  if (!trimmed) {
    return {
      allowed: false,
      normalizedPath: "",
      matchedRoot: null,
      reason: "Write target path is empty.",
    };
  }
  // Reject NUL bytes immediately.
  if (trimmed.includes("\0")) {
    return {
      allowed: false,
      normalizedPath: trimmed,
      matchedRoot: null,
      reason: "Write target path contains NUL byte.",
    };
  }
  const { allowedWriteRoots } = envelope.payload;
  const outside = (path: string): EnvelopeWriteBoundsResult => ({
    allowed: false,
    normalizedPath: path,
    matchedRoot: null,
    reason: `Path "${path}" is outside signed Mission Envelope CoW write bounds [${allowedWriteRoots.join(", ")}].`,
  });
  // The user has signed for these folders only: any other place on another machine is told by
  // its name, and never looked up to find out that it is not in them.
  const elsewhere = nameOnAnotherMachineSync(trimmed);
  if (elsewhere !== null) {
    const signed = allowedWriteRoots.some((root) => {
      const there = nameOnAnotherMachineSync(root);
      return there !== null && isSameOrInsideName(elsewhere, there);
    });
    if (!signed) return outside(elsewhere);
  }
  const resolvedCandidate = resolveRealPathWithMissingTail(trimmed);
  for (const rawRoot of allowedWriteRoots) {
    const resolvedRoot = resolveRealPathWithMissingTail(rawRoot);
    const rel = relative(resolvedRoot, resolvedCandidate);
    const inside =
      rel === "" ||
      (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel) && !rel.startsWith("../"));
    if (inside) {
      return {
        allowed: true,
        normalizedPath: resolvedCandidate,
        matchedRoot: resolvedRoot,
        reason: null,
      };
    }
  }
  return outside(resolvedCandidate);
}

/** Fails closed with `ENVELOPE_WRITE_OUT_OF_BOUNDS` if `candidatePath` escapes CoW roots. */
export function assertPathWithinMissionEnvelope(
  envelope: SignedMissionEnvelope,
  candidatePath: string,
): string {
  const check = checkPathWithinMissionEnvelope(envelope, candidatePath);
  if (!check.allowed) {
    throw new MissionEnvelopeError(
      "ENVELOPE_WRITE_OUT_OF_BOUNDS",
      check.reason ?? `Write out of Mission Envelope bounds: ${candidatePath}`,
    );
  }
  return check.normalizedPath;
}

/** Evaluates elapsed duration, token budget, and LAN call budget against the signed envelope. */
export function checkMissionEnvelopeBudgets(
  envelope: SignedMissionEnvelope,
  usage: MissionBudgetUsage,
): MissionBudgetCheckResult {
  if (usage.elapsedDurationMs > envelope.payload.maxDurationMs) {
    return {
      ok: false,
      exceededField: "maxDurationMs",
      reason: `Mission elapsed duration (${usage.elapsedDurationMs} ms) exceeded signed envelope cap (${envelope.payload.maxDurationMs} ms).`,
    };
  }
  if (usage.tokensUsed > envelope.payload.maxTokens) {
    return {
      ok: false,
      exceededField: "maxTokens",
      reason: `Mission token usage (${usage.tokensUsed}) exceeded signed envelope cap (${envelope.payload.maxTokens}).`,
    };
  }
  if (usage.lanCallsUsed > envelope.payload.maxLanCalls) {
    return {
      ok: false,
      exceededField: "maxLanCalls",
      reason: `Mission LAN calls (${usage.lanCallsUsed}) exceeded signed envelope cap (${envelope.payload.maxLanCalls}).`,
    };
  }
  return { ok: true, exceededField: null, reason: null };
}
