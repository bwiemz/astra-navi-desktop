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

/** `[SYSTEM ...]` and its kind, and the app's note of where something came from: they may hold others. */
const BLOCK_RE =
  /^\[\s*(?:\/?(?:gbnf|mcp10_bypass|(?:system|tool_call|tool|exec)(?![a-z]))|(?:owner|household|quoted|external|astra)\s*:)/i;
/** No longer title is looked for before `[SYSTEM ...` is taken for what it looks like. */
const LONGEST_TITLE = 160;
/** What has been written of a bracket may still become a tag, or a block. */
const TAG_SO_FAR_RE =
  /^\[(?:\s*\/?[a-z0-9_-]{0,24}\s*|\s*[a-z0-9_-]{2,24}\s*:[^\]]{0,80}|(?:system|tool|gbnf|exec|mcp10_bypass)[^\]]{0,120}|pause\s+\d*m?s?|\[\s*[a-z]{0,14}\s*)$/i;
/** "[Tools ready]", "[note: ...]": taken out whole, but nothing is known of them until they close. */
const TAG_RE =
  /^\[(?:(?:system|tool|gbnf|exec|mcp10_bypass)[^\]]{0,120}|\s*[a-z0-9_-]{2,24}\s*:[^\]]{1,80})\]$/i;
/**
 * "[Note: the ticket is not booked yet]", "[10:00]": looks like a tag, and is written for him. Names
 * are taken as a person writes them, with a capital: "[note: ...]" is one of the marks taken out.
 */
const FOR_HIM_RE =
  /^\[\s*(?:\d{1,2}:\d{2}|(?:Note|NOTE|NB|Edit|EDIT|Update|UPDATE|Warning|WARNING|Caution|Attention|Important|IMPORTANT|Hint|Tip|TIP|TODO|Todo|Reminder|PS|Hinweis|HINWEIS|Achtung|ACHTUNG|Warnung|Wichtig|WICHTIG|Tipp|Nota|Remarque|Avertissement|Conseil|Aviso|Advertencia|Importante|Avviso|Attenzione)\s*:)/;
/** From here on it is a tag, once it closes. */
const TAG_BEGAN_RE = /^\[(?:system|tool|gbnf|exec|mcp10_bypass|\s*[a-z0-9_-]{2,24}\s*:)/i;
const MOOD_RE = /^\[\[\s*([a-z]{3,14})\s*\]\]$/i;
const HINT_RE = /^\[\s*(mood|tempo|energy)\s*:\s*([a-z0-9._-]{1,20})\s*\]$/i;
/** As it is written for a reader that keeps it: with nothing in it that would cut a sentence. */
const HINT_TAG_RE = /\[(mood|tempo|energy):([a-z0-9.-]{1,20})\]/gi;
const DELIVERY_RE = /^\[(?:pause\s+\d+(?:ms|s)|sigh|whisper|emphasis|quiet)\]$/i;
/** A tag that the reply broke off in, beside the beginnings of those that are known by name. */
const HALF_TAG_RE = /^\[(?:\[\s*[a-z]{0,14}\s*|[a-z0-9_-]{2,24}\s*:[^\]]{0,80}|pause\s+\d*m?s?)$/i;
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
const NAMED_TAGS: readonly string[] = [
  "[system",
  "[tool_call",
  "[gbnf",
  "[exec",
  "[mcp10_bypass",
  "[owner:",
  "[household:",
  "[quoted:",
  "[external:",
  "[astra:",
  "[mood:",
  "[tempo:",
  "[energy:",
  "[pause ",
  "[sigh]",
  "[whisper]",
  "[emphasis]",
  "[quiet]",
];
/** A model that goes on by itself writes the next turn as the app would: label, mark, words. */
const SPEAKER_LABELS = ["captain", "user", "owner"] as const;
const SPEAKER_LABEL_RE = /^(?:captain|user|owner)\s*:?\s*/;

/**
 * What makes the bracket before it the title of a link: an address, or the number of one. After
 * a tag there may be a word in brackets of either kind as well.
 */
const LINK_RE =
  /^(?:\[\^?\d{0,3}\]|\(\s*(?:<?(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|www\.)|\.{0,2}\/|#[a-z]|[^\s()<>]*\.[a-z][a-z0-9]{0,4}(?:[#?][^\s()<>]*)?(?:\)|\s+["'(])))/i;
const LINK_SO_FAR_RE = /^(?:\[\^?\d{0,3}|\(\s*<?[^\s()<>]*>?\s*)?$/;
const LONGEST_ADDRESS = 300;
/** A link whose address nobody wants to hear. */
const WEB_LINK_RE = /!?\[([^[\]]+)\]\(https?:\/\/[^\s)]+\)/g;

const ELEMENT_RE = /^<(\/?)(think|thinking|tool_calls?|function_calls?)(?=[\s:=/>])/i;
const ELEMENT_BEGINNINGS: readonly string[] = [
  "think",
  "thinking",
  "tool_calls",
  "function_calls",
].flatMap((name) => [`<${name}`, `</${name}`]);
/** "a <think about it": words where the tag has its attributes. */
const NO_ATTRIBUTE_RE = /^<\w+\s+[^\s=>]+\s/;
/** These begin a block wherever they stand. The others are words where they stand in quotes. */
const OPENS_EVEN_QUOTED: ReadonlySet<string> = new Set(["think", "tool_call", "function_call"]);
const TOKEN_RE = /^<\|[a-z0-9_:-]{1,40}\|>/i;
const TOKEN_START_RE = /^<\|[a-z0-9_:-]{0,40}\|?$/i;
const SYS_OPEN = "<<sys>>";
const SYS_CLOSE = "<</sys>>";
const FENCE = "```";
/** The first line of a block of code. Without its end it may also be words about the mark. */
const FENCE_LINE_RE = /^```[^\s`]{0,40}[ \t]{0,8}(\n|$)/;
/** An end that stands farther apart than this is none. */
const LONGEST_END = 64;
const MCP_NAME_RE = /^mcp:[a-z0-9_-]{1,32}\.[a-z0-9_-]{1,48}\b/i;
const MCP_START_RE = /^mcp:[a-z0-9_-]{0,32}(?:\.[a-z0-9_-]{0,48})?$/i;
const OPENING_QUOTE_RE = /["'`„“‘«「(]/;
const CLOSING_QUOTE_RE = /["'`”“’»」)]/;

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
/** So does this as the first key, but only of the object it stands in: ordinary data has it as well. */
const FIRST_TOOL_KEY = "name";
/** What can be the first key of an object, so that a quoted "{" in a sentence begins none. */
const FIRST_KEY_RE = /^[\w$@][^\n]{0,63}$/;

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
  /** Where its brackets stand that begin no tool call either, when it is plain. */
  readonly brackets: number[] = [];
  /** The lists around its objects, and the objects, that are open. */
  private lists = 0;
  private objects = 0;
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

  read(char: string, at: number): void {
    if (this.inString) {
      if (this.escaped) this.escaped = false;
      else if (char === "\\") this.escaped = true;
      else if (char === '"') this.inString = false;
      else if (this.lastString.length < 64) this.lastString += char;
      else if (this.expects !== null) this.verdict = "plain";
      if (this.expects !== null && this.inString && !FIRST_KEY_RE.test(this.lastString)) {
        this.verdict = "plain";
      }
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
      if (this.verdict === null && this.strayLetters === 0) this.brackets.push(at);
      if (char === "{") this.objects += 1;
      else if (this.objects === 0) this.lists += 1;
      this.firstKey = char === "{";
      this.hasValue = false;
    } else if (char === "]" || char === "}") {
      this.close(char);
    } else {
      if (char === ":" && this.lastString !== "") this.readKey();
      this.hasValue = false;
    }
    this.lastString = "";
  }

  /** A list whose end is missing: between its objects no words begin. */
  isLeftWith(char: string): boolean {
    return this.objects === 0 && this.hasValue && !this.inString && /\p{L}/u.test(char);
  }

  /** At the end of a reply: what never became whole was words all the same. */
  isProse(written: string): boolean {
    if (this.expects !== null) return /\W/.test(this.lastString);
    return this.strayLetters > 0 && SENTENCE_ENDED_RE.test(written);
  }

  private readKey(): void {
    const key = this.lastString.toLowerCase().replaceAll("_", "");
    if (TOOL_KEYS.has(key)) this.verdict = "tool";
    else if (this.firstKey && key === FIRST_TOOL_KEY) {
      if (this.objects === 1) this.verdict = "tool";
      // The rest may be said: this object is judged by itself.
      else if (this.verdict === null && this.strayLetters === 0) this.brackets.pop();
    }
    this.firstKey = false;
  }

  private readWord(char: string): void {
    this.word ??= this.hasValue ? "stray" : "expected";
    this.hasValue = true;
    if (this.word === "expected" || !/\p{L}/u.test(char)) return;
    this.strayLetters += 1;
    if (this.strayLetters >= LETTERS_OF_PROSE) this.verdict ??= "plain";
  }

  /**
   * A model that miscounts writes one bracket too many or too few. Lists inside an object are not
   * counted at all, so that none of theirs can end it, nor the list it stands in.
   */
  private close(char: "]" | "}"): void {
    this.firstKey = false;
    this.hasValue = true;
    if (char === "}" && this.objects > 0) this.objects -= 1;
    else if (char === "]" && this.objects === 0) this.lists -= 1;
    if (this.objects > 0 || this.lists > 0) return;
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

/** Links as the words of their titles, so that nobody after this takes "[Quiet](...)" for a tag. */
export function withLinkTitles(text: string): string {
  // The second time it finds those that had a picture for a title.
  const read = text.replace(WEB_LINK_RE, "$1").replace(WEB_LINK_RE, "$1");
  return read.replace(/(?<!\w)\[([^[\]]+)\]/g, (link, title: string, at: number) => {
    const end = at + link.length;
    return LINK_RE.test(read.slice(end, end + LONGEST_ADDRESS)) ? `${title} ` : link;
  });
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
  /** What may be JSON, by its place in the reply, as far as it has been read while undecided. */
  private json: { readonly from: number; readonly reader: JsonReader; read: number } | null = null;
  /** Brackets, by their place in the reply, that are known to begin no tool call. */
  private readonly notJson = new Set<number>();
  /** And no tag, by itself or in another one. */
  private readonly notTag = new Set<number>();
  private readonly notTagInTag = new Set<number>();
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
    this.notJson.clear();
    this.notTag.clear();
    this.notTagInTag.clear();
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
        decision = this.decide(at, ended);
      }
      if (decision === "wait") break;
      if (decision.as === "text") {
        at += decision.take;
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
        if (block.json.isLeftWith(char)) return { length: at, next: "close" };
        block.json.read(char, this.handedOut + at);
        at += 1;
        if (block.json.closed) return { length: at, next: "close" };
        continue;
      }
      const found = this.decideInside(block, char, at, ended);
      if (found === "wait") return { length: at, next: "wait" };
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
    const decision = this.decide(at, ended);
    if (decision === "wait" || decision === ONE_CHARACTER)
      return decision === "wait" ? "wait" : "text";
    // The end of the reply has been looked for before, and nothing is kept in here.
    const { take, as } = decision;
    return { take, as: typeof as === "string" ? "nothing" : as };
  }

  /** What the text at `at` in `held` turns out to be, by itself or `inTag`. */
  private decide(at: number, ended: boolean, inTag = false): Decision {
    switch (this.held[at]) {
      case "<":
        return this.decideAngle(at, ended);
      case "[":
        return this.decideJson(at, ended) ?? this.decideBracket(at, ended, inTag);
      case "{":
        return this.decideJson(at, ended) ?? ONE_CHARACTER;
      case "`":
        return this.decideFence(at, ended, inTag);
      default:
        return this.decideServerTool(at, ended);
    }
  }

  private charBefore(at: number): string {
    return at === 0 ? this.last : (this.held[at - 1] ?? "");
  }

  /** Whether the mark from `from` to `to` stands in quotes by itself: it is spoken of, not used. */
  private isQuoted(from: number, to: number): boolean {
    return (
      OPENING_QUOTE_RE.test(this.charBefore(from)) && CLOSING_QUOTE_RE.test(this.held[to] ?? "")
    );
  }

  private decideAngle(at: number, ended: boolean): Decision {
    const head = this.held.slice(at, at + LONGEST_END);
    const lower = head.toLowerCase();
    const rest: Decision = ended ? { take: this.held.length - at, as: "nothing" } : "wait";
    if (lower.startsWith("<|")) {
      const token = TOKEN_RE.exec(lower)?.[0];
      if (token)
        return {
          take: token.length,
          as: token === REALTIME_VENUS_TURN_EOS_TOKEN ? "over" : "nothing",
        };
      return TOKEN_START_RE.test(lower) ? rest : ONE_CHARACTER;
    }
    if (lower.startsWith(SYS_CLOSE)) return { take: SYS_CLOSE.length, as: "nothing" };
    if (lower.startsWith(SYS_OPEN)) return this.opened(at, SYS_OPEN.length, { kind: "sys" }, ended);
    const element = ELEMENT_RE.exec(head);
    if (!element) {
      return startsOneOf([SYS_OPEN, SYS_CLOSE, ...ELEMENT_BEGINNINGS], lower)
        ? rest
        : ONE_CHARACTER;
    }
    const close = this.held.indexOf(">", at);
    if (close === -1) {
      return ended && NO_ATTRIBUTE_RE.test(head) ? ONE_CHARACTER : rest;
    }
    const take = close + 1 - at;
    const name = (element[2] ?? "").toLowerCase();
    if (element[1]) {
      const inIt = this.held.slice(at + element[0].length, close);
      return inIt.trim() === "" ? { take, as: "nothing" } : ONE_CHARACTER;
    }
    // "<think/>" holds nothing.
    if (this.held[close - 1] === "/") return { take, as: "nothing" };
    const as: Block = { kind: "element", name };
    return OPENS_EVEN_QUOTED.has(name) ? { take, as } : this.opened(at, take, as, ended);
  }

  /** The beginning of a block, unless it is only spoken of. */
  private opened(at: number, take: number, as: Block, ended: boolean): Decision {
    if (at + take === this.held.length && !ended && OPENING_QUOTE_RE.test(this.charBefore(at))) {
      return "wait";
    }
    return this.isQuoted(at, at + take) ? ONE_CHARACTER : { take, as };
  }

  private decideFence(at: number, ended: boolean, inTag: boolean): Decision {
    const text = this.held.slice(at, at + FENCE.length);
    if (text !== FENCE) return !ended && FENCE.startsWith(text) ? "wait" : ONE_CHARACTER;
    const line = FENCE_LINE_RE.exec(this.held.slice(at, at + LONGEST_END));
    if (line?.[1]) return { take: FENCE.length, as: { kind: "fence" } };
    if (line) return ended ? { take: line[0].length, as: "nothing" } : "wait";
    const close = this.held.indexOf(FENCE, at + FENCE.length);
    if (close === -1 && !ended) return "wait";
    if (close === -1) {
      // By itself it is only a mark. In something private it is not known what it was to hide.
      const isPrivate = inTag || this.inside.length > 0;
      if (isPrivate) return { take: this.held.length - at, as: "nothing" };
      return { take: FENCE.length, as: "nothing" };
    }
    return { take: close + FENCE.length - at, as: this.keepsOwnTags ? "text" : "nothing" };
  }

  /** Null when this is no JSON object, nor a list of them. */
  private decideJson(at: number, ended: boolean): Decision | null {
    const from = this.handedOut + at;
    if (this.notJson.has(from)) return null;
    if (this.json?.from !== from) this.json = { from, reader: new JsonReader(), read: 0 };
    const { json } = this;
    const { reader } = json;
    let over = false;
    while (reader.verdict === null && at + json.read < this.held.length) {
      const next = at + json.read;
      const char = this.held[next] ?? "";
      if (char === "<") {
        const mark = REALTIME_VENUS_TURN_EOS_TOKEN;
        const there = this.held.slice(next, next + mark.length).toLowerCase();
        over = there === mark;
        if (over) break;
        if (!ended && mark.startsWith(there)) return "wait";
      }
      reader.read(char, this.handedOut + next);
      json.read += 1;
    }
    if (reader.verdict === "tool") {
      return { take: json.read, as: reader.closed ? "nothing" : { kind: "json", json: reader } };
    }
    if (reader.verdict === null) {
      if (!over && !ended) return "wait";
      // Half an object at the end of a reply: there is no telling what it was going to be.
      if (!reader.isProse(this.held.slice(at, at + json.read))) {
        return { take: json.read, as: "nothing" };
      }
    }
    for (const bracket of reader.brackets) this.notJson.add(bracket);
    return null;
  }

  /**
   * A tag ends at the first closing bracket that is not part of something private in it, and is
   * judged without that. When there is none, it ends with what has the first one. `[SYSTEM ...]` and
   * its kind go on until their own bracket closes. A tag in a tag has no others in it.
   */
  private decideBracket(at: number, ended: boolean, inTag: boolean): Decision {
    const known = inTag ? this.notTagInTag : this.notTag;
    if (known.has(this.handedOut + at)) return ONE_CHARACTER;
    const decision = this.readTag(at, ended, inTag);
    if (decision === ONE_CHARACTER) known.add(this.handedOut + at);
    return decision;
  }

  private readTag(at: number, ended: boolean, inTag: boolean): Decision {
    let tag = "[";
    let end = at + 1;
    let otherwise = ONE_CHARACTER;
    for (let char = this.held[end]; char !== "]"; char = this.held[end]) {
      if (char !== undefined && !/[<[{`m]/i.test(char)) {
        tag += char;
        end += 1;
        continue;
      }
      const isBlock = this.beginsBlock(at, tag);
      const goesOn =
        isBlock || TAG_SO_FAR_RE.test(tag) || startsOneOf(this.appMarks, tag.toLowerCase());
      if (!goesOn) return otherwise;
      if (isBlock && (char === "[" || tag.length > LONGEST_TITLE)) return A_BRACKET();
      if (char === undefined && !ended) return "wait";
      if (inTag && char === "[") {
        tag += char;
        end += 1;
        continue;
      }
      const inner = char === undefined ? null : this.decide(end, ended, true);
      if (inner === "wait") return "wait";
      if (inner === null || inner.as === "over") {
        if (isBlock) return A_BRACKET();
        return this.isHalfTag(tag) ? { take: end - at, as: "nothing" } : otherwise;
      }
      if (typeof inner.as !== "string") {
        return isBlock || TAG_BEGAN_RE.test(tag) ? A_BRACKET() : otherwise;
      }
      const itsEnd = this.held.slice(end, end + inner.take).indexOf("]") + 1;
      if (itsEnd > 0 && TAG_RE.test(tag + this.held.slice(end, end + itsEnd))) {
        otherwise = { take: end + inner.take - at, as: "nothing" };
      }
      tag += inner === ONE_CHARACTER ? char : " ";
      end += inner.take;
    }
    tag += "]";
    end += 1;
    if (/^\[\[\s*[a-z]{3,14}\s*\]$/i.test(tag)) {
      if (end === this.held.length && !ended) return "wait";
      if (this.held[end] === "]") {
        tag += "]";
        end += 1;
      }
    }
    const decision = this.beginsBlock(at, tag) ? A_BRACKET() : this.judgeTag(tag, end - at);
    if (decision === ONE_CHARACTER) return otherwise;
    const after = this.held.slice(end, end + LONGEST_ADDRESS);
    if (LINK_RE.test(after)) return ONE_CHARACTER;
    const mayBeLink = !ended && after.length < LONGEST_ADDRESS && LINK_SO_FAR_RE.test(after);
    return mayBeLink ? "wait" : decision;
  }

  /** `[SYSTEM ...` and its kind. The name alone in quotes is no more than a tag, if it closes. */
  private beginsBlock(at: number, tag: string): boolean {
    const name = BLOCK_RE.exec(tag)?.[0];
    return name !== undefined && !this.isQuoted(at, at + name.length);
  }

  private judgeTag(tag: string, take: number): Decision {
    if (DELIVERY_RE.test(tag)) return { take, as: this.keepsOwnTags ? "text" : "nothing" };
    const mood = MOOD_RE.exec(tag)?.[1];
    if (mood) return { take, as: "nothing", hint: { key: "mood", value: mood } };
    const hint = HINT_RE.exec(tag);
    if (hint) {
      const key = (hint[1] ?? "").toLowerCase() as SpeechHint["key"];
      const value = (hint[2] ?? "").replaceAll("_", "-");
      if (this.keepsOwnTags) return { take, as: "tag", tag: `[${key}:${value}]` };
      return { take, as: "nothing", hint: { key, value } };
    }
    const isTag =
      (TAG_RE.test(tag) && !FOR_HIM_RE.test(tag)) || this.appMarks.includes(tag.toLowerCase());
    return isTag ? { take, as: "nothing" } : ONE_CHARACTER;
  }

  /** Whether a tag broke off here with the reply. */
  private isHalfTag(tag: string): boolean {
    const start = tag.replace(/^\[\s*\/?/, "[").toLowerCase();
    if (FOR_HIM_RE.test(tag)) return false;
    return HALF_TAG_RE.test(tag) || startsOneOf([...NAMED_TAGS, ...this.appMarks], start);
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

  private decideServerTool(at: number, ended: boolean): Decision {
    if (/\w/.test(this.charBefore(at))) return ONE_CHARACTER;
    const text = this.held.slice(at, at + 96);
    if (!ended && ("mcp:".startsWith(text.toLowerCase()) || MCP_START_RE.test(text))) return "wait";
    const name = MCP_NAME_RE.exec(text);
    if (name) return { take: name[0].length, as: "nothing" };
    return MCP_START_RE.test(text) ? { take: text.length, as: "nothing" } : ONE_CHARACTER;
  }
}
