export type ClaimAttestationTier = "A" | "B" | "C" | "D";

export interface StaleAttestationFinding {
  code: "stale_attestation";
  claimId: string;
  tier: string;
  reason: string;
  filePath?: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface ClaimsAttestationEntry {
  claimId: string;
  tier: ClaimAttestationTier;
  status: string;
  attestedCommit: string;
  attestedAt: string;
  rowDigest: string;
  citedFiles: Record<string, string>;
  attestationDigest: string;
}

export interface ClaimsAttestationDocument {
  schemaVersion: 1;
  generatedAt: string;
  attestedCommit: string;
  tierCounts: Record<ClaimAttestationTier, number>;
  claims: Record<string, ClaimsAttestationEntry>;
}

export interface BuildClaimsAttestationsResult {
  document: ClaimsAttestationDocument;
  totalClaims: number;
  updatedCount: number;
  uniqueFilesHashed: number;
}

export interface VerifyClaimsAttestationsResult {
  ok: boolean;
  skipped: boolean;
  checkedClaims: number;
  checkedFiles: number;
  findings: StaleAttestationFinding[];
  failures: string[];
  detail: string;
}

export const ALLOWED_ATTESTATION_TIERS: readonly ClaimAttestationTier[];
export function computeFileSha256(filePath: string): Promise<string>;
export function computeAttestationDigest(entry: Record<string, unknown>): string;
export function buildClaimsAttestations(options?: {
  rootDir?: string;
  onlyClaims?: readonly string[];
  force?: boolean;
  attestedCommit?: string;
  attestedAt?: string;
}): Promise<BuildClaimsAttestationsResult>;
export function verifyClaimsAttestations(options?: {
  rootDir?: string;
}): Promise<VerifyClaimsAttestationsResult>;
