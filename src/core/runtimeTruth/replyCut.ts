import type { CodePlace } from "./types.ts";

/** A piece of a text, from `start` up to `end`. */
interface Piece {
  readonly start: number;
  readonly end: number;
}

/** A block between two rows of ``` or ~~~, both of them included. */
interface CodeBlock extends Piece {
  /** The rows inside it. */
  readonly inside: Piece;
  readonly fence: string;
  readonly isClosed: boolean;
  readonly place: CodePlace;
}

/** What stands before the words of a line: bullets, numbers, headings, quote marks, a box to tick. */
const MARKER_RE = /^[ \t]*(?:(?:[-*+•]|\d{1,3}[.)]|#{1,6}|>)(?:[ \t]+|$))*(?:\[[ xX]\][ \t]+)?/;
const FENCE_RE = /^(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
/** Blocks that hold words, commands or what a program printed, which may say what was done. */
const NO_PROGRAM_RE =
  /^(?:|text|txt|plain(?:text)?|none|console|output|log|bash|sh|shell(?:-?session)?|zsh|fish|terminal|powershell|ps1?|cmd|bat|md|markdown)$/i;

function linesOf(text: string): Piece[] {
  const lines: Piece[] = [];
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline + 1;
    lines.push({ start, end });
    start = end;
  }
  return lines;
}

/** The blocks of code in `text`; `open` is one that began before it. */
function codeBlocks(text: string, open: CodeBlock | null): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let at = open && { start: 0, inside: 0, fence: open.fence, place: open.place };
  for (const line of linesOf(text)) {
    const words = text.slice(line.start, line.end).trimEnd();
    const fence = FENCE_RE.exec(words.slice(MARKER_RE.exec(words)?.[0].length ?? 0));
    if (!fence) continue;
    const [, row = "", language = ""] = fence;
    if (at === null) {
      at = { start: line.start, inside: line.end, fence: row, place: NO_PROGRAM_RE.test(language) ? "printed" : "program" };
    } else if (language === "" && row.startsWith(at.fence)) {
      const { start, inside, fence: opened, place } = at;
      blocks.push({ start, end: line.end, inside: { start: inside, end: line.start }, fence: opened, isClosed: true, place });
      at = null;
    }
  }
  if (at !== null) {
    const { start, inside, fence, place } = at;
    blocks.push({ start, end: text.length, inside: { start: inside, end: text.length }, fence, isClosed: false, place });
  }
  return blocks;
}

/** The block that is still open where `text` ends. */
function openAtTheEnd(text: string): CodeBlock | null {
  const last = codeBlocks(text, null).at(-1);
  return last === undefined || last.isClosed ? null : last;
}

/**
 * Tells for each place of `text`, asked for in order, what kind of block it is in. `shownBefore` is
 * what he saw of the same reply already, as a block may have begun there.
 */
export function codePlaces(text: string, shownBefore = ""): (at: number) => CodePlace | undefined {
  const blocks = codeBlocks(text, openAtTheEnd(shownBefore));
  let next = 0;
  return (at) => {
    while (next < blocks.length && at >= (blocks[next]?.end ?? 0)) next += 1;
    const block = blocks[next];
    return block !== undefined && at >= block.inside.start && at < block.inside.end ? block.place : undefined;
  };
}

/** A line without `cuts`, which lie in it and in order. "" when no word of it is left. */
function lineWithout(line: string, cuts: readonly Piece[]): string {
  const marker = MARKER_RE.exec(line)?.[0] ?? "";
  let left = "";
  let at = marker.length;
  for (const cut of cuts) {
    left = `${left.trimEnd()} ${line.slice(at, Math.max(at, cut.start)).trim()}`;
    at = Math.max(at, cut.end);
  }
  left = `${left.trimEnd()} ${line.slice(at).trim()}`.trim();
  return /[\p{L}\p{N}]/u.test(left) ? `${marker}${left}${line.endsWith("\n") ? "\n" : ""}` : "";
}

/**
 * `reply` without `spans`, and everything else as it was written: its lines, lists and code. A list
 * item that loses all its words goes with its bullet. Nothing is cut out of the middle of a block of
 * code: the block goes as a whole.
 */
export function replyWithout(reply: string, spans: readonly Piece[], shownBefore = ""): string {
  const open = openAtTheEnd(shownBefore);
  const blocks = codeBlocks(reply, open);
  const cuts = [...spans].sort((a, b) => a.start - b.start);
  let kept = "";
  let nextBlock = 0;
  let nextCut = 0;
  let isGap = false;
  let endsEmpty = true;
  const lines = linesOf(reply);
  for (let i = 0; i < lines.length; i += 1) {
    const { start, end } = lines[i] as Piece;
    const block = blocks[nextBlock];
    if (block !== undefined && start >= block.start) {
      while ((lines[i + 1]?.end ?? Number.POSITIVE_INFINITY) <= block.end) i += 1;
      nextBlock += 1;
      let isCut = false;
      for (; (cuts[nextCut]?.start ?? Number.POSITIVE_INFINITY) < block.end; nextCut += 1) isCut = true;
      // Of a block he sees the beginning of already, the end has to come.
      if (!isCut) kept += reply.slice(block.start, block.end);
      else if (open !== null && block.start === 0) kept += block.isClosed ? reply.slice(block.inside.end, block.end) : `${block.fence}\n`;
      isGap = isCut;
      endsEmpty &&= isCut;
      continue;
    }
    const here: Piece[] = [];
    for (; (cuts[nextCut]?.start ?? Number.POSITIVE_INFINITY) < end; nextCut += 1) {
      const cut = cuts[nextCut] as Piece;
      here.push({ start: cut.start - start, end: cut.end - start });
    }
    const line = reply.slice(start, end);
    const left = here.length === 0 ? line : lineWithout(line, here);
    if (left === "") {
      isGap = true;
      continue;
    }
    // Where something went there is one empty line left, and not the two around it.
    const isEmpty = left.trim() === "";
    if (isGap && isEmpty && endsEmpty) continue;
    isGap = false;
    endsEmpty = isEmpty;
    kept += left;
  }
  return /[\p{L}\p{N}]/u.test(kept) || kept.includes("```") || kept.includes("~~~") ? kept.trimEnd() : "";
}

/** `note` after what is left of her reply: in the same line, or on its own where that has several. */
export function withNote(kept: string, note: string, shownBefore = ""): string {
  if (kept.trim() === "") return note;
  const open = openAtTheEnd(`${shownBefore}${shownBefore === "" || shownBefore.endsWith("\n") ? "" : "\n"}${kept}`);
  if (open !== null) return `${kept}\n${open.fence}\n\n${note}`;
  const isOneLine = !kept.includes("\n") && MARKER_RE.exec(kept)?.[0].trim() === "" && !FENCE_RE.test(kept);
  return isOneLine ? `${kept} ${note}` : `${kept}\n\n${note}`;
}

/**
 * `said`, which was `written` before it was checked and put in form, as it goes on after what he sees.
 * The blank before it is gone by then: "I'll look it up.The internet is …".
 */
export function goingOnAfter(shown: string, written: string, said: string, hasRunATool: boolean): string {
  if (shown === "" || said === "" || /\s$/.test(shown) || /^\s/.test(said)) return said;
  const blank = /^\s+/.exec(written)?.[0] ?? "";
  return `${blank === "" && hasRunATool ? "\n\n" : blank}${said}`;
}
