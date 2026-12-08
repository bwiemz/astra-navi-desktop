import { ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { ImportedSkillRecord } from "../../core/importedSkillRecord.ts";
import type { MemoryStore } from "../../core/memory.ts";
import {
  CONNECTOR_SCOPE_PROMPTS,
  connectorConfigKey,
  requireSingleConnectorKind,
  type MemoryConnectorManager,
} from "../../core/memoryConnectors/index.ts";
import type { DreamingReport } from "../../core/memoryDreamer.ts";
import {
  holdImportedPersona,
  runAgentMigration,
  type MigrationImportReport,
  type MigrationSourceKind,
} from "../../core/migrationImport.ts";
import { workspaceDir } from "../../core/paths.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import { SkillMdLoader, type SkillIndexEntry } from "../../core/skillMdLoader.ts";
import type {
  ConfirmIncomingResult,
  PairedDeviceInfo,
  PairingCodeInfo,
  PendingOutgoingPairing,
} from "../../core/sync/syncPairing.ts";
import type {
  ConnectorIngestResult,
  ConnectorScopePrompt,
  ConnectorStatusView,
  SettingsView,
  SyncRunResultView,
  SyncSettingsSummaryView,
} from "../../shared/settings.ts";
import {
  EnableConnectorIpcSchema,
  MigrationIpcSchema,
  SyncPairIncomingConfirmSchema,
  SyncPairIncomingRejectSchema,
  SyncPairJoinCancelSchema,
  SyncPairJoinConfirmSchema,
  SyncPairJoinStartSchema,
  SyncUnpairPeerSchema,
} from "../settingsSchema.ts";

export interface ConnectorsSyncIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked?: (action: string) => void;
  isDataLocked: () => boolean;
  settingsView: () => SettingsView;
  connectorsViewNow: () => ConnectorStatusView[];
  syncStatusViewNow: () => SyncSettingsSummaryView;
  memoryStore: () => MemoryStore | null;
  encryptedStore?: () => EncryptedStore | null;
  connectorManager?: () => MemoryConnectorManager | null;
  onConnectorsChanged?: () => Promise<void>;
  onMemoryChanged?: () => void;
  runDreamingNow?: () => Promise<DreamingReport>;
  listSkills?: () => Promise<SkillIndexEntry[]>;
  previewMigration?: (input: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }) => Promise<MigrationImportReport>;
  applyMigration?: (input: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }) => Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  >;
  syncPairBegin?: () => Promise<PairingCodeInfo>;
  syncPairCancel?: () => boolean;
  syncPairConfirmIncoming?: (nodeId: string) => Promise<ConfirmIncomingResult>;
  syncPairRejectIncoming?: (nodeId?: string) => boolean;
  syncPairJoinStart?: (input: {
    endpoint: string;
    code: string;
    label?: string;
  }) => Promise<PendingOutgoingPairing>;
  syncPairJoinConfirm?: (ticket: string) => Promise<PairedDeviceInfo>;
  syncPairJoinCancel?: (ticket?: string) => boolean;
  syncRunNow?: () => Promise<SyncRunResultView>;
  syncUnpairPeer?: (peerId: string) => Promise<{ ok: boolean; peerId: string }>;
  revokeDeviceEverywhere?: (
    deviceId: string,
    opts?: { reason?: string },
  ) => Promise<{
    ok: boolean;
    deviceId: string;
    existed?: boolean;
    droppedSseStreams?: number;
    droppedVoiceStreams?: number;
    elapsedMs?: number;
    gossipQueued?: boolean;
  }>;
}

export function registerConnectorsSyncIpc(deps: ConnectorsSyncIpcDeps): void {
  const { config, assertSettingsWindow, settingsView, connectorsViewNow, syncStatusViewNow } = deps;

  ipcMain.handle("settings:list-connectors", async (event): Promise<ConnectorStatusView[]> => {
    assertSettingsWindow(event);
    return connectorsViewNow();
  });

  ipcMain.handle(
    "settings:get-connector-scope",
    async (event, rawKind: unknown): Promise<ConnectorScopePrompt> => {
      assertSettingsWindow(event);
      const kind = requireSingleConnectorKind(rawKind);
      const mgr = deps.connectorManager?.() ?? null;
      return mgr ? mgr.getScopePrompt(kind) : CONNECTOR_SCOPE_PROMPTS[kind];
    },
  );

  ipcMain.handle(
    "settings:enable-connector",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const parsed = EnableConnectorIpcSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Explicit single-connector kind and scopePromptConfirmed: true are required.",
        };
      }
      try {
        const kind = requireSingleConnectorKind(parsed.data.kind);
        const mgr = deps.connectorManager?.() ?? null;
        if (mgr) {
          const connector = await mgr.enableConnector(kind, {
            scopePromptConfirmed: parsed.data.scopePromptConfirmed,
            sources: parsed.data.sources,
            approvedRoots: parsed.data.approvedRoots,
          });
          return { ok: true, connector, view: settingsView() };
        }
        const key = connectorConfigKey(kind);
        const cur = config.value.connectors;
        const nowIso = new Date().toISOString();
        const prevEntry = cur[key];
        const updatedEntry = {
          ...prevEntry,
          enabled: true,
          scopeConfirmed: true,
          scopeConfirmedAt: nowIso,
          sources:
            parsed.data.sources !== undefined ? [...parsed.data.sources] : [...prevEntry.sources],
          ...(key === "files"
            ? {
                approvedRoots:
                  parsed.data.approvedRoots !== undefined
                    ? [...parsed.data.approvedRoots]
                    : [...cur.files.approvedRoots],
              }
            : {}),
        };
        await config.update({
          connectors: {
            ...cur,
            [key]: updatedEntry,
          },
        });
        await deps.onConnectorsChanged?.();
        const connector = connectorsViewNow().find((c) => c.kind === kind);
        if (!connector) {
          return { ok: false, error: `Unknown connector "${kind}".` };
        }
        return { ok: true, connector, view: settingsView() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:disable-connector",
    async (
      event,
      rawKind: unknown,
    ): Promise<
      { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      try {
        const kind = requireSingleConnectorKind(rawKind);
        const mgr = deps.connectorManager?.() ?? null;
        if (mgr) {
          const connector = await mgr.disableConnector(kind);
          return { ok: true, connector, view: settingsView() };
        }
        const key = connectorConfigKey(kind);
        const cur = config.value.connectors;
        await config.update({
          connectors: {
            ...cur,
            [key]: {
              ...cur[key],
              enabled: false,
              scopeConfirmed: false,
              scopeConfirmedAt: null,
            },
          },
        });
        await deps.onConnectorsChanged?.();
        const connector = connectorsViewNow().find((c) => c.kind === kind);
        if (!connector) {
          return { ok: false, error: `Unknown connector "${kind}".` };
        }
        return { ok: true, connector, view: settingsView() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:ingest-connector",
    async (
      event,
      rawKind: unknown,
    ): Promise<{ ok: true; result: ConnectorIngestResult } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      try {
        const kind = requireSingleConnectorKind(rawKind);
        const mgr = deps.connectorManager?.() ?? null;
        if (!mgr) {
          return { ok: false, error: "MemoryConnectorManager is not initialized." };
        }
        const result = await mgr.ingestConnector(kind);
        return { ok: true, result };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:clear-screen-timeline",
    async (event): Promise<{ ok: true; view: SettingsView }> => {
      assertSettingsWindow(event);
      if (deps.assertDataUnlocked) {
        deps.assertDataUnlocked("clearing the screen timeline");
      } else if (deps.isDataLocked()) {
        throw new Error(
          "Her encrypted data is locked; unlock it before clearing the screen timeline.",
        );
      }
      deps.connectorManager?.()?.getScreenTimeline()?.clear();
      return { ok: true, view: settingsView() };
    },
  );

  ipcMain.handle(
    "settings:run-dreaming",
    async (
      event,
    ): Promise<
      { ok: true; report: DreamingReport; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      if (deps.assertDataUnlocked) {
        deps.assertDataUnlocked("running memory dreaming");
      } else if (deps.isDataLocked()) {
        throw new Error("Her encrypted data is locked; unlock it before running memory dreaming.");
      }
      if (!deps.runDreamingNow) {
        return { ok: false, error: "Idle dreaming runtime is not initialized." };
      }
      try {
        const report = await deps.runDreamingNow();
        return { ok: true, report, view: settingsView() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle("settings:list-skills", async (event): Promise<SkillIndexEntry[]> => {
    assertSettingsWindow(event);
    if (deps.listSkills) return deps.listSkills();
    return new SkillMdLoader({ workspaceDir: workspaceDir() }).discoverIndex();
  });

  ipcMain.handle(
    "settings:preview-migration",
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: true; report: MigrationImportReport } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      const parsed = MigrationIpcSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues[0]?.message ?? "Invalid migration preview request.",
        };
      }
      try {
        const report = deps.previewMigration
          ? await deps.previewMigration(parsed.data)
          : await runAgentMigration({
              from: parsed.data.from,
              ...(parsed.data.sourceDir ? { sourceDir: parsed.data.sourceDir } : {}),
              targetDir: workspaceDir(),
              dryRun: true,
            });
        return { ok: true, report };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:apply-migration",
    async (
      event,
      raw: unknown,
    ): Promise<
      | {
          ok: true;
          report: MigrationImportReport & {
            appliedSoul: false;
            soulHeldForReview: boolean;
            appliedMemories: number;
            appliedMcpServers: number;
          };
          view: SettingsView;
        }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const parsed = MigrationIpcSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues[0]?.message ?? "Invalid migration apply request.",
        };
      }
      try {
        if (deps.applyMigration) {
          const report = await deps.applyMigration(parsed.data);
          if (report.appliedMemories > 0) deps.onMemoryChanged?.();
          return { ok: true, report, view: settingsView() };
        }
        const baseReport = await runAgentMigration({
          from: parsed.data.from,
          ...(parsed.data.sourceDir ? { sourceDir: parsed.data.sourceDir } : {}),
          targetDir: workspaceDir(),
          dryRun: false,
          beforeWrite: async (skills) => {
            const enc = deps.encryptedStore?.() ?? null;
            if (!enc) {
              throw new Error(
                "Her data is not unlocked, so the skills could not be recorded and nothing was imported.",
              );
            }
            const record = await ImportedSkillRecord.open(enc);
            if (record.missing) {
              throw new Error(
                "Her record of imported skills is not there yet, so the skills could not be recorded and nothing was imported. Start her once, then import again.",
              );
            }
            await record.add(skills);
          },
        });
        let soulHeldForReview = false;
        if (parsed.data.applySoul && baseReport.soul) {
          await config.update({
            importedPersona: holdImportedPersona(baseReport.soul, parsed.data.from),
          });
          soulHeldForReview = true;
        }
        let appliedMemories = 0;
        const memStore = deps.memoryStore();
        if (parsed.data.applyMemories && baseReport.importedMemories.length > 0 && memStore) {
          for (const item of baseReport.importedMemories) {
            await memStore.save({
              kind: item.kind,
              text: item.text,
              tags: [...item.tags],
              source: "imported",
              provenanceClass: "imported",
              trust: "untrusted",
              tainted: true,
              classification: "local-only",
              reason: `Imported via user-initiated ${parsed.data.from} migration (untrusted local-only).`,
            });
            appliedMemories += 1;
          }
          deps.onMemoryChanged?.();
        }
        return {
          ok: true,
          report: {
            ...baseReport,
            appliedSoul: false,
            soulHeldForReview,
            appliedMemories,
            appliedMcpServers: 0,
          },
          view: settingsView(),
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  const syncErrorMessage = (error: unknown): string =>
    withoutSecrets(error instanceof Error ? error.message : String(error));
  const syncLockedError = (): string | null =>
    deps.isDataLocked()
      ? "Her data is locked, so E2E sync pairing cannot run until it is unlocked."
      : null;

  ipcMain.handle("settings:sync-status", (event): SyncSettingsSummaryView => {
    assertSettingsWindow(event);
    return syncStatusViewNow();
  });

  ipcMain.handle(
    "settings:sync-pair-begin",
    async (
      event,
    ): Promise<
      { ok: true; info: PairingCodeInfo; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      if (!deps.syncPairBegin) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const info = await deps.syncPairBegin();
        return { ok: true, info, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-cancel",
    (event): { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      try {
        const cancelled = deps.syncPairCancel?.() ?? false;
        return { ok: true, cancelled, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-confirm-incoming",
    async (
      event,
      raw: unknown,
    ): Promise<
      | { ok: true; status: "paired" | "awaiting_peer"; peer?: PairedDeviceInfo; view: SettingsView }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      const parsed = SyncPairIncomingConfirmSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "A valid peer device id is required to confirm pairing." };
      }
      if (!deps.syncPairConfirmIncoming) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const res = await deps.syncPairConfirmIncoming(parsed.data.nodeId);
        return {
          ok: true,
          status: res.status,
          ...(res.status === "paired" ? { peer: res.peer } : {}),
          view: settingsView(),
        };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-reject-incoming",
    (
      event,
      raw: unknown,
    ): { ok: true; rejected: boolean; view: SettingsView } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      const parsed = SyncPairIncomingRejectSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return { ok: false, error: "Invalid pairing rejection request." };
      }
      try {
        const rejected = deps.syncPairRejectIncoming?.(parsed.data.nodeId) ?? false;
        return { ok: true, rejected, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-join-start",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; pending: PendingOutgoingPairing; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      const parsed = SyncPairJoinStartSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: "Enter the other device's /sync URL and 12-character pairing code.",
        };
      }
      if (!deps.syncPairJoinStart) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const pending = await deps.syncPairJoinStart({
          endpoint: parsed.data.endpoint,
          code: parsed.data.code,
          ...(parsed.data.label ? { label: parsed.data.label } : {}),
        });
        return { ok: true, pending, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-join-confirm",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; peer: PairedDeviceInfo; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      const parsed = SyncPairJoinConfirmSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "Missing pairing confirmation ticket." };
      }
      if (!deps.syncPairJoinConfirm) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const peer = await deps.syncPairJoinConfirm(parsed.data.ticket);
        return { ok: true, peer, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-join-cancel",
    (
      event,
      raw: unknown,
    ): { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      const parsed = SyncPairJoinCancelSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return { ok: false, error: "Invalid cancel pairing request." };
      }
      try {
        const cancelled = deps.syncPairJoinCancel?.(parsed.data.ticket) ?? false;
        return { ok: true, cancelled, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-run",
    async (
      event,
    ): Promise<
      { ok: true; result: SyncRunResultView; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      if (!deps.syncRunNow) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const result = await deps.syncRunNow();
        if (result.memoryApplied > 0) deps.onMemoryChanged?.();
        return { ok: true, result, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-unpair",
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: true; peerId: string; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      const locked = syncLockedError();
      if (locked) return { ok: false, error: locked };
      const parsed = SyncUnpairPeerSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "A valid peer device id is required to unpair." };
      }
      if (!deps.syncUnpairPeer) {
        return { ok: false, error: "AstraDaemon is not running." };
      }
      try {
        const res = await deps.syncUnpairPeer(parsed.data.peerId);
        if (!res.ok) {
          return { ok: false, error: `No paired device found with id "${parsed.data.peerId}".` };
        }
        return { ok: true, peerId: res.peerId, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:device-revoke-everywhere",
    async (
      event,
      raw: unknown,
    ): Promise<{
      ok: boolean;
      deviceId: string;
      existed?: boolean;
      droppedSseStreams?: number;
      droppedVoiceStreams?: number;
      elapsedMs?: number;
      gossipQueued?: boolean;
      error?: string;
    }> => {
      assertSettingsWindow(event);
      if (deps.assertDataUnlocked) {
        deps.assertDataUnlocked("revoking devices");
      } else {
        const locked = syncLockedError();
        if (locked) return { ok: false, deviceId: "", error: locked };
      }
      const obj =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const deviceId = typeof obj["deviceId"] === "string" ? obj["deviceId"].trim().slice(0, 120) : "";
      const reason =
        typeof obj["reason"] === "string" && obj["reason"].trim().length > 0
          ? obj["reason"].trim().slice(0, 160)
          : undefined;
      if (!deviceId) {
        return { ok: false, deviceId: "", error: "A valid device id is required to revoke." };
      }
      if (!deps.revokeDeviceEverywhere) {
        return { ok: false, deviceId, error: "AstraDaemon is not running." };
      }
      try {
        return await deps.revokeDeviceEverywhere(deviceId, reason ? { reason } : undefined);
      } catch (error) {
        return { ok: false, deviceId, error: syncErrorMessage(error) };
      }
    },
  );
}
