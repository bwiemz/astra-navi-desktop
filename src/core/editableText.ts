/**
 * Text files as an edit sees them (`src/core/editableText.ts`): decoding that refuses what it
 * cannot give back byte for byte, lines with their endings, and text made safe to show on a card.
 */

export type DecodedTextFile =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

/** Larger files are not opened: a mission step reads the whole file, twice, on the daemon's thread. */
export const MAX_EDITABLE_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Decodes UTF-8 strictly. Anything else (Latin-1, UTF-16, a binary) is refused: a lenient read
 * turns each unknown byte into U+FFFD, and saving would then damage lines nobody asked to change.
 */
export function decodeTextFile(bytes: Uint8Array, name: string): DecodedTextFile {
  if (bytes.byteLength > MAX_EDITABLE_FILE_BYTES) {
    return { ok: false, error: `"${name}" is larger than ${MAX_EDITABLE_FILE_BYTES / 1024 / 1024} MB, so I left it alone.` };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      error: `"${name}" is not UTF-8 text (it may be Latin-1, UTF-16 or a binary file). Changing it could damage it, so I left it alone.`,
    };
  }
  if (text.includes("\0")) {
    return { ok: false, error: `"${name}" looks like a binary file, so I left it alone.` };
  }
  return { ok: true, text };
}

/**
 * Lines with their endings, so that joining them gives the text back exactly. A line ends at
 * "\n" (with any "\r" before it); a carriage return elsewhere is part of the line, as in a log
 * that redraws its progress. Only a file without a single "\n" uses "\r" as its line ending.
 */
export function splitRawLines(text: string): string[] {
  if (text.includes("\n")) return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  if (text.includes("\r")) return text.match(/[^\r]*\r|[^\r]+/g) ?? [];
  return text ? [text] : [];
}

/** The line ending of one raw line, "" on a last line without one. */
export function lineEnding(rawLine: string): string {
  let start = rawLine.length;
  if (rawLine.endsWith("\n")) {
    start -= 1;
    while (start > 0 && rawLine[start - 1] === "\r") start -= 1;
  } else if (rawLine.endsWith("\r")) {
    start -= 1;
  }
  return rawLine.slice(start);
}

export function stripEol(rawLine: string): string {
  return rawLine.slice(0, rawLine.length - lineEnding(rawLine).length);
}

/** Offsets at which each raw line starts, for turning an offset into a line number. */
export function lineStartOffsets(text: string): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const line of splitRawLines(text)) {
    starts.push(at);
    at += line.length;
  }
  return starts;
}

/** 1-based number of the line that holds `offset`. */
export function lineNumberAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/**
 * Characters that hide or reorder what surrounds them (controls, bidirectional marks,
 * zero-width ones). A card shows them by code, so that the text approved is the text written.
 * U+200C and U+200D stay: scripts and emoji need them.
 */
// eslint-disable-next-line no-control-regex -- the control characters are what is looked for
const UNSEEN_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

export function withUnseenCharactersShown(text: string): string {
  return text.replace(
    UNSEEN_CHARACTERS,
    (ch) => `<U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}
