import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { ipcMain } from "electron";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  getDefaultWorkspaceWorkflowRuntime,
  type AgentJobState,
  type AgentQueueManager,
  type WorkspaceWorkflowRuntimeRef,
} from "../core/agentQueue.ts";
import type { Brain } from "../core/brain.ts";
import type { ConfigStore } from "../core/config.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import {
  WorkspaceInputEventSchema,
  type IsolatedWorkspaceManager,
  type WorkspaceControl,
  type WorkspaceFrame,
  type WorkspaceInputEvent,
  type WorkspaceState,
  type WorkspaceStatus,
} from "../core/isolatedWorkspace.ts";
import { WorkflowSpecSchema } from "../core/workflowRecorder.ts";
import type { WorkflowRunCheckpoint } from "../core/workflowRunner.ts";
import { explainWhyRemembered, inferMemorySource } from "../core/learned.ts";
import type { MemoryKind, MemoryStore } from "../core/memory.ts";
import type { ApprovalCard, ApprovalDesk } from "../core/missionApproval.ts";
import { getDefaultMissionInbox, type MissionInboxStore } from "../core/missionInbox.ts";
import {
  describeCancelOutcome,
  describeWake,
  type DurableMission,
  type MissionBoard,
} from "../core/missionPlan.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import { exportsDir, herPrivateDirs, replaysDir } from "../core/paths.ts";
import type { PolicyContext } from "../core/permissions.ts";
import type { Recall } from "../core/recall.ts";
import {
  loadReplayBundle,
  replaySession,
  type ReplayDecision,
  type ReplaySnapshot,
} from "../core/replay.ts";
import { isInside } from "../core/riskRules.ts";
import { auditSecurityRules } from "../core/ruleAudit.ts";
import { realClock, type RepairClock } from "../core/selfRepair/clock.ts";
import { detachedNote, detachedUndoneNote } from "../core/selfRepair/codeFix/report.ts";
import { toolPhrase } from "../core/selfRepair/labels.ts";
import {
  REPAIR_GLANCE_MS,
  RepairCallLate,
  withRepairDeadline,
} from "../core/selfRepair/deadline.ts";
import type { RepairJob } from "../core/selfRepair/journal.ts";
import {
  attemptLines,
  engineHoldLine,
  jobLabel,
  plainReport,
  summaryRow,
} from "../core/selfRepair/report.ts";
import { TOO_SLOW_NOTE } from "../core/selfRepair/supervisor.ts";
import type { CompiledSkillStore } from "../core/skillCompiler.ts";
import {
  describeCheck,
  describeCondition,
  type StandingOrder,
  type StandingOrders,
} from "../core/standingOrders.ts";
import { compareText } from "../core/textDiff.ts";
import type { CallGate, TraceKeeper, TurnTrace } from "../core/trace.ts";
import type { MissionInboxActRequest, MissionInboxSnapshot } from "../shared/missionInbox.ts";
import {
  CODE_FIX_NOT_SENT,
  type CodeFixCardView,
  type CodeFixList,
  type RepairLogView,
} from "../shared/repairEvents.ts";
import {
  buildMissionDagEdges,
  buildPolicyConflictGraph,
  type CompiledSkillInspectorItem,
  type EpisodeInspectorItem,
  type MemoryInspectorItem,
  type MissionControlAction,
  type MissionControlActionResult,
  type MissionControlSnapshot,
  type MissionDagView,
  type MissionStepNodeView,
  type PolicyConflictGraph,
  type ReplayInspectResult,
  type ReplayTurnView,
  type StandingOrderInspectorItem,
} from "../shared/missionControl.ts";
import { buildThenRelaunch } from "./codeFixRestart.ts";

/**
 * Backend IPC controller and hardened BrowserWindow lifecycle for the standalone
 * Mission Control & Memory Inspector window (`mission-control.html`).
 */

export interface AgentQueueItemView {
  id: string;
  title: string;
  task: string;
  priority: number;
  state: AgentJobState;
  status: AgentJobState;
  workspaceId?: string;
  workflowId?: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error?: string;
  note?: string;
}

export interface WorkspaceView {
  id: string;
  name: string;
  backend: string;
  status: WorkspaceStatus;
  state: WorkspaceState;
  control: WorkspaceControl;
  display?: string;
  waylandDisplay?: string;
  width: number;
  height: number;
  updatedAt: string;
}

export interface WorkflowView {
  id: string;
  slug: string;
  name: string;
  version: number;
  status: string;
  mode: string;
  stepCount: number;
  updatedAt: string;
}

export interface MissionControlM4Snapshot extends MissionControlSnapshot {
  agentQueue: AgentQueueItemView[];
  workspaces: WorkspaceView[];
  workflows: WorkflowView[];
}

export interface MissionControlRuntimeBridge {
  missionInbox?: MissionInboxStore | null;
  agentQueue?: AgentQueueManager | null;
  workspaces?: IsolatedWorkspaceManager | null;
  workflows?: WorkspaceWorkflowRuntimeRef["workflows"] | null;
  runTask?: WorkspaceWorkflowRuntimeRef["runTask"] | null;
}

let attachedRuntime: MissionControlRuntimeBridge | null = null;
let cachedWorkflowViews: WorkflowView[] = [];

function readWorkflowViewsSync(dataDir: string): WorkflowView[] {
  const dir = join(dataDir, "workflows");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const views: WorkflowView[] = [];
  for (const file of entries) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const raw = readFileSync(join(dir, file), "utf8");
      const parsed = WorkflowSpecSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const w = parsed.data;
        views.push({
          id: w.id,
          slug: w.slug,
          name: w.name,
          version: w.version,
          status: w.status,
          mode: w.mode,
          stepCount: w.steps.length,
          updatedAt: w.updatedAt,
        });
      }
    } catch {
      // skip corrupted or non-workflow files
    }
  }
  return views.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function attachMissionControlRuntime(
  runtime: MissionControlRuntimeBridge | null,
): void {
  attachedRuntime = runtime;
  if (!runtime) {
    cachedWorkflowViews = [];
    return;
  }
  if (runtime.workflows) {
    if (runtime.workflows.listSync) {
      try {
        cachedWorkflowViews = runtime.workflows.listSync().map((w) => ({ ...w }));
      } catch {
        // fallback to async list below
      }
    }
    void runtime.workflows
      .list()
      .then((listed) => {
        cachedWorkflowViews = listed.map((w) => ({ ...w }));
      })
      .catch(() => undefined);
  }
}

export function getAttachedMissionControlRuntime(): MissionControlRuntimeBridge | null {
  return attachedRuntime;
}

/** `repair.list`'s answer, as the Repair log card and the notice read it: newest job first. */
export interface RepairListAnswer {
  jobs: (RepairJob & { label: string })[];
  enabled: boolean;
  safeMode: boolean;
  maxAttempts: number;
  /** Her daemon could not read the log this session (Minor 5); unset from one that does not say. */
  historyUnreadable?: boolean;
  /** G23: since when her built-in engine stands in for her brain's server; unset when it does not. */
  engineHold?: { since: number };
}

const JOB_OUTCOMES: ReadonlySet<unknown> = new Set([
  null,
  "fixed",
  "worked_around",
  "gave_up",
  "cancelled",
  "needs_code_fix",
]);
const ATTEMPT_RESULTS: ReadonlySet<unknown> = new Set([
  null,
  "verified",
  "failed",
  "crashed",
  "interrupted",
  "skipped",
]);

function isListedAttempt(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const a = raw as Record<string, unknown>;
  return (
    typeof a.fix === "string" &&
    typeof a.waitMs === "number" &&
    typeof a.startedAt === "number" &&
    ATTEMPT_RESULTS.has(a.result) &&
    typeof a.verify === "object"
  );
}

/** A job as `repair.list` sends it. One from a daemon of another version may not be: left out. */
function isListedJob(raw: unknown): raw is RepairJob & { label?: unknown } {
  if (typeof raw !== "object" || raw === null) return false;
  const j = raw as Record<string, unknown>;
  return (
    typeof j.id === "string" &&
    typeof j.target === "string" &&
    typeof j.startedAt === "number" &&
    (j.endedAt === null || typeof j.endedAt === "number") &&
    JOB_OUTCOMES.has(j.outcome) &&
    (j.detail === undefined || typeof j.detail === "string") &&
    Array.isArray(j.attempts) &&
    j.attempts.every(isListedAttempt)
  );
}

/** The daemon's `repair.list` answer, or null when it is not one. */
export function readRepairList(raw: unknown): RepairListAnswer | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { jobs, enabled, safeMode, maxAttempts, historyUnreadable, engineHold } = raw as Record<
    string,
    unknown
  >;
  if (
    !Array.isArray(jobs) ||
    typeof enabled !== "boolean" ||
    typeof safeMode !== "boolean" ||
    typeof maxAttempts !== "number"
  ) {
    return null;
  }
  return {
    // The daemon labels each job from his live config; one that did not is labelled here.
    jobs: jobs
      .filter(isListedJob)
      .map((job) => ({ ...job, label: typeof job.label === "string" ? job.label : jobLabel(job) })),
    enabled,
    safeMode,
    maxAttempts,
    ...(historyUnreadable === true ? { historyUnreadable: true } : {}),
    ...readEngineHold(engineHold),
  };
}

/** `repair.list`'s engine hold, kept only when it is one: a time it began, and nothing else. */
function readEngineHold(raw: unknown): { engineHold?: { since: number } } {
  if (typeof raw !== "object" || raw === null) return {};
  const { since } = raw as Record<string, unknown>;
  return typeof since === "number" && Number.isFinite(since) ? { engineHold: { since } } : {};
}

/** Jobs the Repair log card shows; it points at `astra repairs` for the rest. */
const REPAIR_LOG_JOBS = 20;
/** Characters of a job's last error the card shows, always in sight; all of it is elsewhere. */
const LAST_ERROR_CHARS = 200;

/**
 * A job's detail as the card's "Last error" line: its first line, cut to `LAST_ERROR_CHARS`, with
 * "…" where anything was left off. The whole text stays in `astra repairs` and the notification.
 * None for a job with no detail.
 */
function lastErrorField(detail: string | undefined): { detail?: string } {
  const lines = (detail ?? "")
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const [first] = lines;
  if (first === undefined) return {};
  // Cut by code point, so a character outside the BMP is never split.
  const chars = [...first];
  if (chars.length > LAST_ERROR_CHARS) {
    const kept = chars.slice(0, LAST_ERROR_CHARS - 1).join("");
    return { detail: `${kept.trimEnd()}…` };
  }
  return { detail: lines.length > 1 ? `${first}…` : first };
}

/**
 * The Repair log card's view of the newest jobs, prepared here from journal fields only: the
 * summary row and the attempt lines are fixed wording, and `detail` (one capped line) is the only
 * free text, for the card to show as text. Older jobs are only counted, so their detail never
 * reaches the page.
 */
export function repairLogView(list: RepairListAnswer, now: number): RepairLogView {
  return {
    enabled: list.enabled,
    safeMode: list.safeMode,
    ...(list.historyUnreadable === true ? { historyUnreadable: true } : {}),
    ...(list.engineHold ? { engineHold: { line: engineHoldLine(list.engineHold.since) } } : {}),
    older: Math.max(0, list.jobs.length - REPAIR_LOG_JOBS),
    jobs: list.jobs.slice(0, REPAIR_LOG_JOBS).map((job) => {
      // A stand-down for a brain too slow on this processor (G25) is not a repair stopped, and
      // its note is no error: its summary row says it all.
      const tooSlow = job.outcome === "cancelled" && job.detail === TOO_SLOW_NOTE;
      return {
        id: job.id,
        label: job.label,
        outcome: tooSlow ? "too_slow" : (job.outcome ?? "running"),
        summary: summaryRow(job, job.label, now, list.maxAttempts),
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        tries: job.attempts.length,
        lines: attemptLines(job),
        ...(tooSlow ? {} : lastErrorField(job.detail)),
      };
    }),
  };
}

/**
 * The desktop notification for one job in `repair.list`, as her daemon's own report makes it: the
 * plainReport of a job that gave up or needs a code fix; null for any other job or none.
 */
export function repairNotice(raw: unknown, jobId: string): string | null {
  const list = readRepairList(raw);
  const job = list?.jobs.find((j) => j.id === jobId);
  if (!list || !job || (job.outcome !== "gave_up" && job.outcome !== "needs_code_fix")) return null;
  return plainReport(job, job.label, list.maxAttempts);
}

/** The attached desktop's notice for a repair that needs him, when her repair log can't be read. */
export const REPAIR_NOTICE_UNREAD =
  "One of her repairs needs you, but her repair log couldn't be read just now. See it in the Workbench's Repair log, or run astra repairs.";

/**
 * Attached, the desktop is the one to tell him that a job gave up or needs a code fix: the notice
 * from her repair log (`repairNotice`), read within its deadline. A log that fails or does not
 * answer in time still tells him, in fixed words, rather than nothing.
 */
export async function attachedRepairNotice(
  list: () => Promise<unknown>,
  jobId: string,
  clock: RepairClock = realClock,
): Promise<string | null> {
  let raw: unknown;
  try {
    raw = await withRepairDeadline("repair.list", list(), clock);
  } catch {
    return REPAIR_NOTICE_UNREAD;
  }
  return repairNotice(raw, jobId);
}

/** G23: the card's Retry did not reach her daemon, or it refused. Fixed words, no paths. */
export const BRAIN_RETRY_FAILED =
  "Her brain's server couldn't be tried again just now. Try again, or run astra repair retry brain.";

/**
 * Her daemon did not answer the card's Retry within `REPAIR_RETRY_DEADLINE_MS`. It may still be
 * doing it, so this says it is not known, and where he will see what came of it.
 */
export const BRAIN_RETRY_LATE =
  "Her daemon didn't answer within a minute, so it isn't known whether her brain's server was tried again. The Repair log will show it.";

/** How long a snapshot waits for her repair log before its card says it is unavailable (Minor 3). */
export const REPAIR_LOG_WAIT_MS = REPAIR_GLANCE_MS;
const LATE = Symbol("late");

/**
 * Her repair log for a snapshot; left out when there is none to read (no self-repair host). A log
 * that has not answered within `waitMs` (a stalled journal, a hung link to her daemon) gives the
 * card an unavailable view, so it never holds up the rest of the snapshot.
 */
export async function readRepairLog(
  repairList: (() => Promise<unknown>) | undefined,
  waitMs = REPAIR_LOG_WAIT_MS,
): Promise<RepairLogView | undefined> {
  if (!repairList) return undefined;
  try {
    const raw = await withinWait(repairList(), waitMs);
    if (raw === LATE) {
      return { enabled: true, safeMode: false, jobs: [], older: 0, unavailable: true };
    }
    const list = readRepairList(raw);
    return list === null ? undefined : repairLogView(list, Date.now());
  } catch {
    return undefined;
  }
}

/** `work`'s answer, or LATE when it has not come within `waitMs`; its timer never outlives it. */
async function withinWait<T>(work: Promise<T>, waitMs: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), waitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- part 3: her code fixes on the Repair log card ----------

/** Her daemon's `repair.codeFix.*` RPCs, as the card's list and buttons reach them. */
export type CodeFixMethod =
  | "repair.codeFix.list"
  | "repair.codeFix.apply"
  | "repair.codeFix.undo"
  | "repair.codeFix.discard"
  | "repair.codeFix.stop"
  | "repair.codeFix.tryAgain"
  | "repair.codeFix.build";
type CodeFixCall = (method: CodeFixMethod, params: Record<string, unknown>) => Promise<unknown>;

/** The channel his click comes on: her window on this PC. Her daemon checks the caller too (R40). */
const PC_CHANNEL = "pc_local_console";
const CODE_FIXES_OFF = "Her code fixes don't run here.";
const CODE_FIX_APPLIED = "Applied. It takes effect at her next start.";
const CODE_FIX_UNDONE = "Undone. That takes effect at her next start.";
const CODE_FIX_DISCARDED = "Discarded her fix.";
const CODE_FIX_STOPPED = "Stopped her work on that fix.";
const CODE_FIX_TRYING_AGAIN = "She will try again while you're away.";
const CODE_FIX_NOTHING_CHANGED =
  "Nothing changed: that fix had already moved on. The Repair log shows how it stands.";
const CODE_FIX_ALREADY_IN_FOLDER =
  "Her fix was already in your folder, so there was nothing to discard. It shows as applied now: Undo takes it out.";
const NOT_A_CODE_FIX = "That isn't one of her code fixes.";
const NO_CODE_FIXES = "Her code fixes are not available.";
const CODE_FIX_ODD_ANSWER =
  "Her daemon's answer wasn't one the card can read. The Repair log shows how it stands.";
const RESTART_NOT_HERE =
  "Restart now is only for when her daemon runs inside the app. Restart her daemon yourself.";

const codeFixViewSchema = z.object({
  id: z.string(),
  state: z.enum(["queued", "working", "ready", "applied", "declined", "gave_up", "cancelled"]),
  summary: z.string(),
  tool: z.string(),
  frame: z.string(),
  errorName: z.string(),
  tries: z.array(
    z.object({
      n: z.number(),
      result: z.enum(["failed", "passed", "interrupted"]).nullable(),
      stage: z.enum(["brain", "isolate", "patch", "verify"]).nullable(),
      summary: z.string().nullable(),
    }),
  ),
  counted: z.number(),
  maxAttempts: z.number(),
  ready: z
    .object({
      diff: z.string(),
      test: z.string(),
      note: z.string(),
      checks: z.array(z.string()),
      brain: z.string(),
      swallowsError: z.boolean(),
      digest: z.string(),
    })
    .optional(),
  applied: z
    .object({ branch: z.string(), detachedHead: z.boolean(), inEffect: z.boolean().optional() })
    .optional(),
  undone: z.object({ commit: z.string(), inEffect: z.boolean().optional() }).optional(),
  detail: z.string().optional(),
});
const codeFixListSchema = z.object({
  enabled: z.boolean(),
  eligible: z.boolean(),
  reason: z.string().optional(),
  waiting: z.string().optional(),
  jobs: z.array(z.unknown()),
});
const jobInput = z.object({ jobId: z.string().min(1) });
const applyInput = jobInput.extend({ digest: z.string().min(1) });
const appliedAnswer = z.object({ kind: z.literal("applied") });
const undoneAnswer = z.object({ kind: z.literal("undone") });
const refusedAnswer = z.object({ kind: z.enum(["refused", "remake"]), reason: z.string() });
const builtAnswer = z.object({ ok: z.boolean(), output: z.string() });
const doneAnswer = z.object({ ok: z.boolean(), applied: z.literal(true).optional() });

/** `repair.codeFix.list`'s answer, or null when it is not one. A job it cannot read is left out. */
export function readCodeFixList(raw: unknown): CodeFixList | null {
  const read = codeFixListSchema.safeParse(raw);
  if (!read.success) return null;
  const { jobs, ...list } = read.data;
  return {
    ...list,
    jobs: jobs.flatMap((job) => {
      const one = codeFixViewSchema.safeParse(job);
      return one.success ? [one.data] : [];
    }),
  };
}

/**
 * The card's code fixes, from her code-fix log's fields. The diff, the test and the note reach
 * the page only while the fix waits for his OK; the detached-HEAD sentence is worded here, as the
 * page cannot import her wording. The page shows all of it as text.
 */
export function codeFixCardView(list: CodeFixList, canRestart: boolean): CodeFixCardView {
  const off = list.enabled && list.eligible ? undefined : (list.reason ?? CODE_FIXES_OFF);
  return {
    ...(off === undefined ? {} : { off }),
    ...(list.waiting === undefined ? {} : { waiting: list.waiting }),
    canRestart,
    jobs: list.jobs.map(({ ready, ...job }) => ({
      ...job,
      toolWords: toolPhrase(job.tool),
      ...(job.state === "ready" && ready !== undefined ? { ready } : {}),
      ...(job.applied?.detachedHead === true
        ? { detachedNote: detachedNote(job.applied.branch) }
        : {}),
      ...(job.applied?.detachedHead === true && job.undone !== undefined
        ? { detachedUndoneNote: detachedUndoneNote() }
        : {}),
    })),
  };
}

/** Her code fixes for a snapshot, within the repair log's wait; none without an answer in time. */
async function readCodeFixCard(
  call: CodeFixCall | undefined,
  canRestart: boolean,
  waitMs = REPAIR_LOG_WAIT_MS,
): Promise<CodeFixCardView | undefined> {
  if (!call) return undefined;
  try {
    const raw = await withinWait(call("repair.codeFix.list", {}), waitMs);
    const list = raw === LATE ? null : readCodeFixList(raw);
    return list === null ? undefined : codeFixCardView(list, canRestart);
  } catch {
    // Her code-fix log could not be read (her daemon logs why), or her daemon has none.
    return undefined;
  }
}

/** A refusal her daemon returned, as its sentence; an answer of no known kind says so. */
function refusalOf(raw: unknown): { ok: boolean; message: string } {
  const refused = refusedAnswer.safeParse(raw);
  return { ok: false, message: refused.success ? refused.data.reason : CODE_FIX_ODD_ANSWER };
}

/** A refusal her daemon threw: its fixed sentence, shown on the card as text. */
function thrownSentence(error: unknown): string {
  const said = error instanceof Error ? error.message.trim() : "";
  return said === "" ? CODE_FIX_NOT_SENT : said;
}

export interface MissionControlSnapshotDeps {
  config: ConfigStore;
  board(): MissionBoard | null;
  approvalDesk(): ApprovalDesk | null;
  memoryStore(): MemoryStore | null;
  episodic(): EpisodicGraph | null;
  orders(): StandingOrders | null;
  skills(): CompiledSkillStore | null;
  traces: TraceKeeper;
  missionInbox?(): MissionInboxStore | null;
  agentQueue?(): AgentQueueManager | null;
  workspaces?(): IsolatedWorkspaceManager | null;
  workflows?(): WorkspaceWorkflowRuntimeRef["workflows"] | null;
}

export interface MissionControlDeps extends MissionControlSnapshotDeps {
  appOrigin: string;
  dataDir(): string;
  workspaceDir: string;
  /** Where replay bundles are looked for; her exports folder when not given. */
  replaysDir?(): string;
  recall(): Recall | null;
  brain(): Brain | null;
  attachedClient?(): AttachedDaemonClient | null;
  /** Her daemon's `repair.list` answer, for the Repair log card; no card without it. */
  repairList?(): Promise<unknown>;
  /** G23: `repair.retry` of her brain, the card's Retry: her replies go back to her server. */
  retryBrainRepair?(): Promise<unknown>;
  /** The clock the Retry's deadline runs on (tests pin it). */
  repairClock?: RepairClock;
  /** Part 3: her daemon's `repair.codeFix.*` RPCs, for the Repair log card's code fixes. */
  codeFixCall?: CodeFixCall;
  /** True while her daemon runs inside this app, not as a separate one: Restart now shows then. */
  daemonEmbedded?(): boolean;
  /** Quits the app cleanly, through its shutdown, and starts it again (Restart now, R56). */
  relaunchApp?(): void;
  runTask?: WorkspaceWorkflowRuntimeRef["runTask"];
  /** External sender-authorization guard provided by the single Workbench window controller. */
  isAuthorizedSender?(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
}

function summarizeOrderTarget(order: StandingOrder): string {
  return describeCheck(order.check);
}

function gateToReplayDecision(gate: CallGate | undefined, asked: boolean): ReplayDecision {
  if (gate === "refused") return "blocked";
  if (gate === "ask-allowed" || gate === "ask-declined") return "ask";
  if (gate === "allow") return "allow";
  return asked ? "ask" : "allow";
}

function safeParseArgs(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON or truncated trace inputs are treated as empty args.
  }
  return {};
}

function stableTurnId(trace: TurnTrace, index: number): string {
  const hash = createHash("sha1")
    .update(`${trace.at}\n${index}\n${trace.said.slice(0, 120)}`)
    .digest("hex")
    .slice(0, 10);
  return `turn-${index + 1}-${hash}`;
}

export function tracesToReplaySnapshots(traces: readonly TurnTrace[]): ReplaySnapshot[] {
  const snapshots: ReplaySnapshot[] = [];
  for (let i = 0; i < traces.length; i += 1) {
    const trace = traces[i];
    if (!trace || trace.withheld) continue;
    snapshots.push({
      version: 1,
      id: stableTurnId(trace, i),
      recordedAt: trace.at,
      prompt: trace.said,
      offeredTools: [...trace.offered],
      trace: {
        ...trace,
        offered: [...trace.offered],
        calls: trace.calls.map((c) => ({ ...c })),
        checks: trace.checks.map((ck) => ({ ...ck })),
      },
      verdicts: trace.calls.map((call) => ({
        tool: call.tool,
        args: safeParseArgs(call.input),
        expectedDecision: gateToReplayDecision(call.gate, call.asked),
      })),
    });
  }
  return snapshots;
}

function buildStepDiffPreview(command: string, output: string, prevOutput: string): string | null {
  const cleanOut = output.trim();
  if (!cleanOut && !prevOutput.trim()) return null;
  if (prevOutput.trim()) {
    const diff = compareText(prevOutput.trim(), cleanOut, { context: 2, maxLines: 24 });
    if (!diff.same && diff.text) return diff.text;
  }
  if (!cleanOut) return null;
  const cmdDiff = compareText(`$ ${command}`, `$ ${command}\n${cleanOut}`, {
    context: 1,
    maxLines: 20,
  });
  return cmdDiff.text || cleanOut.slice(0, 500);
}

/** Builds a serializable Mission Control snapshot from live core stores without side effects. */
export function buildMissionControlSnapshot(
  deps: MissionControlSnapshotDeps,
  now = new Date(),
  workflowViewsOverride?: readonly WorkflowView[],
  remoteOverride?: {
    missions?: readonly DurableMission[];
    pendingCards?: readonly ApprovalCard[];
    missionInbox?: MissionInboxSnapshot | null;
  },
): MissionControlM4Snapshot {
  const pendingCards = remoteOverride?.pendingCards ?? deps.approvalDesk()?.allCards() ?? [];
  const cardByMissionId = new Map<string, string>();
  for (const card of pendingCards) {
    if (!cardByMissionId.has(card.missionId)) {
      cardByMissionId.set(card.missionId, card.id);
    }
  }

  const missions: MissionDagView[] = (remoteOverride?.missions ?? deps.board()?.list() ?? []).map((mission) => {
    const nodes: MissionStepNodeView[] = mission.steps.map((step, idx) => {
      const prevOutput = idx > 0 ? (mission.steps[idx - 1]?.output ?? "") : "";
      const approvedSummary = step.approved
        ? `Approved ${step.approved.by.from === "pc" ? "at PC" : `on ${step.approved.by.name}`} (${step.approved.at.slice(0, 19).replace("T", " ")})`
        : null;
      return {
        index: idx,
        title: step.title,
        where: step.where,
        whereName: step.whereName,
        command: step.command,
        state: step.state,
        retries: step.retries,
        tried: step.tried,
        outputPreview: step.output.slice(-600),
        finishedAt: step.finishedAt,
        approvedSummary,
        diffPreview: buildStepDiffPreview(step.command, step.output, prevOutput),
      };
    });

    const pendingApprovalId = cardByMissionId.get(mission.id) ?? null;
    const isTerminal = mission.state === "completed" || mission.state === "cancelled";
    const canPauseOrCancel = !isTerminal;
    const canResume = mission.state === "blocked";
    const canRollback =
      mission.steps.length > 0 &&
      mission.steps.some((step) => step.state !== "waiting");

    return {
      id: mission.id,
      title: mission.title,
      goal: mission.goal,
      state: mission.state,
      createdAt: mission.createdAt,
      finishedAt: mission.finishedAt,
      note: mission.note,
      yieldToGames: mission.yieldToGames,
      pinnedToDevices: Boolean(mission.pinnedToDevices),
      wakeDescription: mission.wake ? describeWake(mission.wake) : null,
      nodes,
      edges: buildMissionDagEdges(mission.steps),
      thread: [...(mission.thread ?? [])].slice(-25),
      pendingApprovalId,
      canApprove: pendingApprovalId !== null && mission.state === "awaiting_approval",
      canPauseOrCancel,
      canResume,
      canRollback,
    };
  });

  const memories: MemoryInspectorItem[] = (deps.memoryStore()?.all() ?? []).map((mem) => ({
    id: mem.id,
    kind: mem.kind,
    text: mem.text,
    points: [...mem.points],
    tags: [...mem.tags],
    createdAt: mem.createdAt,
    updatedAt: mem.updatedAt,
    hits: mem.hits,
    pinned: Boolean(mem.pinned),
    source: inferMemorySource(mem),
    whyRemembered: explainWhyRemembered(mem),
    ...(mem.namespace ? { namespace: mem.namespace } : {}),
  }));

  const episodic = deps.episodic();
  const episodes: EpisodeInspectorItem[] = (episodic?.listRecent(60) ?? []).map((ep) => ({
    id: ep.id,
    at: ep.at,
    kind: ep.kind,
    contextBucket: ep.contextBucket,
    activeApp: ep.activeApp,
    mode: ep.mode,
    summary: ep.summary,
    actionKey: ep.actionKey,
  }));
  const thresholds = episodic?.listThresholds() ?? [];

  const orderList = deps.orders()?.list() ?? [];
  const standingOrders: StandingOrderInspectorItem[] = orderList.map((order) => ({
    id: order.id,
    title: order.title,
    target: summarizeOrderTarget(order),
    everyMinutes: order.everyMinutes,
    conditionSummary: describeCondition(order),
    lastCheckedAt: order.lastCheckedAt,
    held: Boolean(order.held),
  }));

  const skillList = deps.skills()?.list() ?? [];
  const compiledSkills: CompiledSkillInspectorItem[] = skillList.map((skill) => ({
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    status: skill.status,
    requiredCapabilities: [...skill.requiredCapabilities],
    stepCount: skill.steps.length,
    updatedAt: skill.updatedAt,
    driftReason: skill.driftReason,
  }));

  const auditReport = auditSecurityRules({
    config: deps.config.value,
    standingOrders: orderList,
    compiledSkills: skillList,
  });
  const policyGraph = buildPolicyConflictGraph({
    ok: auditReport.ok,
    counts: auditReport.counts,
    findings: auditReport.findings,
    orderIds: orderList.map((o) => o.id),
    skillSlugs: skillList.map((s) => s.slug),
  });

  const recentTraces = deps.traces.list().filter((t) => !t.withheld);
  const recentTurns: ReplayTurnView[] = recentTraces.map((trace, idx) => ({
    id: stableTurnId(trace, idx),
    at: trace.at,
    said: trace.said.slice(0, 240),
    brain: trace.brain,
    offered: [...trace.offered],
    calls: trace.calls.map((c) => ({
      tool: c.tool,
      outcome: c.outcome,
      ...(c.gate ? { gate: c.gate } : {}),
      asked: c.asked,
      ms: c.ms,
    })),
    replyPreview: trace.reply.slice(0, 240),
    checks: trace.checks.length,
  }));

  const defaultRt = getDefaultWorkspaceWorkflowRuntime();
  const inboxStore = deps.missionInbox?.() ?? attachedRuntime?.missionInbox ?? getDefaultMissionInbox();
  const queueMgr = deps.agentQueue?.() ?? attachedRuntime?.agentQueue ?? defaultRt?.agentQueue ?? null;
  const wsMgr = deps.workspaces?.() ?? attachedRuntime?.workspaces ?? defaultRt?.workspaces ?? null;

  const agentQueue: AgentQueueItemView[] = (queueMgr?.listSync() ?? []).map((j) => ({
    id: j.id,
    title: j.title,
    task: j.task,
    priority: j.priority,
    state: j.state,
    status: j.status,
    ...(j.workspaceId ? { workspaceId: j.workspaceId } : {}),
    ...(j.workflowId ? { workflowId: j.workflowId } : {}),
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    ...(j.error ? { error: j.error } : {}),
    ...(j.note ? { note: j.note } : {}),
  }));

  const workspaces: WorkspaceView[] = (wsMgr?.listSync() ?? []).map((ws) => ({
    id: ws.id,
    name: ws.name,
    backend: ws.backend,
    status: ws.status,
    state: ws.state,
    control: ws.control,
    ...(ws.display ? { display: ws.display } : {}),
    ...(ws.waylandDisplay ? { waylandDisplay: ws.waylandDisplay } : {}),
    width: ws.width,
    height: ws.height,
    updatedAt: ws.updatedAt,
  }));

  const workflows: WorkflowView[] = workflowViewsOverride
    ? [...workflowViewsOverride]
    : [...cachedWorkflowViews];

  const missionInboxSnapshot = remoteOverride?.missionInbox ?? inboxStore?.snapshot() ?? null;

  return {
    generatedAt: now.toISOString(),
    ...(missionInboxSnapshot ? { missionInbox: missionInboxSnapshot } : {}),
    missions,
    memories,
    episodes,
    thresholds,
    standingOrders,
    compiledSkills,
    policyGraph,
    recentTurns,
    agentQueue,
    workspaces,
    workflows,
  };
}

export interface MissionControlIpcController {
  registerIpc(): void;
}

export function createMissionControlIpc(deps: MissionControlDeps): MissionControlIpcController {
  let ipcRegistered = false;

  function fromMissionControlWindow(
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ): boolean {
    return deps.isAuthorizedSender ? deps.isAuthorizedSender(event) : false;
  }

  function defaultPolicyContext(): PolicyContext {
    return (
      deps.brain()?.standingPolicy() ?? {
        workspace: deps.workspaceDir,
        privateDirs: herPrivateDirs(deps.dataDir(), deps.workspaceDir),
        handsOff: deps.config.value.handsOff,
        maySeeScreen: deps.config.value.sight.withoutAsking,
        machines: () => deps.config.value.fleet.machines,
      }
    );
  }

  function runPolicyVerify(): PolicyConflictGraph {
    const orderList = deps.orders()?.list() ?? [];
    const skillList = deps.skills()?.list() ?? [];
    const audit = auditSecurityRules({
      config: deps.config.value,
      standingOrders: orderList,
      compiledSkills: skillList,
    });
    return buildPolicyConflictGraph({
      ok: audit.ok,
      counts: audit.counts,
      findings: audit.findings,
      orderIds: orderList.map((o) => o.id),
      skillSlugs: skillList.map((s) => s.slug),
    });
  }

  function registerIpc(): void {
    if (ipcRegistered) return;
    ipcRegistered = true;

    const resolveQueueMgr = (): AgentQueueManager | null =>
      deps.agentQueue?.() ??
      attachedRuntime?.agentQueue ??
      getDefaultWorkspaceWorkflowRuntime()?.agentQueue ??
      null;
    const resolveWorkspaceMgr = (): IsolatedWorkspaceManager | null =>
      deps.workspaces?.() ??
      attachedRuntime?.workspaces ??
      getDefaultWorkspaceWorkflowRuntime()?.workspaces ??
      null;
    const resolveWorkflowRt = (): WorkspaceWorkflowRuntimeRef["workflows"] | null =>
      deps.workflows?.() ??
      attachedRuntime?.workflows ??
      getDefaultWorkspaceWorkflowRuntime()?.workflows ??
      null;
    const resolveTaskRunner = (): NonNullable<WorkspaceWorkflowRuntimeRef["runTask"]> | null =>
      deps.runTask ??
      attachedRuntime?.runTask ??
      getDefaultWorkspaceWorkflowRuntime()?.runTask ??
      null;

    const withRepairs = (
      snapshot: MissionControlM4Snapshot | Promise<MissionControlM4Snapshot>,
    ): MissionControlM4Snapshot | Promise<MissionControlM4Snapshot> =>
      deps.repairList
        ? Promise.all([
            snapshot,
            readRepairLog(deps.repairList),
            readCodeFixCard(
              deps.codeFixCall,
              deps.daemonEmbedded?.() === true && deps.relaunchApp !== undefined,
            ),
          ]).then(([built, repairs, codeFixes]) =>
            repairs
              ? { ...built, repairs: codeFixes ? { ...repairs, codeFixes } : repairs }
              : built,
          )
        : snapshot;

    ipcMain.handle(
      "mc:snapshot",
      (event): MissionControlM4Snapshot | Promise<MissionControlM4Snapshot> => {
        if (!fromMissionControlWindow(event)) {
          throw new Error("Unauthorized IPC sender for Mission Control.");
        }
        const wfRt = resolveWorkflowRt();
        if (wfRt?.listSync) {
          try {
            cachedWorkflowViews = wfRt.listSync().map((w) => ({ ...w }));
          } catch {
            // fallback below
          }
        } else if (wfRt) {
          const diskViews = readWorkflowViewsSync(deps.dataDir());
          if (diskViews.length > 0) {
            cachedWorkflowViews = diskViews;
          }
          void wfRt
            .list()
            .then((listed) => {
              cachedWorkflowViews = listed.map((w) => ({ ...w }));
            })
            .catch(() => undefined);
        } else if (cachedWorkflowViews.length === 0) {
          const diskViews = readWorkflowViewsSync(deps.dataDir());
          if (diskViews.length > 0) {
            cachedWorkflowViews = diskViews;
          }
        }
        const remote = deps.attachedClient?.();
        if (!deps.board() && remote) {
          const localInbox =
            deps.missionInbox?.() ?? attachedRuntime?.missionInbox ?? getDefaultMissionInbox();
          const remoteSnapshot = Promise.all([
            remote.listMissions().catch(() => null),
            localInbox ? Promise.resolve(null) : remote.getMissionInbox().catch(() => null),
          ]).then(([remoteMissions, remoteInbox]) =>
            buildMissionControlSnapshot(
              deps,
              new Date(),
              cachedWorkflowViews,
              remoteMissions || remoteInbox?.inbox
                ? {
                    ...(remoteMissions
                      ? {
                          missions: remoteMissions.missions,
                          pendingCards: remoteMissions.pendingApprovals,
                        }
                      : {}),
                    ...(remoteInbox?.inbox ? { missionInbox: remoteInbox.inbox } : {}),
                  }
                : undefined,
            ),
          );
          return withRepairs(remoteSnapshot);
        }
        return withRepairs(buildMissionControlSnapshot(deps, new Date(), cachedWorkflowViews));
      },
    );

    ipcMain.handle(
      "mc:mission-action",
      async (
        event,
        id: string,
        action: MissionControlAction | string,
      ): Promise<MissionControlActionResult> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        if (typeof id !== "string" || !id.trim()) {
          return { ok: false, message: "Invalid mission ID." };
        }
        if (typeof action === "string" && action.startsWith("inbox:")) {
          const inbox =
            deps.missionInbox?.() ?? attachedRuntime?.missionInbox ?? getDefaultMissionInbox();
          const remote = !inbox ? deps.attachedClient?.() : null;
          if (!inbox && !remote) return { ok: false, message: "Mission Inbox unavailable." };
          const sub = action.slice("inbox:".length);
          const taskId = id === "active" ? undefined : id;
          const runInboxAct = (req: MissionInboxActRequest) => {
            if (inbox) return inbox.act(req, { source: "desktop" });
            if (remote) return remote.actMissionInbox(req);
            throw new Error("Mission Inbox unavailable.");
          };
          try {
            if (sub === "where_were_we") {
              const res = await runInboxAct({ action: "where_were_we", taskId });
              return { ok: res.ok, message: res.message, result: res };
            }
            if (sub === "stop") {
              const res = await runInboxAct({ action: "stop", taskId });
              return { ok: res.ok, message: res.message, result: res };
            }
            if (sub === "undo") {
              const res = await runInboxAct({ action: "undo", taskId });
              return { ok: res.ok, message: res.message, result: res };
            }
            if (sub.startsWith("decide:")) {
              const rest = sub.slice("decide:".length);
              const colon = rest.indexOf(":");
              const verdict = colon >= 0 ? rest.slice(0, colon) : rest;
              const afterVerdict = colon >= 0 ? rest.slice(colon + 1) : "";
              const optColon = afterVerdict.indexOf(":");
              const rawDecisionId = optColon >= 0 ? afterVerdict.slice(0, optColon) : afterVerdict;
              const rawOption = optColon >= 0 ? afterVerdict.slice(optColon + 1) : "";
              const safeDecode = (s: string): string => {
                try {
                  return decodeURIComponent(s);
                } catch {
                  return s;
                }
              };
              const decisionId = rawDecisionId ? safeDecode(rawDecisionId) : undefined;
              const option = rawOption ? safeDecode(rawOption) : undefined;
              const res = await runInboxAct({
                action: "decide",
                taskId,
                ...(decisionId ? { decisionId } : {}),
                allow: verdict !== "deny",
                ...(option ? { option } : {}),
              });
              return { ok: res.ok, message: res.message, result: res };
            }
            return { ok: false, message: `Unknown inbox action "${sub}".` };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
        }
        if (typeof action === "string" && action.startsWith("queue:")) {
          const q = resolveQueueMgr();
          if (!q) return { ok: false, message: "Agent queue unavailable." };
          const sub = action.slice("queue:".length);
          try {
            if (sub === "pause") {
              await q.pause(id);
              return { ok: true, message: `Paused queue job ${id}.` };
            }
            if (sub === "resume") {
              const job = await q.resume(id);
              const message =
                job.state === "waiting_approval" && job.note
                  ? job.note
                  : `Resumed queue job ${id}.`;
              return { ok: true, message };
            }
            if (sub === "cancel") {
              await q.cancel(id);
              return { ok: true, message: `Cancelled queue job ${id}.` };
            }
            if (sub === "enqueue" || sub.startsWith("enqueue:")) {
              const prioRaw = sub.startsWith("enqueue:")
                ? Number(sub.slice("enqueue:".length))
                : undefined;
              const priority =
                prioRaw !== undefined && Number.isFinite(prioRaw) ? prioRaw : undefined;
              const job = await q.enqueue({
                ...(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) ? { id } : {}),
                title: id,
                ...(priority !== undefined ? { priority } : {}),
              });
              return { ok: true, message: `Enqueued job ${job.id}.`, result: job };
            }
            return { ok: false, message: `Unknown queue action "${sub}".` };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
        }
        if (typeof action === "string" && action.startsWith("workspace:")) {
          const ws = resolveWorkspaceMgr();
          if (!ws) return { ok: false, message: "Isolated workspace manager unavailable." };
          const sub = action.slice("workspace:".length);
          try {
            if (sub === "create") {
              const created = await ws.create({ name: id });
              return { ok: true, message: `Created workspace ${created.id}.` };
            }
            if (sub === "watch") {
              await ws.watch(id);
              return { ok: true, message: `Watching workspace ${id}.` };
            }
            if (sub === "takeover") {
              await ws.takeover(id);
              return { ok: true, message: `User takeover active on workspace ${id}.` };
            }
            if (sub === "handback") {
              await ws.handback(id);
              return { ok: true, message: `Handed back workspace ${id} to agent.` };
            }
            if (sub === "stop") {
              await ws.stop(id);
              return { ok: true, message: `Stopped workspace ${id}.` };
            }
            return { ok: false, message: `Unknown workspace action "${sub}".` };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
        }
        if (typeof action === "string" && action.startsWith("workflow:")) {
          const wf = resolveWorkflowRt();
          if (!wf) return { ok: false, message: "Workflow runner unavailable." };
          const sub = action.slice("workflow:".length);
          try {
            if (sub === "run") {
              const res = (await wf.run(id, {})) as { ok?: boolean; llmCalls?: number; reason?: string };
              try {
                cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
              } catch {
                // ignore refresh failure
              }
              return {
                ok: Boolean(res?.ok),
                message: res?.ok
                  ? `Workflow ${id} completed (llmCalls=${String(res.llmCalls ?? 0)}).`
                  : (res?.reason ?? `Workflow ${id} failed.`),
                result: res,
              };
            }
            if (sub === "cancel") {
              if (!wf.cancel) return { ok: false, message: "Workflow cancel unavailable." };
              const { cancelled } = await wf.cancel(id);
              return cancelled.length > 0
                ? { ok: true, message: `Cancelled the run of workflow ${id}.`, result: cancelled }
                : { ok: false, message: `Workflow ${id} is not running.` };
            }
            if (sub === "ratify") {
              if (!wf.ratifyWorkflow) {
                return { ok: false, message: "Workflow ratification unavailable." };
              }
              const spec = await wf.ratifyWorkflow(id);
              try {
                cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
              } catch {
                // ignore refresh failure
              }
              return { ok: true, message: `Ratified workflow ${id}.`, result: spec };
            }
            if (sub === "remove") {
              // Removal deletes the saved task; an older runtime that cannot remove says so.
              if (!wf.removeWorkflow)
                return { ok: false, message: "Workflow removal unavailable." };
              const removed = await wf.removeWorkflow(id);
              try {
                cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
              } catch {
                // ignore refresh failure
              }
              return removed
                ? { ok: true, message: `Removed workflow ${id}.` }
                : { ok: false, message: `No workflow ${id}.` };
            }
            if (sub === "export") {
              const bundleJson = await wf.exportWorkflow(id);
              return {
                ok: true,
                message: `Exported signed bundle for ${id}.`,
                result: bundleJson,
              };
            }
            return { ok: false, message: `Unknown workflow action "${sub}".` };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
        }
        const board = deps.board();
        if (!board) {
          const remote = deps.attachedClient?.();
          if (
            remote &&
            (action === "approve" ||
              action === "pause" ||
              action === "resume" ||
              action === "cancel" ||
              action === "rollback")
          ) {
            return await remote.missionAction(id, action).catch((error: unknown) => ({
              ok: false,
              message: error instanceof Error ? error.message : String(error),
            }));
          }
          return { ok: false, message: "Mission board not initialized." };
        }

        switch (action) {
          case "approve": {
            const desk = deps.approvalDesk();
            const card = desk?.allCards().find((c) => c.missionId === id);
            if (!desk || !card) {
              return { ok: false, message: "No open approval question for this mission." };
            }
            const ok = desk.answerFromPc(card.id, true);
            return {
              ok,
              message: ok ? "Approved step from Mission Control." : "Approval card was already answered.",
            };
          }
          case "pause": {
            const ok = await board.pause(id);
            return { ok, message: ok ? "Mission paused at checkpoint." : "Mission cannot be paused." };
          }
          case "resume": {
            const ok = await board.resume(id);
            return { ok, message: ok ? "Mission resumed." : "Mission is not blocked/paused." };
          }
          case "cancel": {
            const outcome = await board.cancel(id, { from: "pc" });
            return { ok: outcome === "cancelled", message: describeCancelOutcome(outcome) };
          }
          case "rollback": {
            const ok = await board.rollback(id);
            return { ok, message: ok ? "Rolled back to checkpoint." : "Nothing to roll back." };
          }
          default:
            return { ok: false, message: "Unknown mission action." };
        }
      },
    );

    ipcMain.handle(
      "mc:brain-server-retry",
      async (event): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const retry = deps.retryBrainRepair;
        if (!retry) return { ok: false, message: "Self-repair is not available." };
        try {
          await withRepairDeadline("repair.retry", retry(), deps.repairClock ?? realClock);
          return { ok: true, message: "Trying her brain's server again." };
        } catch (error) {
          if (error instanceof RepairCallLate) {
            console.warn("[repairs] her daemon did not answer the card's Retry:", error.message);
            return { ok: false, message: BRAIN_RETRY_LATE };
          }
          // Fixed words on the card: an error can name a file, and the card shows no paths.
          console.warn("[repairs] her brain's server was not tried again:", error);
          return { ok: false, message: BRAIN_RETRY_FAILED };
        }
      },
    );

    // Part 3: the Repair log card's code-fix buttons. From his Workbench window only, checked
    // before any call to her daemon; each call states the PC's channel. A refusal her daemon
    // returns or throws comes back as its sentence, for the card's status line.
    const codeFix = async (
      event: Electron.IpcMainInvokeEvent,
      act: (call: CodeFixCall) => Promise<{ ok: boolean; message: string }>,
    ): Promise<{ ok: boolean; message: string }> => {
      if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
      const call = deps.codeFixCall;
      if (!call) return { ok: false, message: NO_CODE_FIXES };
      try {
        return await act(call);
      } catch (error) {
        return { ok: false, message: thrownSentence(error) };
      }
    };
    const jobOf = (input: unknown): string | null => {
      const read = jobInput.safeParse(input);
      return read.success ? read.data.jobId : null;
    };

    ipcMain.handle("mc:code-fix-apply", (event, input: unknown) =>
      codeFix(event, async (call) => {
        const read = applyInput.safeParse(input);
        if (!read.success) return { ok: false, message: NOT_A_CODE_FIX };
        // The digest of the fix his card drew (D3): never looked up again here.
        const { jobId, digest } = read.data;
        const answer = await call("repair.codeFix.apply", { jobId, digest, channel: PC_CHANNEL });
        return appliedAnswer.safeParse(answer).success
          ? { ok: true, message: CODE_FIX_APPLIED }
          : refusalOf(answer);
      }),
    );
    ipcMain.handle("mc:code-fix-undo", (event, input: unknown) =>
      codeFix(event, async (call) => {
        const jobId = jobOf(input);
        if (jobId === null) return { ok: false, message: NOT_A_CODE_FIX };
        const answer = await call("repair.codeFix.undo", { jobId, channel: PC_CHANNEL });
        return undoneAnswer.safeParse(answer).success
          ? { ok: true, message: CODE_FIX_UNDONE }
          : refusalOf(answer);
      }),
    );
    for (const [channel, method, done] of [
      ["mc:code-fix-discard", "repair.codeFix.discard", CODE_FIX_DISCARDED],
      ["mc:code-fix-stop", "repair.codeFix.stop", CODE_FIX_STOPPED],
      ["mc:code-fix-try-again", "repair.codeFix.tryAgain", CODE_FIX_TRYING_AGAIN],
    ] as const) {
      ipcMain.handle(channel, (event, input: unknown) =>
        codeFix(event, async (call) => {
          const jobId = jobOf(input);
          if (jobId === null) return { ok: false, message: NOT_A_CODE_FIX };
          // Her daemon says whether anything changed; a job in no state for it changes nothing (T12-292).
          const said = doneAnswer.safeParse(await call(method, { jobId, channel: PC_CHANNEL }));
          if (!said.success) return { ok: false, message: CODE_FIX_ODD_ANSWER };
          // A Discard that found her fix already in his folder recorded it applied (close round).
          if (said.data.applied === true) return { ok: false, message: CODE_FIX_ALREADY_IN_FOLDER };
          return said.data.ok
            ? { ok: true, message: done }
            : { ok: false, message: CODE_FIX_NOTHING_CHANGED };
        }),
      );
    }
    ipcMain.handle("mc:code-fix-restart", (event) =>
      codeFix(event, async (call) => {
        const relaunch = deps.relaunchApp;
        if (deps.daemonEmbedded?.() !== true || !relaunch) {
          return { ok: false, message: RESTART_NOT_HERE };
        }
        return buildThenRelaunch({
          build: async () => {
            const built = builtAnswer.safeParse(
              await call("repair.codeFix.build", { channel: PC_CHANNEL }),
            );
            return built.success ? built.data : { ok: false, output: "" };
          },
          relaunch,
        });
      }),
    );

    ipcMain.handle(
      "mc:memory-upsert",
      async (
        event,
        input: { id?: string; kind: MemoryKind; text: string },
      ): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const memStore = deps.memoryStore();
        if (!memStore) return { ok: false, message: "Memory store unavailable." };
        const cleanText = typeof input?.text === "string" ? input.text.trim() : "";
        if (!cleanText) return { ok: false, message: "Memory text cannot be empty." };

        if (input.id) {
          const updated = await memStore.update(input.id, cleanText);
          if (!updated) return { ok: false, message: "Memory entry not found." };
          void deps.recall()?.warm().catch(() => undefined);
          deps.brain()?.markInstructionsDirty();
          return { ok: true, message: "Updated memory entry." };
        }
        const saved = await memStore.save({ kind: input.kind, text: cleanText });
        void deps.recall()?.warm().catch(() => undefined);
        deps.brain()?.markInstructionsDirty();
        return { ok: true, message: saved.merged ? "Merged into existing memory." : "Saved new memory." };
      },
    );

    ipcMain.handle(
      "mc:memory-pin",
      async (event, id: string, pinned: boolean): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const memStore = deps.memoryStore();
        if (!memStore) return { ok: false, message: "Memory store unavailable." };
        const updated = await memStore.pin(id, Boolean(pinned));
        if (!updated) return { ok: false, message: "Memory entry not found." };
        deps.brain()?.markInstructionsDirty();
        return { ok: true, message: updated.pinned ? "Pinned memory." : "Unpinned memory." };
      },
    );

    ipcMain.handle(
      "mc:memory-delete",
      async (event, id: string): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const memStore = deps.memoryStore();
        if (!memStore) return { ok: false, message: "Memory store unavailable." };
        const removed = await memStore.forget(id);
        if (removed) {
          deps.recall()?.drop([id]);
          deps.brain()?.markInstructionsDirty();
        }
        return { ok: removed, message: removed ? "Deleted memory entry." : "Memory entry not found." };
      },
    );

    ipcMain.handle(
      "mc:episode-delete",
      (event, id: number): { ok: boolean; message: string } => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const episodic = deps.episodic();
        if (!episodic) return { ok: false, message: "Episodic graph unavailable." };
        const ok = episodic.deleteEpisode(id);
        return { ok, message: ok ? "Deleted episode." : "Episode not found." };
      },
    );

    ipcMain.handle(
      "mc:order-cancel",
      async (event, id: string): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const orderStore = deps.orders();
        if (!orderStore) return { ok: false, message: "Standing orders unavailable." };
        const ok = await orderStore.cancel(id);
        return { ok, message: ok ? "Standing order cancelled." : "Standing order not found." };
      },
    );

    ipcMain.handle(
      "mc:skill-action",
      async (event, id: string, action: "ratify" | "revoke"): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) return { ok: false, message: "Unauthorized caller." };
        const skillStore = deps.skills();
        if (!skillStore) return { ok: false, message: "Compiled skills store unavailable." };
        try {
          if (action === "ratify") {
            const skill = await skillStore.ratify(id);
            return { ok: true, message: `Ratified skill "${skill.slug}".` };
          }
          const skill = await skillStore.revoke(id);
          return { ok: true, message: `Revoked skill "${skill.slug}".` };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle("mc:policy-verify", (event): PolicyConflictGraph => {
      if (!fromMissionControlWindow(event)) {
        throw new Error("Unauthorized caller.");
      }
      return runPolicyVerify();
    });

    ipcMain.handle(
      "mc:replay-inspect",
      async (event, bundlePath?: string): Promise<ReplayInspectResult> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, report: null, message: "Unauthorized caller." };
        }
        const ctx = defaultPolicyContext();
        try {
          let snapshots: ReplaySnapshot[];
          if (typeof bundlePath === "string" && bundlePath.trim()) {
            // Replay bundles are readable files: looked for in her exports folder.
            const allowedRoot = resolve(
              deps.replaysDir?.() ?? replaysDir(exportsDir(deps.workspaceDir)),
            );
            const target = resolve(allowedRoot, bundlePath.trim());
            const rootReal = existsSync(allowedRoot) ? realpathSync(allowedRoot) : allowedRoot;
            const targetReal = existsSync(target) ? realpathSync(target) : target;
            if (!isInside(target, allowedRoot) || !isInside(targetReal, rootReal)) {
              return {
                ok: false,
                report: null,
                message: `Refused replay path outside ${allowedRoot}.`,
              };
            }
            snapshots = await loadReplayBundle(targetReal);
          } else {
            snapshots = tracesToReplaySnapshots(deps.traces.list());
          }
          const report = await replaySession(snapshots, ctx);
          return {
            ok: true,
            report,
            message:
              report.totalTurns === 0
                ? "No non-withheld turns available to replay yet."
                : `Replayed ${report.totalTurns} turn(s), ${report.totalCalls} call(s): ${report.matched} matched, ${report.drifted} drifted.`,
          };
        } catch (error) {
          return {
            ok: false,
            report: null,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle(
      "mc:queue-action",
      async (
        event,
        req: {
          action: "enqueue" | "pause" | "resume" | "cancel";
          id?: string;
          title?: string;
          task?: string;
          workflowId?: string;
          params?: Record<string, unknown>;
          priority?: number;
          workspaceId?: string;
          dryRun?: boolean;
          approvedStepIds?: string[];
        },
      ): Promise<{ ok: boolean; message: string; job?: unknown }> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const q = resolveQueueMgr();
        if (!q) return { ok: false, message: "Agent queue unavailable." };
        try {
          if (req.action === "enqueue") {
            const wfRt = resolveWorkflowRt();
            const workflowId = req.workflowId?.trim();
            const taskStr = req.task?.trim();
            if (workflowId && !wfRt) {
              return {
                ok: false,
                message: `Workflow runtime unavailable for "${workflowId}".`,
              };
            }
            const taskRunner = taskStr && !workflowId ? resolveTaskRunner() : null;
            if (taskStr && !workflowId && !taskRunner) {
              return {
                ok: false,
                message: "Task runner unavailable for queued task.",
              };
            }
            // Step approvals are bound now, to what the steps hold when the job is queued: the
            // job may run much later, and an edit made meanwhile must not ride on them.
            const approvedStepIds =
              workflowId && wfRt && req.approvedStepIds
                ? wfRt.bindStepApprovals
                  ? await wfRt.bindStepApprovals(workflowId, req.params, req.approvedStepIds)
                  : req.approvedStepIds
                : undefined;
            // Where an earlier run of this job got to, with what it had read: a resume carries
            // on from the next step and judges it as the unbroken run would have.
            let checkpoint: WorkflowRunCheckpoint | undefined;
            const run =
              workflowId && wfRt
                ? async ({
                    signal,
                    noteOutsideText,
                  }: {
                    signal: AbortSignal;
                    noteOutsideText: () => void;
                  }) => {
                    const res = (await wfRt.run(workflowId, req.params ?? {}, {
                      ...(req.dryRun !== undefined ? { dryRun: req.dryRun } : {}),
                      ...(approvedStepIds ? { approvedStepIds } : {}),
                      signal,
                      onOutsideText: noteOutsideText,
                      ...(checkpoint ? { resumeFrom: checkpoint } : {}),
                      onCheckpoint: (saved) => {
                        checkpoint = saved;
                      },
                    })) as { ok?: boolean; reason?: string };
                    if (res && res.ok === false) {
                      throw new Error(res.reason ?? `Workflow "${workflowId}" failed.`);
                    }
                    return res;
                  }
                : taskStr && taskRunner
                  ? async ({
                      job,
                      signal,
                      noteOutsideText,
                    }: {
                      job: { id: string };
                      signal: AbortSignal;
                      noteOutsideText: () => void;
                    }) =>
                      // No window control sends a task here: nothing says he typed it (G13 C5).
                      // A real task box would pass "his" from its own action, with a test.
                      taskRunner(taskStr, signal, job.id, noteOutsideText, "not-his")
                  : undefined;
            const job = await q.enqueue({
              ...(req.id ? { id: req.id } : {}),
              title: req.title ?? "",
              ...(taskStr ? { task: taskStr } : {}),
              ...(workflowId ? { workflowId } : {}),
              ...(req.priority !== undefined ? { priority: req.priority } : {}),
              ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}),
              // A chat task cannot carry on from where it was stopped: running it again repeats it.
              ...(!workflowId && taskStr ? { idempotent: false } : {}),
              ...(run ? { run } : {}),
            });
            return { ok: true, message: `Enqueued ${job.id}.`, job };
          }
          if (!req.id) return { ok: false, message: "Missing job id." };
          if (req.action === "pause") {
            const job = await q.pause(req.id);
            return { ok: true, message: `Paused ${job.id}.`, job };
          }
          if (req.action === "resume") {
            const job = await q.resume(req.id);
            const message =
              job.state === "waiting_approval" && job.note ? job.note : `Resumed ${job.id}.`;
            return { ok: true, message, job };
          }
          if (req.action === "cancel") {
            const job = await q.cancel(req.id);
            return { ok: true, message: `Cancelled ${job.id}.`, job };
          }
          return { ok: false, message: "Unknown queue action." };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "mc:workspace-action",
      async (
        event,
        req: {
          action: "create" | "watch" | "takeover" | "handback" | "stop";
          id?: string;
          name?: string;
          backend?: string;
        },
      ): Promise<{ ok: boolean; message: string; workspace?: unknown }> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const ws = resolveWorkspaceMgr();
        if (!ws) return { ok: false, message: "Isolated workspace manager unavailable." };
        try {
          if (req.action === "create") {
            const workspace = await ws.create({
              ...(req.id ? { id: req.id } : {}),
              ...(req.name ? { name: req.name } : {}),
              ...(req.backend ? { backend: req.backend } : {}),
            });
            return { ok: true, message: `Created workspace ${workspace.id}.`, workspace };
          }
          if (!req.id) return { ok: false, message: "Missing workspace id." };
          if (req.action === "watch") {
            const workspace = await ws.watch(req.id);
            return { ok: true, message: `Watching ${workspace.id}.`, workspace };
          }
          if (req.action === "takeover") {
            const workspace = await ws.takeover(req.id);
            return { ok: true, message: `Takeover active on ${workspace.id}.`, workspace };
          }
          if (req.action === "handback") {
            const workspace = await ws.handback(req.id);
            return { ok: true, message: `Handed back ${workspace.id}.`, workspace };
          }
          if (req.action === "stop") {
            const workspace = await ws.stop(req.id);
            return { ok: true, message: `Stopped ${workspace.id}.`, workspace };
          }
          return { ok: false, message: "Unknown workspace action." };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "mc:workspace-frame",
      async (
        event,
        id: string,
      ): Promise<{ ok: boolean; frame?: WorkspaceFrame; message?: string }> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const ws = resolveWorkspaceMgr();
        if (!ws) return { ok: false, message: "Isolated workspace manager unavailable." };
        try {
          const frame = await ws.captureFrame(id);
          return { ok: true, frame };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "mc:workspace-input",
      async (
        event,
        id: string,
        inputEvent: WorkspaceInputEvent,
      ): Promise<{ ok: boolean; message: string }> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        if (typeof id !== "string" || !id.trim()) {
          return { ok: false, message: "Invalid workspace id." };
        }
        const parsedInput = WorkspaceInputEventSchema.safeParse(inputEvent);
        if (!parsedInput.success) {
          return { ok: false, message: "Invalid workspace input event." };
        }
        if (parsedInput.data.source === "agent") {
          return { ok: false, message: 'Workspace input IPC does not allow source "agent".' };
        }
        const ws = resolveWorkspaceMgr();
        if (!ws) return { ok: false, message: "Isolated workspace manager unavailable." };
        try {
          await ws.sendInput(id, { ...parsedInput.data, source: "user" });
          return { ok: true, message: "Forwarded user takeover input." };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "mc:workflow-action",
      async (
        event,
        req: {
          action: "run" | "cancel" | "diff" | "export" | "import" | "ratify";
          id?: string;
          params?: Record<string, unknown>;
          fromVersion?: number;
          toVersion?: number;
          rawOrPath?: string;
          dryRun?: boolean;
          approvedStepIds?: string[];
        },
      ): Promise<{ ok: boolean; result?: unknown; message: string }> => {
        if (!fromMissionControlWindow(event)) {
          return { ok: false, message: "Unauthorized caller." };
        }
        const wf = resolveWorkflowRt();
        if (!wf) return { ok: false, message: "Workflow runner unavailable." };
        try {
          if (req.action === "run") {
            if (!req.id) return { ok: false, message: "Missing workflow id." };
            const result = (await wf.run(req.id, req.params ?? {}, {
              ...(req.dryRun !== undefined ? { dryRun: req.dryRun } : {}),
              ...(req.approvedStepIds ? { approvedStepIds: req.approvedStepIds } : {}),
            })) as { ok?: boolean; reason?: string } | undefined;
            try {
              cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
            } catch {
              // ignore refresh failure
            }
            const ok = result?.ok !== false;
            return {
              ok,
              result,
              message: ok
                ? `Executed workflow ${req.id}.`
                : (result?.reason ?? `Workflow ${req.id} failed.`),
            };
          }
          if (req.action === "cancel") {
            if (!req.id) return { ok: false, message: "Missing workflow id." };
            if (!wf.cancel) return { ok: false, message: "Workflow cancel unavailable." };
            const { cancelled } = await wf.cancel(req.id);
            return cancelled.length > 0
              ? { ok: true, result: cancelled, message: `Cancelled the run of workflow ${req.id}.` }
              : { ok: false, message: `Workflow ${req.id} is not running.` };
          }
          if (req.action === "ratify") {
            if (!req.id) return { ok: false, message: "Missing workflow id." };
            if (!wf.ratifyWorkflow) {
              return { ok: false, message: "Workflow ratification unavailable." };
            }
            const spec = await wf.ratifyWorkflow(req.id);
            try {
              cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
            } catch {
              // ignore refresh failure
            }
            return { ok: true, result: spec, message: `Ratified workflow ${req.id}.` };
          }
          if (req.action === "diff") {
            if (!req.id) return { ok: false, message: "Missing workflow id." };
            const result = await wf.diff(req.id, req.fromVersion ?? 1, req.toVersion ?? 2);
            return { ok: true, result, message: `Diffed workflow ${req.id}.` };
          }
          if (req.action === "export") {
            if (!req.id) return { ok: false, message: "Missing workflow id." };
            const bundleJson = await wf.exportWorkflow(req.id);
            return { ok: true, result: bundleJson, message: `Exported ${req.id}.` };
          }
          if (req.action === "import") {
            if (!req.rawOrPath) return { ok: false, message: "Missing workflow bundle." };
            const spec = await wf.importWorkflow(req.rawOrPath);
            try {
              cachedWorkflowViews = (await wf.list()).map((w) => ({ ...w }));
            } catch {
              // ignore refresh failure
            }
            return { ok: true, result: spec, message: "Imported workflow bundle." };
          }
          return { ok: false, message: "Unknown workflow action." };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
    );
  }

  return {
    registerIpc,
  };
}
