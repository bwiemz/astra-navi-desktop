/**
 * "Copy, then mark" (these-two spec, G40 c): when she cannot read his selection directly he copies
 * it and presses the key again. She takes the clipboard's current item only if it changed since the
 * first press and the second press came within the window. The first press keeps a hash and a time,
 * never the text; nothing here logs, since the clipboard is his.
 */
import { createHash } from "node:crypto";
import { run, type DesktopRunner } from "../desktop.ts";
import { withoutSecrets } from "../secrets.ts";

/** What a press wants of the clipboard: its hash at the first press, its text at the second. */
export type ClipboardWant = "hash" | "text";

export interface ClipboardSource {
  /** The current item's text, or null when it cannot be read (unproven, never ""). */
  readCurrent(want: ClipboardWant): Promise<string | null>;
}

export type ClipboardRefusal =
  "no-snapshot" | "unchanged" | "too-late" | "password-like" | "empty" | "unavailable";

const DEFAULT_WINDOW_MS = 30_000;
const MIN_PASSWORD_LENGTH = 16;

/**
 * At most this much of a desktop's clipboard (win32/darwin) is hashed or taken: far more than a
 * mark keeps, and well under the daemon link's 1 MiB frame. Both presses cut it alike, so a copy
 * that differs only past the cut is "unchanged".
 */
export const HANDED_CLIPBOARD_MAX = 100_000;

/** sha256 hex. */
export function hashClipboardText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The current Klipper item only: no history, no other clipboard tool; any failure is `null`. */
export function klipperCurrentItem(runner: DesktopRunner = run): ClipboardSource {
  return {
    async readCurrent() {
      try {
        const raw = await runner("busctl", [
          "--user",
          "--json=short",
          "call",
          "org.kde.klipper",
          "/klipper",
          "org.kde.klipper.klipper",
          "getClipboardContents",
        ]);
        const data = (JSON.parse(raw) as { data?: unknown }).data;
        return Array.isArray(data) && typeof data[0] === "string" ? data[0] : null;
      } catch {
        return null; // no fallback tool: a clipboard we cannot prove fresh is not taken
      }
    },
  };
}

/** Scripts written without spaces: a token holding any of them is prose, never a password (R47). */
const SPACELESS_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** One token with no whitespace, long, and mixing at least three of lower, upper, digit, symbol. */
export function looksLikePassword(text: string): boolean {
  if (SPACELESS_SCRIPT.test(text)) return false;
  if (text.length < MIN_PASSWORD_LENGTH || /\s/.test(text)) return false;
  const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{L}\p{N}\s]/u].filter((re) =>
    re.test(text),
  );
  return classes.length >= 3;
}

interface Snapshot {
  hash: string | null; // null: the source was unavailable at the first press
  at: number;
}

export class ClipboardMark {
  private readonly source: ClipboardSource;
  private readonly now: () => number;
  private readonly windowMs: number;
  private snap: Snapshot | null = null;
  /** Bumped by `clear()`, so a snapshot still reading when it is cleared (a lock) keeps nothing. */
  private generation = 0;

  constructor(deps: { source: ClipboardSource; now?: () => number; windowMs?: number }) {
    this.source = deps.source;
    this.now = deps.now ?? Date.now;
    this.windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  }

  /** Keeps a hash and the time. */
  async snapshot(): Promise<void> {
    this.snap = null;
    const generation = this.generation;
    const text = await this.source.readCurrent("hash");
    if (generation !== this.generation) return; // cleared while reading
    this.snap = { hash: text === null ? null : hashClipboardText(text), at: this.now() };
  }

  pending(): boolean {
    return this.snap !== null;
  }

  /** The snapshot is cleared on every path. */
  async take(): Promise<{ text: string } | { refused: ClipboardRefusal }> {
    const snap = this.snap;
    this.snap = null;
    if (snap === null) return { refused: "no-snapshot" };
    if (this.now() - snap.at > this.windowMs) return { refused: "too-late" };
    if (snap.hash === null) return { refused: "unavailable" };
    const text = await this.source.readCurrent("text");
    if (text === null) return { refused: "unavailable" };
    if (text.trim() === "") return { refused: "empty" };
    if (hashClipboardText(text) === snap.hash) return { refused: "unchanged" };
    if (looksLikePassword(text.trim())) return { refused: "password-like" };
    return { text: withoutSecrets(text) };
  }

  clear(): void {
    this.generation += 1;
    this.snap = null;
  }
}
