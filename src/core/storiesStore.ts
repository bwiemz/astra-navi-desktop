/**
 * C1 shared stories: the sealed store of the stories he approved (`stories.enc`).
 *
 * A story keeps his words (the goal when he typed one, and what fixed it) apart from what she
 * observed (the errors, the runs, the passing run), each field with its own provenance class from
 * memory.ts. Nothing here reaches her prompt: the store answers only an id for a match, the fixed
 * line built by code (`storyLine`), and rows for settings with no project path in them.
 *
 * What it never does: write over a file it could not read (D-6), drop or normalise a record it
 * could not parse (D-7, carried raw and inert), keep more than 50 stories (D-8), or answer for a
 * project that is excluded at the moment it is asked (G45 (c)).
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { detectMemoryPoisoning, type ProvenanceClass } from "./memory.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { storyLine, whenWords } from "./stories.ts";
import { sameProjectPath } from "./ubtLog.ts";
import { goes, textsIn, type WordsKept } from "./wordsKept.ts";

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const STORIES_SEALED_FILE = "stories.enc";

/** D-8: the most stories kept. */
export const MAX_STORIES = 50;
/** The most callbacks kept on one story, newest kept. */
export const MAX_STORY_CALLBACKS = 20;
/** The most error items kept on one story. */
export const MAX_STORY_ITEMS = 5;

export const STORIES_FULL_REASON = "Delete a story first.";
export const STORIES_LOCKED_REASON = "Unlock to save.";
export const STORIES_POISONED_REASON =
  "Those words can't be saved: they hold a hidden instruction, hidden characters or a secret.";
/** A draft with nothing to match a later error by: no project folder, target or signature. */
export const STORIES_UNMATCHABLE_REASON =
  "This story can't be saved: it has nothing to know the failure by.";
/** What settings shows for a record that would not parse (D-7). */
export const UNREADABLE_STORY_TEXT = "This story couldn't be read.";

const GOAL_MAX = 200;
const FIX_MAX = 200;
const ITEM_TEXT_MAX = 500;
const FILE_MAX = 260;
const CODE_MAX = 32;
const LABEL_MAX = 200;
/** A chain log keeps its first 3 and last 7 runs; the pass makes one more. */
const STEPS_HEAD = 3;
const STEPS_TAIL = 8;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// The provenance names come from memory.ts, so a rename there breaks the build here.
const OWNER_DIRECT = "owner_direct" satisfies ProvenanceClass;
const AGENT_INFERRED = "agent_inferred" satisfies ProvenanceClass;
const OUTSIDE_TAINTED = "outside_tainted" satisfies ProvenanceClass;
const PASSIVE_OS_EVENT = "passive_os_event" satisfies ProvenanceClass;

export type StoryGoalClass = Extract<ProvenanceClass, "agent_inferred" | "owner_direct">;

export interface StoryProvenance {
  /** `owner_direct` once he typed or edited it. */
  goal: StoryGoalClass;
  /** Present only with fix words, which are only ever his. */
  fix?: Extract<ProvenanceClass, "owner_direct">;
  /** Never promoted by approval or edits. */
  hard: Extract<ProvenanceClass, "outside_tainted">;
  steps: Extract<ProvenanceClass, "passive_os_event">;
  /** Branch names come from git, and someone else can name a branch (G46 (4)). */
  evidence: Extract<ProvenanceClass, "passive_os_event">;
  /** His Save. */
  ownerApprovedAt: string;
  /** His last edit of the goal or the fix; never set by a toggle or a callback. */
  ownerCorrectedAt?: string;
}

export interface StoryErrorItem {
  code?: string;
  file?: string;
  line?: number;
  column?: number;
  text: string;
}

export interface StoryStep {
  at: string;
  outcome: "failed" | "passed";
  branch: string;
}

export interface StoryEvidence {
  project: string;
  target: string;
  branch: string;
  run: string;
  passedAt: string;
}

export interface StoryMatchKey {
  /** The canonical project folder; it never leaves the store. */
  root: string;
  target: string;
  signatures: string[];
}

export interface StoryCallback {
  at: string;
  watchId: string;
  run: string;
}

/** What the supervisor holds for an offer: everything observed, none of it from the window. */
export interface StoryDraft {
  goal: string;
  items: StoryErrorItem[];
  redForMs: number;
  failedRuns: number;
  steps: StoryStep[];
  evidence: StoryEvidence;
  match: StoryMatchKey;
}

export interface StoryRecord {
  id: string;
  savedAt: string;
  goal: string;
  hard: { items: StoryErrorItem[]; redForMs: number; failedRuns: number };
  /** His words only; null when what fixed it was not recorded. */
  fix: string | null;
  steps: StoryStep[];
  evidence: StoryEvidence;
  match: StoryMatchKey;
  callbacksOff: boolean;
  callbacks: StoryCallback[];
  provenance: StoryProvenance;
}

/** A settings row: a story without its match key, or one that could not be read (D-7). */
export type StoryView =
  | (Omit<StoryRecord, "match"> & { kind: "story"; when: string; line: string })
  | { kind: "unreadable"; id: string; line: string };

export interface StoriesStoreOptions {
  encryptedStore?: EncryptedStore | null;
  exclusionPolicy?: ExclusionPolicy | null;
  now?: () => Date;
}

const ItemSchema = lazySchema(() => z
  .object({
    code: z.string().optional(),
    file: z.string().optional(),
    line: z.number().int().nonnegative().optional(),
    column: z.number().int().nonnegative().optional(),
    text: z.string(),
  })
  .strict());

const StepSchema = lazySchema(() => z
  .object({ at: z.string(), outcome: z.enum(["failed", "passed"]), branch: z.string() })
  .strict());

const EvidenceSchema = lazySchema(() => z
  .object({
    project: z.string(),
    target: z.string(),
    branch: z.string(),
    run: z.string(),
    passedAt: z.string(),
  })
  .strict());

const MatchSchema = lazySchema(() => z
  .object({ root: z.string().min(1), target: z.string().min(1), signatures: z.array(z.string()) })
  .strict());

const CallbackSchema = lazySchema(() => z.object({ at: z.string(), watchId: z.string(), run: z.string() }).strict());

const isoTime = lazySchema(() => z.string().refine((value) => Number.isFinite(Date.parse(value))));

/** G46 (3): fixed literals. Any other value is a record that is carried raw, never promoted. */
const ProvenanceSchema = lazySchema(() => z
  .object({
    goal: z.enum([AGENT_INFERRED, OWNER_DIRECT]),
    fix: z.literal(OWNER_DIRECT).optional(),
    hard: z.literal(OUTSIDE_TAINTED),
    steps: z.literal(PASSIVE_OS_EVENT),
    evidence: z.literal(PASSIVE_OS_EVENT),
    ownerApprovedAt: isoTime,
    ownerCorrectedAt: isoTime.optional(),
  })
  .strict());

const RecordSchema = lazySchema(() => z
  .object({
    id: z.string().regex(ID_RE),
    savedAt: isoTime,
    goal: z.string(),
    hard: z
      .object({
        items: z.array(ItemSchema),
        redForMs: z.number().nonnegative(),
        failedRuns: z.number().int().nonnegative(),
      })
      .strict(),
    fix: z.string().nullable(),
    steps: z.array(StepSchema),
    evidence: EvidenceSchema,
    match: MatchSchema,
    callbacksOff: z.boolean(),
    callbacks: z.array(CallbackSchema),
    provenance: ProvenanceSchema,
  })
  .strict()
  .superRefine((record, ctx) => {
    // `provenance.fix` is there exactly when there are fix words.
    if ((record.fix !== null) !== (record.provenance.fix !== undefined)) {
      ctx.addIssue({ code: "custom", message: "fix and provenance.fix disagree" });
    }
  }));

/** A record as kept: parsed, or the exact JSON value that would not parse (D-7). */
type Entry = { kind: "story"; record: StoryRecord } | { kind: "raw"; id: string; raw: unknown };

/** How `add` ended: the new story's id, or why it was refused. */
type AddAnswer = { ok: true; id: string } | { ok: false; reason: string };

function clean(raw: string, max: number): string {
  return sanitizeVisualText(withoutSecrets(raw), max).replace(/\s+/g, " ").trim();
}

function poisoned(text: string): boolean {
  return detectMemoryPoisoning(text).poisoned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A file as the project names it; an absolute one keeps only its base name (no path is stored). */
function cleanFile(file: string): string {
  const absolute = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(file);
  const shown = absolute ? (file.split(/[\\/]/).at(-1) ?? "") : file;
  return clean(shown, FILE_MAX);
}

/**
 * An absolute path in an error's text, where no quotes bound it: a drive path (`C:\…`, `C:/…`), a UNC path
 * (`\\server\…`), or a POSIX one (`/home/…`). It runs on across a single space while the next
 * chunk holds a separator (`C:\Program Files\x.h`), so a folder name with a space in it is not
 * kept as the tail; a POSIX one only across a chunk holding `/`. Never one that starts inside a
 * word, a URL (`https://…`) or a relative path (`./a`, `src/a`). It may take a following word
 * holding a slash (`and/or`) too: in stored text, cutting too much is the safe side (R16).
 */
const ABSOLUTE_PATH_TOKEN =
  /(?<![\w/\\:.~-])(?:(?:[A-Za-z]:[\\/]|\\\\)[^\s'"`]*(?: [^\s'"`\\/]*[\\/][^\s'"`]*)*|\/[^\s'"`]*(?: [^\s'"`/]*\/[^\s'"`]*)*)/g;
/**
 * A span in quotes ('…', "…" or `…`), on one line. A quote right after a letter or digit never
 * opens one: the apostrophe in "can't" would otherwise pair with the quote that opens a real path
 * further on, and that path would be cut only up to its first space.
 */
const QUOTED_SPAN = /(?<!\w)(?:'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`)/g;
/** The start of an absolute path: a drive, a UNC share, or `/`. */
const STARTS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/** A path's last name, or null when it has fewer than two parts (`/usr`, `C:\`). */
function baseNameOf(path: string): string | null {
  const segments = path.split(/[\\/]/).filter((segment) => segment !== "");
  return segments.length < 2 ? null : (segments.at(-1) ?? null);
}

/**
 * No absolute path is stored but the match root: each one in the text keeps its base name. A
 * quoted span that starts as one is cut whole, spaces and all, and keeps its quotes; then the
 * paths outside quotes are cut (R13, R16).
 */
function withoutAbsolutePaths(text: string): string {
  const quoted = text.replace(
    QUOTED_SPAN,
    (span, single?: string, double?: string, back?: string) => {
      const inside = single ?? double ?? back ?? "";
      if (!STARTS_ABSOLUTE.test(inside)) return span;
      const base = baseNameOf(inside);
      const mark = span.charAt(0);
      return base === null ? span : `${mark}${base}${mark}`;
    },
  );
  return quoted.replace(ABSOLUTE_PATH_TOKEN, (token) => baseNameOf(token) ?? token);
}

function cleanItem(item: StoryErrorItem): StoryErrorItem | null {
  const text = clean(withoutAbsolutePaths(item.text), ITEM_TEXT_MAX);
  if (text === "") return null;
  const code = item.code === undefined ? "" : clean(item.code, CODE_MAX);
  const file = item.file === undefined ? "" : cleanFile(item.file);
  const whole = (n: number | undefined): n is number => Number.isInteger(n) && (n ?? -1) >= 0;
  return {
    ...(code !== "" ? { code } : {}),
    ...(file !== "" ? { file } : {}),
    ...(whole(item.line) ? { line: item.line } : {}),
    ...(whole(item.column) ? { column: item.column } : {}),
    text,
  };
}

function cleanItems(items: readonly StoryErrorItem[]): StoryErrorItem[] {
  return items
    .map(cleanItem)
    .filter((item): item is StoryErrorItem => item !== null)
    .slice(0, MAX_STORY_ITEMS);
}

function cleanSteps(steps: readonly StoryStep[]): StoryStep[] {
  const kept = steps.map((step) => ({
    at: clean(step.at, LABEL_MAX),
    outcome: step.outcome === "passed" ? ("passed" as const) : ("failed" as const),
    branch: clean(step.branch, LABEL_MAX),
  }));
  if (kept.length <= STEPS_HEAD + STEPS_TAIL) return kept;
  return [...kept.slice(0, STEPS_HEAD), ...kept.slice(-STEPS_TAIL)];
}

function cleanEvidence(evidence: StoryEvidence): StoryEvidence {
  return {
    project: clean(evidence.project, LABEL_MAX),
    target: clean(evidence.target, LABEL_MAX),
    branch: clean(evidence.branch, LABEL_MAX),
    run: clean(evidence.run, LABEL_MAX),
    passedAt: clean(evidence.passedAt, LABEL_MAX),
  };
}

function cleanCallback(callback: StoryCallback): StoryCallback {
  return {
    at: callback.at,
    watchId: clean(callback.watchId, LABEL_MAX),
    run: clean(callback.run, LABEL_MAX),
  };
}

function count(value: number, integer: boolean): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return integer ? Math.trunc(value) : Math.round(value);
}

/**
 * A record read from disk, cleaned as at save; null when it must be carried raw: it fails the
 * schema, its goal or fix are poisoned, or cleaning leaves fix words or an item's text empty.
 */
function parseRecord(raw: unknown): StoryRecord | null {
  const parsed = RecordSchema.safeParse(raw);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (poisoned(record.goal) || (record.fix !== null && poisoned(record.fix))) return null;
  const fix = record.fix === null ? null : clean(record.fix, FIX_MAX);
  if (fix === "") return null;
  const items = record.hard.items.map(cleanItem);
  // An item that cleans to nothing is not dropped (it would be lost at the next write).
  if (items.some((item) => item === null)) return null;
  const { fix: fixClass, ownerCorrectedAt, ...provenance } = record.provenance;
  return {
    id: record.id,
    savedAt: record.savedAt,
    goal: clean(record.goal, GOAL_MAX),
    hard: {
      items: items.filter((item): item is StoryErrorItem => item !== null),
      redForMs: record.hard.redForMs,
      failedRuns: record.hard.failedRuns,
    },
    fix,
    steps: record.steps.map((step) => ({
      ...step,
      at: clean(step.at, LABEL_MAX),
      branch: clean(step.branch, LABEL_MAX),
    })),
    evidence: cleanEvidence(record.evidence),
    match: { ...record.match, signatures: [...record.match.signatures] },
    callbacksOff: record.callbacksOff,
    callbacks: record.callbacks.map(cleanCallback).slice(-MAX_STORY_CALLBACKS),
    provenance: {
      ...provenance,
      ...(fixClass !== undefined ? { fix: fixClass } : {}),
      ...(ownerCorrectedAt !== undefined ? { ownerCorrectedAt } : {}),
    },
  };
}

/** Each folder from `root` up to the top, split on both separators as the policy's matching is. */
function foldersFrom(root: string): string[] {
  let current = root.trim();
  // Trailing separators off, but a bare top ("/", "C:\") stays as it is.
  while (current.length > 1 && /[\\/]$/.test(current) && !/^[A-Za-z]:[\\/]$/.test(current)) {
    current = current.slice(0, -1);
  }
  const folders: string[] = [];
  while (current !== "" && !folders.includes(current)) {
    folders.push(current);
    const cut = Math.max(current.lastIndexOf("/"), current.lastIndexOf("\\"));
    if (cut < 0) break;
    const head = current.slice(0, cut);
    if (head === "") current = current.slice(0, 1);
    else if (/^[A-Za-z]:$/.test(head)) current = current.slice(0, cut + 1);
    else current = head;
  }
  return folders;
}

/**
 * Whether a project is excluded right now: its folder, or any folder above it, is excluded. A
 * rule naming a folder bare (no `/**`) covers only that path in the policy itself, so the walk
 * up is what keeps a project inside an excluded folder out. Asked afresh at every call.
 */
export function isProjectExcludedNow(
  policy: ExclusionPolicy | null | undefined,
  root: string,
): boolean {
  if (!policy) return false;
  return foldersFrom(root).some((folder) => policy.isExcluded({ path: folder }));
}

function copyRecord(record: StoryRecord): StoryRecord {
  return structuredClone(record);
}

function savedAtOf(entry: Entry): string {
  if (entry.kind === "story") return entry.record.savedAt;
  return isRecord(entry.raw) && typeof entry.raw["savedAt"] === "string"
    ? entry.raw["savedAt"]
    : "";
}

/** The texts of a story: his, what the build printed, and the names of project, target and branch. */
function wordsOfEntry(entry: Entry): string[] {
  if (entry.kind === "raw") return textsIn(entry.raw);
  const { fix, hard, ...draft } = entry.record;
  return [...wordsOfDraft({ ...draft, ...hard }), ...(fix === null ? [] : [fix])];
}

export function wordsOfDraft({ goal, items, steps, evidence, match }: StoryDraft): string[] {
  return [
    goal,
    ...items.flatMap((item) => [item.text, ...(item.file === undefined ? [] : [item.file])]),
    ...steps.map((step) => step.branch),
    evidence.project,
    evidence.target,
    evidence.branch,
    match.root,
    match.target,
    ...match.signatures,
  ];
}

export class StoriesStore {
  private readonly doc: SealedDocument;
  private readonly exclusionPolicy: ExclusionPolicy | null;
  private readonly now: () => Date;
  private entries: Entry[] = [];
  /** Top-level keys of a version-1 document other than `version` and `stories`, kept as found. */
  private extra: Record<string, unknown> = {};
  private loaded = false;
  /** False while the sealed copy is there and does not open: nothing is answered or written. */
  private readable = false;
  /** The load under way, shared by every caller: two loads never race each other. */
  private loading: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** The file still has stories that an erase took out of memory. */
  private unsaved = false;

  constructor(plainFile: string, options: StoriesStoreOptions = {}) {
    this.doc = new SealedDocument(plainFile, options.encryptedStore ?? null, STORIES_SEALED_FILE);
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Reads the file. One that does not open leaves the store unreadable (every answer empty,
   * every write refused). One that opens but does not parse, or has another version, is read
   * as empty and kept aside at the next write (D-6), never written over.
   *
   * A load already under way is shared, and the file is read only once every write handed over
   * has landed, so a load never takes back a story just saved.
   */
  load(): Promise<void> {
    this.loading ??= this.readSettled().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async readSettled(): Promise<void> {
    for (;;) {
      const chain = this.writeChain;
      await chain.catch(() => undefined);
      let text: string | null = null;
      let opened = true;
      try {
        text = await this.doc.read();
      } catch {
        opened = false;
      }
      // A write handed over while reading: read again once it has landed.
      if (chain !== this.writeChain) continue;
      this.apply(opened, text);
      return;
    }
  }

  private apply(opened: boolean, text: string | null): void {
    if (!opened) {
      this.entries = [];
      this.extra = {};
      this.loaded = true;
      this.readable = false;
      return;
    }
    this.entries = [];
    this.extra = {};
    this.loaded = true;
    this.readable = true;
    if (text === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.doc.keepAsideOnNextWrite();
      return;
    }
    const stories: unknown = isRecord(parsed) ? parsed["stories"] : undefined;
    if (!isRecord(parsed) || parsed["version"] !== 1 || !Array.isArray(stories)) {
      this.doc.keepAsideOnNextWrite();
      return;
    }
    this.extra = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => key !== "version" && key !== "stories"),
    );
    this.entries = this.readEntries(stories);
  }

  private readEntries(stories: readonly unknown[]): Entry[] {
    const seen = new Set<string>();
    const parsed = stories.map((raw): StoryRecord | null => {
      const record = parseRecord(raw);
      if (record === null || seen.has(record.id)) return null;
      seen.add(record.id);
      return record;
    });
    return stories.map((raw, index): Entry => {
      const record = parsed[index];
      if (record) return { kind: "story", record };
      // A row id for settings to delete it by: its own when it has a usable one.
      const own = isRecord(raw) && typeof raw["id"] === "string" ? raw["id"] : "";
      let id = ID_RE.test(own) && !seen.has(own) ? own : `unreadable-${index}`;
      while (seen.has(id)) id = `${id}-${index}`;
      seen.add(id);
      return { kind: "raw", id, raw };
    });
  }

  /** Before a write: waits for a load under way, and tries the file again while it won't open. */
  private async ensureLoaded(): Promise<void> {
    while (this.loading) await this.loading;
    if (!this.canRead()) await this.load();
  }

  /** True once loaded from a file that opened (or no file yet). */
  canRead(): boolean {
    return this.loaded && this.readable;
  }

  private serialize(): string {
    const document = {
      version: 1,
      ...this.extra,
      stories: this.entries.map((entry) => (entry.kind === "story" ? entry.record : entry.raw)),
    };
    return `${JSON.stringify(document, null, 2)}\n`;
  }

  /**
   * Makes one change and writes it, as one step of the write chain (R67). The change is made only
   * once every write handed over before it has landed or been undone, against the store as it is
   * then. When its own write fails, the store is put back as it was just before it, so memory
   * never holds what the file doesn't, and the same call asked again really writes; the failure
   * goes to the caller. A change that answers `write: false` writes nothing.
   *
   * @param erases What it takes out he asked her to erase, so that stays out of memory though its
   *   write fails; the next write takes it out of the file.
   */
  private change<T>(
    apply: () => { answer: T; write: boolean },
    erases = false,
  ): Promise<T> {
    const step = this.writeChain
      .catch(() => undefined)
      .then(async (): Promise<T> => {
        const before = structuredClone(this.entries);
        try {
          const { answer, write } = apply();
          if (write) {
            await this.doc.write(this.serialize());
            this.unsaved = false;
          }
          return answer;
        } catch (error) {
          if (erases) this.unsaved = true;
          else this.entries = before;
          throw error;
        }
      });
    // The caller has the failure; the chain only waits for it.
    this.writeChain = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  }

  /** Waits for every write handed over so far. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  private story(id: string): StoryRecord | null {
    for (const entry of this.entries) {
      if (entry.kind === "story" && entry.record.id === id) return entry.record;
    }
    return null;
  }

  private excluded(record: StoryRecord): boolean {
    return isProjectExcludedNow(this.exclusionPolicy, record.match.root);
  }

  /** Whether this project is excluded right now, by the live policy: asked afresh at each call. */
  excludesProject(root: string): boolean {
    return isProjectExcludedNow(this.exclusionPolicy, root);
  }

  /**
   * Saves a story from a held draft and his two text fields. The goal is his (`owner_direct`)
   * only when, cleaned, it differs from the cleaned prefill; omitted, empty or equal, it is the
   * prefill and stays `agent_inferred`. Fix words that are empty or only space are no fix.
   */
  async add(draft: StoryDraft, his: { goal?: string; fix?: string }): Promise<AddAnswer> {
    await this.ensureLoaded();
    if (!this.canRead()) return { ok: false, reason: STORIES_LOCKED_REASON };
    const target = draft.match.target.trim();
    const signatures = [
      ...new Set(draft.match.signatures.filter((signature) => signature.trim() !== "")),
    ].slice(0, MAX_STORY_ITEMS);
    if (draft.match.root.trim() === "" || target === "" || signatures.length === 0) {
      return { ok: false, reason: STORIES_UNMATCHABLE_REASON };
    }
    const sent = [draft.goal, his.goal ?? "", his.fix ?? ""];
    if (sent.some(poisoned)) return { ok: false, reason: STORIES_POISONED_REASON };

    const prefill = clean(draft.goal, GOAL_MAX);
    const typed = his.goal === undefined ? "" : clean(his.goal, GOAL_MAX);
    const hisGoal = typed !== "" && typed !== prefill;
    const fix = his.fix === undefined ? "" : clean(his.fix, FIX_MAX);
    const at = this.now().toISOString();
    const record: StoryRecord = {
      id: `story-${randomBytes(6).toString("hex")}`,
      savedAt: at,
      goal: hisGoal ? typed : prefill,
      hard: {
        items: cleanItems(draft.items),
        redForMs: count(draft.redForMs, false),
        failedRuns: count(draft.failedRuns, true),
      },
      fix: fix === "" ? null : fix,
      steps: cleanSteps(draft.steps),
      evidence: cleanEvidence(draft.evidence),
      match: { root: draft.match.root, target, signatures },
      callbacksOff: false,
      callbacks: [],
      provenance: {
        goal: hisGoal ? OWNER_DIRECT : AGENT_INFERRED,
        ...(fix !== "" ? { fix: OWNER_DIRECT } : {}),
        hard: OUTSIDE_TAINTED,
        steps: PASSIVE_OS_EVENT,
        evidence: PASSIVE_OS_EVENT,
        ownerApprovedAt: at,
      },
    };
    // Counted when the write's turn comes, so saves at once never pass 50 between them. A failed
    // write takes the story back out: he was told it failed, so it is never matched or written.
    return this.change<AddAnswer>(() => {
      if (this.entries.length >= MAX_STORIES) {
        return { answer: { ok: false, reason: STORIES_FULL_REASON }, write: false };
      }
      this.entries.push({ kind: "story", record });
      return { answer: { ok: true, id: record.id }, write: true };
    });
  }

  /**
   * His edit of the goal or the fix. Only a field whose cleaned text changed becomes his, and
   * only then is `ownerCorrectedAt` set. An empty goal leaves the goal as it is; an empty fix
   * clears it, and its provenance with it. False for an unknown or unreadable story, a poisoned
   * text, or while the file can't be opened.
   */
  async editText(id: string, his: { goal?: string; fix?: string }): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.canRead()) return false;
    if ([his.goal ?? "", his.fix ?? ""].some(poisoned)) return false;
    const goal = his.goal === undefined ? "" : clean(his.goal, GOAL_MAX);
    const fix = his.fix === undefined ? undefined : clean(his.fix, FIX_MAX) || null;

    return this.change(() => {
      const record = this.story(id);
      if (!record) return { answer: false, write: false };
      const goalChanged = goal !== "" && goal !== record.goal;
      const fixChanged = fix !== undefined && fix !== record.fix;
      if (!goalChanged && !fixChanged) return { answer: true, write: false };

      if (goalChanged) {
        record.goal = goal;
        record.provenance.goal = OWNER_DIRECT;
      }
      if (fixChanged) {
        record.fix = fix;
        if (fix === null) delete record.provenance.fix;
        else record.provenance.fix = OWNER_DIRECT;
      }
      record.provenance.ownerCorrectedAt = this.now().toISOString();
      return { answer: true, write: true };
    });
  }

  /** "Don't bring this up again", and back. Never his words: provenance is not touched. */
  async setCallbacksOff(id: string, off: boolean): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.canRead()) return false;
    return this.change(() => {
      const record = this.story(id);
      if (!record) return { answer: false, write: false };
      if (record.callbacksOff === off) return { answer: true, write: false };
      record.callbacksOff = off;
      return { answer: true, write: true };
    });
  }

  get(id: string): StoryRecord | null {
    if (!this.canRead()) return null;
    const record = this.story(id);
    return record ? copyRecord(record) : null;
  }

  /** Deletes a story, or an unreadable row, by id; its callbacks go with it. */
  async delete(id: string): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.canRead()) return false;
    return this.change(() => {
      const before = this.entries.length;
      this.entries = this.entries.filter(
        (entry) => (entry.kind === "story" ? entry.record.id : entry.id) !== id,
      );
      const deleted = this.entries.length !== before;
      return { answer: deleted, write: deleted };
    });
  }

  /**
   * "Forget today": removes stories saved at or after `sinceMs`, and the callbacks noted since
   * then on the stories that stay. An unreadable record goes too when its own `savedAt` says it
   * is that recent. Answers how many stories were removed.
   */
  async forgetSince(sinceMs: number): Promise<number> {
    await this.ensureLoaded();
    if (!this.canRead()) return 0;
    return this.change(() => {
      const before = this.entries.length;
      this.entries = this.entries.filter((entry) => {
        const ms = Date.parse(savedAtOf(entry));
        return !(Number.isFinite(ms) && ms >= sinceMs);
      });
      const removed = before - this.entries.length;
      let droppedCallbacks = 0;
      for (const entry of this.entries) {
        if (entry.kind !== "story") continue;
        const kept = entry.record.callbacks.filter((callback) => {
          const ms = Date.parse(callback.at);
          return !(Number.isFinite(ms) && ms >= sinceMs);
        });
        droppedCallbacks += entry.record.callbacks.length - kept.length;
        entry.record.callbacks = kept;
      }
      return { answer: removed, write: removed > 0 || droppedCallbacks > 0 };
    });
  }

  readonly words: WordsKept = {
    find: async (erased) => {
      await this.ensureLoaded();
      return this.entries
        .filter((entry) => goes(erased, wordsOfEntry(entry), savedAtOf(entry)))
        .map((entry) => wordsOfEntry(entry).join(" "));
    },
    drop: async (erased) => {
      await this.ensureLoaded();
      if (this.doc.hasTransientReadFailure())
        throw new Error("the saved stories can't be read now");
      let dropped = 0;
      if (this.canRead()) {
        dropped = await this.change(() => {
          const before = this.entries.length;
          this.entries = this.entries.filter(
            (entry) => !goes(erased, wordsOfEntry(entry), savedAtOf(entry)),
          );
          const gone = before - this.entries.length;
          return { answer: gone, write: gone > 0 || this.unsaved };
        }, true);
      }
      if (this.doc.movesAsideOnNextWrite) await this.doc.setAside();
      const aside = await this.doc.dropKeptAside((text) => erased.holds(text));
      return { dropped: dropped + aside.dropped, unopened: aside.unopened };
    },
  };

  /** Removes every story, unreadable ones too. False while the file can't be opened. */
  async clear(): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.canRead()) return false;
    return this.change(() => {
      this.entries = [];
      return { answer: true, write: true };
    });
  }

  /**
   * The newest story for this project, target and error signature, whose callbacks are on and
   * whose project is not excluded now. The branch does not count (G45 Q3).
   */
  match(query: { root: string; target: string; signature: string }): string | null {
    if (!this.canRead()) return null;
    if (query.root === "" || query.target.trim() === "" || query.signature === "") return null;
    const target = query.target.trim().toLowerCase();
    let best: StoryRecord | null = null;
    for (const entry of this.entries) {
      if (entry.kind !== "story") continue;
      const record = entry.record;
      if (record.callbacksOff) continue;
      if (record.match.target.toLowerCase() !== target) continue;
      if (!record.match.signatures.includes(query.signature)) continue;
      if (!sameProjectPath(record.match.root, query.root, process.platform)) continue;
      if (best === null || Date.parse(record.savedAt) >= Date.parse(best.savedAt)) best = record;
    }
    if (best === null || this.excluded(best)) return null;
    return best.id;
  }

  /**
   * Whether a story already covers this match key (D-11): the same project and target and a
   * shared signature, its callbacks on or off. Exclusion is not asked: a story exists or not.
   */
  hasOverlap(key: StoryMatchKey): boolean {
    if (!this.canRead()) return false;
    const target = key.target.trim().toLowerCase();
    return this.entries.some(
      (entry) =>
        entry.kind === "story" &&
        entry.record.match.target.toLowerCase() === target &&
        entry.record.match.signatures.some((signature) => key.signatures.includes(signature)) &&
        sameProjectPath(entry.record.match.root, key.root, process.platform),
    );
  }

  /** Notes that a tell with a card carried this story. Never his words: provenance is untouched. */
  async noteCallback(id: string, callback: { watchId: string; run: string }): Promise<void> {
    await this.ensureLoaded();
    if (!this.canRead()) return;
    await this.change(() => {
      const record = this.story(id);
      if (!record) return { answer: undefined, write: false };
      record.callbacks.push(cleanCallback({ at: this.now().toISOString(), ...callback }));
      if (record.callbacks.length > MAX_STORY_CALLBACKS) {
        record.callbacks = record.callbacks.slice(-MAX_STORY_CALLBACKS);
      }
      return { answer: undefined, write: true };
    });
  }

  /**
   * The line for a card: null when the story is gone or unreadable, its callbacks are off, its
   * project is excluded now, or the file can't be opened.
   */
  line(id: string): string | null {
    if (!this.canRead()) return null;
    const record = this.story(id);
    if (!record || record.callbacksOff || this.excluded(record)) return null;
    return storyLine(record, this.now());
  }

  /**
   * Every story for settings, newest first, with no match key (so no project path), and none
   * whose project is excluded now. A record that would not parse is a row saying so.
   */
  listForSettings(): StoryView[] {
    if (!this.canRead()) return [];
    const now = this.now();
    const excludedRoots = new Map<string, boolean>();
    const isExcluded = (root: string): boolean => {
      let answer = excludedRoots.get(root);
      if (answer === undefined) {
        answer = isProjectExcludedNow(this.exclusionPolicy, root);
        excludedRoots.set(root, answer);
      }
      return answer;
    };
    const stories: { savedAt: number; view: StoryView }[] = [];
    const unreadable: StoryView[] = [];
    for (const entry of this.entries) {
      if (entry.kind === "raw") {
        unreadable.push({ kind: "unreadable", id: entry.id, line: UNREADABLE_STORY_TEXT });
        continue;
      }
      const { match, ...record } = copyRecord(entry.record);
      if (isExcluded(match.root)) continue;
      stories.push({
        savedAt: Date.parse(record.savedAt),
        view: {
          kind: "story",
          ...record,
          when: whenWords(record.evidence.project, record.evidence.target),
          line: storyLine(entry.record, now),
        },
      });
    }
    stories.sort((a, b) => b.savedAt - a.savedAt);
    return [...stories.map((story) => story.view), ...unreadable];
  }
}
