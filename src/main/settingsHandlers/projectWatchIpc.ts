import { join } from "node:path";
import { ipcMain } from "electron";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { dataDir } from "../../core/paths.ts";
import { ProjectWatchLedger } from "../../core/projectWatchLedger.ts";

/**
 * Settings' tracked-project calls (the build watch's ledger), moved out of `settingsIpc.ts`
 * unchanged so that file stays under its line ceiling. Attached, each goes to the daemon's
 * `projectWatch.*`; embedded, to the injected ledger, or else one read from the data folder.
 */
export interface ProjectWatchIpcDeps {
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  isDataLocked: () => boolean;
  projectWatchLedger?(): ProjectWatchLedger | null;
  encryptedStore?(): EncryptedStore | null;
  dataDir?(): string;
  attachedClient?(): {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

export function registerProjectWatchIpc(deps: ProjectWatchIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked, isDataLocked } = deps;

  let fallbackProjectLedger: ProjectWatchLedger | null = null;
  const resolveProjectLedger = async (): Promise<ProjectWatchLedger> => {
    const injected = deps.projectWatchLedger?.() ?? null;
    const target =
      injected ??
      (fallbackProjectLedger ??= new ProjectWatchLedger(
        join(deps.dataDir?.() || dataDir(), "project-watch-ledger.json"),
        { encryptedStore: deps.encryptedStore?.() ?? null, isLocked: isDataLocked },
      ));
    if (!isDataLocked()) await target.ensureLoaded();
    return target;
  };
  const asRecord = (raw: unknown): Record<string, unknown> =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  ipcMain.handle("settings:project-watch-list", async (event) => {
    assertSettingsWindow(event);
    assertDataUnlocked("reading tracked projects");
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.list", {});
    return (await resolveProjectLedger()).list();
  });
  ipcMain.handle("settings:project-watch-select", async (event, raw: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("selecting a tracked project");
    const params = asRecord(raw);
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.select", params);
    return (await resolveProjectLedger()).selectProject(
      params as Parameters<ProjectWatchLedger["selectProject"]>[0],
    );
  });
  ipcMain.handle("settings:project-watch-update-memory", async (event, raw: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("updating tracked project memory");
    const params = asRecord(raw);
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.updateMemory", params);
    const projectId = typeof params["projectId"] === "string" ? params["projectId"] : "";
    return (await resolveProjectLedger()).updateMemory({
      ...(params as Omit<Parameters<ProjectWatchLedger["updateMemory"]>[0], "projectId">),
      projectId,
    });
  });
  ipcMain.handle("settings:project-watch-retire-alert", async (event, raw: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("retiring a tracked build alert");
    const params = asRecord(raw);
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.retireAlert", params);
    return (await resolveProjectLedger()).retireAlert(
      params as Parameters<ProjectWatchLedger["retireAlert"]>[0],
    );
  });
  ipcMain.handle("settings:project-watch-game-summary", async (event, raw: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("reading tracked project game summary");
    const params = asRecord(raw);
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.gameSummary", params);
    const ledger = await resolveProjectLedger();
    if (typeof params["gameActive"] === "boolean") ledger.setGameModeActive(params["gameActive"]);
    return ledger.buildPostGameSummary({
      ...(typeof params["projectId"] === "string" ? { projectId: params["projectId"] } : {}),
      ...(typeof params["markSurfaced"] === "boolean"
        ? { markSurfaced: params["markSurfaced"] }
        : {}),
    });
  });
  ipcMain.handle("settings:project-watch-forget", async (event, raw: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("forgetting a tracked project");
    const params = asRecord(raw);
    const client = deps.attachedClient?.() ?? null;
    if (client) return client.call("projectWatch.forget", params);
    return (await resolveProjectLedger()).forget({
      projectId: typeof params["projectId"] === "string" ? params["projectId"] : "",
      ...(typeof params["targetName"] === "string" ? { targetName: params["targetName"] } : {}),
    });
  });
}
