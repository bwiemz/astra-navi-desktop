import { resolve } from "node:path";
import { dialog, ipcMain, type BrowserWindow } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { SemanticContextPulse, SemanticContextPulseSnapshot } from "../../core/contextPulse.ts";
import { writeFileDurably } from "../../core/durableFile.ts";
import type { GuidedCoach } from "../../core/guidedCoach.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import { dataDir } from "../../core/paths.ts";
import { isInside } from "../../core/riskRules.ts";
import { TacticalOfficerController } from "../../core/tacticalOfficer.ts";
import { generateValveGsiConfig } from "../../core/tacticalOfficer/valveGsi.ts";
import {
  buildAstraOdrManifest,
  writeOdrManifestDurably,
  type WindowsAgentPlatformController,
} from "../../core/windowsAgentPlatform/index.ts";
import {
  normalizeBrowserAgencyAllowlist,
  type AcousticClassifierStatusView,
  type BrowserAgencyConfigView,
  type GuidedCoachStatusView,
} from "../../shared/phase3SettingsIpc.ts";
import type { SettingsView } from "../../shared/settings.ts";
import type { TacticalGsiConfigResult } from "../../shared/tacticalOfficer.ts";
import {
  createOffWindowsAgentPlatformStatus,
  MAX_APPROVED_ODR_CONNECTORS,
  type OdrManifestPreviewResult,
  type OdrRegistrationActionResult,
  type WindowsAgentPlatformStatus,
} from "../../shared/windowsAgentPlatform.ts";

export interface MissionRecoveryIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  getSettingsWindow: () => BrowserWindow | null;
  settingsView: () => SettingsView;
  board?: () => MissionBoard | null;
  approveMissionRecovery?: (
    missionId: string,
    proposalId: string,
  ) => Promise<{ ok: boolean; reason?: string }>;
  rejectMissionRecovery?: (missionId: string, proposalId: string) => Promise<boolean>;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  onTacticalOfficerChanged?: () => Promise<void> | void;
  windowsAgentPlatform?: () => WindowsAgentPlatformController | null;
  windowsAgentPlatformStatus?: () => WindowsAgentPlatformStatus;
  onWindowsAgentPlatformChanged?: () => Promise<void> | void;
  sendWindowsAgentStatus: (status: WindowsAgentPlatformStatus) => void;
  contextPulse?: () => SemanticContextPulse | null;
  guidedCoach?: () => GuidedCoach | null;
  isFullscreenGameActive?: () => boolean;
  acousticClassifierStatus?: () => Promise<AcousticClassifierStatusView> | AcousticClassifierStatusView;
  setAcousticClassifierEnabled?: (enabled: boolean) => Promise<AcousticClassifierStatusView>;
}

export function registerMissionRecoveryIpc(deps: MissionRecoveryIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

  const ownerWindow = (): BrowserWindow | undefined => {
    const win = deps.getSettingsWindow();
    return win && !win.isDestroyed() ? win : undefined;
  };

  ipcMain.handle(
    "settings:mission-approve-recovery",
    async (event, raw?: unknown): Promise<{ ok: boolean; reason?: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("approving a mission recovery proposal");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const missionId = typeof rec["missionId"] === "string" ? rec["missionId"].trim() : "";
      const proposalId = typeof rec["proposalId"] === "string" ? rec["proposalId"].trim() : "";
      if (!missionId || !proposalId) {
        return { ok: false, reason: 'Requires "missionId" and "proposalId".' };
      }
      if (deps.approveMissionRecovery) {
        const res = await deps.approveMissionRecovery(missionId, proposalId);
        return { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<{ ok: boolean; reason?: string }>("mission.approveRecoveryProposal", {
          missionId,
          proposalId,
        });
      }
      const board = deps.board?.() ?? null;
      if (board) {
        const res = await board.approveRecoveryProposal(missionId, proposalId, { from: "pc" });
        return { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
      }
      return { ok: false, reason: "Mission board is not initialized." };
    },
  );

  ipcMain.handle(
    "settings:mission-reject-recovery",
    async (event, raw?: unknown): Promise<{ ok: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("rejecting a mission recovery proposal");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const missionId = typeof rec["missionId"] === "string" ? rec["missionId"].trim() : "";
      const proposalId = typeof rec["proposalId"] === "string" ? rec["proposalId"].trim() : "";
      if (!missionId || !proposalId) return { ok: false };
      if (deps.rejectMissionRecovery) {
        const ok = await deps.rejectMissionRecovery(missionId, proposalId);
        return { ok };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<{ ok: boolean }>("mission.rejectRecoveryProposal", {
          missionId,
          proposalId,
        });
      }
      const board = deps.board?.() ?? null;
      if (board) {
        const ok = await board.rejectRecoveryProposal(missionId, proposalId, { from: "pc" });
        return { ok };
      }
      return { ok: false };
    },
  );

  ipcMain.handle(
    "tactical:generate-gsi-token",
    async (
      event,
    ): Promise<{ ok: true; token: string; view: SettingsView } | { ok: false; error: string }> => {
      assertSettingsWindow(event);
      try {
        const token = TacticalOfficerController.generateGsiAuthToken();
        const cur = config.value.tacticalOfficer;
        await config.update({
          tacticalOfficer: {
            ...cur,
            valveGsi: { ...cur.valveGsi, authToken: token },
          },
        });
        await deps.onTacticalOfficerChanged?.();
        return { ok: true, token, view: settingsView() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle("tactical:clear-gsi-token", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    const cur = config.value.tacticalOfficer;
    await config.update({
      tacticalOfficer: {
        ...cur,
        valveGsi: { ...cur.valveGsi, enabled: false, authToken: "" },
      },
    });
    await deps.onTacticalOfficerChanged?.();
    return settingsView();
  });

  ipcMain.handle(
    "tactical:preview-gsi-config",
    (
      event,
      raw: unknown,
    ): { ok: true; config: TacticalGsiConfigResult } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      const gameRaw =
        typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["game"] : null;
      const game = gameRaw === "dota2" ? "dota2" : "cs2";
      try {
        const cfg = generateValveGsiConfig({
          game,
          port: config.value.tacticalOfficer.valveGsi.port,
          token: "",
        });
        return { ok: true, config: cfg };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "tactical:save-gsi-config",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; path: string; canceled: false } | { ok: false; canceled: boolean; error?: string }
    > => {
      assertSettingsWindow(event);
      const gameRaw =
        typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["game"] : null;
      const game = gameRaw === "dota2" ? "dota2" : "cs2";
      const cur = config.value.tacticalOfficer.valveGsi;
      const cfg = generateValveGsiConfig({
        game,
        port: cur.port,
        token: cur.authToken,
      });
      const owner = ownerWindow();
      const saveOptions: Electron.SaveDialogOptions = {
        title:
          game === "cs2"
            ? "Save CS2 Game State Integration Config"
            : "Save Dota 2 Game State Integration Config",
        defaultPath: cfg.filename,
        filters: [{ name: "Valve Config (*.cfg)", extensions: ["cfg"] }],
      };
      const chosen = owner
        ? await dialog.showSaveDialog(owner, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (chosen.canceled || !chosen.filePath) {
        return { ok: false, canceled: true };
      }
      if (isInside(resolve(chosen.filePath), resolve(dataDir()))) {
        return {
          ok: false,
          canceled: false,
          error:
            "Refused to write a plain .cfg file inside Astra's sealed data folder. Choose your game's cfg folder instead.",
        };
      }
      try {
        await writeFileDurably(chosen.filePath, Buffer.from(cfg.content, "utf8"));
        return { ok: true, path: chosen.filePath, canceled: false };
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:probe",
    async (
      event,
    ): Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const ctrl = deps.windowsAgentPlatform?.() ?? null;
      if (!ctrl) {
        const fallback =
          deps.windowsAgentPlatformStatus?.() ??
          createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform);
        return { ok: true, status: fallback, view: settingsView() };
      }
      try {
        const status = await ctrl.probe();
        deps.sendWindowsAgentStatus(status);
        return { ok: true, status, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:discover-connectors",
    async (
      event,
    ): Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const ctrl = deps.windowsAgentPlatform?.() ?? null;
      if (!ctrl) {
        return { ok: false, error: "Windows Agent Platform controller is not initialized." };
      }
      try {
        const status = await ctrl.discoverConnectors();
        deps.sendWindowsAgentStatus(status);
        return { ok: true, status, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:set-connector-approval",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Windows ODR connector approval");
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const connectorId =
        typeof rec["connectorId"] === "string" ? rec["connectorId"].trim().toLowerCase() : "";
      if (!connectorId || connectorId.length > 120) {
        return { ok: false, error: "Invalid Windows ODR connector ID." };
      }
      const approved = rec["approved"] === true;
      try {
        const cur = config.value.windowsAgentPlatform;
        const nextSet = new Set(cur.approvedConnectorIds.map((id) => id.trim().toLowerCase()));
        if (approved) {
          if (nextSet.size >= MAX_APPROVED_ODR_CONNECTORS && !nextSet.has(connectorId)) {
            return {
              ok: false,
              error: `At most ${MAX_APPROVED_ODR_CONNECTORS} Windows ODR connectors may be approved.`,
            };
          }
          nextSet.add(connectorId);
        } else {
          nextSet.delete(connectorId);
        }
        await config.update({
          windowsAgentPlatform: {
            ...cur,
            approvedConnectorIds: [...nextSet],
          },
        });
        await deps.onWindowsAgentPlatformChanged?.();
        const status =
          deps.windowsAgentPlatformStatus?.() ??
          createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform);
        deps.sendWindowsAgentStatus(status);
        return { ok: true, status, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:preview-manifest",
    (
      event,
    ): { ok: true; preview: OdrManifestPreviewResult } | { ok: false; error: string } => {
      assertSettingsWindow(event);
      try {
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (ctrl) {
          return { ok: true, preview: ctrl.previewManifest() };
        }
        const mc = config.value.listeners.mcpServer;
        const built = buildAstraOdrManifest({
          serverId: config.value.windowsAgentPlatform.outboundServerId,
          mcpHost: mc.host,
          mcpPort: mc.port,
          outboundMcpEnabled: mc.enabled,
          outboundMcpHasToken: mc.bearerToken.trim().length >= 32,
        });
        return {
          ok: true,
          preview: {
            ok: true,
            serverId: built.serverId,
            filename: built.filename,
            manifestJson: built.manifestJson,
            msixExtensionXml: built.msixExtensionXml,
            cliRegisterCommand: built.cliRegisterCommand,
            cliUnregisterCommand: built.cliUnregisterCommand,
            requiresLoopbackMcpServer: built.requiresLoopbackMcpServer,
            outboundMcpReady: built.outboundMcpReady,
            note: built.note,
          },
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:export-manifest",
    async (
      event,
    ): Promise<
      | { ok: true; path: string; bytes: number; canceled: false }
      | { ok: false; canceled: boolean; error?: string }
    > => {
      assertSettingsWindow(event);
      const mc = config.value.listeners.mcpServer;
      const built = buildAstraOdrManifest({
        serverId: config.value.windowsAgentPlatform.outboundServerId,
        mcpHost: mc.host,
        mcpPort: mc.port,
        outboundMcpEnabled: mc.enabled,
        outboundMcpHasToken: mc.bearerToken.trim().length >= 32,
      });
      const owner = ownerWindow();
      const saveOptions: Electron.SaveDialogOptions = {
        title: "Export Windows ODR MCP Manifest",
        defaultPath: built.filename,
        filters: [{ name: "ODR Manifest JSON (*.json)", extensions: ["json"] }],
      };
      const chosen = owner
        ? await dialog.showSaveDialog(owner, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (chosen.canceled || !chosen.filePath) {
        return { ok: false, canceled: true };
      }
      if (isInside(resolve(chosen.filePath), resolve(dataDir()))) {
        return {
          ok: false,
          canceled: false,
          error:
            "Refused to write a plain ODR manifest inside Astra's sealed data folder. Choose a folder outside dataDir.",
        };
      }
      try {
        const written = await writeOdrManifestDurably(chosen.filePath, built.manifest, {
          dataDir: dataDir(),
        });
        return { ok: true, path: written.path, bytes: written.bytes, canceled: false };
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:register-outbound",
    async (
      event,
    ): Promise<
      | { ok: true; result: OdrRegistrationActionResult; view: SettingsView }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const ctrl = deps.windowsAgentPlatform?.() ?? null;
      if (!ctrl) {
        return { ok: false, error: "Windows Agent Platform controller is not initialized." };
      }
      try {
        const result = await ctrl.registerOutbound();
        return { ok: true, result, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:unregister-outbound",
    async (
      event,
    ): Promise<
      | { ok: true; result: OdrRegistrationActionResult; view: SettingsView }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const ctrl = deps.windowsAgentPlatform?.() ?? null;
      if (!ctrl) {
        return { ok: false, error: "Windows Agent Platform controller is not initialized." };
      }
      try {
        const result = await ctrl.unregisterOutbound();
        return { ok: true, result, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "windowsAgent:verify-outbound",
    async (
      event,
    ): Promise<
      | { ok: true; result: OdrRegistrationActionResult; view: SettingsView }
      | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const ctrl = deps.windowsAgentPlatform?.() ?? null;
      if (!ctrl) {
        return { ok: false, error: "Windows Agent Platform controller is not initialized." };
      }
      try {
        const result = await ctrl.verifyOutbound();
        return { ok: true, result, view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:browser-agency-get",
    async (event): Promise<BrowserAgencyConfigView> => {
      assertSettingsWindow(event);
      return {
        interactiveBrowserActionsEnabled: config.value.browser.interactiveBrowserActionsEnabled,
        allowlist: [...config.value.browser.allowlist],
        userCdpUrl: config.value.browser.userCdpUrl,
      };
    },
  );

  ipcMain.handle(
    "settings:browser-agency-save",
    async (event, raw?: unknown): Promise<BrowserAgencyConfigView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating browser agency settings");
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const nextEnabled =
        typeof rec["interactiveBrowserActionsEnabled"] === "boolean"
          ? rec["interactiveBrowserActionsEnabled"]
          : config.value.browser.interactiveBrowserActionsEnabled;
      if (nextEnabled && config.value.handsOff) {
        throw new Error("Refused enabling interactive browser actions while Hands-Off is active.");
      }
      let nextAllowlist = [...config.value.browser.allowlist];
      if (Array.isArray(rec["allowlist"])) {
        const normalized = normalizeBrowserAgencyAllowlist(rec["allowlist"]);
        if (!normalized.ok) {
          throw new Error(normalized.error);
        }
        nextAllowlist = normalized.values;
      }
      await config.update({
        browser: {
          ...config.value.browser,
          interactiveBrowserActionsEnabled: nextEnabled,
          allowlist: nextAllowlist,
        },
      });
      return {
        interactiveBrowserActionsEnabled: config.value.browser.interactiveBrowserActionsEnabled,
        allowlist: [...config.value.browser.allowlist],
        userCdpUrl: config.value.browser.userCdpUrl,
      };
    },
  );

  const fallbackPulseSnapshot = (enabled: boolean): SemanticContextPulseSnapshot => ({
    enabled,
    privacyRedacted: false,
    screenLocked: false,
    gamingActive: deps.isFullscreenGameActive?.() === true,
    activeApp: "",
    windowTitle: "",
    focusMinutes: 0,
    diagnostics: [],
    browser: null,
    sources: [],
  });

  ipcMain.handle(
    "settings:context-pulse-status",
    async (event): Promise<SemanticContextPulseSnapshot> => {
      assertSettingsWindow(event);
      const pulse = deps.contextPulse?.() ?? null;
      return pulse ? pulse.snapshot() : fallbackPulseSnapshot(config.value.contextPulse.enabled);
    },
  );

  ipcMain.handle(
    "settings:context-pulse-set-enabled",
    async (event, raw?: unknown): Promise<SemanticContextPulseSnapshot> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Semantic Context Pulse");
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const enabled = typeof raw === "boolean" ? raw : rec["enabled"] === true;
      if (enabled && config.value.handsOff) {
        throw new Error("Refused enabling Semantic Context Pulse while Hands-Off is active.");
      }
      await config.update({ contextPulse: { enabled } });
      const pulse = deps.contextPulse?.() ?? null;
      pulse?.setEnabled(enabled);
      return pulse ? pulse.snapshot() : fallbackPulseSnapshot(enabled);
    },
  );

  ipcMain.handle(
    "settings:guided-coach-status",
    async (event): Promise<GuidedCoachStatusView> => {
      assertSettingsWindow(event);
      const session = deps.guidedCoach?.()?.getSession() ?? null;
      const blockedReason = config.value.handsOff
        ? "hands-off"
        : deps.isFullscreenGameActive?.()
          ? "fullscreen-game"
          : null;
      return {
        active: Boolean(session?.active),
        blockedReason,
        session,
      };
    },
  );

  ipcMain.handle(
    "settings:guided-coach-stop",
    async (event): Promise<{ stopped: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("stopping Guided Coach");
      const coach = deps.guidedCoach?.() ?? null;
      if (coach) {
        await coach.stop();
        return { stopped: true };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        try {
          const res = await remote.call<{ ok?: boolean }>("coach.action", { action: "stop" });
          return { stopped: res?.ok === true };
        } catch {
          return { stopped: false };
        }
      }
      return { stopped: false };
    },
  );

  ipcMain.handle(
    "settings:acoustic-classifier-status",
    async (event): Promise<AcousticClassifierStatusView> => {
      assertSettingsWindow(event);
      if (deps.acousticClassifierStatus) {
        return deps.acousticClassifierStatus();
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<AcousticClassifierStatusView>("acoustic.status", {});
      }
      return {
        enabled: config.value.hearing.acousticEvents === true,
        narrowedOnly: true,
        lastEvent: null,
      };
    },
  );

  ipcMain.handle(
    "settings:acoustic-classifier-set-enabled",
    async (event, raw?: unknown): Promise<AcousticClassifierStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating acoustic event classifier");
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const enabled = typeof raw === "boolean" ? raw : rec["enabled"] === true;
      if (enabled && config.value.handsOff) {
        throw new Error("Refused enabling AcousticEventClassifier while Hands-Off is active.");
      }
      if (deps.setAcousticClassifierEnabled) {
        return deps.setAcousticClassifierEnabled(enabled);
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<AcousticClassifierStatusView>("acoustic.setEnabled", { enabled });
      }
      await config.update({
        hearing: {
          ...config.value.hearing,
          acousticEvents: enabled,
        },
      });
      return {
        enabled: config.value.hearing.acousticEvents === true,
        narrowedOnly: true,
        lastEvent: null,
      };
    },
  );
}
