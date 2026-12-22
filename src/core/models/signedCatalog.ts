import { sign, verify } from "node:crypto";
import { z } from "zod";

const SignedCatalogEntrySchema = z.object({
  presetId: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
  tier: z.enum(["small", "standard", "large", "xl"]),
  benchmarkStatus: z.enum(["verified", "pending_gpu"]),
  fileName: z.string().min(1).max(160),
  url: z.string().url().refine((u) => u.startsWith("https://"), "Model URLs must use https://."),
  sizeBytes: z.number().int().positive(),
  vramGb: z.number().positive(),
  architecture: z.enum(["dense", "moe"]).optional(),
  overallScorePercent: z.number().min(0).max(100).optional(),
});

export const SignedRollingCatalogSchema = z.object({
  catalogVersion: z.literal(1),
  updatedAt: z.string().min(1).max(64),
  entries: z.array(SignedCatalogEntrySchema).min(1).max(64),
  signature: z.string().max(512).optional(),
});
export type SignedRollingCatalog = z.infer<typeof SignedRollingCatalogSchema>;

function canonicalCatalogBytes(catalog: Omit<SignedRollingCatalog, "signature">): Buffer {
  const sortVal = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortVal);
    if (typeof v === "object" && v !== null) {
      const rec = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
        if (rec[k] !== undefined) out[k] = sortVal(rec[k]);
      }
      return out;
    }
    return v;
  };
  return Buffer.from(JSON.stringify(sortVal(catalog)), "utf8");
}

export function signRollingCatalog(
  catalog: Omit<SignedRollingCatalog, "signature">,
  privateKeyPem: string,
): string {
  const parsed = SignedRollingCatalogSchema.parse(catalog);
  const { signature: _ignored, ...unsigned } = parsed;
  void _ignored;
  return sign(null, canonicalCatalogBytes(unsigned), privateKeyPem).toString("base64");
}

export function verifyRollingCatalog(
  raw: unknown,
  trustedPublicKeysPem: readonly string[],
): { ok: true; catalog: SignedRollingCatalog } | { ok: false; reason: string } {
  const parsed = SignedRollingCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: `Invalid rolling catalog: ${parsed.error.message}` };
  }
  if (!parsed.data.signature || trustedPublicKeysPem.length === 0) {
    return { ok: false, reason: "Missing catalog signature or trusted public key." };
  }
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(parsed.data.signature, "base64");
  } catch {
    return { ok: false, reason: "Malformed base64 signature." };
  }
  const { signature: _sig, ...unsigned } = parsed.data;
  void _sig;
  const payload = canonicalCatalogBytes(unsigned);
  for (const key of trustedPublicKeysPem) {
    try {
      if (verify(null, payload, key, sigBytes)) {
        return { ok: true, catalog: parsed.data };
      }
    } catch {
      // Try remaining trusted keys.
    }
  }
  return { ok: false, reason: "Rolling catalog Ed25519 signature verification failed." };
}
