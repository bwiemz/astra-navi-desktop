/**
 * The daemon's self-repair host: one supervisor over her MCP servers, her brain and the daemon's
 * own voice and hearing; the repair journal's only writer (desktop records arrive by
 * `repair.record`); and where every report is routed.
 *
 * It runs only when the daemon is built with `selfRepair` (R5): the app and the CLI's serving
 * daemon pass it, nothing else does. `selfRepair.enabled` and `selfRepair.maxAttempts` in her
 * settings are read live.
 *
 * Only fixed wording reaches her: the aside, the Initiative `text` and `plain`, the self-check
 * line and the caution on a turn her broken brain failed come from `report.ts`'s templates. The
 * detailed report, which carries what a failing part said, goes only to the desktop notification,
 * the phone, the card and the CLI.
 *
 * Part 3's code fixes run on the same switch, wired in `selfRepairCodeFix.ts`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AttentionState } from "../core/attention.ts";
import type { ConfigStore } from "../core/config.ts";
import type { CustomBrainListResult } from "../core/customBrainModel.ts";
import type { LocalEngine } from "../core/engine.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { Initiative } from "../core/initiative.ts";
import type { MissionSafetyState } from "../core/missions.ts";
import type { ProviderCompletionRequest } from "../core/providers/types.ts";
import { createRealClock, type RepairClock } from "../core/selfRepair/clock.ts";
import { EngineHoldStore } from "../core/selfRepair/engineHold.ts";
import {
  parseJournalRecord,
  parseSignature,
  RepairJournal,
  type JournalRecord,
  type RepairJob,
} from "../core/selfRepair/journal.ts";
import {
  chatPart,
  distinctLabels,
  type RepairChatControl,
  type RepairChatOutcome,
  type RepairChatPart,
} from "../core/selfRepair/chatControl.ts";
import type { McpNameLookup, TargetId } from "../core/selfRepair/labels.ts";
import {
  codeFixAside,
  fixedAside,
  jobLabel,
  jobPhrase,
  plainReport,
  plainSummary,
  routeReport,
  selfCheckLine,
  spokenReport,
  targetOf,
  totalTries,
} from "../core/selfRepair/report.ts";
import type { ServerFingerprint } from "../core/selfRepair/serverFingerprint.ts";
import type { ErrorClass, FailureSignature } from "../core/selfRepair/signature.ts";
import {
  RepairSupervisor,
  TOO_SLOW_NOTE,
  WORKS_NOW_NOTE,
  type RepairHint,
  type RepairHintSink,
  type RepairJournalLike,
} from "../core/selfRepair/supervisor.ts";
import {
  brainTarget,
  type EngineHoldLike,
  type EngineLike,
  type ManagedServerLike,
} from "../core/selfRepair/targets/brain.ts";
import { syncMcpTargets, type McpHubLike } from "../core/selfRepair/targets/mcp.ts";
import { hearingTarget, voiceTarget } from "../core/selfRepair/targets/voiceAndHearing.ts";
import type { RepairChangedEvent, RepairTargetKind } from "../shared/repairEvents.ts";
import { phoneReachable, type PhoneReach } from "./handlers/watchSupervisorHandlers.ts";
import type { VoiceAudioController } from "./handlers/voiceAudioHandlers.ts";
import type { SubsystemLifecycleHooks } from "./runtime.ts";
import { createCodeFixHost, type CodeFixSeams } from "./selfRepairCodeFix.ts";

const SUBSYSTEM = "self-repair";
const JOURNAL_FILE = "repairs.jsonl";
/** Part 3's own log of her code-fix jobs, sealed like the repair log. */
const CODE_FIX_JOURNAL_FILE = "codeFixes.jsonl";
/** G23's engine hold, kept sealed beside the journal (it holds the server binary's path). */
const ENGINE_HOLD_FILE = "repair-engine-hold.json";
/** Q3: the one line a start that holds again leaves, in the daemon's log only. */
const STILL_HELD_LINE =
  "[self-repair] still on her built-in engine: her brain's server has not changed since it would not start.";
const NO_SERVER_TO_HOLD = "Her daemon cannot move her replies to her built-in engine.";
const POLL_MS = 60_000;
/** How often the parts are matched to his settings again (an MCP server added, say). */
const RECONCILE_MS = 60_000;
const KEPT_JOBS = 500;
/** A part whose newest job runs, or gave up or was stopped this recently, counts as broken. */
const STILL_BROKEN_MS = 6 * 3_600_000;
const BRAIN_KEYS: readonly string[] = ["brain"];
const VOICE_KEYS: readonly string[] = ["voice:daemon", "voice:desktop"];
const DAEMON_KEYS: readonly string[] = ["brain", "voice:daemon", "hearing:daemon"];
/** A job id the desktop may write: a UUID or the like, never holding the journal's key separator. */
const DESKTOP_JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The check of a managed llama-server: a short prompt, and any reply at all. */
const MANAGED_CHECK: Omit<ProviderCompletionRequest, "signal"> = {
  taskId: "self-repair-check",
  systemPrompt: "Answer with one word.",
  messages: [{ role: "user", content: "Say OK." }],
  dataClassification: "local-only",
  maxTokens: 8,
  temperature: 0,
};

/** Her in-process engine, as the brain target and the host use it. */
export type EngineForRepair = EngineLike & Pick<LocalEngine, "endRepairOverride">;

/** The managed llama-server, as far as its repair reads it. */
export type ManagedServerForRepair = {
  stop(): Promise<void>;
  ensureStarted(): Promise<unknown>;
  complete(req: ProviderCompletionRequest): Promise<{ text: string }>;
};

/** What the host reads from the daemon. `AstraDaemon` is one; a test passes a small fake. */
export interface SelfRepairDaemon {
  registerSubsystem(name: string, hooks: SubsystemLifecycleHooks): void;
  getDataDir(): string;
  getConfigStore(): ConfigStore;
  getEncryptedStore(): EncryptedStore | null;
  getMcpHub(): McpHubLike | null;
  getEngine(): EngineForRepair | null;
  getManagedLlamaServer(): ManagedServerForRepair | null;
  /**
   * G23: sends her replies to the built-in engine in place of the managed server (true), stopping
   * the server first so one model is on the card, or back to the server (false). Left out (with
   * `managedServerBinary`), her built-in engine never stands in.
   */
  setBuiltInEngineHold?(held: boolean): Promise<void>;
  /** The server binary the managed server would run now, or null: for the hold, never shown. */
  managedServerBinary?(): string | null;
  getBrain(): {
    isTurnActive(): boolean;
    /** 8B-1: her brain holds its work while he talks over her, until his words are known. */
    isHeldForWords(): boolean;
    setRepairHints(sink: RepairHintSink | null): void;
  } | null;
  getGameWatch(): { current(): { game: string } | null } | null;
  getSafeModeStatus(): { safeMode: boolean };
  getInitiative(): Pick<Initiative, "raise" | "holding"> | null;
  getReach():
    | (PhoneReach & {
        recordAlert(alert: { title: string; body: string; kind?: "order" }): unknown;
      })
    | null;
  getAttentionArbiter(): { currentState(): AttentionState | null } | null;
  getIpcServer(): {
    broadcastEvent(event: string, params: unknown): void;
    /** A desktop app is attached: only it advertises reverse RPC (`AttachedDaemonClient`). */
    hasReverseRpcClient(): boolean;
  } | null;
  /** Part 3: her scratch folder. Left out (or not yet made), her code fixes are not built. */
  getScratchDir?(): string;
  /** Part 3: the PC's safety state, which his Apply, Undo and build are checked against. */
  getMissions?(): {
    getEffectiveSafetyState(parentMissionId?: string): MissionSafetyState;
  } | null;
  /** Part 3: memory dreaming, which goes first while he is away (`lastCheckedAt` is ISO). */
  getDreamingStatus?(): { enabled: boolean; running: boolean; lastCheckedAt: string | null };
  /** Part 3: his own brains on disk, which may write her code fixes too. */
  getCustomBrainManager?(): { list(): CustomBrainListResult } | null;
}

export interface SelfRepairDeps {
  voiceAudio: Pick<VoiceAudioController, "repair">;
  /** A caution on the turn in progress, in chat: only ever fixed wording. */
  caution(text: string): void;
  /** A desktop notification, nothing in chat: a finished job's report. Left out, none. */
  notify?(text: string): void;
  /**
   * For a daemon with no desktop of its own (the CLI's): while no desktop app is attached, a
   * report goes to his phone instead, behind do-not-disturb. An attached app notifies itself.
   */
  phoneWhenNoDesktop?: boolean;
  /** Hears every `repair:changed`, as the app that hosts the daemon (its Repair log card). */
  onChanged?(event: RepairChangedEvent): void;
  /** Left out, real time, with every timer unref'd so it never holds the process open. */
  clock?: RepairClock;
  /** Left out, the server's own `--version` and files are read (G23's fingerprint). */
  readServerFingerprint?: (binaryPath: string) => Promise<ServerFingerprint | null>;
  /** Left out, her code fixes (part 3) check her real checkout and build the real service. */
  codeFix?: CodeFixSeams;
}

/** The deps the app or CLI that builds the daemon chooses. */
type HostChoices = "notify" | "onChanged" | "phoneWhenNoDesktop";

/** What the app or CLI that builds the daemon passes for her self-repair host. */
export interface SelfRepairOptions extends Pick<SelfRepairDeps, HostChoices> {
  enabled?: boolean;
}

export interface SelfRepairHandle extends RepairHintSink {
  readonly sink: RepairHintSink;
  readonly journal: RepairJournal;
  readonly supervisor: RepairSupervisor;
  /**
   * Resolves once every job end and desktop report so far has been reported, and her code fixes'
   * switching, reports and queued faults have settled.
   */
  whenReported(): Promise<void>;
}

type BrainMode = "none" | "in-process" | "managed";

const NO_SERVERS: McpHubLike = {
  listServers: () => [],
  statusFor: (id) => ({ id, connected: false, tools: [], error: null }),
  connectServer: () => Promise.resolve({ ok: false, tools: [] }),
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringParam(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`"${name}" must be a non-empty string.`);
  }
  return value;
}

function kindOf(target: string): RepairTargetKind {
  const id = targetOf(target);
  if (id === null || id.kind === "tool") return "own-tool";
  return id.kind;
}

/** A part the desktop app repairs itself: its voice and hearing, and a tool of its own code. */
function isDesktopPart(target: string): boolean {
  const id = targetOf(target);
  if (id === null) return false;
  if (id.kind === "tool") return true;
  return (id.kind === "voice" || id.kind === "hearing") && id.host === "desktop";
}

/** One of her own parts by key (not a tool of hers), or null. */
function partOf(target: string): TargetId | null {
  const id = targetOf(target);
  return id === null || id.kind === "tool" ? null : id;
}

/** True when the newest job of any of `keys` runs, or ended broken within `STILL_BROKEN_MS`. */
function brokenNow(jobs: readonly RepairJob[], keys: readonly string[], now: number): boolean {
  return keys.some((key) => {
    let newest: RepairJob | undefined;
    for (const job of jobs) if (job.target === key) newest = job;
    if (newest === undefined) return false;
    if (newest.outcome === null) return true;
    if (newest.outcome !== "gave_up" && newest.outcome !== "cancelled") return false;
    // A job that ended because the part read well again (NB3) found nothing broken, and nor did
    // one that stood down because her brain is slow on this processor, not broken (G25).
    if (newest.detail === WORKS_NOW_NOTE || newest.detail === TOO_SLOW_NOTE) return false;
    return now - (newest.endedAt ?? newest.startedAt) < STILL_BROKEN_MS;
  });
}

/** The live managed server behind a wrapper, so a replaced one is still the one repaired. */
function liveManagedServer(daemon: SelfRepairDaemon): ManagedServerLike {
  const live = (): ManagedServerForRepair => {
    const server = daemon.getManagedLlamaServer();
    if (server === null) throw new Error("The managed llama-server is not set up.");
    return server;
  };
  return {
    stop: async () => {
      await live().stop();
    },
    ensureStarted: async () => live().ensureStarted(),
    answers: async (signal) => {
      try {
        const reply = await live().complete({ ...MANAGED_CHECK, signal });
        return reply.text.trim().length > 0;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Registers the `self-repair` subsystem on the daemon. The journal and supervisor are made now;
 * nothing is read or written until `start`.
 */
export function registerSelfRepairSubsystem(
  daemon: SelfRepairDaemon,
  deps: SelfRepairDeps,
): SelfRepairHandle {
  const clock = deps.clock ?? createRealClock();
  const config = daemon.getConfigStore();
  const journal = new RepairJournal(join(daemon.getDataDir(), JOURNAL_FILE));
  const engineHolds = new EngineHoldStore(
    join(daemon.getDataDir(), ENGINE_HOLD_FILE),
    deps.readServerFingerprint,
  );
  const enabled = (): boolean => config.value.selfRepair.enabled;
  const maxAttempts = (): number => config.value.selfRepair.maxAttempts;
  const gpuFree = (): boolean => (daemon.getGameWatch()?.current() ?? null) === null;
  const safeMode = (): boolean => daemon.getSafeModeStatus().safeMode;
  /** 8B-1's hold: while her brain waits for his words, no voice or hearing check or fix runs. */
  const held = (): boolean => daemon.getBrain()?.isHeldForWords() === true;
  const mcpNames: McpNameLookup = (id) =>
    config.value.mcp.servers.find((server) => server.id === id)?.name;
  const phraseFor = (job: RepairJob): string => jobPhrase(job, mcpNames);

  let started = false;
  let stopped = false;
  /** Targets are registered and the poll runs (self-repair on). */
  let active = false;
  let brainMode: BrainMode = "none";
  /** The class of her newest turn error, never its text; cleared when a brain job ends. */
  let lastTurnError: ErrorClass | null = null;
  /** When a reply her own brain wrote last worked (`turnOk`), or null. */
  let lastTurnOkAt: number | null = null;
  let pendingAside: string | null = null;
  /** The journal's jobs, oldest first, as of the last read: for the sync self-check line. */
  let jobs: RepairJob[] = [];
  let reporting: Promise<void> = Promise.resolve();
  let recording: Promise<void> = Promise.resolve();
  const desktopJobs = new Set<string>();
  const reportedDesktopJobs = new Set<string>();
  const tickCtl = new AbortController();
  const unsubscribe: (() => void)[] = [];
  let previousOnChange: (() => void) | null = null;

  const broadcast = (event: RepairChangedEvent): void => {
    daemon.getIpcServer()?.broadcastEvent("repair:changed", event);
    try {
      deps.onChanged?.(event);
    } catch (error) {
      console.warn("[self-repair] the app could not hear a repair change:", error);
    }
  };

  const refreshJobs = async (): Promise<void> => {
    jobs = await journal.jobs();
  };

  /** Part 3: her code fixes, on part 2's switch (D12). */
  const codeFix = createCodeFixHost({
    daemon,
    journalFile: join(daemon.getDataDir(), CODE_FIX_JOURNAL_FILE),
    clock,
    enabled,
    maxAttempts,
    // Her own server writes a fix only while her replies come from it.
    managedServer: () => (brainModeNow() === "managed" ? daemon.getManagedLlamaServer() : null),
    broadcast,
    ...(deps.codeFix === undefined ? {} : { seams: deps.codeFix }),
  });

  /** G23: her built-in engine may stand in only on a daemon that can switch her replies to it. */
  const canHoldEngine = (): boolean =>
    daemon.setBuiltInEngineHold !== undefined && daemon.managedServerBinary !== undefined;

  /** A hold being made: from its switch until it is kept, the server is away on purpose. */
  let holding = false;

  /** Her daemon's switch, called on it: AstraDaemon's own method reads `this`. */
  const switchEngine = async (held: boolean): Promise<void> => {
    if (daemon.setBuiltInEngineHold === undefined) throw new Error(NO_SERVER_TO_HOLD);
    await daemon.setBuiltInEngineHold(held);
  };

  /** Mission Control's card reads her repair log again: the hold began or ended. */
  const holdChanged = (): void => {
    broadcast({
      jobId: "",
      kind: "brain",
      phase: "engine_hold",
      attempt: 0,
      maxAttempts: maxAttempts(),
    });
  };

  const holdEngine = async (): Promise<void> => {
    // No server binary found at all is the plainest server that won't start: held for this run
    // only, with nothing to fingerprint.
    const binary = daemon.managedServerBinary?.() ?? null;
    const settingsBefore = engineSettings();
    holding = true;
    try {
      await switchEngine(true);
      await engineHolds.hold(binary, clock.now(), engineSettingsDigest());
    } catch (error) {
      // Never routed to the built-in engine with no hold to end it: back to the server.
      await switchEngine(false).catch(() => undefined);
      throw error;
    } finally {
      holding = false;
    }
    holdChanged();
    // His brain or engine settings changed while this held: his choice comes back, and the step
    // finds the hold gone and works nothing around.
    if (engineSettings() !== settingsBefore) await releaseEngineHold();
  };

  /** A release under way: the hold reads as let go from its start, and a second call joins it. */
  let releasing: Promise<void> | null = null;

  /**
   * Lets the hold go, so her replies go back to the server: his Retry or his settings. The switch
   * back comes first: if it fails, the hold stays, and the next try lets it go. The switch can wait
   * on her built-in model's load to end (it is unloaded then), so a job checking meanwhile already
   * finds the hold let go.
   */
  const releaseEngineHold = (): Promise<void> => {
    if (releasing !== null) return releasing;
    if (engineHolds.current() === null) return Promise.resolve();
    const run = async (): Promise<void> => {
      try {
        await switchEngine(false);
        await engineHolds.end();
        holdChanged();
      } finally {
        releasing = null;
      }
    };
    releasing = run();
    return releasing;
  };

  const engineHold: EngineHoldLike = {
    hold: holdEngine,
    release: releaseEngineHold,
    held: () => engineHolds.current() !== null && releasing === null,
  };

  const endBrainOverride = async (): Promise<void> => {
    try {
      await daemon.getEngine()?.endRepairOverride();
    } catch {
      // His chosen brain loads at the next turn either way, once the override is gone.
    }
  };

  /** Jobs whose report his phone already has: it is never told one report twice. */
  const phonedJobs = new Set<string>();

  const sendToPhone = (job: RepairJob, label: string, detail: string): void => {
    if (phonedJobs.has(job.id)) return;
    const reach = daemon.getReach();
    if (!phoneReachable(daemon.getInitiative(), reach)) return;
    phonedJobs.add(job.id);
    reach?.recordAlert({ title: `Repair log: ${label}`, body: detail, kind: "order" });
  };

  /** Away from his desk, a give-up also reaches his phone. */
  const tellPhone = (job: RepairJob, label: string, detail: string): void => {
    if (daemon.getAttentionArbiter()?.currentState() !== "away_from_desk") return;
    sendToPhone(job, label, detail);
  };

  /**
   * A finished job's report as a notification, never a chat caution: the hosting app's, or, on a
   * daemon with no desktop of its own and none attached, his phone (an attached app notifies).
   */
  const notify = (job: RepairJob, label: string, detail: string): void => {
    if (deps.notify) deps.notify(detail);
    else if (deps.phoneWhenNoDesktop === true && !daemon.getIpcServer()?.hasReverseRpcClient()) {
      sendToPhone(job, label, detail);
    }
  };

  /** Where one finished job's report goes (spec §5.5). Cancelled jobs are never told. */
  const report = (job: RepairJob): void => {
    const label = jobLabel(job, mcpNames);
    const phrase = phraseFor(job);
    switch (job.outcome) {
      case "fixed":
      case "worked_around":
        pendingAside = fixedAside(job, phrase);
        return;
      case "needs_code_fix":
        notify(job, label, plainReport(job, label, maxAttempts()));
        // Her code fixes taking this fault make "I can't fix code yet" untrue (R49).
        pendingAside = codeFixAside(
          job,
          phrase,
          codeFix.fixAwaitsStart(job) ? "applied" : codeFix.willTake(job),
        );
        return;
      case "gave_up": {
        const detail = plainReport(job, label, maxAttempts());
        // At once, game or not (Q3); Initiative holds the spoken part itself.
        notify(job, label, detail);
        if (job.quiet === true) return;
        tellPhone(job, label, detail);
        const now = clock.now();
        const route = routeReport(job, {
          brain: brokenNow(jobs, BRAIN_KEYS, now),
          voice: brokenNow(jobs, VOICE_KEYS, now),
        });
        // A broken brain or voice: the notification above is the report, and a turn her broken
        // brain fails says so in its own entry (`cautionFailedTurn`).
        if (route !== "speak") return;
        daemon.getInitiative()?.raise({
          kind: "alert",
          key: `repair:${job.target}`,
          target: job.target,
          text: spokenReport(job, phrase),
          plain: plainSummary(job, phrase),
          requested: false,
        });
        return;
      }
      default:
        return;
    }
  };

  const afterOutcome = async (job: RepairJob): Promise<void> => {
    if (job.target === "brain") {
      lastTurnError = null;
      // The model override only: an engine hold is ended by his Retry or settings (G23 point 3).
      if (job.outcome !== "worked_around") await endBrainOverride();
    }
    await refreshJobs();
    report(job);
    codeFix.noteOutcome(job);
    // A hold this job made swaps her brain's target now that the job is over.
    if (job.target === "brain") safeReconcile();
  };

  const queueReport = (work: () => Promise<void>): void => {
    reporting = reporting.then(work).catch((error: unknown) => {
      console.warn("[self-repair] a report could not be made:", error);
    });
  };

  /** Whether this run's `host-start` is in the journal: until it is, nothing else of the run is. */
  let hostStarted = false;
  const appendHostStart = async (): Promise<void> => {
    if (hostStarted) return;
    await journal.append({ t: "host-start", host: "daemon", at: clock.now() });
    hostStarted = true;
  };
  /**
   * The journal as the supervisor writes it (Minor 4). A `host-start` that failed at start is
   * tried again before this run's first record, so no record lands without it, and a run whose
   * `host-start` never landed writes no `host-stop`: else the last run's open attempts would read
   * as a clean end (R4).
   */
  const supervisorJournal: RepairJournalLike = {
    append: async (record) => {
      if (record.t === "host-stop") {
        if (hostStarted) await journal.append(record);
        return;
      }
      await appendHostStart();
      await journal.append(record);
    },
    whenSaved: () => journal.whenSaved(),
    fixStats: (sig) => journal.fixStats(sig),
    barred: (sig) => journal.barred(sig),
  };

  const supervisor = new RepairSupervisor({
    host: "daemon",
    journal: supervisorJournal,
    clock,
    maxAttempts,
    gpuFree,
    isHeld: held,
    // Her speech pauses for a barge-in only in the desktop app's voice, which its own host gates.
    isSpeakerPaused: () => false,
    safeMode,
    onOutcome: (job) => queueReport(() => afterOutcome(job)),
    translateFault: codeFix.translateFault,
  });

  /** `withHold` false: the mode his settings alone give, as if no engine hold were on. */
  const brainModeNow = (withHold = true): BrainMode => {
    const { inference } = config.value;
    // Her replies from an outside or other server are not hers to repair.
    if (inference.provider !== "local" || daemon.getEngine() === null) return "none";
    const held = engineHolds.current() !== null || holding;
    // Held to the built-in engine (G23): her replies come from the in-process model.
    if (withHold && held) return "in-process";
    // With a managed server built, her replies come from it, not the in-process model: whether he
    // turned it on or the daemon picked it for him (#112's auto rule), the server it built is
    // what answers, so it is what is repaired (sync 17 S1). A hold takes the server away; without
    // the hold it would still be there.
    return daemon.getManagedLlamaServer() !== null || held ? "managed" : "in-process";
  };

  const syncBrain = (): void => {
    const mode = brainModeNow();
    if (mode === brainMode) return;
    // The hold's own switch waits for the job that made it (G23 point 1): removing the target
    // would cancel that job in its check. Its outcome, or the next tick, catches up. A change of
    // his settings still swaps at once.
    if (brainModeNow(false) === brainMode && supervisor.isRunning("brain")) return;
    if (brainMode !== "none") supervisor.removeTarget("brain");
    brainMode = mode;
    // An error from the replies' old source (an outside server, say) is not this one's to repair.
    lastTurnError = null;
    const engine = daemon.getEngine();
    if (mode === "none" || engine === null) return;
    supervisor.addTarget(
      brainTarget(engine, {
        inProcess: mode === "in-process",
        ...(mode === "managed" ? { managedServer: liveManagedServer(daemon) } : {}),
        ...(mode === "managed" && canHoldEngine() ? { engineHold } : {}),
        lastTurnError: () => lastTurnError,
        lastTurnOkAt: () => lastTurnOkAt,
        turnInFlight: () => daemon.getBrain()?.isTurnActive() === true,
      }),
    );
  };

  /** Matches targets and poll to his settings; a removed target's job is cancelled, unlatched. */
  const reconcile = (): void => {
    if (!started || stopped) return;
    if (!enabled()) {
      // Turned off: a workaround of hers ends with them, and his chosen engine answers again.
      if (engineHolds.current() !== null) {
        void releaseEngineHold().catch((error: unknown) => {
          console.warn("[self-repair] the engine hold did not let go:", errorText(error));
        });
      }
      if (!active) return;
      active = false;
      supervisor.stopPolling();
      syncMcpTargets(supervisor, NO_SERVERS, clock);
      for (const key of DAEMON_KEYS) supervisor.removeTarget(key);
      brainMode = "none";
      return;
    }
    if (!active) {
      active = true;
      const { voice, hearing } = deps.voiceAudio.repair;
      supervisor.addTarget(voiceTarget("daemon", voice, clock));
      supervisor.addTarget(hearingTarget("daemon", hearing, clock, voice));
      supervisor.startPolling(POLL_MS);
    }
    // Changed tool pins latch like his own stop, with no give-up report (R-S).
    syncMcpTargets(supervisor, daemon.getMcpHub() ?? NO_SERVERS, clock, {
      onBlocked: (key) => supervisor.cancel(key),
    });
    syncBrain();
  };

  const safeReconcile = (): void => {
    try {
      reconcile();
    } catch (error) {
      console.warn("[self-repair] could not match repairs to the settings:", error);
    }
  };

  /** His brain and engine settings, to tell his change of them from any other (G23). */
  const engineSettings = (): string => {
    const { brain, inference } = config.value;
    return JSON.stringify([brain, inference]);
  };
  /** What the kept hold holds of his settings: a digest only, as they can hold a key. */
  const engineSettingsDigest = (): string =>
    createHash("sha256").update(engineSettings()).digest("hex");
  let lastEngineSettings = engineSettings();

  /**
   * G23 (B): a hold kept from an earlier run holds again before her first turn, when the server
   * auto would pick reads as it did; otherwise it is forgotten and the server is tried.
   */
  const holdAgainAtStart = async (): Promise<void> => {
    if (!canHoldEngine()) return;
    // Repairs turned off: no workaround of theirs stays on, now or at a later start.
    if (!enabled()) {
      await engineHolds.end();
      return;
    }
    let found: Awaited<ReturnType<EngineHoldStore["loadAtStart"]>>;
    try {
      found = await engineHolds.loadAtStart(
        daemon.managedServerBinary?.() ?? null,
        engineSettingsDigest(),
      );
    } catch (error) {
      console.warn("[self-repair] the kept engine hold could not be read:", errorText(error));
      return;
    }
    if (found !== "held") return;
    try {
      await switchEngine(true);
      console.info(STILL_HELD_LINE);
      holdChanged();
    } catch (error) {
      // Her replies then go to the server for this run, as with no hold: at worst one failed
      // turn. The kept hold stays for the next start.
      console.warn("[self-repair] the engine hold was not taken up again:", errorText(error));
      engineHolds.dropForThisRun();
      await switchEngine(false).catch(() => undefined);
    }
  };

  const onConfigChange = (): void => {
    try {
      previousOnChange?.();
    } finally {
      const now = engineSettings();
      // A change of his brain or engine settings ends a hold: his choice comes back.
      if (now !== lastEngineSettings && engineHolds.current() !== null) {
        void releaseEngineHold()
          .catch((error: unknown) => {
            console.warn("[self-repair] the engine hold did not let go:", errorText(error));
          })
          .finally(safeReconcile);
      }
      lastEngineSettings = now;
      safeReconcile();
      codeFix.followSwitch();
      // Initiative writes an alert down in alertsRaised once he has heard it (R48).
      codeFix.noteHeard();
    }
  };

  const tick = async (): Promise<void> => {
    while (!tickCtl.signal.aborted) {
      await clock.sleep(RECONCILE_MS, tickCtl.signal);
      if (tickCtl.signal.aborted) return;
      safeReconcile();
    }
  };

  /**
   * A turn her brain failed while it is being repaired, or after its repair gave up or was
   * stopped: that turn's entry says so, in fixed wording. Before any repair, nothing is known yet.
   */
  const cautionFailedTurn = (): void => {
    const job =
      supervisor.state().jobs.find((j) => j.target === "brain") ??
      jobs.findLast((j) => j.target === "brain");
    if (job !== undefined && brokenNow([job], BRAIN_KEYS, clock.now())) {
      deps.caution(plainSummary(job, phraseFor(job)));
    }
  };

  const hint = (h: RepairHint): void => {
    if (!started || stopped || !enabled()) return;
    if (h.kind === "turn-error") {
      // No brain target is registered: nothing of hers to repair, and nothing kept for later.
      if (brainMode === "none") return;
      lastTurnError = h.errorClass ?? "other";
      cautionFailedTurn();
    }
    supervisor.hint(h);
  };

  /**
   * His "try again", from the CLI, the card or her chat (G24): one body for all of them, so the
   * brain's path cannot drift between them. His chosen brain is what a retry proves (ruling 6), on
   * his chosen engine (G23).
   */
  const retryPart = async (target: string): Promise<void> => {
    if (!enabled()) throw new Error("Self-repair is turned off in settings.");
    if (target === "brain") {
      await endBrainOverride();
      await releaseEngineHold();
      safeReconcile();
    }
    supervisor.retry(target);
  };

  /**
   * A desktop app is here to repair its own voice and hearing: it hosts this daemon (a CLI daemon
   * phones its reports instead), or one is attached to it.
   */
  const desktopHere = (): boolean =>
    deps.phoneWhenNoDesktop !== true || daemon.getIpcServer()?.hasReverseRpcClient() === true;

  /** Why her chat may not act on `key` now, or null when it may. */
  const chatRefusal = (key: string): RepairChatOutcome | null => {
    if (!started || stopped) return { kind: "host-down" };
    if (partOf(key) === null) return { kind: "unknown" };
    if (!enabled()) return { kind: "off" };
    if (safeMode()) return { kind: "safe-mode" };
    if (isDesktopPart(key)) return { kind: "desktop" };
    if (!supervisor.targetKeys().includes(key)) return { kind: "unknown" };
    return null;
  };

  /** G24: what her chat may do about her repairs, through `repair_part`. */
  const control: RepairChatControl = {
    parts: (): RepairChatPart[] => {
      if (!started || stopped || !enabled()) return [];
      const own = supervisor.targetKeys().filter((key) => partOf(key) !== null);
      if (own.length === 0) return [];
      // Named so she can say they are the desktop app's to repair, not so she can repair them.
      const desktop = desktopHere() ? ["voice:desktop", "hearing:desktop"] : [];
      // A server named like one of her parts, or like another server, is told apart by its id.
      return distinctLabels(
        [...own, ...desktop].flatMap((key) => {
          const id = partOf(key);
          return id === null ? [] : [chatPart(id, mcpNames)];
        }),
      );
    },
    refuses: (key) => chatRefusal(key) !== null,
    retry: async (key) => {
      const refused = chatRefusal(key);
      if (refused !== null) return refused;
      if (supervisor.isRunning(key)) {
        const job = supervisor.state().jobs.find((j) => j.target === key && j.outcome === null);
        const attempt = job === undefined ? 0 : totalTries(job);
        return { kind: "already", attempt, maxAttempts: maxAttempts() };
      }
      try {
        await retryPart(key);
      } catch (error) {
        console.warn(
          "[self-repair] a retry asked for in chat did not go through:",
          errorText(error),
        );
        return { kind: "failed" };
      }
      return key === "brain" ? { kind: "retrying", brain: true } : { kind: "retrying" };
    },
    stop: (key) => {
      const refused = chatRefusal(key);
      if (refused !== null) return refused;
      if (!supervisor.isRunning(key)) return { kind: "not-running" };
      supervisor.cancel(key);
      return { kind: "stopped" };
    },
  };

  const sink: RepairHintSink = {
    control,
    hint,
    takeFixedAside: () => {
      const aside = pendingAside;
      pendingAside = null;
      return aside;
    },
    selfCheckLine: () => {
      const repairs = selfCheckLine(jobs, phraseFor, clock.now());
      // One more line for her newest code-fix job (spec §5.9), after part 2's.
      const fix = codeFix.checkLine();
      if (fix === null || repairs === null) return fix ?? repairs;
      return { ok: repairs.ok && fix.ok, detail: `${repairs.detail}; ${fix.detail}` };
    },
    // A reply her brain wrote: a kept error would have a lifted latch repair a working brain.
    turnOk: () => {
      lastTurnError = null;
      lastTurnOkAt = clock.now();
    },
  };

  /** The journal is sealed only once started: nothing reads or writes it before, or after stop. */
  const ready = (): void => {
    if (!started || stopped) throw new Error("Self-repair is not running.");
  };

  /** A target named in an RPC: one of the daemon's own parts. */
  const daemonTarget = (params: Record<string, unknown>): string => {
    const target = stringParam(params, "target");
    const id = targetOf(target);
    if (id === null || id.kind === "tool") throw new Error(`"${target}" is not a repairable part.`);
    if (isDesktopPart(target)) throw new Error(`The desktop app repairs "${target}" itself.`);
    return target;
  };

  const isDesktopJob = async (jobId: string): Promise<boolean> => {
    if (desktopJobs.has(jobId)) return true;
    const job = (await journal.jobs()).find((j) => j.id === jobId);
    return job?.host === "desktop";
  };

  /** True when any job, the daemon's or the desktop's, already has this id. */
  const jobIdTaken = async (jobId: string): Promise<boolean> =>
    desktopJobs.has(jobId) ||
    supervisor.state().jobs.some((j) => j.id === jobId) ||
    (await journal.jobs()).some((j) => j.id === jobId);

  /** Refuses a record the desktop may not write. */
  const checkDesktopRecord = async (record: JournalRecord): Promise<void> => {
    if ("jobId" in record && !DESKTOP_JOB_ID.test(record.jobId)) {
      throw new Error("That is not a job id the desktop app writes.");
    }
    switch (record.t) {
      case "host-start":
      case "host-stop":
        if (record.host !== "desktop") throw new Error("The desktop app writes only its own runs.");
        return;
      case "job-start":
        if (record.host !== "desktop" || !isDesktopPart(record.target)) {
          throw new Error("The desktop app writes only its own jobs.");
        }
        // Fix stats and bars go by the signature: it must name the job's own part.
        if (record.signature.target !== record.target) {
          throw new Error("A job's signature names the part it repairs.");
        }
        // A reused id would make another job, the daemon's say, read as the desktop's.
        if (await jobIdTaken(record.jobId)) throw new Error("That job id is already in use.");
        return;
      case "retry":
        if (!isDesktopPart(record.target)) {
          throw new Error("The desktop app writes only its own parts' retries.");
        }
        return;
      default:
        if (!(await isDesktopJob(record.jobId))) {
          throw new Error("The desktop app writes only its own jobs.");
        }
    }
  };

  /** What the card is told about a desktop record, if anything. */
  const changeFor = (record: JournalRecord): RepairChangedEvent | null => {
    const limit = maxAttempts();
    if (record.t === "job-start") {
      return {
        jobId: record.jobId,
        kind: kindOf(record.target),
        phase: "started",
        attempt: 0,
        maxAttempts: limit,
      };
    }
    if (record.t !== "attempt-start" && record.t !== "job-end") return null;
    const job = jobs.find((j) => j.id === record.jobId);
    if (job === undefined) return null;
    const kind = kindOf(job.target);
    if (record.t === "attempt-start") {
      return { jobId: job.id, kind, phase: "attempt", attempt: record.n, maxAttempts: limit };
    }
    return {
      jobId: job.id,
      kind,
      phase: record.outcome,
      attempt: job.attempts.length,
      maxAttempts: limit,
    };
  };

  const recordDesktop = async (raw: unknown): Promise<void> => {
    ready();
    const record = parseJournalRecord(raw);
    if (record === null) throw new Error("That is not a repair record.");
    await checkDesktopRecord(record);
    // Checked again: a stop may have come while the journal was read.
    ready();
    await journal.append(record);
    if (record.t === "job-start") desktopJobs.add(record.jobId);
    await refreshJobs();
    const change = changeFor(record);
    if (change !== null) broadcast(change);
  };

  const reportDesktop = async (params: Record<string, unknown>): Promise<void> => {
    const given = params["job"];
    const id =
      typeof given === "string"
        ? given
        : typeof given === "object" &&
            given !== null &&
            typeof (given as { id?: unknown }).id === "string"
          ? (given as { id: string }).id
          : null;
    if (id === null || id.length === 0) throw new Error('"job" must name a job.');
    await refreshJobs();
    const job = jobs.find((j) => j.id === id);
    if (job === undefined || job.host !== "desktop")
      throw new Error(`There is no desktop job "${id}".`);
    if (job.outcome === null || job.endedAt === null) throw new Error(`Job "${id}" has not ended.`);
    if (reportedDesktopJobs.has(id)) return;
    reportedDesktopJobs.add(id);
    queueReport(async () => {
      await refreshJobs();
      report(jobs.find((j) => j.id === id) ?? job);
    });
  };

  const signatureParam = (params: Record<string, unknown>): FailureSignature => {
    const signature = parseSignature(params["signature"]);
    if (signature === null) throw new Error('"signature" must be { target, errorClass }.');
    return signature;
  };

  daemon.registerSubsystem(SUBSYSTEM, {
    async start() {
      if (stopped) throw new Error("Self-repair was stopped; it starts again with the daemon.");
      if (started) return;
      const store = daemon.getEncryptedStore();
      if (store === null) throw new Error("Her data is locked, so the repair log stays shut.");
      // Sealed before the first record: until then a SealedLog writes plain text (R-F).
      await journal.useEncryptedStore(store);
      engineHolds.useEncryptedStore(store);
      await codeFix.open(store);
      await holdAgainAtStart();
      // Best effort, both (Minor 4): a log that will not take them must not turn self-repair off
      // for the session. Each failure is said once.
      try {
        await appendHostStart();
        await journal.recoverOpenAttempts();
      } catch (error) {
        console.warn(
          "[self-repair] the repair log did not take this run's start; it is tried again before the first repair:",
          errorText(error),
        );
      }
      try {
        await journal.trim(KEPT_JOBS);
      } catch (error) {
        console.warn(
          "[self-repair] the repair log could not be trimmed; it stays longer:",
          errorText(error),
        );
      }
      await refreshJobs();
      supervisor.seedGiveUps(jobs);
      daemon.getBrain()?.setRepairHints(sink);
      unsubscribe.push(
        deps.voiceAudio.repair.onError((kind) => hint({ kind })),
        supervisor.on(broadcast),
      );
      previousOnChange = config.onChange;
      // From here on, a change is his: what was set before start is the baseline.
      lastEngineSettings = engineSettings();
      config.onChange = onConfigChange;
      started = true;
      reconcile();
      void tick();
      codeFix.followSwitch();
    },
    async stop() {
      if (!started || stopped) return;
      stopped = true;
      tickCtl.abort();
      daemon.getBrain()?.setRepairHints(null);
      if (config.onChange === onConfigChange) config.onChange = previousOnChange;
      for (const off of unsubscribe.splice(0)) off();
      // Appends host-stop and resolves once the journal is saved (R-A).
      await supervisor.stop();
      // Aborts a running fix's try and stops its brain.
      await codeFix.stop();
      await reporting;
      await recording;
    },
    health() {
      if (!started) return { ok: false, detail: "not started" };
      if (stopped) return { ok: false, detail: "stopped" };
      return { ok: true, detail: enabled() ? "watching her parts" : "turned off in settings" };
    },
    rpcHandlers: {
      "repair.list": async () => {
        ready();
        await refreshJobs();
        return {
          // Each job carries its title-form label from this daemon's live config (an MCP part is
          // named by his config, which the asking CLI or card may not hold).
          jobs: [...jobs].reverse().map((job) => ({ ...job, label: jobLabel(job, mcpNames) })),
          enabled: enabled(),
          safeMode: safeMode(),
          maxAttempts: maxAttempts(),
          // An empty list is then unknown, not empty, and GPU fixes are off (Minor 5).
          ...(journal.historyUnreadable ? { historyUnreadable: true } : {}),
          // G23: since when her built-in engine stands in for the server. Never its path.
          ...(engineHolds.current() === null
            ? {}
            : { engineHold: { since: engineHolds.current()?.since ?? 0 } }),
        };
      },
      "repair.retry": async (params) => {
        ready();
        await retryPart(daemonTarget(params));
        return { ok: true };
      },
      "repair.stop": (params) => {
        ready();
        supervisor.cancel(daemonTarget(params));
        return { ok: true };
      },
      "repair.record": async (params) => {
        // One at a time, in order: a check and its append are never split by another record.
        ready();
        const done = recording.then(() => recordDesktop(params["record"]));
        recording = done.catch(() => undefined);
        await done;
        return { ok: true };
      },
      "repair.report": async (params) => {
        ready();
        await reportDesktop(params);
        return { ok: true };
      },
      "repair.hostState": () => ({
        gpuFree: gpuFree(),
        safeMode: safeMode(),
        enabled: enabled(),
        maxAttempts: maxAttempts(),
        held: held(),
      }),
      "repair.fixStats": async (params) => {
        ready();
        return [...(await journal.fixStats(signatureParam(params)))];
      },
      "repair.barred": async (params) => {
        ready();
        return [...(await journal.barred(signatureParam(params)))];
      },
      // Part 3: her code fixes, for the Repair log card.
      "repair.codeFix.list": () => {
        ready();
        return codeFix.list();
      },
      "repair.codeFix.apply": (params, ctx) => {
        ready();
        return codeFix.apply(params, ctx);
      },
      "repair.codeFix.undo": (params, ctx) => {
        ready();
        return codeFix.undo(params, ctx);
      },
      "repair.codeFix.discard": (params) => {
        ready();
        return codeFix.discard(params);
      },
      "repair.codeFix.stop": (params) => {
        ready();
        return codeFix.stopJob(params);
      },
      "repair.codeFix.tryAgain": (params) => {
        ready();
        return codeFix.tryAgain(params);
      },
      "repair.codeFix.build": (params, ctx) => {
        ready();
        return codeFix.build(params, ctx);
      },
    },
  });

  return {
    ...sink,
    sink,
    journal,
    supervisor,
    whenReported: async () => {
      // Until nothing new was queued while waiting.
      for (;;) {
        const [recorded, reported] = [recording, reporting];
        await recorded;
        await reported;
        // Her code fixes' switching, reports and queued faults too.
        await codeFix.settled();
        if (recorded === recording && reported === reporting) return;
      }
    },
  };
}
