import { randomBytes } from "node:crypto";
import { readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  MAX_DIGEST_ITEMS,
  lineageKey,
  type AttentionArbiter,
  type AttentionState,
  type BuildLineage,
  type DigestItem,
  type LineageEntry,
  type UrgencyTier,
} from "./attention.ts";
import { isHeldForLaterSetAside } from "./heldForLaterFiles.ts";
import {
  wordsHeld,
  type DigestMarks,
  type HeldFor,
  type HeldRecord,
  type Initiative,
} from "./initiative.ts";
import type { VisualCaptureSource, VisualCaptureTarget } from "./riskRules.ts";
import type { SealedDocument } from "./sealedFile.ts";
import { goes, type WordsKept } from "./wordsKept.ts";

/**
 * What she holds back for later (the attention arbiter's digest and Initiative's held queue),
 * kept in one sealed document so that it survives a restart (G44). The document is rewritten
 * whole at each change, one write at a time; at start it is read once, and what is still worth
 * telling goes back into both holds (`planRestore`). Nothing is told at start: restored items wait
 * for the arbiter's return flush, or for his own asks.
 *
 * Logs carry counts, ids and error codes only, never an item's words.
 */

/** Older than this at a restore, a held item is no longer news (spec §4). */
export const HELD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The id of the one restored line that says how many older updates were left out. */
export const LEFT_OUT_ID = "held-for-later:left-out";

/** The left-out line's words for `n` updates. */
export function leftOutText(n: number): string {
  return n === 1 ? "1 older update was left out." : `${n} older updates were left out.`;
}

/** A left-out line written by an earlier start, read back for its count. */
const LEFT_OUT_LINE = /^(\d+) older updates? (?:was|were) left out\.$/;

/** One thing held for later, as saved: the same fields as Initiative's `HeldRecord`. */
export type HeldDocumentItem = HeldRecord;

/** The saved document, version 1 (spec §1). */
export interface HeldDocument {
  v: 1;
  savedAt: string;
  /** The arbiter's return baseline. */
  baseline: AttentionState | null;
  /** A return whose telling is not yet delivered. */
  returnFrom: AttentionState | null;
  /** The newest known result of each build lineage, oldest first. */
  lineages: LineageEntry[];
  items: HeldDocumentItem[];
}

/** What a restore puts back, and what it left out. */
export interface RestorePlan {
  arbiter: {
    baseline: AttentionState | null;
    returnFrom: AttentionState | null;
    lineages: LineageEntry[];
    items: Omit<DigestItem, "stale">[];
  };
  /** One entry for every item put in the arbiter's digest. */
  digestMarks: [string, DigestMarks][];
  /** Held for do-not-disturb, which is on at start: back into Initiative's held queue. */
  held: HeldRecord[];
  /** Any game-held item went to the digest. */
  armGaming: boolean;
  /** Each kept item's keys, at its `heldAt` (ms). */
  raised: [string, number][];
  dropped: { tooOld: number; superseded: number; toldSince: number; overflow: number };
}

/**
 * A zod enum over every value of `T`: the record makes the compiler name a missing or an extra
 * value, so the schema cannot drift from the type it reads.
 */
function oneOf<T extends string>(values: Record<T, true>): z.ZodType<T> {
  return z.enum(Object.keys(values) as [T, ...T[]]);
}

const attentionStateSchema = oneOf<AttentionState>({
  deep_focus: true,
  gaming: true,
  conversational: true,
  idle_at_desk: true,
  away_from_desk: true,
});
const urgencySchema = oneOf<UrgencyTier>({ critical: true, timely: true, digestible: true });
const heldForSchema = oneOf<HeldFor>({ dnd: true, game: true, threshold: true });
const outcomeSchema = oneOf<BuildLineage["outcome"]>({ failed: true, passed: true });
const visualSourceSchema = oneOf<VisualCaptureSource>({
  screen: true,
  window_som: true,
  front_window: true,
  find_on_screen: true,
  video_frame: true,
  lan_vision: true,
  phone_camera: true,
});

const visualTargetSchema: z.ZodType<VisualCaptureTarget> = z.object({
  source: visualSourceSchema,
  app: z.string().optional(),
  title: z.string().optional(),
});

const buildLineageSchema: z.ZodType<BuildLineage> = z.object({
  workspace: z.string(),
  branch: z.string(),
  target: z.string(),
  run: z.string(),
  outcome: outcomeSchema,
  sequence: z.number(),
  label: z.string().optional(),
});

const timeSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)));

const itemSchema: z.ZodType<HeldDocumentItem> = z.object({
  id: z.string().min(1),
  kind: z.string(),
  category: z.string(),
  urgency: urgencySchema,
  text: z.string(),
  plain: z.string(),
  heldAt: timeSchema,
  buildLineage: buildLineageSchema.optional(),
  outsideText: z.boolean(),
  seenOnScreen: z.array(visualTargetSchema),
  keys: z.array(z.string()),
  from: z.enum(["digest", "held"]),
  heldFor: heldForSchema.optional(),
});

const lineageEntrySchema: z.ZodType<LineageEntry> = z.tuple([
  z.string(),
  z.object({ sequence: z.number(), outcome: outcomeSchema, id: z.string() }),
]);

/** The document's shape. Any other version or shape counts as a document that did not open. */
export const heldDocumentSchema: z.ZodType<HeldDocument> = z.object({
  v: z.literal(1),
  savedAt: timeSchema,
  baseline: attentionStateSchema.nullable(),
  returnFrom: attentionStateSchema.nullable(),
  lineages: z.array(lineageEntrySchema),
  items: z.array(itemSchema),
});

/** The states a return is told from ("While you were away:" and the like). */
const RETURN_LEAD_STATES: ReadonlySet<AttentionState> = new Set<AttentionState>([
  "deep_focus",
  "away_from_desk",
  "gaming",
]);

function copyItem(item: HeldDocumentItem, heldAt = item.heldAt): HeldDocumentItem {
  return {
    id: item.id,
    kind: item.kind,
    category: item.category,
    urgency: item.urgency,
    text: item.text,
    plain: item.plain,
    heldAt,
    ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
    outsideText: item.outsideText,
    seenOnScreen: item.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...item.keys],
    from: item.from,
    ...(item.heldFor ? { heldFor: item.heldFor } : {}),
  };
}

function marksOf(item: HeldDocumentItem): DigestMarks {
  return {
    outsideText: item.outsideText,
    seenOnScreen: item.seenOnScreen.map((seen) => ({ ...seen })),
    keys: [...item.keys],
    category: item.category,
  };
}

/** A left-out line's count, or 1 when its words are not the line's. */
function leftOutCount(text: string): number {
  const n = Number(LEFT_OUT_LINE.exec(text)?.[1]);
  return Number.isSafeInteger(n) ? n : 1;
}

/** When `key` was last told, from config, or undefined. */
function toldAt(alertsRaised: Readonly<Record<string, number>>, key: string): number | undefined {
  if (!Object.hasOwn(alertsRaised, key)) return undefined;
  const at = alertsRaised[key];
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

/**
 * What of a saved document is still worth telling, and where each kept item goes (spec §4):
 * too old, settled by a newer build result, or told since it was held is dropped; what is kept
 * goes back into the digest in `heldAt` order, except what was held for do-not-disturb while it
 * is still on. What is dropped as too old or over the digest's cap is counted into one line.
 */
export function planRestore(
  doc: HeldDocument,
  input: {
    nowMs: number;
    alertsRaised: Readonly<Record<string, number>>;
    doNotDisturb: boolean;
    maxDigest: number;
  },
): RestorePlan {
  const dropped = { tooOld: 0, superseded: 0, toldSince: 0, overflow: 0 };
  const newest = new Map(doc.lineages.map(([key, latest]) => [key, latest.id] as const));
  let carried = 0;
  const toDigest: HeldDocumentItem[] = [];
  const held: HeldRecord[] = [];
  for (const item of doc.items) {
    // An earlier start's line: its count joins this one's, and it is never too old itself.
    if (item.id === LEFT_OUT_ID) {
      carried += leftOutCount(item.text);
      continue;
    }
    const heldAtMs = Date.parse(item.heldAt);
    // A time ahead of now (the clock moved back) counts as held just now.
    if (Math.max(0, input.nowMs - heldAtMs) > HELD_MAX_AGE_MS) {
      dropped.tooOld += 1;
      continue;
    }
    const key = lineageKey(item.buildLineage);
    const latest = key === null ? undefined : newest.get(key);
    if (latest !== undefined && latest !== item.id) {
      dropped.superseded += 1;
      continue;
    }
    if (
      item.keys.some((itemKey) => {
        const at = toldAt(input.alertsRaised, itemKey);
        return at !== undefined && at >= heldAtMs;
      })
    ) {
      dropped.toldSince += 1;
      continue;
    }
    if (item.from === "held" && item.heldFor === "dnd" && input.doNotDisturb) {
      held.push(copyItem(item));
    } else {
      toDigest.push(item);
    }
  }

  toDigest.sort((a, b) => Date.parse(a.heldAt) - Date.parse(b.heldAt));
  const maxDigest = Number.isFinite(input.maxDigest)
    ? Math.max(1, Math.trunc(input.maxDigest))
    : MAX_DIGEST_ITEMS;
  // The left-out line takes one place in the digest, when there is one.
  const lineNeeded = carried + dropped.tooOld > 0 || toDigest.length > maxDigest;
  dropped.overflow = Math.max(0, toDigest.length - (lineNeeded ? maxDigest - 1 : maxDigest));
  const kept = toDigest.slice(dropped.overflow);

  const items: Omit<DigestItem, "stale">[] = kept.map((item) => ({
    id: item.id,
    kind: item.kind,
    urgency: item.urgency,
    text: item.text,
    plain: item.plain,
    queuedAt: item.heldAt,
    ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
  }));
  const digestMarks = kept.map((item): [string, DigestMarks] => [item.id, marksOf(item)]);
  const leftOut = carried + dropped.tooOld + dropped.overflow;
  if (leftOut > 0) {
    const text = leftOutText(leftOut);
    items.push({
      id: LEFT_OUT_ID,
      kind: "briefing",
      urgency: "digestible",
      text,
      plain: text,
      queuedAt: new Date(input.nowMs).toISOString(),
    });
    digestMarks.push([
      LEFT_OUT_ID,
      { outsideText: false, seenOnScreen: [], keys: [], category: "briefing" },
    ]);
  }

  return {
    arbiter: {
      baseline: doc.baseline,
      returnFrom:
        doc.returnFrom !== null && RETURN_LEAD_STATES.has(doc.returnFrom) ? doc.returnFrom : null,
      lineages: doc.lineages.map(([key, latest]): LineageEntry => [key, { ...latest }]),
      items,
    },
    digestMarks,
    held,
    armGaming: kept.some((item) => item.from === "held" && item.heldFor === "game"),
    // Never ahead of now: a time ahead (the clock moved back) would stretch the repeat window.
    raised: [...kept, ...held].flatMap((item) =>
      item.keys.map((key): [string, number] => [
        key,
        Math.min(Date.parse(item.heldAt), input.nowMs),
      ]),
    ),
    dropped,
  };
}

function emptyDocument(savedAt: string): HeldDocument {
  return { v: 1, savedAt, baseline: null, returnFrom: null, lineages: [], items: [] };
}

/** What a document says, without when it was saved: two equal ones need only one write. */
function contentOf(doc: HeldDocument): string {
  return JSON.stringify({ ...doc, savedAt: undefined });
}

const SAFE_WORD = /^[\w.-]{1,40}$/;

/** An error's code or name, never its message: a message can quote what it read. */
function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { code, name } = error as { code?: unknown; name?: unknown };
    if (typeof code === "string" && SAFE_WORD.test(code)) return code;
    if (typeof name === "string" && SAFE_WORD.test(name)) return name;
  }
  return "unknown error";
}

/** Where a document's shape is wrong: the schema's own keys and indexes, never a value. */
function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "a bad shape";
  const where = issue.path
    .map((part) => String(part))
    .map((part) => (SAFE_WORD.test(part) ? part : "?"))
    .join(".");
  return `${issue.code} at ${where || "the top"}`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Initiative's part of a restore, kept until Initiative is built. */
interface InitiativePart {
  digestMarks: [string, DigestMarks][];
  held: HeldRecord[];
  raised: [string, number][];
  armGaming: boolean;
}

export interface HeldForLaterOptions {
  document: SealedDocument;
  /** Her data folder, where set-asides of the document are kept. */
  dataDir: string;
  arbiter: AttentionArbiter;
  /** When each key was last told, as written to config. */
  alertsRaised: () => Readonly<Record<string, number>>;
  doNotDisturb: () => boolean;
  now?: () => number;
  warn?: (message: string) => void;
}

/**
 * Keeps the held-for-later document equal to what the arbiter and Initiative hold. Open it when
 * the arbiter is made, before any observation; attach Initiative once it is built. Nothing is
 * written until then, so a start that fails in between leaves the file as it was.
 */
export class HeldForLater {
  private readonly document: SealedDocument;
  private readonly dataDir: string;
  private readonly arbiter: AttentionArbiter;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private initiative: Initiative | null = null;
  /** Initiative's part of the restore, until it is attached. */
  private pending: InitiativePart | null = null;
  private offArbiter: (() => void) | null = null;
  private offInitiative: (() => void) | null = null;
  /** Writes start only once both holds are restored. */
  private attached = false;
  /** What is held changed since the last write began. */
  private dirty = false;
  /** The write loop, while it runs: one write in flight, and changes during it make one more. */
  private running: Promise<void> | null = null;
  /** How many `forget()` calls are under way: no write starts meanwhile. */
  private forgets = 0;
  private forgetChain: Promise<void> = Promise.resolve();
  /** The content of the last document written (see `contentOf`). */
  private lastWritten: string | null = null;
  /** The latest write failed and nothing written since says what is held: `stop()` tries again. */
  private lastWriteFailed = false;
  /**
   * The saved copy could not be read, or opened but is not a document this version reads: it is
   * kept aside before the next write, never written over.
   */
  private setAsideFirst = false;

  private constructor(options: HeldForLaterOptions) {
    this.document = options.document;
    this.dataDir = options.dataDir;
    this.arbiter = options.arbiter;
    this.now = options.now ?? Date.now;
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  /**
   * Reads the document and puts its digest part back into `arbiter` at once. A document that will
   * not open is warned about and left where it is: she starts with nothing held.
   */
  static async open(options: HeldForLaterOptions): Promise<HeldForLater> {
    const owner = new HeldForLater(options);
    const doc = await owner.load();
    if (doc !== null) {
      owner.restore(
        planRestore(doc, {
          nowMs: owner.now(),
          alertsRaised: options.alertsRaised(),
          doNotDisturb: options.doNotDisturb(),
          maxDigest: MAX_DIGEST_ITEMS,
        }),
      );
    }
    return owner;
  }

  private async load(): Promise<HeldDocument | null> {
    let text: string | null;
    try {
      text = await this.document.read();
    } catch (error) {
      // Whatever stopped the read (a copy that did not open, or a sweep or a plain copy's check
      // that failed while the sealed copy is fine), the saved copy is kept aside before the first
      // write. `SealedDocument` also keeps one that did not open aside at its next write: whichever
      // comes second finds it gone.
      this.setAsideFirst = true;
      this.warn(
        `[held-for-later] what she held for later did not open (${errorCode(error)}): she starts with nothing held, and the copy is kept aside at the next save.`,
      );
      return null;
    }
    if (text === null) {
      // No document reads as nothing held, as if that had been written: a start with nothing held
      // makes no file, and the first real hold writes one.
      this.lastWritten = contentOf(emptyDocument(""));
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.notReadable("not JSON");
    }
    const parsed = heldDocumentSchema.safeParse(raw);
    return parsed.success ? parsed.data : this.notReadable(describeIssue(parsed.error));
  }

  private notReadable(why: string): null {
    this.setAsideFirst = true;
    this.warn(
      `[held-for-later] what she held for later is not a document this version reads (${why}): she starts with nothing held, and the copy is kept aside at the next save.`,
    );
    return null;
  }

  private restore(plan: RestorePlan): void {
    const restored = this.arbiter.restoreHeld(plan.arbiter);
    this.pending = {
      digestMarks: plan.digestMarks,
      held: plan.held,
      raised: plan.raised,
      armGaming: plan.armGaming,
    };
    const { tooOld, superseded, toldSince, overflow } = plan.dropped;
    // On the warnings' channel (stderr), never stdout: a CLI run restores too, and its `--json`
    // is read from stdout. Nothing to say when nothing came back and nothing was left out.
    const counted = restored.length + plan.held.length + tooOld + superseded + toldSince + overflow;
    if (counted === 0) return;
    this.warn(
      `[held-for-later] restored ${restored.length} held for later in the digest and ${plan.held.length} until do-not-disturb ends; left out: ${tooOld} too old, ${superseded} settled by a newer build result, ${toldSince} told since, ${overflow} over the digest's limit.`,
    );
  }

  /**
   * Puts Initiative's part back (marks, held events, the told ledger), arms a return from a game
   * for game-held items, and starts saving: one write at once, so dropped items leave the file.
   * With no document at open and nothing held now, that write is skipped (see `load`).
   */
  attachInitiative(initiative: Initiative): void {
    if (this.initiative === initiative) return;
    this.offInitiative?.();
    this.initiative = initiative;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      initiative.restoreHeld({
        digestMarks: pending.digestMarks,
        held: pending.held,
        raised: pending.raised,
      });
      if (pending.armGaming) this.arbiter.armReturn("gaming");
    }
    this.offInitiative = initiative.onHeldChanged(() => this.heard());
    this.offArbiter ??= this.arbiter.onHeldChanged(() => this.heard());
    this.attached = true;
    this.changed();
  }

  /**
   * Stops listening and waits for the writes under way: a clean stop loses nothing. A last write
   * that failed is tried once more, since no later change will; it never throws.
   */
  async stop(): Promise<void> {
    this.offArbiter?.();
    this.offArbiter = null;
    this.offInitiative?.();
    this.offInitiative = null;
    await this.forgetChain;
    while (this.running) await this.running;
    // (A `forget()` still under way removes the document anyway, and writes nothing.)
    if (this.lastWriteFailed && this.forgets === 0) {
      this.dirty = true;
      this.kick();
      while (this.running) await this.running;
    }
  }

  /**
   * Empties both holds, drops a write still pending, waits for the one in flight, then removes the
   * document and every kept-aside copy of it. What is held afterwards is saved as usual.
   */
  async forget(): Promise<void> {
    this.forgets += 1;
    try {
      this.pending = null;
      this.initiative?.forgetHeld();
      // Initiative's `forgetHeld` clears its own arbiter; this one, before attach or if it differs.
      this.arbiter.clearHeld();
      // What a pending write would save is what was just forgotten.
      this.dirty = false;
      const turn = this.forgetChain.then(async () => {
        while (this.running) await this.running;
        await this.document.remove();
        // Nothing on disk reads as nothing held, even if removing a set-aside fails next.
        this.lastWritten = contentOf(emptyDocument(""));
        await this.removeSetAsides();
        this.setAsideFirst = false;
      });
      this.forgetChain = turn.catch(() => undefined);
      await turn;
    } finally {
      this.forgets -= 1;
      if (this.forgets === 0 && this.dirty) this.kick();
    }
  }

  readonly words: WordsKept = {
    find: async (erased) => [
      ...(this.initiative
        ? this.initiative.findHeld((words, heldAt) => goes(erased, words, heldAt))
        : this.arbiter
            .heldState()
            .items.filter((item) => goes(erased, wordsHeld(item), item.queuedAt))
            .map(({ plain }) => plain)),
      ...(this.pending?.held ?? [])
        .filter((item) => goes(erased, wordsHeld(item, item.seenOnScreen), item.heldAt))
        .map(({ plain }) => plain),
    ],
    drop: async (erased) => {
      const dropped = this.initiative
        ? this.initiative.dropHeld((words, heldAt) => goes(erased, words, heldAt))
        : this.arbiter.dropHeld((item) => goes(erased, wordsHeld(item), item.queuedAt)).length;
      if (this.pending) {
        const held = this.pending.held.filter(
          (item) => !goes(erased, wordsHeld(item, item.seenOnScreen), item.heldAt),
        );
        this.pending = { ...this.pending, held };
      }
      // Whatever an earlier try could not save is saved now.
      this.changed();
      while (this.running) await this.running;
      if (this.lastWriteFailed) throw new Error("what is held for later can't be saved now");
      await this.setAsideUnreadable();
      const aside = await this.document.dropKeptAside(
        (text) => erased.holds(text),
        erased.everything,
      );
      return { dropped: dropped + aside.dropped, unopened: aside.unopened };
    },
  };

  /** The document as it would be written now (for tests). */
  currentDocument(): HeldDocument {
    const digest = this.arbiter.heldState();
    const initiative = this.initiative?.heldState() ?? null;
    // Before Initiative is attached, its part is still the restore's.
    const marks = new Map(initiative ? initiative.digestMarks : (this.pending?.digestMarks ?? []));
    const records = initiative ? initiative.records : (this.pending?.held ?? []);
    const savedAt = new Date(this.now()).toISOString();
    const items: HeldDocumentItem[] = [];
    const ids = new Set<string>();
    // The arbiter's queued items, each with its own marks. Marks for ids it no longer holds are
    // left out; an item no mark describes came from another producer and is outside text.
    for (const item of digest.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      const mark = marks.get(item.id);
      items.push({
        id: item.id,
        kind: item.kind,
        category: mark?.category ?? item.kind,
        urgency: item.urgency,
        text: item.text,
        plain: item.plain,
        heldAt: Number.isFinite(Date.parse(item.queuedAt)) ? item.queuedAt : savedAt,
        ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
        outsideText: mark?.outsideText ?? true,
        seenOnScreen: (mark?.seenOnScreen ?? []).map((seen) => ({ ...seen })),
        keys: [...(mark?.keys ?? [])],
        from: "digest",
      });
    }
    // Held-queue events, and items in a telling not yet delivered.
    for (const record of records) {
      if (ids.has(record.id)) continue;
      ids.add(record.id);
      items.push(
        copyItem(record, Number.isFinite(Date.parse(record.heldAt)) ? record.heldAt : savedAt),
      );
    }
    if (items.length === 0) return emptyDocument(savedAt);
    return {
      v: 1,
      savedAt,
      baseline: digest.baseline,
      returnFrom: digest.returnFrom ?? initiative?.tellingFrom ?? null,
      lineages: digest.lineages,
      items,
    };
  }

  /** A hold changed. The holds swallow a listener's error, so it is told here (never its words). */
  private heard(): void {
    try {
      this.changed();
    } catch (error) {
      this.warn(`[held-for-later] a change to what is held was not noted (${errorCode(error)}).`);
    }
  }

  private changed(): void {
    this.dirty = true;
    this.kick();
  }

  private kick(): void {
    if (!this.attached || this.forgets > 0 || this.running !== null) return;
    const run = this.writeWhileDirty();
    this.running = run;
    void run.finally(() => {
      if (this.running === run) this.running = null;
      if (this.dirty) this.kick();
    });
  }

  /** Never rejects: a failed write is warned about and tried again at the next change or stop. */
  private async writeWhileDirty(): Promise<void> {
    // The document is built once the change's synchronous chain is over, never in a listener: a
    // flush tells the arbiter's listeners before Initiative has made the telling's records (and
    // in the other order on the return flush), so a document built there could leave out a
    // telling not yet delivered. A microtask rather than an immediate: every chain that changes
    // what is held is synchronous, and a test's fake clock does not hold a microtask back.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    while (this.dirty && this.forgets === 0) {
      this.dirty = false;
      try {
        const doc = this.currentDocument();
        const content = contentOf(doc);
        if (content === this.lastWritten) {
          // What is on disk says it already, whatever failed in between.
          this.lastWriteFailed = false;
          continue;
        }
        await this.setAsideUnreadable();
        await this.document.write(JSON.stringify(doc));
        this.lastWritten = content;
        this.lastWriteFailed = false;
      } catch (error) {
        this.lastWriteFailed = true;
        this.warn(
          `[held-for-later] what is held for later was not saved (${errorCode(error)}); it is tried again at the next change, or when she stops.`,
        );
      }
    }
  }

  /** Keeps a copy this version could not read aside, under a name no reader takes for hers. */
  private async setAsideUnreadable(): Promise<void> {
    if (!this.setAsideFirst) return;
    const file = this.document.sealed
      ? join(this.dataDir, this.document.sealedName)
      : this.document.plainFile;
    const aside = `${file}.unopened-${randomBytes(8).toString("hex")}`;
    try {
      await rename(file, aside);
      this.warn(`[held-for-later] the copy that did not open is kept as "${basename(aside)}".`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.setAsideFirst = false;
  }

  private async removeSetAsides(): Promise<void> {
    await removeMatching(this.dataDir, isHeldForLaterSetAside);
    if (!this.document.sealed) {
      // A plain copy (her test rigs) is kept aside beside itself.
      const stem = `${basename(this.document.plainFile)}.unopened-`;
      await removeMatching(
        dirname(this.document.plainFile),
        (name) => name.startsWith(stem) && /^[0-9a-f]+$/.test(name.slice(stem.length)),
      );
    }
  }
}

async function removeMatching(dir: string, matches: (name: string) => boolean): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const name of names) {
    if (matches(name)) await rm(join(dir, name), { force: true });
  }
}
