import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import type { DetailItem } from "../shared/ipc.ts";
import type { AttentionItem, BuildLineage } from "./attention.ts";
import {
  cancelled,
  GRACE_MS,
  initialPolicyState,
  onBranch,
  onResult,
  onResumeResult,
  onTick,
  parsePolicyState,
  partialProgressText,
  unresolvedFailuresOf,
  unresolvedSameBranchFailures,
  type BuildResult,
  type PendingTell,
  type PolicyEffect,
  type PolicyStep,
  type PolicyWatch,
  type TellMoment,
  type WatchPolicyState,
} from "./buildWatchPolicy.ts";
import {
  DEFAULT_WATCH_LIFETIME_MS,
  MAX_ACTIVE_WATCHES,
  sanitizeNotificationDelivery,
  type Commitment,
  type CommitmentLedger,
  type CommitmentSubject,
  type EndReason,
  type UnresolvedTargetFailure,
  type WatchBranchAttribution,
  type WatchNotificationDeliveryRecord,
  type WatchNotificationDeliveryStatus,
  type WatchResultRecord,
} from "./commitments.ts";
import { branchLabel, readGitBranch } from "./gitBranch.ts";
import { gitDirOfWorkTree } from "./gitRepoSafety.ts";
import type { ShipEvent } from "./initiative.ts";
import { detailFromUnrealError } from "./detailItems.ts";
import type { SetNextDecisionInput, UpsertInboxTaskInput } from "./missionInbox.ts";
import {
  extractBuildLogBranchMetadata,
  normalizeBuildNotificationOutcome,
  readGitHeadContextSync,
  resolveBuildLogBranchProvenance,
  type BuildNotificationDispatchOutcome,
  type BuildNotificationDispatcher,
} from "./projectWatchLedger.ts";
import { buildName, errorSignature } from "./stories.ts";
import type { StoriesStore, StoryDraft, StoryErrorItem } from "./storiesStore.ts";
import type { Stories, StoryOffers } from "./storyOffers.ts";
import { readUbtLogFile, sameProjectPath, type UbtRun } from "./ubtLog.ts";
import { deadlineWords, parseWatchUntil } from "./watchDeadline.ts";
import {
  findLatestUnrealBuildLog,
  MAX_UNREAL_LOG_TAIL_BYTES,
  parseUnrealBuildLog,
  watchNextBuild,
  type UnrealBuildError,
  type UnrealBuildStatus,
  type UnrealWatchedBuildEvent,
} from "./unrealBuildWatch.ts";

/**
 * Runs the build watches she promised: each watch's editor log watcher plus one shared poller of
 * UnrealBuildTool's log. Every result goes through the pure watch policy, and its effects are
 * carried out here: the record, a quiet digest line, a timely interruption, the status, the end.
 * Every change of state goes through one queue, so no two steps ever start from the same state.
 */

export type BuildWatchShowNotice =
  | ((text: string) => void)
  | ((
      text: string,
    ) =>
      | boolean
      | BuildNotificationDispatchOutcome
      | Promise<boolean | BuildNotificationDispatchOutcome>);

export interface BuildWatchSupervisorDeps {
  ledger: CommitmentLedger;
  raise?(
    event: ShipEvent,
  ):
    | boolean
    | BuildNotificationDispatchOutcome
    | Promise<boolean | BuildNotificationDispatchOutcome>;
  holdInDigest(item: AttentionItem): void;
  noteBuildResult(lineage: BuildLineage, id: string): void;
  /**
   * What the person is doing now: "free" (idle at the desk or talking to her), "busy" (on
   * do-not-disturb or in deep focus), "game" or "away". Fails closed to "busy".
   */
  moment(): TellMoment;
  /** Shows a line on screen without speaking. A deadline break-through in a game uses it. */
  showNotice?: BuildWatchShowNotice;
  /** The paired phone on the Station: a standing failure goes there while Captain is away. */
  phone?: {
    reachable(): boolean;
    /** True / confirmed outcome only when the alert was actually delivered/recorded. */
    alert(alert: {
      title: string;
      body: string;
    }):
      | boolean
      | BuildNotificationDispatchOutcome
      | Promise<boolean | BuildNotificationDispatchOutcome>;
  };
  /** Optional external notification hook whose confirmed/rejected result is recorded honestly. */
  notify?: BuildNotificationDispatcher;
  /** True when Hands-Off kill-switch is active (suppresses all live notifications). */
  handsOff?(): boolean;
  /** True when Do-Not-Disturb is active (suppresses non-breakthrough and phone alerts). */
  doNotDisturb?(): boolean;
  /** Optional observer invoked with every honest notification delivery record. */
  onNotificationDelivery?(watchId: string, record: WatchNotificationDeliveryRecord): void;
  /**
   * C1 shared stories, asked afresh at each raised tell and never kept: a green-again card for a
   * told chain offers to save what fixed it, and a failure card that matches a saved story names
   * it. Absent, null or failing, every tell goes out as it would without stories.
   */
  stories?: () => Stories | null;
  /**
   * Whether the paired phone may answer a card with this prompt. The Station refuses a decision
   * whose prompt looks PC-only, so a failure's own words (a "signing key" error) could leave the
   * card unanswerable there. Absent means every prompt is fine.
   */
  phoneCanAnswer?(prompt: string): boolean;
  inbox?: {
    upsertTask(input: UpsertInboxTaskInput): Promise<unknown>;
    setNextDecision(input: SetNextDecisionInput): Promise<unknown>;
    /** Takes down the decision card on this task's item, if it has one. By task id. */
    clearTaskDecision?(taskId: string): Promise<unknown>;
  } | null;
  publishInbox?(): void;
  ubtLogPaths(): readonly string[];
  /** Default: `branchLabel(await readGitBranch(projectDir))`. */
  readBranch?(projectDir: string): Promise<string>;
  /** Default: `watchNextBuild({ projectPath, pollIntervalMs, onBuildDetected })`. */
  watchEditorLogs?(
    projectPath: string,
    onBuild: (event: UnrealWatchedBuildEvent) => void,
  ): Promise<EditorLogWatch>;
  now?(): number;
  platform?: NodeJS.Platform;
  /** Default `GRACE_MS`. */
  graceMs?: number;
  /** Default 20 s. */
  tickMs?: number;
  /** Default 1 s. */
  pollIntervalMs?: number;
}

export type WatchStartOutcome =
  | {
      ok: true;
      commitment: Commitment;
      updated: boolean;
      sources: ReadonlyArray<"editor" | "ubt">;
      editorOpen: boolean;
      branch: string;
      /** The newest build already in the logs; told in the confirmation, never to the policy. */
      lastBuild?: WatchResultRecord;
      promise: string;
    }
  | { ok: false; reason: "cap" | "no_source" | "deadline"; message: string };

/** `names`: the matching watches when ambiguous; for `none`, the watches there are. */
export type WatchCancelOutcome =
  | { ok: true; commitment: Commitment }
  | { ok: false; reason: "none" | "ambiguous"; names: string[] };

/** One project's editor log watcher. */
export interface EditorLogWatch {
  stop(): void;
  /**
   * Looks at the logs now and delivers any build found before it settles. A re-check asks first,
   * so a fix logged while the computer slept is applied before a failure is told.
   */
  checkNow?(): Promise<unknown>;
}

export interface WatchSummary {
  id: string;
  projectName: string;
  branch: string;
  status: Commitment["status"];
  endsAt: string;
  /** The end Captain gave, if any (ISO). */
  deadline?: string;
  promise: string;
  last?: WatchResultRecord;
  unresolvedTargets?: UnresolvedTargetFailure[];
  lastNotification?: WatchNotificationDeliveryRecord;
  notificationDeliveryStatus?: WatchNotificationDeliveryStatus;
  notificationDelivered?: boolean;
  notificationDeliveryReason?: string;
}

const DEFAULT_TICK_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** An editor log written to this recently means the editor is open. */
const EDITOR_OPEN_MS = 10 * 60_000;
/** "Stop" is what the inbox reads as a no, so the store marks the item stopped with the watch. */
const DECISION_OPTIONS = ["Got it", "Stop"];
const STOP_OPTION = "stop";
const TASK_PREFIX = "watch:";
/** The most of a failure line the phone alert carries; the Station cuts at 500 too. */
const PHONE_BODY_MAX = 500;
const TRAILING_STOPS = /(?<![\s.!?])[\s.!?]+$/;
/**
 * A date and a time in a log line: the editor's `[2026.12.11-09.00.10:000]` prefix, or an ISO-like
 * `2026-12-11 09:00:10`. Only a header that has one tells one run from the next.
 */
const HEADER_TIMESTAMP = /\d{4}[.-]\d{2}[.-]\d{2}[T\s_-]{0,3}\d{2}[.:]\d{2}[.:]\d{2}/;

const SOURCE_WORDS = {
  both: "builds from Rider or Visual Studio, and from the editor while it's open",
  ubt: "builds from Rider or Visual Studio",
  editor: "builds from the editor while it's open",
} as const;

/** What one watch needs while it runs; kept in memory only. */
interface WatchRuntime {
  /** Run keys already taken, from either source. */
  seen: Set<string>;
  /** Editor segments whose header has no timestamp, told apart by content and position. */
  seenSegments: Set<string>;
  /** Numbers the runs that have no key of their own. */
  counter: number;
  branch: string | null;
  /** The latest time one of its sources could be read. */
  sourceSeenAt: number | null;
  editor: EditorLogWatch | null;
  editorStarting: Promise<void> | null;
  /** The UnrealBuildTool runs already in the log when it began are marked seen. */
  ubtBaselined: boolean;
  ended: boolean;
  /** The promise last written to the Mission Inbox as its summary, while that is the summary. */
  promiseShown?: string;
}

/** The story part of a raised card (C1): its items, and what is settled once the raise is known. */
interface StoryCard {
  detail?: DetailItem[];
  /** The saved story a failure card names: its callback is noted only once the card is told. */
  callback?: { store: StoriesStore; storyId: string; run: string };
  /** A green-again card's offer: taken back when the card is not told. */
  offer?: { offers: StoryOffers; offerId: string };
}

interface ResultInput {
  at: number;
  outcome: BuildResult["outcome"];
  runKey: string;
  source: BuildResult["source"];
  target: string | null;
  firstError: WatchResultRecord["firstError"];
  detail?: DetailItem;
  buildRevision?: number;
  logTimestampMs?: number;
  completedAtMs?: number;
  logText?: string;
  explicitBranch?: string;
}

interface ResolvedBuildBranch {
  branch: string;
  currentHead: string;
  branchAttribution: WatchBranchAttribution;
  mismatchedWithHead: boolean;
  headMtimeMs: number | null;
}

const LOG_META_SAMPLE_BYTES = 16 * 1024;
const BUILD_REVISION_RE = /\b(?:BuildRevision|build_revision)\s*[:=]\s*(\d{1,12})\b/i;

interface UbtRunOnDisk {
  path: string;
  run: UbtRun;
  size: number;
  mtimeMs: number;
}

interface InboxChange {
  changed: boolean;
  summary?: string;
  decision?: string;
  /** The card she put up is out of date: the build is green again, or the watch ended. */
  clearDecision?: boolean;
}

export class BuildWatchSupervisor {
  private readonly deps: BuildWatchSupervisorDeps;
  private readonly ledger: CommitmentLedger;
  private readonly runtimes = new Map<string, WatchRuntime>();
  /** Size and mtime of each UnrealBuildTool log when it was last read. */
  private readonly ubtSeen = new Map<string, { size: number; mtimeMs: number }>();
  private readonly warned = new Set<string>();
  private phase: "idle" | "running" | "stopped" = "idle";
  private queue: Promise<void> = Promise.resolve();
  private ubtLock: Promise<void> = Promise.resolve();
  private ubtPassesWaiting = 0;
  private ubtReadable = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private ubtTimer: NodeJS.Timeout | null = null;

  constructor(deps: BuildWatchSupervisorDeps) {
    this.deps = deps;
    this.ledger = deps.ledger;
  }

  /** Loads the record, closes the watches that ran out meanwhile and resumes the rest. */
  async start(): Promise<void> {
    if (this.phase !== "idle") return;
    this.phase = "running";
    await this.ledger.load();
    // Stopped while loading: nothing is resumed.
    if (this.phase !== "running") return;
    await this.enqueue(() => this.resumeAll());
    if (this.phase !== "running") return;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.deps.tickMs ?? DEFAULT_TICK_MS);
    this.tickTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.phase === "stopped") return;
    this.phase = "stopped";
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.ubtTimer) clearInterval(this.ubtTimer);
    this.ubtTimer = null;
    for (const rt of this.runtimes.values()) this.stopEditor(rt);
    await Promise.all([...this.runtimes.values()].map((rt) => rt.editorStarting));
    // A pass feeds the queue, so it goes first; then the queue, until no step adds another.
    await this.ubtLock;
    let drained: Promise<void>;
    do {
      drained = this.queue;
      await drained;
    } while (drained !== this.queue);
    await this.ledger.flush();
  }

  /** `until`: Captain's words for the end; read against this supervisor's clock. */
  watch(input: {
    subject: CommitmentSubject;
    endsAt?: Date;
    until?: string;
  }): Promise<WatchStartOutcome> {
    return this.enqueue(() => this.startWatch(input));
  }

  cancel(idOrName: string): Promise<WatchCancelOutcome> {
    return this.enqueue(async () => {
      const wanted = idOrName.trim();
      const byId = wanted === "" ? undefined : this.ledger.get(wanted);
      if (byId) return this.cancelWatch(byId);
      const active = this.ledger.list({ active: true });
      const name = wanted.toLowerCase();
      const matches =
        wanted === "" ? active : active.filter((c) => c.subject.projectName.toLowerCase() === name);
      const [only] = matches;
      if (matches.length === 1 && only) return this.cancelWatch(only);
      const ambiguous = matches.length > 1;
      return {
        ok: false,
        reason: ambiguous ? "ambiguous" : "none",
        names: (ambiguous ? matches : active).map((c) => c.subject.projectName),
      };
    });
  }

  list(): WatchSummary[] {
    return this.ledger.list().map((c) => {
      const unresolved = c.unresolvedTargets ?? unresolvedFailuresOf(parsePolicyState(c.policy));
      return {
        id: c.id,
        projectName: c.subject.projectName,
        branch: this.branchOf(c),
        status: c.status,
        endsAt: c.endsAt,
        ...(c.deadline === undefined ? {} : { deadline: c.deadline }),
        promise: this.promiseNow(c),
        ...(c.last ? { last: c.last } : {}),
        ...(unresolved.length > 0 ? { unresolvedTargets: unresolved } : {}),
        ...(c.lastNotification ? { lastNotification: c.lastNotification } : {}),
        ...(c.notificationDeliveryStatus !== undefined
          ? { notificationDeliveryStatus: c.notificationDeliveryStatus }
          : {}),
        ...(c.notificationDelivered !== undefined
          ? { notificationDelivered: c.notificationDelivered }
          : {}),
        ...(c.notificationDeliveryReason !== undefined
          ? { notificationDeliveryReason: c.notificationDeliveryReason }
          : {}),
      };
    });
  }

  /** The project folders he approved, as held in memory: no disk (8B-3b's jump). */
  approvedRoots(): string[] {
    return this.ledger.approvedRoots();
  }

  /**
   * The promise as it reads now. Stored at the start, "until 06:00 tomorrow" is wrong after
   * midnight, so a deadline's end is worded again from the stored time.
   */
  private promiseNow(c: Commitment): string {
    // An ended watch keeps the words it was given.
    if (c.deadline === undefined || c.status === "ended") return c.promise;
    const at = new Date(c.deadline);
    if (Number.isNaN(at.getTime())) return c.promise;
    const words = deadlineWords(at, new Date(this.now()));
    return c.promise.replace(/I'll watch until \d\d:\d\d(?: tomorrow)?\.$/, `I'll watch ${words}.`);
  }

  describe(): string {
    const active = this.ledger.list({ active: true });
    if (active.length === 0) return "I'm not watching any builds.";
    return active
      .map(
        (c) =>
          `I'm watching the ${c.subject.projectName} build${onBranch(this.branchOf(c))} until ${clockTime(Date.parse(c.endsAt))}${c.deadline === undefined ? "" : " (your deadline)"}.`,
      )
      .join(" ");
  }

  /**
   * Stop on a `watch:` item in the Mission Inbox. Throws when it can't, so the stop stays
   * unconfirmed. A watch no longer in the record (dropped a day after it ended, or a record
   * that loaded empty) is already stopped.
   */
  async handleInboxStop(taskId: string): Promise<boolean> {
    const id = watchIdOf(taskId);
    if (id === null) return false;
    await this.enqueue(async () => {
      const c = this.ledger.get(id);
      // The inbox store marks its own item stopped once its hook returns; marking it here first
      // would make it report the stop as already done.
      if (c) await this.cancelWatch(c, { leaveInboxItem: true });
    });
    return true;
  }

  /**
   * A no on the decision card ("Stop") cancels; "Got it" leaves everything as it is. The store's
   * own reading of the answer decides when it gives one, so the item and the watch never
   * disagree: it marks the item stopped itself once this returns.
   */
  async handleInboxDecision(
    taskId: string,
    resolution: { allowed?: boolean; option?: string },
  ): Promise<void> {
    const id = watchIdOf(taskId);
    if (id === null) return;
    const stop =
      resolution.allowed === undefined
        ? resolution.option?.trim().toLowerCase() === STOP_OPTION
        : !resolution.allowed;
    if (!stop) return;
    await this.enqueue(async () => {
      const c = this.ledger.get(id);
      if (c) await this.cancelWatch(c, { leaveInboxItem: true });
    });
  }

  /**
   * The re-check: every 20 s and on every attention observation. Results already found are
   * applied first, so a fix found after a sleep beats the failure it fixed. Never throws.
   */
  async tick(): Promise<void> {
    if (this.phase !== "running") return;
    await this.pollUbt();
    await this.checkEditors();
    if (this.phase !== "running") return;
    await this.enqueue(() => this.tickStep()).catch(() => undefined);
  }

  /** Has each editor watcher look now: a build it finds is queued ahead of the tick step. */
  private async checkEditors(): Promise<void> {
    await Promise.all(
      [...this.runtimes].map(async ([id, rt]) => {
        const editor = rt.editor;
        if (rt.ended || !editor?.checkNow) return;
        const warnKey = `editor-check:${id}`;
        try {
          await editor.checkNow();
          this.warned.delete(warnKey);
        } catch (error) {
          this.warnOnce(warnKey, "could not check the editor logs", error);
        }
      }),
    );
  }

  // ---------- The queue ----------

  /** Runs `step` after every step queued before it. One that throws is logged; the rest run. */
  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const run = this.queue.then(step);
    this.queue = run.then(
      () => undefined,
      (error: unknown) => {
        console.warn("[build-watch] a watch step failed:", error);
      },
    );
    return run;
  }

  private enqueueInBackground(step: () => Promise<void>): void {
    // The queue has logged a failure already.
    this.enqueue(step).catch(() => undefined);
  }

  // ---------- Steps (each runs inside the queue) ----------

  private async resumeAll(): Promise<void> {
    if (this.phase !== "running") return;
    const now = this.now();
    // Lines owed by watches that had already ended: read out with the digest, never aloud.
    for (const c of this.ledger.list({ active: false })) {
      const state = parsePolicyState(c.policy);
      if (state.pendingTell) await this.apply(c, toDigest({ state, effects: [] }));
    }
    for (const c of this.ledger.list({ active: true })) {
      if (now >= Date.parse(c.endsAt)) {
        const step = onTick(parsePolicyState(c.policy), this.policyWatch(c), {
          now,
          moment: "busy",
          phone: false,
          sourceSeenAt: now,
        });
        await this.apply(c, toDigest(step));
      } else {
        await this.catchUp(c.id, await this.resume(c));
      }
    }
    this.refreshUbtPoller();
  }

  /**
   * Builds that finished while she was off: the newest from each source that is newer than
   * the watch and its last result and not one it already knows. A pass is applied as any
   * result is, so a failure held or waiting from before that it fixed is never told; a failure
   * goes in the digest, never aloud (`onResumeResult`).
   */
  private async catchUp(id: string, newestUbt: UbtRunOnDisk | null): Promise<void> {
    const c = this.ledger.get(id);
    if (!c || c.status === "ended" || this.phase !== "running") return;
    const rt = this.runtimeFor(id);
    const known = new Set(parsePolicyState(c.policy).knownRuns ?? []);
    const after = Math.max(Date.parse(c.createdAt), c.last ? Date.parse(c.last.at) : -Infinity);
    const missed: ResultInput[] = [];
    // A run with no key of its own can't be told from one already taken: it is left alone.
    const ubtKey = newestUbt?.run.runKey;
    const ubtOutcome = newestUbt ? outcomeOf(newestUbt.run.parse.status) : null;
    if (newestUbt && ubtKey && ubtOutcome && newestUbt.mtimeMs > after && !known.has(ubtKey)) {
      const logText = await readLogMetadataSample(newestUbt.path);
      const buildRevision = extractBuildRevision(logText);
      missed.push({
        at: newestUbt.mtimeMs,
        outcome: ubtOutcome,
        runKey: ubtKey,
        source: "ubt",
        target: newestUbt.run.target,
        firstError: firstErrorOf(newestUbt.run.parse.firstError),
        ...detailOf(newestUbt.run.parse.firstError, c.subject.projectDir),
        ...(logText !== undefined ? { logText } : {}),
        ...(buildRevision !== undefined ? { buildRevision } : {}),
      });
    }
    // An open editor keeps writing its log, so the time alone says little: the key decides.
    const editor = (await this.editorLogsNow(c.subject, rt.branch ?? "-")).last;
    const editorKey = editor?.runKey;
    if (editor && editorKey && editor.atMs > after && !known.has(editorKey)) {
      // The editor watcher took it first: it is already on its way.
      if (!rt.seen.has(editorKey)) {
        rt.seen.add(editorKey);
        const buildRevision = extractBuildRevision(editor.logText);
        missed.push({
          at: editor.atMs,
          outcome: editor.record.outcome,
          runKey: editorKey,
          source: "editor",
          target: null,
          firstError: editor.record.firstError,
          ...(editor.detail ? { detail: editor.detail } : {}),
          ...(editor.logText !== undefined ? { logText: editor.logText } : {}),
          ...(buildRevision !== undefined ? { buildRevision } : {}),
        });
      }
    }
    for (const input of missed.sort((a, b) => a.at - b.at)) {
      await this.applyResult(id, input, { whileOff: true });
    }
  }

  private async startWatch(input: {
    subject: CommitmentSubject;
    endsAt?: Date;
    until?: string;
  }): Promise<WatchStartOutcome> {
    const { subject } = input;
    const now = this.now();
    let deadline: Date | undefined;
    if (input.until !== undefined) {
      const parsed = parseWatchUntil(input.until, new Date(now));
      if (!parsed.ok) return { ok: false, reason: "deadline", message: parsed.message };
      deadline = parsed.at;
    }
    const editor = await isDirectory(subject.logsDir);
    const ubt = this.ledger.ubtLogApproved() && (await this.anyUbtFolder());
    if (!editor && !ubt) {
      return {
        ok: false,
        reason: "no_source",
        message: `I can't watch the ${subject.projectName} build: I can't find its logs or UnrealBuildTool's log.`,
      };
    }
    const sources: Array<"editor" | "ubt"> = [];
    if (editor) sources.push("editor");
    if (ubt) sources.push("ubt");
    const branch = await this.readBranch(subject.projectDir);
    const repoRoot = await findGitWorkTreeRoot(subject.projectDir);
    const headMtimeMs = repoRoot ? await mtimeOf(join(repoRoot.gitDir, "HEAD")) : null;
    const endsAt = deadline ?? input.endsAt ?? new Date(now + DEFAULT_WATCH_LIFETIME_MS);
    const words = editor && ubt ? SOURCE_WORDS.both : ubt ? SOURCE_WORDS.ubt : SOURCE_WORDS.editor;
    const ending = deadline
      ? `I'll watch ${deadlineWords(deadline, new Date(now))}.`
      : `It ends by itself at ${clockTime(endsAt.getTime())}.`;
    const promise = `Watching the ${subject.projectName} build${onBranch(branch)}: ${words}. ${ending}`;
    const seen = await this.editorLogsNow(subject, branch);
    if (seen.last) {
      const resolved = await this.resolveBuildBranch(subject.projectDir, seen.last.atMs, {
        logText: seen.last.logText,
        whileOff: true,
      });
      seen.last.record = {
        ...seen.last.record,
        branch: resolved.branch,
        branchAttribution: resolved.branchAttribution,
      };
    }
    // The editor build already in the logs is known from the start, so a restart never takes
    // it for one that ran while she was off.
    const knownRuns = seen.last?.runKey ? [seen.last.runKey] : [];
    const started = await this.ledger.startWatch({
      subject,
      promise,
      endsAt,
      ...(deadline ? { deadline } : {}),
      policy: toRecord({
        ...initialPolicyState(),
        ...(knownRuns.length > 0 ? { knownRuns } : {}),
        ...(branch !== "-" ? { observedBranch: branch } : {}),
        ...(headMtimeMs !== null ? { observedHeadMtimeMs: headMtimeMs } : {}),
      }),
    });
    if (!started.ok) {
      return {
        ok: false,
        reason: "cap",
        message: `I'm already watching ${MAX_ACTIVE_WATCHES} builds; stop one first.`,
      };
    }
    const { commitment, updated } = started;
    const existing = this.runtimes.get(commitment.id);
    let newestUbt: UbtRunOnDisk | null;
    if (existing && !existing.ended) {
      // The same project again: same runtime, same editor watcher, same inbox item.
      existing.branch = branch;
      await this.startEditor(commitment, existing);
      newestUbt = ubt
        ? ((await this.withUbtLock(() => this.ubtRunsFor(commitment.subject.projectPath)))[0] ??
          null)
        : null;
    } else {
      newestUbt = await this.resume(commitment, branch);
    }
    this.refreshUbtPoller();
    let fromUbt: TimedRecord | null = null;
    if (newestUbt) {
      const ubtSample = await readLogMetadataSample(newestUbt.path);
      const ubtBranch = await this.resolveBuildBranch(subject.projectDir, newestUbt.mtimeMs, {
        logText: ubtSample,
        whileOff: true,
      });
      fromUbt = ubtRecord(newestUbt, ubtBranch.branch, subject.projectDir, ubtBranch.branchAttribution);
    }
    const lastBuild =
      seen.last && (!fromUbt || seen.last.atMs >= fromUbt.atMs) ? seen.last : fromUbt;
    await this.syncInbox(commitment.id, { changed: true, summary: promise });
    return {
      ok: true,
      commitment: this.ledger.get(commitment.id) ?? commitment,
      updated,
      sources,
      editorOpen: seen.newestAt !== null && now - seen.newestAt < EDITOR_OPEN_MS,
      branch,
      ...(lastBuild ? { lastBuild: lastBuild.record } : {}),
      promise,
    };
  }

  /** Starts one watch's sources. Returns the newest UnrealBuildTool run of its project. */
  private async resume(c: Commitment, branch?: string): Promise<UbtRunOnDisk | null> {
    const rt = this.runtimeFor(c.id);
    rt.ended = false;
    rt.branch = branch ?? (await this.readBranch(c.subject.projectDir));
    rt.sourceSeenAt = (await this.anySourceReadable(c)) ? this.now() : null;
    await this.startEditor(c, rt);
    if (!this.ledger.ubtLogApproved()) return null;
    return this.withUbtLock(() => this.baselineUbt(c, rt));
  }

  /** `whileOff`: found at a restart, so a failure goes to the digest (`onResumeResult`). */
  private async applyResult(
    id: string,
    input: ResultInput,
    options: { whileOff?: boolean } = {},
  ): Promise<void> {
    // Found just before a stop: dropped, so nothing is written or said after it.
    if (this.phase !== "running") return;
    const c = this.ledger.get(id);
    if (!c || c.status === "ended") return;
    const rt = this.runtimeFor(id);
    const prevState = parsePolicyState(c.policy);
    const resolvedBranch = await this.resolveBuildBranch(
      c.subject.projectDir,
      input.completedAtMs ?? input.logTimestampMs ?? input.at,
      {
        logText: input.logText,
        explicitBranch: input.explicitBranch,
        whileOff: options.whileOff,
        observedBranch: prevState.observedBranch,
        observedHeadMtimeMs: prevState.observedHeadMtimeMs,
      },
    );
    rt.branch = resolvedBranch.currentHead;
    rt.sourceSeenAt = this.now();
    const result: BuildResult = {
      at: input.at,
      outcome: input.outcome,
      branch: resolvedBranch.branch,
      // An editor compile builds the editor target, as a Rider build of `<Name>Editor` does, so
      // the two share a chain.
      target: input.target ?? `${c.subject.projectName}Editor`,
      runKey: input.runKey,
      source: input.source,
      ...(input.buildRevision !== undefined ? { buildRevision: input.buildRevision } : {}),
      ...(input.logTimestampMs !== undefined ? { logTimestampMs: input.logTimestampMs } : {}),
      ...(input.completedAtMs !== undefined ? { completedAtMs: input.completedAtMs } : {}),
      branchAttribution: resolvedBranch.branchAttribution,
      ...(input.firstError ? { firstError: input.firstError } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
    };
    const step = options.whileOff ? onResumeResult : onResult;
    const next = step(prevState, result, this.policyWatch(c));
    // Stale/older result rejected by monotonic target watermark: never overwrite or reopen.
    if (next.effects.length === 0) return;
    if (!options.whileOff && !resolvedBranch.mismatchedWithHead) {
      if (resolvedBranch.currentHead !== "-") {
        next.state.observedBranch = resolvedBranch.currentHead;
      }
      if (resolvedBranch.headMtimeMs !== null) {
        next.state.observedHeadMtimeMs = resolvedBranch.headMtimeMs;
      }
    }
    await this.apply(c, next);
    // A failure with no grace (the last 15 minutes) is waiting now: tell it without waiting for
    // the next tick.
    if (!options.whileOff && next.state.pendingTell) await this.tickStep();
  }

  private async tickStep(): Promise<void> {
    if (this.phase !== "running") return;
    const now = this.now();
    const rawMoment = this.currentMoment();
    const handsOff = this.isHandsOff();
    const dnd = this.isDoNotDisturb();
    const moment: TellMoment = dnd && rawMoment === "free" ? "busy" : rawMoment;
    const phone = handsOff || dnd ? false : this.phoneReachable();
    const ubtReadable = this.ledger.ubtLogApproved() && this.ubtReadable;
    for (const c of this.ledger.list({ active: true })) {
      if (this.phase !== "running") return;
      const rt = this.runtimeFor(c.id);
      if (ubtReadable || (await isDirectory(c.subject.logsDir))) rt.sourceSeenAt = now;
      await this.refreshPromiseSummary(c, rt);
      const step = onTick(parsePolicyState(c.policy), this.policyWatch(c), {
        now,
        moment,
        phone,
        sourceSeenAt: rt.sourceSeenAt,
      });
      if (step.effects.length > 0) {
        await this.apply(c, step, { moment, phone, handsOff, dnd });
      } else if (step.state.pendingTell) {
        await this.recordPendingSuppression(c, step.state, { now, moment, phone, handsOff, dnd });
      }
    }
    // An ended watch can still owe its end or lost-source line until it is told.
    for (const c of this.ledger.list({ active: false })) {
      if (this.phase !== "running") return;
      const state = parsePolicyState(c.policy);
      if (!state.pendingTell) continue;
      const step = onTick(state, this.policyWatch(c), {
        now,
        moment,
        phone,
        sourceSeenAt: null,
      });
      if (step.effects.length > 0) {
        await this.apply(c, step, { moment, phone, handsOff, dnd });
      } else if (step.state.pendingTell) {
        await this.recordPendingSuppression(c, step.state, { now, moment, phone, handsOff, dnd });
      }
    }
  }

  private async recordPendingSuppression(
    c: Commitment,
    state: WatchPolicyState,
    ctx: { now: number; moment: TellMoment; phone: boolean; handsOff: boolean; dnd: boolean },
  ): Promise<void> {
    const pending = state.pendingTell;
    if (!pending) return;
    const reason = suppressionReasonFor(ctx.moment, ctx.phone, ctx.handsOff, ctx.dnd);
    if (
      c.lastNotification?.tellKey === pending.key &&
      c.notificationDeliveryStatus === "suppressed" &&
      c.notificationDeliveryReason === reason
    ) {
      return;
    }
    const delivery: WatchNotificationDeliveryRecord = sanitizeNotificationDelivery({
      status: "suppressed",
      delivered: false,
      channel: "none",
      reason,
      tellKey: pending.key,
      tellReason: pending.reason,
      recordedAt: new Date(ctx.now).toISOString(),
    });
    await this.ledger.recordNotificationDelivery(c.id, delivery);
    this.safely("report notification delivery", () => {
      this.deps.onNotificationDelivery?.(c.id, delivery);
    });
  }

  /**
   * Until a build result replaces it, the inbox summary is the promise, and a deadline's
   * "tomorrow" in it goes stale at midnight: word it again when it would read differently.
   */
  private async refreshPromiseSummary(c: Commitment, rt: WatchRuntime): Promise<void> {
    if (c.deadline === undefined || c.history.length > 0) return;
    const fresh = this.promiseNow(c);
    if (fresh === (rt.promiseShown ?? c.promise)) return;
    rt.promiseShown = fresh;
    await this.syncInbox(c.id, { changed: true, summary: fresh });
  }

  private async cancelWatch(
    c: Commitment,
    options: { leaveInboxItem?: boolean } = {},
  ): Promise<WatchCancelOutcome> {
    await this.apply(c, cancelled(parsePolicyState(c.policy), this.policyWatch(c)), options);
    return { ok: true, commitment: this.ledger.get(c.id) ?? c };
  }

  /**
   * Executes any delivery effect first so we only record `"delivered"` / `told` when the delivery
   * primitive actually confirmed delivery, then saves the policy's state and runs remaining effects.
   */
  private async apply(
    c: Commitment,
    step: PolicyStep,
    options: {
      leaveInboxItem?: boolean;
      moment?: TellMoment;
      phone?: boolean;
      handsOff?: boolean;
      dnd?: boolean;
    } = {},
  ): Promise<void> {
    const { effects } = step;
    const { id } = c;
    const label = c.subject.projectName;
    const prevState = parsePolicyState(c.policy);
    const finalState = structuredClone(step.state);
    const nowIso = new Date(this.now()).toISOString();

    let delivery: WatchNotificationDeliveryRecord | undefined;
    let phoneDigestItem: AttentionItem | null = null;
    for (const effect of effects) {
      if (effect.kind === "tell") {
        delivery = await this.deliverTell(
          c,
          effect.tell,
          label,
          effect.breakThrough === true && options.moment === "game",
          options.handsOff === true,
        );
        if (!delivery.delivered) {
          restoreToldAfterUndelivered(finalState, prevState, effect.tell, delivery.status);
        }
      } else if (effect.kind === "phone") {
        const res = await this.deliverPhone(c, effect.tell, label, options.handsOff === true);
        delivery = res.delivery;
        phoneDigestItem = res.digestItem;
        if (!delivery.delivered) {
          restoreToldAfterUndelivered(finalState, prevState, effect.tell, delivery.status);
        }
      }
    }

    if (!delivery) {
      if (finalState.pendingTell && options.moment !== undefined) {
        delivery = sanitizeNotificationDelivery({
          status: "suppressed",
          delivered: false,
          channel: "none",
          reason: suppressionReasonFor(
            options.moment,
            options.phone ?? false,
            options.handsOff ?? false,
            options.dnd ?? false,
          ),
          tellKey: finalState.pendingTell.key,
          tellReason: finalState.pendingTell.reason,
          recordedAt: nowIso,
        });
      } else if (
        !finalState.pendingTell &&
        effects.some((effect) => effect.kind === "record" || effect.kind === "quiet")
      ) {
        const hasQuiet = effects.some((effect) => effect.kind === "quiet");
        delivery = sanitizeNotificationDelivery({
          status: "not_attempted",
          delivered: false,
          channel: hasQuiet ? "digest" : "none",
          reason: hasQuiet
            ? "Held in digest only; live notification not attempted."
            : "No live notification attempted for this build event.",
          recordedAt: nowIso,
        });
      }
    }

    const unresolved = unresolvedFailuresOf(finalState);
    const saved = await this.ledger.update(id, (draft) => {
      draft.policy = toRecord(finalState);
      if (finalState.told) {
        draft.told = {
          run: finalState.told.chain,
          at: new Date(finalState.told.at).toISOString(),
          firstErrorKey: finalState.told.errorKey,
        };
      } else {
        delete draft.told;
      }
      if (finalState.targetWatermarks && Object.keys(finalState.targetWatermarks).length > 0) {
        draft.targetWatermarks = structuredClone(finalState.targetWatermarks);
      } else {
        delete draft.targetWatermarks;
      }
      if (unresolved.length > 0) {
        draft.unresolvedTargets = unresolved;
      } else {
        delete draft.unresolvedTargets;
      }
      if (delivery) {
        const clean = sanitizeNotificationDelivery(delivery);
        draft.lastNotification = clean;
        draft.notificationDeliveryStatus = clean.status;
        draft.notificationDelivered = clean.delivered;
        if (clean.reason !== undefined) draft.notificationDeliveryReason = clean.reason;
        else delete draft.notificationDeliveryReason;
      }
      for (const effect of effects) {
        if (effect.kind === "record") {
          const prevLastMs = draft.last ? Date.parse(draft.last.at) : -Infinity;
          const nextLastMs = Date.parse(effect.record.at);
          if (!draft.last || !Number.isFinite(prevLastMs) || !Number.isFinite(nextLastMs) || nextLastMs >= prevLastMs) {
            draft.last = effect.record;
          }
          draft.history.push(effect.record);
        } else if (effect.kind === "status" && draft.status !== "ended") {
          draft.status = effect.status;
        }
      }
    });
    if (!saved) return;
    if (delivery) {
      this.safely("report notification delivery", () => {
        this.deps.onNotificationDelivery?.(id, delivery);
      });
    }
    const inbox: InboxChange = { changed: false };
    for (const effect of effects) {
      switch (effect.kind) {
        case "record": {
          const lineage = { ...effect.lineage, label };
          this.safely("note a build result", () => {
            this.deps.noteBuildResult(lineage, lineageId(id, lineage));
          });
          inbox.changed = true;
          const sameBranchOpen =
            effect.record.outcome === "passed"
              ? unresolvedSameBranchFailures(
                  finalState,
                  effect.record.branch,
                  effect.lineage.target,
                )
              : [];
          inbox.summary =
            sameBranchOpen.length > 0
              ? partialProgressText(
                  { projectName: label },
                  { branch: effect.record.branch, target: effect.lineage.target },
                  sameBranchOpen,
                )
              : resultSummary(effect.record);
          break;
        }
        case "quiet": {
          const lineage = effect.lineage ? { ...effect.lineage, label } : undefined;
          this.safely("keep a line for the digest", () => {
            this.deps.holdInDigest({
              id: lineage ? lineageId(id, lineage) : `${TASK_PREFIX}${id}:end`,
              kind: "mission",
              urgency: "digestible",
              text: effect.text,
              plain: effect.text,
              ...(lineage ? { buildLineage: lineage } : {}),
            });
          });
          inbox.changed = true;
          inbox.summary = effect.text;
          break;
        }
        case "tell":
          if (effect.tell.reason === "failure" && delivery?.status !== "suppressed") {
            inbox.decision = effect.tell.text;
          }
          break;
        case "phone":
          if (phoneDigestItem) {
            this.safely("keep a line for the digest", () => {
              this.deps.holdInDigest(phoneDigestItem);
            });
          }
          if (delivery?.status !== "suppressed") {
            inbox.decision = effect.tell.text;
          }
          break;
        case "status":
          inbox.changed = true;
          if (effect.status === "watching" && unresolved.length === 0) {
            inbox.clearDecision = true;
          }
          break;
        case "end":
          await this.end(id, effect.reason);
          inbox.changed = true;
          inbox.clearDecision = true;
          break;
      }
    }
    // Before any new card, and even when the store settles the item itself: an old card on a
    // stopped item could otherwise be answered back to "running".
    if (inbox.clearDecision) await this.clearInboxDecision(id);
    if (options.leaveInboxItem) return;
    if (inbox.changed || inbox.decision !== undefined) await this.syncInbox(id, inbox);
  }

  /** The failure goes to the phone, and a line in the digest tells Captain on return. */
  private async deliverPhone(
    c: Commitment,
    tell: PendingTell,
    label: string,
    handsOff: boolean,
  ): Promise<{ delivery: WatchNotificationDeliveryRecord; digestItem: AttentionItem | null }> {
    const nowMs = this.now();
    const recordedAt = new Date(nowMs).toISOString();
    if (handsOff || this.isHandsOff()) {
      return {
        delivery: sanitizeNotificationDelivery({
          status: "suppressed",
          delivered: false,
          channel: "none",
          reason: "Hands-Off mode active.",
          tellKey: tell.key,
          tellReason: tell.reason,
          recordedAt,
        }),
        digestItem: null,
      };
    }
    const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
    let delivery: WatchNotificationDeliveryRecord;
    if (!this.deps.phone) {
      delivery = sanitizeNotificationDelivery({
        status: "not_attempted",
        delivered: false,
        channel: "phone",
        reason: "Phone transport is not configured.",
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      });
    } else {
      let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
      try {
        rawOutcome = await this.deps.phone.alert({
          title: `The ${label} build failed`,
          body: tell.text.slice(0, PHONE_BODY_MAX),
        });
      } catch (error) {
        console.warn("[build-watch] could not send a build failure to the phone:", error);
        rawOutcome = error instanceof Error ? error : new Error(String(error));
      }
      const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
      delivery = sanitizeNotificationDelivery({
        status: norm.notificationDeliveryStatus,
        delivered: norm.delivered,
        channel: "phone",
        ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      });
    }
    if (delivery.delivered && this.deps.notify) {
      const hookDelivery = await this.invokeNotifyHook(c, tell, label, nowMs, recordedAt);
      if (!hookDelivery.delivered) delivery = hookDelivery;
    }
    const sent = delivery.delivered;
    // The digest reaches the brain untainted, and the failure line quotes the compiler, which
    // quotes the project's source: so the line names the build, never the error. Only claim the
    // send when it actually succeeded.
    const when = tell.lineage ? ` at ${clockTime(tell.lineage.sequence)}` : "";
    const named = `The ${label} build failed${onBranch(tell.lineage?.branch ?? "-")}${when}`;
    const text = sent
      ? `${named}. I sent it to your phone.`
      : this.deps.inbox
        ? `${named}; the error is on its Mission Inbox item.`
        : `${named}.`;
    const digestItem: AttentionItem = {
      id: lineage ? lineageId(c.id, lineage) : `${TASK_PREFIX}${c.id}:phone`,
      kind: "mission",
      urgency: "digestible",
      text,
      plain: text,
      ...(lineage ? { buildLineage: lineage } : {}),
    };
    return { delivery, digestItem };
  }

  private phoneReachable(): boolean {
    try {
      return this.deps.phone?.reachable() === true;
    } catch (error) {
      this.warnOnce("phone", "could not tell whether the phone is reachable", error);
      return false;
    }
  }

  private isHandsOff(): boolean {
    try {
      return this.deps.handsOff?.() === true;
    } catch (error) {
      this.warnOnce("hands-off", "could not check Hands-Off state", error);
      return true;
    }
  }

  private isDoNotDisturb(): boolean {
    try {
      return this.deps.doNotDisturb?.() === true;
    } catch (error) {
      this.warnOnce("dnd", "could not check Do-Not-Disturb state", error);
      return true;
    }
  }

  private async invokeNotifyHook(
    c: Commitment,
    tell: PendingTell,
    label: string,
    nowMs: number,
    recordedAt: string,
  ): Promise<WatchNotificationDeliveryRecord> {
    const notify = this.deps.notify;
    if (!notify) {
      return sanitizeNotificationDelivery({
        status: "not_attempted",
        delivered: false,
        channel: "callback",
        reason: "Notification callback is not configured.",
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      });
    }
    let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
    try {
      rawOutcome = await notify({
        projectId: c.id,
        projectName: label,
        targetName: tell.lineage?.target ?? `${label}Editor`,
        status: tell.reason,
        title: `Build watch: ${label}`,
        summary: tell.text,
        alertId: tell.key,
        branch: tell.lineage?.branch ?? null,
      });
    } catch (error) {
      console.warn("[build-watch] notification callback rejected:", error);
      rawOutcome = error instanceof Error ? error : new Error(String(error));
    }
    const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
    return sanitizeNotificationDelivery({
      status: norm.notificationDeliveryStatus,
      delivered: norm.delivered,
      channel: "callback",
      ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  }

  private async deliverTell(
    c: Commitment,
    tell: PendingTell,
    label: string,
    asNotice = false,
    handsOff = false,
  ): Promise<WatchNotificationDeliveryRecord> {
    const nowMs = this.now();
    const recordedAt = new Date(nowMs).toISOString();
    if (handsOff || this.isHandsOff()) {
      return sanitizeNotificationDelivery({
        status: "suppressed",
        delivered: false,
        channel: "none",
        reason: "Hands-Off mode active.",
        tellKey: tell.key,
        tellReason: tell.reason,
        recordedAt,
      });
    }
    const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
    const showNotice = this.deps.showNotice;
    let primary: WatchNotificationDeliveryRecord | null = null;
    if (asNotice && showNotice) {
      // In a game a voice would talk over it: the line goes on screen, and the card is in the inbox.
      try {
        const res = await showNotice.call(this.deps, tell.text);
        if (res === undefined) {
          primary = sanitizeNotificationDelivery({
            status: "delivered",
            delivered: true,
            channel: "notice",
            tellKey: tell.key,
            tellReason: tell.reason,
            recordedAt,
          });
        } else {
          const norm = normalizeBuildNotificationOutcome(res, { nowMs });
          primary = sanitizeNotificationDelivery({
            status: norm.notificationDeliveryStatus,
            delivered: norm.delivered,
            channel: "notice",
            ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
            tellKey: tell.key,
            tellReason: tell.reason,
            recordedAt,
          });
        }
      } catch (error) {
        console.warn("[build-watch] could not show a build result:", error);
        const norm = normalizeBuildNotificationOutcome(
          error instanceof Error ? error : new Error(String(error)),
          { nowMs },
        );
        primary = sanitizeNotificationDelivery({
          status: norm.notificationDeliveryStatus,
          delivered: norm.delivered,
          channel: "notice",
          ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
          tellKey: tell.key,
          tellReason: tell.reason,
          recordedAt,
        });
      }
    } else if (this.deps.raise) {
      // The card's items. Only this path reads the stories: a notice, the phone and the digest
      // never match one, note a callback or make an offer.
      const card = this.storyCard(c, tell);
      let rawOutcome: BuildNotificationDispatchOutcome | Error | undefined;
      try {
        rawOutcome = await this.deps.raise({
          kind: "mission",
          urgency: "timely",
          requested: true,
          key: tell.key,
          text: tell.text,
          plain: tell.text,
          // A failure line quotes the compiler, which quotes the project's source.
          ...(tell.reason === "failure" ? { outsideText: true } : {}),
          ...(card.detail ? { detail: card.detail } : {}),
          ...(lineage ? { buildLineage: lineage } : {}),
        });
      } catch (error) {
        console.warn("[build-watch] could not tell a build result:", error);
        rawOutcome = error instanceof Error ? error : new Error(String(error));
      }
      const norm = normalizeBuildNotificationOutcome(rawOutcome, { nowMs });
      if (!norm.delivered) console.warn(`[build-watch] a ${tell.reason} line was not told`);
      const storyId = this.settleStoryCard(c, card, norm.delivered);
      primary = sanitizeNotificationDelivery({
        status: norm.notificationDeliveryStatus,
        delivered: norm.delivered,
        channel: "desktop",
        ...(norm.reason !== undefined ? { reason: norm.reason } : {}),
        tellKey: tell.key,
        tellReason: tell.reason,
        ...(storyId !== undefined ? { storyId } : {}),
        recordedAt,
      });
    }

    if (this.deps.notify) {
      const hookDelivery = await this.invokeNotifyHook(c, tell, label, nowMs, recordedAt);
      if (primary === null) return hookDelivery;
      if (primary.delivered && !hookDelivery.delivered) return hookDelivery;
      return primary;
    }

    if (primary !== null) return primary;
    return sanitizeNotificationDelivery({
      status: "not_attempted",
      delivered: false,
      channel: "none",
      reason: "No notification transport configured.",
      tellKey: tell.key,
      tellReason: tell.reason,
      recordedAt,
    });
  }

  /**
   * What a raised tell's card carries (C1). A failure card carries its item, with the id of the
   * newest saved story it matches; a green-again card for a told chain carries the items that
   * passed, with one offer to save what fixed them. The tell's words and key are never touched
   * (A4). A fault here is warned about without its text, and the card is the one it was before
   * stories (R22).
   */
  private storyCard(c: Commitment, tell: PendingTell): StoryCard {
    const plain: StoryCard =
      tell.reason === "failure" && tell.detail ? { detail: [tell.detail] } : {};
    if (tell.reason !== "failure" && tell.reason !== "green_again") return plain;
    try {
      const stories = this.deps.stories?.() ?? null;
      if (!stories) return plain;
      if (tell.reason === "green_again") return offerCard(c, tell, stories) ?? plain;
      const { detail: item, lineage } = tell;
      const signature = item ? errorSignature(item) : null;
      if (!item || !lineage || signature === null) return plain;
      const root = c.subject.projectDir;
      const storyId = stories.store.match({ root, target: lineage.target, signature });
      if (storyId === null) return plain;
      return {
        detail: [{ ...item, storyId }],
        callback: { store: stories.store, storyId, run: lineage.run },
      };
    } catch {
      console.warn(
        "[build-watch] could not check the saved stories; the tell goes out without them",
      );
      return plain;
    }
  }

  /**
   * After the raise. A card that was told and named a story notes the callback, without the tell
   * waiting for it, and answers the story's id for the delivery record (R20). An offer whose
   * card was not told is taken back.
   */
  private settleStoryCard(c: Commitment, card: StoryCard, delivered: boolean): string | undefined {
    if (!delivered) {
      try {
        if (card.offer) card.offer.offers.take(card.offer.offerId);
      } catch {
        console.warn("[build-watch] could not take back a story offer");
      }
      return undefined;
    }
    if (!card.callback) return undefined;
    const { store, storyId, run } = card.callback;
    void Promise.resolve()
      .then(() => store.noteCallback(storyId, { watchId: c.id, run }))
      .catch(() => {
        console.warn("[build-watch] could not note a story callback");
      });
    return storyId;
  }

  private async end(id: string, reason: EndReason): Promise<void> {
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.ended = true;
      this.stopEditor(rt);
    }
    await this.ledger.end(id, reason);
    this.refreshUbtPoller();
  }

  private async syncInbox(id: string, change: InboxChange): Promise<void> {
    const inbox = this.deps.inbox;
    const c = this.ledger.get(id);
    if (!inbox || !c) return;
    const taskId = `${TASK_PREFIX}${id}`;
    let { summary, decision } = change;
    const { phoneCanAnswer } = this.deps;
    if (
      decision !== undefined &&
      phoneCanAnswer &&
      !this.safelyAnswerable(phoneCanAnswer, decision)
    ) {
      // The failure's words would make the Station keep this card to the PC. The card says only
      // that the build is failing; the error stays in the item's summary.
      summary = decision;
      const named = `The ${c.subject.projectName} build is failing. The error is in the watch's details.`;
      decision = this.safelyAnswerable(phoneCanAnswer, named)
        ? named
        : "The build is failing. The error is in the watch's details.";
    }
    try {
      // A watch's own news never makes it the task "stop", "undo that" or "where were we?"
      // mean: that stays whatever the user was last working on.
      await inbox.upsertTask({
        taskId,
        title: `Watching the ${c.subject.projectName} build`,
        source: "mission",
        status: inboxStatus(c),
        ...(summary !== undefined ? { summary } : {}),
        makeActionable: false,
      });
      if (decision !== undefined) {
        await inbox.setNextDecision({
          taskId,
          kind: "review",
          prompt: decision,
          options: [...DECISION_OPTIONS],
          makeActionable: false,
        });
      }
      this.warned.delete(`inbox:${id}`);
    } catch (error) {
      this.warnOnce(`inbox:${id}`, "could not update the Mission Inbox", error);
    }
    this.safely("publish the Mission Inbox", () => {
      this.deps.publishInbox?.();
    });
  }

  /** A check that throws counts as "no": the safe card is the one that always works. */
  private safelyAnswerable(check: (prompt: string) => boolean, prompt: string): boolean {
    try {
      return check(prompt);
    } catch {
      return false;
    }
  }

  private async clearInboxDecision(id: string): Promise<void> {
    const inbox = this.deps.inbox;
    if (!inbox?.clearTaskDecision) return;
    try {
      await inbox.clearTaskDecision(`${TASK_PREFIX}${id}`);
    } catch (error) {
      this.warnOnce(`inbox-card:${id}`, "could not take down a Mission Inbox card", error);
    }
  }

  // ---------- The editor source ----------

  private startEditor(c: Commitment, rt: WatchRuntime): Promise<void> {
    if (this.phase !== "running" || rt.ended || rt.editor) return Promise.resolve();
    if (rt.editorStarting) return rt.editorStarting;
    const { id } = c;
    const warnKey = `editor:${id}`;
    rt.editorStarting = Promise.resolve()
      .then(() =>
        this.watchEditorLogs(c.subject.projectPath, (event) => {
          this.onEditorBuild(id, event);
        }),
      )
      .then(
        (handle) => {
          this.warned.delete(warnKey);
          if (this.phase !== "running" || rt.ended) handle.stop();
          else rt.editor = handle;
        },
        (error: unknown) => {
          this.warnOnce(warnKey, `could not watch the ${c.subject.projectName} editor logs`, error);
        },
      )
      .finally(() => {
        rt.editorStarting = null;
      });
    return rt.editorStarting;
  }

  private watchEditorLogs(
    projectPath: string,
    onBuild: (event: UnrealWatchedBuildEvent) => void,
  ): Promise<EditorLogWatch> {
    if (this.deps.watchEditorLogs) return this.deps.watchEditorLogs(projectPath, onBuild);
    return watchNextBuild({
      projectPath,
      pollIntervalMs: this.pollIntervalMs,
      onBuildDetected: onBuild,
    });
  }

  private stopEditor(rt: WatchRuntime): void {
    const editor = rt.editor;
    rt.editor = null;
    if (editor) this.safely("stop an editor log watcher", () => editor.stop());
  }

  /**
   * The run key is the segment's timestamped header line, never the log's name: a renamed log is
   * one run. A header with no timestamp is the same text on every compile, so such a segment is
   * told apart by its content and where it starts, and keyed by the log's mtime and a counter.
   */
  private onEditorBuild(id: string, event: UnrealWatchedBuildEvent): void {
    const rt = this.runtimes.get(id);
    if (!rt || rt.ended || this.phase !== "running") return;
    const parse = event.parseResult;
    const outcome = outcomeOf(parse.status);
    if (!outcome) return;
    let runKey: string | null = null;
    if (HEADER_TIMESTAMP.test(parse.segmentHeaderLine)) {
      runKey = shortHash(parse.segmentHeaderLine);
      if (rt.seen.has(runKey)) return;
      rt.seen.add(runKey);
    } else {
      const segment = `${parse.buildSegmentHash}:${parse.segmentStartLine}`;
      if (rt.seenSegments.has(segment)) return;
      rt.seenSegments.add(segment);
    }
    const firstError = firstErrorOf(parse.firstError);
    const detail = detailOf(parse.firstError, this.ledger.get(id)?.subject.projectDir);
    this.enqueueInBackground(async () => {
      const at = (await mtimeOf(event.logFile)) ?? this.now();
      const logText = await readLogMetadataSample(event.logFile);
      const buildRevision = extractBuildRevision(logText);
      await this.applyResult(id, {
        at,
        outcome,
        runKey: runKey ?? `editor:${at}:${(rt.counter += 1)}`,
        source: "editor",
        target: null,
        firstError,
        ...detail,
        ...(logText !== undefined ? { logText } : {}),
        ...(buildRevision !== undefined ? { buildRevision } : {}),
      });
    });
  }

  // ---------- The UnrealBuildTool source ----------

  private withUbtLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ubtLock.then(task);
    this.ubtLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** One pass over UnrealBuildTool's logs, after any pass already running. Never throws. */
  private async pollUbt(): Promise<void> {
    this.ubtPassesWaiting += 1;
    try {
      await this.withUbtLock(() => this.ubtPass());
    } catch (error) {
      this.warnOnce("ubt-pass", "could not check UnrealBuildTool's log", error);
    } finally {
      this.ubtPassesWaiting -= 1;
    }
  }

  private refreshUbtPoller(): void {
    const wanted =
      this.phase === "running" &&
      this.ledger.ubtLogApproved() &&
      this.ledger.list({ active: true }).length > 0;
    if (wanted && !this.ubtTimer) {
      this.ubtTimer = setInterval(() => {
        if (this.ubtPassesWaiting === 0) void this.pollUbt();
      }, this.pollIntervalMs);
      this.ubtTimer.unref();
    } else if (!wanted && this.ubtTimer) {
      clearInterval(this.ubtTimer);
      this.ubtTimer = null;
    }
  }

  /** Call under the UBT lock. */
  private async ubtPass(): Promise<void> {
    if (this.phase !== "running" || !this.ledger.ubtLogApproved()) return;
    const active = this.ledger.list({ active: true });
    if (active.length === 0) return;
    // A watch that began before UnrealBuildTool's log was approved gets its baseline now.
    for (const c of active) {
      const rt = this.runtimeFor(c.id);
      if (!rt.ubtBaselined) await this.baselineUbt(c, rt);
    }
    let readable = false;
    for (const path of this.deps.ubtLogPaths()) {
      if (await this.pollUbtFile(path)) readable = true;
    }
    this.ubtReadable = readable;
  }

  /** Reads one log if it changed since it was last read. True when it could be read. */
  private async pollUbtFile(path: string): Promise<boolean> {
    const warnKey = `ubt:${path}`;
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if (!isMissing(error)) this.warnOnce(warnKey, "could not check UnrealBuildTool's log", error);
      this.ubtSeen.delete(path);
      return false;
    }
    if (!info.isFile()) return false;
    const before = this.ubtSeen.get(path);
    if (before && before.size === info.size && before.mtimeMs === info.mtimeMs) return true;
    let run: UbtRun | null;
    try {
      run = await readUbtLogFile(path);
    } catch (error) {
      this.warnOnce(warnKey, "could not read UnrealBuildTool's log", error);
      this.ubtSeen.delete(path);
      return false;
    }
    // Deleted or replaced between the stat and the read: no result, and read again next time.
    if (run === null) {
      this.ubtSeen.delete(path);
      return false;
    }
    this.warned.delete(warnKey);
    this.ubtSeen.set(path, { size: info.size, mtimeMs: info.mtimeMs });
    const logText = await readLogMetadataSample(path);
    this.takeUbtRun(run, info.mtimeMs, logText);
    return true;
  }

  /** A run for no watched project, or of no outcome, is dropped here and never written anywhere. */
  private takeUbtRun(run: UbtRun, mtimeMs: number, logText?: string): void {
    if (this.phase !== "running") return;
    const outcome = outcomeOf(run.parse.status);
    if (!outcome || !run.projectPath) return;
    const c = this.ledger.findActiveByProject(run.projectPath, this.platform);
    if (!c) return;
    const rt = this.runtimes.get(c.id);
    if (!rt || rt.ended || !rt.ubtBaselined) return;
    const at = Number.isFinite(mtimeMs) ? mtimeMs : this.now();
    const runKey = run.runKey ?? `ubt:${at}:${(rt.counter += 1)}`;
    if (rt.seen.has(runKey)) return;
    rt.seen.add(runKey);
    const { id } = c;
    const buildRevision = extractBuildRevision(logText);
    const input: ResultInput = {
      at,
      outcome,
      runKey,
      source: "ubt",
      target: run.target,
      firstError: firstErrorOf(run.parse.firstError),
      ...detailOf(run.parse.firstError, c.subject.projectDir),
      ...(logText !== undefined ? { logText } : {}),
      ...(buildRevision !== undefined ? { buildRevision } : {}),
    };
    this.enqueueInBackground(() => this.applyResult(id, input));
  }

  /**
   * Marks the finished runs already in the logs for this project as seen, so a watch reports
   * only builds after it began. A run still going is left to be reported when it ends.
   * Call under the UBT lock. Returns the newest run.
   */
  private async baselineUbt(c: Commitment, rt: WatchRuntime): Promise<UbtRunOnDisk | null> {
    const runs = await this.ubtRunsFor(c.subject.projectPath);
    // A pass already took its baseline: a run since then is news, not baseline.
    if (rt.ubtBaselined) return runs[0] ?? null;
    for (const found of runs) {
      if (found.run.runKey && outcomeOf(found.run.parse.status)) rt.seen.add(found.run.runKey);
      // Only this project's runs: another watch may still be owed what this log holds.
      this.ubtSeen.set(found.path, { size: found.size, mtimeMs: found.mtimeMs });
    }
    rt.ubtBaselined = true;
    return runs[0] ?? null;
  }

  /** This project's runs in UnrealBuildTool's logs now, newest first. Call under the lock. */
  private async ubtRunsFor(projectPath: string): Promise<UbtRunOnDisk[]> {
    const found: UbtRunOnDisk[] = [];
    for (const path of this.deps.ubtLogPaths()) {
      try {
        const info = await stat(path);
        if (!info.isFile()) continue;
        const run = await readUbtLogFile(path);
        if (run?.projectPath && sameProjectPath(run.projectPath, projectPath, this.platform)) {
          found.push({ path, run, size: info.size, mtimeMs: info.mtimeMs });
        }
      } catch {
        // Missing or unreadable: there is no run in it to know about.
      }
    }
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  // ---------- Helpers ----------

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private get pollIntervalMs(): number {
    return this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private runtimeFor(id: string): WatchRuntime {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = {
        seen: new Set(),
        seenSegments: new Set(),
        counter: 0,
        branch: null,
        sourceSeenAt: null,
        editor: null,
        editorStarting: null,
        ubtBaselined: false,
        ended: false,
      };
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  private branchOf(c: Commitment): string {
    return this.runtimes.get(c.id)?.branch ?? c.last?.branch ?? "-";
  }

  private async readBranch(projectDir: string): Promise<string> {
    try {
      return this.deps.readBranch
        ? await this.deps.readBranch(projectDir)
        : branchLabel(await readGitBranch(projectDir));
    } catch (error) {
      this.warnOnce(`branch:${projectDir}`, "could not read a project's branch", error);
      return "-";
    }
  }

  /**
   * Resolves honest branch provenance for a build log without blindly stamping current `.git/HEAD`
   * onto an offline/historical failure written before a branch switch:
   * (1) explicit caller/log metadata (`Branch:`, `GitBranch=`, `[branch=...]`),
   * (2) `.git/logs/HEAD` reflog timestamps compared against `logTimestampMs`,
   * (3) fail-closed `"historical_mismatch"` (`branch: "unknown"`) if HEAD switched after the log
   *     was written (or since the watch last ran) and the original branch cannot be verified.
   */
  private async resolveBuildBranch(
    projectDir: string,
    logTimestampMs: number,
    options: {
      logText?: string;
      explicitBranch?: string;
      whileOff?: boolean;
      observedBranch?: string;
      observedHeadMtimeMs?: number;
    } = {},
  ): Promise<ResolvedBuildBranch> {
    const currentHead = await this.readBranch(projectDir);
    const repoRoot = await findGitWorkTreeRoot(projectDir);
    const headMtimeMs = repoRoot ? await mtimeOf(join(repoRoot.gitDir, "HEAD")) : null;

    if (options.explicitBranch && options.explicitBranch.trim() !== "") {
      const branch = options.explicitBranch.trim();
      return {
        branch,
        currentHead,
        branchAttribution: "explicit",
        mismatchedWithHead: currentHead !== "-" && branch !== currentHead,
        headMtimeMs,
      };
    }

    const logMeta = extractBuildLogBranchMetadata(options.logText);
    if (logMeta.branch) {
      return {
        branch: logMeta.branch,
        currentHead,
        branchAttribution: "log_metadata",
        mismatchedWithHead: currentHead !== "-" && logMeta.branch !== currentHead,
        headMtimeMs,
      };
    }

    if (!repoRoot) {
      if (this.deps.readBranch && currentHead !== "-") {
        if (
          options.whileOff &&
          options.observedBranch &&
          options.observedBranch !== "-" &&
          currentHead !== options.observedBranch
        ) {
          return {
            branch: "unknown",
            currentHead,
            branchAttribution: "historical_mismatch",
            mismatchedWithHead: true,
            headMtimeMs: null,
          };
        }
        return {
          branch: currentHead,
          currentHead,
          branchAttribution: "current_head",
          mismatchedWithHead: false,
          headMtimeMs: null,
        };
      }
      return {
        branch: "-",
        currentHead: "-",
        branchAttribution: "unknown",
        mismatchedWithHead: false,
        headMtimeMs: null,
      };
    }

    const checkouts = await readGitCheckoutReflog(repoRoot.gitDir);
    const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;

    // Explicit commit SHA provenance in the build log overrides timestamp ambiguity:
    // accept if it uniquely proves current HEAD (not the pre-checkout commit), reject if it
    // matches the pre-checkout commit.
    if (logMeta.commitSha) {
      const headCtx = readGitHeadContextSync(repoRoot.worktreeDir);
      const currentHeadSha = headCtx.commitSha ?? null;
      if (currentHeadSha) {
        const matchesCurrentSha = commitShaMatches(logMeta.commitSha, currentHeadSha);
        const matchesOldSha = Boolean(
          latestCheckout && commitShaMatches(logMeta.commitSha, latestCheckout.oldSha),
        );
        if (matchesCurrentSha && !matchesOldSha) {
          return {
            branch: currentHead,
            currentHead,
            branchAttribution: "log_metadata",
            mismatchedWithHead: false,
            headMtimeMs,
          };
        }
        if (!matchesCurrentSha && matchesOldSha) {
          const prevBranch = validCheckoutBranch(latestCheckout?.checkoutFrom);
          if (prevBranch) {
            return {
              branch: prevBranch,
              currentHead,
              branchAttribution: "git_reflog",
              mismatchedWithHead: currentHead !== "-" && prevBranch !== currentHead,
              headMtimeMs,
            };
          }
          return {
            branch: "unknown",
            currentHead,
            branchAttribution: "historical_mismatch",
            mismatchedWithHead: true,
            headMtimeMs,
          };
        }
      }
    }

    const prov = resolveBuildLogBranchProvenance({
      projectDir: repoRoot.worktreeDir,
      logText: options.logText,
      logTimestampMs,
    });
    const headMtimeInFutureOfClock = headMtimeMs !== null && headMtimeMs > this.now() + 5_000;
    const observedSwitched =
      options.observedBranch !== undefined &&
      options.observedBranch !== "-" &&
      currentHead !== "-" &&
      currentHead !== options.observedBranch;
    const headFileTouchedSinceWatch =
      options.observedHeadMtimeMs !== undefined &&
      headMtimeMs !== null &&
      Math.trunc(headMtimeMs) > Math.trunc(options.observedHeadMtimeMs);

    if (prov.branchAttribution === "log_metadata" && prov.branch) {
      return {
        branch: prov.branch,
        currentHead,
        branchAttribution: "log_metadata",
        mismatchedWithHead: currentHead !== "-" && prov.branch !== currentHead,
        headMtimeMs,
      };
    }

    if (prov.branchAttribution === "git_reflog" && prov.branch) {
      return {
        branch: prov.branch,
        currentHead,
        branchAttribution: "git_reflog",
        mismatchedWithHead: currentHead !== "-" && prov.branch !== currentHead,
        headMtimeMs,
      };
    }

    if (prov.branchAttribution === "historical_mismatch") {
      const fromReflog =
        prov.reason !== undefined &&
        /\b(?:reflog|checkout|checkouts)\b/i.test(prov.reason);
      if (fromReflog || !headMtimeInFutureOfClock || observedSwitched || headFileTouchedSinceWatch) {
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
      return {
        branch: currentHead,
        currentHead,
        branchAttribution: "current_head",
        mismatchedWithHead: false,
        headMtimeMs,
      };
    }

    if (prov.branchAttribution === "current_head") {
      // Strict `<=` causality guard on exact timestamp ties (`logTimestampMs === checkoutTimestampMs`
      // or `logTimestampMs === headMtimeMs`): never attribute a log written at or before a branch
      // switch to the newly checked-out branch unless explicit log provenance proved it above.
      const logMs = Math.trunc(logTimestampMs);
      const logSec = Math.floor(logMs / 1000);
      const headMs = headMtimeMs !== null ? Math.trunc(headMtimeMs) : null;
      if (checkouts.length > 0) {
        const sameSecCheckouts = checkouts.filter((e) => e.timestampSec === logSec);
        const strictlyAfterCheckouts = checkouts.filter((e) => e.timestampSec > logSec);
        const latestSameSecProvenAfter =
          latestCheckout !== undefined &&
          headMs !== null &&
          Math.floor(headMs / 1000) >= latestCheckout.timestampSec &&
          logMs > headMs;
        if (
          strictlyAfterCheckouts.length === 0 &&
          sameSecCheckouts.length > 1 &&
          !latestSameSecProvenAfter
        ) {
          return {
            branch: "unknown",
            currentHead,
            branchAttribution: "historical_mismatch",
            mismatchedWithHead: true,
            headMtimeMs,
          };
        }
        let firstCheckoutAtOrAfterLog: ParsedCheckoutReflogEntry | null = null;
        for (let i = 0; i < checkouts.length; i += 1) {
          const entry = checkouts[i];
          if (!entry) continue;
          const isLast = i === checkouts.length - 1;
          const strictlyAfterSec = entry.timestampSec > logSec;
          const sameSecNotProvenAfter =
            entry.timestampSec === logSec && !(isLast && latestSameSecProvenAfter);
          if (strictlyAfterSec || sameSecNotProvenAfter) {
            firstCheckoutAtOrAfterLog = entry;
            break;
          }
        }
        if (firstCheckoutAtOrAfterLog) {
          const prevBranch = validCheckoutBranch(firstCheckoutAtOrAfterLog.checkoutFrom);
          if (prevBranch) {
            return {
              branch: prevBranch,
              currentHead,
              branchAttribution: "git_reflog",
              mismatchedWithHead: currentHead !== "-" && prevBranch !== currentHead,
              headMtimeMs,
            };
          }
          return {
            branch: "unknown",
            currentHead,
            branchAttribution: "historical_mismatch",
            mismatchedWithHead: true,
            headMtimeMs,
          };
        }
      }
      if (
        headMs !== null &&
        logMs <= headMs &&
        (!headMtimeInFutureOfClock || observedSwitched || headFileTouchedSinceWatch)
      ) {
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
      if (options.whileOff && observedSwitched) {
        const hasReflog = await isFile(join(repoRoot.gitDir, "logs", "HEAD"));
        if (!hasReflog) {
          return {
            branch: "unknown",
            currentHead,
            branchAttribution: "historical_mismatch",
            mismatchedWithHead: true,
            headMtimeMs,
          };
        }
      }
      return {
        branch: currentHead,
        currentHead,
        branchAttribution: "current_head",
        mismatchedWithHead: false,
        headMtimeMs,
      };
    }

    return {
      branch: currentHead === "-" ? "-" : "unknown",
      currentHead,
      branchAttribution: "unknown",
      mismatchedWithHead: false,
      headMtimeMs,
    };
  }

  private policyWatch(c: Commitment): PolicyWatch {
    const deadline = c.deadline === undefined ? Number.NaN : Date.parse(c.deadline);
    return {
      id: c.id,
      projectName: c.subject.projectName,
      projectDir: c.subject.projectDir,
      startedAt: Date.parse(c.createdAt),
      endsAt: Date.parse(c.endsAt),
      ...(Number.isFinite(deadline) ? { deadline } : {}),
      graceMs: this.deps.graceMs ?? GRACE_MS,
    };
  }

  private currentMoment(): TellMoment {
    try {
      return this.deps.moment();
    } catch (error) {
      this.warnOnce("moment", "could not tell whether now is a good moment", error);
      return "busy";
    }
  }

  private async anySourceReadable(c: Commitment): Promise<boolean> {
    if (await isDirectory(c.subject.logsDir)) return true;
    if (!this.ledger.ubtLogApproved()) return false;
    for (const path of this.deps.ubtLogPaths()) {
      if (await isFile(path)) return true;
    }
    return false;
  }

  private async anyUbtFolder(): Promise<boolean> {
    for (const path of this.deps.ubtLogPaths()) {
      if (await isDirectory(dirname(path))) return true;
    }
    return false;
  }

  /**
   * When the editor last wrote a log, and the last build it logged with its run key (null when
   * its header has no timestamp to tell it from the next).
   */
  private async editorLogsNow(
    subject: CommitmentSubject,
    branch: string,
  ): Promise<{ newestAt: number | null; last: (TimedRecord & { runKey: string | null }) | null }> {
    let newestAt: number | null = null;
    try {
      for (const entry of await readdir(subject.logsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".log")) continue;
        const at = await mtimeOf(join(subject.logsDir, entry.name));
        if (at !== null && (newestAt === null || at > newestAt)) newestAt = at;
      }
    } catch {
      return { newestAt: null, last: null };
    }
    try {
      const file = await findLatestUnrealBuildLog(subject.projectDir);
      const at = file === null ? null : await mtimeOf(file);
      if (file === null || at === null) return { newestAt, last: null };
      const tail = await readTail(file, MAX_UNREAL_LOG_TAIL_BYTES);
      const headSample = await readLogMetadataSample(file);
      const parse = parseUnrealBuildLog(tail, {
        projectDir: subject.projectDir,
      });
      const outcome = outcomeOf(parse.status);
      if (!outcome) return { newestAt, last: null };
      const header = parse.segmentHeaderLine;
      const runKey = HEADER_TIMESTAMP.test(header) ? shortHash(header) : null;
      const firstError = firstErrorOf(parse.firstError);
      return {
        newestAt,
        last: {
          atMs: at,
          runKey,
          logText: headSample ?? tail,
          record: {
            at: new Date(at).toISOString(),
            outcome,
            branch,
            run: runKey ?? `editor:${at}`,
            source: "editor",
            ...(firstError ? { firstError } : {}),
          },
          ...detailOf(parse.firstError, subject.projectDir),
        },
      };
    } catch {
      return { newestAt, last: null };
    }
  }

  /** Runs `act`; a dependency that throws is logged and does not stop the rest of the step. */
  private safely(what: string, act: () => void): void {
    try {
      act();
    } catch (error) {
      console.warn(`[build-watch] could not ${what}:`, error);
    }
  }

  /** Logs the first failure for `key` until it works again, not every poll. */
  private warnOnce(key: string, what: string, error: unknown): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`[build-watch] ${what}:`, error);
  }
}

interface TimedRecord {
  atMs: number;
  record: WatchResultRecord;
  /** The failure's card item, kept beside the record so the record's words stay as they were. */
  detail?: DetailItem;
  /** Bounded head+tail sample used for branch/revision provenance. */
  logText?: string;
}

function restoreToldAfterUndelivered(
  finalState: WatchPolicyState,
  prevState: WatchPolicyState,
  tell: PendingTell,
  status: WatchNotificationDeliveryStatus,
): void {
  if (prevState.told) finalState.told = structuredClone(prevState.told);
  else delete finalState.told;
  if (prevState.lastFailureTellAt !== undefined) {
    finalState.lastFailureTellAt = prevState.lastFailureTellAt;
  } else {
    delete finalState.lastFailureTellAt;
  }
  if (status === "suppressed") {
    finalState.pendingTell = structuredClone(tell);
  }
}

function suppressionReasonFor(
  moment: TellMoment,
  phone: boolean,
  handsOff: boolean,
  dnd: boolean,
): string {
  if (handsOff) return "Suppressed while Hands-Off mode is active.";
  if (dnd) return "Suppressed while Do-Not-Disturb is active.";
  if (moment === "game") return "Suppressed during Game Mode.";
  if (moment === "away" && !phone) return "Suppressed while away with no reachable phone.";
  if (moment === "busy") return "Suppressed while busy / Do-Not-Disturb.";
  return "Suppressed by notification cooldown or policy.";
}

function extractBuildRevision(logText?: string): number | undefined {
  if (!logText) return undefined;
  const match = BUILD_REVISION_RE.exec(logText);
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

async function findGitWorkTreeRoot(
  startDir: string,
): Promise<{ worktreeDir: string; gitDir: string } | null> {
  let dir = startDir;
  for (;;) {
    const gitDir = await gitDirOfWorkTree(dir);
    if (gitDir === null) return null;
    if (gitDir !== "none") return { worktreeDir: dir, gitDir };
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readLogMetadataSample(path: string): Promise<string | undefined> {
  try {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      if (size <= 0) return "";
      const readChunk = async (start: number, length: number): Promise<string> => {
        const buf = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        return buf.subarray(0, offset).toString("utf8");
      };
      if (size <= LOG_META_SAMPLE_BYTES * 2) {
        return await readChunk(0, size);
      }
      const head = await readChunk(0, LOG_META_SAMPLE_BYTES);
      const tail = await readChunk(size - LOG_META_SAMPLE_BYTES, LOG_META_SAMPLE_BYTES);
      return `${head}\n${tail}`;
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/** A green-again card with an offer: the items that passed, each resolved and naming the offer. */
function offerCard(c: Commitment, tell: PendingTell, stories: Stories): StoryCard | null {
  const draft = storyDraftOf(c, tell, stories.store);
  if (!draft) return null;
  const offerId = stories.offers.create(draft);
  return {
    detail: (tell.fixed?.items ?? []).map((item): DetailItem => ({
      ...item,
      resolved: true,
      offerId,
    })),
    offer: { offers: stories.offers, offerId },
  };
}

/**
 * The draft a green-again card offers, built by code from the chain's log, the watch's subject and
 * the tell's lineage, never from the window (R19). Null when no offer is made: a chain with no log
 * or no items, the project excluded now, a store that can't be read, no item with a signature, or
 * a story that already covers one of them (D-11).
 */
function storyDraftOf(c: Commitment, tell: PendingTell, store: StoriesStore): StoryDraft | null {
  const { fixed } = tell;
  const run = tell.lineage?.run;
  if (!fixed || fixed.items.length === 0 || run === undefined) return null;
  const root = c.subject.projectDir;
  // Readability is asked before the overlap: an unreadable store answers "no overlap" (R18).
  if (store.excludesProject(root) || !store.canRead()) return null;
  const signatures = [
    ...new Set(
      fixed.items
        .map((item) => errorSignature(item))
        .filter((signature): signature is string => signature !== null),
    ),
  ];
  if (signatures.length === 0) return null;
  const match = { root, target: fixed.target, signatures };
  if (store.hasOverlap(match)) return null;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const passedAt = iso(fixed.passedAt);
  return {
    goal: `the ${buildName(c.subject.projectName, fixed.target)} build`,
    items: fixed.items.map(storyItemOf),
    redForMs: fixed.passedAt - fixed.startedAt,
    failedRuns: fixed.failedRuns,
    steps: [
      ...fixed.steps.map((step) => ({
        at: iso(step.at),
        outcome: "failed" as const,
        branch: step.branch,
      })),
      { at: passedAt, outcome: "passed", branch: fixed.branch },
    ],
    evidence: {
      project: c.subject.projectName,
      target: fixed.target,
      branch: fixed.branch,
      run,
      passedAt,
    },
    match,
  };
}

/** An item as a story keeps it: no absolute path, root, jump id or story field (R19). */
function storyItemOf(item: DetailItem): StoryErrorItem {
  return {
    ...(item.code !== undefined ? { code: item.code } : {}),
    ...(item.file !== undefined ? { file: item.file } : {}),
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(item.column !== undefined ? { column: item.column } : {}),
    text: item.text,
  };
}

/** `{ detail }` for a failure's full error, built with the watch's approved project root. */
function detailOf(e: UnrealBuildError | null, root: string | undefined): { detail?: DetailItem } {
  return e ? { detail: detailFromUnrealError(e, root) } : {};
}

function toRecord(state: WatchPolicyState): Record<string, unknown> {
  return { ...state };
}

/** For lines owed while she was not running: into the digest, never aloud. */
function toDigest(step: PolicyStep): PolicyStep {
  const state = structuredClone(step.state);
  const effects: PolicyEffect[] = step.effects.map((effect) =>
    effect.kind === "tell" ? quietOf(effect.tell) : effect,
  );
  if (state.pendingTell) {
    effects.push(quietOf(state.pendingTell));
    delete state.pendingTell;
  }
  return { state, effects };
}

/** The end and lost-source lines go in as `watch:<id>:end`; one about a result keeps its lineage. */
function quietOf(tell: PendingTell): PolicyEffect {
  const aboutResult = tell.reason === "failure" || tell.reason === "green_again";
  return {
    kind: "quiet",
    text: tell.text,
    ...(aboutResult && tell.lineage ? { lineage: tell.lineage } : {}),
  };
}

function lineageId(id: string, lineage: BuildLineage): string {
  return `${TASK_PREFIX}${id}:${lineage.run}:${lineage.sequence}`;
}

function watchIdOf(taskId: string): string | null {
  if (!taskId.startsWith(TASK_PREFIX)) return null;
  const id = taskId.slice(TASK_PREFIX.length).trim();
  return id === "" ? null : id;
}

function inboxStatus(c: Commitment): NonNullable<UpsertInboxTaskInput["status"]> {
  if (c.status === "ended") return c.endReason === "cancelled" ? "stopped" : "completed";
  return c.status === "needs_you" ? "waiting_decision" : "running";
}

function outcomeOf(status: UnrealBuildStatus): BuildResult["outcome"] | null {
  if (status === "red") return "failed";
  if (status === "green") return "passed";
  return null;
}

/** The file as the project names it (or just its name), never a full path from the machine. */
function firstErrorOf(e: UnrealBuildError | null): WatchResultRecord["firstError"] {
  if (!e) return undefined;
  const file = e.file === "" ? undefined : (e.relativeFile ?? win32.basename(e.file));
  return { ...(file ? { file, line: e.line } : {}), phase: e.phase, message: e.message };
}

function ubtRecord(
  found: UbtRunOnDisk,
  branch: string,
  projectDir: string,
  branchAttribution?: WatchBranchAttribution,
): TimedRecord | null {
  const outcome = outcomeOf(found.run.parse.status);
  if (!outcome) return null;
  const firstError = firstErrorOf(found.run.parse.firstError);
  return {
    atMs: found.mtimeMs,
    record: {
      at: new Date(found.mtimeMs).toISOString(),
      outcome,
      branch,
      run: found.run.runKey ?? `ubt:${found.mtimeMs}`,
      source: "ubt",
      ...(branchAttribution !== undefined ? { branchAttribution } : {}),
      ...(firstError ? { firstError } : {}),
    },
    ...detailOf(found.run.parse.firstError, projectDir),
  };
}

function resultSummary(r: WatchResultRecord): string {
  const when = clockTime(Date.parse(r.at));
  const on = onBranch(r.branch);
  if (r.outcome === "passed") return `The last build passed${on} at ${when}.`;
  const e = r.firstError;
  const where = e?.file ? (e.line !== undefined ? `${e.file}:${e.line}` : e.file) : "";
  const message = e?.message.replace(/\s+/g, " ").trim().replace(TRAILING_STOPS, "") ?? "";
  const detail = [where, message].filter((part) => part !== "").join(": ");
  return `The last build failed${on} at ${when}${detail ? `: ${detail}` : ""}.`;
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function mtimeOf(path: string): Promise<number | null> {
  try {
    const { mtimeMs } = await stat(path);
    return Number.isFinite(mtimeMs) ? mtimeMs : null;
  } catch {
    return null;
  }
}

/** The last `maxBytes` of a log, from the first whole line. */
async function readTail(path: string, maxBytes: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await fh.close();
  }
}

interface ParsedCheckoutReflogEntry {
  oldSha: string;
  newSha: string;
  timestampSec: number;
  checkoutFrom: string;
  checkoutTo: string;
}

const MAX_REFLOG_TAIL_BYTES = 256 * 1024;
const ZERO_SHA = "0".repeat(40);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;
const VALID_GIT_BRANCH_TOKEN_RE = /^[A-Za-z0-9._/@+-]{1,120}$/;

function commitShaMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!SHORT_OR_FULL_SHA_RE.test(na) || !SHORT_OR_FULL_SHA_RE.test(nb)) return false;
  if (na === ZERO_SHA || nb === ZERO_SHA) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

function validCheckoutBranch(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = raw.replace(/^refs\/heads\//i, "").trim();
  if (!clean || FULL_SHA_RE.test(clean) || !VALID_GIT_BRANCH_TOKEN_RE.test(clean)) return null;
  return clean;
}

async function readGitCheckoutReflog(gitDir: string): Promise<ParsedCheckoutReflogEntry[]> {
  try {
    const raw = await readTail(join(gitDir, "logs", "HEAD"), MAX_REFLOG_TAIL_BYTES);
    const entries: ParsedCheckoutReflogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx < 0) continue;
      const meta = line.slice(0, tabIdx).trim();
      const message = line.slice(tabIdx + 1).trim();
      const metaMatch = /^([0-9a-f]{40})\s+([0-9a-f]{40})\s+.+?\s+(\d{9,12})\s+[+-]\d{4}$/i.exec(
        meta,
      );
      if (!metaMatch?.[1] || !metaMatch[2] || !metaMatch[3]) continue;
      const timestampSec = Number.parseInt(metaMatch[3], 10);
      if (!Number.isFinite(timestampSec)) continue;
      const checkoutMatch = /^checkout:\s+moving\s+from\s+(\S+)\s+to\s+(\S+)/i.exec(message);
      if (!checkoutMatch?.[1] || !checkoutMatch[2]) continue;
      entries.push({
        oldSha: metaMatch[1].toLowerCase(),
        newSha: metaMatch[2].toLowerCase(),
        timestampSec,
        checkoutFrom: checkoutMatch[1].replace(/^refs\/heads\//i, ""),
        checkoutTo: checkoutMatch[2].replace(/^refs\/heads\//i, ""),
      });
    }
    return entries;
  } catch {
    return [];
  }
}
