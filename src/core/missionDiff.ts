import { createHash } from "node:crypto";
import { lineEnding, splitRawLines, stripEol, withUnseenCharactersShown } from "./editableText.ts";

/**
 * The diff a person approves (`src/core/missionDiff.ts`). It must never leave the impression that
 * less changes than does: what does not fit is counted, a change inside a very long line is shown
 * around the change, and characters that hide or reorder text are shown by code.
 */

export interface SurgicalDiffSummary {
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly changedLineNumbers: readonly number[];
  readonly beforeLineCount: number;
  readonly afterLineCount: number;
  readonly unifiedDiff: string;
  readonly untouchedLinesPreserved: boolean;
}

export const MAX_UNIFIED_DIFF_CHARS = 8_000;
const MAX_LINE_CHARS = 300;
const AROUND_CHANGE_CHARS = 60;
/** Above this many lines on either side the changed lines are paired in order instead of matched. */
const MAX_ALIGNED_LINES = 600;

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

type DiffRow = { readonly kind: " " | "-" | "+"; readonly text: string; readonly old: number; readonly now: number };

/** A last line that only gains or loses its line ending has not changed for a reader. */
function sameLine(a: string, b: string): boolean {
  return a === b || ((lineEnding(a) === "" || lineEnding(b) === "") && stripEol(a) === stripEol(b));
}

/** Lines of both texts in order, matched by longest common subsequence where that is affordable. */
function diffRows(before: readonly string[], after: readonly string[]): DiffRow[] {
  let head = 0;
  while (head < before.length && head < after.length && sameLine(before[head] ?? "", after[head] ?? "")) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    sameLine(before[before.length - 1 - tail] ?? "", after[after.length - 1 - tail] ?? "")
  ) {
    tail += 1;
  }
  const rows: DiffRow[] = [];
  const same = (i: number, j: number): void => void rows.push({ kind: " ", text: before[i] ?? "", old: i + 1, now: j + 1 });
  for (let i = Math.max(0, head - 1); i < head; i += 1) same(i, i);
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  const width = b.length + 1;
  const aligned = a.length <= MAX_ALIGNED_LINES && b.length <= MAX_ALIGNED_LINES;
  const lengths = aligned ? new Uint16Array((a.length + 1) * width) : null;
  if (lengths) {
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        lengths[i * width + j] = sameLine(a[i] ?? "", b[j] ?? "")
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0);
      }
    }
  }
  // Where nothing is added or removed, a line stands against the one that had its number.
  const moved = a.filter((line, k) => !sameLine(line, b[k] ?? "")).length;
  const inPlace = a.length === b.length && (!lengths || moved <= a.length - (lengths[0] ?? 0));
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (inPlace) {
      const from = i;
      while (i < a.length && !sameLine(a[i] ?? "", b[i] ?? "")) i += 1;
      for (let k = from; k < i; k += 1) rows.push({ kind: "-", text: a[k] ?? "", old: head + k + 1, now: head + from + 1 });
      for (let k = from; k < i; k += 1) rows.push({ kind: "+", text: b[k] ?? "", old: head + i + 1, now: head + k + 1 });
      if (i < a.length) same(head + i, head + i);
      i += 1;
      j = i;
    } else if (lengths && i < a.length && j < b.length && sameLine(a[i] ?? "", b[j] ?? "")) {
      same(head + i, head + j);
      i += 1;
      j += 1;
    } else if (
      i < a.length &&
      (j >= b.length || (lengths ? (lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0) : i <= j))
    ) {
      rows.push({ kind: "-", text: a[i] ?? "", old: head + i + 1, now: head + j + 1 });
      i += 1;
    } else {
      rows.push({ kind: "+", text: b[j] ?? "", old: head + i + 1, now: head + j + 1 });
      j += 1;
    }
  }
  if (tail > 0) same(before.length - tail, after.length - tail);
  return rows;
}

function cut(text: string, from: number, to: number): string {
  const start = Math.max(0, from);
  const end = Math.min(text.length, to);
  return `${start > 0 ? `(${start} characters) ...` : ""}${text.slice(start, end)}${end < text.length ? `... (${text.length - end} more characters)` : ""}`;
}

/** For each changed line the one it stands against: the n-th removed line goes with the n-th added one. */
function partners(rows: readonly DiffRow[]): Map<number, string> {
  const out = new Map<number, string>();
  for (let first = 0; first < rows.length; first += 1) {
    if (rows[first]?.kind === " ") continue;
    const removed: number[] = [];
    const added: number[] = [];
    let i = first;
    for (; i < rows.length && rows[i]?.kind !== " "; i += 1) (rows[i]?.kind === "-" ? removed : added).push(i);
    removed.forEach((r, n) => {
      const a = added[n];
      if (a === undefined) return;
      out.set(r, stripEol(rows[a]?.text ?? ""));
      out.set(a, stripEol(rows[r]?.text ?? ""));
    });
    first = i;
  }
  return out;
}

function shown(row: DiffRow, other: string | undefined): string {
  const body = stripEol(row.text);
  if (row.kind === " ") return body.length > MAX_LINE_CHARS ? cut(body, 0, MAX_LINE_CHARS) : body;
  if (other === body) return `${body}${withUnseenCharactersShown(lineEnding(row.text)).replace("\n", "")}`;
  if (body.length <= MAX_LINE_CHARS) return body;
  if (other === undefined) return cut(body, 0, MAX_LINE_CHARS);
  let head = 0;
  while (head < body.length && head < other.length && body[head] === other[head]) head += 1;
  let tail = 0;
  while (tail < body.length - head && tail < other.length - head && body[body.length - 1 - tail] === other[other.length - 1 - tail]) tail += 1;
  const changedEnd = body.length - tail;
  return cut(body, head - AROUND_CHANGE_CHARS, Math.min(changedEnd + AROUND_CHANGE_CHARS, head + MAX_LINE_CHARS));
}

/**
 * Hashes, 1-based numbers of the changed lines, and a unified diff between `before` (null for a
 * new file) and `after`, bounded in size.
 */
export function computeSurgicalDiffSummary(
  before: string | null,
  after: string,
  relativePath: string,
): SurgicalDiffSummary {
  const beforeLines = before === null ? [] : splitRawLines(before);
  const afterLines = splitRawLines(after);
  const rows = diffRows(beforeLines, afterLines);
  const changedLineNumbers = [
    ...new Set(rows.filter((r) => r.kind !== " ").map((r) => (r.kind === "+" ? r.now : r.old))),
  ].sort((x, y) => x - y);

  const name = withUnseenCharactersShown(relativePath);
  const parts = [`--- a/${name}`, `+++ b/${name}`];
  if (changedLineNumbers.length === 0) {
    parts.push(before === null || before === after ? "(no changes)" : "(only the line ending at the end of the file changes)");
    if (before === null) parts[2] = "(an empty file)";
  }
  const keep = rows.map((_, i) => [i - 1, i, i + 1].some((k) => rows[k] !== undefined && rows[k]?.kind !== " "));
  const against = partners(rows);
  let size = 0;
  let left = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || !keep[i]) continue;
    if (left > 0) {
      if (row.kind !== " ") left += 1;
      continue;
    }
    if (i === 0 || !keep[i - 1]) {
      let end = i;
      while (end < rows.length && keep[end]) end += 1;
      const hunk = rows.slice(i, end);
      const olds = hunk.filter((r) => r.kind !== "+").length;
      const news = hunk.filter((r) => r.kind !== "-").length;
      parts.push(`@@ -${before === null ? 0 : row.old},${olds} +${row.now},${news} @@`);
    }
    const line = `${row.kind}${withUnseenCharactersShown(shown(row, against.get(i)))}`;
    size += line.length + 1;
    if (size > MAX_UNIFIED_DIFF_CHARS) {
      left = row.kind === " " ? 0 : 1;
      if (left === 0) size -= line.length + 1;
      continue;
    }
    parts.push(line);
  }
  if (left > 0) parts.push(`... (diff truncated: ${left} more changed line${left === 1 ? "" : "s"} not shown)`);

  return {
    beforeSha256: before === null ? null : sha256Text(before),
    afterSha256: sha256Text(after),
    changedLineNumbers,
    beforeLineCount: beforeLines.length,
    afterLineCount: afterLines.length,
    unifiedDiff: parts.join("\n"),
    untouchedLinesPreserved: true,
  };
}
