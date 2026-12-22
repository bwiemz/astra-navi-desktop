import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AttentionItem } from "./attention.ts";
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
  type PolicyStep,
  type PolicyWatch,
  type TellMoment,
  type WatchPolicyState,
} from "./buildWatchPolicy.ts";
import {
  findGitWorkTreeRoot,
  resolveBuildBranchImpl,
} from "./buildWatchSupervisor/branchProvenance.ts";
import {
  clockTime,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TICK_MS,
  detailOf,
  EDITOR_OPEN_MS,
  extractBuildRevision,
  firstErrorOf,
  HEADER_TIMESTAMP,
  isDirectory,
  isFile,
  isMissing,
  lineageId,
  mtimeOf,
  outcomeOf,
  readLogMetadataSample,
  readTail,
  restoreToldAfterUndelivered,
  resultSummary,
  shortHash,
  SOURCE_WORDS,
  STOP_OPTION,
  suppressionReasonFor,
  TASK_PREFIX,
  toDigest,
  toRecord,
  ubtRecord,
  watchIdOf,
} from "./buildWatchSupervisor/helpers.ts";
import {
  clearInboxDecisionImpl,
  deliverPhoneImpl,
  deliverTellImpl,
  invokeNotifyHookImpl,
  recordPendingSuppressionImpl,
  safelyAnswerable,
  syncInboxImpl,
} from "./buildWatchSupervisor/notificationsAndInbox.ts";
import { buildStoryCard, settleStoryCardImpl } from "./buildWatchSupervisor/storyCards.ts";
import type {
  BuildWatchNotificationHost,
  BuildWatchSupervisorDeps,
  EditorLogWatch,
  InboxChange,
  ResolvedBuildBranch,
  ResultInput,
  StoryCard,
  TimedRecord,
  UbtRunOnDisk,
  WatchCancelOutcome,
  WatchRuntime,
  WatchStartOutcome,
  WatchSummary,
} from "./buildWatchSupervisor/types.ts";
import {
  DEFAULT_WATCH_LIFETIME_MS,
  MAX_ACTIVE_WATCHES,
  sanitizeNotificationDelivery,
  type Commitment,
  type CommitmentLedger,
  type CommitmentSubject,
  type EndReason,
  type WatchNotificationDeliveryRecord,
} from "./commitments.ts";
import { branchLabel, readGitBranch } from "./gitBranch.ts";
import { readUbtLogFile, sameProjectPath, type UbtRun } from "./ubtLog.ts";
import { deadlineWords, parseWatchUntil } from "./watchDeadline.ts";
import {
  findLatestUnrealBuildLog,
  MAX_UNREAL_LOG_TAIL_BYTES,
  parseUnrealBuildLog,
  watchNextBuild,
  type UnrealWatchedBuildEvent,
} from "./unrealBuildWatch.ts";

export type {
  BuildWatchShowNotice,
  BuildWatchSupervisorDeps,
  EditorLogWatch,
  WatchCancelOutcome,
  WatchStartOutcome,
  WatchSummary,
} from "./buildWatchSupervisor/types.ts";

/**
 * Runs the build watches she promised: each watch's editor log watcher plus one shared poller of
 * UnrealBuildTool's log. Every result goes through the pure watch policy, and its effects are
 * carried out here: the record, a quiet digest line, a timely interruption, the status, the end.
 * Every change of state goes through one queue, so no two steps ever start from the same state.
 */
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

  private notificationHost(): BuildWatchNotificationHost {
    return {
      deps: this.deps,
      ledger: this.ledger,
      warned: this.warned,
      now: () => this.now(),
      isHandsOff: () => this.isHandsOff(),
      safely: (what, act) => this.safely(what, act),
      warnOnce: (key, what, error) => this.warnOnce(key, what, error),
    };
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

  private recordPendingSuppression(
    c: Commitment,
    state: WatchPolicyState,
    ctx: { now: number; moment: TellMoment; phone: boolean; handsOff: boolean; dnd: boolean },
  ): Promise<void> {
    return recordPendingSuppressionImpl(this.notificationHost(), c, state, ctx);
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

  private deliverPhone(
    c: Commitment,
    tell: PendingTell,
    label: string,
    handsOff: boolean,
  ): Promise<{ delivery: WatchNotificationDeliveryRecord; digestItem: AttentionItem | null }> {
    return deliverPhoneImpl(this.notificationHost(), c, tell, label, handsOff);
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

  private invokeNotifyHook(
    c: Commitment,
    tell: PendingTell,
    label: string,
    nowMs: number,
    recordedAt: string,
  ): Promise<WatchNotificationDeliveryRecord> {
    return invokeNotifyHookImpl(this.notificationHost(), c, tell, label, nowMs, recordedAt);
  }

  private deliverTell(
    c: Commitment,
    tell: PendingTell,
    label: string,
    asNotice = false,
    handsOff = false,
  ): Promise<WatchNotificationDeliveryRecord> {
    return deliverTellImpl(this.notificationHost(), c, tell, label, asNotice, handsOff);
  }

  private storyCard(c: Commitment, tell: PendingTell): StoryCard {
    return buildStoryCard(c, tell, this.deps.stories);
  }

  private settleStoryCard(c: Commitment, card: StoryCard, delivered: boolean): string | undefined {
    return settleStoryCardImpl(c, card, delivered);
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

  private syncInbox(id: string, change: InboxChange): Promise<void> {
    return syncInboxImpl(this.notificationHost(), id, change);
  }

  private safelyAnswerable(check: (prompt: string) => boolean, prompt: string): boolean {
    return safelyAnswerable(check, prompt);
  }

  private clearInboxDecision(id: string): Promise<void> {
    return clearInboxDecisionImpl(this.notificationHost(), id);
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

  private resolveBuildBranch(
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
    return resolveBuildBranchImpl(
      {
        hasCustomReadBranch: Boolean(this.deps.readBranch),
        readBranch: (dir) => this.readBranch(dir),
        now: () => this.now(),
      },
      projectDir,
      logTimestampMs,
      options,
    );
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
