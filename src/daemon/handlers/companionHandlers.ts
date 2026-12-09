import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentQueueManager } from "../../core/agentQueue.ts";
import type { Agenda } from "../../core/agenda.ts";
import { briefingLines } from "../../core/agendaTools.ts";
import type { ConversationArchive } from "../../core/archive.ts";
import type { Brain } from "../../core/brain.ts";
import type { CharacterStateMachine } from "../../core/characterState.ts";
import type { ConfigStore } from "../../core/config.ts";
import type {
  DailyRitualsConfig,
  DailyRitualsManager,
  ScrapbookEntryKind,
} from "../../core/dailyRituals.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { HandoffContinuityManager } from "../../core/handoffContinuity.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { Learned } from "../../core/learner.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import type { MissionControl } from "../../core/missions.ts";
import type { EffectiveInferenceLocality } from "../../core/openaiBackend.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import { deckLogFile } from "../../core/paths.ts";
import type { ProactiveEmission, ProactiveTuningEngine } from "../../core/proactiveTuning.ts";
import type { Reach } from "../../core/reach.ts";
import type { ReminderStore } from "../../core/reminders.ts";
import type { ResearchDesk } from "../../core/research.ts";
import { describeRoutine, type RoutineWatch } from "../../core/routines.ts";
import type { BootStartStatus } from "../../core/safeMode.ts";
import type { SharedAttention } from "../../core/sharedAttention.ts";
import type { SpatialContextBinder } from "../../core/spatialBinding.ts";
import { describeShipStatus, findAlerts, readShipStatus } from "../../core/status.ts";
import {
  diagnoseRedBuild,
  type DiagnoseRedBuildContext,
  type UnrealBuildWatcher,
  type UnrealRedBuildDiagnosis,
} from "../../core/unrealBuildWatch.ts";
import { installCommunityAnpack } from "../../core/workshopPack.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

const execFileAsync = promisify(execFile);
const BUSY_GPU_PERCENT = 60;

/**
 * Upgrades the package database already on this PC knows of, or null when that cannot be
 * told. Read with `pacman -Qu`, which works from the local copy only. Linux only.
 */
async function pendingUpdates(): Promise<number | null> {
  if (process.platform !== "linux") return null;
  try {
    const { stdout } = await execFileAsync("pacman", ["-Qu"], { timeout: 25_000 });
    return stdout.split("\n").filter((line) => line.trim().length > 0).length;
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    const said = `${String(failed.stdout ?? "")}${String(failed.stderr ?? "")}`;
    const quiet = said.trim() === "";
    return failed.code === 1 && quiet ? 0 : null;
  }
}

export interface PresenceSnapshot {
  activeJobs: number;
  handsOff: boolean;
  dryRun?: boolean;
  doNotDisturb: boolean;
  watching: boolean;
  hearingPc: boolean;
  stationOpen: boolean;
  stationPaired: number;
  waitingForName: boolean;
  safeMode: boolean;
  consecutiveCrashes: number;
  safeModeReason: string | null;
  workspaceDir: string;
  dataDir: string;
  effectiveLocality: EffectiveInferenceLocality;
}

export interface CompanionHandlerDeps {
  config: ConfigStore;
  dataPath: string;
  getWorkspaceDir: () => string;
  characterState: CharacterStateMachine;
  unrealBuildWatchers: Map<string, UnrealBuildWatcher>;
  offMachineConsentedTargets: Set<string>;
  getBrain: () => Brain | null;
  getEngine: () => LocalEngine | null;
  getArchive: () => ConversationArchive | null;
  getHandoffContinuity: () => HandoffContinuityManager | null;
  getSpatialBinder: () => SpatialContextBinder | null;
  getMissionInbox: () => MissionInboxStore | null;
  getSharedAttention: () => SharedAttention | null;
  getProactiveTuning: () => ProactiveTuningEngine | null;
  getRoutines: () => RoutineWatch | null;
  getInitiative: () => Initiative | null;
  getAgenda: () => Agenda | null;
  getReminders: () => ReminderStore | null;
  getMissions: () => MissionControl | null;
  getResearch: () => ResearchDesk | null;
  getBoard: () => MissionBoard | null;
  getAgentQueue: () => AgentQueueManager | null;
  getReach: () => Reach | null;
  getSafeModeBoot: () => BootStartStatus;
  getEffectiveInferenceLocality: () => EffectiveInferenceLocality;
  getEpisodicGraph: () => EpisodicGraph | null;
  getOpenLoops: () => OpenLoopTracker | null;
  getDailyRituals: () => DailyRitualsManager | null;
  getIpcServer: () => DaemonIpcServer | null;
  forgetPastExchanges: () => Promise<void>;
  briefingDayEnd?: (now: Date) => number;
  formatAgendaBriefing?: (onToday: Awaited<ReturnType<Agenda["between"]>>, now: Date) => string;
}

export interface CompanionController {
  handleProactiveEmission(emission: ProactiveEmission): void;
  diagnoseUnrealRedBuild(
    options?: Omit<DiagnoseRedBuildContext, "sharedAttention" | "proactiveEngine"> & {
      sharedAttention?: SharedAttention;
      proactiveEngine?: ProactiveTuningEngine;
    },
  ): Promise<UnrealRedBuildDiagnosis>;
  noticeRoutines(learned: Learned): Promise<void>;
  morningBriefing(): Promise<void>;
  buildPresenceSnapshot(): PresenceSnapshot;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createCompanionHandlers(deps: CompanionHandlerDeps): CompanionController {
  function handleProactiveEmission(emission: ProactiveEmission): void {
    const projectName =
      typeof emission.metadata?.["projectName"] === "string"
        ? emission.metadata["projectName"]
        : undefined;
    const missionInbox = deps.getMissionInbox();
    if (emission.category === "post_activity_recap") {
      deps.characterState.dispatch({
        type: "recap_ready",
        summary: emission.summary,
        count: emission.items?.length,
      });
      for (const held of emission.items ?? []) {
        if (held.category !== "build_result") continue;
        const heldProject =
          typeof held.metadata?.["projectName"] === "string"
            ? held.metadata["projectName"]
            : held.title;
        const taskId = `unreal-build:${heldProject}`;
        if (held.outcome === "green") {
          void missionInbox
            ?.upsertTask({
              taskId,
              title: `${heldProject} Unreal build`,
              summary: held.summary,
              status: "completed",
              progress: "Build succeeded (green)",
              source: "desktop",
            })
            .then(() =>
              missionInbox?.recordVerifiedOutcome({
                taskId,
                label: `${heldProject} build succeeded`,
                detail: held.summary,
                verifiedAt: emission.at,
              }),
            )
            .catch(() => undefined);
        } else if (held.outcome === "red") {
          void missionInbox
            ?.upsertTask({
              taskId,
              title: `${heldProject} Unreal build`,
              summary: held.summary,
              status: "failed",
              progress: "Build failed (red)",
              source: "desktop",
            })
            .catch(() => undefined);
        }
      }
      return;
    }

    if (emission.category === "build_result") {
      const failed = /\bfailed\b/i.test(emission.title);
      const taskId = `unreal-build:${projectName ?? emission.title}`;
      if (failed) {
        deps.characterState.dispatch({
          type: "error_raised",
          message: emission.summary,
          recoverable: true,
        });
        void missionInbox
          ?.upsertTask({
            taskId,
            title: `${projectName ?? "Unreal"} build`,
            summary: emission.summary,
            status: "failed",
            progress: "Build failed (red)",
            source: "desktop",
          })
          .catch(() => undefined);
      } else {
        deps.characterState.dispatch({
          type: "tool_outcome",
          outcome: {
            id: emission.id,
            tool: "unreal_build_watch",
            kind: "verified_complete",
            target: projectName ?? emission.title,
            summary: emission.summary,
            domain: "code",
            recordedAt: emission.at,
          },
        });
        void missionInbox
          ?.upsertTask({
            taskId,
            title: `${projectName ?? "Unreal"} build`,
            summary: emission.summary,
            status: "completed",
            progress: "Build succeeded (green)",
            source: "desktop",
          })
          .then(() =>
            missionInbox?.recordVerifiedOutcome({
              taskId,
              label: `${projectName ?? "Unreal"} build succeeded`,
              detail: emission.summary,
              verifiedAt: emission.at,
            }),
          )
          .catch(() => undefined);
      }
    }
  }

  async function diagnoseUnrealRedBuild(
    options: Omit<DiagnoseRedBuildContext, "sharedAttention" | "proactiveEngine"> & {
      sharedAttention?: SharedAttention;
      proactiveEngine?: ProactiveTuningEngine;
    } = {},
  ): Promise<UnrealRedBuildDiagnosis> {
    const diagnosis = await diagnoseRedBuild({
      ...options,
      sharedAttention: options.sharedAttention ?? deps.getSharedAttention() ?? undefined,
      proactiveEngine: options.proactiveEngine ?? deps.getProactiveTuning() ?? undefined,
      allowedWorkspaces: options.allowedWorkspaces ?? [deps.getWorkspaceDir()],
    });

    if (diagnosis.watcher && diagnosis.project) {
      const prev = deps.unrealBuildWatchers.get(diagnosis.project.projectPath);
      if (prev && prev !== diagnosis.watcher) prev.dispose();
      deps.unrealBuildWatchers.set(diagnosis.project.projectPath, diagnosis.watcher);
    }

    if (diagnosis.project) {
      const projectName = diagnosis.project.projectName;
      const taskId = `unreal-build:${projectName}`;
      const missionInbox = deps.getMissionInbox();
      if (diagnosis.status === "red") {
        const loc = diagnosis.firstError
          ? `${diagnosis.firstError.relativeFile ?? diagnosis.firstError.file}:${diagnosis.firstError.line}`
          : "Build failed";
        deps.characterState.dispatch({
          type: "error_raised",
          message: diagnosis.summary,
          recoverable: true,
        });
        if (missionInbox) {
          await missionInbox.upsertTask({
            taskId,
            title: `${projectName} Unreal build`,
            summary: diagnosis.summary,
            status: "failed",
            progress: `Red build at ${loc}`,
            source: "desktop",
          });
          if (diagnosis.navigation?.ok) {
            await missionInbox.recordVerifiedOutcome({
              taskId,
              label: `Jumped VS Code to ${loc}`,
              detail: diagnosis.firstError?.message ?? diagnosis.summary,
              ...(diagnosis.firstError?.file ? { artifactPath: diagnosis.firstError.file } : {}),
            });
          }
        }
      } else if (diagnosis.status === "green") {
        deps.characterState.dispatch({
          type: "tool_outcome",
          outcome: {
            id: `unreal-green-${Date.now()}`,
            tool: "unreal_build_watch",
            kind: "verified_complete",
            target: projectName,
            summary: diagnosis.summary,
            domain: "code",
            recordedAt: new Date().toISOString(),
          },
        });
        if (missionInbox) {
          await missionInbox.upsertTask({
            taskId,
            title: `${projectName} Unreal build`,
            summary: diagnosis.summary,
            status: "completed",
            progress: "Build succeeded (green)",
            source: "desktop",
          });
          await missionInbox.recordVerifiedOutcome({
            taskId,
            label: `${projectName} build succeeded`,
            detail: diagnosis.summary,
          });
        }
      }
    }

    return diagnosis;
  }

  async function noticeRoutines(learned: Learned): Promise<void> {
    const routines = deps.getRoutines();
    if (!routines) return;
    for (const skill of learned.skills) await routines.note(skill.id, skill.text, learned.when);
    const [routine] = routines.found();
    if (!routine) return;
    await routines.markOffered(routine.id);
    deps.getInitiative()?.raise({
      kind: "routine",
      requested: false,
      text: describeRoutine(routine, deps.config.value.character.userAddress),
    });
  }

  async function morningBriefing(): Promise<void> {
    const today = new Date().toLocaleDateString("en-CA");
    if (!deps.config.value.morningBriefing || deps.config.value.lastBriefingDay === today) return;
    const engine = deps.getEngine();
    if (deps.config.value.doNotDisturb || !(engine && (await engine.isDownloaded()))) return;
    const initiative = deps.getInitiative();
    if (initiative?.holding) return;

    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const agenda = deps.getAgenda();
    const [status, updates, log, onToday] = await Promise.all([
      readShipStatus(),
      pendingUpdates(),
      readFile(deckLogFile(deps.getWorkspaceDir()), "utf8").catch(() => ""),
      agenda
        ? agenda
            .between(
              dayStart,
              new Date(
                deps.briefingDayEnd
                  ? deps.briefingDayEnd(now)
                  : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - 1,
              ),
            )
            .catch(() => ({ items: [], unread: [] }))
        : Promise.resolve({ items: [], unread: [] }),
    ]);
    const dueToday = (deps.getReminders()?.list() ?? []).filter(
      (reminder) => new Date(reminder.dueAt).toLocaleDateString("en-CA") === today,
    );
    if ((status.gpu?.usedPercent ?? 0) >= BUSY_GPU_PERCENT) return;
    const lastEntries = log
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-3)
      .map((line) => line.slice(0, 400));
    const addressee = deps.config.value.character.userAddress.trim() || "the user";
    const parts = [
      `This is the first start today, and the time is ${new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}. Greet ${addressee} to suit the time of day and give a short briefing: anything that needs attention first, then one line on the ship, then what is planned. Leave out anything unremarkable.`,
      `Ship status:\n${describeShipStatus(status)}`,
      findAlerts(status).length > 0
        ? `Problems: ${findAlerts(status)
            .map((alert) => alert.text)
            .join(" ")}`
        : "No problems found.",
    ];
    if (updates !== null) {
      parts.push(`Software updates waiting, by the package list as last refreshed: ${updates}`);
    }
    parts.push(
      dueToday.length > 0
        ? `Reminders for today:\n${dueToday.map((r) => `- ${new Date(r.dueAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} ${r.text}`).join("\n")}`
        : "No reminders are set for today.",
    );
    const agendaToday = deps.formatAgendaBriefing
      ? deps.formatAgendaBriefing(onToday, now)
      : briefingLines(onToday, now);
    if (agendaToday) parts.push(agendaToday);
    if (lastEntries.length > 0) parts.push(`Latest Deck Log entries:\n${lastEntries.join("\n")}`);
    const raised = initiative?.raise({
      kind: "briefing",
      requested: false,
      outsideText: lastEntries.length > 0 || agendaToday !== "",
      text: parts.join("\n\n"),
    });
    if (raised) await deps.config.update({ lastBriefingDay: today });
  }

  function buildPresenceSnapshot(): PresenceSnapshot {
    const activeJobs =
      (deps.getMissions()?.running ?? 0) +
      (deps.getResearch()?.busy ? 1 : 0) +
      (deps.getBoard()?.list().filter((m) => m.state === "running").length ?? 0) +
      (deps.getAgentQueue()?.listSync().filter((j) => j.state === "running").length ?? 0);
    const safeModeBoot = deps.getSafeModeBoot();
    const reach = deps.getReach();
    return {
      activeJobs,
      handsOff: deps.config.value.handsOff,
      dryRun: deps.getBrain()?.isDryRunMode() === true,
      doNotDisturb: deps.config.value.doNotDisturb,
      watching: deps.config.value.sight.watch,
      hearingPc: deps.config.value.hearing.pcAudio,
      stationOpen: reach?.station?.running ?? false,
      stationPaired: reach?.station?.devices().length ?? 0,
      waitingForName: deps.config.value.voice.alwaysListening,
      safeMode: safeModeBoot.safeMode,
      consecutiveCrashes: safeModeBoot.consecutiveCrashes,
      safeModeReason: safeModeBoot.reason,
      workspaceDir: deps.getWorkspaceDir(),
      dataDir: deps.dataPath,
      effectiveLocality: deps.getEffectiveInferenceLocality(),
    };
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "presence.snapshot": () => buildPresenceSnapshot(),
      "chat.new": async () => {
        deps.offMachineConsentedTargets.clear();
        deps.getHandoffContinuity()?.clearThread();
        await deps.getBrain()?.newConversation();
        return { ok: true };
      },
      "chat.interrupt": () => {
        deps.getBrain()?.interrupt();
        return { ok: true };
      },
      "chat.history": (params) => {
        const archive = deps.getArchive();
        if (!deps.config.value.keepConversations || !archive) {
          return { exchanges: [] };
        }
        const rawLimit = typeof params["limit"] === "number" ? Math.trunc(params["limit"]) : 40;
        const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 40));
        return {
          exchanges: archive.latest(limit).map(({ at, said, reply }) => ({ at, said, reply })),
        };
      },
      "chat.forgetLast": async () => {
        return (
          (await deps.getBrain()?.forgetLastTurn()) ?? {
            removed: false,
            userText: null,
            forgottenMemories: 0,
          }
        );
      },
      "chat.forgetAll": async () => {
        await deps.forgetPastExchanges();
        deps.getIpcServer()?.broadcastEvent("chat:forgotten", {});
        return { ok: true };
      },
      "chat.getContextTaint": () => {
        const taint = deps.getBrain()?.getContextTaintState() ?? {
          readOutsideText: false,
          visualTaint: false,
          visualTaintSource: null,
          taintedExchanges: 0,
          totalExchanges: 0,
        };
        return {
          tainted: taint.readOutsideText || taint.visualTaint,
          ...taint,
        };
      },
      "chat.clearContextTaint": async () => {
        const brain = deps.getBrain();
        if (!brain) {
          return {
            cleared: false,
            excisedExchanges: 0,
            keptExchanges: 0,
            hadOutsideText: false,
            hadVisualTaint: false,
            hadCompactionSummaryExcised: false,
          };
        }
        const result = await brain.clearContextTaintWithExcision();
        deps.getHandoffContinuity()?.clearThread();
        const taint = brain.getContextTaintState();
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("chat:context-taint", {
          tainted: taint.readOutsideText || taint.visualTaint,
          ...taint,
        });
        ipcServer?.broadcastEvent("presence:changed", {});
        return result;
      },
      "chat.forgetCompanionState": async (params) => {
        const matchingText =
          typeof params["matchingText"] === "string" && params["matchingText"].trim()
            ? params["matchingText"].trim()
            : undefined;
        const forgotten =
          (await deps.getBrain()?.forgetCompanionState(matchingText ? { matchingText } : {})) ??
          false;
        return { ok: true, forgotten };
      },
      "spatial.updateCursor": (params) => {
        const x =
          typeof params["x"] === "number" && Number.isFinite(params["x"]) ? params["x"] : null;
        const y =
          typeof params["y"] === "number" && Number.isFinite(params["y"]) ? params["y"] : null;
        if (x === null || y === null) {
          throw new Error('spatial.updateCursor requires finite numeric "x" and "y".');
        }
        const capturedAtMs =
          typeof params["capturedAtMs"] === "number" && Number.isFinite(params["capturedAtMs"])
            ? params["capturedAtMs"]
            : undefined;
        deps.getSpatialBinder()?.updateCursorPosition({ x, y }, capturedAtMs);
        return { ok: true };
      },
      "spatial.clearCursor": () => {
        deps.getSpatialBinder()?.clearCursorPosition();
        return { ok: true };
      },
      "character.state": () => ({
        ok: true,
        frame: deps.characterState.snapshot(),
      }),
      "attention.get": () => ({
        ok: true,
        state: deps.getSharedAttention()?.getState() ?? null,
      }),
      "proactive.tune": async (params) => {
        const proactiveTuning = deps.getProactiveTuning();
        if (!proactiveTuning) throw new Error("ProactiveTuningEngine is not initialized.");
        const utterance = String(params["utterance"] ?? "").trim();
        if (!utterance) throw new Error('proactive.tune requires non-empty "utterance".');
        return proactiveTuning.tuneProactivityFromSpeech(utterance);
      },
      "episodic.listRecent": (params) => {
        const episodicGraph = deps.getEpisodicGraph();
        if (!episodicGraph) return [];
        const rawLimit = typeof params["limit"] === "number" ? params["limit"] : 50;
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
        return episodicGraph.listRecent(limit).map((ep) => ({
          id: ep.id,
          at: ep.at,
          kind: ep.kind,
          activeApp: ep.activeApp,
          contextBucket: ep.contextBucket,
          summary: ep.summary,
        }));
      },
      "episodic.forgetToday": async (params) => {
        const episodicGraph = deps.getEpisodicGraph();
        const res = episodicGraph
          ? episodicGraph.forgetToday()
          : { deletedCount: 0, deletedIds: [], sinceIso: "" };
        if (params["includeRituals"] === true && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.getOpenLoops()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.getDailyRituals()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
          }
        }
        return res;
      },
      "episodic.forgetLastHour": async (params) => {
        const episodicGraph = deps.getEpisodicGraph();
        const res = episodicGraph
          ? episodicGraph.forgetLastHour()
          : { deletedCount: 0, deletedIds: [], sinceIso: "" };
        if (params["includeRituals"] === true && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.getOpenLoops()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.getDailyRituals()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
          }
        }
        return res;
      },
      "dailyRituals.status": () => {
        const dailyRituals = deps.getDailyRituals();
        return {
          config: dailyRituals?.getConfig() ?? null,
          scrapbook: dailyRituals?.listScrapbook() ?? [],
          daysTogether: dailyRituals?.daysTogether() ?? 1,
          openLoops: deps.getOpenLoops()?.listActive() ?? [],
        };
      },
      "dailyRituals.configure": async (params) => {
        const cur = deps.config.value.dailyRituals;
        const clampHour = (val: unknown, fallback: number): number =>
          typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 23 ? val : fallback;
        const rawMorningWindow =
          params["morningWindow"] &&
          typeof params["morningWindow"] === "object" &&
          !Array.isArray(params["morningWindow"])
            ? (params["morningWindow"] as Record<string, unknown>)
            : null;
        const rawEodWindow =
          params["eodWindow"] &&
          typeof params["eodWindow"] === "object" &&
          !Array.isArray(params["eodWindow"])
            ? (params["eodWindow"] as Record<string, unknown>)
            : null;
        const next = {
          morningHelloEnabled:
            typeof params["morningHelloEnabled"] === "boolean"
              ? params["morningHelloEnabled"]
              : cur.morningHelloEnabled,
          eodWrapUpEnabled:
            typeof params["eodWrapUpEnabled"] === "boolean"
              ? params["eodWrapUpEnabled"]
              : cur.eodWrapUpEnabled,
          milestoneCallbacksEnabled:
            typeof params["milestoneCallbacksEnabled"] === "boolean"
              ? params["milestoneCallbacksEnabled"]
              : cur.milestoneCallbacksEnabled,
          gameLullBanterEnabled:
            typeof params["gameLullBanterEnabled"] === "boolean"
              ? params["gameLullBanterEnabled"]
              : cur.gameLullBanterEnabled,
          morningStartHour: clampHour(
            params["morningStartHour"] ?? rawMorningWindow?.["startHour"],
            cur.morningStartHour,
          ),
          morningEndHour: clampHour(
            params["morningEndHour"] ?? rawMorningWindow?.["endHour"],
            cur.morningEndHour,
          ),
          eodStartHour: clampHour(
            params["eodStartHour"] ?? rawEodWindow?.["startHour"],
            cur.eodStartHour,
          ),
          eodEndHour: clampHour(
            params["eodEndHour"] ?? rawEodWindow?.["endHour"],
            cur.eodEndHour,
          ),
        };
        await deps.config.update({ dailyRituals: next });
        const patch: Partial<DailyRitualsConfig> = {
          morningHelloEnabled: next.morningHelloEnabled,
          eodWrapUpEnabled: next.eodWrapUpEnabled,
          milestoneCallbacksEnabled: next.milestoneCallbacksEnabled,
          gameLullBanterEnabled: next.gameLullBanterEnabled,
          morningWindow: { startHour: next.morningStartHour, endHour: next.morningEndHour },
          eodWindow: { startHour: next.eodStartHour, endHour: next.eodEndHour },
        };
        const dailyRituals = deps.getDailyRituals();
        dailyRituals?.configure(patch);
        return {
          config: dailyRituals?.getConfig() ?? null,
          scrapbook: dailyRituals?.listScrapbook() ?? [],
          daysTogether: dailyRituals?.daysTogether() ?? 1,
        };
      },
      "dailyRituals.listScrapbook": (params) => {
        const rawKind = typeof params["kind"] === "string" ? params["kind"] : undefined;
        const kind: ScrapbookEntryKind | undefined =
          rawKind === "milestone" ||
          rawKind === "deck_log" ||
          rawKind === "ritual" ||
          rawKind === "anniversary"
            ? rawKind
            : undefined;
        const limit =
          typeof params["limit"] === "number" && Number.isFinite(params["limit"])
            ? Math.max(1, Math.min(250, Math.trunc(params["limit"])))
            : undefined;
        return (
          deps.getDailyRituals()?.listScrapbook({
            ...(kind ? { kind } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }) ?? []
        );
      },
      "dailyRituals.deleteScrapbookEntry": async (params) => {
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) return { deleted: false };
        const deleted = (await deps.getDailyRituals()?.deleteScrapbookEntry(id)) ?? false;
        return { deleted };
      },
      "dailyRituals.clearScrapbook": async () => {
        await deps.getDailyRituals()?.clearScrapbook();
        return { cleared: true };
      },
      "initiative.recordQuickDismiss": (params) => {
        const episodeId =
          typeof params["episodeId"] === "number" && Number.isFinite(params["episodeId"])
            ? Math.trunc(params["episodeId"])
            : undefined;
        const delayMs =
          typeof params["delayMs"] === "number" && Number.isFinite(params["delayMs"])
            ? params["delayMs"]
            : undefined;
        return (
          deps.getInitiative()?.recordQuickDismiss({
            ...(episodeId !== undefined ? { episodeId } : {}),
            ...(delayMs !== undefined ? { delayMs } : {}),
          }) ?? null
        );
      },
      "initiative.recordUndoReaction": (params) => {
        const episodeId =
          typeof params["episodeId"] === "number" && Number.isFinite(params["episodeId"])
            ? Math.trunc(params["episodeId"])
            : undefined;
        const delayMs =
          typeof params["delayMs"] === "number" && Number.isFinite(params["delayMs"])
            ? params["delayMs"]
            : undefined;
        return (
          deps.getInitiative()?.recordUndoReaction({
            ...(episodeId !== undefined ? { episodeId } : {}),
            ...(delayMs !== undefined ? { delayMs } : {}),
          }) ?? null
        );
      },
      "initiative.recordReplyReaction": (params) => {
        const episodeId =
          typeof params["episodeId"] === "number" && Number.isFinite(params["episodeId"])
            ? Math.trunc(params["episodeId"])
            : undefined;
        const delayMs =
          typeof params["delayMs"] === "number" && Number.isFinite(params["delayMs"])
            ? params["delayMs"]
            : undefined;
        return (
          deps.getInitiative()?.recordReplyReaction({
            ...(episodeId !== undefined ? { episodeId } : {}),
            ...(delayMs !== undefined ? { delayMs } : {}),
          }) ?? null
        );
      },
      "workshop.installAnpack": async (params) => {
        const sourceDir = typeof params["sourceDir"] === "string" ? params["sourceDir"].trim() : "";
        const rawSourceKind = params["sourceKind"];
        const sourceKind: "catalog" | "community" =
          rawSourceKind === "catalog" ? "catalog" : "community";
        const trustedPublicKeysPem = Array.isArray(params["trustedPublicKeysPem"])
          ? params["trustedPublicKeysPem"].filter(
              (k): k is string => typeof k === "string" && k.trim().length > 0,
            )
          : undefined;
        return installCommunityAnpack({
          sourceDir,
          installRootDir: join(deps.getWorkspaceDir(), ".agents", "workshop-packs"),
          sourceKind,
          ...(trustedPublicKeysPem ? { trustedPublicKeysPem } : {}),
        });
      },
    };
  }

  return {
    handleProactiveEmission,
    diagnoseUnrealRedBuild,
    noticeRoutines,
    morningBriefing,
    buildPresenceSnapshot,
    buildRpcHandlers,
  };
}
