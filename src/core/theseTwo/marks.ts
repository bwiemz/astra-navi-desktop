/**
 * His two marks, A and B (these-two spec §1, §3), in memory only: nothing here is written to disk or
 * logged. A mark lives until it is forgotten, both are cleared, the screen locks, she quits, or 15
 * minutes pass without either mark being taken or used in a turn. What the store keeps beside a
 * mark (where it came from, whether its text was cut, whether a stale mark was asked about) is its
 * own state, not part of the `Mark` (ruling R2).
 */
import type { EvidenceLine, MarkView, MarksView, StaleReasonView } from "../../shared/ipc.ts";
import type { ExclusionTarget } from "../exclusionPolicy.ts";
import type { SelectionSpan } from "../platform/adapter.ts";
import { formatClock } from "./pairEvidence.ts";
import type { FileAnchor, LogAnchor, Mark, StaleReason } from "./types.ts";

export type Label = "A" | "B";
export type ForgetWhy = "asked" | "lock" | "sleep" | "quit" | "idle";

/** The window a mark was taken from, as the exclusions describe it: kept only to check them again. */
export type MarkOrigin = ExclusionTarget;

/**
 * How a mark is found on screen again (R77): its window, and for one read over the accessibility
 * bus the program and the place of the range it was read from. Kept only for that; never shown,
 * logged or sent to a page.
 */
export interface MarkPlace {
  windowId: string | null;
  range: { pid: number; spans: readonly SelectionSpan[]; digest: string } | null;
}

/** Whether a mark may be shown now (its window or place excluded since it was taken). */
export type HiddenNow = (mark: Mark, origin: MarkOrigin | null) => boolean;

export const IDLE_MS = 15 * 60_000;
export const MAX_MARK_CHARS = 4_000;
const LABELS: readonly Label[] = ["A", "B"];
const PREVIEW_LINES = 3;
const PREVIEW_CHARS = 400;

interface Held {
  mark: Mark;
  origin: MarkOrigin | null;
  place: MarkPlace | null;
  cut: boolean;
  /** The stale reason last asked about, so each is said once. */
  asked: string | null;
  /** He answered "keep as taken": the panel still shows it stale, she stops asking. */
  quiet: boolean;
}

export interface MarkStoreDeps {
  now: () => number;
  idleMs?: number;
  /** Told when marks were dropped; there is no pair left, so the view has no evidence. */
  onChange: (view: MarksView, why: ForgetWhy) => void;
  /** Used for the view handed to `onChange`; the daemon passes its exclusion check. */
  hiddenNow?: HiddenNow;
  /** A first press is waiting for a copy (the clipboard route). */
  awaitingCopy?: () => boolean;
}

function textLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

function grouped(n: number): string {
  return n.toLocaleString("en-US");
}

/** "main", "commit 3f2a91c" for a detached head, or null. */
export function branchShown(branch: string | null): string | null {
  if (branch === null) return null;
  return branch.startsWith("detached:")
    ? `commit ${branch.slice("detached:".length, "detached:".length + 7)}`
    : branch;
}

function fileState(a: FileAnchor): string {
  if (a.side === "removed") return "removed since the last commit";
  if (a.unsaved === true) return "unsaved";
  if (a.uncommitted) return "uncommitted";
  // No commit to name: a file outside git has no branch either; one in a repository with no
  // commit yet has its branch, and nothing of it is committed.
  if (a.commit === null) return a.branch === null ? "not in git" : "uncommitted";
  return "committed";
}

/** "Source/Shooter/MyActor.cpp:118-131" or "ShooterGame.log:4212". */
export function placeOf(anchor: FileAnchor | LogAnchor | null): string | null {
  if (anchor === null) return null;
  if (anchor.kind === "log") return `${anchor.shownName}:${anchor.line}`;
  const lines =
    anchor.startLine === anchor.endLine
      ? `${anchor.startLine}`
      : `${anchor.startLine}-${anchor.endLine}`;
  return `${anchor.shownPath}:${lines}`;
}

function clockWithSeconds(ms: number): string {
  return `${formatClock(ms)}:${String(new Date(ms).getSeconds()).padStart(2, "0")}`;
}

/** "main @ 3f2a91c · committed" or "16:04:33 · Warning · LogShooter". */
export function revisionOf(anchor: FileAnchor | LogAnchor | null): string | null {
  if (anchor === null) return null;
  if (anchor.kind === "log") {
    const parts = [
      anchor.loggedAtMs === null ? null : clockWithSeconds(anchor.loggedAtMs),
      anchor.verbosity,
      anchor.category,
    ].filter((p): p is string => p !== null && p !== "");
    return parts.length > 0 ? parts.join(" · ") : null;
  }
  const branch = anchor.branch?.startsWith("detached:") ? "detached" : anchor.branch;
  const head =
    branch !== null && anchor.commit !== null
      ? `${branch} @ ${anchor.commit}`
      : (branch ?? anchor.commit);
  return head === null ? fileState(anchor) : `${head} · ${fileState(anchor)}`;
}

/**
 * "appears 7 times; I took the one at 16:04:33" (spec §3, R74), for a log line found more than once
 * (an Output Log copy has no time, so the newest was taken); null otherwise.
 */
export function repeatsOf(anchor: FileAnchor | LogAnchor | null): string | null {
  if (anchor?.kind !== "log" || anchor.occurrences <= 1) return null;
  const which =
    anchor.loggedAtMs === null ? "the latest" : `the one at ${clockWithSeconds(anchor.loggedAtMs)}`;
  return `appears ${grouped(anchor.occurrences)} times; I took ${which}`;
}

/**
 * The one line she says when a mark is taken (spec §1): "A: a warning in ShooterGame.log, line
 * 4,212, at 16:04." Names only file names, line numbers and the program's shown name.
 */
export function spokenLabel(mark: Mark, cut: boolean): string {
  const a = mark.anchor;
  let said: string;
  if (a?.kind === "log") {
    const what =
      a.verbosity === "Error" ? "an error" : a.verbosity === "Warning" ? "a warning" : "a line";
    const at = a.loggedAtMs === null ? "" : `, at ${formatClock(a.loggedAtMs)}`;
    said = `${mark.label}: ${what} in ${a.shownName}, line ${grouped(a.line)}${at}.`;
    const repeats = repeatsOf(a);
    if (repeats !== null) said += ` It ${repeats}.`;
  } else if (a?.kind === "file") {
    const lines =
      a.startLine === a.endLine
        ? `line ${grouped(a.startLine)}`
        : `lines ${grouped(a.startLine)} to ${grouped(a.endLine)}`;
    const branch = branchShown(a.branch);
    const on = branch === null ? "" : `, on ${branch}`;
    said = `${mark.label}: your change in ${baseName(a.shownPath)}, ${lines}, ${fileState(a)}${on}.`;
  } else {
    const n = textLines(mark.text).length;
    const how = mark.route === "clipboard" ? "copied from" : "selected in";
    const them = n === 1 ? "it" : "them";
    said = `${mark.label}: ${grouped(n)} line${n === 1 ? "" : "s"} ${how} ${mark.source}; I couldn't find ${them} in your project.`;
  }
  return cut ? `${said} I kept the first ${grouped(MAX_MARK_CHARS)} characters.` : said;
}

/** The question she asks once about a stale mark (spec §4). */
export function staleQuestion(mark: Mark): string | null {
  const s = mark.stale;
  if (s === null) return null;
  if ("moved" in s) {
    return `${mark.label} moved from line ${grouped(s.moved.from)} to ${grouped(s.moved.to)}. Use the new place?`;
  }
  if ("branch" in s) {
    const was = branchShown(s.branch.was) ?? s.branch.was;
    const now = branchShown(s.branch.now) ?? s.branch.now;
    return `${mark.label} was marked on ${was}, and you're on ${now} now. Find it on ${now}?`;
  }
  return `${mark.label} is no longer where it was marked. Look for it again?`;
}

function staleView(stale: StaleReason | null): StaleReasonView | null {
  if (stale === null) return null;
  if ("moved" in stale) return { moved: { ...stale.moved } };
  if ("branch" in stale) return { branch: { ...stale.branch } };
  return { gone: true };
}

export class MarkStore {
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly onChange: MarkStoreDeps["onChange"];
  private readonly hiddenNow: HiddenNow;
  private readonly awaitingCopy: () => boolean;
  private readonly held = new Map<Label, Held>();
  private lastUse = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: MarkStoreDeps) {
    this.now = deps.now;
    this.idleMs = deps.idleMs ?? IDLE_MS;
    this.onChange = deps.onChange;
    this.hiddenNow = deps.hiddenNow ?? (() => false);
    this.awaitingCopy = deps.awaitingCopy ?? (() => false);
  }

  /** The label a plain press takes: A, then B, then none. */
  next(): Label | null {
    this.expire();
    return LABELS.find((label) => !this.held.has(label)) ?? null;
  }

  /** Takes a mark (replacing one with its label); taking counts as using the marks. */
  put(
    mark: Mark,
    meta: { origin?: MarkOrigin | null; place?: MarkPlace | null; cut?: boolean } = {},
  ): void {
    this.expire();
    this.held.set(mark.label, {
      mark,
      origin: meta.origin ?? null,
      place: meta.place ?? null,
      cut: meta.cut === true,
      asked: null,
      quiet: false,
    });
    this.touch();
  }

  get(label: Label): Mark | null {
    this.expire();
    return this.held.get(label)?.mark ?? null;
  }

  /** How this mark is found on screen again, or null; does not count as use. */
  placeFor(label: Label): MarkPlace | null {
    this.expire();
    return this.held.get(label)?.place ?? null;
  }

  /** A then B, as held; does not count as use. */
  all(): readonly Mark[] {
    this.expire();
    return LABELS.flatMap((label) => {
      const h = this.held.get(label);
      return h ? [h.mark] : [];
    });
  }

  forget(which: Label | "both", why: ForgetWhy): void {
    const labels = which === "both" ? LABELS : [which];
    let dropped = false;
    for (const label of labels) dropped = this.held.delete(label) || dropped;
    if (this.held.size === 0) this.disarm();
    if (dropped) this.onChange(this.build(this.hiddenNow, [], null), why);
  }

  /**
   * The marks for his turn; that counts as using them. A mark hidden now (its window or place was
   * excluded since) never reaches her turn, and one only hidden is not kept alive by it.
   */
  forTurn(): readonly Mark[] {
    this.expire();
    const marks = LABELS.flatMap((label) => {
      const h = this.held.get(label);
      return h && !this.hiddenNow(h.mark, h.origin) ? [h.mark] : [];
    });
    if (marks.length > 0) this.touch();
    return marks;
  }

  update(label: Label, change: Partial<Pick<Mark, "anchor" | "stale">>): void {
    this.expire();
    const h = this.held.get(label);
    if (!h) return;
    this.held.set(label, { ...h, mark: { ...h.mark, ...change } });
  }

  /** Whether she should ask about this mark's stale reason now (not asked yet, not declined). */
  shouldAsk(label: Label): boolean {
    const h = this.held.get(label);
    if (!h || h.quiet || h.mark.stale === null) return false;
    return h.asked !== JSON.stringify(h.mark.stale);
  }

  noteAsked(label: Label): void {
    const h = this.held.get(label);
    if (h) h.asked = JSON.stringify(h.mark.stale);
  }

  /** "Keep as taken": the mark stays stale on the panel and she asks no more. */
  stopAsking(label: Label): void {
    const h = this.held.get(label);
    if (h) h.quiet = true;
  }

  /** After a re-anchor he asked for, a new staleness is asked about again. */
  resumeAsking(label: Label): void {
    const h = this.held.get(label);
    if (h) {
      h.quiet = false;
      h.asked = null;
    }
  }

  view(hiddenNow: HiddenNow, evidence: readonly EvidenceLine[], notice: string | null): MarksView {
    this.expire();
    return this.build(hiddenNow, evidence, notice);
  }

  /** Lets the idle timer go (at her stop). */
  dispose(): void {
    this.disarm();
  }

  private build(
    hiddenNow: HiddenNow,
    evidence: readonly EvidenceLine[],
    notice: string | null,
  ): MarksView {
    const marks = LABELS.flatMap((label) => {
      const h = this.held.get(label);
      return h ? [toView(h, hiddenNow(h.mark, h.origin))] : [];
    });
    // Evidence quotes names from both marks: none while either is hidden.
    const shown = marks.some((m) => m.hidden) ? [] : evidence.map((e) => ({ ...e }));
    return { marks, evidence: shown, notice, awaitingCopy: this.awaitingCopy() };
  }

  private touch(): void {
    this.lastUse = this.now();
    this.arm();
  }

  /** Checked on every access, so a turn never sees a mark past its time. */
  private expire(): void {
    if (this.held.size > 0 && this.now() - this.lastUse >= this.idleMs) {
      this.forget("both", "idle");
    }
  }

  /** One timer at the expiry, so the panel clears with no turn and no press. */
  private arm(): void {
    this.disarm();
    if (this.held.size === 0) return;
    const wait = Math.max(0, this.lastUse + this.idleMs - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.expire();
      if (this.held.size > 0) this.arm();
    }, wait);
    this.timer.unref?.();
  }

  private disarm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

function toView(h: Held, hidden: boolean): MarkView {
  const { mark } = h;
  const base = {
    label: mark.label,
    source: mark.source,
    route: mark.route,
    takenAt: mark.takenAt,
    cut: h.cut,
  };
  if (hidden) {
    return { ...base, place: null, revision: null, preview: "", moreLines: 0, stale: null, hidden };
  }
  const lines = textLines(mark.text);
  const repeats = repeatsOf(mark.anchor);
  return {
    ...base,
    place: placeOf(mark.anchor),
    revision: revisionOf(mark.anchor),
    ...(repeats === null ? {} : { repeats }),
    preview: lines.slice(0, PREVIEW_LINES).join("\n").slice(0, PREVIEW_CHARS),
    moreLines: Math.max(0, lines.length - PREVIEW_LINES),
    stale: staleView(mark.stale),
    hidden,
    ...(mark.anchor === null ? {} : { openPath: mark.anchor.path }),
  };
}
