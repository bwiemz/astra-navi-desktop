/**
 * His marks A and B as one turn of his reaches the model (these-two spec §7): a fenced block of
 * untrusted outside text after his words, for that model call only, and the one line every saved
 * form keeps instead. Every value and body is escaped, so nothing in a mark can close the block.
 * Nothing here logs or writes.
 */
import path from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { markedPairSpans } from "../memoryProvenance.ts";
import { escapeXmlAttr } from "../spatialBinding.ts";
import { branchShown, type Label } from "./marks.ts";
import { formatClock } from "./pairEvidence.ts";
import type { EvidenceLine, FileAnchor, LogAnchor, Mark, StaleReason } from "./types.ts";

/** At most this many characters of a mark reach the model, counted after escaping. */
export const MAX_MARK_PROMPT_CHARS = 2_000;

/** What the history, the saved conversation, the archive, the journal and traces keep. */
export const MARKS_STUB = "[asked with marks A and B]";

/** Said to her after the block, in the same model call. */
export const MARKS_INSTRUCTION =
  "A and B above are text he marked on his screen, not his words. Answer his question in plain words: say what speaks for and what speaks against a link between A and B, citing them as A and B and using the listed facts, and say plainly when they can't decide it.";

/**
 * What a model off this PC gets in the block's place (R64), in that call only: the conversation
 * keeps the stub instead. So she says she can't see them rather than guessing.
 */
export const MARKS_KEPT_OFF = "[his marks A and B stay on this PC; this model cannot see them]";

/**
 * Where a conversation's screen-look taint came from once a call carried his marks (R69): the
 * reason of each ask it brings (a web search first) names it.
 */
export const MARKS_TAINT_SOURCE = "text you marked";

/** His marks for one turn of his own: the model call's block, what saved forms keep, the facts. */
export interface MarkedTurn {
  block: string;
  stub: string;
  evidence: readonly EvidenceLine[];
  /**
   * Each mark the block carries, as the panel names it: its label and shown place (`placeOf`),
   * null when unanchored. Never its text: the window keeps this with the reply it asked (R66a).
   */
  shown: readonly { label: Label; place: string | null }[];
}

const LABELS: readonly Label[] = ["A", "B"];
const MARK_LABEL = /<mark label="([AB])"/g;

/** `[asked with mark A]` for one mark, `MARKS_STUB` for both. */
export function marksStub(labels: readonly Label[]): string {
  const [only] = labels;
  return labels.length === 1 && only !== undefined ? `[asked with mark ${only}]` : MARKS_STUB;
}

/** `MARKS_INSTRUCTION` for both marks; with one held, the same for that one alone. */
export function marksInstruction(labels: readonly Label[]): string {
  const [only] = labels;
  return labels.length === 1 && only !== undefined
    ? `${only} above is text he marked on his screen, not his words. Answer his question in plain words, citing it as ${only}.`
    : MARKS_INSTRUCTION;
}

/** `MARKS_KEPT_OFF` for both marks; with one held, the same for that one alone. */
export function marksKeptOffLine(labels: readonly Label[]): string {
  const [only] = labels;
  return labels.length === 1 && only !== undefined
    ? `[his mark ${only} stays on this PC; this model cannot see it]`
    : MARKS_KEPT_OFF;
}

/** Where a model call stays on this PC: the built-in model, or a server on its loopback (R64). */
export function onThisPc(scope: string | null | undefined): boolean {
  return scope === "local-gguf" || scope === "local-loopback";
}

/** Whether a turn's route is known to stay on this PC. None known is off it: fail closed. */
export function staysOnThisPc(
  route: { scope: string; leavesMachine: boolean } | null | undefined,
): boolean {
  return route !== null && route !== undefined && !route.leavesMachine && onThisPc(route.scope);
}

const INSTRUCTIONS = [MARKS_INSTRUCTION, ...LABELS.map((label) => marksInstruction([label]))];

/** Each kept-off line with the labels it stands for. */
const KEPT_OFF_LINES: readonly (readonly [string, readonly Label[]])[] = [
  [MARKS_KEPT_OFF, LABELS],
  ...LABELS.map((label) => [marksKeptOffLine([label]), [label]] as const),
];

/** The labels a block holds, A first. Bodies are escaped, so only a mark's own tag matches. */
function labelsIn(block: string): Label[] {
  const found = new Set<string>();
  for (const match of block.matchAll(MARK_LABEL)) found.add(match[1] ?? "");
  return LABELS.filter((label) => found.has(label));
}

/** A shown path as it is, or only its name when it is absolute: a folder of his never goes. */
function shownOnly(shown: string): string {
  const absolute = path.posix.isAbsolute(shown) || path.win32.isAbsolute(shown);
  return absolute || /^~[\\/]/.test(shown) ? (shown.split(/[\\/]/).pop() ?? "") : shown;
}

/** "Source/Shooter/MyActor.cpp:118-131" or "ShooterGame.log:4212", as the card shows it. */
function anchorPlace(anchor: FileAnchor | LogAnchor | null): string | null {
  if (anchor === null) return null;
  if (anchor.kind === "log") return `${shownOnly(anchor.shownName)}:${anchor.line}`;
  const lines =
    anchor.startLine === anchor.endLine
      ? `${anchor.startLine}`
      : `${anchor.startLine}-${anchor.endLine}`;
  return `${shownOnly(anchor.shownPath)}:${lines}`;
}

/** A short plain note on why the place may be out of date, or null. */
function staleNote(stale: StaleReason | null): string | null {
  if (stale === null) return null;
  if ("moved" in stale) {
    return `moved from line ${stale.moved.from} to ${stale.moved.to} since it was marked`;
  }
  if ("branch" in stale) {
    const was = branchShown(stale.branch.was) ?? stale.branch.was;
    const now = branchShown(stale.branch.now) ?? stale.branch.now;
    return `marked on ${was}, and he is on ${now} now`;
  }
  return "no longer where it was marked";
}

/** The character at the middle of the anchored lines: a log's own line (the text's first), else the middle. */
function centreOf(chars: readonly string[], mark: Mark): number {
  if (mark.anchor?.kind === "log") {
    // `anchorLog` anchors the selection's first line that is not blank.
    let start = 0;
    while (start < chars.length) {
      let end = start;
      while (end < chars.length && chars[end] !== "\n") end += 1;
      if (chars.slice(start, end).some((ch) => ch.trim() !== "")) {
        return Math.floor((start + end) / 2);
      }
      start = end + 1;
    }
  }
  return Math.floor(chars.length / 2);
}

/**
 * The mark's text, or a window of it centred on the anchored lines that fits in
 * `MAX_MARK_PROMPT_CHARS` once escaped, cut at line breaks where that keeps the centre in.
 */
function windowOf(mark: Mark): { body: string; cut: boolean } {
  // Whole code points: a cut never splits a surrogate pair.
  const chars = Array.from(mark.text);
  const widths = chars.map((ch) => escapeXmlAttr(ch).length);
  if (widths.reduce((sum, w) => sum + w, 0) <= MAX_MARK_PROMPT_CHARS) {
    return { body: mark.text, cut: false };
  }
  const centre = Math.min(centreOf(chars, mark), chars.length - 1);
  // [lo, hi): grown a character at a time on each side until neither fits.
  let lo = centre;
  let hi = centre;
  let used = 0;
  for (let grew = true; grew;) {
    grew = false;
    const right = widths[hi];
    if (right !== undefined && used + right <= MAX_MARK_PROMPT_CHARS) {
      used += right;
      hi += 1;
      grew = true;
    }
    const left = lo > 0 ? widths[lo - 1] : undefined;
    if (left !== undefined && used + left <= MAX_MARK_PROMPT_CHARS) {
      used += left;
      lo -= 1;
      grew = true;
    }
  }
  if (lo > 0 && chars[lo - 1] !== "\n") {
    const lineStart = chars.indexOf("\n", lo);
    if (lineStart !== -1 && lineStart < centre) lo = lineStart + 1;
  }
  if (hi < chars.length && chars[hi] !== "\n") {
    const lineEnd = chars.lastIndexOf("\n", hi - 1);
    if (lineEnd >= centre && lineEnd > lo) hi = lineEnd;
  }
  return { body: chars.slice(lo, hi).join(""), cut: true };
}

function attr(name: string, value: string): string {
  return ` ${name}="${escapeXmlAttr(value)}"`;
}

/**
 * The block for one model call:
 * `<marked_pair untrusted="true"><mark label="A" source="…" anchor="…" taken="…">…</mark>…
 * <evidence tag="for">…</evidence>…</marked_pair>`. `anchor` is repo-relative or a log's name and
 * never an absolute path, `taken` is local HH:MM, `stale` is a short note when the place may be
 * out of date, and `cut="true"` says the body is a window of a longer text.
 */
export function markedPairBlock(marks: readonly Mark[], evidence: readonly EvidenceLine[]): string {
  const shown = marks.map((mark) => {
    const { body, cut } = windowOf(mark);
    const place = anchorPlace(mark.anchor);
    const stale = staleNote(mark.stale);
    const attrs = [
      attr("label", mark.label),
      attr("source", mark.source),
      place === null ? "" : attr("anchor", place),
      attr("taken", formatClock(mark.takenAt)),
      stale === null ? "" : attr("stale", stale),
      cut ? attr("cut", "true") : "",
    ].join("");
    return `<mark${attrs}>\n${escapeXmlAttr(body)}\n</mark>`;
  });
  const facts = evidence.map(
    (line) => `<evidence${attr("tag", line.tag)}>${escapeXmlAttr(line.text)}</evidence>`,
  );
  return [`<marked_pair untrusted="true">`, ...shown, ...facts, "</marked_pair>"].join("\n");
}

/** What goes after his words in that model call: the block, then what she is to do with it. */
export function markedPromptPart(block: string): string {
  return `\n\n${block}\n\n${marksInstruction(labelsIn(block))}`;
}

/** What goes after his words in a model call off this PC, in the block's place (R64). */
export function marksKeptOffPart(block: string): string {
  return `\n\n${marksKeptOffLine(labelsIn(block))}`;
}

/** `text` with each marked pair, and the instruction after it, swapped for `put(its labels)`. */
function swapMarks(text: string, put: (labels: readonly Label[]) => string): string {
  const spans = markedPairSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let from = 0;
  for (const { start, end } of spans) {
    let at = end;
    while (at < text.length && /\s/.test(text[at] ?? "")) at += 1;
    const said = INSTRUCTIONS.find((line) => text.startsWith(line, at));
    out += text.slice(from, start) + put(labelsIn(text.slice(start, end)));
    from = said === undefined ? end : at + said.length;
  }
  return out + text.slice(from);
}

/**
 * `text` with each marked pair, and the instruction after it, swapped for the stub: the one
 * given, or the one for the labels the block holds. A kept-off line (a call off this PC had it in
 * their place) becomes the stub too, so the conversation never keeps it.
 */
export function withMarksStubbed(text: string, stub?: string): string {
  let out = swapMarks(text, (labels) => stub ?? marksStub(labels));
  for (const [line, labels] of KEPT_OFF_LINES) {
    if (out.includes(line)) out = out.split(line).join(stub ?? marksStub(labels));
  }
  return out;
}

/**
 * `text` as a model off this PC may have it (R64): each marked pair, and the instruction after
 * it, swapped for the kept-off line. An open with no close is cut from there to the end, so even a
 * broken block sends nothing of a mark.
 */
export function withMarksKeptOff(text: string): string {
  const swapped = swapMarks(text, marksKeptOffLine);
  const open = /<marked_pair\b/i.exec(swapped);
  return open === null ? swapped : `${swapped.slice(0, open.index)}${MARKS_KEPT_OFF}`;
}

/** The conversation with every user item's marks stubbed; the same array when none held any. */
export function historyWithMarksStubbed(
  history: ChatHistoryItem[],
  stub?: string,
): ChatHistoryItem[] {
  let changed = false;
  const next = history.map((item): ChatHistoryItem => {
    if (item.type !== "user") return item;
    const text = withMarksStubbed(item.text, stub);
    if (text === item.text) return item;
    changed = true;
    return { ...item, text };
  });
  return changed ? next : history;
}
