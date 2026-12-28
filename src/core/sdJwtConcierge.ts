import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { HardwarePresenceAuthManager } from "./hardwarePresenceAuth.ts";
import {
  auditSdJwtWireLeakage,
  buildRfc9901Presentation,
  generateRfc9901KeyPair,
  issueRfc9901SdJwt,
  RFC9901_DEFAULT_DECOY_DIGESTS,
  RFC9901_DEFAULT_TTL_SECONDS,
  RFC9901_MAX_DISCLOSURES,
  RFC9901_MAX_PRESENTATION_BYTES,
  RFC9901_MAX_TTL_SECONDS,
  Rfc9901ReplayRegistry,
  sha256Base64UrlAscii,
  verifyRfc9901SdJwt,
  type Rfc9901CredentialTyp,
  type Rfc9901ErrorCode,
  type Rfc9901IssuedCredential,
  type Rfc9901KeyPairPem,
  type Rfc9901PresentationBuildResult,
  type Rfc9901SigningAlg,
  type Rfc9901VerificationResult,
  type Rfc9901WireLeakAudit,
} from "./sdJwtCrypto.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Roadmap v8 Phase `v8.0` Track 2 — Encrypted IETF RFC 9901 SD-JWT Credential Vault
 * & Hardware-Bound `kb+jwt` Selective Disclosure Coordinator (`src/core/sdJwtConcierge.ts`).
 *
 * Persists stored SD-JWT credentials encrypted in `concierge-sdjwt-vault.enc` (`0` plaintext
 * bytes on disk, `0` cold-boot writes per `CLM-60`), previews exact minimal fields shared vs.
 * withheld, enforces WebAuthn L3 `UV=1` presence for hardware-bound credentials, and audits
 * every serialized presentation for `0` undisclosed claim leaks.
 */

export {
  auditSdJwtWireLeakage,
  buildRfc9901Presentation,
  generateRfc9901KeyPair,
  issueRfc9901SdJwt,
  RFC9901_DEFAULT_DECOY_DIGESTS,
  RFC9901_DEFAULT_TTL_SECONDS,
  RFC9901_MAX_DISCLOSURES,
  RFC9901_MAX_PRESENTATION_BYTES,
  RFC9901_MAX_TTL_SECONDS,
  Rfc9901ReplayRegistry,
  verifyRfc9901SdJwt,
  type Rfc9901CredentialTyp,
  type Rfc9901ErrorCode,
  type Rfc9901IssuedCredential,
  type Rfc9901KeyPairPem,
  type Rfc9901PresentationBuildResult,
  type Rfc9901SigningAlg,
  type Rfc9901VerificationResult,
  type Rfc9901WireLeakAudit,
};

export const CONCIERGE_SDJWT_VAULT_SEALED_FILE = "concierge-sdjwt-vault.enc" as const;

export interface SdJwtClaimPreviewItem {
  readonly name: string;
  readonly previewValue: string;
  readonly sensitivity: "high" | "medium" | "low";
  readonly selectedByDefault: boolean;
}

export interface StoredSdJwtCredentialSummary {
  readonly id: string;
  readonly label: string;
  readonly typ: Rfc9901CredentialTyp;
  readonly alg: Rfc9901SigningAlg;
  readonly holderAlg: Rfc9901SigningAlg;
  readonly vct: string;
  readonly issuer: string;
  readonly subject: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly decoyDigestCount: number;
  readonly hardwareBound: boolean;
  readonly claims: readonly SdJwtClaimPreviewItem[];
  readonly issuerPublicKeyPem: string;
  readonly createdAt: string;
}

export interface SdJwtDisclosurePreview {
  readonly credentialId: string;
  readonly label: string;
  readonly vct: string;
  readonly audience: string;
  readonly nonce: string;
  readonly hardwareBound: boolean;
  readonly sharedClaims: readonly { readonly name: string; readonly valuePreview: string }[];
  readonly withheldClaimNames: readonly string[];
  readonly kbJwtPreview: {
    readonly typ: "kb+jwt";
    readonly alg: Rfc9901SigningAlg;
    readonly aud: string;
    readonly nonce: string;
    readonly sdHashPreview: string;
    readonly requiresHardwarePresence: boolean;
  };
}

const HIGH_SENSITIVITY_CLAIM_RE =
  /(?:ssn|social|tax|passport|license|dob|birth|address|street|email|phone|credit|card|bank|iban|account|medical|secret|password|token)/i;
const MEDIUM_SENSITIVITY_CLAIM_RE = /(?:name|full_name|given_name|family_name|city|zip|postal|age)/i;

const StoredCredentialSchema = lazySchema(() => z.object({
  id: z.string().min(4).max(128),
  label: z.string().min(1).max(160),
  typ: z.enum(["dc+sd-jwt", "vc+sd-jwt"]),
  alg: z.enum(["ES256", "EdDSA"]),
  holderAlg: z.enum(["ES256", "EdDSA"]),
  vct: z.string().min(1).max(256),
  issuer: z.string().min(1).max(256),
  subject: z.string().min(1).max(256),
  issuerJwt: z.string().min(16).max(32_768),
  issuerPublicKeyPem: z.string().min(32).max(4096),
  holderPublicKeyPem: z.string().min(32).max(4096),
  holderPrivateKeyPem: z.string().min(32).max(4096),
  disclosures: z.record(z.string(), z.string()),
  disclosureDigests: z.record(z.string(), z.string()),
  claims: z.record(z.string(), z.unknown()),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  decoyDigestCount: z.number().int().min(0).max(32),
  hardwareBound: z.boolean(),
  createdAt: z.string().min(1).max(64),
}));

const VaultDiskStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  credentials: z.array(StoredCredentialSchema).max(128).default([]),
}));

type VaultDiskState = z.infer<typeof VaultDiskStateSchema>;

function classifyClaimSensitivity(name: string): "high" | "medium" | "low" {
  if (HIGH_SENSITIVITY_CLAIM_RE.test(name)) return "high";
  if (MEDIUM_SENSITIVITY_CLAIM_RE.test(name)) return "medium";
  return "low";
}

function formatClaimPreviewValue(name: string, value: unknown): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const clean = withoutSecrets(String(raw ?? ""));
  if (HIGH_SENSITIVITY_CLAIM_RE.test(name) && clean.length > 4) {
    return `${"•".repeat(Math.min(8, Math.max(3, clean.length - 4)))}${clean.slice(-4)}`;
  }
  return clean.slice(0, 80);
}

export interface SdJwtCredentialVaultOptions {
  readonly dataDir?: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly hardwareAuth?: () => HardwarePresenceAuthManager | null;
  readonly replayRegistry?: Rfc9901ReplayRegistry;
  readonly now?: () => Date;
}

export class SdJwtCredentialVault {
  private readonly doc: SealedDocument | null;
  private readonly hardwareAuth?: () => HardwarePresenceAuthManager | null;
  readonly replayRegistry: Rfc9901ReplayRegistry;
  private readonly now: () => Date;

  private loaded = false;
  private state: VaultDiskState = { schemaVersion: 1, credentials: [] };

  constructor(options: SdJwtCredentialVaultOptions = {}) {
    this.hardwareAuth = options.hardwareAuth;
    this.replayRegistry = options.replayRegistry ?? new Rfc9901ReplayRegistry();
    this.now = options.now ?? (() => new Date());
    this.doc = options.dataDir
      ? new SealedDocument(
          join(options.dataDir, "concierge-sdjwt-vault.json"),
          options.encryptedStore ?? null,
          CONCIERGE_SDJWT_VAULT_SEALED_FILE,
        )
      : null;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.doc) {
      this.loaded = true;
      return;
    }
    const raw = await this.doc.read();
    if (raw === null) {
      this.loaded = true;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Failed to parse ${CONCIERGE_SDJWT_VAULT_SEALED_FILE}: ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
    const parsed = VaultDiskStateSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(
        `Invalid schema in ${CONCIERGE_SDJWT_VAULT_SEALED_FILE}: ${parsed.error.message}`,
      );
    }
    this.state = parsed.data;
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (!this.doc) return;
    await this.doc.write(JSON.stringify(this.state, null, 2));
  }

  releaseLockedCaches(): void {
    this.loaded = false;
    this.state = { schemaVersion: 1, credentials: [] };
  }

  private toSummary(cred: Rfc9901IssuedCredential): StoredSdJwtCredentialSummary {
    const claims: SdJwtClaimPreviewItem[] = Object.keys(cred.disclosures).map((name) => {
      const sensitivity = classifyClaimSensitivity(name);
      return {
        name,
        previewValue: formatClaimPreviewValue(name, cred.claims[name]),
        sensitivity,
        selectedByDefault: sensitivity === "low",
      };
    });
    return {
      id: cred.id,
      label: cred.label,
      typ: cred.typ,
      alg: cred.alg,
      holderAlg: cred.holderAlg,
      vct: cred.vct,
      issuer: cred.issuer,
      subject: cred.subject,
      issuedAt: cred.issuedAt,
      expiresAt: cred.expiresAt,
      decoyDigestCount: cred.decoyDigestCount,
      hardwareBound: cred.hardwareBound,
      claims,
      issuerPublicKeyPem: cred.issuerPublicKeyPem,
      createdAt: cred.createdAt,
    };
  }

  async listCredentials(): Promise<StoredSdJwtCredentialSummary[]> {
    await this.ensureLoaded();
    return this.state.credentials.map((cred) => this.toSummary(cred));
  }

  async getCredential(id: string): Promise<Rfc9901IssuedCredential | null> {
    await this.ensureLoaded();
    return this.state.credentials.find((c) => c.id === id) ?? null;
  }

  async issueAndStoreCredential(input: {
    label: string;
    vct: string;
    issuer?: string;
    subject?: string;
    typ?: Rfc9901CredentialTyp;
    alg?: Rfc9901SigningAlg;
    holderAlg?: Rfc9901SigningAlg;
    claims: Readonly<Record<string, unknown>>;
    issuerKeyPair?: Rfc9901KeyPairPem;
    holderKeyPair?: Rfc9901KeyPairPem;
    ttlSeconds?: number;
    decoyDigestCount?: number;
    hardwareBound?: boolean;
  }): Promise<{
    credential: Rfc9901IssuedCredential;
    summary: StoredSdJwtCredentialSummary;
  }> {
    await this.ensureLoaded();
    const issuerKeyPair = input.issuerKeyPair ?? generateRfc9901KeyPair(input.alg ?? "ES256");
    const holderKeyPair =
      input.holderKeyPair ?? generateRfc9901KeyPair(input.holderAlg ?? issuerKeyPair.alg);

    const credential = issueRfc9901SdJwt({
      label: input.label,
      vct: input.vct,
      issuer: input.issuer,
      subject: input.subject,
      typ: input.typ,
      claims: input.claims,
      issuerKeyPair,
      holderKeyPair,
      ttlSeconds: input.ttlSeconds,
      decoyDigestCount: input.decoyDigestCount,
      hardwareBound: input.hardwareBound,
      now: this.now,
    });
    this.state.credentials = [credential, ...this.state.credentials].slice(0, 128);
    await this.persist();
    return { credential, summary: this.toSummary(credential) };
  }

  async deleteCredential(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const before = this.state.credentials.length;
    this.state.credentials = this.state.credentials.filter((c) => c.id !== id);
    if (this.state.credentials.length === before) return false;
    await this.persist();
    return true;
  }

  async previewSelectiveDisclosure(input: {
    credentialId: string;
    revealClaimNames: readonly string[];
    audience: string;
    nonce?: string;
  }): Promise<SdJwtDisclosurePreview | null> {
    const cred = await this.getCredential(input.credentialId);
    if (!cred) return null;
    const audience = input.audience.trim() || "https://verifier.example";
    const nonce = input.nonce?.trim() || `nonce_${randomBytes(12).toString("base64url")}`;
    const revealSet = new Set(input.revealClaimNames);

    const sharedClaims: { name: string; valuePreview: string }[] = [];
    const withheldClaimNames: string[] = [];
    const selectedDisclosures: string[] = [];

    for (const claimName of Object.keys(cred.disclosures)) {
      if (revealSet.has(claimName)) {
        sharedClaims.push({
          name: claimName,
          valuePreview: formatClaimPreviewValue(claimName, cred.claims[claimName]),
        });
        selectedDisclosures.push(cred.disclosures[claimName] as string);
      } else {
        withheldClaimNames.push(claimName);
      }
    }

    const prefix =
      selectedDisclosures.length > 0
        ? `${cred.issuerJwt}~${selectedDisclosures.join("~")}~`
        : `${cred.issuerJwt}~`;

    return {
      credentialId: cred.id,
      label: cred.label,
      vct: cred.vct,
      audience,
      nonce,
      hardwareBound: cred.hardwareBound,
      sharedClaims,
      withheldClaimNames,
      kbJwtPreview: {
        typ: "kb+jwt",
        alg: cred.holderAlg,
        aud: audience,
        nonce,
        sdHashPreview: sha256Base64UrlAscii(prefix),
        requiresHardwarePresence: cred.hardwareBound,
      },
    };
  }

  async approveAndPresent(input: {
    credentialId: string;
    revealClaimNames: readonly string[];
    audience: string;
    nonce: string;
    hardwarePresenceReceiptId?: string;
  }): Promise<Rfc9901PresentationBuildResult & { readonly issuerPublicKeyPem?: string }> {
    const cred = await this.getCredential(input.credentialId);
    if (!cred) {
      return {
        ok: false,
        errorCode: "SDJWT_CREDENTIAL_NOT_FOUND",
        reason: `SD-JWT credential "${input.credentialId}" was not found in vault.`,
      };
    }

    if (cred.hardwareBound) {
      const hwMgr = this.hardwareAuth?.() ?? null;
      if (!hwMgr) {
        return {
          ok: false,
          errorCode: "SDJWT_HARDWARE_PRESENCE_REQUIRED",
          reason: "Hardware-bound SD-JWT requires active WebAuthn L3 HardwarePresenceAuthManager.",
        };
      }
      const policy = await hwMgr.evaluateAuthPolicy({
        action: "sdjwt-holder-binding",
        method: "webauthn_uv_proof",
        receiptId: input.hardwarePresenceReceiptId,
        expectedContextId: cred.id,
      });
      if (!policy.allowed) {
        return {
          ok: false,
          errorCode: "SDJWT_HARDWARE_PRESENCE_REQUIRED",
          reason: `Hardware-bound SD-JWT refused: ${policy.reason}`,
        };
      }
    }

    const built = buildRfc9901Presentation({
      credential: cred,
      revealClaimNames: input.revealClaimNames,
      audience: input.audience,
      nonce: input.nonce,
      now: this.now,
    });
    return {
      ...built,
      ...(built.ok ? { issuerPublicKeyPem: cred.issuerPublicKeyPem } : {}),
    };
  }

  verifyPresentation(input: {
    presentation: string;
    issuerPublicKeyPem: string;
    expectedAudience: string;
    expectedNonce: string;
    expectedIssuer?: string;
    expectedVct?: string;
    enforceReplayProtection?: boolean;
  }): Rfc9901VerificationResult {
    return verifyRfc9901SdJwt({
      presentation: input.presentation,
      issuerPublicKeyPem: input.issuerPublicKeyPem,
      expectedAudience: input.expectedAudience,
      expectedNonce: input.expectedNonce,
      expectedIssuer: input.expectedIssuer,
      expectedVct: input.expectedVct,
      ...(input.enforceReplayProtection !== false ? { replayRegistry: this.replayRegistry } : {}),
      now: this.now,
    });
  }
}
