import { randomBytes, timingSafeEqual } from "node:crypto";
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
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { ErasureReceiptStore } from "../../core/erasureCascade.ts";
import { assertExportTargetOutsideDataDir } from "../../core/exportFiles.ts";
import { parseRecoveryKey } from "../../core/keyRecovery.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import { dataDir, exportsDir } from "../../core/paths.ts";
import {
  PQC_TLS_HYBRID_GROUP,
  PQC_TLS_PUBLIC_FALLBACK_GROUPS,
  getPqcTlsRuntimeCapabilities,
  runPqcClientHelloDiagnostic,
  type PqcClientHelloDiagnosticResult,
} from "../../core/pqcTls.ts";
import {
  Slip39Error,
  combineSlip39Shares,
  generateSlip39Shares,
  verifySlip39Mnemonic,
  type Slip39GroupSpec,
  type Slip39ShareValidationResult,
} from "../../core/slip39Recovery.ts";
import { SLIP39_WORDLIST } from "../../core/slip39Wordlist.ts";
import type {
  AnlifeHybridExportResult,
  AnlifeHybridVerifyResult,
  PqcTransportPolicyEntry,
  Slip39GenerateActionResult,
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
  slip39Generate: "settings:sovereign-recovery-slip39-generate",
  slip39VerifyShare: "settings:sovereign-recovery-slip39-verify-share",
  slip39TestRestore: "settings:sovereign-recovery-slip39-test-restore",
  anlifeExportHybrid: "settings:sovereign-recovery-anlife-export-hybrid",
  anlifeVerifyHybrid: "settings:sovereign-recovery-anlife-verify-hybrid",
} as const;

export interface SovereignRecoveryIpcDeps {
  readonly config: Pick<ConfigStore, "value">;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly getSettingsWindow?: () => BrowserWindow | null;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly getDataDir?: () => string;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

const TRANSPORT_POLICIES: readonly PqcTransportPolicyEntry[] = Object.freeze([
  {
    transport: "Station Companion Server",
    minVersion: "TLSv1.3",
    ecdhCurve: PQC_TLS_HYBRID_GROUP,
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

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerSovereignRecoveryIpc(deps: SovereignRecoveryIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const resolveDataDir = (): string => deps.getDataDir?.() || dataDir();
  let lastDiagnostic: PqcClientHelloDiagnosticResult | null = null;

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
      return {
        pqcTls: getPqcTlsRuntimeCapabilities(),
        transports: TRANSPORT_POLICIES,
        anlifeSchema: ANLIFE_SCHEMA_VERSION,
        anlifeCipherSuite: ANLIFE_PQC_HYBRID_CIPHER_SUITE,
        mlKemCiphertextBytes: ML_KEM_768_CIPHERTEXT_BYTES,
        slip39WordlistCount: SLIP39_WORDLIST.length,
        zeroCloudEscrow: true,
        hasEncryptedStore: Boolean(deps.getEncryptedStore?.()),
        dataLocked: deps.isDataLocked?.() === true,
        lastDiagnostic,
      };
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
      const req = asRecord(rawReq);
      const secretSource =
        req["secretSource"] === "current-recovery-key" ? "current-recovery-key" : "fresh-256bit";
      if (secretSource === "current-recovery-key") {
        assertDataUnlocked("generating SLIP-0039 shards for your encrypted recovery key");
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<Slip39GenerateActionResult>(
            "sovereignRecovery.slip39Generate",
            req,
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local generation
        }
      }
      try {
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

        let secretBuf: Buffer;
        if (secretSource === "current-recovery-key") {
          const enc = deps.getEncryptedStore?.() ?? null;
          if (!enc) {
            return { ok: false, error: "Encrypted storage must be unlocked to split a recovery key." };
          }
          secretBuf = parseRecoveryKey(enc.createNewRecoveryKey());
        } else {
          secretBuf = randomBytes(32);
        }

        try {
          const result = generateSlip39Shares({
            masterSecret: secretBuf,
            groupThreshold,
            groups,
            passphrase,
            iterationExponent,
            extendable,
          });
          return { ok: true, secretSource, result };
        } finally {
          secretBuf.fill(0);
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
      const expectedFp =
        typeof req["expectedFingerprintSha256"] === "string" &&
        /^[0-9a-f]{64}$/i.test(req["expectedFingerprintSha256"].trim())
          ? req["expectedFingerprintSha256"].trim().toLowerCase()
          : null;
      try {
        const combined = combineSlip39Shares(mnemonics, passphrase);
        const recoveredBits = combined.masterSecret.length * 8;
        combined.masterSecret.fill(0);
        const matchesExpected =
          expectedFp === null
            ? null
            : timingSafeEqual(
                Buffer.from(combined.fingerprintSha256, "hex"),
                Buffer.from(expectedFp, "hex"),
              );
        return {
          ok: true,
          recoveredBits,
          fingerprintSha256: combined.fingerprintSha256,
          matchesExpected,
          identifier: combined.identifier,
          groupThreshold: combined.groupThreshold,
          groupCount: combined.groupCount,
          usedGroupsCount: combined.usedGroupsCount,
          usedSharesCount: combined.usedSharesCount,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          errorCode: err instanceof Slip39Error ? err.code : "RECOVERY_FAILED",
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

      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<AnlifeHybridExportResult>(
            "sovereignRecovery.anlifeExportHybrid",
            { passphrase, outputPath },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local export
        }
      }

      try {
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
      }
    },
  );

  ipcMain.handle(
    SOVEREIGN_RECOVERY_IPC_CHANNELS.anlifeVerifyHybrid,
    async (event, rawReq: unknown): Promise<AnlifeHybridVerifyResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const passphrase = typeof req["passphrase"] === "string" ? req["passphrase"] : "";
      if (passphrase.trim().length < 8) {
        return {
          ok: false,
          canceled: false,
          error: "Enter the archive passphrase (at least 8 characters) to verify .anlife.",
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
            { passphrase, inputPath },
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall through to local verify
        }
      }

      try {
        const verified = await verifyAnlifeBundle(inputPath, passphrase);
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
      }
    },
  );
}
