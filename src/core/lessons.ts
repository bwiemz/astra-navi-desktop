import { randomUUID } from "node:crypto";
import type { EncryptedStore } from "./encryptedStore.ts";
import { sanitizeCoachText } from "./guidedCoachCore.ts";
import {
  advanceSkillMastery,
  computeLessonMasteryLevel,
  createSkillMasteryRecord,
  MASTERY_LEVELS,
  resetSkillMastery,
  setManualSkillMastery,
  type MasteryLevel,
  type SkillMasteryRecord,
} from "./lessonFading.ts";
import { LessonRefusedError, validateOutcomeAtSave, type OutcomeDeps } from "./lessonOutcome.ts";
import type { Lesson, LessonAttempt, LessonOutcome, LessonStep } from "./lessonTypes.ts";
import { compileErasureTokenMatcher } from "./memory/policy.ts";
import { SealedDocument } from "./sealedFile.ts";

/** Her practice lessons, sealed whole. Only `LessonsStore`'s own functions write it. */
export const LESSONS_SEALED_FILE = "lessons.enc";

const MAX_LESSONS = 50;
const MAX_STEPS = 20;
const MAX_NAME = 60;
const MAX_APP = 80;
const MAX_TITLE = 80;
const MAX_INSTRUCTION = 280;
const MAX_CONTROL = 80;
const KEEP_DONE = 20;
const KEEP_STOPPED = 5;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

export interface LessonDraft {
  name: string;
  app?: string;
  steps: { id?: string; title: string; instruction: string; control?: string }[];
  outcome: { folder: string; pattern: string } | null;
}

export interface LessonsStoreOptions {
  encryptedStore?: EncryptedStore | null;
  now?: () => number;
  outcomeDeps: OutcomeDeps;
}

/** Trim, collapse spaces, lower case: what two names are compared by. */
export function normalizeLessonName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function refuse(message: string): never {
  throw new LessonRefusedError(message);
}

/**
 * One text field: trimmed, a line break refused (checked on the raw text, as sanitizing
 * would turn it into a space), a length over `max` refused, then sanitized. `required`
 * fields refuse empty text.
 */
function cleanField(raw: unknown, label: string, max: number, required: boolean): string {
  if (typeof raw !== "string") return required ? refuse(`Give the lesson a ${label}.`) : "";
  const trimmed = raw.trim();
  if (LINE_BREAK.test(trimmed)) refuse(`The ${label} must be on one line.`);
  if (trimmed.length > max) refuse(`The ${label} can be at most ${max} characters.`);
  const clean = sanitizeCoachText(trimmed, max);
  if (required && clean.length === 0) refuse(`Give the lesson a ${label}.`);
  return clean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseStringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return null;
  return [...(value as string[])];
}

function parseAttempt(raw: unknown): LessonAttempt | null {
  if (!isRecord(raw)) return null;
  const { startedAt, endedAt, ended, check } = raw;
  if (!isStamp(startedAt) || !isStamp(endedAt)) return null;
  if (ended !== "done" && ended !== "stopped") return null;
  if (
    check !== "passed" &&
    check !== "failed" &&
    check !== "none" &&
    check !== "said-yes" &&
    check !== "said-no"
  ) {
    return null;
  }
  const helpAsked = parseStringList(raw["helpAsked"]);
  const shownAgain = parseStringList(raw["shownAgain"]);
  if (!helpAsked || !shownAgain) return null;
  return { startedAt, endedAt, ended, check, helpAsked, shownAgain };
}

function parseStep(raw: unknown): LessonStep | null {
  if (!isRecord(raw)) return null;
  const { id, title, instruction, control, editedAt } = raw;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof title !== "string" || title.length === 0 || title.length > MAX_TITLE) return null;
  if (
    typeof instruction !== "string" ||
    instruction.length === 0 ||
    instruction.length > MAX_INSTRUCTION
  ) {
    return null;
  }
  const step: LessonStep = { id, title, instruction };
  if (control !== undefined) {
    if (typeof control !== "string" || control.length > MAX_CONTROL) return null;
    if (control.length > 0) step.control = control;
  }
  if (editedAt !== undefined) {
    if (!isStamp(editedAt)) return null;
    step.editedAt = editedAt;
  }
  return step;
}

function parseOutcome(raw: unknown): LessonOutcome | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || raw["kind"] !== "file") return undefined;
  const { folder, pattern } = raw;
  if (typeof folder !== "string" || typeof pattern !== "string") return undefined;
  return { kind: "file", folder, pattern };
}

function parseLesson(raw: unknown): Lesson | null {
  if (!isRecord(raw)) return null;
  const { id, name, app, steps, outcome, addedBy, addedAt, editedAt, attempts } = raw;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME) return null;
  if (addedBy !== "settings" || !isStamp(addedAt)) return null;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) return null;
  if (!Array.isArray(attempts)) return null;
  const parsedSteps = steps.map(parseStep);
  if (parsedSteps.some((s) => s === null)) return null;
  const parsedAttempts = attempts.map(parseAttempt);
  if (parsedAttempts.some((a) => a === null)) return null;
  const parsedOutcome = parseOutcome(outcome);
  if (parsedOutcome === undefined) return null;
  const lesson: Lesson = {
    id,
    name,
    steps: parsedSteps as LessonStep[],
    outcome: parsedOutcome,
    addedBy: "settings",
    addedAt,
    attempts: parsedAttempts as LessonAttempt[],
  };
  if (app !== undefined) {
    if (typeof app !== "string" || app.length > MAX_APP) return null;
    if (app.length > 0) lesson.app = app;
  }
  if (editedAt !== undefined) {
    if (!isStamp(editedAt)) return null;
    lesson.editedAt = editedAt;
  }
  return lesson;
}

function parseMasteryRecord(raw: unknown): SkillMasteryRecord | null {
  if (!isRecord(raw)) return null;
  const {
    skillId,
    skillName,
    projectId,
    level,
    successfulSessions,
    consecutiveCleanRuns,
    recentErrors,
    hintEscalations,
    manualOverride,
    showFullSolutionOptIn,
    updatedAt,
  } = raw;
  if (typeof skillId !== "string" || skillId.trim() === "" || skillId.length > 128) return null;
  if (typeof skillName !== "string" || skillName.trim() === "" || skillName.length > 180) return null;
  if (typeof level !== "string" || !MASTERY_LEVELS.includes(level as MasteryLevel)) return null;
  if (!isStamp(updatedAt)) return null;
  if (projectId !== undefined && (typeof projectId !== "string" || projectId.length > 128)) return null;
  if (
    manualOverride !== null &&
    manualOverride !== undefined &&
    (typeof manualOverride !== "string" || !MASTERY_LEVELS.includes(manualOverride as MasteryLevel))
  ) {
    return null;
  }
  const intCount = (v: unknown): number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0;
  return {
    skillId: skillId.trim(),
    skillName: skillName.trim(),
    ...(typeof projectId === "string" && projectId.trim() ? { projectId: projectId.trim() } : {}),
    level: level as MasteryLevel,
    successfulSessions: intCount(successfulSessions),
    consecutiveCleanRuns: intCount(consecutiveCleanRuns),
    recentErrors: intCount(recentErrors),
    hintEscalations: intCount(hintEscalations),
    manualOverride: (manualOverride as MasteryLevel | null | undefined) ?? null,
    showFullSolutionOptIn: showFullSolutionOptIn === true,
    updatedAt,
  };
}

/** The lessons a document holds, or null when the document as a whole cannot be used. */
function parseDocument(
  text: string,
): { lessons: Lesson[]; mastery: SkillMasteryRecord[]; droppedSome: boolean } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["lessons"])) return null;
  const lessons: Lesson[] = [];
  let droppedSome = false;
  for (const entry of raw["lessons"] as unknown[]) {
    const lesson = parseLesson(entry);
    if (lesson) lessons.push(lesson);
    else droppedSome = true;
  }
  const mastery: SkillMasteryRecord[] = [];
  if (Array.isArray(raw["mastery"])) {
    for (const entry of raw["mastery"] as unknown[]) {
      const parsed = parseMasteryRecord(entry);
      if (parsed) mastery.push(parsed);
    }
  }
  return { lessons, mastery, droppedSome };
}

/** A bad attempt must never be stored: it would cost the whole lesson on the next load. */
function attemptIsValid(a: LessonAttempt): boolean {
  return parseAttempt(a) !== null && a.endedAt >= a.startedAt;
}

/** The last 20 `done` and the last 5 `stopped`, in their order. */
function pruneAttempts(attempts: LessonAttempt[]): LessonAttempt[] {
  let done = 0;
  let stopped = 0;
  const keep = new Set<LessonAttempt>();
  for (let i = attempts.length - 1; i >= 0; i--) {
    const attempt = attempts[i];
    if (!attempt) continue;
    if (attempt.ended === "done") {
      if (done++ < KEEP_DONE) keep.add(attempt);
    } else if (stopped++ < KEEP_STOPPED) {
      keep.add(attempt);
    }
  }
  return attempts.filter((a) => keep.has(a));
}

export class LessonsStore {
  private readonly doc: SealedDocument;
  private readonly now: () => number;
  private readonly outcomeDeps: OutcomeDeps;
  private lessons: Lesson[] = [];
  private masteryRecords: SkillMasteryRecord[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  /** Set once the file has been read; a change made before that reads it first. */
  private loaded = false;

  constructor(plainFile: string, options: LessonsStoreOptions) {
    this.doc = new SealedDocument(plainFile, options.encryptedStore ?? null, LESSONS_SEALED_FILE);
    this.now = options.now ?? (() => Date.now());
    this.outcomeDeps = options.outcomeDeps;
  }

  /**
   * Reads the file. One that does not open, does not parse, is a newer version, or loses
   * some of its lessons when read loads as what could be read, and the next write keeps
   * the unusable copy beside the new one.
   */
  async load(): Promise<void> {
    await this.queue(() => this.readFromDisk());
  }

  private async readFromDisk(): Promise<void> {
    this.loaded = true;
    let text: string | null;
    try {
      text = await this.doc.read();
    } catch {
      // The sealed copy did not open; `read` has already marked it to be kept aside.
      this.lessons = [];
      this.masteryRecords = [];
      return;
    }
    if (text === null) {
      this.lessons = [];
      this.masteryRecords = [];
      return;
    }
    const parsed = parseDocument(text);
    if (!parsed) {
      this.doc.keepAsideOnNextWrite();
      this.lessons = [];
      this.masteryRecords = [];
      return;
    }
    if (parsed.droppedSome) this.doc.keepAsideOnNextWrite();
    this.lessons = parsed.lessons;
    this.masteryRecords = parsed.mastery;
  }

  list(): Lesson[] {
    return structuredClone(this.lessons);
  }

  get(id: string): Lesson | null {
    const found = this.lessons.find((l) => l.id === id);
    return found ? structuredClone(found) : null;
  }

  findByName(name: string): Lesson | null {
    const wanted = normalizeLessonName(name);
    const found = this.lessons.find((l) => normalizeLessonName(l.name) === wanted);
    return found ? structuredClone(found) : null;
  }

  /**
   * The lesson as a save would store it, writing nothing: every guard a save runs (for `id`, an
   * edit; for null, a new lesson), then the cleaned text and the real folder its check looks in.
   * A refusal is the save's own. The editor shows this before he says "Save this lesson".
   */
  async reviewLesson(draft: LessonDraft, id: string | null): Promise<LessonDraft> {
    return this.serial(async () => {
      const { fields, outcome } = await this.checkedDraft(draft, id);
      return {
        name: fields.name,
        ...(fields.app ? { app: fields.app } : {}),
        steps: fields.steps.map((step, index) => {
          const given = draft.steps[index]?.id;
          return { ...(typeof given === "string" ? { id: given } : {}), ...step };
        }),
        outcome: outcome ? { folder: outcome.folder, pattern: outcome.pattern } : null,
      };
    });
  }

  async addLesson(draft: LessonDraft): Promise<Lesson> {
    return this.serial(async () => {
      const { fields, outcome } = await this.checkedDraft(draft, null);
      const lesson: Lesson = {
        id: randomUUID(),
        name: fields.name,
        steps: fields.steps.map((s) => ({ id: randomUUID(), ...s })),
        outcome,
        addedBy: "settings",
        addedAt: this.now(),
        attempts: [],
      };
      if (fields.app) lesson.app = fields.app;
      await this.commit([...this.lessons, lesson]);
      return structuredClone(lesson);
    });
  }

  async editLesson(id: string, draft: LessonDraft): Promise<Lesson> {
    return this.serial(async () => {
      const { fields, outcome, old } = await this.checkedDraft(draft, id);
      if (!old) refuse("That lesson is not there any more.");
      const stamp = this.now();
      const taken = new Set<string>();
      const steps = fields.steps.map((step, index): LessonStep => {
        const given = draft.steps[index]?.id;
        const before =
          given !== undefined && !taken.has(given)
            ? old.steps.find((s) => s.id === given)
            : undefined;
        if (!before) {
          // A new step: attempts record only help ids, so without a stamp it would inherit
          // the faded state of earlier attempts.
          const fresh: LessonStep = { id: randomUUID(), ...step, editedAt: stamp };
          taken.add(fresh.id);
          return fresh;
        }
        taken.add(before.id);
        const unchanged =
          before.title === step.title &&
          before.instruction === step.instruction &&
          before.control === step.control;
        const next: LessonStep = { id: before.id, ...step };
        if (!unchanged) next.editedAt = stamp;
        else if (before.editedAt !== undefined) next.editedAt = before.editedAt;
        return next;
      });
      const lesson: Lesson = {
        id: old.id,
        name: fields.name,
        steps,
        outcome,
        addedBy: "settings",
        addedAt: old.addedAt,
        editedAt: stamp,
        attempts: structuredClone(old.attempts),
      };
      if (fields.app) lesson.app = fields.app;
      await this.commit(this.lessons.map((l) => (l.id === id ? lesson : l)));
      return structuredClone(lesson);
    });
  }

  async deleteLesson(id: string): Promise<boolean> {
    return this.serial(async () => {
      if (!this.lessons.some((l) => l.id === id)) return false;
      await this.commit(this.lessons.filter((l) => l.id !== id));
      return true;
    });
  }

  /** Forgets the lesson's attempts, so the help starts from the full steps again. */
  async resetLessonProgress(id: string): Promise<Lesson | null> {
    return this.serial(async () => {
      const found = this.lessons.find((l) => l.id === id);
      if (!found) return null;
      const reset: Lesson = { ...structuredClone(found), attempts: [] };
      await this.commit(this.lessons.map((l) => (l.id === id ? reset : l)));
      return structuredClone(reset);
    });
  }

  async deleteAllLessons(): Promise<void> {
    await this.serial(async () => {
      // Removing a copy that did not open is intended here: he asked to delete them all.
      await this.doc.remove();
      this.lessons = [];
      this.masteryRecords = [];
    });
  }

  /** Returns the derived L0–L3 MasteryLevel for a saved lesson from its recorded attempts. */
  getLessonMasteryLevel(lessonId: string): MasteryLevel {
    const found = this.lessons.find((l) => l.id === lessonId);
    return found ? computeLessonMasteryLevel(found) : "L0";
  }

  /** Lists persisted per-skill L0–L3 Mastery records (optionally scoped to `projectId`). */
  listMastery(projectId?: string): SkillMasteryRecord[] {
    return this.masteryRecords
      .filter((m) => !projectId || m.projectId === projectId)
      .map((m) => ({ ...m }));
  }

  getMastery(skillId: string, projectId?: string): SkillMasteryRecord | null {
    const found = this.masteryRecords.find(
      (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
    );
    return found ? { ...found } : null;
  }

  async upsertMastery(input: {
    skillId: string;
    skillName: string;
    projectId?: string;
    level?: MasteryLevel;
    showFullSolutionOptIn?: boolean;
  }): Promise<SkillMasteryRecord> {
    return this.serial(async () => {
      const skillId = sanitizeCoachText(input.skillId, 128);
      const skillName = sanitizeCoachText(input.skillName, 180) || skillId;
      const projectId = input.projectId ? sanitizeCoachText(input.projectId, 128) : undefined;
      if (!skillId) refuse("Give the mastery record a skillId.");
      const next = structuredClone(this.masteryRecords);
      const idx = next.findIndex(
        (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
      );
      const stamp = this.now();
      const existing = idx >= 0 ? next[idx] : undefined;
      let record: SkillMasteryRecord;
      if (existing) {
        record = {
          ...existing,
          skillName,
          ...(input.level ? { level: input.level, manualOverride: input.level } : {}),
          ...(input.showFullSolutionOptIn !== undefined
            ? { showFullSolutionOptIn: input.showFullSolutionOptIn }
            : {}),
          updatedAt: stamp,
        };
        next[idx] = record;
      } else {
        record = createSkillMasteryRecord({
          skillId,
          skillName,
          projectId,
          level: input.level ?? "L0",
          showFullSolutionOptIn: input.showFullSolutionOptIn ?? false,
          nowMs: stamp,
        });
        next.push(record);
      }
      await this.commit(this.lessons, next);
      return { ...record };
    });
  }

  async recordMasteryOutcome(input: {
    skillId: string;
    skillName?: string;
    projectId?: string;
    succeeded: boolean;
    helpEscalated?: boolean;
    shownFullSolution?: boolean;
    errorCount?: number;
  }): Promise<SkillMasteryRecord> {
    return this.serial(async () => {
      const skillId = sanitizeCoachText(input.skillId, 128);
      const projectId = input.projectId ? sanitizeCoachText(input.projectId, 128) : undefined;
      if (!skillId) refuse("Give the mastery record a skillId.");
      const next = structuredClone(this.masteryRecords);
      const idx = next.findIndex(
        (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
      );
      const stamp = this.now();
      const existing = idx >= 0 ? next[idx] : undefined;
      const base =
        existing ??
        createSkillMasteryRecord({
          skillId,
          skillName: sanitizeCoachText(input.skillName ?? skillId, 180) || skillId,
          projectId,
          nowMs: stamp,
        });
      const updated = advanceSkillMastery(base, {
        succeeded: input.succeeded,
        helpEscalated: input.helpEscalated,
        shownFullSolution: input.shownFullSolution,
        errorCount: input.errorCount,
        nowMs: stamp,
      });
      if (idx >= 0) next[idx] = updated;
      else next.push(updated);
      await this.commit(this.lessons, next);
      return { ...updated };
    });
  }

  async setMasteryLevel(
    skillId: string,
    level: MasteryLevel,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    if (!MASTERY_LEVELS.includes(level)) {
      refuse(`Mastery level must be one of ${MASTERY_LEVELS.join(", ")}.`);
    }
    return this.serial(async () => {
      const next = structuredClone(this.masteryRecords);
      const idx = next.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? next[idx] : undefined;
      if (!existing) return null;
      const updated = setManualSkillMastery(existing, level, this.now());
      next[idx] = updated;
      await this.commit(this.lessons, next);
      return { ...updated };
    });
  }

  async resetMastery(skillId: string, projectId?: string): Promise<SkillMasteryRecord | null> {
    return this.serial(async () => {
      const next = structuredClone(this.masteryRecords);
      const idx = next.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? next[idx] : undefined;
      if (!existing) return null;
      const updated = resetSkillMastery(existing, this.now());
      next[idx] = updated;
      await this.commit(this.lessons, next);
      return { ...updated };
    });
  }

  async setShowFullSolutionOptIn(
    skillId: string,
    enabled: boolean,
    projectId?: string,
  ): Promise<SkillMasteryRecord | null> {
    return this.serial(async () => {
      const next = structuredClone(this.masteryRecords);
      const idx = next.findIndex(
        (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
      );
      const existing = idx >= 0 ? next[idx] : undefined;
      if (!existing) return null;
      const updated: SkillMasteryRecord = {
        ...existing,
        showFullSolutionOptIn: enabled === true,
        updatedAt: this.now(),
      };
      next[idx] = updated;
      await this.commit(this.lessons, next);
      return { ...updated };
    });
  }

  /**
   * Removes 100% of Mastery records scoped to `projectId` or matching `matchTokens`
   * (wired into 7-surface cryptographic erasure).
   */
  async purgeProjectMastery(
    projectId: string,
    options?: { matchTokens?: readonly string[] },
  ): Promise<number> {
    return this.serial(async () => {
      const cleanPid = projectId.trim();
      const tokenMatcher = compileErasureTokenMatcher(options?.matchTokens);
      if (!cleanPid && tokenMatcher.tokens.length === 0) return 0;
      const matchesTokens = (m: SkillMasteryRecord): boolean => {
        if (tokenMatcher.tokens.length === 0) return false;
        return tokenMatcher.matches(JSON.stringify(m));
      };
      const kept = this.masteryRecords.filter(
        (m) => !(cleanPid && m.projectId === cleanPid) && !matchesTokens(m),
      );
      const removed = this.masteryRecords.length - kept.length;
      if (removed > 0) {
        await this.commit(this.lessons, kept);
      }
      return removed;
    });
  }

  /** False, with nothing written, when the lesson is not there. */
  async recordAttempt(lessonId: string, attempt: LessonAttempt): Promise<boolean> {
    return this.serial(async () => {
      const found = this.lessons.find((l) => l.id === lessonId);
      if (!found || !attemptIsValid(attempt)) return false;
      const live = new Set(found.steps.map((s) => s.id));
      const recorded: LessonAttempt = {
        startedAt: attempt.startedAt,
        endedAt: attempt.endedAt,
        ended: attempt.ended,
        check: attempt.check,
        helpAsked: attempt.helpAsked.filter((sid) => live.has(sid)),
        shownAgain: attempt.shownAgain.filter((sid) => live.has(sid)),
      };
      const next: Lesson = {
        ...structuredClone(found),
        attempts: pruneAttempts([...structuredClone(found.attempts), recorded]),
      };
      await this.commit(this.lessons.map((l) => (l.id === lessonId ? next : l)));
      return true;
    });
  }

  /**
   * Drops attempts whose last activity (`endedAt`) is at or after `cutMs`, so one that began
   * before the cut and ended after it goes too. Every lesson stays. Returns how many went;
   * nothing is written when none did.
   */
  async forgetLessonAttemptsSince(cutMs: number): Promise<number> {
    return this.serial(async () => {
      let dropped = 0;
      const next = this.lessons.map((lesson) => {
        const kept = lesson.attempts.filter((a) => a.endedAt < cutMs);
        dropped += lesson.attempts.length - kept.length;
        return kept.length === lesson.attempts.length
          ? lesson
          : { ...structuredClone(lesson), attempts: kept };
      });
      if (dropped > 0) await this.commit(next);
      return dropped;
    });
  }

  /** Runs `fn` after every earlier change has settled, so each sees the state it left. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue(async () => {
      // A change before `load()` would write from empty memory over a file that is there.
      if (!this.loaded) await this.readFromDisk();
      return fn();
    });
  }

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => fn());
    // Not what it came back with: a lesson that may be erased since.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Writes `next`, and only when that worked makes it the state. */
  private async commit(
    nextLessons: Lesson[],
    nextMastery: SkillMasteryRecord[] = this.masteryRecords,
  ): Promise<void> {
    const payload =
      nextMastery.length > 0
        ? { version: 1, lessons: nextLessons, mastery: nextMastery }
        : { version: 1, lessons: nextLessons };
    await this.doc.write(JSON.stringify(payload));
    this.lessons = nextLessons;
    this.masteryRecords = nextMastery;
  }

  /**
   * Every guard a save runs, in its order: the text, the folder, then room for a new lesson (`id`
   * null) or the lesson an edit names, then the name being free. Throws the save's refusal.
   */
  private async checkedDraft(
    draft: LessonDraft,
    id: string | null,
  ): Promise<{
    fields: ReturnType<LessonsStore["cleanDraft"]>;
    outcome: LessonOutcome | null;
    old: Lesson | null;
  }> {
    const fields = this.cleanDraft(draft);
    const outcome = await this.outcomeFor(draft);
    let old: Lesson | null = null;
    if (id === null) {
      if (this.lessons.length >= MAX_LESSONS) {
        refuse(`She keeps at most ${MAX_LESSONS} lessons. Delete one first.`);
      }
    } else {
      old = this.lessons.find((l) => l.id === id) ?? refuse("That lesson is not there any more.");
    }
    this.refuseDuplicateName(fields.name, id);
    return { fields, outcome, old };
  }

  private refuseDuplicateName(name: string, exceptId: string | null): void {
    const wanted = normalizeLessonName(name);
    if (this.lessons.some((l) => l.id !== exceptId && normalizeLessonName(l.name) === wanted)) {
      refuse("A lesson with that name already exists.");
    }
  }

  private async outcomeFor(draft: LessonDraft): Promise<LessonOutcome | null> {
    return draft.outcome ? validateOutcomeAtSave(draft.outcome, this.outcomeDeps) : null;
  }

  private cleanDraft(draft: LessonDraft): {
    name: string;
    app: string;
    steps: { title: string; instruction: string; control?: string }[];
  } {
    const name = cleanField(draft.name, "name", MAX_NAME, true);
    const app = cleanField(draft.app, "app", MAX_APP, false);
    if (!Array.isArray(draft.steps) || draft.steps.length < 1 || draft.steps.length > MAX_STEPS) {
      refuse(`A lesson needs 1 to ${MAX_STEPS} steps.`);
    }
    const steps = draft.steps.map((s) => {
      const step: { title: string; instruction: string; control?: string } = {
        title: cleanField(s.title, "step title", MAX_TITLE, true),
        instruction: cleanField(s.instruction, "step instruction", MAX_INSTRUCTION, true),
      };
      const control = cleanField(s.control, "control name", MAX_CONTROL, false);
      if (control) step.control = control;
      return step;
    });
    return { name, app, steps };
  }
}
