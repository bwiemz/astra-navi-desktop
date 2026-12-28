import { join } from "node:path";
import { dialog, ipcMain, type BrowserWindow } from "electron";
import {
  ANLIFE_EXTENSION,
  exportAnlifeBundle,
  importAnlifeBundle,
  openAnlifeStoresForDataDir,
  type AnlifePersonaSoul,
} from "../../core/anlifeBundle.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  executeCryptographicErasure,
  previewCryptographicErasure,
  verifyErasureCascadeReceipt,
  type ErasureCascadeExecutionResult,
  type ErasureCascadePreviewResult,
  type ErasureCascadeReceipt,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import type { LiveSurfacePurgeResult } from "../../core/erasureLiveSurfaces.ts";
import { assertExportTargetOutsideDataDir } from "../../core/exportFiles.ts";
import type { MemoryStore } from "../../core/memory.ts";
import { whyNotErasable } from "../../core/memory/policy.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import { dataDir, exportsDir } from "../../core/paths.ts";
import { wordPlaceName } from "../../shared/erasureSurfaceSummary.ts";
import type {
  AnlifeExportActionInput,
  AnlifeExportActionResult,
  AnlifeImportActionInput,
  AnlifeImportActionResult,
  ErasureCascadePreviewView,
  ErasureCascadeRunInput,
  ErasureCascadeRunView,
  ErasureReceiptView,
  ExclusionRuleView,
  MemoryOsAddFactInput,
  MemoryOsSnapshotView,
} from "../../shared/v6MountedIpc.ts";

/**
 * Main-process IPC handlers for the Settings *Memory & Privacy* panel (`src/main/settingsHandlers/memoryOsPrivacyIpc.ts`).
 *
 * Mounts 3 v5 core modules end-to-end into the Electron Settings window:
 * 1. `src/core/memoryOs.ts` — 6-tier Memory OS inspection, timeline query & fact authoring
 * 2. `src/core/erasureCascade.ts` — 7-surface cryptographic erasure & verified receipt log (`0/7` residual)
 * 3. `src/core/anlifeBundle.ts` — Signed/encrypted `.anlife` (`astra.companion.v2`) export & import
 *
 * Every handler enforces `assertSettingsWindow(event)` and mutations enforce `assertDataUnlocked(...)`.
 */

export const MEMORY_OS_PRIVACY_IPC_CHANNELS = {
  memoryOsSnapshot: "settings:memory-os-snapshot",
  memoryOsQueryTimeline: "settings:memory-os-query-timeline",
  memoryOsAddFact: "settings:memory-os-add-fact",
  erasureCascadePreview: "settings:erasure-cascade-preview",
  erasureCascadeRun: "settings:erasure-cascade-run",
  erasureReceiptsList: "settings:erasure-receipts-list",
  anlifeExport: "settings:anlife-export",
  anlifeImport: "settings:anlife-import",
  exclusionsList: "settings:exclusions-list",
  exclusionsAdd: "settings:exclusions-add",
  exclusionsRemove: "settings:exclusions-remove",
} as const;

export interface MemoryOsPrivacyIpcDeps {
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  config: Pick<ConfigStore, "value" | "update">;
  getSettingsWindow?: () => BrowserWindow | null;
  getMemoryOs: () => MemoryOsStore | null;
  getMemoryStore?: () => MemoryStore | null;
  getErasureReceiptStore: () => ErasureReceiptStore | null;
  getEncryptedStore?: () => EncryptedStore | null;
  getDataDir?: () => string;
  /** Daemon-backed read-only whole-term erasure preview RPC executor (preferred over fallback). */
  previewDaemonErasureCascade?: (params: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
  }) => Promise<ErasureCascadePreviewResult>;
  /** Daemon-backed 7-surface erasure RPC executor (preferred over fallback). */
  executeDaemonErasureCascade?: (params: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
    reason: string;
  }) => Promise<ErasureCascadeExecutionResult>;
  listDaemonErasureReceipts?: () => Promise<ErasureCascadeReceipt[]>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean))];
}

function defaultPersonaSoulFromConfig(config: Pick<ConfigStore, "value">): Partial<AnlifePersonaSoul> {
  const val = config.value as Record<string, unknown>;
  const characterName =
    typeof val["companionName"] === "string" && val["companionName"].trim()
      ? val["companionName"].trim()
      : "Astra";
  return {
    characterName,
    userAddress: "Captain",
    toneSummary: "Direct, warm, local-first companion",
    ownerRules: [],
  };
}

function verifyReceiptsList(receipts: readonly ErasureCascadeReceipt[]): ErasureReceiptView[] {
  const out: ErasureReceiptView[] = [];
  let prevHash: string | null = null;
  for (const receipt of receipts) {
    const hashOk = verifyErasureCascadeReceipt(receipt);
    const chainOk = receipt.prevReceiptHash === prevHash;
    out.push({ receipt, verified: hashOk && chainOk });
    prevHash = receipt.receiptHash;
  }
  return out;
}

/**
 * Registers all Settings *Memory & Privacy* IPC handlers (Memory OS 6-tier, 7-surface erasure
 * cascade & `.anlife` bundle export/import).
 */
export function registerMemoryOsPrivacyIpc(deps: MemoryOsPrivacyIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const resolveDataDir = (): string => deps.getDataDir?.() || dataDir();

  let fallbackStores: { memoryOs: MemoryOsStore; receiptStore: ErasureReceiptStore } | null = null;

  const resolveStores = (): { memoryOs: MemoryOsStore; receiptStore: ErasureReceiptStore } => {
    const injectedMem = deps.getMemoryOs();
    const injectedReceipts = deps.getErasureReceiptStore();
    if (injectedMem && injectedReceipts) {
      return { memoryOs: injectedMem, receiptStore: injectedReceipts };
    }
    if (!fallbackStores) {
      fallbackStores = openAnlifeStoresForDataDir({
        dataDir: resolveDataDir(),
        encryptedStore: deps.getEncryptedStore?.() ?? null,
      });
    }
    return {
      memoryOs: injectedMem ?? fallbackStores.memoryOs,
      receiptStore: injectedReceipts ?? fallbackStores.receiptStore,
    };
  };

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot,
    async (event, rawOptions: unknown): Promise<MemoryOsSnapshotView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("reading Memory OS tiers");
      const opts = asRecord(rawOptions);
      const limit = typeof opts["limit"] === "number" ? opts["limit"] : 25;
      const compartmentId =
        typeof opts["compartmentId"] === "string" && opts["compartmentId"].trim()
          ? opts["compartmentId"].trim()
          : undefined;
      const { memoryOs } = resolveStores();
      return memoryOs.getInspectionSnapshot({
        limit,
        ...(compartmentId ? { compartmentId } : {}),
      });
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsQueryTimeline,
    async (event, rawOptions: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("querying Memory OS timeline");
      const opts = asRecord(rawOptions);
      const { memoryOs } = resolveStores();
      return memoryOs.queryTimeline({
        ...(typeof opts["entity"] === "string" && opts["entity"].trim()
          ? { entity: opts["entity"].trim() }
          : {}),
        ...(typeof opts["attribute"] === "string" && opts["attribute"].trim()
          ? { attribute: opts["attribute"].trim() }
          : {}),
        ...(typeof opts["query"] === "string" && opts["query"].trim()
          ? { query: opts["query"].trim() }
          : {}),
        ...(typeof opts["asOfValid"] === "string" && opts["asOfValid"].trim()
          ? { asOfValid: opts["asOfValid"].trim() }
          : {}),
        ...(opts["includeSuperseded"] === true ? { includeSuperseded: true } : {}),
        ...(typeof opts["limit"] === "number" ? { limit: opts["limit"] } : { limit: 30 }),
      });
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsAddFact,
    async (
      event,
      rawInput: unknown,
    ): Promise<
      { ok: true; id: string; snapshot: MemoryOsSnapshotView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("saving a Memory OS fact");
      const input = asRecord(rawInput) as Partial<MemoryOsAddFactInput>;
      const tier = input.tier === "episodic" ? "episodic" : "core";
      const keyOrEntity = typeof input.keyOrEntity === "string" ? input.keyOrEntity.trim() : "";
      const value = typeof input.value === "string" ? input.value.trim() : "";
      const compartmentId =
        typeof input.compartmentId === "string" && input.compartmentId.trim()
          ? input.compartmentId.trim()
          : undefined;

      if (!keyOrEntity || !value) {
        return { ok: false, error: "Both key/entity and value are required." };
      }

      try {
        const { memoryOs } = resolveStores();
        let createdId: string;
        if (tier === "episodic") {
          const attr =
            typeof input.attribute === "string" && input.attribute.trim()
              ? input.attribute.trim()
              : "note";
          const res = await memoryOs.recordEpisodicFact({
            entity: keyOrEntity,
            attribute: attr,
            value,
            ...(compartmentId ? { compartmentId } : {}),
          });
          createdId = res.record.id;
        } else {
          const created = await memoryOs.upsertCoreFact({
            key: keyOrEntity,
            value,
            pinned: input.pinned === true,
            ...(compartmentId ? { compartmentId } : {}),
          });
          createdId = created.id;
        }
        const snapshot = await memoryOs.getInspectionSnapshot({ limit: 25 });
        return { ok: true, id: createdId, snapshot };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadePreview,
    async (event, rawInput: unknown): Promise<ErasureCascadePreviewView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("previewing 7-surface cryptographic erasure");
      const input = asRecord(rawInput) as Partial<Omit<ErasureCascadeRunInput, "reason">>;
      const targetIds = normalizeStringList(input.targetIds);
      const matchTokens = normalizeStringList(input.matchTokens);
      const compartmentId =
        typeof input.compartmentId === "string" && input.compartmentId.trim()
          ? input.compartmentId.trim()
          : undefined;

      if (targetIds.length === 0 && matchTokens.length === 0 && !compartmentId) {
        return {
          ok: false,
          error: "Specify a target ID, match query/token, or compartment ID to preview.",
        };
      }
      const tooShort = whyNotErasable(matchTokens);
      if (tooShort !== null) return { ok: false, error: tooShort };

      try {
        const { memoryOs } = resolveStores();
        const preview = deps.previewDaemonErasureCascade
          ? await deps.previewDaemonErasureCascade({
              targetIds,
              matchTokens,
              ...(compartmentId ? { compartmentId } : {}),
            })
          : await previewCryptographicErasure({
              targetIds,
              matchTokens,
              ...(compartmentId ? { compartmentId } : {}),
              surfaces: {
                memoryOs,
                memoryStore: deps.getMemoryStore?.() ?? null,
                encryptedStore: deps.getEncryptedStore?.() ?? null,
                dataDir: resolveDataDir(),
              },
            });
        return { ok: true, preview };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun,
    async (
      event,
      rawInput: unknown,
    ): Promise<ErasureCascadeRunView | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("running 7-surface cryptographic erasure");
      const input = asRecord(rawInput) as Partial<ErasureCascadeRunInput>;
      const targetIds = normalizeStringList(input.targetIds);
      const matchTokens = normalizeStringList(input.matchTokens);
      const compartmentId =
        typeof input.compartmentId === "string" && input.compartmentId.trim()
          ? input.compartmentId.trim()
          : undefined;
      const reason =
        typeof input.reason === "string" && input.reason.trim()
          ? input.reason.trim().slice(0, 220)
          : "Owner requested 7-surface cryptographic erasure from Settings";

      if (targetIds.length === 0 && matchTokens.length === 0 && !compartmentId) {
        return {
          ok: false,
          error: "Specify a target ID, match query/token, or compartment ID to erase.",
        };
      }
      const tooShort = whyNotErasable(matchTokens);
      if (tooShort !== null) return { ok: false, error: tooShort };

      try {
        const { memoryOs, receiptStore } = resolveStores();
        const result: ErasureCascadeExecutionResult = deps.executeDaemonErasureCascade
          ? await deps.executeDaemonErasureCascade({
              targetIds,
              matchTokens,
              ...(compartmentId ? { compartmentId } : {}),
              reason,
            })
          : await executeCryptographicErasure({
              targetIds,
              matchTokens,
              ...(compartmentId ? { compartmentId } : {}),
              reason,
              requestedBy: "owner",
              surfaces: {
                memoryOs,
                memoryStore: deps.getMemoryStore?.() ?? null,
                receiptStore,
                encryptedStore: deps.getEncryptedStore?.() ?? null,
                dataDir: resolveDataDir(),
              },
            });

        const verified = verifyErasureCascadeReceipt(result.receipt);
        const residualSurfaceSet = new Set<string>();
        const incompleteSurfaces: string[] = [];
        let uncheckedCopies = 0;
        const checkLiveSurface = (
          name: string,
          report: LiveSurfacePurgeResult | undefined,
        ): void => {
          if (!report) return;
          // Erasing again does not help with a copy that does not open: that is said apart.
          const unchecked = report.uncheckedCopies ?? 0;
          uncheckedCopies += unchecked;
          if (!report.executed || report.residualCount > unchecked) {
            incompleteSurfaces.push(name);
            residualSurfaceSet.add(name);
          }
        };
        checkLiveSurface("conversation", result.receipt.surfaces.liveConversation);
        checkLiveSurface("journal", result.receipt.surfaces.journal);
        checkLiveSurface("companion_state", result.receipt.surfaces.companionState);
        for (const { place, busy, uncheckedCopies: unchecked = 0 } of result.receipt.surfaces
          .wordPlaces?.places ?? []) {
          uncheckedCopies += unchecked;
          if (busy !== true) continue;
          incompleteSurfaces.push(wordPlaceName(place));
          residualSurfaceSet.add(place);
        }

        const canaries = [
          ...matchTokens.map((token) => ({ token, word: true })),
          ...targetIds.map((token) => ({ token })),
        ].map((canary, idx) => ({ id: `canary-${idx}`, ...canary }));
        if (canaries.length > 0) {
          const audit = await auditErasureCanaryResiduals({
            canaries,
            memoryOs,
            memoryStore: deps.getMemoryStore?.() ?? null,
            receiptStore,
          });
          for (const leak of audit.leaks) {
            residualSurfaceSet.add(leak.surface);
          }
        }
        const residualSurfaces = residualSurfaceSet.size;
        const complete =
          verified &&
          residualSurfaces === 0 &&
          incompleteSurfaces.length === 0 &&
          uncheckedCopies === 0;

        return {
          ok: true,
          receipt: result.receipt,
          verified,
          complete,
          incompleteSurfaces,
          residualSurfaces,
          totalSurfaces: 7,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureReceiptsList,
    async (event): Promise<ErasureReceiptView[]> => {
      assertSettingsWindow(event);
      assertDataUnlocked("reading cryptographic erasure receipts");
      const receipts = deps.listDaemonErasureReceipts
        ? await deps.listDaemonErasureReceipts()
        : await resolveStores().receiptStore.listReceipts();
      return verifyReceiptsList(receipts);
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeExport,
    async (event, rawInput: unknown): Promise<AnlifeExportActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("exporting an .anlife companion archive");
      const input = asRecord(rawInput) as Partial<AnlifeExportActionInput>;
      const passphrase = typeof input.passphrase === "string" ? input.passphrase : "";
      if (passphrase.trim().length < 8) {
        return {
          ok: false,
          canceled: false,
          error: "Passphrase must be at least 8 characters to encrypt an .anlife archive.",
        };
      }

      let outputPath =
        typeof input.outputPath === "string" && input.outputPath.trim()
          ? input.outputPath.trim()
          : "";

      if (!outputPath) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const defaultPath = join(exportsDir(), `astra-companion-${stamp}${ANLIFE_EXTENSION}`);
        const parent = deps.getSettingsWindow?.() ?? undefined;
        const picked = parent
          ? await dialog.showSaveDialog(parent, {
              title: "Export Encrypted .anlife Companion Archive",
              defaultPath,
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            })
          : await dialog.showSaveDialog({
              title: "Export Encrypted .anlife Companion Archive",
              defaultPath,
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            });
        if (picked.canceled || !picked.filePath) {
          return { ok: false, canceled: true };
        }
        outputPath = picked.filePath;
      }

      if (!outputPath.endsWith(ANLIFE_EXTENSION)) {
        outputPath = `${outputPath}${ANLIFE_EXTENSION}`;
      }

      try {
        const currentDataDir = resolveDataDir();
        await assertExportTargetOutsideDataDir(outputPath, currentDataDir);
        const { memoryOs, receiptStore } = resolveStores();
        const summary = await exportAnlifeBundle({
          outputPath,
          passphrase,
          memoryOs,
          receiptStore,
          personaSoul: defaultPersonaSoulFromConfig(deps.config),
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
    MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeImport,
    async (event, rawInput: unknown): Promise<AnlifeImportActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("importing an .anlife companion archive");
      const input = asRecord(rawInput) as Partial<AnlifeImportActionInput>;
      const passphrase = typeof input.passphrase === "string" ? input.passphrase : "";
      if (passphrase.trim().length < 8) {
        return {
          ok: false,
          canceled: false,
          error: "Enter the archive passphrase (at least 8 characters) to decrypt .anlife.",
        };
      }

      let inputPath =
        typeof input.inputPath === "string" && input.inputPath.trim()
          ? input.inputPath.trim()
          : "";

      if (!inputPath) {
        const parent = deps.getSettingsWindow?.() ?? undefined;
        const picked = parent
          ? await dialog.showOpenDialog(parent, {
              title: "Import Encrypted .anlife Companion Archive",
              properties: ["openFile"],
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            })
          : await dialog.showOpenDialog({
              title: "Import Encrypted .anlife Companion Archive",
              properties: ["openFile"],
              filters: [{ name: "Astra Navi Companion Archive", extensions: ["anlife"] }],
            });
        if (picked.canceled || !picked.filePaths[0]) {
          return { ok: false, canceled: true };
        }
        inputPath = picked.filePaths[0];
      }

      try {
        const { memoryOs } = resolveStores();
        const summary = await importAnlifeBundle({
          inputPath,
          passphrase,
          targetMemoryOs: memoryOs,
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
    MEMORY_OS_PRIVACY_IPC_CHANNELS.exclusionsList,
    async (event): Promise<{ ok: boolean; rules: ExclusionRuleView[]; error?: string }> => {
      assertSettingsWindow(event);
      try {
        const mem = deps.getMemoryStore?.();
        if (!mem) return { ok: false, rules: [], error: "Memory store is locked or unavailable." };
        const policy = mem.getExclusionPolicy();
        if (!policy) return { ok: false, rules: [], error: "Exclusion policy is unavailable." };
        return { ok: true, rules: policy.listRules() };
      } catch (err: unknown) {
        return { ok: false, rules: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.exclusionsAdd,
    async (
      event,
      rawInput: unknown,
    ): Promise<{ ok: boolean; rule?: ExclusionRuleView; rules?: ExclusionRuleView[]; error?: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("adding a privacy exclusion rule");
      try {
        const mem = deps.getMemoryStore?.();
        if (!mem) return { ok: false, error: "Memory store is locked or unavailable." };
        const rec = asRecord(rawInput);
        const listOf = (key: string): string[] =>
          Array.isArray(rec[key])
            ? rec[key].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
            : [];
        const apps = listOf("apps");
        const urls = listOf("urls");
        const paths = listOf("paths");
        const reason = typeof rec["reason"] === "string" && rec["reason"].trim() ? rec["reason"].trim() : undefined;
        if (apps.length === 0 && urls.length === 0 && paths.length === 0) {
          return { ok: false, error: "Enter at least one app, URL, or folder/file pattern." };
        }
        const policy = mem.getExclusionPolicy();
        if (!policy) return { ok: false, error: "Exclusion policy is unavailable." };
        const rule = policy.addRule({
          ...(apps.length > 0 ? { apps } : {}),
          ...(urls.length > 0 ? { urls } : {}),
          ...(paths.length > 0 ? { paths } : {}),
          ...(reason ? { reason } : {}),
        });
        return { ok: true, rule, rules: policy.listRules() };
      } catch (err: unknown) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_OS_PRIVACY_IPC_CHANNELS.exclusionsRemove,
    async (
      event,
      rawId: unknown,
    ): Promise<{ ok: boolean; removed?: boolean; rules?: ExclusionRuleView[]; error?: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("removing a privacy exclusion rule");
      try {
        const mem = deps.getMemoryStore?.();
        if (!mem) return { ok: false, error: "Memory store is locked or unavailable." };
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (!id) return { ok: false, error: "Missing rule ID." };
        const policy = mem.getExclusionPolicy();
        if (!policy) return { ok: false, error: "Exclusion policy is unavailable." };
        const target = policy.listRules().find((r) => r.id === id);
        if (target?.locked) return { ok: false, error: "Locked default rules cannot be removed." };
        const removed = policy.removeRule(id);
        return { ok: removed, removed, rules: policy.listRules(), ...(removed ? {} : { error: `Rule "${id}" not found.` }) };
      } catch (err: unknown) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
