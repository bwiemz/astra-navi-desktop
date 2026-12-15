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
  type Commitment,
  type CommitmentLedger,
  type CommitmentSubject,
  type EndReason,
  type WatchResultRecord,
} from "./commitments.ts";
import { branchLabel, readGitBranch } from "./gitBranch.ts";
import type { ShipEvent } from "./initiative.ts";
import { detailFromUnrealError } from "./detailItems.ts";
import type { SetNextDecisionInput, UpsertInboxTaskInput } from "./missionInbox.ts";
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

export interface BuildWatchSupervisorDeps {
  ledger: CommitmentLedger;
  raise(event: ShipEvent): boolean;
  holdInDigest(item: AttentionItem): void;
  noteBuildResult(lineage: BuildLineage, id: string): void;
  /**
   * What the person is doing now: "free" (idle at the desk or talking to her), "busy" (on
   * do-not-disturb or in deep focus), "game" or "away". Fails closed to "busy".
   */
  moment(): TellMoment;
  /** Shows a line on screen without speaking. A deadline break-through in a game uses it. */
  showNotice?(text: string): void;
  /** The paired phone on the Station: a standing failure goes there while Captain is away. */
  phone?: {
    reachable(): boolean;
    /** True only when the alert was recorded. */
    alert(alert: { title: string; body: string }): boolean;
  };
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

interface ResultInput {
  at: number;
  outcome: BuildResult["outcome"];
  runKey: string;
  source: BuildResult["source"];
  target: string | null;
  firstError: WatchResultRecord["firstError"];
  detail?: DetailItem;
}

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
    return this.ledger.list().map((c) => ({
      id: c.id,
      projectName: c.subject.projectName,
      branch: this.branchOf(c),
      status: c.status,
      endsAt: c.endsAt,
      ...(c.deadline === undefined ? {} : { deadline: c.deadline }),
      promise: this.promiseNow(c),
      ...(c.last ? { last: c.last } : {}),
    }));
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
      missed.push({
        at: newestUbt.mtimeMs,
        outcome: ubtOutcome,
        runKey: ubtKey,
        source: "ubt",
        target: newestUbt.run.target,
        firstError: firstErrorOf(newestUbt.run.parse.firstError),
        ...detailOf(newestUbt.run.parse.firstError, c.subject.projectDir),
      });
    }
    // An open editor keeps writing its log, so the time alone says little: the key decides.
    const editor = (await this.editorLogsNow(c.subject, rt.branch ?? "-")).last;
    const editorKey = editor?.runKey;
    if (editor && editorKey && editor.atMs > after && !known.has(editorKey)) {
      // The editor watcher took it first: it is already on its way.
      if (!rt.seen.has(editorKey)) {
        rt.seen.add(editorKey);
        missed.push({
          at: editor.atMs,
          outcome: editor.record.outcome,
          runKey: editorKey,
          source: "editor",
          target: null,
          firstError: editor.record.firstError,
          ...(editor.detail ? { detail: editor.detail } : {}),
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
    const endsAt = deadline ?? input.endsAt ?? new Date(now + DEFAULT_WATCH_LIFETIME_MS);
    const words = editor && ubt ? SOURCE_WORDS.both : ubt ? SOURCE_WORDS.ubt : SOURCE_WORDS.editor;
    const ending = deadline
      ? `I'll watch ${deadlineWords(deadline, new Date(now))}.`
      : `It ends by itself at ${clockTime(endsAt.getTime())}.`;
    const promise = `Watching the ${subject.projectName} build${onBranch(branch)}: ${words}. ${ending}`;
    const seen = await this.editorLogsNow(subject, branch);
    // The editor build already in the logs is known from the start, so a restart never takes
    // it for one that ran while she was off.
    const knownRuns = seen.last?.runKey ? [seen.last.runKey] : [];
    const started = await this.ledger.startWatch({
      subject,
      promise,
      endsAt,
      ...(deadline ? { deadline } : {}),
      policy: toRecord({ ...initialPolicyState(), ...(knownRuns.length > 0 ? { knownRuns } : {}) }),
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
    const fromUbt = newestUbt ? ubtRecord(newestUbt, branch, subject.projectDir) : null;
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
    const branch = await this.readBranch(c.subject.projectDir);
    rt.branch = branch;
    rt.sourceSeenAt = this.now();
    const result: BuildResult = {
      at: input.at,
      outcome: input.outcome,
      branch,
      // An editor compile builds the editor target, as a Rider build of `<Name>Editor` does, so
      // the two share a chain.
      target: input.target ?? `${c.subject.projectName}Editor`,
      runKey: input.runKey,
      source: input.source,
      ...(input.firstError ? { firstError: input.firstError } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
    };
    const step = options.whileOff ? onResumeResult : onResult;
    const next = step(parsePolicyState(c.policy), result, this.policyWatch(c));
    await this.apply(c, next);
    // A failure with no grace (the last 15 minutes) is waiting now: tell it without waiting for
    // the next tick.
    if (!options.whileOff && next.state.pendingTell) await this.tickStep();
  }

  private async tickStep(): Promise<void> {
    if (this.phase !== "running") return;
    const now = this.now();
    const moment = this.currentMoment();
    const phone = this.phoneReachable();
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
      // No effect means no change: nothing to save.
      if (step.effects.length > 0) await this.apply(c, step, { moment });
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
      if (step.effects.length > 0) await this.apply(c, step, { moment });
    }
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

  /** Saves the policy's new state with the record and status, then carries out the effects. */
  private async apply(
    c: Commitment,
    step: PolicyStep,
    options: { leaveInboxItem?: boolean; moment?: TellMoment } = {},
  ): Promise<void> {
    const { state, effects } = step;
    const { id } = c;
    const saved = await this.ledger.update(id, (draft) => {
      draft.policy = toRecord(state);
      if (state.told) {
        draft.told = {
          run: state.told.chain,
          at: new Date(state.told.at).toISOString(),
          firstErrorKey: state.told.errorKey,
        };
      } else {
        delete draft.told;
      }
      for (const effect of effects) {
        if (effect.kind === "record") {
          draft.last = effect.record;
          draft.history.push(effect.record);
        } else if (effect.kind === "status" && draft.status !== "ended") {
          draft.status = effect.status;
        }
      }
    });
    if (!saved) return;
    const label = saved.subject.projectName;
    const inbox: InboxChange = { changed: false };
    for (const effect of effects) {
      switch (effect.kind) {
        case "record": {
          const lineage = { ...effect.lineage, label };
          this.safely("note a build result", () => {
            this.deps.noteBuildResult(lineage, lineageId(id, lineage));
          });
          inbox.changed = true;
          inbox.summary = resultSummary(effect.record);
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
          this.tell(effect.tell, label, effect.breakThrough === true && options.moment === "game");
          if (effect.tell.reason === "failure") inbox.decision = effect.tell.text;
          break;
        case "phone":
          this.sendToPhone(id, effect.tell, label);
          inbox.decision = effect.tell.text;
          break;
        case "status":
          inbox.changed = true;
          if (effect.status === "watching") inbox.clearDecision = true;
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
  private sendToPhone(id: string, tell: PendingTell, label: string): void {
    const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
    let sent = false;
    this.safely("send a build failure to the phone", () => {
      sent =
        this.deps.phone?.alert({
          title: `The ${label} build failed`,
          body: tell.text.slice(0, PHONE_BODY_MAX),
        }) === true;
    });
    // The digest reaches the brain untainted, and the failure line quotes the compiler, which
    // quotes the project's source: so the line names the build, never the error. Only claim the
    // send when it happened.
    const when = tell.lineage ? ` at ${clockTime(tell.lineage.sequence)}` : "";
    const named = `The ${label} build failed${onBranch(tell.lineage?.branch ?? "-")}${when}`;
    const text = sent
      ? `${named}. I sent it to your phone.`
      : this.deps.inbox
        ? `${named}; the error is on its Mission Inbox item.`
        : `${named}.`;
    this.safely("keep a line for the digest", () => {
      this.deps.holdInDigest({
        id: lineage ? lineageId(id, lineage) : `${TASK_PREFIX}${id}:phone`,
        kind: "mission",
        urgency: "digestible",
        text,
        plain: text,
        ...(lineage ? { buildLineage: lineage } : {}),
      });
    });
  }

  private phoneReachable(): boolean {
    try {
      return this.deps.phone?.reachable() === true;
    } catch (error) {
      this.warnOnce("phone", "could not tell whether the phone is reachable", error);
      return false;
    }
  }

  private tell(tell: PendingTell, label: string, asNotice = false): void {
    const lineage = tell.lineage ? { ...tell.lineage, label } : undefined;
    const showNotice = this.deps.showNotice;
    if (asNotice && showNotice) {
      // In a game a voice would talk over it: the line goes on screen, and the card is in the inbox.
      this.safely("show a build result", () => {
        showNotice.call(this.deps, tell.text);
      });
      return;
    }
    this.safely("tell a build result", () => {
      const told = this.deps.raise({
        kind: "mission",
        urgency: "timely",
        requested: true,
        key: tell.key,
        text: tell.text,
        plain: tell.text,
        // A failure line quotes the compiler, which quotes the project's source.
        ...(tell.reason === "failure" ? { outsideText: true } : {}),
        ...(tell.reason === "failure" && tell.detail ? { detail: [tell.detail] } : {}),
        ...(lineage ? { buildLineage: lineage } : {}),
      });
      if (!told) console.warn(`[build-watch] a ${tell.reason} line was not told`);
    });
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
      await this.applyResult(id, {
        at,
        outcome,
        runKey: runKey ?? `editor:${at}:${(rt.counter += 1)}`,
        source: "editor",
        target: null,
        firstError,
        ...detail,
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
    this.takeUbtRun(run, info.mtimeMs);
    return true;
  }

  /** A run for no watched project, or of no outcome, is dropped here and never written anywhere. */
  private takeUbtRun(run: UbtRun, mtimeMs: number): void {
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
    const input: ResultInput = {
      at,
      outcome,
      runKey,
      source: "ubt",
      target: run.target,
      firstError: firstErrorOf(run.parse.firstError),
      ...detailOf(run.parse.firstError, c.subject.projectDir),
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
      const parse = parseUnrealBuildLog(await readTail(file, MAX_UNREAL_LOG_TAIL_BYTES), {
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

function ubtRecord(found: UbtRunOnDisk, branch: string, projectDir: string): TimedRecord | null {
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
