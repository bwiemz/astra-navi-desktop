/**
 * Which part of a reply may be said, decided in one place while the reply is still being written.
 *
 * A reply can hold things that are nobody's to hear: reasoning, tool calls and their JSON,
 * `[SYSTEM ...]` blocks, code, and the app's own marks. Whether a stretch is one of them is often
 * only known some characters later, so everything from its first character on is held back until
 * then. What is handed out is settled: nothing that comes later can change it, and it does not
 * depend on where the stream was cut. Cutting it into sentences and clauses comes afterwards.
 *
 * A block that never ends runs to the end of the reply, and so does the beginning of one. What
 * begins inside a block ends before it does: a bracket in a tool call does not close the
 * `[SYSTEM ...]` around it. Only code and JSON hold nothing but themselves.
 */

export const REALTIME_VENUS_TURN_EOS_TOKEN = "<|turn_eos|>" as const;

/** A `[mood:warm]` kind of tag, as written; whether it counts is for the reader to say. */
export interface SpeechHint {
  readonly key: "mood" | "tempo" | "energy";
  readonly value: string;
}

export interface SettledStretch {
  /** The stretch as the model wrote it. Empty for its reasoning, which concerns nobody else. */
  readonly raw: string;
  /** What of it may be said. */
  readonly text: string;
  /** Something was taken out here. */
  readonly dropped: boolean;
  readonly hint?: SpeechHint;
  /** The reply ended here by its own mark: nothing after it counts. */
  readonly over?: true;
}

const CONTROL_WORDS = ["system", "tool_call", "tool", "gbnf", "exec", "mcp10_bypass"] as const;
const CONTROL_BLOCK_RE = /^\[\s*\/?(?:system|tool_call|tool|gbnf|exec|mcp10_bypass)(?![a-z])/i;
/** The app's note of where something came from, which ends where its own bracket closes. */
const PROVENANCE_BLOCK_RE = /^\[\s*(?:owner|household|quoted|external|astra)\s*:/i;
/** "[Tools: ...]", which only counts when it is closed soon. */
const CONTROL_LIKE_RE = /^\[(?:system|tool|gbnf|exec|mcp10_bypass)[^\]]{0,120}\]/i;
/** The beginning of a tag that is not said, and what may stand in one and is read by itself. */
const TAG_START_RE =
  /^\[(?:system|tool|gbnf|exec|mcp10_bypass|\s*[a-z0-9_-]{2,24}\s*:|pause\s|\[\s*[a-z]{0,14}\s*$)/i;
const OTHER_BLOCK_RE =
  /<(?:think|thinking|tool_calls?|function_calls?)[\s:=/>]|<\|turn_eos\|>|```|\{/i;
const MOOD_RE = /^\[\[\s*([a-z]{3,14})\s*\]\]/i;
const HINT_RE = /^\[\s*(mood|tempo|energy)\s*:\s*([a-z0-9._-]{1,20})\s*\]/i;
/** As it is written for a reader that keeps it: with nothing in it that would cut a sentence. */
const HINT_TAG_RE = /\[(mood|tempo|energy):([a-z0-9.-]{1,20})\]/gi;
const DIRECTIVE_RE = /^\[\s*[a-z0-9_-]{2,24}\s*:[^\]]{1,80}\]/i;
const HALF_DIRECTIVE_RE = /^\[\s*[a-z0-9_-]{2,24}\s*:[^\]]{0,80}$/i;
const DELIVERY_RE = /^\[(?:pause\s+\d+(?:ms|s)|sigh|whisper|emphasis|quiet)\]/i;
const VOICE_MARK = "[voice]";
/** The marks the app puts before what it tells the model. */
const APP_MARKS: readonly string[] = [
  "[ship's clock]",
  "[on screen]",
  "[your notes]",
  "[event]",
  VOICE_MARK,
  "[from another device]",
];
/** A model that goes on by itself writes the next turn as the app would: label, mark, words. */
const SPEAKER_LABELS = ["captain", "user", "owner"] as const;
const SPEAKER_LABEL_RE = /^(?:captain|user|owner)\s*:?\s*/;
/** Tags that are private even while their closing bracket is still missing. */
const PRIVATE_TAG_STARTS = [
  "[mood:",
  "[tempo:",
  "[energy:",
  "[pause ",
  "[owner:",
  "[household:",
  "[quoted:",
  "[external:",
  "[astra:",
] as const;
const DELIVERY_TAGS = ["[sigh]", "[whisper]", "[emphasis]", "[quiet]"] as const;
/** No tag above is longer: an opening bracket that has not closed by then is plain text. */
const LONGEST_TAG = 256;

const PRIVATE_ELEMENTS = [
  "think",
  "thinking",
  "tool_call",
  "tool_calls",
  "function_call",
  "function_calls",
] as const;
const ELEMENT_OPEN_RE = /^<(think|thinking|tool_calls?|function_calls?)(?:[\s:=/][^>]*)?>/i;
const ELEMENT_OPENING_RE = /^<(?:think|thinking|tool_calls?|function_calls?)(?:[\s:=/][^>]*)?$/i;
const ELEMENT_CLOSE_RE = /^<\/(?:think|thinking|tool_calls?|function_calls?)\s*>/i;
const ELEMENT_CLOSING_RE = /^<\/(?:think|thinking|tool_calls?|function_calls?)\s*$/i;
const TOKEN_RE = /^<\|[a-z0-9_:-]{1,40}\|>/i;
const TOKEN_START_RE = /^<\|[a-z0-9_:-]{0,40}\|?$/i;
const SYS_OPEN = "<<sys>>";
const SYS_CLOSE = "<</sys>>";
const FENCE = "```";
/** An end that stands farther apart than this is none. */
const LONGEST_END = 64;
const MCP_NAME_RE = /^mcp:[a-z0-9_-]{1,32}\.[a-z0-9_-]{1,48}\b/i;
const MCP_START_RE = /^mcp:[a-z0-9_-]{0,32}(?:\.[a-z0-9_-]{0,48})?$/i;

/**
 * Keys that make a JSON object a tool call wherever they stand in it, without their underscores:
 * text that has been cleaned for speech has lost them.
 */
const TOOL_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "toolcall",
  "toolcalls",
  "toolname",
  "mcptool",
  "function",
  "functioncall",
  "arguments",
  "gbnf",
]);
/** And those that make it one only as its first key: "name" is a key of ordinary data as well. */
const FIRST_TOOL_KEYS: ReadonlySet<string> = new Set(["name"]);

/**
 * So many letters where JSON has no place for a word, and it is prose that only began like JSON.
 * A tool call can hold some as well, where its model forgot to escape a quote.
 */
const LETTERS_OF_PROSE = 80;
/** With fewer, a reply that ends with a sentence is prose; a tool call that broke off does not. */
const SENTENCE_ENDED_RE = /[.!?…。！？]["'”’」』)\]]*\s*$/;

/** Every character something private can begin with; `m` for `mcp:server.tool`. */
const MAY_BEGIN = /[<[{`\n]|\bmcp:|\bm(?:cp?)?$/gi;

const startsOneOf = (options: readonly string[], written: string): boolean =>
  options.some((option) => option.startsWith(written));

/** Reads a JSON object, or a list of them, to its end, a character at a time. */
class JsonReader {
  /** Null while it may still turn out to be anything. */
  verdict: "plain" | "tool" | null = null;
  closed = false;
  /** Where its brackets stand. What it says of itself holds for whatever begins at one of them. */
  readonly brackets: number[] = [];
  /** The brackets still open, outermost first. */
  private readonly open: string[] = [];
  private inString = false;
  private escaped = false;
  private lastString = "";
  /** What must come next for this to be JSON at all, until its first key has been read. */
  private expects: "bracket" | "string" | "colon" | null = "bracket";
  private firstKey = false;
  /** Something stands here already, so that a word can only come after a comma or a colon. */
  private hasValue = false;
  private word: "expected" | "stray" | null = null;
  private strayLetters = 0;

  /** Whether words stood where JSON has no place for any. */
  get hasStrayWords(): boolean {
    return this.strayLetters > 0;
  }

  read(char: string, at: number): void {
    if (this.inString) {
      if (this.escaped) this.escaped = false;
      else if (char === "\\") this.escaped = true;
      else if (char === '"') this.inString = false;
      else if (this.lastString.length < 32) this.lastString += char;
      return;
    }
    if (/\s/.test(char)) {
      this.word = null;
      return;
    }
    if (this.expects !== null && !this.goesOnAsJson(char)) {
      this.verdict = "plain";
      return;
    }
    if (char !== '"' && !"[]{},:".includes(char)) {
      this.readWord(char);
      this.lastString = "";
      return;
    }
    this.word = null;
    if (char === '"') {
      this.inString = true;
      this.hasValue = true;
    } else if (char === "[" || char === "{") {
      // Among stray words it is not known whose bracket this is.
      if (this.verdict === null && !this.hasStrayWords) this.brackets.push(at);
      this.open.push(char);
      this.firstKey = char === "{";
      this.hasValue = false;
    } else if (char === "]" || char === "}") {
      this.close(char === "]" ? "[" : "{");
      this.hasValue = true;
    } else {
      if (char === ":" && this.lastString !== "") this.readKey();
      this.hasValue = false;
    }
    this.lastString = "";
  }

  private readKey(): void {
    const key = this.lastString.toLowerCase().replaceAll("_", "");
    if (TOOL_KEYS.has(key) || (this.firstKey && FIRST_TOOL_KEYS.has(key))) this.verdict = "tool";
    this.firstKey = false;
  }

  private readWord(char: string): void {
    this.word ??= this.hasValue ? "stray" : "expected";
    this.hasValue = true;
    if (this.word === "expected" || !/\p{L}/u.test(char)) return;
    this.strayLetters += 1;
    if (this.strayLetters >= LETTERS_OF_PROSE) this.verdict ??= "plain";
  }

  /** One too many does not end a tool call: a model that miscounts goes on with the next key. */
  private close(opened: "[" | "{"): void {
    this.firstKey = false;
    const from = this.open.lastIndexOf(opened);
    if (from === -1) return;
    this.open.length = from;
    if (from > 0) return;
    this.closed = true;
    this.verdict ??= "plain";
  }

  private goesOnAsJson(char: string): boolean {
    if (this.expects === "bracket") {
      if (char === "{") this.expects = "string";
      return char === "{" || char === "[";
    }
    if (this.expects === "string") {
      this.expects = "colon";
      return char === '"';
    }
    this.expects = null;
    return char === ":";
  }
}

/** What of `stretches` may be said, in one piece. */
export function settledText(stretches: readonly SettledStretch[]): string {
  return stretches.map((stretch) => stretch.text).join("");
}

/** What may be said of a reply that is complete. */
export function sayable(text: string): string {
  const reply = new SettledReply();
  return settledText([...reply.push(text), ...reply.end()]);
}

/** Takes the tags about mood, tempo and energy out of a text whose reader has kept them. */
export function takeHints(text: string): { text: string; hints: SpeechHint[] } {
  const hints: SpeechHint[] = [];
  const rest = text.replace(HINT_TAG_RE, (_tag, key: string, value: string) => {
    hints.push({ key: key.toLowerCase() as SpeechHint["key"], value });
    return " ";
  });
  return { text: rest, hints };
}

/** What she is in the middle of and does not say. */
type Block =
  | { readonly kind: "element"; readonly name: string }
  | { readonly kind: "sys" }
  | { readonly kind: "fence" }
  | { readonly kind: "json"; readonly json: JsonReader }
  /** `[SYSTEM ...]` and its kind, with brackets in it. */
  | { readonly kind: "bracket"; depth: number }
  /** Everything there still is. */
  | { readonly kind: "rest" };

interface Opening {
  readonly take: number;
  readonly as: Block;
}

type Decision =
  | "wait"
  | Opening
  | { readonly take: number; readonly as: "text" }
  | { readonly take: number; readonly as: "tag"; readonly tag: string }
  | { readonly take: number; readonly as: "nothing"; readonly hint?: SpeechHint }
  | { readonly take: number; readonly as: "over" };

const ONE_CHARACTER: Decision = { take: 1, as: "text" };
const A_BRACKET = (): Decision => ({ take: 1, as: { kind: "bracket", depth: 1 } });

const isReasoning = (block: Block): boolean =>
  block.kind === "element" && block.name.startsWith("think");

export interface SettledReplyOptions {
  /**
   * For a reader that knows code blocks and the tags for her delivery (`[sigh]`, `[pause 300ms]`,
   * `[mood:warm]`) by itself: those stay in the text, whole. Nothing else does.
   */
  readonly keepsOwnTags?: boolean;
  /** For a reader of a reply in two languages: its `[VOICE]` is not the app's mark. */
  readonly inTwoLanguages?: boolean;
}

export class SettledReply {
  private readonly keepsOwnTags: boolean;
  private readonly appMarks: readonly string[];
  /** Written and not yet decided. */
  private held = "";
  /** How much of the reply came before `held`. */
  private handedOut = 0;
  /** The blocks that have not ended, outermost first. */
  private readonly inside: Block[] = [];
  /** The JSON `held` begins with, as far as it has been read, while it is undecided. */
  private json: { readonly reader: JsonReader; read: number } | null = null;
  /** Brackets, by their place in the reply, that are known to begin no tool call. */
  private readonly plainBrackets = new Set<number>();
  /** What comes next is the first word of a line: the model may go on with a turn not hers. */
  private lineBegins = false;
  private last = "";
  private isOver = false;

  constructor(options: SettledReplyOptions = {}) {
    this.keepsOwnTags = options.keepsOwnTags === true;
    this.appMarks = options.inTwoLanguages
      ? APP_MARKS.filter((mark) => mark !== VOICE_MARK)
      : APP_MARKS;
  }

  /** Adds what was written next and returns what is settled now, in order. */
  push(written: string): SettledStretch[] {
    if (this.isOver || written === "") return [];
    this.held += written;
    return this.settle(false);
  }

  /** The reply is complete: returns the rest of it. Afterwards a new one may begin. */
  end(): SettledStretch[] {
    const rest = this.isOver ? [] : this.settle(true);
    this.reset();
    return rest;
  }

  reset(): void {
    this.held = "";
    this.handedOut = 0;
    this.inside.length = 0;
    this.json = null;
    this.plainBrackets.clear();
    this.lineBegins = false;
    this.last = "";
    this.isOver = false;
  }

  /** Whether text is held back that may still be handed out. */
  get holdsText(): boolean {
    return this.inside.length === 0 && this.held.trim() !== "";
  }

  private settle(ended: boolean): SettledStretch[] {
    const out: SettledStretch[] = [];
    let at = 0;
    const handOut = (length: number, text: string, more: Partial<SettledStretch> = {}): void => {
      const raw = this.held.slice(0, length);
      this.held = this.held.slice(length);
      at = 0;
      if (raw === "") return;
      this.handedOut += raw.length;
      this.last = raw.slice(-1);
      out.push({ raw, text, dropped: false, ...more });
    };
    while (!this.isOver && this.held !== "") {
      const block = this.inside.at(-1);
      if (block) {
        const { length, next } = this.readInside(block, ended);
        const kept = block.kind === "fence" && this.keepsOwnTags && this.inside.length === 1;
        const text = kept ? this.held.slice(0, length) : "";
        handOut(length, text, isReasoning(block) ? { raw: "" } : {});
        if (next === "wait") break;
        if (next === "over") this.takeTurnOver(handOut);
        else if (next === "close") this.inside.pop();
        else {
          this.inside.push(next.as);
          handOut(next.take, "", isReasoning(next.as) ? { raw: "" } : {});
        }
        continue;
      }
      let decision: Decision | null = null;
      if (this.lineBegins) {
        while (/\s/.test(this.held[at] ?? "")) at += 1;
        if (at === this.held.length) break;
        decision = this.decideLine(this.held.slice(at), ended);
        this.lineBegins = decision === "wait";
      }
      if (decision === null) {
        MAY_BEGIN.lastIndex = at;
        const begin = MAY_BEGIN.exec(this.held);
        at = begin?.index ?? this.held.length;
        if (!begin) break;
        if (begin[0] === "\n") {
          at += 1;
          this.lineBegins = true;
          continue;
        }
        decision = this.decide(this.held.slice(at), at, ended);
      }
      if (decision === "wait") break;
      if (decision.as === "text") {
        at += decision.take;
        this.json = null;
        continue;
      }
      const { take } = decision;
      handOut(at, this.held.slice(0, at));
      if (decision.as === "over") {
        this.takeTurnOver(handOut);
      } else if (decision.as === "tag") {
        handOut(take, decision.tag);
      } else if (decision.as === "nothing") {
        handOut(take, " ", { dropped: true, ...(decision.hint ? { hint: decision.hint } : {}) });
      } else {
        this.inside.push(decision.as);
        if (decision.as.kind === "fence" && this.keepsOwnTags) handOut(take, FENCE);
        else if (isReasoning(decision.as)) handOut(take, "", { raw: "", dropped: true });
        else handOut(take, " ", { dropped: true });
      }
      this.json = null;
    }
    // What is before `at` is settled, what is after it may be the beginning of something.
    if (this.inside.length === 0) handOut(at, this.held.slice(0, at));
    return out;
  }

  private takeTurnOver(
    handOut: (length: number, text: string, more: Partial<SettledStretch>) => void,
  ): void {
    handOut(REALTIME_VENUS_TURN_EOS_TOKEN.length, " ", { over: true });
    this.isOver = true;
    this.held = "";
    this.inside.length = 0;
  }

  /** How much of `held` belongs to the block, and what comes then. */
  private readInside(
    block: Block,
    ended: boolean,
  ): { length: number; next: "wait" | "close" | "over" | Opening } {
    let at = 0;
    while (at < this.held.length) {
      const char = this.held[at] ?? "";
      if (char === "<" && !isReasoning(block)) {
        // Reasoning may speak of the mark; anywhere else it ends the reply.
        const mark = REALTIME_VENUS_TURN_EOS_TOKEN;
        const there = this.held.slice(at, at + mark.length).toLowerCase();
        if (there === mark) return { length: at, next: "over" };
        if (!ended && mark.startsWith(there)) return { length: at, next: "wait" };
      }
      if (block.kind === "json") {
        block.json.read(char, this.handedOut + at);
        at += 1;
        if (block.json.closed) return { length: at, next: "close" };
        continue;
      }
      const found = this.decideInside(block, char, at, ended);
      if (found === "wait") return { length: at, next: "wait" };
      this.json = null;
      if (found === "text") {
        at += 1;
        continue;
      }
      const { take, as } = found;
      if (as === "close") return { length: at + take, next: "close" };
      if (as !== "nothing") return { length: at, next: { take, as } };
      at += take;
    }
    return { length: at, next: ended ? "close" : "wait" };
  }

  /** What stands at `at` in the block: its end, the beginning of another one in it, or neither. */
  private decideInside(
    block: Block,
    char: string,
    at: number,
    ended: boolean,
  ): "text" | "wait" | { readonly take: number; readonly as: "nothing" | "close" | Block } {
    if (block.kind === "bracket" && (char === "[" || char === "]")) {
      block.depth += char === "[" ? 1 : -1;
      return block.depth === 0 ? { take: 1, as: "close" } : "text";
    }
    if (char !== "<" && char !== "`" && char !== "{") return "text";
    const lower = this.held.slice(at, at + LONGEST_END).toLowerCase();
    const mayGoOn = !ended && at + lower.length === this.held.length;
    if (block.kind === "element") {
      const closer = `</${block.name}`;
      const close = new RegExp(`^${closer}\\s*(>?)`).exec(lower);
      if (close?.[1]) return { take: close[0].length, as: "close" };
      if (mayGoOn && (closer.startsWith(lower) || close?.[0] === lower)) return "wait";
      // Of the elements only reasoning has others in it.
      if (isReasoning(block) || !"<think".startsWith(lower.slice(0, 6))) return "text";
    } else if (block.kind === "sys" || block.kind === "fence") {
      const closer = block.kind === "sys" ? SYS_CLOSE : FENCE;
      if (lower.startsWith(closer)) return { take: closer.length, as: "close" };
      if (mayGoOn && closer.startsWith(lower)) return "wait";
      if (block.kind === "fence") return "text";
    } else if (block.kind === "rest") return "text";
    const decision = this.decide(this.held.slice(at), at, ended);
    if (decision === "wait") return "wait";
    if (decision.as === "text" || decision.as === "tag") return "text";
    // The end of the reply has been looked for before.
    return { take: decision.take, as: decision.as === "over" ? "nothing" : decision.as };
  }

  /** What the text beginning with `text`, at `at` in `held`, turns out to be. */
  private decide(text: string, at: number, ended: boolean): Decision {
    switch (text[0]) {
      case "<":
        return this.decideAngle(text, ended);
      case "[":
        return this.decideJson(at, ended) ?? this.decideBracket(text, ended);
      case "{":
        return this.decideJson(at, ended) ?? ONE_CHARACTER;
      case "`":
        if (text.startsWith(FENCE)) return { take: FENCE.length, as: { kind: "fence" } };
        return !ended && FENCE.startsWith(text) ? "wait" : ONE_CHARACTER;
      default:
        return this.decideServerTool(text, at, ended);
    }
  }

  private decideAngle(text: string, ended: boolean): Decision {
    const lower = text.slice(0, 32).toLowerCase();
    const rest: Decision = ended ? { take: text.length, as: "nothing" } : "wait";
    if (lower.startsWith("<|")) {
      const token = TOKEN_RE.exec(text);
      if (token?.[0].toLowerCase() === REALTIME_VENUS_TURN_EOS_TOKEN) {
        return { take: token[0].length, as: "over" };
      }
      if (token) return { take: token[0].length, as: "nothing" };
      return TOKEN_START_RE.test(text) ? rest : ONE_CHARACTER;
    }
    if (lower.startsWith(SYS_OPEN)) return { take: SYS_OPEN.length, as: { kind: "sys" } };
    if (lower.startsWith(SYS_CLOSE)) return { take: SYS_CLOSE.length, as: "nothing" };
    const open = ELEMENT_OPEN_RE.exec(text);
    if (open?.[1]) {
      const take = open[0].length;
      // "<think/>" holds nothing.
      if (open[0].endsWith("/>")) return { take, as: "nothing" };
      return { take, as: { kind: "element", name: open[1].toLowerCase() } };
    }
    const close = ELEMENT_CLOSE_RE.exec(text);
    if (close) return { take: close[0].length, as: "nothing" };
    const mayBecomeOne =
      ELEMENT_OPENING_RE.test(text) ||
      ELEMENT_CLOSING_RE.test(text) ||
      startsOneOf([SYS_OPEN, SYS_CLOSE], lower) ||
      startsOneOf(
        PRIVATE_ELEMENTS.map((name) => `<${name}`),
        lower,
      ) ||
      startsOneOf(
        PRIVATE_ELEMENTS.map((name) => `</${name}`),
        lower,
      );
    return mayBecomeOne ? rest : ONE_CHARACTER;
  }

  /** Null when this is no JSON object, nor a list of them. */
  private decideJson(at: number, ended: boolean): Decision | null {
    if (this.plainBrackets.has(this.handedOut + at)) return null;
    const json = (this.json ??= { reader: new JsonReader(), read: 0 });
    const { reader } = json;
    let over = false;
    while (reader.verdict === null && at + json.read < this.held.length) {
      const from = at + json.read;
      const char = this.held[from] ?? "";
      if (char === "<") {
        const mark = REALTIME_VENUS_TURN_EOS_TOKEN;
        const there = this.held.slice(from, from + mark.length).toLowerCase();
        over = there === mark;
        if (over) break;
        if (!ended && mark.startsWith(there)) return "wait";
      }
      reader.read(char, this.handedOut + from);
      json.read += 1;
    }
    if (reader.verdict === "tool") {
      return { take: json.read, as: reader.closed ? "nothing" : { kind: "json", json: reader } };
    }
    if (reader.verdict === null) {
      if (!over && !ended) return "wait";
      // Half an object at the end of a reply: there is no telling what it was going to be.
      const isProse =
        reader.hasStrayWords && SENTENCE_ENDED_RE.test(this.held.slice(at, at + json.read));
      if (!isProse) return { take: json.read, as: "nothing" };
    }
    for (const bracket of reader.brackets) this.plainBrackets.add(bracket);
    this.json = null;
    return null;
  }

  private decideBracket(all: string, ended: boolean): Decision {
    const text = all.slice(0, LONGEST_TAG);
    const start = text.replace(/^\[\s*\/?/, "[").toLowerCase();
    const mayBeControl = startsOneOf(
      CONTROL_WORDS.map((word) => `[${word}`),
      start,
    );
    if (PROVENANCE_BLOCK_RE.test(text)) return A_BRACKET();
    if (CONTROL_BLOCK_RE.test(text) && (ended || !mayBeControl)) return A_BRACKET();
    const end = text.indexOf("]");
    const other = OTHER_BLOCK_RE.exec(text);
    if (other && (end === -1 || other.index < end)) {
      const before = text.slice(0, other.index);
      return TAG_START_RE.test(before) ? A_BRACKET() : ONE_CHARACTER;
    }
    const closed = end !== -1 && (end + 1 < text.length || !text.startsWith("[["));
    if (!closed && !ended && text.length < LONGEST_TAG) return "wait";
    if (end !== -1) {
      const nothing = (found: RegExpExecArray | null, hint?: SpeechHint): Decision | null =>
        found ? { take: found[0].length, as: "nothing", ...(hint ? { hint } : {}) } : null;
      const controlLike = nothing(CONTROL_LIKE_RE.exec(text));
      if (controlLike) return controlLike;
      const delivery = DELIVERY_RE.exec(text);
      if (delivery) return { take: delivery[0].length, as: this.keepsOwnTags ? "text" : "nothing" };
      const mood = MOOD_RE.exec(text);
      if (mood) return nothing(mood, { key: "mood", value: mood[1] ?? "" }) ?? ONE_CHARACTER;
      const hint = HINT_RE.exec(text);
      if (hint) {
        const key = (hint[1] ?? "").toLowerCase() as SpeechHint["key"];
        const value = (hint[2] ?? "").replaceAll("_", "-");
        if (this.keepsOwnTags) return { take: hint[0].length, as: "tag", tag: `[${key}:${value}]` };
        return nothing(hint, { key, value }) ?? ONE_CHARACTER;
      }
      const mark = this.appMarks.find((each) => text.slice(0, each.length).toLowerCase() === each);
      if (mark) return { take: mark.length, as: "nothing" };
      const directive = nothing(DIRECTIVE_RE.exec(text));
      if (directive) return directive;
    }
    if (closed || text.length >= LONGEST_TAG) return ONE_CHARACTER;
    const halfOpen =
      mayBeControl ||
      /^\[\[\s*[a-z]{0,14}\s*\]?$/i.test(text) ||
      HALF_DIRECTIVE_RE.test(text) ||
      startsOneOf([...PRIVATE_TAG_STARTS, ...this.appMarks, ...DELIVERY_TAGS], start) ||
      PRIVATE_TAG_STARTS.some((tag) => start.startsWith(tag));
    return halfOpen ? { take: text.length, as: "nothing" } : ONE_CHARACTER;
  }

  /**
   * Whether a line goes on with a turn that is not hers: "Captain: [ship's clock] ...". Null when
   * it does not.
   */
  private decideLine(text: string, ended: boolean): Decision | null {
    const line = text.slice(0, 64).toLowerCase();
    const label = SPEAKER_LABEL_RE.exec(line)?.[0] ?? "";
    const after = line.slice(label.length);
    if (this.appMarks.some((mark) => after.startsWith(mark))) {
      return { take: 1, as: { kind: "rest" } };
    }
    const mayBecomeOne =
      startsOneOf(this.appMarks, after) || (label === "" && startsOneOf(SPEAKER_LABELS, line));
    if (!mayBecomeOne) return null;
    if (!ended) return "wait";
    // Only the mark itself is private: a last line that merely says "User" is said.
    return after.startsWith("[") ? { take: text.length, as: "nothing" } : null;
  }

  private decideServerTool(text: string, at: number, ended: boolean): Decision {
    const before = at === 0 ? this.last : (this.held[at - 1] ?? "");
    if (/\w/.test(before)) return ONE_CHARACTER;
    if (!ended && ("mcp:".startsWith(text.toLowerCase()) || MCP_START_RE.test(text))) return "wait";
    const name = MCP_NAME_RE.exec(text);
    if (name) return { take: name[0].length, as: "nothing" };
    return MCP_START_RE.test(text) ? { take: text.length, as: "nothing" } : ONE_CHARACTER;
  }
}
