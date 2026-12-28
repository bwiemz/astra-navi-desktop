import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { app, ipcMain } from "electron";
import {
  checkBootstrapStatus,
  runBootstrapTask,
  type BootstrapTask,
} from "../../core/bootstrap.ts";
import { ordersFile, resolveBundledRoot } from "../../core/paths.ts";
import { auditSecurityRules } from "../../core/ruleAudit.ts";
import {
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  UpdateFloorStore,
} from "../../core/signedRuntimeManifest.ts";
import type { StandingOrder } from "../../core/standingOrders.ts";
import { forShow, type ShownTrace } from "../../core/trace.ts";
import { checkSignedRuntimeUpdate, type UpdateCheckResult } from "../../core/updateCheck.ts";
import type {
  BootstrapStatusView,
  PolicyAuditSummaryView,
  SettingsView,
  SupportBundleResultView,
} from "../../shared/settings.ts";
import type { SettingsIpcDeps } from "../settingsIpc.ts";

export async function previewVoiceSample(name: unknown): Promise<string | null> {
  if (typeof name !== "string" || !/^[a-z0-9_-]{1,40}$/.test(name)) return null;
  try {
    const wav = await readFile(
      join(resolveBundledRoot(app.getAppPath()), "assets", "voice", `${name}.wav`),
    );
    return `data:audio/wav;base64,${wav.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function runBootstrapSettingsTask(
  task: unknown,
  setLastBootstrapStatus: (status: BootstrapStatusView) => void,
): Promise<{ ok: boolean; summary: string[]; status: BootstrapStatusView }> {
  const allowed: readonly BootstrapTask[] = [
    "voice",
    "ocr",
    "launcher",
    "browser-bridge",
    "all",
  ];
  if (typeof task !== "string" || !allowed.includes(task as BootstrapTask)) {
    throw new Error("Unsupported setup task.");
  }
  const res = await runBootstrapTask(task as BootstrapTask);
  const status = await checkBootstrapStatus();
  setLastBootstrapStatus(status);
  return { ok: res.ok, summary: res.summary, status };
}

export async function runSettingsPolicyAudit(
  config: SettingsIpcDeps["config"]["value"],
): Promise<PolicyAuditSummaryView> {
  let standingOrders: StandingOrder[] = [];
  try {
    const raw = JSON.parse(await readFile(ordersFile(), "utf8")) as {
      orders?: StandingOrder[];
    };
    if (Array.isArray(raw.orders)) standingOrders = raw.orders;
  } catch {
    // empty orders file is valid during initial setup
  }
  const report = auditSecurityRules({ config, standingOrders });
  return {
    ok: report.ok,
    counts: report.counts,
    findings: report.findings.map((f) => ({
      code: f.code,
      severity: f.severity,
      subject: f.subject,
      message: f.message,
      remediation: f.remediation,
    })),
  };
}

export interface DiagnosticsUpdatesIpcDeps {
  deps: SettingsIpcDeps;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  fromSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  settingsView: () => SettingsView;
  exportSupportBundleNow: () => Promise<SupportBundleResultView>;
}

export function registerDiagnosticsUpdatesIpc(ctx: DiagnosticsUpdatesIpcDeps): void {
  const {
    deps,
    assertSettingsWindow,
    fromSettingsWindow,
    settingsView,
    exportSupportBundleNow,
  } = ctx;

  ipcMain.handle("settings:forget-conversations", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    await deps.forgetConversations();
    return settingsView();
  });
  ipcMain.handle("settings:traces", (event): ShownTrace[] => {
    assertSettingsWindow(event);
    return forShow(deps.traces.list());
  });
  ipcMain.on("settings:open", (event, page: unknown) => {
    if (!fromSettingsWindow(event)) return;
    const show =
      page === "learned"
        ? deps.showLearned
        : page === "actions"
          ? deps.showActions
          : page === "self-check"
            ? deps.showSelfCheck
            : null;
    void show?.().catch((error: unknown) => console.error(error));
  });
  ipcMain.on("settings:preview-avatar", (event) => {
    if (!fromSettingsWindow(event)) return;
    deps.showAvatarWindow?.();
  });
  ipcMain.on("settings:import-model", (event) => {
    if (!fromSettingsWindow(event)) return;
    void deps.importModel?.();
  });
  ipcMain.handle(
    "settings:export-support-bundle",
    async (event): Promise<SupportBundleResultView> => {
      assertSettingsWindow(event);
      return exportSupportBundleNow();
    },
  );
  ipcMain.handle("settings:check-updates", async (event): Promise<UpdateCheckResult> => {
    assertSettingsWindow(event);
    if (deps.checkSignedUpdates) {
      return deps.checkSignedUpdates();
    }
    const enc = deps.encryptedStore?.() ?? null;
    const floorStore = enc ? new UpdateFloorStore({ encryptedStore: enc }) : undefined;
    const res = await checkSignedRuntimeUpdate({
      currentVersion: app.getVersion(),
      trustedPublicKeysPem: DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
      ...(floorStore ? { floorStore } : {}),
    });
    return {
      status: res.status,
      channel: res.channel,
      currentVersion: res.currentVersion,
      ...(res.latestVersion !== undefined ? { latestVersion: res.latestVersion } : {}),
      ...(res.releaseUrl !== undefined ? { releaseUrl: res.releaseUrl } : {}),
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
      ...(res.notices !== undefined ? { notices: res.notices } : {}),
    };
  });
  ipcMain.handle("settings:clear-safe-mode", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    await deps.clearSafeMode?.();
    return settingsView();
  });
  ipcMain.handle("settings:dismiss-restore-mixed-state", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    await deps.dismissRestoreMixedStateWarning?.();
    return settingsView();
  });
}
