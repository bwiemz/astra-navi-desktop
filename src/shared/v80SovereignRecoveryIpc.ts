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
import type { StationTlsTelemetry } from "../core/station/types.ts";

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

export interface Slip39BackupMetadataView {
  fingerprintSha256: string;
  identifier: number;
  groupThreshold: number;
  groupCount: number;
  groups: Array<{
    label: string;
    memberThreshold: number;
    memberCount: number;
  }>;
  extendable: boolean;
  hasPassphrase: boolean;
  createdAt: string;
}

export interface SovereignRecoveryStatusView {
  readonly pqcTls: PqcTlsRuntimeCapabilities;
  readonly transports: readonly PqcTransportPolicyEntry[];
  readonly stationTls: StationTlsTelemetry;
  readonly anlifeSchema: string;
  readonly anlifeCipherSuite: string;
  readonly mlKemCiphertextBytes: number;
  readonly slip39WordlistCount: number;
  readonly slip39Backup: Slip39BackupMetadataView | null;
  /** True strictly when on-disk `key-slots.json` holds an active `slip39` slot matching `slip39Backup`. */
  readonly slip39BackupValid?: boolean;
  /** True when a legacy/stale `slip39Backup` record exists in config without a matching active `slip39` slot on disk. */
  readonly slip39BackupStale?: boolean;
  readonly zeroCloudEscrow: true;
  readonly hasEncryptedStore: boolean;
  readonly dataLocked: boolean;
  readonly lastDiagnostic: PqcClientHelloDiagnosticResult | null;
}

export interface StationStrictPqcRequest {
  readonly strictPqcOnly: boolean;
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
  readonly secretSource?: "current-recovery-key";
}

export type Slip39GenerateActionResult =
  | {
      readonly ok: true;
      readonly secretSource: "current-recovery-key";
      readonly result: Slip39GenerationResult;
      readonly backupMetadata: Slip39BackupMetadataView;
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
      readonly unlocksRealVault: true;
      readonly recoveredBits: number;
      readonly fingerprintSha256: string;
      readonly matchesExpected: boolean | null;
      readonly identifier: number;
      readonly groupThreshold: number;
      readonly groupCount: number;
      readonly usedGroupsCount: number;
      readonly usedSharesCount: number;
    }
  | {
      readonly ok: false;
      readonly unlocksRealVault: false;
      readonly errorCode: string;
      readonly error: string;
    };

export interface Slip39RecoverVaultRequest {
  readonly mnemonics: readonly string[];
  readonly passphrase?: string;
  readonly newPassphrase?: string;
}

export type Slip39RecoverVaultResult =
  | {
      readonly ok: true;
      readonly method: "slip39";
      readonly unlocked: boolean;
      readonly reboundToKeyring: boolean;
      readonly passphraseSet: boolean;
      readonly requiresRelaunch?: boolean;
    }
  | { readonly ok: false; readonly errorCode: string; readonly error: string };

export interface AnlifeHybridExportRequest {
  readonly passphrase: string;
  readonly outputPath?: string;
  readonly slip39Mnemonics?: readonly string[];
  readonly slip39Passphrase?: string;
}

export type AnlifeHybridExportResult =
  | { readonly ok: true; readonly canceled: false; readonly summary: AnlifeExportSummary }
  | { readonly ok: false; readonly canceled: true }
  | { readonly ok: false; readonly canceled: false; readonly error: string };

export interface AnlifeHybridVerifyRequest {
  readonly passphrase?: string;
  readonly inputPath?: string;
  readonly slip39Mnemonics?: readonly string[];
  readonly slip39Passphrase?: string;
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
  setStationStrictPqcOnly(req: StationStrictPqcRequest): Promise<SovereignRecoveryStatusView>;
  slip39Generate(req: Slip39GenerateRequest): Promise<Slip39GenerateActionResult>;
  slip39VerifyShare(mnemonic: string): Promise<Slip39ShareValidationResult>;
  slip39TestRestore(req: Slip39TestRestoreRequest): Promise<Slip39TestRestoreResult>;
  slip39RecoverVault(req: Slip39RecoverVaultRequest): Promise<Slip39RecoverVaultResult>;
  anlifeExportHybrid(req: AnlifeHybridExportRequest): Promise<AnlifeHybridExportResult>;
  anlifeVerifyHybrid(req: AnlifeHybridVerifyRequest): Promise<AnlifeHybridVerifyResult>;
}
