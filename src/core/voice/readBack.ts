import { readExactly, spokenLocation, splitCodeBlocks } from "./speechText.ts";

export type ReadBackWant = "error" | "command" | "any";

const ERROR_NOUNS = new Set(["error", "message", "line", "output"]);
const COMMAND_NOUNS = new Set(["command", "code", "path"]);

const NOUN_ASK_RE =
  /^(?:(?:can|could|would) you )?(?:please )?read (?:me )?(?:out )?(?:the |that |this |it )?(?:exact )?(\w+)(?: out)?(?: exactly)?(?: please)?$/;
const ANY_ASKS = new Set(["read it out", "read it out exactly", "what does it say exactly"]);

/** His whole utterance (after `ownerWordsOf`) asking for the exact detail, or null. */
export function readBackAsk(said: string): ReadBackWant | null {
  const plain = said
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (ANY_ASKS.has(plain)) return "any";
  const noun = NOUN_ASK_RE.exec(plain)?.[1];
  if (noun === undefined) return null;
  if (ERROR_NOUNS.has(noun)) return "error";
  if (COMMAND_NOUNS.has(noun)) return "command";
  return null;
}

/** The part of a detail item the reader needs (structurally a subset of 8B-3b's DetailItem). */
export interface ReadBackItem {
  file?: string;
  line?: number;
  text: string;
}

function moreWrittenDown(count: number): string {
  return count === 1 ? "There is 1 more written down." : `There are ${count} more written down.`;
}

/** Remembers the latest reply's blocks and detail items, and what to say for "read me the exact …". */
export class ReadBackMemory {
  private readonly now: () => number;
  private readonly windowMs: number;
  private latest: string | null = null;
  private began = false;
  private text = "";
  private items: readonly ReadBackItem[] = [];
  private more = 0;
  private endedAt: number | null = null;

  constructor(options: { now?: () => number; windowMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.windowMs = options.windowMs ?? 120_000;
  }

  /** A new reply unbinds everything from the previous one at once. */
  beginReply(reply: string | null): void {
    this.latest = reply;
    this.began = true;
    this.text = "";
    this.items = [];
    this.more = 0;
    this.endedAt = null;
  }

  noteText(delta: string): void {
    if (this.began) this.text += delta;
  }

  /** Accepted only for the latest reply, while it streams or after it ended. */
  noteDetail(reply: string, items: readonly ReadBackItem[], more: number): void {
    if (!this.began || this.latest === null || reply !== this.latest) return;
    this.items = items;
    this.more = more;
  }

  endReply(): void {
    if (this.began && this.endedAt === null) this.endedAt = this.now();
  }

  /** What to say, or null when nothing is bound (then the model answers). */
  lineFor(want: ReadBackWant): string | null {
    if (this.endedAt === null || this.now() - this.endedAt > this.windowMs) return null;
    const { blocks } = splitCodeBlocks(this.text);
    const fromCard = (): string | null => {
      const [first, ...rest] = this.items;
      if (first === undefined) return null;
      const said = readExactly(first.text);
      const line =
        first.file === undefined ? said : `${spokenLocation(first.file, first.line)}. ${said}`;
      return this.withCount(line, rest.length + this.more);
    };
    const fromBlock = (): string | null => {
      const [first, ...rest] = blocks;
      if (first === undefined) return null;
      return this.withCount(readExactly(first), rest.length);
    };
    return want === "command" ? (fromBlock() ?? fromCard()) : (fromCard() ?? fromBlock());
  }

  private withCount(line: string, remaining: number): string {
    return remaining > 0 ? `${line} ${moreWrittenDown(remaining)}` : line;
  }
}
