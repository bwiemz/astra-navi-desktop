/**
 * "Copy, then mark" (these-two spec, G40 c): when she cannot read his selection directly he copies
 * it and presses the key again. She takes the clipboard's current item only if it changed since the
 * first press and the second press came within the window. The first press keeps a hash and a time,
 * never the text; nothing here logs, since the clipboard is his.
 */
import { createHash } from "node:crypto";
import { run, type DesktopRunner } from "../desktop.ts";
import { withoutSecrets } from "../secrets.ts";

export interface ClipboardSource {
  readCurrent(): Promise<string | null>;
}

export type ClipboardRefusal =
  "no-snapshot" | "unchanged" | "too-late" | "password-like" | "empty" | "unavailable";

const DEFAULT_WINDOW_MS = 30_000;
const MIN_PASSWORD_LENGTH = 16;

/** sha256 hex; the Electron side uses this too so both hash alike. */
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

  /** Keeps a hash and the time. `givenHash` comes from the desktop side on win32/darwin. */
  async snapshot(givenHash?: string): Promise<void> {
    this.snap = null;
    const generation = this.generation;
    let hash: string | null = givenHash ?? null;
    if (givenHash === undefined) {
      const text = await this.source.readCurrent();
      hash = text === null ? null : hashClipboardText(text);
    }
    if (generation !== this.generation) return; // cleared while reading
    this.snap = { hash, at: this.now() };
  }

  pending(): boolean {
    return this.snap !== null;
  }

  /** The snapshot is cleared on every path. */
  async take(givenText?: string): Promise<{ text: string } | { refused: ClipboardRefusal }> {
    const snap = this.snap;
    this.snap = null;
    if (snap === null) return { refused: "no-snapshot" };
    if (this.now() - snap.at > this.windowMs) return { refused: "too-late" };
    if (snap.hash === null) return { refused: "unavailable" };
    const text = givenText ?? (await this.source.readCurrent());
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
