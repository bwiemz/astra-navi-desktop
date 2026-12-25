/**
 * Which part of a reply may be said, decided in one place while the reply is still being written.
 *
 * A reply can hold things that are nobody's to hear: reasoning, tool calls and their JSON,
 * `[SYSTEM ...]` blocks, code, and the app's own marks. Whether a stretch is one of them is often
 * only known some characters later, so everything from its first character on is held back until
 * then. What is handed out is settled: nothing that comes later can change it, and it does not
 * depend on where the stream was cut. Cutting it into sentences and clauses comes afterwards.
 *
 * A block that never ends runs to the end of the reply, and so does the beginning of one.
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
/** "[Tools: ...]", which only counts when it is closed soon. */
const CONTROL_LIKE_RE = /^\[(?:system|tool|gbnf|exec|mcp10_bypass)[^\]]{0,120}\]/i;
const MOOD_RE = /^\[\[\s*([a-z]{3,14})\s*\]\]/i;
const HINT_RE = /^\[\s*(mood|tempo|energy)\s*:\s*([a-z0-9._-]{1,20})\s*\]/i;
const DIRECTIVE_RE = /^\[\s*[a-z0-9_-]{2,24}\s*:[^\]]{1,80}\]/i;
const DELIVERY_RE = /^\[(?:pause\s+\d+(?:ms|s)|sigh|whisper|emphasis|quiet)\]/i;
/** The marks the app puts before what it tells the model. */
const APP_MARKS = [
  "[ship's clock]",
  "[on screen]",
  "[your notes]",
  "[event]",
  "[voice]",
  "[from another device]",
] as const;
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
const ELEMENT_OPEN_RE =
  /^<(think|thinking|tool_calls?|function_calls?)(?:\/?>|(?![\w/])[^>]*>|\/[^>]*>)/i;
const ELEMENT_OPENING_RE = /^<(?:think|thinking|tool_calls?|function_calls?)(?!\w)[^>]*$/i;
const ELEMENT_CLOSE_RE = /^<\/(?:think|thinking|tool_calls?|function_calls?)\s*>/i;
const ELEMENT_CLOSING_RE = /^<\/(?:think|thinking|tool_calls?|function_calls?)\s*$/i;
const TOKEN_RE = /^<\|[a-z0-9_:-]{1,40}\|>/i;
const TOKEN_START_RE = /^<\|[a-z0-9_:-]{0,40}\|?$/i;
const SYS_OPEN = "<<sys>>";
const SYS_CLOSE = "<</sys>>";
const FENCE = "```";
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

/** Every character something private can begin with; `m` for `mcp:server.tool`. */
const MAY_BEGIN = /[<[{`\n]|\bmcp:|\bm(?:cp?)?$/gi;

const startsOneOf = (options: readonly string[], written: string): boolean =>
  options.some((option) => option.startsWith(written));

/** How many characters at the end of `text` may be the beginning of `closer`. */
function beginningAtEnd(text: string, closer: string): number {
  for (let length = Math.min(closer.length - 1, text.length); length > 0; length -= 1) {
    if (closer.startsWith(text.slice(-length).toLowerCase())) return length;
  }
  return 0;
}

/** Reads brackets to the one that closes them all, a stretch at a time. */
class Nest {
  /** Null while it may still turn out to be anything. */
  verdict: "plain" | "tool" | null = null;
  closed = false;
  private readonly json: boolean;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private lastString = "";
  /** What must come next for this to be JSON at all, until its first key has been read. */
  private expects: "bracket" | "string" | "colon" | null;
  private firstKey = false;

  constructor(json: boolean) {
    this.json = json;
    this.expects = json ? "bracket" : null;
  }

  read(char: string): void {
    if (this.inString) {
      if (this.escaped) this.escaped = false;
      else if (char === "\\") this.escaped = true;
      else if (char === '"') this.inString = false;
      else if (this.lastString.length < 32) this.lastString += char;
      return;
    }
    if (/\s/.test(char)) return;
    if (this.expects !== null && !this.goesOnAsJson(char)) {
      this.verdict = "plain";
      return;
    }
    if (this.json && char === '"') {
      this.inString = true;
      this.lastString = "";
      return;
    }
    if (char === "[" || (this.json && char === "{")) {
      this.depth += 1;
      this.firstKey = char === "{";
    } else if (char === "]" || (this.json && char === "}")) {
      this.depth -= 1;
      this.firstKey = false;
      if (this.depth <= 0) {
        this.closed = true;
        this.verdict ??= "plain";
      }
    } else if (char === ":" && this.lastString !== "") {
      const key = this.lastString.toLowerCase().replaceAll("_", "");
      if (TOOL_KEYS.has(key) || (this.firstKey && FIRST_TOOL_KEYS.has(key))) this.verdict = "tool";
      this.firstKey = false;
    }
    this.lastString = "";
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

/** What she is in the middle of and does not say. */
type Block =
  | { readonly kind: "element"; readonly name: string }
  | { readonly kind: "sys" }
  | { readonly kind: "fence" }
  | { readonly kind: "nest"; readonly nest: Nest }
  /** Everything there still is. */
  | { readonly kind: "rest" };

type Decision =
  | "wait"
  | { readonly take: number; readonly as: "text" }
  | { readonly take: number; readonly as: "nothing"; readonly hint?: SpeechHint }
  | { readonly take: number; readonly as: "over" }
  | { readonly take: number; readonly as: Block };

const ONE_CHARACTER: Decision = { take: 1, as: "text" };

export interface SettledReplyOptions {
  /**
   * For a reader that knows code blocks and the tags about delivery and mood by itself: those
   * stay in the text.
   */
  readonly keepsOwnTags?: boolean;
}

export class SettledReply {
  private readonly keepsOwnTags: boolean;
  /** Written and not yet decided. */
  private held = "";
  private inside: Block | null = null;
  /** The JSON `held` begins with, as far as it has been read, while it is undecided. */
  private json: { readonly nest: Nest; read: number } | null = null;
  private last = "";
  private isOver = false;

  constructor(options: SettledReplyOptions = {}) {
    this.keepsOwnTags = options.keepsOwnTags === true;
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
    this.inside = null;
    this.json = null;
    this.last = "";
    this.isOver = false;
  }

  /** Whether text is held back that may still be handed out. */
  get holdsText(): boolean {
    return this.inside === null && this.held.trim() !== "";
  }

  private settle(ended: boolean): SettledStretch[] {
    const out: SettledStretch[] = [];
    let at = 0;
    const handOut = (length: number, text: string, more: Partial<SettledStretch> = {}): void => {
      const raw = this.held.slice(0, length);
      this.held = this.held.slice(length);
      at = 0;
      if (raw === "") return;
      this.last = raw.slice(-1);
      out.push({ raw, text, dropped: false, ...more });
    };
    while (!this.isOver && this.held !== "") {
      if (this.inside) {
        const { length, done, over } = this.readInside(this.inside, ended);
        const kept = this.inside.kind === "fence" && this.keepsOwnTags;
        const secret = this.inside.kind === "element" && this.inside.name.startsWith("think");
        handOut(length, kept ? this.held.slice(0, length) : "", secret ? { raw: "" } : {});
        if (done) this.inside = null;
        if (over) this.takeTurnOver(handOut);
        if (!done && !over) break;
        continue;
      }
      MAY_BEGIN.lastIndex = at;
      const begin = MAY_BEGIN.exec(this.held);
      if (!begin) {
        at = this.held.length;
        break;
      }
      at = begin.index;
      const decision = this.decide(this.held.slice(at), at, ended);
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
      } else if (decision.as === "nothing") {
        handOut(take, " ", { dropped: true, ...(decision.hint ? { hint: decision.hint } : {}) });
      } else {
        this.inside = decision.as;
        const { kind } = decision.as;
        if (kind === "fence" && this.keepsOwnTags) handOut(take, FENCE);
        else if (kind === "element" && decision.as.name.startsWith("think")) {
          handOut(take, "", { raw: "", dropped: true });
        } else handOut(take, " ", { dropped: true });
      }
      this.json = null;
    }
    // What is before `at` is settled, what is after it may be the beginning of something.
    if (!this.inside) handOut(at, this.held.slice(0, at));
    return out;
  }

  private takeTurnOver(
    handOut: (length: number, text: string, more: Partial<SettledStretch>) => void,
  ): void {
    handOut(REALTIME_VENUS_TURN_EOS_TOKEN.length, " ", { over: true });
    this.isOver = true;
    this.held = "";
    this.inside = null;
  }

  /** How much of `held` belongs to the block, and whether that is its end or the reply's. */
  private readInside(
    block: Block,
    ended: boolean,
  ): { length: number; done: boolean; over: boolean } {
    const text = this.held;
    if (block.kind === "nest") {
      const read = this.readNest(block.nest, 0, ended, () => block.nest.closed);
      return { length: read.to, done: block.nest.closed, over: read.over };
    }
    const lower = text.toLowerCase();
    let from = -1;
    let to = -1;
    let waiting = 0;
    if (block.kind === "element") {
      const closer = `</${block.name}`;
      const close = new RegExp(`${closer}\\s*>`).exec(lower);
      from = close?.index ?? -1;
      to = close ? close.index + close[0].length : -1;
      const closing = new RegExp(`${closer}\\s*$`).exec(lower);
      waiting = closing ? closing[0].length : beginningAtEnd(lower, closer);
    } else if (block.kind !== "rest") {
      const closer = block.kind === "sys" ? SYS_CLOSE : FENCE;
      from = lower.indexOf(closer);
      to = from === -1 ? -1 : from + closer.length;
      waiting = beginningAtEnd(lower, closer);
    }
    // Reasoning may speak of the mark; anywhere else it ends the reply.
    const reasoning = block.kind === "element" && block.name.startsWith("think");
    const over = reasoning ? -1 : lower.indexOf(REALTIME_VENUS_TURN_EOS_TOKEN);
    if (over !== -1 && (from === -1 || over < from))
      return { length: over, done: false, over: true };
    if (to !== -1) return { length: to, done: true, over: false };
    if (ended) return { length: text.length, done: true, over: false };
    if (!reasoning)
      waiting = Math.max(waiting, beginningAtEnd(lower, REALTIME_VENUS_TURN_EOS_TOKEN));
    return { length: text.length - waiting, done: false, over: false };
  }

  /** Reads on in a nest from `from` until `enough`, the end of the turn or the end of the text. */
  private readNest(
    nest: Nest,
    from: number,
    ended: boolean,
    enough: () => boolean,
  ): { to: number; over: boolean } {
    const text = this.held;
    let to = from;
    while (to < text.length && !enough()) {
      const char = text[to] ?? "";
      if (char === "<") {
        const rest = text.slice(to, to + REALTIME_VENUS_TURN_EOS_TOKEN.length).toLowerCase();
        if (rest === REALTIME_VENUS_TURN_EOS_TOKEN) return { to, over: true };
        if (!ended && REALTIME_VENUS_TURN_EOS_TOKEN.startsWith(rest)) break;
      }
      nest.read(char);
      to += 1;
    }
    return { to, over: false };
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
      case "\n":
        return this.keepsOwnTags ? ONE_CHARACTER : this.decideNewLine(text, ended);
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
    const json = (this.json ??= { nest: new Nest(true), read: 0 });
    const { nest } = json;
    const read = this.readNest(nest, at + json.read, ended, () => nest.verdict !== null);
    json.read = read.to - at;
    if (nest.verdict === "plain") return null;
    if (nest.verdict === "tool") {
      return { take: json.read, as: nest.closed ? "nothing" : { kind: "nest", nest } };
    }
    // Half an object at the end of a reply: there is no telling what it was going to be.
    if (read.over || ended) return { take: json.read, as: "nothing" };
    return "wait";
  }

  private decideBracket(all: string, ended: boolean): Decision {
    const text = all.slice(0, LONGEST_TAG + 1);
    const start = text.replace(/^\[\s*\/?/, "[").toLowerCase();
    const mayBeControl = startsOneOf(
      CONTROL_WORDS.map((word) => `[${word}`),
      start,
    );
    if (CONTROL_BLOCK_RE.test(text) && (ended || !mayBeControl)) {
      const nest = new Nest(false);
      nest.read("[");
      return { take: 1, as: { kind: "nest", nest } };
    }
    const end = text.indexOf("]");
    const closed = end !== -1 && (end + 1 < text.length || !text.startsWith("[["));
    if (!closed && !ended && text.length < LONGEST_TAG) return "wait";
    if (end !== -1 && end < LONGEST_TAG) {
      const nothing = (found: RegExpExecArray | null, hint?: SpeechHint): Decision | null =>
        found ? { take: found[0].length, as: "nothing", ...(hint ? { hint } : {}) } : null;
      const controlLike = nothing(CONTROL_LIKE_RE.exec(text));
      if (controlLike) return controlLike;
      if (this.keepsOwnTags) return ONE_CHARACTER;
      const mood = MOOD_RE.exec(text);
      if (mood) return nothing(mood, { key: "mood", value: mood[1] ?? "" }) ?? ONE_CHARACTER;
      const hint = HINT_RE.exec(text);
      if (hint) {
        const key = (hint[1] ?? "").toLowerCase() as SpeechHint["key"];
        return nothing(hint, { key, value: hint[2] ?? "" }) ?? ONE_CHARACTER;
      }
      const mark = APP_MARKS.find((each) => text.slice(0, each.length).toLowerCase() === each);
      if (mark) return { take: mark.length, as: "nothing" };
      const tag = nothing(DELIVERY_RE.exec(text)) ?? nothing(DIRECTIVE_RE.exec(text));
      if (tag) return tag;
    }
    if (closed || text.length >= LONGEST_TAG) return ONE_CHARACTER;
    const halfOpen =
      mayBeControl ||
      (!this.keepsOwnTags &&
        (/^\[\[\s*[a-z]{0,14}\s*\]?$/i.test(text) ||
          startsOneOf([...PRIVATE_TAG_STARTS, ...APP_MARKS, ...DELIVERY_TAGS], start) ||
          PRIVATE_TAG_STARTS.some((tag) => start.startsWith(tag))));
    return halfOpen ? { take: text.length, as: "nothing" } : ONE_CHARACTER;
  }

  /** The model goes on with a turn that is not hers: "Captain: [ship's clock] ...". */
  private decideNewLine(text: string, ended: boolean): Decision {
    const line = text.trimStart().slice(0, 64).toLowerCase();
    const label = SPEAKER_LABEL_RE.exec(line)?.[0] ?? "";
    const after = line.slice(label.length);
    if (APP_MARKS.some((mark) => after.startsWith(mark))) return { take: 1, as: { kind: "rest" } };
    const mayBecomeOne =
      startsOneOf(APP_MARKS, after) || (label === "" && startsOneOf(SPEAKER_LABELS, line));
    if (!mayBecomeOne) return ONE_CHARACTER;
    if (!ended) return "wait";
    // Only the mark itself is private: a last line that merely says "User" is said.
    return after.startsWith("[") ? { take: text.length, as: "nothing" } : ONE_CHARACTER;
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
