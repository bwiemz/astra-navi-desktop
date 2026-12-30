import { createHash } from "node:crypto";
import {
  ContextCut,
  estimateTextTokens,
  estimateWireTokens,
  withoutDroppedNotice,
} from "../contextFit.ts";
import { fetchLoopbackWithRetry } from "../openaiBackend.ts";
import { systemTextOf } from "./chatSlot.ts";
import type { RunningConnection, WireMessage } from "./types.ts";

/** What a chat template writes around a message: where it starts, whose it is, where it ends. */
const AROUND_A_MESSAGE = 5;
/** The same for a tool call, besides its name and arguments. */
const AROUND_A_CALL = 24;
/** What it writes once: how tools are called where some are offered, and how the reply begins. */
const AROUND_THE_TOOLS = 300;
const AROUND_A_REQUEST = 32;
/** A text shorter than this is not worth asking the server about. */
const ASK_ABOVE_CHARS = 24;
/** Texts remembered; a long conversation has a few hundred. */
const MAX_TEXTS = 2_000;
/** A tool list that is larger or smaller by no more than this, estimated, is as good as counted. */
const NEAR_TOKENS = 1_000;
/** Fixed parts remembered: the conversation's, and those of a few other kinds of request. */
const MAX_BASES = 4;
const ASK_AT_ONCE = 8;
const ASK_TIMEOUT_MS = 2_000;
/** After a question that was not answered in time, the server is asked no more for this long. */
const ASK_NO_MORE_FOR_MS = 5 * 60_000;
/** How much of its beginning tells a shortened text apart; it is always kept (`contextFit.ts`). */
const HEAD_CHARS = 300;

export type CountText = (text: string, signal?: AbortSignal) => Promise<number | null>;

/** What the server said a request came to. */
interface Base {
  readonly total: number;
  readonly messages: readonly WireMessage[];
}

/** One that it took, with what the instructions and the tools of it come to. */
interface CountedBase extends Base {
  readonly fixed: { readonly tokens: number; readonly estimated: number; readonly besides: number };
}

function digest(text: string): string {
  return createHash("sha1").update(text).digest("base64");
}

function remember<V>(map: Map<string, V>, key: string, value: V, most: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > most) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function instructionsOf(messages: readonly WireMessage[]): readonly WireMessage[] {
  return messages.slice(0, systemTextOf(messages) ? 1 : 0);
}

function* textsOf(message: WireMessage): Generator<string> {
  if (typeof message.content === "string") yield message.content;
  else for (const part of message.content ?? []) if (part.type === "text") yield part.text;
  if (message.reasoning_content) yield message.reasoning_content;
  for (const call of message.tool_calls ?? []) {
    yield call.function.name;
    yield call.function.arguments;
  }
}

function headOf(text: string): string {
  return digest(withoutDroppedNotice(text).slice(0, HEAD_CHARS));
}

/** Equal for messages the template writes alike; the ids of tool calls are not written. */
function keyOf(message: WireMessage): string {
  return digest(JSON.stringify([message.role, typeof message.content, ...textsOf(message)]));
}

/**
 * How many tokens a request to the running server comes to.
 *
 * Counting by characters is far off both ways: a tool list comes to four fifths of the estimate,
 * a page of digits to three and a half times it. So the server's own number for the last request
 * with the same instructions and tools is the base, and only what differs from that request is
 * counted: exactly, by the server, where it could matter, and by characters otherwise.
 */
export class PromptTokens {
  private readonly ask: CountText;
  private readonly bases = new Map<string, CountedBase>();
  /** What was made out of a counted one for a tool list that differs a little; null for none. */
  private readonly nearBases = new Map<string, Base | null>();
  private readonly texts = new Map<string, number>();
  /** Tokens per character of the long texts counted, by how they begin. */
  private readonly density = new Map<string, number>();
  /**
   * What the estimate for instructions and tools is off by, from the request with least besides
   * them. It serves until the server has counted the next ones, as when one more tool is offered.
   */
  private fixedPart: { readonly scale: number; readonly besides: number } | null = null;
  /** Where the conversation is cut when it no longer fits. */
  readonly cut = new ContextCut();
  private readonly toolKeys = new WeakMap<readonly unknown[], string>();

  constructor(ask: CountText) {
    this.ask = ask;
  }

  /** The server's number for a request it took or refused. False when it says nothing of use. */
  note(messages: readonly WireMessage[], tools: readonly unknown[], total: number): boolean {
    // A picture or a recording is counted by the server alone, and is gone from the next request.
    if (total <= 0 || messages.some((message) => Array.isArray(message.content))) return false;
    const key = this.fixedKey(messages, tools);
    const instructions = instructionsOf(messages);
    const estimated = estimateWireTokens(instructions, tools);
    const tokens = this.countFrom({ total, messages }, instructions);
    const besides = total - tokens;
    // The less stands besides them, the less can be off.
    const before = this.bases.get(key)?.fixed;
    const fixed = before && before.besides < besides ? before : { tokens, estimated, besides };
    remember(this.bases, key, { total, messages, fixed }, MAX_BASES);
    this.nearBases.clear();
    if (tools.length > 0 && tokens > 0 && besides <= (this.fixedPart?.besides ?? Infinity)) {
      this.fixedPart = { scale: tokens / estimated, besides };
    }
    return true;
  }

  /** Lets go of the requests with a text that `holds` says yes to; their texts are counted anew. */
  forgetRequests(holds: (text: string) => boolean): void {
    for (const [key, { messages }] of this.bases) {
      if (messages.some((message) => [...textsOf(message)].some(holds))) this.bases.delete(key);
    }
    this.nearBases.clear();
  }

  /** What a request comes to, as well as that is known. */
  count(messages: readonly WireMessage[], tools: readonly unknown[]): number {
    return this.countFrom(this.baseOf(messages, tools), messages);
  }

  private countFrom(base: Base, messages: readonly WireMessage[]): number {
    const { added, gone } = this.against(base, messages);
    const sum = (list: readonly WireMessage[]): number =>
      list.reduce((tokens, message) => tokens + this.messageTokens(message), 0);
    return Math.max(0, Math.ceil(base.total + sum(added) - sum(gone)));
  }

  /** What the instructions and the tools take, or null while the server has said nothing. */
  fixed(messages: readonly WireMessage[], tools: readonly unknown[]): number | null {
    if (!this.bases.has(this.fixedKey(messages, tools))) return null;
    return this.count(instructionsOf(messages), tools);
  }

  /**
   * True once the server has counted these instructions and tools, or the same with a tool or two
   * more or fewer: one more is on offer in the middle of a talk, which is no reason to cut it.
   */
  knows(messages: readonly WireMessage[], tools: readonly unknown[]): boolean {
    const key = this.fixedKey(messages, tools);
    return this.bases.has(key) || this.nearBaseOf(key, messages, tools) !== null;
  }

  private nearBaseOf(key: string, messages: readonly WireMessage[], tools: readonly unknown[]): Base | null {
    const held = this.nearBases.get(key);
    if (held !== undefined) return held;
    const instructions = instructionsOf(messages);
    const sameInstructions = key.slice(key.indexOf("\0"));
    const estimated = tools.length > 0 ? estimateWireTokens(instructions, tools) : 0;
    const [, near] =
      [...this.bases].findLast(
        ([one, base]) =>
          tools.length > 0 && !one.startsWith("\0") && one.endsWith(sameInstructions) && Math.abs(base.fixed.estimated - estimated) <= NEAR_TOKENS,
      ) ?? [];
    const made = near ? { total: (estimated / near.fixed.estimated) * near.fixed.tokens, messages: instructions } : null;
    remember(this.nearBases, key, made, MAX_BASES);
    return made;
  }

  /**
   * Has the server count the texts not counted yet, if the request could pass `budget` at all.
   * False when it could not say, so that `count` goes by characters.
   */
  async prepare(
    messages: readonly WireMessage[],
    tools: readonly unknown[],
    budget: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const base = this.baseOf(messages, tools);
    const { added, gone } = this.against(base, messages);
    // No token is less than one byte.
    const most = added.reduce(
      (tokens, message) =>
        tokens + this.messageTokens(message, (text) => Buffer.byteLength(text)),
      base.total,
    );
    if (most <= budget) return true;
    const unknown = new Set<string>();
    const talk = messages.slice(instructionsOf(messages).length);
    for (const message of [...added, ...gone, ...talk]) {
      for (const text of textsOf(message)) {
        if (this.isWorthAsking(text)) unknown.add(text);
      }
    }
    return this.askFor([...unknown], signal);
  }

  /**
   * The most a request can come to that goes on from nothing the server has read. Has the server
   * count its texts, unless it is within `room` even at a token for every byte; what cannot be
   * counted goes by characters.
   */
  async alone(
    messages: readonly WireMessage[],
    tools: readonly unknown[],
    room: number,
    signal?: AbortSignal,
  ): Promise<number> {
    const around =
      AROUND_A_REQUEST +
      (tools.length > 0 ? AROUND_THE_TOOLS + estimateWireTokens([], tools) : 0);
    const sum = (unknown?: (text: string) => number): number =>
      messages.reduce((tokens, message) => tokens + this.messageTokens(message, unknown), around);
    const most = sum((text) => Buffer.byteLength(text));
    if (most <= room) return most;
    const texts = new Set(messages.flatMap((message) => [...textsOf(message)]));
    await this.askFor([...texts].filter((text) => this.isWorthAsking(text)), signal);
    return Math.ceil(sum());
  }

  private isWorthAsking(text: string): boolean {
    return text.length >= ASK_ABOVE_CHARS && !this.texts.has(digest(text));
  }

  /** Has the server count these texts. False when it could not say for one of them. */
  private async askFor(waiting: readonly string[], signal?: AbortSignal): Promise<boolean> {
    for (let i = 0; i < waiting.length; i += ASK_AT_ONCE) {
      const answers = await Promise.all(
        waiting.slice(i, i + ASK_AT_ONCE).map(async (text) => {
          const tokens = await this.ask(text, signal);
          if (tokens === null) return false;
          remember(this.texts, digest(text), tokens, MAX_TEXTS);
          if (text.length > HEAD_CHARS) {
            remember(this.density, headOf(text), tokens / text.length, MAX_TEXTS);
          }
          return true;
        }),
      );
      if (!answers.every(Boolean)) return false;
    }
    return true;
  }

  /** The last request with these instructions and tools; before one, what just those may come to. */
  private baseOf(messages: readonly WireMessage[], tools: readonly unknown[]): Base {
    const key = this.fixedKey(messages, tools);
    const known = this.bases.get(key) ?? this.nearBaseOf(key, messages, tools);
    if (known) return known;
    const instructions = instructionsOf(messages);
    const scale = tools.length > 0 ? (this.fixedPart?.scale ?? 1) : 1;
    return { total: estimateWireTokens(instructions, tools) * scale, messages: instructions };
  }

  private fixedKey(messages: readonly WireMessage[], tools: readonly unknown[]): string {
    let key = this.toolKeys.get(tools);
    if (key === undefined) {
      key = tools.length === 0 ? "" : digest(JSON.stringify(tools));
      this.toolKeys.set(tools, key);
    }
    return `${key}\0${digest(systemTextOf(messages))}`;
  }

  private against(
    base: Base,
    messages: readonly WireMessage[],
  ): { added: WireMessage[]; gone: WireMessage[] } {
    const before = new Map<string, WireMessage[]>();
    for (const message of base.messages) {
      const key = keyOf(message);
      const same = before.get(key);
      if (same) same.push(message);
      else before.set(key, [message]);
    }
    const added = messages.filter((message) => before.get(keyOf(message))?.pop() === undefined);
    return { added, gone: [...before.values()].flat() };
  }

  private messageTokens(message: WireMessage, unknown?: (text: string) => number): number {
    let tokens = AROUND_A_MESSAGE + AROUND_A_CALL * (message.tool_calls?.length ?? 0);
    if (Array.isArray(message.content)) {
      const seenOrHeard = message.content.filter((part) => part.type !== "text");
      tokens += estimateWireTokens([{ role: message.role, content: seenOrHeard }]);
    }
    for (const text of textsOf(message)) tokens += this.textTokens(text, unknown);
    return tokens;
  }

  private textTokens(text: string, unknown?: (text: string) => number): number {
    const known = this.texts.get(digest(text));
    if (known !== undefined) return known;
    if (unknown) return unknown(text);
    const density = text.length > HEAD_CHARS ? this.density.get(headOf(text)) : undefined;
    return density === undefined ? estimateTextTokens(text) : density * text.length;
  }
}

/** Has the running server count. It answers beside a reply it is writing, so it is not waited for long. */
function countWith(conn: RunningConnection, fetchImpl: typeof fetch): CountText {
  let offered = true;
  let silentUntil = 0;
  return async (text, signal) => {
    if (!offered || performance.now() < silentUntil) return null;
    const limit = AbortSignal.timeout(ASK_TIMEOUT_MS);
    try {
      const response = await fetchLoopbackWithRetry(
        fetchImpl,
        `${conn.baseUrl}/tokenize`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            Authorization: `Bearer ${conn.apiKey}`,
          },
          body: JSON.stringify({ content: text, add_special: false }),
          signal: signal ? AbortSignal.any([signal, limit]) : limit,
        },
        { isLoopback: true },
      );
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        offered = false;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const { tokens } = (await response.json()) as { tokens?: unknown };
      return Array.isArray(tokens) ? tokens.length : null;
    } catch {
      if (limit.aborted) silentUntil = performance.now() + ASK_NO_MORE_FOR_MS;
      return null;
    }
  };
}

const meters = new WeakMap<RunningConnection, PromptTokens>();

/** The one for this server process: another model counts anew. */
export function promptTokensOf(conn: RunningConnection, fetchImpl: typeof fetch): PromptTokens {
  let meter = meters.get(conn);
  if (!meter) meters.set(conn, (meter = new PromptTokens(countWith(conn, fetchImpl))));
  return meter;
}
