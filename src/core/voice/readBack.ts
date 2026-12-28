import type { LanguageCode } from "../languages.ts";
import { readExactly, spokenLocation, splitCodeBlocks } from "./speechText.ts";

export type ReadBackWant = "error" | "command" | "any";

const ERROR_NOUNS = new Set(["error", "message", "line", "output"]);
const COMMAND_NOUNS = new Set(["command", "code", "path"]);

const NOUN_ASK_RE =
  /^(?:(?:can|could|would) you )?(?:please )?read (?:me )?(?:out )?(?:the |that |this |it )?(?:exact )?(\w+)(?: out)?(?: exactly)?(?: please)?$/;
const ANY_ASKS = new Set(["read it out", "read it out exactly", "what does it say exactly"]);

// Japanese and Chinese asks are matched with every space and mark taken out, as both are written
// without spaces. A noun may be left out only where the words still say "aloud" or "exactly"
// ("そのまま読んで", "读出来"): a bare "読んで" or "读一下" goes to the model, as "read it" does.
const JA_ASK_RE =
  /^(?:(?:その|この)?(エラー(?:メッセージ|文|内容)?|メッセージ|出力|コマンド|コード|パス)を?)?(そのまま|正確に|一字一句)?(読み上げて|読みあげて|よみあげて|読んで|よんで)(?:ください|下さい|くれる|くれない|くれますか|もらえる|もらえない|もらえますか)?$/u;
const JA_ERROR_RE = /^(?:エラー|メッセージ|出力)/u;
const JA_ALOUD_RE = /(?:上げ|あげ)/u;
// Simplified and traditional alike: the recogniser writes either.
const ZH_PLEASE = "(?:请|請)?你?(?:帮我|幫我|给我|給我)?";
const ZH_THE = "(?:那个|这个|那個|這個)?";
const ZH_NOUN =
  "([错錯][误誤](?:信息|訊息|消息)?|[报報][错錯](?:信息|訊息)?|[输輸]出|命令|指令|代[码碼]|路[径徑])";
const ZH_EXACT = "(?:原[样樣]地?|一字不差地?|逐字|[准準][确確]地?)";
const ZH_READ = "[读讀念唸]";
const ZH_ASK_RES = [
  // "把错误原样读出来": the noun first.
  new RegExp(
    `^${ZH_PLEASE}把${ZH_THE}${ZH_NOUN}${ZH_EXACT}?(?:给我|給我)?${ZH_READ}(?:一下|一遍|出来|出來)?吧?$`,
    "u",
  ),
  // "读一下错误": the reading first.
  new RegExp(`^${ZH_PLEASE}${ZH_EXACT}?${ZH_READ}(?:一下|一遍)?${ZH_THE}${ZH_NOUN}吧?$`, "u"),
];
const ZH_ANY_RE = new RegExp(
  `^${ZH_PLEASE}(?:${ZH_EXACT}${ZH_READ}(?:一下|一遍|出来|出來)?|${ZH_READ}(?:出来|出來))吧?$`,
  "u",
);
const ZH_ERROR_RE = /^[错錯报報输輸]/u;

/** The Japanese or Chinese ask in `said` (spaces and marks already out), or null. */
function cjkAsk(said: string): ReadBackWant | null {
  const ja = JA_ASK_RE.exec(said);
  if (ja) {
    const [, noun, exact, verb = ""] = ja;
    if (noun !== undefined) return JA_ERROR_RE.test(noun) ? "error" : "command";
    return exact !== undefined || JA_ALOUD_RE.test(verb) ? "any" : null;
  }
  for (const re of ZH_ASK_RES) {
    const noun = re.exec(said)?.[1];
    if (noun !== undefined) return ZH_ERROR_RE.test(noun) ? "error" : "command";
  }
  return ZH_ANY_RE.test(said) ? "any" : null;
}

/** His whole utterance (after `ownerWordsOf`) asking for the exact detail, or null. */
export function readBackAsk(said: string): ReadBackWant | null {
  const plain = said
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (ANY_ASKS.has(plain)) return "any";
  const noun = NOUN_ASK_RE.exec(plain)?.[1];
  if (noun !== undefined) {
    if (ERROR_NOUNS.has(noun)) return "error";
    if (COMMAND_NOUNS.has(noun)) return "command";
    return null;
  }
  return cjkAsk(said.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, ""));
}

/** The part of a detail item the reader needs (structurally a subset of 8B-3b's DetailItem). */
export interface ReadBackItem {
  file?: string;
  line?: number;
  text: string;
  /** An error that has since passed (C1's green-again card): not held, so never read back. */
  resolved?: true;
}

/** How many more there are, in her language. It never says where they are written (H1). */
function moreWrittenDown(count: number, language: LanguageCode): string {
  if (language === "ja") return `あと${count}件、書いてあるよ。`;
  if (language === "zh") return `还有${count}条也写出来了。`;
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

  /** The reply was forgotten or erased: there is nothing to read again. */
  forget(): void {
    this.beginReply(null);
    this.began = false;
  }

  noteText(delta: string): void {
    if (this.began) this.text += delta;
  }

  /**
   * Accepted only for the latest reply, while it streams or after it ended. A resolved item is
   * left out: a card of only those binds nothing, so the ask goes to the model as with no card.
   */
  noteDetail(reply: string, items: readonly ReadBackItem[], more: number): void {
    if (!this.began || this.latest === null || reply !== this.latest) return;
    this.items = items.filter((item) => item.resolved !== true);
    this.more = more;
  }

  endReply(): void {
    if (this.began && this.endedAt === null) this.endedAt = this.now();
  }

  /**
   * What to say, or null when nothing is bound (then the model answers). The count of what is
   * left is said in `language`, hers.
   */
  lineFor(want: ReadBackWant, language: LanguageCode = "en"): string | null {
    if (this.endedAt === null || this.now() - this.endedAt > this.windowMs) return null;
    const withCount = (line: string, remaining: number): string =>
      remaining > 0 ? `${line} ${moreWrittenDown(remaining, language)}` : line;
    const { blocks } = splitCodeBlocks(this.text);
    const fromCard = (): string | null => {
      const [first, ...rest] = this.items;
      // A card of only a count: the count on its own.
      if (first === undefined) return this.more > 0 ? moreWrittenDown(this.more, language) : null;
      const said = readExactly(first.text);
      // The location too, so a name like "My_Inventory.cpp" is said as its words.
      const line =
        first.file === undefined
          ? said
          : `${readExactly(spokenLocation(first.file, first.line))}. ${said}`;
      return withCount(line, rest.length + this.more);
    };
    const fromBlock = (): string | null => {
      const [first, ...rest] = blocks;
      if (first === undefined) return null;
      return withCount(readExactly(first), rest.length);
    };
    return want === "command" ? (fromBlock() ?? fromCard()) : (fromCard() ?? fromBlock());
  }
}
