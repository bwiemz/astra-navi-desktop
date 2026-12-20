import { createHash } from "node:crypto";
import { join } from "node:path";
import type { UniversalBuildWatcher } from "../../core/buildWatcher.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  persistPrivacyChoicesPatch,
  readPersistedPrivacyChoices,
} from "../../core/privacyLifecycle.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { ProactiveTuningEngine } from "../../core/proactiveTuning.ts";
import {
  normalizeBuildNotificationOutcome,
  ProjectWatchLedger,
  resolveBuildLogBranchProvenance,
  type BuildNotificationDeliveryRecord,
  type BuildNotificationDeliveryStatus,
  type BuildNotificationDispatcher,
  type ProjectBuildError,
  type ProjectTargetBuildStatus,
  type ProjectWatchGameSummary,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchRetireAlertResult,
} from "../../core/projectWatchLedger.ts";
import {
  discoverUnrealProjectsInRoots,
  type SharedAttention,
} from "../../core/sharedAttention.ts";
import {
  parseUnrealBuildLog,
  type AsyncLongBuildTracker,
  type DiagnoseRedBuildContext,
  type UnrealBuildWatcher,
  type UnrealRedBuildDiagnosis,
  type WatchNextBuildOptions,
} from "../../core/unrealBuildWatch.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

export type DaemonUnrealDiagnoseOptions = Omit<
  DiagnoseRedBuildContext,
  "sharedAttention" | "proactiveEngine"
> & {
  sharedAttention?: SharedAttention;
  proactiveEngine?: ProactiveTuningEngine;
};

export interface BuildWatchHandlersDeps {
  dataPath: string;
  config?: ConfigStore;
  getEncryptedStore: () => EncryptedStore | null;
  isLocked: () => boolean;
  isHandsOff: () => boolean;
  isDoNotDisturb?: () => boolean;
  notifyBuildEvent?: BuildNotificationDispatcher;
  getMissionInbox: () => MissionInboxStore | null;
  getInitiative: () => Initiative | null;
  getIpcServer: () => DaemonIpcServer | null;
  getSharedAttention?: () => SharedAttention | null;
  getWorkspaceDir?: () => string;
  runCompanionDiagnose?: (options: DaemonUnrealDiagnoseOptions) => Promise<UnrealRedBuildDiagnosis>;
  unrealBuildWatchers: Map<string, UnrealBuildWatcher>;
  getCalmBuildWatcher: () => UniversalBuildWatcher | null;
  getLongBuildTracker: () => AsyncLongBuildTracker;
}

export interface BuildWatchHandlers {
  getLedger(): ProjectWatchLedger | null;
  ensureLedger(): ProjectWatchLedger;
  start(): Promise<void>;
  diagnoseUnrealRedBuild(options?: DaemonUnrealDiagnoseOptions): Promise<UnrealRedBuildDiagnosis>;
  onGameTransition(active: boolean): Promise<ProjectWatchGameSummary | null>;
  onHandsOff(off: boolean): void;
  setOwnerPaused(paused: boolean): Promise<void>;
  isOwnerPaused(): boolean;
  hydratePrivacyChoices(): void;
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

  const discoverUniqueUproject = (dirPath: string): string | null => {
    if (!dirPath) return null;
    if (dirPath.toLowerCase().endsWith(".uproject")) return dirPath;
    try {
      const found = discoverUnrealProjectsInRoots([dirPath]);
      return found.length === 1 ? (found[0] ?? null) : null;
    } catch {
      return null;
    }
  };

  const diagnoseUnrealRedBuild = async (
    options: DaemonUnrealDiagnoseOptions = {},
  ): Promise<UnrealRedBuildDiagnosis> => {
    const runner = deps.runCompanionDiagnose;
    if (!runner) {
      return {
        ok: false,
        status: "unknown",
        project: null,
        firstError: null,
        attentionSummary: "Unreal build diagnosis is not wired in this daemon.",
        summary: "Unreal build diagnosis is unavailable.",
        reason: "diagnosis_unavailable",
      };
    }

    const activeLedger = ensureLedger();
    if (!deps.isLocked()) {
      await activeLedger.ensureLoaded();
    }
    const ledgerToAttach =
      options.projectWatchLedger ?? (!deps.isLocked() ? activeLedger : undefined);

    let effectiveProjectPath = options.projectPath;
    if (!effectiveProjectPath && !deps.isLocked()) {
      const selected = activeLedger.getSelectedProject();
      if (selected?.canonicalPath) {
        const discovered = discoverUniqueUproject(selected.canonicalPath);
        if (discovered) {
          effectiveProjectPath = discovered;
        }
      }
    }

    let effectiveAllowedWorkspaces = options.allowedWorkspaces;
    if (!effectiveAllowedWorkspaces) {
      const roots = new Set<string>();
      const ws = deps.getWorkspaceDir?.();
      if (ws) roots.add(ws);
      if (!deps.isLocked()) {
        for (const tracked of activeLedger.list().projects) {
          if (tracked.canonicalPath) roots.add(tracked.canonicalPath);
        }
      }
      if (roots.size > 0) {
        effectiveAllowedWorkspaces = [...roots];
      }
    }

    const userOnNextBuild = options.onNextBuild;
    const wrappedOnNextBuild: WatchNextBuildOptions["onBuildDetected"] = (event) => {
      if (event.ledgerResult?.accepted) {
        const lr = event.ledgerResult;
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "watchEvent",
          projectId: lr.project?.projectId ?? null,
          targetName: lr.targetName,
          status: lr.target?.status ?? null,
          heldDuringGame: lr.heldDuringGame,
          retiredNow: lr.retiredNow,
          ...(event.allClearSuppressed ? { allClearSuppressed: true } : {}),
          ...(event.notificationDeliveryStatus
            ? {
                notificationDeliveryStatus: event.notificationDeliveryStatus,
                delivered: event.delivered === true,
              }
            : {}),
        });
        if (lr.retiredNow && lr.retiredAlertId && lr.project) {
          deps.getIpcServer()?.broadcastEvent("projectWatch:alertRetired", {
            alertId: lr.retiredAlertId,
            projectId: lr.project.projectId,
            targetName: lr.targetName,
            displayName: lr.project.displayName,
            outcome: lr.target?.outcome ?? `${lr.targetName ?? "Build"} passed`,
          });
        }
      }
      userOnNextBuild?.(event);
    };

    const effectiveWatchNext =
      deps.isHandsOff() ? false : options.watchNext;
    const effectiveNotify = options.notify ?? deps.notifyBuildEvent;

    const diagnosis = await runner({
      ...options,
      ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
      ...(effectiveAllowedWorkspaces ? { allowedWorkspaces: effectiveAllowedWorkspaces } : {}),
      ...(ledgerToAttach ? { projectWatchLedger: ledgerToAttach } : {}),
      ...(effectiveWatchNext !== undefined ? { watchNext: effectiveWatchNext } : {}),
      ...(effectiveNotify ? { notify: effectiveNotify } : {}),
      handsOff: options.handsOff ?? (() => deps.isHandsOff()),
      doNotDisturb: options.doNotDisturb ?? (() => deps.isDoNotDisturb?.() === true),
      isGameMode: options.isGameMode ?? (() => activeLedger.isGameModeActive()),
      onNextBuild: wrappedOnNextBuild,
    });

    // If Editor (or another target) succeeded while a sibling target (e.g. Server) is still broken,
    // override any premature all-clear MissionInbox completion with explicit partial status!
    if (
      diagnosis.allClearSuppressed &&
      diagnosis.project &&
      diagnosis.unresolvedSiblingFailures &&
      diagnosis.unresolvedSiblingFailures.length > 0
    ) {
      const inbox = deps.getMissionInbox();
      if (inbox) {
        const firstUnresolved = diagnosis.unresolvedSiblingFailures[0];
        const failingNames = diagnosis.unresolvedSiblingFailures
          .map((f) => f.targetName)
          .join(", ");
        const loc = firstUnresolved?.fileLine ? ` at ${firstUnresolved.fileLine}` : "";
        await inbox.upsertTask({
          taskId: `unreal-build:${diagnosis.project.projectName}`,
          title: `${diagnosis.project.projectName} Unreal build (partial — ${failingNames} still failing)`,
          summary: diagnosis.summary,
          status: "failed",
          progress: `${diagnosis.targetName ?? "Target"} succeeded; ${failingNames} still failing${loc}`,
          source: "desktop",
        });
      }
    }

    if (diagnosis.ledgerResult?.accepted) {
      const lr = diagnosis.ledgerResult;
      deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
        action: "diagnoseBuild",
        projectId: lr.project?.projectId ?? null,
        targetName: lr.targetName,
        status: lr.target?.status ?? null,
        heldDuringGame: lr.heldDuringGame,
        retiredNow: lr.retiredNow,
        ...(diagnosis.allClearSuppressed ? { allClearSuppressed: true } : {}),
        ...(diagnosis.notificationDeliveryStatus
          ? {
              notificationDeliveryStatus: diagnosis.notificationDeliveryStatus,
              delivered: diagnosis.delivered === true,
            }
          : {}),
      });
    }
    return diagnosis;
  };

  const onGameTransition = async (active: boolean): Promise<ProjectWatchGameSummary | null> => {
    const activeLedger = ensureLedger();
    activeLedger.setGameModeActive(active);
    if (active) {
      return null;
    }
    const summary = await activeLedger.buildPostGameSummary({ markSurfaced: true });
    if (summary.unresolvedCount > 0) {
      const alertKey = summary.unresolvedFailures
        .map((f) => f.alertId ?? `${f.projectId}:${f.targetName}:r${f.buildRevision}`)
        .sort()
        .join(",");
      let deliveryRecord: BuildNotificationDeliveryRecord;
      if (deps.isLocked()) {
        deliveryRecord = normalizeBuildNotificationOutcome(null, {
          suppressedReason: "Encrypted storage or screen is locked.",
        });
      } else if (deps.isHandsOff()) {
        deliveryRecord = normalizeBuildNotificationOutcome(null, {
          suppressedReason: "Hands-Off is active.",
        });
      } else if (deps.isDoNotDisturb?.() === true) {
        deliveryRecord = normalizeBuildNotificationOutcome(null, {
          suppressedReason: "Do Not Disturb is active.",
        });
      } else {
        deps.getIpcServer()?.broadcastEvent("projectWatch:gameSummary", summary);
        if (deps.notifyBuildEvent) {
          const first = summary.unresolvedFailures[0];
          try {
            const raw = await deps.notifyBuildEvent({
              projectId: first?.projectId,
              projectName: first?.displayName ?? "Project",
              targetName: first?.targetName ?? "Build",
              status: "failed",
              title: "Post-game unresolved build failures",
              summary: summary.summaryText,
              alertId: first?.alertId ?? null,
              branch: first?.branch ?? null,
            });
            deliveryRecord = normalizeBuildNotificationOutcome(raw);
          } catch (err) {
            deliveryRecord = normalizeBuildNotificationOutcome(
              err instanceof Error ? err : new Error(String(err)),
            );
          }
        } else {
          const raised =
            deps.getInitiative()?.raise({
              kind: "mission",
              proactiveCategory: "build_result",
              urgency: "timely",
              requested: false,
              outsideText: true,
              key: `project-watch:post-game:${alertKey}`,
              plain: summary.summaryText,
              text: `Game ended. Summarize ONLY these unresolved failing build targets with their exact file and line (never claim green because another target passed):\n${summary.summaryText}`,
            }) ?? false;
          deliveryRecord = raised
            ? {
                notificationDeliveryStatus: "delivered",
                delivered: true,
                recordedAtMs: Date.now(),
              }
            : normalizeBuildNotificationOutcome(null, {
                suppressedReason: "Initiative declined/suppressed post-game build summary.",
              });
        }
      }
      summary.notificationDeliveryStatus = deliveryRecord.notificationDeliveryStatus;
      summary.delivered = deliveryRecord.delivered;
      if (deliveryRecord.reason) {
        summary.notificationDeliveryReason = deliveryRecord.reason;
      }
      if (!deps.isLocked()) {
        for (const f of summary.unresolvedFailures) {
          await activeLedger
            .recordNotificationDelivery({
              projectId: f.projectId,
              targetName: f.targetName,
              status: deliveryRecord.notificationDeliveryStatus,
              delivered: deliveryRecord.delivered,
              ...(deliveryRecord.reason ? { reason: deliveryRecord.reason } : {}),
            })
            .catch(() => undefined);
        }
      }
    }
    return summary;
  };

  let ownerPaused = readPersistedPrivacyChoices(deps.config).buildWatchOwnerPaused === true;

  const hydratePrivacyChoices = (): void => {
    ownerPaused = readPersistedPrivacyChoices(deps.config).buildWatchOwnerPaused === true;
    if (ownerPaused) {
      deps.getCalmBuildWatcher()?.pause();
    }
  };

  const setOwnerPaused = async (paused: boolean): Promise<void> => {
    ownerPaused = Boolean(paused);
    await persistPrivacyChoicesPatch(deps.config, {
      buildWatchOwnerPaused: ownerPaused,
    }).catch(() => undefined);
    if (ownerPaused) {
      for (const watcher of deps.unrealBuildWatchers.values()) watcher.dispose();
      deps.unrealBuildWatchers.clear();
      deps.getCalmBuildWatcher()?.pause();
    } else if (!deps.isHandsOff() && !deps.isLocked()) {
      deps.getCalmBuildWatcher()?.resume();
    }
  };

  const onHandsOff = (off: boolean): void => {
    if (off) {
      for (const watcher of deps.unrealBuildWatchers.values()) watcher.dispose();
      deps.unrealBuildWatchers.clear();
      deps.getCalmBuildWatcher()?.pause();
    } else if (!ownerPaused && !deps.isLocked()) {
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

  const handleUnrealDiagnoseRpc: DaemonRpcHandler = async (params) => {
    if (deps.isLocked()) {
      throw new Error("Encrypted storage is locked; cannot diagnose Unreal build.");
    }
    const watchNext = deps.isHandsOff()
      ? false
      : typeof params["watchNext"] === "boolean"
        ? params["watchNext"]
        : undefined;
    const diag = await diagnoseUnrealRedBuild({
      ...(parseOptionalString(params["utterance"])
        ? { utterance: parseOptionalString(params["utterance"]) }
        : {}),
      ...(parseOptionalString(params["projectPath"])
        ? { projectPath: parseOptionalString(params["projectPath"]) }
        : {}),
      ...(parseOptionalString(params["logPath"])
        ? { logPath: parseOptionalString(params["logPath"]) }
        : {}),
      ...(parseOptionalString(params["targetName"])
        ? { targetName: parseOptionalString(params["targetName"]) }
        : {}),
      ...(parseOptionalString(params["branch"])
        ? { branch: parseOptionalString(params["branch"]) }
        : {}),
      ...(parseOptionalString(params["commitSha"])
        ? { commitSha: parseOptionalString(params["commitSha"]) }
        : {}),
      ...(parseOptionalFiniteInt(params["buildRevision"]) !== undefined
        ? { buildRevision: parseOptionalFiniteInt(params["buildRevision"]) }
        : {}),
      ...(parseOptionalFiniteInt(params["pollIntervalMs"]) !== undefined
        ? { pollIntervalMs: parseOptionalFiniteInt(params["pollIntervalMs"]) }
        : {}),
      ...(watchNext !== undefined ? { watchNext } : {}),
    });
    return {
      ok: diag.ok,
      status: diag.status,
      project: diag.project,
      targetName: diag.targetName ?? null,
      branch: diag.branch ?? null,
      currentHeadBranch: diag.currentHeadBranch ?? null,
      branchAttribution: diag.branchAttribution ?? "unknown",
      branchMismatched: diag.branchMismatched === true,
      staleRejected: diag.staleRejected === true,
      allClearSuppressed: diag.allClearSuppressed === true,
      unresolvedSiblingFailures: diag.unresolvedSiblingFailures ?? [],
      notificationDeliveryStatus: diag.notificationDeliveryStatus ?? "not_attempted",
      delivered: diag.delivered === true,
      ...(diag.notificationDeliveryReason
        ? { notificationDeliveryReason: diag.notificationDeliveryReason }
        : {}),
      logFile: diag.logFile ?? null,
      firstError: diag.firstError,
      ledgerResult: diag.ledgerResult ?? null,
      attentionSummary: diag.attentionSummary,
      summary: diag.summary,
      watcherActive: Boolean(diag.watcher?.active),
      ...(diag.reason ? { reason: diag.reason } : {}),
      ...(diag.ambiguity ? { ambiguity: diag.ambiguity } : {}),
    };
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
        if (res.project?.canonicalPath) {
          const uproject = discoverUniqueUproject(res.project.canonicalPath);
          if (uproject) {
            deps
              .getSharedAttention?.()
              ?.setUnrealBuildContext({ projectPath: uproject }, { forceUpdatePin: true });
          }
        }
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "select",
          projectId: res.selectedProjectId,
        });
      }
      return res;
    },

    "unreal.diagnose": handleUnrealDiagnoseRpc,

    "buildWatch.diagnose": handleUnrealDiagnoseRpc,

    "buildWatch.checkNow": async (params) => {
      if (deps.isLocked()) {
        throw new Error("Encrypted storage is locked; cannot poll Unreal build watchers.");
      }
      if (deps.isHandsOff()) {
        return { ok: true, checkedWatchers: 0, events: [] };
      }
      const filterPath = parseOptionalString(params["projectPath"])?.trim() ?? "";
      const events: Array<{
        project: UnrealRedBuildDiagnosis["project"];
        logFile: string;
        targetName: string | null;
        status: string;
        branch: string | null;
        branchAttribution: string;
        allClearSuppressed: boolean;
        unresolvedSiblingFailures: NonNullable<UnrealRedBuildDiagnosis["unresolvedSiblingFailures"]>;
        summary: string | null;
        notificationDeliveryStatus: BuildNotificationDeliveryStatus;
        delivered: boolean;
        notificationDeliveryReason?: string;
        firstError: UnrealRedBuildDiagnosis["firstError"];
        ledgerResult: ProjectWatchRecordBuildResult | null;
      }> = [];
      let checkedWatchers = 0;
      for (const [projPath, watcher] of deps.unrealBuildWatchers.entries()) {
        if (filterPath && projPath !== filterPath && watcher.projectInfo.projectDir !== filterPath) {
          continue;
        }
        checkedWatchers += 1;
        const detected = await watcher.checkNow();
        for (const ev of detected) {
          events.push({
            project: ev.project,
            logFile: ev.logFile,
            targetName: ev.targetName ?? null,
            status: ev.parseResult.status,
            branch: ev.branch ?? null,
            branchAttribution: ev.branchAttribution ?? "unknown",
            allClearSuppressed: ev.allClearSuppressed === true,
            unresolvedSiblingFailures: ev.unresolvedSiblingFailures ?? [],
            summary: ev.summary ?? null,
            notificationDeliveryStatus: ev.notificationDeliveryStatus ?? "not_attempted",
            delivered: ev.delivered === true,
            ...(ev.notificationDeliveryReason
              ? { notificationDeliveryReason: ev.notificationDeliveryReason }
              : {}),
            firstError: ev.parseResult.firstError,
            ledgerResult: ev.ledgerResult ?? null,
          });
        }
      }
      return { ok: true, checkedWatchers, events };
    },

    "projectWatch.recordBuild": async (params) => {
      const activeLedger = ensureLedger();
      if (!activeLedger.isLocked()) {
        await activeLedger.ensureLoaded();
      }
      const projectIdParam = parseOptionalString(params["projectId"]);
      const canonicalPath = parseOptionalString(params["canonicalPath"]);
      const existingProject = projectIdParam ? activeLedger.getProject(projectIdParam) : null;
      const effectiveCanonicalPath = canonicalPath ?? existingProject?.canonicalPath;
      const rawLogText = parseOptionalString(params["logText"]);
      const boundedLogText =
        rawLogText && rawLogText.length > MAX_RPC_LOG_TEXT_CHARS
          ? rawLogText.slice(-MAX_RPC_LOG_TEXT_CHARS)
          : rawLogText;
      const parsedLog =
        boundedLogText && boundedLogText.trim().length > 0
          ? parseUnrealBuildLog(
              boundedLogText,
              effectiveCanonicalPath ? { projectDir: effectiveCanonicalPath } : undefined,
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

      const explicitBranchParam =
        params["branch"] !== undefined ? (parseOptionalString(params["branch"]) ?? "") : undefined;
      const explicitCommitParam =
        params["commitSha"] !== undefined
          ? (parseOptionalString(params["commitSha"]) ?? "")
          : undefined;
      const logTimestampMsParam = parseOptionalFiniteInt(params["logTimestampMs"]);
      const provenance =
        explicitBranchParam === undefined && effectiveCanonicalPath
          ? resolveBuildLogBranchProvenance({
              projectDir: effectiveCanonicalPath,
              logText: boundedLogText,
              logTimestampMs: logTimestampMsParam ?? Date.now(),
              explicitCommitSha: explicitCommitParam || undefined,
              branchCheckoutTimestampMs: activeLedger.getBranchCheckoutTimestampMs({
                ...(projectIdParam ? { projectId: projectIdParam } : {}),
                canonicalPath: effectiveCanonicalPath,
              }),
            })
          : null;

      const resolvedBranchParam =
        explicitBranchParam !== undefined ? explicitBranchParam : (provenance?.branch ?? undefined);
      const resolvedCommitParam =
        explicitCommitParam !== undefined
          ? explicitCommitParam
          : (provenance?.commitSha ?? undefined);

      const res = await activeLedger.recordBuild({
        ...(projectIdParam ? { projectId: projectIdParam } : {}),
        ...(canonicalPath ? { canonicalPath } : {}),
        ...(parseOptionalString(params["displayName"])
          ? { displayName: parseOptionalString(params["displayName"]) }
          : {}),
        targetName,
        status,
        ...(parseOptionalFiniteInt(params["buildRevision"]) !== undefined
          ? { buildRevision: parseOptionalFiniteInt(params["buildRevision"]) }
          : {}),
        ...(logTimestampMsParam !== undefined ? { logTimestampMs: logTimestampMsParam } : {}),
        ...(resolvedBranchParam !== undefined ? { branch: resolvedBranchParam } : {}),
        ...(resolvedCommitParam !== undefined ? { commitSha: resolvedCommitParam } : {}),
        ...(provenance ? { branchAttribution: provenance.branchAttribution } : {}),
        ...(provenance?.mismatchedWithHead ? { historicalBranchMismatch: true } : {}),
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
        if (res.project && res.targetName) {
          let deliveryRecord: BuildNotificationDeliveryRecord | null = null;
          if (deps.isHandsOff()) {
            deliveryRecord = normalizeBuildNotificationOutcome(null, {
              suppressedReason: "Hands-Off is active.",
            });
          } else if (res.heldDuringGame || res.announcementAction === "held_quiet_in_game") {
            deliveryRecord = normalizeBuildNotificationOutcome(null, {
              suppressedReason: "Held quietly during protected Game Mode.",
            });
          } else if (deps.isDoNotDisturb?.() === true) {
            deliveryRecord = normalizeBuildNotificationOutcome(null, {
              suppressedReason: "Do Not Disturb is active.",
            });
          } else if (
            deps.notifyBuildEvent &&
            (res.announcementAction === "announce_failure" ||
              res.announcementAction === "announce_recovery")
          ) {
            try {
              const raw = await deps.notifyBuildEvent({
                projectId: res.project.projectId,
                projectName: res.project.displayName,
                targetName: res.targetName,
                status: res.target?.status ?? status,
                title: `${res.project.displayName} ${res.targetName} build`,
                summary: res.target?.outcome ?? `${res.targetName} ${status}`,
                alertId: res.alertId,
                branch: res.project.branch || null,
              });
              deliveryRecord = normalizeBuildNotificationOutcome(raw);
            } catch (err) {
              deliveryRecord = normalizeBuildNotificationOutcome(
                err instanceof Error ? err : new Error(String(err)),
              );
            }
          }
          if (deliveryRecord) {
            await activeLedger
              .recordNotificationDelivery({
                projectId: res.project.projectId,
                targetName: res.targetName,
                status: deliveryRecord.notificationDeliveryStatus,
                delivered: deliveryRecord.delivered,
                ...(deliveryRecord.reason ? { reason: deliveryRecord.reason } : {}),
              })
              .catch(() => undefined);
            res.notificationDeliveryStatus = deliveryRecord.notificationDeliveryStatus;
            res.delivered = deliveryRecord.delivered;
            if (deliveryRecord.reason) {
              res.notificationDeliveryReason = deliveryRecord.reason;
            }
            if (res.target) {
              res.target.notificationDeliveryStatus = deliveryRecord.notificationDeliveryStatus;
              res.target.notificationDelivered = deliveryRecord.delivered;
              if (deliveryRecord.reason) {
                res.target.notificationDeliveryReason = deliveryRecord.reason;
              }
            }
          }
        }
        deps.getIpcServer()?.broadcastEvent("projectWatch:changed", {
          action: "recordBuild",
          projectId: res.project?.projectId ?? null,
          targetName: res.targetName,
          status: res.target?.status ?? null,
          heldDuringGame: res.heldDuringGame,
          retiredNow: res.retiredNow,
          ...(res.allClearSuppressed ? { allClearSuppressed: true } : {}),
          ...(res.notificationDeliveryStatus
            ? {
                notificationDeliveryStatus: res.notificationDeliveryStatus,
                delivered: res.delivered === true,
              }
            : {}),
        });
      }
      return res;
    },

    "projectWatch.recordNotificationDelivery": async (params) => {
      const activeLedger = ensureLedger();
      const targetName = parseOptionalString(params["targetName"])?.trim() ?? "";
      const rawStatus = parseOptionalString(params["status"]) as
        | BuildNotificationDeliveryStatus
        | undefined;
      const delivered = params["delivered"] === true;
      const status: BuildNotificationDeliveryStatus =
        rawStatus === "delivered" ||
        rawStatus === "rejected" ||
        rawStatus === "suppressed" ||
        rawStatus === "not_attempted"
          ? rawStatus
          : delivered
            ? "delivered"
            : "rejected";
      return await activeLedger.recordNotificationDelivery({
        ...(parseOptionalString(params["projectId"])
          ? { projectId: parseOptionalString(params["projectId"]) }
          : {}),
        ...(parseOptionalString(params["canonicalPath"])
          ? { canonicalPath: parseOptionalString(params["canonicalPath"]) }
          : {}),
        targetName,
        status,
        delivered,
        ...(parseOptionalString(params["reason"])
          ? { reason: parseOptionalString(params["reason"]) }
          : {}),
      });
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
    diagnoseUnrealRedBuild,
    onGameTransition,
    onHandsOff,
    setOwnerPaused,
    isOwnerPaused: () => ownerPaused,
    hydratePrivacyChoices,
    stop,
    buildRpcHandlers,
  };
}
