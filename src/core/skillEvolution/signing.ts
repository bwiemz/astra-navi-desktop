import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { z } from "zod";
import { inspectWasmBinary } from "../pluginWasmMeta.ts";
import { computeSkillDigest, type CompiledSkill } from "../skillCompiler.ts";
import type { SignedSkillEnvelope, SkillEvolutionKeyPair, Wasi03SkillBundle } from "./types.ts";

// ---------- Ed25519 Signing & Verification for Evolved Skills ----------

export const SignedSkillEnvelopeSchema = z.object({
  algorithm: z.literal("ed25519"),
  keyId: z.string().min(1).max(120),
  publicKeyFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/),
  skillId: z.string().min(1).max(120),
  version: z.number().int().min(1),
  generation: z.number().int().min(1),
  skillDigest: z.string().regex(/^[a-f0-9]{64}$/),
  wasiTarget: z.literal("wasi-0.3"),
  wasiComponentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  canaryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  signedAt: z.string().min(1),
  signatureBase64: z.string().min(16).max(512),
});

export function generateSkillEvolutionKeyPair(keyId = "astra-local-skill-evolution"): SkillEvolutionKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const publicKeyFingerprintSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return { keyId, publicKeyPem, privateKeyPem, publicKeyFingerprintSha256 };
}

function canonicalEnvelopeSigningPayload(
  fields: Omit<SignedSkillEnvelope, "signatureBase64">,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      algorithm: fields.algorithm,
      canaryDigest: fields.canaryDigest,
      generation: fields.generation,
      keyId: fields.keyId,
      publicKeyFingerprintSha256: fields.publicKeyFingerprintSha256,
      signedAt: fields.signedAt,
      skillDigest: fields.skillDigest,
      skillId: fields.skillId,
      version: fields.version,
      wasiComponentSha256: fields.wasiComponentSha256,
      wasiTarget: fields.wasiTarget,
    }),
    "utf8",
  );
}

/** Signs a validated WASI 0.3 skill bundle with the local Ed25519 evolution key. */
export function signCompiledSkillEnvelopeImpl(
  skill: CompiledSkill,
  bundle: Wasi03SkillBundle,
  keyPair: Pick<SkillEvolutionKeyPair, "keyId" | "privateKeyPem" | "publicKeyFingerprintSha256">,
  options: { generation: number; canaryDigest: string; now?: () => Date },
): SignedSkillEnvelope {
  const signedAt = (options.now?.() ?? new Date()).toISOString();
  const unsigned: Omit<SignedSkillEnvelope, "signatureBase64"> = {
    algorithm: "ed25519",
    keyId: keyPair.keyId,
    publicKeyFingerprintSha256: keyPair.publicKeyFingerprintSha256,
    skillId: skill.id,
    version: skill.version ?? 1,
    generation: options.generation,
    skillDigest: computeSkillDigest(skill),
    wasiTarget: "wasi-0.3",
    wasiComponentSha256: bundle.componentSha256,
    canaryDigest: options.canaryDigest,
    signedAt,
  };
  const keyObj = createPrivateKey({ key: keyPair.privateKeyPem, format: "pem", type: "pkcs8" });
  const sig = sign(null, canonicalEnvelopeSigningPayload(unsigned), keyObj).toString("base64");
  return { ...unsigned, signatureBase64: sig };
}

/** Fail-closed Ed25519 + SHA-256 verification of a signed compiled skill generation. */
export function verifyCompiledSkillEnvelopeImpl(
  skill: CompiledSkill,
  envelope: SignedSkillEnvelope,
  publicKeyPem: string,
  componentBytes?: Uint8Array,
): { ok: true } | { ok: false; reason: string } {
  const parsed = SignedSkillEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    return { ok: false, reason: `Malformed signed skill envelope: ${parsed.error.message}` };
  }
  const env = parsed.data;
  if (env.skillId !== skill.id) {
    return { ok: false, reason: `Envelope skillId "${env.skillId}" does not match "${skill.id}".` };
  }
  const actualDigest = computeSkillDigest(skill);
  if (
    actualDigest.length !== env.skillDigest.length ||
    !timingSafeEqual(Buffer.from(actualDigest, "utf8"), Buffer.from(env.skillDigest, "utf8"))
  ) {
    return {
      ok: false,
      reason: `Compiled skill digest drift detected (expected ${env.skillDigest.slice(0, 12)}, got ${actualDigest.slice(0, 12)}).`,
    };
  }
  if (componentBytes) {
    const inspected = inspectWasmBinary(componentBytes);
    if (!inspected.ok || inspected.format !== "component") {
      return {
        ok: false,
        reason: `WASI 0.3 binary failed header inspection: ${inspected.ok ? inspected.format : inspected.reason}`,
      };
    }
    const actualWasmSha = createHash("sha256").update(componentBytes).digest("hex");
    if (
      actualWasmSha.length !== env.wasiComponentSha256.length ||
      !timingSafeEqual(
        Buffer.from(actualWasmSha, "utf8"),
        Buffer.from(env.wasiComponentSha256, "utf8"),
      )
    ) {
      return { ok: false, reason: "WASI 0.3 component SHA-256 mismatch against signed envelope." };
    }
  }
  try {
    const pubKey = createPublicKey({ key: publicKeyPem, format: "pem", type: "spki" });
    const spkiDer = pubKey.export({ type: "spki", format: "der" });
    const actualFp = createHash("sha256").update(spkiDer).digest("hex");
    if (
      actualFp.length !== env.publicKeyFingerprintSha256.length ||
      !timingSafeEqual(
        Buffer.from(actualFp, "utf8"),
        Buffer.from(env.publicKeyFingerprintSha256, "utf8"),
      )
    ) {
      return { ok: false, reason: "Ed25519 public key fingerprint does not match signed envelope." };
    }
    const { signatureBase64, ...unsigned } = env;
    const valid = verify(
      null,
      canonicalEnvelopeSigningPayload(unsigned),
      pubKey,
      Buffer.from(signatureBase64, "base64"),
    );
    if (!valid) {
      return { ok: false, reason: "Ed25519 signature verification failed for compiled skill." };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `Ed25519 verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
