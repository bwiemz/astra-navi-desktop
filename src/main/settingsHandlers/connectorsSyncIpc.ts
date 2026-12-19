import { ipcMain } from "electron";
import { z } from "zod";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { CalDavConnector } from "../../core/connectors/caldavConnector.ts";
import type { EmailConnector } from "../../core/connectors/emailConnector.ts";
import type { GitHubTriageConnector } from "../../core/connectors/githubTriageConnector.ts";
import type { VaultRagIndex, VaultRagStatus } from "../../core/connectors/vaultRagIndex.ts";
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

export const LIVE_CONNECTORS_IPC_CHANNELS = {
  status: "settings:live-connectors-status",
  configure: "settings:live-connectors-configure",
  emailQuery: "settings:live-email-query",
  emailCreateDraft: "settings:live-email-create-draft",
  caldavUpcoming: "settings:live-caldav-upcoming",
  githubTriage: "settings:live-github-triage",
  vaultIndex: "settings:live-vault-index",
  vaultSearch: "settings:live-vault-search",
  vaultClear: "settings:live-vault-clear",
} as const;

export interface LiveConnectorsStatusView {
  handsOff: boolean;
  localOnlyLocked: true;
  email: {
    connectorKind: "email_draft_only";
    enabled: boolean;
    draftOnly: true;
    canSend: false;
    protocol: "jmap" | "imap";
    hasSessionUrl: boolean;
    hasImapHost: boolean;
    imapPort: number;
    hasUsername: boolean;
    hasPassword: boolean;
    hasBearerToken: boolean;
    allowPrivateLanPinned: boolean;
    hasPinnedCert: boolean;
  };
  caldav: {
    connectorKind: "caldav_calendar";
    enabled: boolean;
    readOnly: true;
    calendarName: string;
    hasCalendarUrl: boolean;
    hasUsername: boolean;
    hasPassword: boolean;
    hasBearerToken: boolean;
    allowPrivateLanPinned: boolean;
    hasPinnedCert: boolean;
  };
  github: {
    connectorKind: "github_triage";
    enabled: boolean;
    readOnly: true;
    apiBaseUrl: string;
    defaultOwner: string;
    defaultRepo: string;
    hasToken: boolean;
    allowPrivateLanPinned: boolean;
    hasPinnedCert: boolean;
  };
  vaultRag: {
    connectorKind: "vault_rag";
    enabled: boolean;
    readOnly: true;
    hasVaultPath: boolean;
    maxFiles: number;
    indexStatus: VaultRagStatus | null;
  };
}

const FORBIDDEN_SMTP_PORTS = new Set([25, 465, 587, 2525]);

const LiveConnectorsConfigureSchema = z
  .object({
    email: z
      .object({
        enabled: z.boolean().optional(),
        protocol: z.enum(["jmap", "imap"]).optional(),
        sessionUrl: z.string().max(400).optional(),
        imapHost: z.string().max(255).optional(),
        imapPort: z
          .number()
          .int()
          .min(1)
          .max(65535)
          .refine((p) => !FORBIDDEN_SMTP_PORTS.has(p), "SMTP ports are forbidden on draft-only email connector.")
          .optional(),
        username: z.string().max(255).optional(),
        password: z.string().max(512).optional(),
        clearPassword: z.boolean().optional(),
        bearerToken: z.string().max(1024).optional(),
        clearBearerToken: z.boolean().optional(),
        allowPrivateLanPinned: z.boolean().optional(),
        pinnedCertSha256: z.string().max(96).optional(),
      })
      .strict()
      .optional(),
    caldav: z
      .object({
        enabled: z.boolean().optional(),
        calendarUrl: z.string().max(400).optional(),
        calendarName: z.string().max(80).optional(),
        username: z.string().max(255).optional(),
        password: z.string().max(512).optional(),
        clearPassword: z.boolean().optional(),
        bearerToken: z.string().max(1024).optional(),
        clearBearerToken: z.boolean().optional(),
        allowPrivateLanPinned: z.boolean().optional(),
        pinnedCertSha256: z.string().max(96).optional(),
      })
      .strict()
      .optional(),
    github: z
      .object({
        enabled: z.boolean().optional(),
        apiBaseUrl: z.string().max(400).optional(),
        defaultOwner: z.string().max(100).optional(),
        defaultRepo: z.string().max(100).optional(),
        token: z.string().max(512).optional(),
        clearToken: z.boolean().optional(),
        allowPrivateLanPinned: z.boolean().optional(),
        pinnedCertSha256: z.string().max(96).optional(),
      })
      .strict()
      .optional(),
    vaultRag: z
      .object({
        enabled: z.boolean().optional(),
        vaultPath: z.string().max(500).optional(),
        maxFiles: z.number().int().min(1).max(10_000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const LiveEmailQuerySchema = z
  .object({
    action: z.enum(["list_mailboxes", "list_messages", "list_threads", "search", "get_message"]),
    mailboxId: z.string().max(160).optional(),
    mailboxName: z.string().max(160).optional(),
    query: z.string().max(200).optional(),
    messageId: z.string().max(160).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const LiveEmailCreateDraftSchema = z
  .object({
    to: z.array(z.string().max(256)).min(1).max(20),
    cc: z.array(z.string().max(256)).max(20).optional(),
    subject: z.string().max(300),
    bodyText: z.string().max(64_000),
    inReplyTo: z.string().max(300).optional(),
    mailboxId: z.string().max(160).optional(),
  })
  .strict();

const LiveCalDavUpcomingSchema = z
  .object({
    fromIso: z.string().max(64).optional(),
    toIso: z.string().max(64).optional(),
    windowHours: z.number().min(1).max(24 * 30).optional(),
  })
  .strict()
  .optional();

const LiveGitHubTriageSchema = z
  .object({
    action: z.enum(["list_pulls", "inspect_pull", "list_issues", "inspect_issue"]),
    owner: z.string().max(100).optional(),
    repo: z.string().max(100).optional(),
    number: z.number().int().min(1).max(10_000_000).optional(),
    state: z.enum(["open", "closed", "all"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const LiveVaultIndexSchema = z
  .object({
    vaultPath: z.string().max(500).optional(),
  })
  .strict()
  .optional();

const LiveVaultSearchSchema = z
  .object({
    query: z.string().max(300),
    limit: z.number().int().min(1).max(30).optional(),
    tag: z.string().max(80).optional(),
    wikilink: z.string().max(160).optional(),
  })
  .strict();

export interface ConnectorsSyncIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked?: (action: string) => void;
  isDataLocked: () => boolean;
  isHandsOff?: () => boolean;
  sealedDataDir?: () => string;
  vaultRagIndex?: () => VaultRagIndex | null;
  emailConnectorFactory?: (cfg: Config["liveConnectors"]["email"]) => Promise<EmailConnector>;
  caldavConnectorFactory?: (cfg: Config["liveConnectors"]["caldav"]) => Promise<CalDavConnector>;
  githubConnectorFactory?: (cfg: Config["liveConnectors"]["github"]) => Promise<GitHubTriageConnector>;
  settingsView: () => SettingsView;
  connectorsViewNow: () => ConnectorStatusView[];
  syncStatusViewNow: () => SyncSettingsSummaryView;
  refreshSyncStatus?: () => Promise<SyncSettingsSummaryView | null>;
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
  syncPairCancel?: () => boolean | Promise<boolean>;
  syncPairConfirmIncoming?: (nodeId: string) => Promise<ConfirmIncomingResult>;
  syncPairRejectIncoming?: (nodeId?: string) => boolean | Promise<boolean>;
  syncPairJoinStart?: (input: {
    endpoint: string;
    code: string;
    label?: string;
  }) => Promise<PendingOutgoingPairing>;
  syncPairJoinConfirm?: (ticket: string) => Promise<PairedDeviceInfo>;
  syncPairJoinCancel?: (ticket?: string) => boolean | Promise<boolean>;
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

export interface ConnectorsSyncIpcHandle {
  notifyHandsOff(active: boolean): void;
  notifyVaultLocked(locked: boolean): void;
  clearVaultIndex(reason?: string): void;
}

export function registerConnectorsSyncIpc(deps: ConnectorsSyncIpcDeps): ConnectorsSyncIpcHandle {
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

  ipcMain.handle("settings:sync-status", async (event): Promise<SyncSettingsSummaryView> => {
    assertSettingsWindow(event);
    await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
        return { ok: true, info, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-cancel",
    async (
      event,
    ): Promise<{ ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      try {
        const cancelled = (await deps.syncPairCancel?.()) ?? false;
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: true; rejected: boolean; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      const parsed = SyncPairIncomingRejectSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return { ok: false, error: "Invalid pairing rejection request." };
      }
      try {
        const rejected = (await deps.syncPairRejectIncoming?.(parsed.data.nodeId)) ?? false;
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
        return { ok: true, peer, view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:sync-pair-join-cancel",
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      const parsed = SyncPairJoinCancelSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return { ok: false, error: "Invalid cancel pairing request." };
      }
      try {
        const cancelled = (await deps.syncPairJoinCancel?.(parsed.data.ticket)) ?? false;
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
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
        await deps.refreshSyncStatus?.().catch(() => undefined);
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

  // ---------- SA-8 Read-Only-First Live Personal Connectors (Lazy-Loaded, Strictly Guarded) ----------

  let lazyVaultIndex: VaultRagIndex | null = null;

  const isHandsOffNow = (): boolean =>
    deps.isHandsOff ? deps.isHandsOff() === true : config.value.handsOff === true;

  const currentVaultIndex = (): VaultRagIndex | null => deps.vaultRagIndex?.() ?? lazyVaultIndex;

  const getOrCreateVaultIndex = async (): Promise<VaultRagIndex> => {
    const existing = currentVaultIndex();
    if (existing) return existing;
    const { VaultRagIndex } = await import("../../core/connectors/vaultRagIndex.ts");
    const created = new VaultRagIndex({
      ...(deps.sealedDataDir ? { sealedDataDir: deps.sealedDataDir() } : {}),
      exclusionPolicy: deps.memoryStore()?.getExclusionPolicy() ?? null,
      maxFiles: config.value.liveConnectors.vaultRag.maxFiles,
      handsOff: isHandsOffNow(),
      vaultLocked: deps.isDataLocked(),
    });
    lazyVaultIndex = created;
    return created;
  };

  const assertLiveUnlocked = (action: string): void => {
    if (deps.isDataLocked()) {
      currentVaultIndex()?.setVaultLocked(true);
    }
    if (deps.assertDataUnlocked) {
      deps.assertDataUnlocked(action);
    } else if (deps.isDataLocked()) {
      throw new Error(`Her encrypted data is locked; unlock it before ${action}.`);
    }
  };

  const checkHandsOffRefusal = (action: string): string | null => {
    if (isHandsOffNow()) {
      currentVaultIndex()?.setHandsOff(true);
      return `Hands-Off mode is active; refused ${action} and cleared local vault index cache.`;
    }
    return null;
  };

  const buildLiveStatusView = (): LiveConnectorsStatusView => {
    const lc = config.value.liveConnectors;
    const handsOff = isHandsOffNow();
    const vaultInst = currentVaultIndex();
    if (handsOff) {
      vaultInst?.setHandsOff(true);
    }
    return {
      handsOff,
      localOnlyLocked: true,
      email: {
        connectorKind: "email_draft_only",
        enabled: lc.email.enabled,
        draftOnly: true,
        canSend: false,
        protocol: lc.email.protocol,
        hasSessionUrl: lc.email.sessionUrl.trim().length > 0,
        hasImapHost: lc.email.imapHost.trim().length > 0,
        imapPort: lc.email.imapPort,
        hasUsername: lc.email.username.trim().length > 0,
        hasPassword: lc.email.password.trim().length > 0,
        hasBearerToken: lc.email.bearerToken.trim().length > 0,
        allowPrivateLanPinned: lc.email.allowPrivateLanPinned,
        hasPinnedCert: lc.email.pinnedCertSha256.trim().length === 64,
      },
      caldav: {
        connectorKind: "caldav_calendar",
        enabled: lc.caldav.enabled,
        readOnly: true,
        calendarName: lc.caldav.calendarName,
        hasCalendarUrl: lc.caldav.calendarUrl.trim().length > 0,
        hasUsername: lc.caldav.username.trim().length > 0,
        hasPassword: lc.caldav.password.trim().length > 0,
        hasBearerToken: lc.caldav.bearerToken.trim().length > 0,
        allowPrivateLanPinned: lc.caldav.allowPrivateLanPinned,
        hasPinnedCert: lc.caldav.pinnedCertSha256.trim().length === 64,
      },
      github: {
        connectorKind: "github_triage",
        enabled: lc.github.enabled,
        readOnly: true,
        apiBaseUrl: lc.github.apiBaseUrl,
        defaultOwner: lc.github.defaultOwner,
        defaultRepo: lc.github.defaultRepo,
        hasToken: lc.github.token.trim().length > 0,
        allowPrivateLanPinned: lc.github.allowPrivateLanPinned,
        hasPinnedCert: lc.github.pinnedCertSha256.trim().length === 64,
      },
      vaultRag: {
        connectorKind: "vault_rag",
        enabled: lc.vaultRag.enabled,
        readOnly: true,
        hasVaultPath: lc.vaultRag.vaultPath.trim().length > 0,
        maxFiles: lc.vaultRag.maxFiles,
        indexStatus: vaultInst ? vaultInst.getStatus() : null,
      },
    };
  };

  const makeEmailConnector = async (): Promise<EmailConnector> => {
    const cfg = config.value.liveConnectors.email;
    if (deps.emailConnectorFactory) return deps.emailConnectorFactory(cfg);
    const { EmailConnector } = await import("../../core/connectors/emailConnector.ts");
    if (cfg.protocol === "imap") {
      return new EmailConnector({
        protocol: "imap",
        host: cfg.imapHost,
        port: cfg.imapPort,
        username: cfg.username,
        password: cfg.password,
        allowPrivateLanPinned: cfg.allowPrivateLanPinned,
        ...(cfg.pinnedCertSha256 ? { pinnedCertSha256: cfg.pinnedCertSha256 } : {}),
      });
    }
    return new EmailConnector({
      protocol: "jmap",
      sessionUrl: cfg.sessionUrl,
      ...(cfg.username ? { username: cfg.username } : {}),
      ...(cfg.password ? { password: cfg.password } : {}),
      ...(cfg.bearerToken ? { bearerToken: cfg.bearerToken } : {}),
      allowPrivateLanPinned: cfg.allowPrivateLanPinned,
      ...(cfg.pinnedCertSha256 ? { pinnedCertSha256: cfg.pinnedCertSha256 } : {}),
    });
  };

  const makeCalDavConnector = async (): Promise<CalDavConnector> => {
    const cfg = config.value.liveConnectors.caldav;
    if (deps.caldavConnectorFactory) return deps.caldavConnectorFactory(cfg);
    const { CalDavConnector } = await import("../../core/connectors/caldavConnector.ts");
    return new CalDavConnector({
      calendarUrl: cfg.calendarUrl,
      calendarName: cfg.calendarName,
      ...(cfg.username ? { username: cfg.username } : {}),
      ...(cfg.password ? { password: cfg.password } : {}),
      ...(cfg.bearerToken ? { bearerToken: cfg.bearerToken } : {}),
      allowPrivateLanPinned: cfg.allowPrivateLanPinned,
      ...(cfg.pinnedCertSha256 ? { pinnedCertSha256: cfg.pinnedCertSha256 } : {}),
    });
  };

  const makeGitHubConnector = async (): Promise<GitHubTriageConnector> => {
    const cfg = config.value.liveConnectors.github;
    if (deps.githubConnectorFactory) return deps.githubConnectorFactory(cfg);
    const { GitHubTriageConnector } = await import("../../core/connectors/githubTriageConnector.ts");
    return new GitHubTriageConnector({
      apiBaseUrl: cfg.apiBaseUrl,
      ...(cfg.token ? { token: cfg.token } : {}),
      allowPrivateLanPinned: cfg.allowPrivateLanPinned,
      ...(cfg.pinnedCertSha256 ? { pinnedCertSha256: cfg.pinnedCertSha256 } : {}),
    });
  };

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.status,
    async (event): Promise<LiveConnectorsStatusView> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("inspecting live personal connectors");
      return buildLiveStatusView();
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.configure,
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; status: LiveConnectorsStatusView; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      assertLiveUnlocked("configuring live personal connectors");
      const handsOffErr = checkHandsOffRefusal("configuring live personal connectors");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      const parsed = LiveConnectorsConfigureSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues[0]?.message ?? "Invalid live connectors configuration patch.",
        };
      }
      try {
        const cur = config.value.liveConnectors;
        const patch = parsed.data;
        const nextEmail = patch.email
          ? {
              ...cur.email,
              ...(patch.email.enabled !== undefined ? { enabled: patch.email.enabled } : {}),
              ...(patch.email.protocol !== undefined ? { protocol: patch.email.protocol } : {}),
              ...(patch.email.sessionUrl !== undefined ? { sessionUrl: patch.email.sessionUrl } : {}),
              ...(patch.email.imapHost !== undefined ? { imapHost: patch.email.imapHost } : {}),
              ...(patch.email.imapPort !== undefined ? { imapPort: patch.email.imapPort } : {}),
              ...(patch.email.username !== undefined ? { username: patch.email.username } : {}),
              ...(patch.email.clearPassword
                ? { password: "" }
                : patch.email.password !== undefined
                  ? { password: patch.email.password }
                  : {}),
              ...(patch.email.clearBearerToken
                ? { bearerToken: "" }
                : patch.email.bearerToken !== undefined
                  ? { bearerToken: patch.email.bearerToken }
                  : {}),
              ...(patch.email.allowPrivateLanPinned !== undefined
                ? { allowPrivateLanPinned: patch.email.allowPrivateLanPinned }
                : {}),
              ...(patch.email.pinnedCertSha256 !== undefined
                ? { pinnedCertSha256: patch.email.pinnedCertSha256 }
                : {}),
            }
          : cur.email;
        const nextCaldav = patch.caldav
          ? {
              ...cur.caldav,
              ...(patch.caldav.enabled !== undefined ? { enabled: patch.caldav.enabled } : {}),
              ...(patch.caldav.calendarUrl !== undefined ? { calendarUrl: patch.caldav.calendarUrl } : {}),
              ...(patch.caldav.calendarName !== undefined ? { calendarName: patch.caldav.calendarName } : {}),
              ...(patch.caldav.username !== undefined ? { username: patch.caldav.username } : {}),
              ...(patch.caldav.clearPassword
                ? { password: "" }
                : patch.caldav.password !== undefined
                  ? { password: patch.caldav.password }
                  : {}),
              ...(patch.caldav.clearBearerToken
                ? { bearerToken: "" }
                : patch.caldav.bearerToken !== undefined
                  ? { bearerToken: patch.caldav.bearerToken }
                  : {}),
              ...(patch.caldav.allowPrivateLanPinned !== undefined
                ? { allowPrivateLanPinned: patch.caldav.allowPrivateLanPinned }
                : {}),
              ...(patch.caldav.pinnedCertSha256 !== undefined
                ? { pinnedCertSha256: patch.caldav.pinnedCertSha256 }
                : {}),
            }
          : cur.caldav;
        const nextGithub = patch.github
          ? {
              ...cur.github,
              ...(patch.github.enabled !== undefined ? { enabled: patch.github.enabled } : {}),
              ...(patch.github.apiBaseUrl !== undefined ? { apiBaseUrl: patch.github.apiBaseUrl } : {}),
              ...(patch.github.defaultOwner !== undefined ? { defaultOwner: patch.github.defaultOwner } : {}),
              ...(patch.github.defaultRepo !== undefined ? { defaultRepo: patch.github.defaultRepo } : {}),
              ...(patch.github.clearToken
                ? { token: "" }
                : patch.github.token !== undefined
                  ? { token: patch.github.token }
                  : {}),
              ...(patch.github.allowPrivateLanPinned !== undefined
                ? { allowPrivateLanPinned: patch.github.allowPrivateLanPinned }
                : {}),
              ...(patch.github.pinnedCertSha256 !== undefined
                ? { pinnedCertSha256: patch.github.pinnedCertSha256 }
                : {}),
            }
          : cur.github;
        const nextVaultRag = patch.vaultRag
          ? {
              ...cur.vaultRag,
              ...(patch.vaultRag.enabled !== undefined ? { enabled: patch.vaultRag.enabled } : {}),
              ...(patch.vaultRag.vaultPath !== undefined ? { vaultPath: patch.vaultRag.vaultPath } : {}),
              ...(patch.vaultRag.maxFiles !== undefined ? { maxFiles: patch.vaultRag.maxFiles } : {}),
            }
          : cur.vaultRag;

        if (patch.vaultRag?.enabled === false) {
          currentVaultIndex()?.clearIndex("disabled");
        }

        await config.update({
          liveConnectors: {
            email: nextEmail,
            caldav: nextCaldav,
            github: nextGithub,
            vaultRag: nextVaultRag,
          },
        });
        return { ok: true, status: buildLiveStatusView(), view: settingsView() };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.emailQuery,
    async (event, raw: unknown): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("querying draft-only email connector");
      const handsOffErr = checkHandsOffRefusal("querying draft-only email connector");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.email.enabled) {
        return { ok: false, error: "Draft-only email connector is disabled." };
      }
      const parsed = LiveEmailQuerySchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid email query request." };
      }
      try {
        const connector = await makeEmailConnector();
        const req = parsed.data;
        if (req.action === "list_mailboxes") {
          return { ok: true, data: await connector.listMailboxes() };
        }
        if (req.action === "list_messages") {
          return {
            ok: true,
            data: await connector.listMessages({
              ...(req.mailboxId ? { mailboxId: req.mailboxId } : {}),
              ...(req.mailboxName ? { mailboxName: req.mailboxName } : {}),
              ...(req.limit ? { limit: req.limit } : {}),
            }),
          };
        }
        if (req.action === "list_threads") {
          return {
            ok: true,
            data: await connector.listThreads({
              ...(req.mailboxId ? { mailboxId: req.mailboxId } : {}),
              ...(req.mailboxName ? { mailboxName: req.mailboxName } : {}),
              ...(req.limit ? { limit: req.limit } : {}),
            }),
          };
        }
        if (req.action === "search") {
          return {
            ok: true,
            data: await connector.searchMessages(req.query ?? "", {
              ...(req.mailboxId ? { mailboxId: req.mailboxId } : {}),
              ...(req.mailboxName ? { mailboxName: req.mailboxName } : {}),
              ...(req.limit ? { limit: req.limit } : {}),
            }),
          };
        }
        if (!req.messageId) {
          return { ok: false, error: "messageId is required for get_message." };
        }
        return { ok: true, data: await connector.getMessage(req.messageId) };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.emailCreateDraft,
    async (event, raw: unknown): Promise<{ ok: true; draft: unknown } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("creating an email draft");
      const handsOffErr = checkHandsOffRefusal("creating an email draft");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.email.enabled) {
        return { ok: false, error: "Draft-only email connector is disabled." };
      }
      const parsed = LiveEmailCreateDraftSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid email draft request." };
      }
      try {
        const connector = await makeEmailConnector();
        const draft = await connector.createDraft(parsed.data);
        return { ok: true, draft };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.caldavUpcoming,
    async (event, raw?: unknown): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("fetching CalDAV upcoming events");
      const handsOffErr = checkHandsOffRefusal("fetching CalDAV upcoming events");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.caldav.enabled) {
        return { ok: false, error: "Read-only CalDAV calendar connector is disabled." };
      }
      const parsed = LiveCalDavUpcomingSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid CalDAV query." };
      }
      try {
        const now = new Date();
        const from = parsed.data?.fromIso ? new Date(parsed.data.fromIso) : now;
        const windowHours = parsed.data?.windowHours ?? 24;
        const to = parsed.data?.toIso
          ? new Date(parsed.data.toIso)
          : new Date(from.getTime() + windowHours * 3_600_000);
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
          return { ok: false, error: "Invalid CalDAV time window." };
        }
        const connector = await makeCalDavConnector();
        const result = await connector.fetchUpcomingEvents(from, to);
        return { ok: true, data: result };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.githubTriage,
    async (event, raw: unknown): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("running read-only GitHub triage");
      const handsOffErr = checkHandsOffRefusal("running read-only GitHub triage");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.github.enabled) {
        return { ok: false, error: "Pinned read-only GitHub triage connector is disabled." };
      }
      const parsed = LiveGitHubTriageSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid GitHub triage request." };
      }
      try {
        const req = parsed.data;
        const owner = req.owner ?? config.value.liveConnectors.github.defaultOwner;
        const repo = req.repo ?? config.value.liveConnectors.github.defaultRepo;
        if (!owner || !repo) {
          return { ok: false, error: "GitHub owner and repo are required." };
        }
        const connector = await makeGitHubConnector();
        if (req.action === "list_pulls") {
          return {
            ok: true,
            data: await connector.listPullRequests(owner, repo, {
              ...(req.state ? { state: req.state } : {}),
              ...(req.limit ? { limit: req.limit } : {}),
            }),
          };
        }
        if (req.action === "inspect_pull") {
          if (!req.number) return { ok: false, error: "PR number is required." };
          return { ok: true, data: await connector.inspectPullRequest(owner, repo, req.number) };
        }
        if (req.action === "list_issues") {
          return {
            ok: true,
            data: await connector.listIssues(owner, repo, {
              ...(req.state ? { state: req.state } : {}),
              ...(req.limit ? { limit: req.limit } : {}),
            }),
          };
        }
        if (!req.number) return { ok: false, error: "Issue number is required." };
        return { ok: true, data: await connector.inspectIssue(owner, repo, req.number) };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.vaultIndex,
    async (event, raw?: unknown): Promise<{ ok: true; report: unknown } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("indexing local Obsidian/Markdown vault");
      const handsOffErr = checkHandsOffRefusal("indexing local Obsidian/Markdown vault");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.vaultRag.enabled) {
        return { ok: false, error: "Local Obsidian/Markdown VaultRagIndex is disabled." };
      }
      const parsed = LiveVaultIndexSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid vault index request." };
      }
      const vaultPath = parsed.data?.vaultPath?.trim() || config.value.liveConnectors.vaultRag.vaultPath.trim();
      if (!vaultPath) {
        return { ok: false, error: "A local vaultPath must be configured before indexing." };
      }
      try {
        const index = await getOrCreateVaultIndex();
        index.setHandsOff(false);
        index.setVaultLocked(false);
        const report = await index.indexVault(vaultPath);
        return { ok: true, report };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.vaultSearch,
    async (event, raw: unknown): Promise<{ ok: true; hits: unknown[] } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("searching local Obsidian/Markdown vault");
      const handsOffErr = checkHandsOffRefusal("searching local Obsidian/Markdown vault");
      if (handsOffErr) return { ok: false, error: handsOffErr };
      if (!config.value.liveConnectors.vaultRag.enabled) {
        return { ok: false, error: "Local Obsidian/Markdown VaultRagIndex is disabled." };
      }
      const parsed = LiveVaultSearchSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid vault search request." };
      }
      try {
        const index = await getOrCreateVaultIndex();
        index.setHandsOff(false);
        index.setVaultLocked(false);
        const hits = index.search(parsed.data.query, {
          ...(parsed.data.limit ? { limit: parsed.data.limit } : {}),
          ...(parsed.data.tag ? { tag: parsed.data.tag } : {}),
          ...(parsed.data.wikilink ? { wikilink: parsed.data.wikilink } : {}),
        });
        return { ok: true, hits };
      } catch (error) {
        return { ok: false, error: syncErrorMessage(error) };
      }
    },
  );

  ipcMain.handle(
    LIVE_CONNECTORS_IPC_CHANNELS.vaultClear,
    async (event): Promise<{ ok: true; status: VaultRagStatus | null }> => {
      assertSettingsWindow(event);
      assertLiveUnlocked("clearing local Obsidian/Markdown vault index");
      const index = currentVaultIndex();
      index?.clearIndex("ipc_clear");
      return { ok: true, status: index ? index.getStatus() : null };
    },
  );

  return {
    notifyHandsOff(active: boolean): void {
      currentVaultIndex()?.setHandsOff(active);
    },
    notifyVaultLocked(locked: boolean): void {
      currentVaultIndex()?.setVaultLocked(locked);
    },
    clearVaultIndex(reason = "manual_clear"): void {
      currentVaultIndex()?.clearIndex(reason);
    },
  };
}
