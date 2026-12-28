import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentQueueManager } from "../../core/agentQueue.ts";
import type { Agenda } from "../../core/agenda.ts";
import { briefingLines } from "../../core/agendaTools.ts";
import { historyBefore, type ConversationArchive } from "../../core/archive.ts";
import type { Brain } from "../../core/brain.ts";
import type { CharacterStateMachine } from "../../core/characterState.ts";
import type { ConfigStore } from "../../core/config.ts";
import { readDeckLog } from "../../core/deckLog.ts";
import type {
  DailyRitualsConfig,
  DailyRitualsManager,
  ScrapbookEntryKind,
} from "../../core/dailyRituals.ts";
import type { LocalEngine } from "../../core/engine.ts";
import {
  createOmniAudioEnvelope,
  isOmniAudioCapableModel,
} from "../../core/llamaServerBackend.ts";
import {
  buildAudioTaintContext,
  evaluateOmniAudioModelSelection,
  OMNI_AUDIO_MAX_BYTES,
  withLiveUtteranceOmniEar,
  type OmniAudioFormat,
} from "../../core/omniAudioInput.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { HandoffContinuityManager } from "../../core/handoffContinuity.ts";
import { probeLocalHardware } from "../../core/hardwareTuner.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { Learned } from "../../core/learner.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import type { MissionControl } from "../../core/missions.ts";
import type { EffectiveInferenceLocality } from "../../core/openaiBackend.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import { deckLogFile } from "../../core/paths.ts";
import { plainBriefing, type BriefingFacts } from "../../core/plainBriefing.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";
import type { ProactiveEmission, ProactiveTuningEngine } from "../../core/proactiveTuning.ts";
import type { Reach } from "../../core/reach.ts";
import type { ReminderStore } from "../../core/reminders.ts";
import type { ResearchDesk } from "../../core/research.ts";
import { describeRoutine, type RoutineWatch } from "../../core/routines.ts";
import type { BootStartStatus } from "../../core/safeMode.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type { SharedAttention } from "../../core/sharedAttention.ts";
import type { SpatialContextBinder } from "../../core/spatialBinding.ts";
import { describeShipStatus, findAlerts, readShipStatus } from "../../core/status.ts";
import type { Stories } from "../../core/storyOffers.ts";
import {
  createProductionTalkerReasonerExecutor,
  evaluateTalkerReasonerEligibility,
  TalkerReasonerOrchestrator,
  type TalkerReasonerEligibilityOptions,
} from "../../core/talkerReasoner.ts";
import {
  diagnoseRedBuild,
  type DiagnoseRedBuildContext,
  type UnrealBuildWatcher,
  type UnrealRedBuildDiagnosis,
} from "../../core/unrealBuildWatch.ts";
import {
  selectStreamingTtsTier,
  STREAMING_TTS_PROFILES,
  type StreamingTtsProfileId,
} from "../../core/voice/expressiveGpuTts.ts";
import {
  SPECULATIVE_PREFETCH_ALLOWED_KINDS,
  StreamingVoiceCascade,
} from "../../core/voice/streamingVoiceCascade.ts";
import { installCommunityAnpack } from "../../core/workshopPack.ts";
import type { ConversationsForgotten } from "../../shared/ipc.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";
import { createSightCoworkHandlers } from "./sightCoworkHandlers.ts";
import type { RealtimeReflexController } from "./realtimeReflexHandlers.ts";
import { createStoriesCalls, storiesHandlers } from "./storiesHandlers.ts";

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
  getRealtimeReflex?: () => RealtimeReflexController | null;
  getSafeModeBoot: () => BootStartStatus;
  getEffectiveInferenceLocality: () => EffectiveInferenceLocality;
  getEpisodicGraph: () => EpisodicGraph | null;
  getOpenLoops: () => OpenLoopTracker | null;
  getDailyRituals: () => DailyRitualsManager | null;
  /** Forget today / the last hour drop his practice attempts from that time (never the lessons). */
  getLessons?: () => LessonsStore | null;
  /** ...and keep a practice still open from writing its attempt when it ends. */
  getPracticeRuns?: () => PracticeRuns | null;
  /** The saved stories and their offers (C1): read at each call, never kept. */
  getStories?: () => Stories | null;
  getIpcServer: () => DaemonIpcServer | null;
  forgetPastExchanges: () => Promise<ConversationsForgotten>;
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
  // Strictly lazy H1.4b / H2.3a holders (zero boot timers / model loads on default boot).
  let voiceCascade: StreamingVoiceCascade | null = null;
  let talkerReasoner: TalkerReasonerOrchestrator | null = null;
  const storyCalls = createStoriesCalls(() => deps.getStories?.() ?? null);

  const isDaemonLocked = (): boolean =>
    deps.getMissions()?.getEffectiveSafetyState().locked === true;

  const syncVoiceKillSwitches = (): { handsOff: boolean; locked: boolean } => {
    const handsOff = deps.config.value.handsOff === true;
    const locked = isDaemonLocked();
    if (voiceCascade) {
      voiceCascade.setHandsOff(handsOff);
      voiceCascade.setLocked(locked);
    }
    if (talkerReasoner) {
      talkerReasoner.setHandsOff(handsOff);
      talkerReasoner.setLocked(locked);
    }
    return { handsOff, locked };
  };

  const resolveDaemonVramGbCap = (): number | null => {
    const profile = deps.config.value.hardware.vramBudgetProfile;
    switch (profile) {
      case "8gb":
        return 8;
      case "12gb":
        return 12;
      case "16gb":
        return 16;
      case "24gb":
        return 24;
      case "32gb":
        return 32;
      case "enterprise":
        return 64;
      case "auto":
      default:
        return null;
    }
  };

  let cachedDetectedLocalVramGb: number | null | undefined;
  let pendingDetectedLocalVramProbe: Promise<number | null> | null = null;

  const resolveDetectedLocalVramGb = async (): Promise<number | null> => {
    if (cachedDetectedLocalVramGb !== undefined) return cachedDetectedLocalVramGb;
    if (!pendingDetectedLocalVramProbe) {
      pendingDetectedLocalVramProbe = probeLocalHardware({ measureBandwidth: false })
        .then((hw) => {
          const gb =
            hw.totalVramBytes > 0 ? Number((hw.totalVramBytes / 1024 ** 3).toFixed(1)) : 0;
          cachedDetectedLocalVramGb = gb;
          return gb;
        })
        .catch(() => {
          cachedDetectedLocalVramGb = null;
          return null;
        })
        .finally(() => {
          pendingDetectedLocalVramProbe = null;
        });
    }
    return pendingDetectedLocalVramProbe;
  };

  const ensureVoiceCascade = (): StreamingVoiceCascade => {
    if (!voiceCascade) {
      voiceCascade = new StreamingVoiceCascade({
        moonshine: {
          decodeWindow: async () => "",
        },
        prefetcher: {
          executors: {
            active_window_context: async () => deps.getSharedAttention()?.getState().current ?? null,
            calendar_read: async () => {
              const agenda = deps.getAgenda();
              if (!agenda) return [];
              const now = new Date();
              const end = deps.briefingDayEnd
                ? deps.briefingDayEnd(now)
                : now.getTime() + 24 * 60 * 60 * 1000;
              return agenda.between(now, new Date(end)).catch(() => []);
            },
            build_status_read: async () => ({
              watchedProjects: [...deps.unrealBuildWatchers.keys()],
              sharedAttention: deps.getSharedAttention()?.getState().current ?? null,
            }),
            memory_recall: async ({ query }) =>
              deps.getEpisodicGraph()?.queryEpisodes({ query, limit: 4 }) ?? [],
          },
        },
        language: deps.config.value.language,
      });
    }
    syncVoiceKillSwitches();
    return voiceCascade;
  };

  const parseTalkerReasonerEligibility = (
    params: Record<string, unknown>,
  ): { options: TalkerReasonerEligibilityOptions; callerSpecifiedVram: boolean } => {
    const rawTransport = params["transport"];
    const transport: TalkerReasonerEligibilityOptions["transport"] =
      rawTransport === "byo-pinned-mtls-lan" || rawTransport === "cloud"
        ? rawTransport
        : "local";
    const rawTier = params["vramTier"];
    const vramTier =
      rawTier === "8gb" ||
      rawTier === "12gb" ||
      rawTier === "16gb" ||
      rawTier === "24gb" ||
      rawTier === "32gb" ||
      rawTier === "enterprise"
        ? rawTier
        : undefined;
    const hasTotalVram =
      typeof params["totalVramGb"] === "number" && Number.isFinite(params["totalVramGb"]);
    const hasVramGb =
      typeof params["vramGb"] === "number" && Number.isFinite(params["vramGb"]);
    const callerSpecifiedVram = hasTotalVram || hasVramGb;
    const rawVram = hasTotalVram
      ? (params["totalVramGb"] as number)
      : hasVramGb
        ? (params["vramGb"] as number)
        : 0;
    return {
      callerSpecifiedVram,
      options: {
        userOptIn: params["userOptIn"] === true,
        totalVramGb: rawVram,
        ...(vramTier ? { vramTier } : {}),
        transport,
        pinnedMtlsVerified: params["pinnedMtlsVerified"] === true,
        ...(typeof params["talkerModelId"] === "string"
          ? { talkerModelId: params["talkerModelId"] }
          : {}),
        ...(typeof params["reasonerModelId"] === "string"
          ? { reasonerModelId: params["reasonerModelId"] }
          : {}),
        requestTalkerAudioTokens: params["requestTalkerAudioTokens"] === true,
        handsOff: deps.config.value.handsOff || params["handsOff"] === true,
      },
    };
  };

  const resolveEffectiveTalkerEligibility = async (
    params: Record<string, unknown>,
    handsOff: boolean,
    locked: boolean,
  ): Promise<TalkerReasonerEligibilityOptions> => {
    const { options: parsed, callerSpecifiedVram } = parseTalkerReasonerEligibility(params);
    const vramCap = resolveDaemonVramGbCap();
    let effectiveTotalVramGb = parsed.totalVramGb;
    if (parsed.transport === "local") {
      if (callerSpecifiedVram) {
        effectiveTotalVramGb =
          vramCap !== null ? Math.min(vramCap, parsed.totalVramGb) : parsed.totalVramGb;
      } else {
        effectiveTotalVramGb =
          vramCap !== null ? vramCap : ((await resolveDetectedLocalVramGb()) ?? 0);
      }
    }
    return {
      ...parsed,
      totalVramGb: effectiveTotalVramGb,
      handsOff: handsOff || locked || parsed.handsOff === true,
    };
  };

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
      } else if (diagnosis.status === "green" && !diagnosis.allClearSuppressed) {
        // With another target still broken the build watch marks the task failed, and nothing here
        // may call the project's build done: a verified outcome is never taken back.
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
      plain: `On ${routine.days} different days, around ${routine.usualTime}, you asked me to: "${routine.title.replace(/\s+/gu, " ")}". Shall I save it as a skill you can start with one click, or remind you at that time?`,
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
      readDeckLog(deckLogFile(deps.getWorkspaceDir())).catch(() => ""),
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
    const facts: BriefingFacts = {
      now,
      address: deps.config.value.character.userAddress,
      status,
      alerts: findAlerts(status),
      updates,
      reminders: dueToday,
      agenda: onToday,
      log: lastEntries,
    };
    const outsideText = lastEntries.length > 0 || agendaToday !== "";
    const raised = initiative?.raise({
      kind: "briefing",
      requested: false,
      outsideText,
      text: parts.join("\n\n"),
      plain: plainBriefing(facts),
      ...(outsideText
        ? { known: plainBriefing({ ...facts, agenda: { items: [], unread: [] }, log: [] }) }
        : {}),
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
        const before = historyBefore(params["before"]);
        return {
          exchanges: archive.latest(limit, before).map(({ at, said, reply }) => ({ at, said, reply })),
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
        try {
          return { ok: true, ...(await deps.forgetPastExchanges()) };
        } finally {
          // Also when a file still in use is named: what a window shows is forgotten either way.
          deps.getIpcServer()?.broadcastEvent("chat:forgotten", {});
        }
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
        // Lessons are not rituals: whatever `includeRituals` says and with or without the
        // graph, today's practice attempts go first, before any step that can throw (D-9).
        const now = new Date();
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        deps.getPracticeRuns?.()?.forgetOpenRunSince(midnight);
        await deps.getLessons?.()?.forgetLessonAttemptsSince(midnight).catch(() => undefined);
        const episodicGraph = deps.getEpisodicGraph();
        const res = episodicGraph
          ? episodicGraph.forgetToday()
          : { deletedCount: 0, deletedIds: [], sinceIso: "" };
        if (params["includeRituals"] === true && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.getOpenLoops()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.getDailyRituals()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            await storyCalls.forgetSince(sinceMs).catch(() => undefined);
          }
        }
        return res;
      },
      "episodic.forgetLastHour": async (params) => {
        // As in Forget today: the last hour's practice attempts go first, whatever else does.
        const hourAgo = Date.now() - 60 * 60_000;
        deps.getPracticeRuns?.()?.forgetOpenRunSince(hourAgo);
        await deps.getLessons?.()?.forgetLessonAttemptsSince(hourAgo).catch(() => undefined);
        const episodicGraph = deps.getEpisodicGraph();
        const res = episodicGraph
          ? episodicGraph.forgetLastHour()
          : { deletedCount: 0, deletedIds: [], sinceIso: "" };
        if (params["includeRituals"] === true && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.getOpenLoops()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.getDailyRituals()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            await storyCalls.forgetSince(sinceMs).catch(() => undefined);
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
        // First, so a scrapbook that fails to clear never keeps the stories.
        await storyCalls.clear().catch(() => undefined);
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
      "voice.cascade.status": () => {
        const { handsOff, locked } = syncVoiceKillSwitches();
        return {
          initialized: voiceCascade !== null,
          handsOff,
          locked,
          defaultTtsTier: selectStreamingTtsTier({ handsOff: handsOff || locked }),
          availableTtsProfiles: Object.values(STREAMING_TTS_PROFILES),
          allowedSpeculativePrefetchKinds: [...SPECULATIVE_PREFETCH_ALLOWED_KINDS],
          cascade: voiceCascade ? voiceCascade.getStatus() : null,
        };
      },
      "voice.cascade.selectTtsTier": (params) => {
        const rawProfile = params["requestedProfile"];
        const requestedProfile: StreamingTtsProfileId =
          rawProfile === "qwen3-tts-0.6b" || rawProfile === "chatterbox-turbo"
            ? rawProfile
            : "kokoro-82m";
        const handsOff = deps.config.value.handsOff || params["handsOff"] === true;
        const selection = selectStreamingTtsTier({
          requestedProfile,
          userOptIn: params["userOptIn"] === true,
          totalVramGb:
            typeof params["totalVramGb"] === "number" && Number.isFinite(params["totalVramGb"])
              ? params["totalVramGb"]
              : 0,
          freeVramGb:
            typeof params["freeVramGb"] === "number" && Number.isFinite(params["freeVramGb"])
              ? params["freeVramGb"]
              : null,
          coResidentBrainParamsB:
            typeof params["coResidentBrainParamsB"] === "number" &&
            Number.isFinite(params["coResidentBrainParamsB"])
              ? params["coResidentBrainParamsB"]
              : undefined,
          transport: params["transport"] === "lan-pinned" ? "lan-pinned" : "local",
          lanPinnedVerified: params["lanPinnedVerified"] === true,
          gameModeActive: params["gameModeActive"] === true,
          handsOff,
          offline: params["offline"] === true,
        });
        if (params["applyToCascade"] === true) {
          const cascade = ensureVoiceCascade();
          cascade.updateTtsTierOptions({
            requestedProfile,
            userOptIn: params["userOptIn"] === true,
            totalVramGb:
              typeof params["totalVramGb"] === "number" ? params["totalVramGb"] : 0,
            freeVramGb:
              typeof params["freeVramGb"] === "number" ? params["freeVramGb"] : null,
            coResidentBrainParamsB:
              typeof params["coResidentBrainParamsB"] === "number"
                ? params["coResidentBrainParamsB"]
                : undefined,
            transport: params["transport"] === "lan-pinned" ? "lan-pinned" : "local",
            lanPinnedVerified: params["lanPinnedVerified"] === true,
            gameModeActive: params["gameModeActive"] === true,
            handsOff,
            offline: params["offline"] === true,
          });
        }
        return selection;
      },
      "voice.omni.evaluate": (params) => {
        const modelId = typeof params["modelId"] === "string" ? params["modelId"] : "";
        const rawTier = params["vramTier"];
        const vramTier =
          rawTier === "8gb" ||
          rawTier === "12gb" ||
          rawTier === "16gb" ||
          rawTier === "24gb" ||
          rawTier === "32gb" ||
          rawTier === "enterprise"
            ? rawTier
            : undefined;
        return evaluateOmniAudioModelSelection({
          modelId,
          totalVramGb:
            typeof params["totalVramGb"] === "number" && Number.isFinite(params["totalVramGb"])
              ? params["totalVramGb"]
              : 0,
          userOptIn: params["userOptIn"] === true,
          coLoadedBrainActive: params["coLoadedBrainActive"] === true,
          activeBrainParamsB:
            typeof params["activeBrainParamsB"] === "number"
              ? params["activeBrainParamsB"]
              : undefined,
          hostRamGb: typeof params["hostRamGb"] === "number" ? params["hostRamGb"] : undefined,
          nCpuMoe: typeof params["nCpuMoe"] === "number" ? params["nCpuMoe"] : undefined,
          coLoadGpuTts: params["coLoadGpuTts"] === true,
          gpuTtsModelId:
            typeof params["gpuTtsModelId"] === "string" ? params["gpuTtsModelId"] : undefined,
          talkerAudioTokenMode: params["talkerAudioTokenMode"] === true,
          endpointUrl:
            typeof params["endpointUrl"] === "string" ? params["endpointUrl"] : undefined,
          pinnedCertSha256:
            typeof params["pinnedCertSha256"] === "string"
              ? params["pinnedCertSha256"]
              : undefined,
          mtlsClientCertConfigured: params["mtlsClientCertConfigured"] === true,
          ...(vramTier ? { vramTier } : {}),
          servedModelId:
            typeof params["servedModelId"] === "string" ? params["servedModelId"] : undefined,
        });
      },
      "voice.omni.ingestClip": async (params) => {
        const { handsOff, locked } = syncVoiceKillSwitches();
        const audioBase64 = typeof params["audioBase64"] === "string" ? params["audioBase64"].trim() : "";
        const maxBase64Chars = Math.ceil((OMNI_AUDIO_MAX_BYTES * 4) / 3) + 64;
        if (!audioBase64 || audioBase64.length > maxBase64Chars) {
          return {
            ok: false,
            code: "validation-failed",
            reason: !audioBase64
              ? 'voice.omni.ingestClip requires non-empty "audioBase64".'
              : `voice.omni.ingestClip payload exceeds ${OMNI_AUDIO_MAX_BYTES} byte cap.`,
            scrubbed: true,
          };
        }
        const rawFormat = params["format"];
        const format: OmniAudioFormat =
          rawFormat === "pcm16le" || rawFormat === "opus" ? rawFormat : "wav";
        const decodedBytes = Buffer.from(audioBase64, "base64");

        // Fail closed on daemon vault lock BEFORE trusting any caller parameters (scrubbing buffer!)
        if (locked) {
          decodedBytes.fill(0);
          return {
            ok: false,
            code: "hands-off-active",
            reason: "Refused live utterance Omni Ear routing while daemon vault/screen lock is active.",
            scrubbed: true,
          };
        }

        // Gate opt-in, model selection, VRAM ceiling, and co-loaded brain strictly on daemon-owned
        // config & runtime state — NEVER let untrusted RPC params spoof opt-in or GPU VRAM!
        const managedCfg = deps.config.value.inference.managedLlamaServer;
        const configuredModel = (managedCfg?.modelId || managedCfg?.modelPath || "").trim();
        const voiceOmniFlag =
          (deps.config.value.voice as unknown as Record<string, unknown>)["omniAudioEar"] === true;
        const daemonOmniOptedIn =
          voiceOmniFlag ||
          (managedCfg?.enabled === true &&
            configuredModel.length > 0 &&
            isOmniAudioCapableModel(null, configuredModel));

        const requestedModel =
          typeof params["modelId"] === "string" && params["modelId"].trim()
            ? params["modelId"].trim()
            : configuredModel || "gemma-4-e4b-omni";

        const vramCap = resolveDaemonVramGbCap();
        const callerVram =
          typeof params["totalVramGb"] === "number" && Number.isFinite(params["totalVramGb"])
            ? params["totalVramGb"]
            : 0;
        const effectiveVramGb =
          vramCap !== null ? Math.min(vramCap, callerVram > 0 ? callerVram : vramCap) : callerVram;

        const engineLoaded = deps.getEngine()?.isLoaded() === true;
        const effectiveCoLoadedBrain = engineLoaded || params["coLoadedBrainActive"] === true;

        const result = await withLiveUtteranceOmniEar(
          {
            modelId: requestedModel,
            totalVramGb: effectiveVramGb,
            // Caller cannot escalate opt-in when daemon-owned omni config is off!
            userOptIn: daemonOmniOptedIn,
            handsOff: handsOff || locked,
            coLoadedBrainActive: effectiveCoLoadedBrain,
            activeBrainParamsB:
              typeof params["activeBrainParamsB"] === "number"
                ? params["activeBrainParamsB"]
                : undefined,
            hostRamGb: typeof params["hostRamGb"] === "number" ? params["hostRamGb"] : undefined,
            nCpuMoe:
              managedCfg?.cpuMoeLayers ??
              (typeof params["nCpuMoe"] === "number" ? params["nCpuMoe"] : undefined),
            coLoadGpuTts: params["coLoadGpuTts"] === true,
            gpuTtsModelId:
              typeof params["gpuTtsModelId"] === "string" ? params["gpuTtsModelId"] : undefined,
            talkerAudioTokenMode: params["talkerAudioTokenMode"] === true,
            bytes: decodedBytes,
            format,
            sampleRate: typeof params["sampleRate"] === "number" ? params["sampleRate"] : undefined,
            channels: params["channels"] === 2 ? 2 : params["channels"] === 1 ? 1 : undefined,
            durationSec:
              typeof params["durationSec"] === "number" ? params["durationSec"] : undefined,
            transcript:
              typeof params["transcript"] === "string" ? params["transcript"] : undefined,
            language: typeof params["language"] === "string" ? params["language"] : undefined,
            source: "omni-audio-input",
            scrubInputOnFinish: true,
          },
          ({ payload, quarantinedTurn }) => {
            const brain = deps.getBrain();
            if (!brain) {
              return {
                dispatchedToBrain: false,
                reason: "Brain is not initialized on this daemon instance.",
              };
            }
            const envelope =
              payload.format === "wav"
                ? createOmniAudioEnvelope(payload.data, { source: "mic-ptt" })
                : null;
            const accepted = brain.send(quarantinedTurn.content, {
              spoken: true,
              ...(envelope ? { omniAudio: envelope } : {}),
              audioTaint: true,
            });
            if (!accepted && envelope) {
              envelope.payload?.scrub();
              envelope.pcm16kWavBase64 = "";
            }
            return {
              dispatchedToBrain: accepted,
              reason: accepted
                ? "Forwarded quarantined taint-guarded omni audio clip to Brain."
                : "Brain queue did not accept the omni audio turn.",
            };
          },
        );
        if (!result.ok) {
          return {
            ok: false,
            code: result.code,
            reason: withoutSecrets(result.reason),
            scrubbed: true,
          };
        }
        return {
          ok: true,
          modelId: result.evaluation.profile?.id ?? requestedModel,
          durationSec: result.durationSec,
          byteLength: result.byteLength,
          taint: result.taint,
          scrubbed: true,
          dispatchedToBrain: result.result.dispatchedToBrain,
          reason: withoutSecrets(result.result.reason),
        };
      },
      "voice.talkerReasoner.status": async (params) => {
        const { handsOff, locked } = syncVoiceKillSwitches();
        const eligibilityOpts = await resolveEffectiveTalkerEligibility(params, handsOff, locked);
        const eligibility = evaluateTalkerReasonerEligibility(eligibilityOpts);
        return {
          eligibility,
          handsOff,
          locked,
          orchestrator: talkerReasoner ? talkerReasoner.getStatus() : null,
        };
      },
      "voice.talkerReasoner.delegate": async (params) => {
        const { handsOff, locked } = syncVoiceKillSwitches();
        const eligibilityOpts = await resolveEffectiveTalkerEligibility(params, handsOff, locked);
        const eligibility = evaluateTalkerReasonerEligibility(eligibilityOpts);
        if (!eligibility.allowed) {
          return {
            executed: false,
            outcome: "blocked" as const,
            blockedBy: "ineligible" as const,
            reason: withoutSecrets(eligibility.reason),
            eligibility,
          };
        }
        const toolName = typeof params["toolName"] === "string" ? params["toolName"].trim() : "";
        if (!toolName) {
          return {
            executed: false,
            outcome: "blocked" as const,
            blockedBy: "token" as const,
            reason: 'voice.talkerReasoner.delegate requires non-empty "toolName".',
          };
        }
        const turnId =
          typeof params["turnId"] === "string" && params["turnId"].trim()
            ? params["turnId"].trim().slice(0, 64)
            : `rpc-turn-${Date.now()}`;
        const sessionId =
          typeof params["sessionId"] === "string" && params["sessionId"].trim()
            ? params["sessionId"].trim().slice(0, 64)
            : "daemon-rpc";
        const toolInput = params["input"] ?? {};

        if (!talkerReasoner) {
          talkerReasoner = new TalkerReasonerOrchestrator({
            eligibility: eligibilityOpts,
            executor: createProductionTalkerReasonerExecutor({
              getWorkspaceDir: () => deps.getWorkspaceDir(),
              handlers: {
                calendar_read: async () => {
                  const agenda = deps.getAgenda();
                  if (!agenda) return { count: 0, lines: "", summary: "No calendar connected." };
                  const now = new Date();
                  const end = new Date(now.getTime() + 24 * 60 * 60 * 1000);
                  const found = await agenda.between(now, end);
                  return {
                    count: found.items.length,
                    lines: briefingLines(found, now),
                    summary: `Read ${found.items.length} calendar event(s) for the next 24h.`,
                  };
                },
                memory_search: (inputRec) => {
                  const graph = deps.getEpisodicGraph();
                  const query = typeof inputRec["query"] === "string" ? inputRec["query"] : "";
                  if (!graph) return { episodes: [], summary: "Episodic memory store unavailable." };
                  const episodes = graph.queryEpisodes({ query, limit: 8 }).map((ep) => ({
                    id: ep.id,
                    summary: withoutSecrets(ep.summary),
                  }));
                  return {
                    count: episodes.length,
                    episodes,
                    summary: `Found ${episodes.length} episodic memory match(es).`,
                  };
                },
                episodic_search: (inputRec) => {
                  const graph = deps.getEpisodicGraph();
                  const query = typeof inputRec["query"] === "string" ? inputRec["query"] : "";
                  if (!graph) return { episodes: [], summary: "Episodic memory store unavailable." };
                  const episodes = graph.queryEpisodes({ query, limit: 8 }).map((ep) => ({
                    id: ep.id,
                    summary: withoutSecrets(ep.summary),
                  }));
                  return {
                    count: episodes.length,
                    episodes,
                    summary: `Found ${episodes.length} episodic memory match(es).`,
                  };
                },
                build_status_read: () => {
                  const watchers = [...deps.unrealBuildWatchers.entries()].map(([root, watcher]) => ({
                    root,
                    active: watcher.active,
                    project: watcher.projectInfo.projectName,
                  }));
                  return {
                    watchers,
                    summary: `Checked ${watchers.length} active build watcher(s).`,
                  };
                },
                active_window_context: () => {
                  const current = deps.getSharedAttention()?.getState().current ?? null;
                  return {
                    active: current
                      ? { app: current.app, kind: current.kind }
                      : null,
                    summary: current ? `Active window app: ${current.app}.` : "No active window context.",
                  };
                },
              },
            }),
          });
        } else {
          talkerReasoner.updateEligibility(eligibilityOpts);
        }
        talkerReasoner.setHandsOff(handsOff);
        talkerReasoner.setLocked(locked);
        const audioTaint =
          params["audioTaint"] === true ? buildAudioTaintContext("omni-audio-input") : null;
        talkerReasoner.beginTurn({ turnId });
        const token = talkerReasoner.issueDelegationToken({
          turnId,
          sessionId,
          toolName,
          input: toolInput,
          audioTaint,
        });
        const outcome = await talkerReasoner.executeDelegatedTool({
          turnId,
          sessionId,
          token,
          toolName,
          input: toolInput,
          audioTaint,
          stepUpApproved: params["stepUpApproved"] === true,
          isPrivileged: params["isPrivileged"] === true,
        });
        return {
          ...outcome,
          reason: withoutSecrets(outcome.reason),
          eligibility,
        };
      },
      ...createSightCoworkHandlers({
        config: deps.config,
        getReach: deps.getReach,
        getEngine: deps.getEngine,
        getSharedAttention: deps.getSharedAttention,
        ...(deps.getRealtimeReflex ? { getRealtimeReflex: deps.getRealtimeReflex } : {}),
        isLocked: isDaemonLocked,
      }),
      ...storiesHandlers(storyCalls),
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
