import type { AnlifeExportSummary, AnlifeManifestCounts } from "../core/anlifeBundle.ts";
import type {
  PqcClientHelloDiagnosticResult,
  PqcTlsRuntimeCapabilities,
} from "../core/pqcTls.ts";
import type {
  Slip39GenerationResult,
  Slip39GroupSpec,
  Slip39ShareValidationResult,
} from "../core/slip39Recovery.ts";

/**
 * Shared IPC contracts for Phase v8.0 Track 1:
 *   Settings -> *Sovereign Recovery & PQC Transport*
 *
 * Bridges:
 *   `src/core/pqcTls.ts` + `src/core/anlifeBundle.ts` + `src/core/slip39Recovery.ts`
 *     -> `src/daemon/handlers/configRecoveryHandlers.ts`
 *     -> `src/main/settingsHandlers/sovereignRecoveryIpc.ts`
 *     -> `src/preload/settings.ts` (`window.aichanSettings.sovereignRecovery`)
 *     -> `src/renderer/src/settings/sovereignRecoveryPanel.ts`
 */

export interface PqcTransportPolicyEntry {
  readonly transport: string;
  readonly minVersion: "TLSv1.3";
  readonly ecdhCurve: string;
  readonly failClosedOnDowngrade: boolean;
  readonly preTransmitCertPinning: boolean;
}

export interface SovereignRecoveryStatusView {
  readonly pqcTls: PqcTlsRuntimeCapabilities;
  readonly transports: readonly PqcTransportPolicyEntry[];
  readonly anlifeSchema: string;
  readonly anlifeCipherSuite: string;
  readonly mlKemCiphertextBytes: number;
  readonly slip39WordlistCount: number;
  readonly zeroCloudEscrow: true;
  readonly hasEncryptedStore: boolean;
  readonly dataLocked: boolean;
  readonly lastDiagnostic: PqcClientHelloDiagnosticResult | null;
}

export interface PqcDiagnosticRequest {
  readonly segmentSizeBytes?: number;
  readonly timeoutMs?: number;
}

export interface Slip39GenerateRequest {
  readonly groupThreshold: number;
  readonly groups: readonly Slip39GroupSpec[];
  readonly passphrase?: string;
  readonly iterationExponent?: number;
  readonly extendable?: boolean;
  readonly secretSource?: "fresh-256bit" | "current-recovery-key";
}

export type Slip39GenerateActionResult =
  | {
      readonly ok: true;
      readonly secretSource: "fresh-256bit" | "current-recovery-key";
      readonly result: Slip39GenerationResult;
    }
  | { readonly ok: false; readonly error: string };

export interface Slip39TestRestoreRequest {
  readonly mnemonics: readonly string[];
  readonly passphrase?: string;
  readonly expectedFingerprintSha256?: string;
}

export type Slip39TestRestoreResult =
  | {
      readonly ok: true;
      readonly recoveredBits: number;
      readonly fingerprintSha256: string;
      readonly matchesExpected: boolean | null;
      readonly identifier: number;
      readonly groupThreshold: number;
      readonly groupCount: number;
      readonly usedGroupsCount: number;
      readonly usedSharesCount: number;
    }
  | { readonly ok: false; readonly errorCode: string; readonly error: string };

export interface AnlifeHybridExportRequest {
  readonly passphrase: string;
  readonly outputPath?: string;
}

export type AnlifeHybridExportResult =
  | { readonly ok: true; readonly canceled: false; readonly summary: AnlifeExportSummary }
  | { readonly ok: false; readonly canceled: true }
  | { readonly ok: false; readonly canceled: false; readonly error: string };

export interface AnlifeHybridVerifyRequest {
  readonly passphrase: string;
  readonly inputPath?: string;
}

export type AnlifeHybridVerifyResult =
  | {
      readonly ok: true;
      readonly canceled: false;
      readonly schema: string;
      readonly bundleId: string;
      readonly exportedAt: string;
      readonly manifestSha256: string;
      readonly cipherSuite: string;
      readonly pqcHybrid: boolean;
      readonly mlKemCiphertextBytes: number;
      readonly counts: AnlifeManifestCounts;
    }
  | { readonly ok: false; readonly canceled: true }
  | { readonly ok: false; readonly canceled: false; readonly error: string };

export interface SovereignRecoveryBridge {
  status(): Promise<SovereignRecoveryStatusView>;
  runPqcDiagnostic(req?: PqcDiagnosticRequest): Promise<PqcClientHelloDiagnosticResult>;
  slip39Generate(req: Slip39GenerateRequest): Promise<Slip39GenerateActionResult>;
  slip39VerifyShare(mnemonic: string): Promise<Slip39ShareValidationResult>;
  slip39TestRestore(req: Slip39TestRestoreRequest): Promise<Slip39TestRestoreResult>;
  anlifeExportHybrid(req: AnlifeHybridExportRequest): Promise<AnlifeHybridExportResult>;
  anlifeVerifyHybrid(req: AnlifeHybridVerifyRequest): Promise<AnlifeHybridVerifyResult>;
}
