import { basename } from "node:path";
import type {
  CoachWindowTarget,
  GuidedCoach,
  GuidedCoachSession,
  GuidedCoachStepInput,
} from "./guidedCoachCore.ts";
import { helpLevels, type HelpLevel } from "./lessonFading.ts";
import { checkOutcome, type OutcomeDeps, type OutcomeVerdict } from "./lessonOutcome.ts";
import type { Lesson, LessonAttempt } from "./lessonTypes.ts";
import type { LessonsStore } from "./lessons.ts";

/**
 * One practice run: walks him through a lesson he wrote with the Guided Coach, fades the
 * help attempt by attempt, checks the result in his folder, and ends with one fixed line.
 * Every line she says here is made by this code, never by the brain, and she says "that
 * worked" only after a check that passed. The attempt is written once, at its end.
 */

/**
 * How long his yes or no counts after "Did it work?", by the injected clock: an answer more than
 * this after the question is not one. His voice reads it too, so both sides use one value.
 */
export const ANSWER_WINDOW_MS = 60_000;

/**
 * The outcome check's whole limit. A folder on a slow share can hold it for longer; past this the
 * check counts as one that could not run, and "Did it work?" is asked. A start after it, which
 * waits for the end to be written, waits no longer than this either.
 */
export const CHECK_LIMIT_MS = 8_000;

/**
 * How long a start waits for its card. Every step shown in full is looked up first, so a long
 * lesson on a slow desktop takes seconds; past this a lookup is stuck. The start is given up, and
 * one waiting behind it goes on.
 */
export const START_LIMIT_MS = 30_000;

export const PRACTICE_LINES = {
  /** The card text by help level. */
  hintInstruction: 'Say "hint" for a hint, or "show me that part again".',
  quietInstruction: 'Say "next" when you\'ve done it.',
  titleOnlyInstruction: 'Say "show me that part again" to see all of it.',
  quietRunInstruction: 'Say "done" when you\'ve finished.',
  stepLabel: (k: number, n: number): string => `Step ${k} of ${n}`,
  quietRunLabel: (name: string): string => `Practising ${name}`,
  /** The question that asks which step he means, and its retry. */
  whichPart: "Which part?",
  whichPartRetry: "Which part? Say its number.",
  sayItsNumber: "Say its number.",
  /** The end lines. Only `passed` may say anything worked. */
  passed: (fileName: string, folder: string): string =>
    `That worked: I can see ${fileName} in ${folder}.`,
  failed: (pattern: string, folder: string): string =>
    `I can't see a new ${pattern} file in ${folder}, so next time I'll keep showing you the way.`,
  cannotCheck: "I can't check this one. Did it work?",
  couldNotRun: (folder: string, reason: string): string =>
    `I couldn't look in ${folder} (${reason}). Did it work?`,
  stillWriting: (fileName: string, folder: string): string =>
    `${fileName} in ${folder} was still being written. Did it work?`,
  saidYes: "Okay.",
  saidNo: "Then I'll keep showing you the way next time.",
  /** Why a check could not run. */
  reasons: {
    "folder-gone": "it isn't there any more",
    "folder-changed": "it isn't the same folder any more",
    "folder-excluded": "I keep out of that folder",
    "folder-own": "it's one of my own folders",
    "folder-too-big": "it holds too many files",
    unreadable: "I couldn't read it",
    "too-slow": "it took too long",
  },
  /** Plain refusals from `start`. */
  noSuchLesson: "I can't find that lesson.",
  couldNotStart: "I couldn't start that lesson.",
  startTooSlow: "I couldn't start that lesson: it took too long.",
} as const;

export type PracticeAction = "next" | "hint" | "again" | "done" | "stop" | "pick" | "yes" | "no";

export interface PracticeRunsDeps {
  store: LessonsStore;
  coach: GuidedCoach;
  outcomeDeps: OutcomeDeps;
  layout: () => Promise<CoachWindowTarget[]>;
  isOwnWindow: (w: CoachWindowTarget) => boolean;
  now: () => number;
  /** Sets a one-off timer and returns its clear; tests inject one. Default: an unref'd setTimeout. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

function realTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/** A limit (CHECK_LIMIT_MS, START_LIMIT_MS) passed first. */
const TOO_SLOW = Symbol("too-slow");

type Phase = "running" | "ending" | "asking" | "over";
type Shown = "full" | "title";

interface Held {
  endedAt: number;
  askedAt: number;
}

interface Run {
  lesson: Lesson;
  sessionId: string;
  startedAt: number;
  levels: Record<string, HelpLevel>;
  shape: "guided" | "quiet";
  attemptNumber: number;
  helpAsked: string[];
  shownAgain: string[];
  /** Guided run: what he asked to see at a step index, for the rest of this attempt. */
  shown: Map<number, Shown>;
  phase: Phase;
  /** Quiet run: waiting for him to say which part. */
  picking: "hint" | "again" | null;
  /** Quiet run: a picked part is on the card instead of the quiet card. */
  quietShowing: boolean;
  /** The card closed (or he stopped it) while the check was still running. */
  closedEarly: boolean;
  held: Held | null;
  /** Clears the timer that closes "Did it work?" unanswered after ANSWER_WINDOW_MS. */
  clearAnswerTimer: (() => void) | null;
  /** Its start, his latest help ask, or its "done": what a Forget's cut is measured against. */
  lastActivityAt: number;
  /** A Forget reached it while open: its end writes nothing. */
  forgotten: boolean;
}

const YES_NO_ACTIONS: ReadonlySet<PracticeAction> = new Set(["yes", "no"]);

function addUnique(list: string[], id: string): void {
  if (!list.includes(id)) list.push(id);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wholeWord(haystack: string | undefined, needle: string): boolean {
  if (!haystack) return false;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(needle)}(?![\\p{L}\\p{N}])`, "iu");
  return pattern.test(haystack);
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The coach keeps at most this many characters of an instruction. */
const CARD_LIMIT = 280;

function shortened(title: string, room: number): string {
  if (title.length <= room) return title;
  const cut = title.slice(0, Math.max(room - 1, 0));
  const space = cut.lastIndexOf(" ");
  const head = (space > 0 ? cut.slice(0, space) : cut).trim();
  return `${head}…`;
}

/** Every step as "k. title", the titles shortened evenly so that all the numbers fit the card. */
function partList(lesson: Lesson): string {
  const tail = PRACTICE_LINES.sayItsNumber;
  const n = lesson.steps.length;
  const prefixes = lesson.steps.map((_s, i) => `${i + 1}. `);
  const fixed = prefixes.reduce((sum, p) => sum + p.length, 0) + (n - 1) + 1 + tail.length;
  const room = Math.max(Math.floor((CARD_LIMIT - fixed) / n), 1);
  const entries = lesson.steps.map((st, i) => `${prefixes[i] ?? ""}${shortened(st.title, room)}`);
  return `${entries.join(" ")} ${tail}`;
}

export class PracticeRuns {
  private run: Run | null = null;
  /** Everything an end has still to write, so a start or a test can wait for it. */
  private work: Promise<void> = Promise.resolve();
  /** The start in progress: a start waits for the one before it to finish (a double click). */
  private starting: Promise<unknown> = Promise.resolve();

  private readonly deps: PracticeRunsDeps;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;

  constructor(deps: PracticeRunsDeps) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? realTimer;
    deps.coach.addSessionListener((session, change) => {
      this.onCoachChange(session, change);
    });
  }

  /** Resolves once every attempt write started so far has finished. */
  settled(): Promise<void> {
    return this.work;
  }

  /** The open run, the question on its card, and, while "Did it work?" is asked, when it was. */
  active(): {
    lessonId: string;
    name: string;
    asking: "which-part" | "did-it-work" | null;
    askedAt?: number;
  } | null {
    const run = this.run;
    if (!run || run.phase === "over") return null;
    const asking = run.phase === "asking" ? "did-it-work" : run.picking ? "which-part" : null;
    const askedAt = asking === "did-it-work" ? run.held?.askedAt : undefined;
    return {
      lessonId: run.lesson.id,
      name: run.lesson.name,
      asking,
      ...(askedAt === undefined ? {} : { askedAt }),
    };
  }

  /**
   * Starts a practice of the lesson, ending any run still open first. Starts run one at a time,
   * in the order asked: a second start waits until the first has its card up, then ends it.
   */
  start(
    lessonId: string,
  ): Promise<{ started: true; attemptNumber: number } | { started: false; reason: string }> {
    const started = this.starting.then(() => this.startNow(lessonId));
    this.starting = started.catch(() => undefined);
    return started;
  }

  private async startNow(
    lessonId: string,
  ): Promise<{ started: true; attemptNumber: number } | { started: false; reason: string }> {
    if (!this.deps.store.get(lessonId)) {
      return { started: false, reason: PRACTICE_LINES.noSuchLesson };
    }
    await this.closeOpenRun();
    // Read again: closing a held question may have stored an attempt that counts.
    const lesson = this.deps.store.get(lessonId);
    if (!lesson) return { started: false, reason: PRACTICE_LINES.noSuchLesson };

    const { attemptNumber, levels, shape } = helpLevels(lesson);
    const steps =
      shape === "quiet"
        ? [this.quietCard(lesson)]
        : lesson.steps.map((_s, i) => this.stepInput(lesson, levels, i, undefined));
    const startedAt = this.deps.now();
    const giveUp = new AbortController();
    let session: GuidedCoachSession | typeof TOO_SLOW;
    try {
      session = await this.within(
        this.deps.coach.start(lesson.name, {
          steps,
          practice: { lessonId: lesson.id, name: lesson.name },
          ...(lesson.app ? { resolveWindow: this.appResolver(lesson.app) } : {}),
          signal: giveUp.signal,
        }),
        START_LIMIT_MS,
      );
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : "";
      return { started: false, reason: reason || PRACTICE_LINES.couldNotStart };
    }
    if (session === TOO_SLOW) {
      giveUp.abort();
      return { started: false, reason: PRACTICE_LINES.startTooSlow };
    }
    // Other coaching, a stop or a lock can close the card while its steps are looked up. A run on
    // a closed card would take his words and could store an attempt he never saw.
    if (this.deps.coach.getSession(session.sessionId)?.active !== true) {
      return { started: false, reason: PRACTICE_LINES.couldNotStart };
    }
    this.run = {
      lesson,
      sessionId: session.sessionId,
      startedAt,
      levels,
      shape,
      attemptNumber,
      helpAsked: [],
      shownAgain: [],
      shown: new Map(),
      phase: "running",
      picking: null,
      quietShowing: false,
      closedEarly: false,
      held: null,
      clearAnswerTimer: null,
      lastActivityAt: startedAt,
      forgotten: false,
    };
    return { started: true, attemptNumber };
  }

  async command(action: PracticeAction, pick?: string): Promise<boolean> {
    const run = this.run;
    if (!run) return false;
    if (run.phase === "asking") return this.commandWhileAsking(run, action);
    if (run.phase === "ending") {
      if (action !== "stop") return false;
      // Stopped during the check: the card closes and nothing is said.
      run.closedEarly = true;
      await this.stopCard(run);
      return true;
    }
    if (run.phase === "over") {
      if (action !== "stop" || !this.closeLingeringCard(run)) return false;
      await this.work;
      return true;
    }
    if (run.phase !== "running") return false;
    switch (action) {
      case "done":
        await this.endDone(run);
        return true;
      case "stop":
        this.endStopped(run);
        await this.stopCard(run);
        await this.work;
        return true;
      case "next":
        return this.commandNext(run);
      case "hint":
        return this.commandHelp(run, "hint");
      case "again":
        return this.commandHelp(run, "again");
      case "pick":
        return this.commandPick(run, pick ?? "");
      default:
        return false;
    }
  }

  /**
   * Forget today / the last hour, reaching a run still open: one whose last activity (its
   * start, his latest help ask, or for a run being checked or asking "Did it work?" its
   * "done") is at or after `cutMs` writes nothing when it ends. The practice goes on on
   * screen as it was. Returns true when the open run is so marked.
   */
  forgetOpenRunSince(cutMs: number): boolean {
    const run = this.run;
    if (!run || run.phase === "over") return false;
    const last = run.held ? run.held.endedAt : run.lastActivityAt;
    if (last < cutMs) return false;
    run.forgotten = true;
    return true;
  }

  /** Ends the attempt as stopped (or closes a held question as unanswered). Writes in the background. */
  endAsStopped(): boolean {
    const run = this.run;
    if (!run) return false;
    if (run.phase === "over") return this.closeLingeringCard(run);
    if (run.phase === "running") this.endStopped(run);
    else if (run.phase === "ending") run.closedEarly = true;
    else if (run.phase === "asking") void this.closeQuestion(run);
    this.closeCard(run);
    return true;
  }

  /** A run that already ended with a line leaves its card up; his stop closes it. Nothing is written. */
  private closeLingeringCard(run: Run): boolean {
    if (this.deps.coach.getSession(run.sessionId)?.active !== true) return false;
    this.closeCard(run);
    return true;
  }

  // ---- the coach's events ----

  private onCoachChange(session: GuidedCoachSession, change: string): void {
    const run = this.run;
    if (!run || session.sessionId !== run.sessionId) return;
    if (change === "stop") {
      if (run.phase === "running") this.endStopped(run);
      else if (run.phase === "ending") run.closedEarly = true;
      else if (run.phase === "asking") void this.closeQuestion(run);
      return;
    }
    // The coach says "completed" on every Next press while on the last step.
    if (change === "completed" && run.phase === "running") void this.onLastNext(run);
  }

  // ---- commands ----

  private async commandWhileAsking(run: Run, action: PracticeAction): Promise<boolean> {
    const held = run.held;
    if (!held) return false;
    if (this.deps.now() - held.askedAt > ANSWER_WINDOW_MS) {
      await this.closeQuestion(run);
      if (action !== "stop") return false;
      await this.stopCard(run);
      return true;
    }
    if (YES_NO_ACTIONS.has(action)) {
      const yes = action === "yes";
      run.phase = "over";
      this.clearAnswerTimer(run);
      this.say(run, yes ? PRACTICE_LINES.saidYes : PRACTICE_LINES.saidNo, true);
      await this.track(
        this.store(run, {
          ended: "done",
          check: yes ? "said-yes" : "said-no",
          endedAt: Math.max(this.deps.now(), held.endedAt),
        }),
      );
      return true;
    }
    // Anything else is his next utterance and closes the question unanswered.
    await this.closeQuestion(run);
    if (action !== "stop") return false;
    await this.stopCard(run);
    return true;
  }

  private async commandNext(run: Run): Promise<boolean> {
    if (run.shape === "quiet") {
      await this.onLastNext(run);
      return true;
    }
    // On the last step the coach reports "completed", and the end happens there.
    const step = await this.deps.coach.nextStep(run.sessionId);
    await this.work;
    return step !== null;
  }

  private async commandHelp(run: Run, kind: "hint" | "again"): Promise<boolean> {
    if (run.shape === "quiet") {
      run.picking = kind;
      run.lastActivityAt = this.deps.now();
      this.deps.coach.setPracticeNote(run.sessionId, {
        asking: "which-part",
        parts: run.lesson.steps.map((st, i) => ({ number: i + 1, title: st.title })),
      });
      await this.showWhichPart(run, PRACTICE_LINES.whichPart);
      return true;
    }
    const index = this.deps.coach.getSession(run.sessionId)?.stepIndex;
    const step = index === undefined ? undefined : run.lesson.steps[index];
    if (index === undefined || !step) return false;
    const shown = run.shown.get(index) ?? (run.levels[step.id] === "full" ? "full" : null);
    if (shown === "full") return false;
    if (kind === "hint" && shown === "title") return false;
    addUnique(run.helpAsked, step.id);
    run.lastActivityAt = this.deps.now();
    if (kind === "again") addUnique(run.shownAgain, step.id);
    run.shown.set(index, kind === "again" ? "full" : "title");
    await this.deps.coach.replaceStep(
      run.sessionId,
      index,
      this.stepInput(run.lesson, run.levels, index, run.shown.get(index)),
    );
    return true;
  }

  private async commandPick(run: Run, text: string): Promise<boolean> {
    const kind = run.picking;
    if (run.shape !== "quiet" || !kind) return false;
    const index = this.matchPart(run.lesson, text);
    if (index === null) {
      await this.showWhichPart(run, PRACTICE_LINES.whichPartRetry);
      return true;
    }
    const step = run.lesson.steps[index];
    if (!step) return false;
    addUnique(run.helpAsked, step.id);
    run.lastActivityAt = this.deps.now();
    if (kind === "again") addUnique(run.shownAgain, step.id);
    run.picking = null;
    run.quietShowing = true;
    this.deps.coach.setPracticeNote(run.sessionId, null);
    await this.deps.coach.replaceStep(
      run.sessionId,
      0,
      this.stepInput(run.lesson, run.levels, index, kind === "again" ? "full" : "title"),
    );
    return true;
  }

  /** "Next" on the quiet card ends the attempt; on a shown part it goes back to the card. */
  private async onLastNext(run: Run): Promise<void> {
    if (run.shape === "quiet" && (run.quietShowing || run.picking)) {
      run.quietShowing = false;
      run.picking = null;
      this.deps.coach.setPracticeNote(run.sessionId, null);
      await this.deps.coach.replaceStep(run.sessionId, 0, this.quietCard(run.lesson));
      return;
    }
    await this.endDone(run);
  }

  private matchPart(lesson: Lesson, text: string): number | null {
    const said = text.trim();
    if (/^\d+$/.test(said)) {
      const n = Number(said);
      return n >= 1 && n <= lesson.steps.length ? n - 1 : null;
    }
    const wanted = words(said);
    if (wanted.length === 0) return null;
    const found = lesson.steps.findIndex((s) => {
      const title = words(s.title);
      return wanted.every((w) => title.includes(w));
    });
    return found >= 0 ? found : null;
  }

  // ---- the end of an attempt ----

  private endStopped(run: Run): void {
    if (run.phase !== "running") return;
    run.phase = "over";
    run.picking = null;
    void this.track(this.store(run, { ended: "stopped", check: "none", endedAt: this.deps.now() }));
  }

  /** Runs the outcome check, then either stores the attempt and says the line or asks. */
  private endDone(run: Run): Promise<void> {
    if (run.phase !== "running") return Promise.resolve();
    run.phase = "ending";
    const restoreCard = run.shape === "quiet" && (run.picking !== null || run.quietShowing);
    run.picking = null;
    run.quietShowing = false;
    const endedAt = this.deps.now();
    run.lastActivityAt = endedAt;
    return this.track(this.finishDone(run, endedAt, restoreCard));
  }

  private async finishDone(run: Run, endedAt: number, restoreCard: boolean): Promise<void> {
    if (restoreCard) {
      // The end line stands on the quiet card, not on a step list or a shown part.
      this.deps.coach.setPracticeNote(run.sessionId, null);
      try {
        await this.deps.coach.replaceStep(run.sessionId, 0, this.quietCard(run.lesson));
      } catch {
        // The coach refused (hands-off, a lock): its stop notice has set closedEarly. Check on.
        console.warn("[practice] the quiet card could not be put back");
      }
    }
    const outcome = run.lesson.outcome;
    if (!outcome) {
      this.hold(run, endedAt, PRACTICE_LINES.cannotCheck);
      return;
    }
    const folder = basename(outcome.folder) || outcome.folder;
    let verdict: OutcomeVerdict | typeof TOO_SLOW;
    try {
      verdict = await this.within(
        checkOutcome(outcome, run.startedAt, this.deps.outcomeDeps),
        CHECK_LIMIT_MS,
      );
    } catch {
      console.warn("[practice] the outcome check threw; asking instead");
      this.hold(
        run,
        endedAt,
        PRACTICE_LINES.couldNotRun(folder, PRACTICE_LINES.reasons.unreadable),
      );
      return;
    }
    if (verdict === TOO_SLOW) {
      // The check goes on in the background; whatever it finds later is not used.
      this.hold(
        run,
        endedAt,
        PRACTICE_LINES.couldNotRun(folder, PRACTICE_LINES.reasons["too-slow"]),
      );
    } else if (verdict.kind === "passed") {
      run.phase = "over";
      if (!run.closedEarly) {
        this.say(run, PRACTICE_LINES.passed(verdict.fileName, folder), false, true);
      }
      await this.store(run, { ended: "done", check: "passed", endedAt });
    } else if (verdict.kind === "failed") {
      run.phase = "over";
      if (!run.closedEarly) this.say(run, PRACTICE_LINES.failed(outcome.pattern, folder), false);
      await this.store(run, { ended: "done", check: "failed", endedAt });
    } else if (verdict.reason === "still-writing") {
      const line = PRACTICE_LINES.stillWriting(verdict.fileName ?? "A file", folder);
      this.hold(run, endedAt, line, true);
    } else {
      this.hold(
        run,
        endedAt,
        PRACTICE_LINES.couldNotRun(folder, PRACTICE_LINES.reasons[verdict.reason]),
      );
    }
  }

  /** What `work` gives, or TOO_SLOW once `limitMs` pass first. A throw passes through. */
  private within<T>(work: Promise<T>, limitMs: number): Promise<T | typeof TOO_SLOW> {
    return new Promise((resolve, reject) => {
      const clear = this.setTimer(() => resolve(TOO_SLOW), limitMs);
      work.then(
        (result) => {
          clear();
          resolve(result);
        },
        (error: unknown) => {
          clear();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /**
   * Keeps the attempt back and asks "Did it work?". It is written when answered or closed, and
   * closed unanswered (stored as none, the card taken down) once ANSWER_WINDOW_MS pass.
   */
  private hold(run: Run, endedAt: number, line: string, namesFile = false): void {
    run.held = { endedAt, askedAt: this.deps.now() };
    if (run.closedEarly) {
      run.phase = "asking";
      void this.closeQuestion(run);
      return;
    }
    run.phase = "asking";
    this.deps.coach.setPracticeNote(run.sessionId, {
      say: line,
      ...(namesFile ? { sayNamesFile: true } : {}),
      asking: "did-it-work",
    });
    const held = run.held;
    run.clearAnswerTimer = this.setTimer(() => {
      run.clearAnswerTimer = null;
      if (run.phase !== "asking" || run.held !== held) return;
      void this.track(
        Promise.all([this.closeQuestion(run), this.stopCard(run)]).then(() => undefined),
      );
    }, ANSWER_WINDOW_MS);
  }

  private clearAnswerTimer(run: Run): void {
    run.clearAnswerTimer?.();
    run.clearAnswerTimer = null;
  }

  /** The question went unanswered: the attempt is stored with no check and nothing is said. */
  private closeQuestion(run: Run): Promise<void> {
    if (run.phase !== "asking" || !run.held) return Promise.resolve();
    run.phase = "over";
    this.clearAnswerTimer(run);
    // Take the question off the card: the overlay's buttons are refused now, and nothing is said.
    this.deps.coach.setPracticeNote(run.sessionId, null);
    return this.track(this.store(run, { ended: "done", check: "none", endedAt: run.held.endedAt }));
  }

  /** Ends whatever is open before another run starts. */
  private async closeOpenRun(): Promise<void> {
    const run = this.run;
    if (!run) return;
    if (run.phase === "over") {
      if (this.deps.coach.getSession(run.sessionId)?.active === true) await this.stopCard(run);
      return;
    }
    if (run.phase === "ending") {
      run.closedEarly = true;
      await this.work;
    }
    if (run.phase === "running") this.endStopped(run);
    else if (run.phase === "asking") await this.closeQuestion(run);
    await this.stopCard(run);
    await this.work;
  }

  /** Closes the coach's card for a run the run itself ended; the listener ignores the echo. */
  private closeCard(run: Run): void {
    void this.stopCard(run);
  }

  private async stopCard(run: Run): Promise<void> {
    try {
      await this.deps.coach.stop(run.sessionId);
    } catch {
      console.warn("[practice] the card could not be closed");
    }
  }

  /** Puts a line on the card; `namesFile` when it names a file found in his folder. */
  private say(run: Run, line: string, clearQuestion: boolean, namesFile = false): void {
    // The coach cannot clear `asking` with a value, only with a null note.
    if (clearQuestion) this.deps.coach.setPracticeNote(run.sessionId, null);
    this.deps.coach.setPracticeNote(run.sessionId, {
      say: line,
      ...(namesFile ? { sayNamesFile: true } : {}),
    });
  }

  private async store(
    run: Run,
    end: Pick<LessonAttempt, "ended" | "check" | "endedAt">,
  ): Promise<void> {
    // Forgotten while open: the wipe stands, so nothing of this attempt is kept.
    if (run.forgotten) return;
    const attempt: LessonAttempt = {
      startedAt: run.startedAt,
      endedAt: Math.max(end.endedAt, run.startedAt),
      ended: end.ended,
      check: end.check,
      helpAsked: [...run.helpAsked],
      shownAgain: [...run.shownAgain],
    };
    try {
      const ok = await this.deps.store.recordAttempt(run.lesson.id, attempt);
      if (!ok) console.warn("[practice] an attempt was not stored");
    } catch {
      console.warn("[practice] an attempt could not be stored");
    }
  }

  private track(work: Promise<void>): Promise<void> {
    const safe = work.catch(() => undefined);
    this.work = Promise.all([this.work, safe]).then(() => undefined);
    return safe;
  }

  // ---- the card ----

  private quietCard(lesson: Lesson): GuidedCoachStepInput {
    return {
      label: PRACTICE_LINES.quietRunLabel(lesson.name),
      instruction: PRACTICE_LINES.quietRunInstruction,
      highlight: false,
    };
  }

  private async showWhichPart(run: Run, label: string): Promise<void> {
    await this.deps.coach.replaceStep(run.sessionId, 0, {
      label,
      instruction: partList(run.lesson),
      highlight: false,
    });
  }

  /** A step's card: `shown` is what he asked to see, otherwise its level decides. */
  private stepInput(
    lesson: Lesson,
    levels: Record<string, HelpLevel>,
    index: number,
    shown: Shown | undefined,
  ): GuidedCoachStepInput {
    const step = lesson.steps[index];
    if (!step)
      return { label: "Step", instruction: PRACTICE_LINES.hintInstruction, highlight: false };
    const level = shown === "full" ? "full" : (levels[step.id] ?? "full");
    if (shown === "title") {
      return {
        label: step.title,
        instruction: PRACTICE_LINES.titleOnlyInstruction,
        highlight: false,
      };
    }
    if (level === "full") {
      return {
        label: step.title,
        instruction: step.instruction,
        ...(step.control ? { control: step.control } : {}),
        highlight: true,
      };
    }
    return {
      label: PRACTICE_LINES.stepLabel(index + 1, lesson.steps.length),
      instruction:
        level === "hint" ? PRACTICE_LINES.hintInstruction : PRACTICE_LINES.quietInstruction,
      highlight: false,
    };
  }

  /** The first window of the lesson's app (whole word, either its app or its title), never her own. */
  private appResolver(app: string): () => Promise<CoachWindowTarget | null> {
    return async () => {
      try {
        const windows = await this.deps.layout();
        return (
          windows.find(
            (w) => !this.deps.isOwnWindow(w) && (wholeWord(w.app, app) || wholeWord(w.title, app)),
          ) ?? null
        );
      } catch {
        return null;
      }
    };
  }
}
