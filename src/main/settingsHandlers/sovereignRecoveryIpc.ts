import { join } from "node:path";
import { dialog, ipcMain, type BrowserWindow } from "electron";
import {
  ANLIFE_EXTENSION,
  ANLIFE_PQC_HYBRID_CIPHER_SUITE,
  ANLIFE_SCHEMA_VERSION,
  ML_KEM_768_CIPHERTEXT_BYTES,
  exportAnlifeBundle,
  openAnlifeStoresForDataDir,
  verifyAnlifeBundle,
} from "../../core/anlifeBundle.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  hasActiveSlip39KeySlot,
  keySlotsStateFor,
  openSlip39KeySlot,
  type EncryptedStore,
  type KeyringSecretBackend,
} from "../../core/encryptedStore.ts";
import type { ErasureReceiptStore } from "../../core/erasureCascade.ts";
import { assertExportTargetOutsideDataDir } from "../../core/exportFiles.ts";
import {
  recoverEncryptedStoreAccess,
  verifySlip39ShardsAgainstVault,
} from "../../core/keyRecovery.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import { dataDir, exportsDir } from "../../core/paths.ts";
import {
  PQC_TLS_HYBRID_COMPAT_GROUPS,
  PQC_TLS_HYBRID_GROUP,
  PQC_TLS_MIN_VERSION,
  PQC_TLS_PUBLIC_FALLBACK_GROUPS,
  getPqcTlsRuntimeCapabilities,
  runPqcClientHelloDiagnostic,
  type PqcClientHelloDiagnosticResult,
} from "../../core/pqcTls.ts";
import type { Reach } from "../../core/reach.ts";
import type { LocalSecretBackendProbe } from "../../core/secrets.ts";
import {
  Slip39Error,
  combineSlip39Shares,
  generateSlip39Shares,
  verifySlip39Mnemonic,
  type Slip39GroupSpec,
  type Slip39ShareValidationResult,
} from "../../core/slip39Recovery.ts";
import { SLIP39_WORDLIST } from "../../core/slip39Wordlist.ts";
import type { StationTlsTelemetry } from "../../core/station/types.ts";
import type {
  AnlifeHybridExportResult,
  AnlifeHybridVerifyResult,
  PqcTransportPolicyEntry,
  Slip39BackupMetadataView,
  Slip39GenerateActionResult,
  Slip39RecoverVaultResult,
  Slip39TestRestoreResult,
  SovereignRecoveryStatusView,
} from "../../shared/v80SovereignRecoveryIpc.ts";

/**
 * Main-process IPC handlers for Phase v8.0 Track 1 Settings surface:
 *   `Settings -> Sovereign Recovery & PQC Transport`
 *
 * Security invariants:
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 * - Sensitive data exports / key-splitting enforce `assertDataUnlocked(...)`.
 * - Zero cloud key escrow and zero plaintext shard writes to disk.
 */
export const SOVEREIGN_RECOVERY_IPC_CHANNELS = {
  status: "settings:sovereign-recovery-status",
  pqcDiagnostic: "settings:sovereign-recovery-pqc-diagnostic",
  setStationStrictPqcOnly: "settings:sovereign-recovery-station-strict-pqc",
  slip39Generate: "settings:sovereign-recovery-slip39-generate",
  slip39VerifyShare: "settings:sovereign-recovery-slip39-verify-share",
  slip39TestRestore: "settings:sovereign-recovery-slip39-test-restore",
  slip39RecoverVault: "settings:sovereign-recovery-slip39-recover-vault",
  anlifeExportHybrid: "settings:sovereign-recovery-anlife-export-hybrid",
  anlifeVerifyHybrid: "settings:sovereign-recovery-anlife-verify-hybrid",
} as const;

export interface SovereignRecoveryIpcDeps {
  readonly config: Pick<ConfigStore, "value" | "update">;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly getSettingsWindow?: () => BrowserWindow | null;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly getReach?: () => Reach | null;
  readonly getDataDir?: () => string;
  readonly encryptionLockState?: () => { locked: boolean; dataDir: string } | null;
  readonly recoverEncryptionAccess?: (input: {
    slip39Shards?: readonly string[];
    slip39Passphrase?: string;
    newPassphrase?: string;
  }) => Promise<
    | {
        ok: true;
        method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
        reboundToKeyring: boolean;
        passphraseSet?: boolean;
      }
    | { ok: false; error: string }
  >;
  readonly recoveryTargetKeyring?: () => {
    keyring?: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  } | null;
  readonly relaunchAfterRestore?: () => void;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function buildStationTlsTelemetry(
  config: Pick<ConfigStore, "value">,
  reach: Reach | null,
): StationTlsTelemetry {
  if (reach?.station) return reach.station.tlsTelemetry();
  const strictPqcOnly = config.value.devices?.stationStrictPqcOnly === true;
  return {
    mode: strictPqcOnly ? "strict-pqc-only" : "hybrid-compatible",
    modeLabel: strictPqcOnly
      ? "Strict PQC-only (X25519MLKEM768 exclusively; older phones without ML-KEM cannot connect)"
      : "TLS 1.3 Hybrid PQC Preferred (X25519MLKEM768 + phone-compatible X25519/P-256 fallback)",
    strictPqcOnly,
    minVersion: PQC_TLS_MIN_VERSION,
    ecdhCurve: strictPqcOnly ? PQC_TLS_HYBRID_GROUP : PQC_TLS_HYBRID_COMPAT_GROUPS,
    pqcConnections: 0,
    classicalTls13Connections: 0,
    rejectedConnections: 0,
    lastNegotiatedGroup: null,
  };
}

function buildTransportPolicies(stationTls: StationTlsTelemetry): readonly PqcTransportPolicyEntry[] {
  return Object.freeze([
    {
      transport: "Station Companion Server",
      minVersion: "TLSv1.3",
      ecdhCurve: stationTls.strictPqcOnly
        ? `${PQC_TLS_HYBRID_GROUP} (strict PQC-only)`
        : `${PQC_TLS_HYBRID_COMPAT_GROUPS} (PQC preferred + phone/browser TLS 1.3 fallback)`,
      failClosedOnDowngrade: true,
      preTransmitCertPinning: true,
    },
    {
      transport: "HomeCluster Fabric mTLS",
      minVersion: "TLSv1.3",
      ecdhCurve: PQC_TLS_HYBRID_GROUP,
      failClosedOnDowngrade: true,
      preTransmitCertPinning: true,
    },
    {
      transport: "AAIF A2A Agent Transport mTLS",
      minVersion: "TLSv1.3",
      ecdhCurve: PQC_TLS_HYBRID_GROUP,
      failClosedOnDowngrade: true,
      preTransmitCertPinning: true,
    },
    {
      transport: "PAIR LAN Offload mTLS",
      minVersion: "TLSv1.3",
      ecdhCurve: PQC_TLS_HYBRID_GROUP,
      failClosedOnDowngrade: true,
      preTransmitCertPinning: true,
    },
    {
      transport: "Connectors (Pinned LAN / Public SaaS)",
      minVersion: "TLSv1.3",
      ecdhCurve: `${PQC_TLS_HYBRID_GROUP} (pinned) / ${PQC_TLS_PUBLIC_FALLBACK_GROUPS} (public SaaS)`,
      failClosedOnDowngrade: true,
      preTransmitCertPinning: true,
    },
  ]);
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerSovereignRecoveryIpc(deps: SovereignRecoveryIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const resolveDataDir = (): string => deps.getDataDir?.() || dataDir();
  let lastDiagnostic: PqcClientHelloDiagnosticResult | null = null;

  const buildLocalStatus = (): SovereignRecoveryStatusView => {
    const stationTls = buildStationTlsTelemetry(deps.config, deps.getReach?.() ?? null);
    const configuredBackup = deps.config.value.sovereignRecovery?.slip39Backup ?? null;
    const backupValid = configuredBackup
      ? hasActiveSlip39KeySlot(resolveDataDir(), configuredBackup.fingerprintSha256)
      : false;
    return {
      pqcTls: getPqcTlsRuntimeCapabilities(),
      transports: buildTransportPolicies(stationTls),
      stationTls,
      anlifeSchema: ANLIFE_SCHEMA_VERSION,
      anlifeCipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
      mlKemCiphertextBytes: ML_KEM_768_CIPHERTEXT_BYTES,
      slip39WordlistCount: SLIP39_WORDLIST.length,
      slip39Backup: backupValid ? configuredBackup : null,
      slip39BackupValid: backupValid,
      slip39BackupStale: Boolean(configuredBackup && !backupValid),
      zeroCloudEscrow: true,
      hasEncryptedStore: Boolean(deps.getEncryptedStore?.()),
      dataLocked: deps.isDataLocked?.() === true,
      lastDiagnostic,
    };
  };

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.status,
    async (event): Promise<SovereignRecoveryStatusView> => {
      assertSettingsWindow(event);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<SovereignRecoveryStatusView>("sovereignRecovery.status");
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local status
        }
      }
      return buildLocalStatus();
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.setStationStrictPqcOnly,
    async (event, rawReq: unknown): Promise<SovereignRecoveryStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("changing Station strict PQC TLS policy");
      const req = asRecord(rawReq);
      if (typeof req["strictPqcOnly"] !== "boolean") {
        throw new Error('setStationStrictPqcOnly requires boolean "strictPqcOnly".');
      }
      const strictPqcOnly = req["strictPqcOnly"];
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<SovereignRecoveryStatusView>(
            "sovereignRecovery.setStationStrictPqcOnly",
            { strictPqcOnly },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local update
        }
      }
      await deps.config.update({
        devices: {
          ...deps.config.value.devices,
          stationStrictPqcOnly: strictPqcOnly,
        },
      });
      const reach = deps.getReach?.() ?? null;
      if (reach?.station?.running) {
        await reach.setStation(false);
        await reach.setStation(true);
      }
      return buildLocalStatus();
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.pqcDiagnostic,
    async (event, rawReq?: unknown): Promise<PqcClientHelloDiagnosticResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const params: Record<string, unknown> = {
        ...(typeof req["segmentSizeBytes"] === "number"
          ? { segmentSizeBytes: req["segmentSizeBytes"] }
          : {}),
        ...(typeof req["timeoutMs"] === "number" ? { timeoutMs: req["timeoutMs"] } : {}),
      };
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<PqcClientHelloDiagnosticResult>(
            "sovereignRecovery.pqcDiagnostic",
            params,
          );
          if (res && typeof res === "object") {
            lastDiagnostic = res;
            return res;
          }
        } catch {
          // Fall through to local diagnostic
        }
      }
      const res = await runPqcClientHelloDiagnostic({
        ...(typeof params["segmentSizeBytes"] === "number"
          ? { segmentSizeBytes: params["segmentSizeBytes"] }
          : {}),
        ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
      });
      lastDiagnostic = res;
      return res;
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39Generate,
    async (event, rawReq: unknown): Promise<Slip39GenerateActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("generating SLIP-0039 recovery shards for your encrypted vault");
      const req = asRecord(rawReq);
      if (req["secretSource"] !== undefined && req["secretSource"] !== "current-recovery-key") {
        return {
          ok: false,
          error:
            "Unsupported secretSource: SLIP-0039 shards must always split the active encrypted vault recovery key.",
        };
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<Slip39GenerateActionResult>(
            "sovereignRecovery.slip39Generate",
            { ...req, secretSource: "current-recovery-key" },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local generation
        }
      }
      try {
        const enc = deps.getEncryptedStore?.() ?? null;
        if (deps.isDataLocked?.() === true || !enc) {
          return {
            ok: false,
            error: "Unlock your encrypted vault before generating SLIP-0039 recovery shards.",
          };
        }
        const groupThreshold =
          typeof req["groupThreshold"] === "number" ? Math.trunc(req["groupThreshold"]) : 2;
        const rawGroups = Array.isArray(req["groups"]) ? req["groups"] : [];
        const groups: Slip39GroupSpec[] = rawGroups
          .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === "object"))
          .map((g, idx) => ({
            memberThreshold:
              typeof g["memberThreshold"] === "number" ? Math.trunc(g["memberThreshold"]) : 1,
            memberCount:
              typeof g["memberCount"] === "number" ? Math.trunc(g["memberCount"]) : 1,
            label:
              typeof g["label"] === "string" && g["label"].trim()
                ? g["label"].trim().slice(0, 64)
                : `Group ${idx + 1}`,
          }));
        if (groups.length === 0) {
          return { ok: false, error: "Specify at least one SLIP-0039 recovery group." };
        }
        const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
        const iterationExponent =
          typeof req["iterationExponent"] === "number" ? Math.trunc(req["iterationExponent"]) : 0;
        const extendable = req["extendable"] !== false;

        const currentDataDir = resolveDataDir();
        const secretBuf = enc.createSlip39RecoverySecret();
        let verifiedMaster: Buffer | null = null;
        try {
          verifiedMaster = openSlip39KeySlot(currentDataDir, secretBuf);
          if (!verifiedMaster || keySlotsStateFor(currentDataDir, verifiedMaster) !== "match") {
            return {
              ok: false,
              error:
                "Failed to verify sealed vault SLIP-0039 recovery slot on disk before generating shards.",
            };
          }
          const result = generateSlip39Shares({
            masterSecret: secretBuf,
            groupThreshold,
            groups,
            passphrase,
            iterationExponent,
            extendable,
          });
          const backupMetadata: Slip39BackupMetadataView = {
            fingerprintSha256: result.masterSecretFingerprintSha256,
            identifier: result.identifier,
            groupThreshold: result.groupThreshold,
            groupCount: result.groupCount,
            groups: result.groups.map((g) => ({
              label: g.label,
              memberThreshold: g.memberThreshold,
              memberCount: g.memberCount,
            })),
            extendable: result.extendable,
            hasPassphrase: passphrase.length > 0,
            createdAt: new Date().toISOString(),
          };
          await deps.config.update({
            sovereignRecovery: {
              ...deps.config.value.sovereignRecovery,
              slip39Backup: backupMetadata,
            },
          });
          return { ok: true, secretSource: "current-recovery-key", result, backupMetadata };
        } finally {
          secretBuf.fill(0);
          verifiedMaster?.fill(0);
        }
      } catch (err: unknown) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39VerifyShare,
    async (event, rawMnemonic: unknown): Promise<Slip39ShareValidationResult> => {
      assertSettingsWindow(event);
      const mnemonic = typeof rawMnemonic === "string" ? rawMnemonic : "";
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<Slip39ShareValidationResult>(
            "sovereignRecovery.slip39VerifyShare",
            { mnemonic },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local verification
        }
      }
      return verifySlip39Mnemonic(mnemonic);
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39TestRestore,
    async (event, rawReq: unknown): Promise<Slip39TestRestoreResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<Slip39TestRestoreResult>(
            "sovereignRecovery.slip39TestRestore",
            req,
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local test-restore
        }
      }
      const rawMnemonics = Array.isArray(req["mnemonics"]) ? req["mnemonics"] : [];
      const mnemonics = rawMnemonics
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.trim())
        .filter(Boolean);
      const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
      const expectedFingerprintSha256 =
        typeof req["expectedFingerprintSha256"] === "string"
          ? req["expectedFingerprintSha256"].trim()
          : null;
      const targetDir = deps.encryptionLockState?.()?.dataDir || resolveDataDir();
      return verifySlip39ShardsAgainstVault({
        dataDir: targetDir,
        mnemonics,
        passphrase,
        expectedFingerprintSha256,
        secretBackend: deps.recoveryTargetKeyring?.()?.secretBackend,
      });
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39RecoverVault,
    async (event, rawReq: unknown): Promise<Slip39RecoverVaultResult> => {
      // Intentionally gated by assertSettingsWindow ONLY (NOT assertDataUnlocked) because
      // SLIP-0039 vault recovery exists specifically to unlock/recover a locked vault!
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const rawMnemonics = Array.isArray(req["mnemonics"]) ? req["mnemonics"] : [];
      const mnemonics = rawMnemonics
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.trim())
        .filter(Boolean);
      const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
      const newPassphrase =
        typeof req["newPassphrase"] === "string" && req["newPassphrase"].length > 0
          ? req["newPassphrase"]
          : undefined;
      if (mnemonics.length === 0) {
        return {
          ok: false,
          errorCode: "EMPTY_SHARES",
          error: "Paste at least one SLIP-0039 recovery share mnemonic.",
        };
      }
      const wasLocked = deps.isDataLocked?.() === true || deps.encryptionLockState?.()?.locked === true;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<Slip39RecoverVaultResult>(
            "sovereignRecovery.slip39RecoverVault",
            {
              mnemonics,
              passphrase,
              ...(newPassphrase !== undefined ? { newPassphrase } : {}),
            },
          );
          if (res && typeof res === "object") {
            if (res.ok && wasLocked && !res.unlocked) {
              setTimeout(() => deps.relaunchAfterRestore?.(), 250);
            }
            return res;
          }
        } catch {
          // Fall through to local vault recovery
        }
      }
      try {
        if (deps.recoverEncryptionAccess) {
          const res = await deps.recoverEncryptionAccess({
            slip39Shards: mnemonics,
            slip39Passphrase: passphrase,
            ...(newPassphrase !== undefined ? { newPassphrase } : {}),
          });
          if (!res.ok) {
            return { ok: false, errorCode: "VAULT_RECOVERY_FAILED", error: res.error };
          }
          if (wasLocked) {
            setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          }
          return {
            ok: true,
            method: "slip39",
            unlocked: !wasLocked,
            reboundToKeyring: res.reboundToKeyring,
            passphraseSet: res.passphraseSet === true,
            ...(wasLocked ? { requiresRelaunch: true } : {}),
          };
        }
        const targetDir = deps.encryptionLockState?.()?.dataDir || resolveDataDir();
        const keyringCtx = deps.recoveryTargetKeyring?.();
        const recovered = await recoverEncryptedStoreAccess({
          dataDir: targetDir,
          slip39Shards: mnemonics,
          slip39Passphrase: passphrase,
          ...(newPassphrase !== undefined ? { newPassphrase } : {}),
          ...(keyringCtx?.keyring ? { keyring: keyringCtx.keyring } : {}),
          ...(keyringCtx?.secretBackend ? { secretBackend: keyringCtx.secretBackend } : {}),
        });
        if (wasLocked) {
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
        }
        return {
          ok: true,
          method: "slip39",
          unlocked: !wasLocked,
          reboundToKeyring: recovered.reboundToKeyring,
          passphraseSet: recovered.passphraseSet,
          ...(wasLocked ? { requiresRelaunch: true } : {}),
        };
      } catch (err: unknown) {
        return {
          ok: false,
          errorCode: err instanceof Slip39Error ? err.code : "VAULT_RECOVERY_FAILED",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.anlifeExportHybrid,
    async (event, rawReq: unknown): Promise<AnlifeHybridExportResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("exporting a hybrid X25519+ML-KEM-768 .anlife v2 archive");
      const req = asRecord(rawReq);
      const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
      if (passphrase.trim().length < 8) {
        return {
          ok: false,
          canceled: false,
          error: "Passphrase must be at least 8 characters to export a hybrid .anlife v2 archive.",
        };
      }

      let outputPath =
        typeof req["outputPath"] === "string" && req["outputPath"].trim()
          ? req["outputPath"].trim()
          : "";
      if (!outputPath) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const defaultPath = join(exportsDir(), `astra-sovereign-pqc-${stamp}${ANLIFE_EXTENSION}`);
        const parent = deps.getSettingsWindow?.() ?? undefined;
        const picked = parent
          ? await dialog.showSaveDialog(parent, {
              title: "Export Hybrid X25519+ML-KEM-768 .anlife v2 Archive",
              defaultPath,
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            })
          : await dialog.showSaveDialog({
              title: "Export Hybrid X25519+ML-KEM-768 .anlife v2 Archive",
              defaultPath,
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            });
        if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
        outputPath = picked.filePath;
      }
      if (!outputPath.endsWith(ANLIFE_EXTENSION)) outputPath = `${outputPath}${ANLIFE_EXTENSION}`;

      const rawSlipMnemonics = Array.isArray(req["slip39Mnemonics"])
        ? req["slip39Mnemonics"]
            .filter((m): m is string => typeof m === "string")
            .map((m) => m.trim())
            .filter(Boolean)
        : [];
      const slip39Passphrase =
        typeof req["slip39Passphrase"] === "string" ? req["slip39Passphrase"] : "";

      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<AnlifeHybridExportResult>(
            "sovereignRecovery.anlifeExportHybrid",
            {
              passphrase,
              outputPath,
              ...(rawSlipMnemonics.length > 0
                ? { slip39Mnemonics: rawSlipMnemonics, slip39Passphrase }
                : {}),
            },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local export
        }
      }

      let recoveryMasterSecret: Buffer | undefined;
      try {
        if (rawSlipMnemonics.length > 0) {
          recoveryMasterSecret = combineSlip39Shares(rawSlipMnemonics, slip39Passphrase).masterSecret;
        }
        const currentDataDir = resolveDataDir();
        await assertExportTargetOutsideDataDir(outputPath, currentDataDir);
        const existingMem = deps.getMemoryOs?.() ?? null;
        const existingRec = deps.getErasureReceiptStore?.() ?? null;
        const stores =
          existingMem && existingRec
            ? { memoryOs: existingMem, receiptStore: existingRec }
            : openAnlifeStoresForDataDir({
                dataDir: currentDataDir,
                encryptedStore: deps.getEncryptedStore?.() ?? null,
              });
        const cfgVal = deps.config.value;
        const summary = await exportAnlifeBundle({
          outputPath,
          passphrase,
          ...(recoveryMasterSecret ? { recoveryMasterSecret } : {}),
          memoryOs: stores.memoryOs,
          receiptStore: stores.receiptStore,
          personaSoul: {
            characterName: cfgVal.character?.displayName?.trim() || "Astra Navi",
            userAddress: cfgVal.character?.userAddress?.trim() || "Captain",
            toneSummary: "Local-first sovereign companion",
            ownerRules: [],
          },
          dataDir: currentDataDir,
        });
        return { ok: true, canceled: false, summary };
      } catch (err: unknown) {
        return {
          ok: false,
          canceled: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        recoveryMasterSecret?.fill(0);
      }
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.anlifeVerifyHybrid,
    async (event, rawReq: unknown): Promise<AnlifeHybridVerifyResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
      const rawSlipMnemonics = Array.isArray(req["slip39Mnemonics"])
        ? req["slip39Mnemonics"]
            .filter((m): m is string => typeof m === "string")
            .map((m) => m.trim())
            .filter(Boolean)
        : [];
      const slip39Passphrase =
        typeof req["slip39Passphrase"] === "string" ? req["slip39Passphrase"] : "";
      if (rawSlipMnemonics.length === 0 && passphrase.trim().length < 8) {
        return {
          ok: false,
          canceled: false,
          error:
            "Enter the archive passphrase (at least 8 characters) or SLIP-0039 recovery shards to verify .anlife.",
        };
      }

      let inputPath =
        typeof req["inputPath"] === "string" && req["inputPath"].trim()
          ? req["inputPath"].trim()
          : "";
      if (!inputPath) {
        const parent = deps.getSettingsWindow?.() ?? undefined;
        const picked = parent
          ? await dialog.showOpenDialog(parent, {
              title: "Verify Hybrid .anlife v2 Archive",
              properties: ["openFile"],
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            })
          : await dialog.showOpenDialog({
              title: "Verify Hybrid .anlife v2 Archive",
              properties: ["openFile"],
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            });
        if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
        inputPath = picked.filePaths[0];
      }

      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<AnlifeHybridVerifyResult>(
            "sovereignRecovery.anlifeVerifyHybrid",
            {
              passphrase,
              inputPath,
              ...(rawSlipMnemonics.length > 0
                ? { slip39Mnemonics: rawSlipMnemonics, slip39Passphrase }
                : {}),
            },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local verify
        }
      }

      let recoveryMasterSecret: Buffer | undefined;
      try {
        if (rawSlipMnemonics.length > 0) {
          recoveryMasterSecret = combineSlip39Shares(rawSlipMnemonics, slip39Passphrase).masterSecret;
        }
        const verified = await verifyAnlifeBundle(inputPath, passphrase, {
          ...(recoveryMasterSecret ? { recoveryMasterSecret } : {}),
        });
        return {
          ok: true,
          canceled: false,
          schema: verified.schema,
          bundleId: verified.bundleId,
          exportedAt: verified.exportedAt,
          manifestSha256: verified.manifestSha256,
          cipherSuite: verified.cipherSuite,
          pqcHybrid: verified.pqcHybrid,
          mlKemCiphertextBytes: verified.mlKemCiphertextBytes,
          counts: verified.counts,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          canceled: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        recoveryMasterSecret?.fill(0);
      }
    },
  );
}
