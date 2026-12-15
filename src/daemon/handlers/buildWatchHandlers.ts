import { createHash } from "node:crypto";
import { join } from "node:path";
import type { UniversalBuildWatcher } from "../../core/buildWatcher.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import {
  ProjectWatchLedger,
  type ProjectBuildError,
  type ProjectTargetBuildStatus,
  type ProjectWatchGameSummary,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchRetireAlertResult,
} from "../../core/projectWatchLedger.ts";
import {
  parseUnrealBuildLog,
  type AsyncLongBuildTracker,
  type UnrealBuildWatcher,
} from "../../core/unrealBuildWatch.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

export interface BuildWatchHandlersDeps {
  dataPath: string;
  getEncryptedStore: () => EncryptedStore | null;
  isLocked: () => boolean;
  isHandsOff: () => boolean;
  getMissionInbox: () => MissionInboxStore | null;
  getInitiative: () => Initiative | null;
  getIpcServer: () => DaemonIpcServer | null;
  unrealBuildWatchers: Map<string, UnrealBuildWatcher>;
  getCalmBuildWatcher: () => UniversalBuildWatcher | null;
  getLongBuildTracker: () => AsyncLongBuildTracker;
}

export interface BuildWatchHandlers {
  getLedger(): ProjectWatchLedger | null;
  ensureLedger(): ProjectWatchLedger;
  start(): Promise<void>;
  onGameTransition(active: boolean): Promise<ProjectWatchGameSummary | null>;
  onHandsOff(off: boolean): void;
  stop(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

const MAX_RPC_LOG_TEXT_CHARS = 256 * 1024;

const VALID_BUILD_STATUSES = new Set<ProjectTargetBuildStatus>([
  "unknown",
  "queued",
  "building",
  "failed",
  "succeeded",
  "cancelled",
]);

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseOptionalFiniteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function parseBuildErrorParam(raw: unknown): ProjectBuildError | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const file = typeof obj["file"] === "string" ? obj["file"] : "";
  const line =
    typeof obj["line"] === "number" && Number.isFinite(obj["line"])
      ? Math.max(1, Math.trunc(obj["line"]))
      : 1;
  const column =
    typeof obj["column"] === "number" && Number.isFinite(obj["column"])
      ? Math.max(1, Math.trunc(obj["column"]))
      : undefined;
  const code = typeof obj["code"] === "string" ? obj["code"] : undefined;
  const message = typeof obj["message"] === "string" ? obj["message"] : "Build error";
  return {
    file,
    line,
    ...(column !== undefined ? { column } : {}),
    ...(code ? { code } : {}),
    message,
  };
}

/**
 * Daemon RPC and lifecycle controller for `ProjectWatchLedger` + Unreal/universal build watchers.
 *
 * Architectural invariants:
 * - Zero cold-boot disk writes (`CLM-60`): `start()` only loads existing `project-watch-ledger.enc`
 *   if present, never writing until a project is explicitly tracked.
 * - Single verified alert retirement across Desktop + Phone SSE (`MissionInboxStore.emit()` already
 *   broadcasts to subscribed `Station` clients; never double-notifies).
 * - Protected Game Mode quiet hold: holds non-urgent announcements while gaming (zero game-surface
 *   touch), then surfaces ONLY unresolved failing targets + exact `file:line` when the game ends.
 */
export function createBuildWatchHandlers(deps: BuildWatchHandlersDeps): BuildWatchHandlers {
  let ledger: ProjectWatchLedger | null = null;
  const verifiedRetiredAlertIds = new Set<string>();

  const ensureLedger = (): ProjectWatchLedger => {
    if (ledger) return ledger;
    ledger = new ProjectWatchLedger(join(deps.dataPath, "project-watch-ledger.json"), {
      encryptedStore: deps.getEncryptedStore(),
      isLocked: () => deps.isLocked(),
    });
    return ledger;
  };

  const syncRetirementToInboxOnce = async (params: {
    alertId: string | null;
    retiredNow: boolean;
    projectId: string | null;
    displayName: string;
    targetName: string | null;
    outcome: string;
  }): Promise<void> => {
    if (!params.retiredNow || !params.alertId) return;
    if (deps.isHandsOff() || deps.isLocked()) return;
    if (verifiedRetiredAlertIds.has(params.alertId)) return;
    verifiedRetiredAlertIds.add(params.alertId);
    if (verifiedRetiredAlertIds.size > 512) {
      const oldest = verifiedRetiredAlertIds.values().next().value;
      if (oldest) verifiedRetiredAlertIds.delete(oldest);
    }

    const inbox = deps.getMissionInbox();
    if (inbox && params.projectId && params.targetName) {
      const taskId = `project-watch:${params.projectId}:${params.targetName}`.slice(0, 120);
      const rawOutcomeId = `pw-retired:${params.alertId}`;
      const outcomeId =
        rawOutcomeId.length <= 72
          ? rawOutcomeId
          : `pw-retired:${createHash("sha256").update(params.alertId, "utf8").digest("hex").slice(0, 24)}`;
      const label = `${params.displayName} (${params.targetName}) recovered`;
      // Upsert the completed task BEFORE recording the verified retirement outcome so
      // `recordVerifiedOutcome` does not synthesize a transient "running" placeholder task
      // and Phone SSE receives a single `pw-retired:<alertId>` broadcast frame.
      await inbox.upsertTask({
        taskId,
        title: `${params.displayName} ${params.targetName} build`,
        summary: params.outcome,
        status: "completed",
        progress: "Clean retry passed (alert retired)",
        source: "mission",
      });
      await inbox.recordVerifiedOutcome({
        id: outcomeId,
        taskId,
        label,
        detail: params.outcome,
      });
    }

    deps.getIpcServer()?.broadcastEvent("projectWatch:alertRetired", {
      alertId: params.alertId,
      projectId: params.projectId,
      targetName: params.targetName,
      displayName: params.displayName,
      outcome: params.outcome,
    });
  };

  const syncFailureToInbox = async (res: ProjectWatchRecordBuildResult): Promise<void> => {
    if (!res.accepted || !res.project || !res.targetName || !res.target) return;
    if (res.target.status !== "failed") return;
    // During protected Game Mode quiet hold, never emit non-urgent desktop/phone notifications!
    if (res.announcementAction === "held_quiet_in_game" || deps.isHandsOff()) return;

    const inbox = deps.getMissionInbox();
    if (inbox) {
      const taskId = `project-watch:${res.project.projectId}:${res.targetName}`;
      const loc = res.target.firstError?.file
        ? `${res.target.firstError.file}:${res.target.firstError.line}`
        : "Build failed";
      await inbox.upsertTask({
        taskId,
        title: `${res.project.displayName} ${res.targetName} build`,
        summary: res.target.outcome,
        status: "failed",
        progress: `Failed at ${loc}`,
        source: "mission",
      });
    }
  };

  const start = async (): Promise<void> => {
    const activeLedger = new ProjectWatchLedger(join(deps.dataPath, "project-watch-ledger.json"), {
      encryptedStore: deps.getEncryptedStore(),
      isLocked: () => deps.isLocked(),
    });
    ledger = activeLedger;
    if (!deps.isLocked()) {
      await activeLedger.load();
    }
    deps.getLongBuildTracker().attachProjectWatchLedger(activeLedger);
    deps.getCalmBuildWatcher()?.attachProjectWatchLedger(activeLedger);
  };

  const onGameTransition = async (active: boolean): Promise<ProjectWatchGameSummary | null> => {
    const activeLedger = ensureLedger();
    activeLedger.setGameModeActive(active);
    if (active) {
      return null;
    }
    const summary = await activeLedger.buildPostGameSummary({ markSurfaced: true });
    if (summary.unresolvedCount > 0 && !deps.isHandsOff() && !deps.isLocked()) {
      const alertKey = summary.unresolvedFailures
        .map((f) => f.alertId ?? `${f.projectId}:${f.targetName}:r${f.buildRevision}`)
        .sort()
        .join(",");
      deps.getIpcServer()?.broadcastEvent("projectWatch:gameSummary", summary);
      deps.getInitiative()?.raise({
        kind: "mission",
        proactiveCategory: "build_result",
        urgency: "timely",
        requested: false,
        outsideText: true,
        key: `project-watch:post-game:${alertKey}`,
        plain: summary.summaryText,
        text: `Game ended. Summarize ONLY these unresolved failing build targets with their exact file and line (never claim green because another target passed):\n${summary.summaryText}`,
      });
    }
    return summary;
  };

  const onHandsOff = (off: boolean): void => {
    if (off) {
      for (const watcher of deps.unrealBuildWatchers.values()) watcher.dispose();
      deps.unrealBuildWatchers.clear();
      deps.getCalmBuildWatcher()?.pause();
    } else {
      deps.getCalmBuildWatcher()?.resume();
    }
  };

  const stop = async (): Promise<void> => {
    for (const watcher of deps.unrealBuildWatchers.values()) {
      watcher.dispose();
    }
    deps.unrealBuildWatchers.clear();
    deps.getLongBuildTracker().attachProjectWatchLedger(undefined);
    deps.getCalmBuildWatcher()?.attachProjectWatchLedger(null);
    await ledger?.flush().catch(() => undefined);
    ledger = null;
    verifiedRetiredAlertIds.clear();
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "projectWatch.list": async () => {
      const activeLedger = ensureLedger();
      await activeLedger.ensureLoaded();
      return activeLedger.list();
    },

    "projectWatch.select": async (params) => {
      const activeLedger = ensureLedger();
      const res = await activeLedger.selectProject({
        ...(parseOptionalString(params["projectId"])
          ? { projectId: parseOptionalString(params["projectId"]) }
          : {}),
        ...(parseOptionalString(params["canonicalPath"])
          ? { canonicalPath: parseOptionalString(params["canonicalPath"]) }
          : {}),
        ...(parseOptionalString(params["displayName"])
          ? { displayName: parseOptionalString(params["displayName"]) }
          : {}),
        ...(params["branch"] !== undefined
          ? { branch: parseOptionalString(params["branch"]) ?? "" }
          : {}),
        ...(params["commitSha"] !== undefined
          ? { commitSha: parseOptionalString(params["commitSha"]) ?? "" }
          : {}),
        ...(params["selectedTarget"] === null
          ? { selectedTarget: null }
          : parseOptionalString(params["selectedTarget"]) !== undefined
            ? { selectedTarget: parseOptionalString(params["selectedTarget"]) }
            : {}),
        ...(typeof params["quietDuringGame"] === "boolean"
          ? { quietDuringGame: params["quietDuringGame"] }
          : {}),
        ...(params["userNotes"] !== undefined
          ? { userNotes: parseOptionalString(params["userNotes"]) ?? "" }
          : {}),
      });
      if (res.ok) {
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "select",
          projectId: res.selectedProjectId,
        });
      }
      return res;
    },

    "projectWatch.recordBuild": async (params) => {
      const activeLedger = ensureLedger();
      const canonicalPath = parseOptionalString(params["canonicalPath"]);
      const rawLogText = parseOptionalString(params["logText"]);
      const boundedLogText =
        rawLogText && rawLogText.length > MAX_RPC_LOG_TEXT_CHARS
          ? rawLogText.slice(-MAX_RPC_LOG_TEXT_CHARS)
          : rawLogText;
      const parsedLog =
        boundedLogText && boundedLogText.trim().length > 0
          ? parseUnrealBuildLog(
              boundedLogText,
              canonicalPath ? { projectDir: canonicalPath } : undefined,
            )
          : null;

      const rawStatus = parseOptionalString(params["status"]) as ProjectTargetBuildStatus | undefined;
      const status: ProjectTargetBuildStatus =
        rawStatus && VALID_BUILD_STATUSES.has(rawStatus)
          ? rawStatus
          : parsedLog?.status === "red"
            ? "failed"
            : parsedLog?.status === "green"
              ? "succeeded"
              : "unknown";

      const targetName =
        parseOptionalString(params["targetName"])?.trim() || parsedLog?.targetName || "";

      let firstError = parseBuildErrorParam(params["firstError"]);
      if (firstError === undefined && parsedLog?.firstError) {
        firstError = {
          file: parsedLog.firstError.relativeFile ?? parsedLog.firstError.file,
          line: parsedLog.firstError.line,
          column: parsedLog.firstError.column,
          ...(parsedLog.firstError.code ? { code: parsedLog.firstError.code } : {}),
          message: parsedLog.firstError.message,
        };
      }

      const res = await activeLedger.recordBuild({
        ...(parseOptionalString(params["projectId"])
          ? { projectId: parseOptionalString(params["projectId"]) }
          : {}),
        ...(canonicalPath ? { canonicalPath } : {}),
        ...(parseOptionalString(params["displayName"])
          ? { displayName: parseOptionalString(params["displayName"]) }
          : {}),
        targetName,
        status,
        ...(parseOptionalFiniteInt(params["buildRevision"]) !== undefined
          ? { buildRevision: parseOptionalFiniteInt(params["buildRevision"]) }
          : {}),
        ...(parseOptionalFiniteInt(params["logTimestampMs"]) !== undefined
          ? { logTimestampMs: parseOptionalFiniteInt(params["logTimestampMs"]) }
          : {}),
        ...(params["branch"] !== undefined
          ? { branch: parseOptionalString(params["branch"]) ?? "" }
          : {}),
        ...(params["commitSha"] !== undefined
          ? { commitSha: parseOptionalString(params["commitSha"]) ?? "" }
          : {}),
        ...(firstError !== undefined ? { firstError } : {}),
        ...(parseOptionalString(params["outcome"])
          ? { outcome: parseOptionalString(params["outcome"]) }
          : {}),
        ...(parseOptionalString(params["alertId"])
          ? { alertId: parseOptionalString(params["alertId"]) }
          : {}),
        ...(typeof params["selectTarget"] === "boolean"
          ? { selectTarget: params["selectTarget"] }
          : {}),
        ...(typeof params["quietDuringGame"] === "boolean"
          ? { quietDuringGame: params["quietDuringGame"] }
          : {}),
      });

      if (res.accepted) {
        if (res.retiredNow && res.retiredAlertId && res.project) {
          await syncRetirementToInboxOnce({
            alertId: res.retiredAlertId,
            retiredNow: true,
            projectId: res.project.projectId,
            displayName: res.project.displayName,
            targetName: res.targetName,
            outcome: res.target?.outcome ?? `${res.targetName ?? "Build"} passed`,
          });
        } else {
          await syncFailureToInbox(res);
        }
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "recordBuild",
          projectId: res.project?.projectId ?? null,
          targetName: res.targetName,
          status: res.target?.status ?? null,
          heldDuringGame: res.heldDuringGame,
          retiredNow: res.retiredNow,
        });
      }
      return res;
    },

    "projectWatch.updateMemory": async (params) => {
      const activeLedger = ensureLedger();
      const projectId = parseOptionalString(params["projectId"])?.trim() ?? "";
      if (!projectId) {
        return { ok: false, project: null, reason: "project_not_found" };
      }
      const rawPatch =
        params["targetPatch"] &&
        typeof params["targetPatch"] === "object" &&
        !Array.isArray(params["targetPatch"])
          ? (params["targetPatch"] as Record<string, unknown>)
          : undefined;
      const patchStatus =
        rawPatch &&
        typeof rawPatch["status"] === "string" &&
        VALID_BUILD_STATUSES.has(rawPatch["status"] as ProjectTargetBuildStatus)
          ? (rawPatch["status"] as ProjectTargetBuildStatus)
          : undefined;

      const res = await activeLedger.updateMemory({
        projectId,
        ...(parseOptionalString(params["displayName"]) !== undefined
          ? { displayName: parseOptionalString(params["displayName"]) }
          : {}),
        ...(params["branch"] !== undefined
          ? { branch: parseOptionalString(params["branch"]) ?? "" }
          : {}),
        ...(params["commitSha"] !== undefined
          ? { commitSha: parseOptionalString(params["commitSha"]) ?? "" }
          : {}),
        ...(params["selectedTarget"] === null
          ? { selectedTarget: null }
          : parseOptionalString(params["selectedTarget"]) !== undefined
            ? { selectedTarget: parseOptionalString(params["selectedTarget"]) }
            : {}),
        ...(typeof params["quietDuringGame"] === "boolean"
          ? { quietDuringGame: params["quietDuringGame"] }
          : {}),
        ...(params["userNotes"] !== undefined
          ? { userNotes: parseOptionalString(params["userNotes"]) ?? "" }
          : {}),
        ...(parseOptionalString(params["targetName"])
          ? { targetName: parseOptionalString(params["targetName"]) }
          : {}),
        ...(rawPatch
          ? {
              targetPatch: {
                ...(typeof rawPatch["outcome"] === "string"
                  ? { outcome: rawPatch["outcome"] }
                  : {}),
                ...(patchStatus ? { status: patchStatus } : {}),
                ...(typeof rawPatch["clearError"] === "boolean"
                  ? { clearError: rawPatch["clearError"] }
                  : {}),
              },
            }
          : {}),
      });
      if (res.ok) {
        if (res.retiredNow && res.retiredAlertId && res.project) {
          await syncRetirementToInboxOnce({
            alertId: res.retiredAlertId,
            retiredNow: true,
            projectId: res.project.projectId,
            displayName: res.project.displayName,
            targetName: res.targetName ?? null,
            outcome:
              (res.targetName ? res.project.targets[res.targetName]?.outcome : undefined) ??
              "Build alert retired",
          });
        }
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "updateMemory",
          projectId,
        });
      }
      return res;
    },

    "projectWatch.retireAlert": async (params): Promise<ProjectWatchRetireAlertResult> => {
      const activeLedger = ensureLedger();
      const res = await activeLedger.retireAlert({
        ...(parseOptionalString(params["projectId"])
          ? { projectId: parseOptionalString(params["projectId"]) }
          : {}),
        ...(parseOptionalString(params["canonicalPath"])
          ? { canonicalPath: parseOptionalString(params["canonicalPath"]) }
          : {}),
        ...(parseOptionalString(params["targetName"])
          ? { targetName: parseOptionalString(params["targetName"]) }
          : {}),
        ...(parseOptionalString(params["alertId"])
          ? { alertId: parseOptionalString(params["alertId"]) }
          : {}),
        ...(parseOptionalFiniteInt(params["buildRevision"]) !== undefined
          ? { buildRevision: parseOptionalFiniteInt(params["buildRevision"]) }
          : {}),
        ...(parseOptionalFiniteInt(params["logTimestampMs"]) !== undefined
          ? { logTimestampMs: parseOptionalFiniteInt(params["logTimestampMs"]) }
          : {}),
        ...(parseOptionalString(params["outcome"])
          ? { outcome: parseOptionalString(params["outcome"]) }
          : {}),
      });
      if (res.ok && res.retiredNow && res.alertId && res.project) {
        await syncRetirementToInboxOnce({
          alertId: res.alertId,
          retiredNow: true,
          projectId: res.project.projectId,
          displayName: res.project.displayName,
          targetName: res.targetName,
          outcome:
            (res.targetName ? res.project.targets[res.targetName]?.outcome : undefined) ??
            "Build alert retired",
        });
      }
      return res;
    },

    "projectWatch.gameSummary": async (params) => {
      const activeLedger = ensureLedger();
      if (deps.isLocked()) {
        return activeLedger.buildPostGameSummary({
          ...(parseOptionalString(params["projectId"])
            ? { projectId: parseOptionalString(params["projectId"]) }
            : {}),
        });
      }
      await activeLedger.ensureLoaded();
      if (typeof params["gameActive"] === "boolean") {
        const transitioned = await onGameTransition(params["gameActive"]);
        if (transitioned) return transitioned;
      }
      return activeLedger.buildPostGameSummary({
        ...(parseOptionalString(params["projectId"])
          ? { projectId: parseOptionalString(params["projectId"]) }
          : {}),
        ...(typeof params["markSurfaced"] === "boolean"
          ? { markSurfaced: params["markSurfaced"] }
          : {}),
      });
    },

    "projectWatch.forget": async (params) => {
      const activeLedger = ensureLedger();
      const projectId = parseOptionalString(params["projectId"])?.trim() ?? "";
      if (!projectId) {
        return {
          ok: false,
          removed: false,
          projectId: "",
          selectedProjectId: activeLedger.list().selectedProjectId,
          reason: "project_not_found",
        };
      }
      const res = await activeLedger.forget({
        projectId,
        ...(parseOptionalString(params["targetName"])
          ? { targetName: parseOptionalString(params["targetName"]) }
          : {}),
      });
      if (res.ok) {
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "forget",
          projectId,
        });
      }
      return res;
    },
  });

  return {
    getLedger: () => ledger,
    ensureLedger,
    start,
    onGameTransition,
    onHandsOff,
    stop,
    buildRpcHandlers,
  };
}
