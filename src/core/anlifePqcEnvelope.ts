import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { z } from "zod";

/**
 * Phase v8.0 Track 1 — Hybrid Post-Quantum `.anlife` v2 Envelope (`X25519 + ML-KEM-768`).
 *
 * Wraps the archive Data Encryption Key (DEK) using BOTH:
 * 1. Classical `X25519` ECDH (`node:crypto` `diffieHellman`)
 * 2. Post-quantum NIST FIPS 203 `ML-KEM-768` (`crypto.generateKeyPairSync("ml-kem-768")` /
 *    `encapsulate` / `decapsulate`)
 * Combined through `HKDF-SHA256` with full AAD binding (`magic|schema|version|cipherSuite|manifestSha256`)
 * and `AES-256-GCM` AEAD for both key wrapping and payload encryption.
 *
 * Supports three sovereign unlock patterns:
 * - Passphrase-hybrid mode (default): seals the recipient `X25519 + ML-KEM-768` private keypair
 *   under scrypt(passphrase) and mixes `ss_x25519 || ss_mlkem || passphraseKek` into HKDF-SHA256.
 * - Recipient-keypair mode: caller supplies an external `AnlifeHybridRecipientPublicKey`; ZERO
 *   private key bytes appear anywhere in the `.anlife` archive.
 * - Optional SLIP-0039 recovery master secret slot: allows unlocking a passphrase-hybrid archive
 *   using a 256-bit master secret reconstructed from two-level SLIP-0039 Shamir shards.
 */

export const ANLIFE_PQC_HYBRID_CIPHER_SUITE =
  "x25519+ml-kem-768+hkdf-sha256+aes-256-gcm" as const;
export const ANLIFE_LEGACY_CIPHER_SUITE = "scrypt+aes-256-gcm" as const;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088 as const;

export interface AnlifeHybridRecipientPublicKey {
  readonly x25519PublicKeyB64: string;
  readonly mlKem768PublicKeyB64: string;
  readonly keyFingerprintSha256: string;
}

export interface AnlifeHybridRecipientPrivateKey {
  readonly x25519PrivateKeyB64: string;
  readonly mlKem768PrivateKeyB64: string;
}

export interface AnlifeHybridKeyPair {
  readonly publicKey: AnlifeHybridRecipientPublicKey;
  readonly privateKey: AnlifeHybridRecipientPrivateKey;
}

const SealedKeyBlobSchema = z.object({
  ivB64: z.string().min(12).max(64),
  tagB64: z.string().min(16).max(64),
  ciphertextB64: z.string().min(16),
});

export const AnlifePqcHybridBlockSchema = z.object({
  mode: z.enum(["passphrase-hybrid", "recipient-keypair"]),
  kem: z.literal("ml-kem-768"),
  dh: z.literal("x25519"),
  combiner: z.literal("hkdf-sha256"),
  ephemeralX25519PublicKeyB64: z.string().min(32).max(256),
  mlKem768CiphertextB64: z.string().min(1000).max(2048),
  recipientKeyFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  dekIvB64: z.string().min(12).max(64),
  dekTagB64: z.string().min(16).max(64),
  wrappedDekB64: z.string().min(32).max(256),
  sealedRecipientKeys: SealedKeyBlobSchema.optional(),
  recoveryMasterSecretSlot: SealedKeyBlobSchema.optional(),
});
export type AnlifePqcHybridBlock = z.infer<typeof AnlifePqcHybridBlockSchema>;

export interface ScryptKdfParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly maxmem?: number;
}

export function generateAnlifeHybridKeyPair(): AnlifeHybridKeyPair {
  const x25519 = generateKeyPairSync("x25519");
  const mlKem = generateKeyPairSync("ml-kem-768");

  const x25519PubDer = x25519.publicKey.export({ type: "spki", format: "der" });
  const mlKemPubDer = mlKem.publicKey.export({ type: "spki", format: "der" });
  const x25519PrivDer = x25519.privateKey.export({ type: "pkcs8", format: "der" });
  const mlKemPrivDer = mlKem.privateKey.export({ type: "pkcs8", format: "der" });

  const keyFingerprintSha256 = createHash("sha256")
    .update("astra-anlife-hybrid-pub-v2|")
    .update(x25519PubDer)
    .update("|")
    .update(mlKemPubDer)
    .digest("hex");

  const result: AnlifeHybridKeyPair = {
    publicKey: {
      x25519PublicKeyB64: x25519PubDer.toString("base64"),
      mlKem768PublicKeyB64: mlKemPubDer.toString("base64"),
      keyFingerprintSha256,
    },
    privateKey: {
      x25519PrivateKeyB64: x25519PrivDer.toString("base64"),
      mlKem768PrivateKeyB64: mlKemPrivDer.toString("base64"),
    },
  };

  x25519PrivDer.fill(0);
  mlKemPrivDer.fill(0);
  return result;
}

export function buildAnlifeHybridAad(params: {
  magic: string;
  schema: string;
  version: number;
  cipherSuite: string;
  manifestSha256: string;
}): Buffer {
  return Buffer.from(
    `${params.magic}|${params.schema}|v${params.version}|${params.cipherSuite}|${params.manifestSha256.toLowerCase()}`,
    "utf8",
  );
}

function aesGcmSeal(key: Buffer, plaintext: Buffer, aad: Buffer): {
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
} {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: ct.toString("base64"),
  };
}

function aesGcmOpen(
  key: Buffer,
  blob: { ivB64: string; tagB64: string; ciphertextB64: string },
  aad: Buffer,
): Buffer {
  const iv = Buffer.from(blob.ivB64, "base64");
  const tag = Buffer.from(blob.tagB64, "base64");
  const ct = Buffer.from(blob.ciphertextB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid AES-256-GCM parameter lengths in hybrid .anlife envelope.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export interface SealHybridAnlifeInput {
  readonly compressedPayload: Buffer;
  readonly magic: string;
  readonly schema: string;
  readonly version: number;
  readonly manifestSha256: string;
  readonly passphrase?: string;
  readonly scryptParams: ScryptKdfParams;
  readonly recipientPublicKey?: AnlifeHybridRecipientPublicKey;
  readonly recoveryMasterSecret?: Uint8Array;
}

export interface SealHybridAnlifeOutput {
  readonly cipherSuite: typeof ANLIFE_PQC_HYBRID_CIPHER_SUITE;
  readonly saltB64: string;
  readonly ivB64: string;
  readonly tagB64: string;
  readonly ciphertextB64: string;
  readonly pqcHybrid: AnlifePqcHybridBlock;
}

export function sealHybridAnlifePayload(input: SealHybridAnlifeInput): SealHybridAnlifeOutput {
  const aad = buildAnlifeHybridAad({
    magic: input.magic,
    schema: input.schema,
    version: input.version,
    cipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
    manifestSha256: input.manifestSha256,
  });

  const salt = randomBytes(32);
  const dek = randomBytes(32);
  const mode: AnlifePqcHybridBlock["mode"] = input.recipientPublicKey
    ? "recipient-keypair"
    : "passphrase-hybrid";

  let recipientPub: AnlifeHybridRecipientPublicKey;
  let generatedPriv: AnlifeHybridRecipientPrivateKey | null = null;
  if (input.recipientPublicKey) {
    recipientPub = input.recipientPublicKey;
  } else {
    if (!input.passphrase) {
      dek.fill(0);
      throw new Error("Passphrase or recipientPublicKey is required for hybrid .anlife encryption.");
    }
    const kp = generateAnlifeHybridKeyPair();
    recipientPub = kp.publicKey;
    generatedPriv = kp.privateKey;
  }

  const recipientX25519Pub = createPublicKey({
    key: Buffer.from(recipientPub.x25519PublicKeyB64, "base64"),
    format: "der",
    type: "spki",
  });
  const recipientMlKemPub = createPublicKey({
    key: Buffer.from(recipientPub.mlKem768PublicKeyB64, "base64"),
    format: "der",
    type: "spki",
  });

  const ephemeralX25519 = generateKeyPairSync("x25519");
  const ephX25519PubDer = ephemeralX25519.publicKey.export({ type: "spki", format: "der" });
  const ssX25519 = diffieHellman({
    privateKey: ephemeralX25519.privateKey,
    publicKey: recipientX25519Pub,
  });

  const { ciphertext: mlKemCiphertext, sharedKey: ssMlKem } = encapsulate(recipientMlKemPub);
  if (mlKemCiphertext.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
    throw new Error(
      `Unexpected FIPS 203 ML-KEM-768 ciphertext length (${mlKemCiphertext.length} != ${ML_KEM_768_CIPHERTEXT_BYTES}).`,
    );
  }

  const passphraseKek = input.passphrase
    ? scryptSync(input.passphrase, salt, 32, {
        N: input.scryptParams.N,
        r: input.scryptParams.r,
        p: input.scryptParams.p,
        maxmem: input.scryptParams.maxmem ?? 256 * 1024 * 1024,
      })
    : null;

  const ikmParts: Buffer[] = [ssX25519, ssMlKem];
  if (passphraseKek) ikmParts.push(passphraseKek);
  const ikm = Buffer.concat(ikmParts);
  const hybridKek = Buffer.from(hkdfSync("sha256", ikm, salt, aad, 32));

  try {
    let sealedRecipientKeys: AnlifePqcHybridBlock["sealedRecipientKeys"];
    let recoveryMasterSecretSlot: AnlifePqcHybridBlock["recoveryMasterSecretSlot"];

    if (mode === "passphrase-hybrid" && generatedPriv && passphraseKek) {
      const keyWrapAad = Buffer.concat([Buffer.from("anlife-pqc-keywrap|", "utf8"), aad]);
      const privPayload = Buffer.from(JSON.stringify(generatedPriv), "utf8");
      try {
        sealedRecipientKeys = aesGcmSeal(passphraseKek, privPayload, keyWrapAad);
      } finally {
        privPayload.fill(0);
      }

      if (input.recoveryMasterSecret && input.recoveryMasterSecret.length >= 16) {
        const recoverySlotKey = Buffer.from(
          hkdfSync(
            "sha256",
            input.recoveryMasterSecret,
            salt,
            Buffer.concat([Buffer.from("anlife-slip39-recovery-slot|", "utf8"), aad]),
            32,
          ),
        );
        const recoveryPayload = Buffer.from(
          JSON.stringify({
            privateKey: generatedPriv,
            passphraseKekB64: passphraseKek.toString("base64"),
          }),
          "utf8",
        );
        try {
          recoveryMasterSecretSlot = aesGcmSeal(
            recoverySlotKey,
            recoveryPayload,
            Buffer.concat([Buffer.from("anlife-slip39-recovery-slot|", "utf8"), aad]),
          );
        } finally {
          recoverySlotKey.fill(0);
          recoveryPayload.fill(0);
        }
      }
    }

    const dekWrap = aesGcmSeal(hybridKek, dek, aad);
    const payloadSealed = aesGcmSeal(dek, input.compressedPayload, aad);

    const pqcHybrid = AnlifePqcHybridBlockSchema.parse({
      mode,
      kem: "ml-kem-768",
      dh: "x25519",
      combiner: "hkdf-sha256",
      ephemeralX25519PublicKeyB64: ephX25519PubDer.toString("base64"),
      mlKem768CiphertextB64: mlKemCiphertext.toString("base64"),
      recipientKeyFingerprintSha256: recipientPub.keyFingerprintSha256,
      dekIvB64: dekWrap.ivB64,
      dekTagB64: dekWrap.tagB64,
      wrappedDekB64: dekWrap.ciphertextB64,
      ...(sealedRecipientKeys ? { sealedRecipientKeys } : {}),
      ...(recoveryMasterSecretSlot ? { recoveryMasterSecretSlot } : {}),
    });

    return {
      cipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
      saltB64: salt.toString("base64"),
      ivB64: payloadSealed.ivB64,
      tagB64: payloadSealed.tagB64,
      ciphertextB64: payloadSealed.ciphertextB64,
      pqcHybrid,
    };
  } finally {
    dek.fill(0);
    ssX25519.fill(0);
    ssMlKem.fill(0);
    ikm.fill(0);
    hybridKek.fill(0);
    passphraseKek?.fill(0);
  }
}

export interface OpenHybridAnlifeInput {
  readonly magic: string;
  readonly schema: string;
  readonly version: number;
  readonly cipherSuite: string;
  readonly manifestSha256: string;
  readonly saltB64: string;
  readonly ivB64: string;
  readonly tagB64: string;
  readonly ciphertextB64: string;
  readonly pqcHybrid: AnlifePqcHybridBlock;
  readonly scryptParams: ScryptKdfParams;
  readonly passphrase?: string;
  readonly recipientPrivateKey?: AnlifeHybridRecipientPrivateKey;
  readonly recoveryMasterSecret?: Uint8Array;
}

export function openHybridAnlifePayload(input: OpenHybridAnlifeInput): Buffer {
  if (input.cipherSuite !== ANLIFE_PQC_HYBRID_CIPHER_SUITE) {
    throw new Error(`Unsupported hybrid .anlife cipher suite "${input.cipherSuite}".`);
  }

  const salt = Buffer.from(input.saltB64, "base64");
  if (salt.length !== 32) {
    throw new Error("Invalid .anlife salt length.");
  }

  const mlKemCiphertext = Buffer.from(input.pqcHybrid.mlKem768CiphertextB64, "base64");
  if (mlKemCiphertext.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
    throw new Error(
      `Invalid ML-KEM-768 ciphertext length (${mlKemCiphertext.length} != ${ML_KEM_768_CIPHERTEXT_BYTES}).`,
    );
  }

  const aad = buildAnlifeHybridAad({
    magic: input.magic,
    schema: input.schema,
    version: input.version,
    cipherSuite: input.cipherSuite,
    manifestSha256: input.manifestSha256,
  });

  let privKeys: AnlifeHybridRecipientPrivateKey;
  let passphraseKek: Buffer | null = null;

  if (input.pqcHybrid.mode === "recipient-keypair") {
    if (!input.recipientPrivateKey) {
      throw new Error("Recipient hybrid private keypair (X25519 + ML-KEM-768) is required to decrypt this .anlife archive.");
    }
    privKeys = input.recipientPrivateKey;
    if (input.passphrase) {
      passphraseKek = scryptSync(input.passphrase, salt, 32, {
        N: input.scryptParams.N,
        r: input.scryptParams.r,
        p: input.scryptParams.p,
        maxmem: input.scryptParams.maxmem ?? 256 * 1024 * 1024,
      });
    }
  } else if (input.recoveryMasterSecret && input.pqcHybrid.recoveryMasterSecretSlot) {
    const slotAad = Buffer.concat([Buffer.from("anlife-slip39-recovery-slot|", "utf8"), aad]);
    const slotKey = Buffer.from(hkdfSync("sha256", input.recoveryMasterSecret, salt, slotAad, 32));
    let opened: Buffer;
    try {
      opened = aesGcmOpen(slotKey, input.pqcHybrid.recoveryMasterSecretSlot, slotAad);
    } finally {
      slotKey.fill(0);
    }
    try {
      const parsed = JSON.parse(opened.toString("utf8")) as {
        privateKey: AnlifeHybridRecipientPrivateKey;
        passphraseKekB64: string;
      };
      privKeys = parsed.privateKey;
      passphraseKek = Buffer.from(parsed.passphraseKekB64, "base64");
    } finally {
      opened.fill(0);
    }
  } else {
    if (!input.passphrase || !input.pqcHybrid.sealedRecipientKeys) {
      throw new Error("Passphrase (or SLIP-0039 recovery master secret) is required to decrypt this hybrid .anlife archive.");
    }
    passphraseKek = scryptSync(input.passphrase, salt, 32, {
      N: input.scryptParams.N,
      r: input.scryptParams.r,
      p: input.scryptParams.p,
      maxmem: input.scryptParams.maxmem ?? 256 * 1024 * 1024,
    });
    const keyWrapAad = Buffer.concat([Buffer.from("anlife-pqc-keywrap|", "utf8"), aad]);
    const opened = aesGcmOpen(passphraseKek, input.pqcHybrid.sealedRecipientKeys, keyWrapAad);
    try {
      privKeys = JSON.parse(opened.toString("utf8")) as AnlifeHybridRecipientPrivateKey;
    } finally {
      opened.fill(0);
    }
  }

  const x25519PrivDer = Buffer.from(privKeys.x25519PrivateKeyB64, "base64");
  const mlKemPrivDer = Buffer.from(privKeys.mlKem768PrivateKeyB64, "base64");
  const ephX25519PubDer = Buffer.from(input.pqcHybrid.ephemeralX25519PublicKeyB64, "base64");

  let ssX25519: Buffer | null = null;
  let ssMlKem: Buffer | null = null;
  let ikm: Buffer | null = null;
  let hybridKek: Buffer | null = null;
  let dek: Buffer | null = null;

  try {
    const recipientX25519Priv = createPrivateKey({
      key: x25519PrivDer,
      format: "der",
      type: "pkcs8",
    });
    const ephemeralX25519Pub = createPublicKey({
      key: ephX25519PubDer,
      format: "der",
      type: "spki",
    });
    const recipientMlKemPriv = createPrivateKey({
      key: mlKemPrivDer,
      format: "der",
      type: "pkcs8",
    });

    ssX25519 = diffieHellman({
      privateKey: recipientX25519Priv,
      publicKey: ephemeralX25519Pub,
    });
    ssMlKem = decapsulate(recipientMlKemPriv, mlKemCiphertext);

    const ikmParts: Buffer[] = [ssX25519, ssMlKem];
    if (passphraseKek) ikmParts.push(passphraseKek);
    ikm = Buffer.concat(ikmParts);
    hybridKek = Buffer.from(hkdfSync("sha256", ikm, salt, aad, 32));

    dek = aesGcmOpen(
      hybridKek,
      {
        ivB64: input.pqcHybrid.dekIvB64,
        tagB64: input.pqcHybrid.dekTagB64,
        ciphertextB64: input.pqcHybrid.wrappedDekB64,
      },
      aad,
    );
    if (dek.length !== 32) {
      throw new Error("Unwrapped .anlife DEK has invalid length.");
    }

    return aesGcmOpen(
      dek,
      {
        ivB64: input.ivB64,
        tagB64: input.tagB64,
        ciphertextB64: input.ciphertextB64,
      },
      aad,
    );
  } finally {
    x25519PrivDer.fill(0);
    mlKemPrivDer.fill(0);
    ssX25519?.fill(0);
    ssMlKem?.fill(0);
    ikm?.fill(0);
    hybridKek?.fill(0);
    dek?.fill(0);
    passphraseKek?.fill(0);
  }
}
