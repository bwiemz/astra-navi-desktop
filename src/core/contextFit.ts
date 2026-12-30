import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type {
  ChatHistoryItem,
  ChatModelFunctionCall,
  ChatModelFunctions,
  ChatWrapper,
  LlamaChatSession,
  LlamaChatSessionContextShiftOptions,
  Tokenizer,
} from "node-llama-cpp";
import {
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldChatHistorySubTrajectories,
  foldWireSubTrajectories,
} from "./contextFolding.ts";
import { inPlaceOf, shortExchange } from "./lastExchange.ts";
import { FilesLeftOut, takeFileList, type TalkFiles } from "./talkFiles.ts";

/**
 * Making a local conversation fit the model's context window when it has grown past it.
 *
 * `node-llama-cpp` does this itself, before each step of a reply, but its own way of doing
 * it (3.22) cannot be used with tools. It measures the conversation without the tools'
 * descriptions and then checks the result with them. With the several thousand tokens her
 * tools take on a 16k window, the first turn that needs anything set aside is measured as
 * fitting, nothing is set aside, and the check throws "The default context shift strategy
 * did not return a history that fits the context size". He sees that and gets no reply.
 * It also never shortens the newest tool result, which can be the one that does not fit.
 *
 * So the local sessions are given the way below instead. It measures exactly as the
 * library's check does, tools included, and sets things aside in this order:
 *  1. the tool results (and long tool arguments) of earlier turns, oldest first;
 *  2. earlier turns themselves, oldest first, and the notes on what was before them last;
 *  3. this turn's earlier tool results and long arguments, oldest first;
 *  4. the end of this turn's newest tool result;
 *  5. the end of his message.
 * What is left of the talk says how many turns went, and which files came up in them.
 * Her instructions are never touched. Only the copy the model reads is shortened: the
 * conversation she keeps is left whole.
 */

/** The tools offered with the message being answered, as the chat wrapper writes them out. */
interface OfferedTools {
  functions?: ChatModelFunctions;
  documentFunctionParams?: boolean;
  /** Told what is left of the calls when the conversation was shortened (`ClusterTurnLedger`). */
  ledger?: CallKeeper;
}

interface CallKeeper {
  shortenedTo(
    messages: readonly { tool_calls: { function: { name: string; arguments: string } }[] }[],
  ): void;
}

/** Which tools the reply now being written was offered; see `withToolAwareContextFit`. */
const offeredNow = new AsyncLocalStorage<OfferedTools>();

/** A result or argument list shorter than this is left as it is. */
const SHORTEN_ABOVE_CHARS = 600;
/** How much of an earlier result is kept when it is shortened. */
const EARLIER_KEEP_CHARS = 300;
/** The least kept of the newest result or of his message, however tight the window. */
const LEAST_KEEP_CHARS = 400;

const EARLIER_RESULT_NOTE =
  "\n…[the rest of this earlier result was set aside to fit the context window]";
const EARLIER_PARAMS = { _setAside: "long arguments set aside to fit the context window" };
/** An argument up to this long stays: the path of a file whose text goes. */
const SHORT_ARGUMENT_CHARS = 200;

/** What the library hands a context-shift strategy. */
export interface ContextFitRequest {
  chatHistory: readonly ChatHistoryItem[];
  maxTokensCount: number;
  tokenizer: Tokenizer;
  chatWrapper: ChatWrapper;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value) ?? String(value);
}

function cutNote(omitted: number): string {
  return `\n…[${omitted} more characters cut to fit the context window]`;
}

function calls(item: ChatHistoryItem | undefined): ChatModelFunctionCall[] {
  if (item?.type !== "model") return [];
  return item.response.filter(
    (part): part is ChatModelFunctionCall =>
      typeof part === "object" && part.type === "functionCall",
  );
}

/** The arguments without the long ones. Without its path, nothing said which file a declined call was for. */
function withoutLongArguments(params: unknown): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return { ...EARLIER_PARAMS };
  const short = Object.entries(params).filter(([, value]) => asText(value).length <= SHORT_ARGUMENT_CHARS);
  const kept = { ...Object.fromEntries(short), ...EARLIER_PARAMS };
  return JSON.stringify(kept).length <= SHORTEN_ABOVE_CHARS ? kept : { ...EARLIER_PARAMS };
}

function parsedArguments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * Shortens one earlier call's result and long arguments. True if anything changed.
 * The arguments' raw text goes with them, so the call is written out again from what is kept.
 */
function shortenEarlierCall(call: ChatModelFunctionCall): boolean {
  let changed = false;
  const result = asText(call.result);
  if (result.length > SHORTEN_ABOVE_CHARS) {
    call.result = `${result.slice(0, EARLIER_KEEP_CHARS)}${EARLIER_RESULT_NOTE}`;
    changed = true;
  }
  if (asText(call.params).length > SHORTEN_ABOVE_CHARS) {
    call.params = withoutLongArguments(call.params) as ChatModelFunctionCall["params"];
    delete call.rawCall;
    changed = true;
  }
  return changed;
}

/**
 * Where to cut `text` so that at most `most` stays: after a line, a sentence or a word, whichever
 * of these the last fifth has. "costs 9" of "costs 920" is a figure nobody gave. After a figure
 * comes what it counts, and "7." may be the number of a point or "am 2." half a date, so it
 * does not end there if it can end before.
 */
function cleanCut(text: string, most: number): number {
  const least = Math.floor(most * 0.8);
  const line = text.lastIndexOf("\n", most);
  if (line >= least) return line;
  let word = -1;
  let space = -1;
  for (let at = most; at >= least && at > 0; at -= 1) {
    const isSpace = text[at] === " ";
    const isAfterFigure = /\d[.,:]?$/.test(text.slice(Math.max(0, at - 2), at));
    if (text[at - 1] === "。" || (isSpace && !isAfterFigure && /[.!?]/.test(text[at - 1] ?? ""))) return at;
    if (isSpace && !isAfterFigure && word === -1) word = at;
    if (isSpace && space === -1) space = at;
  }
  return [word, space].find((at) => at !== -1) ?? most;
}

/**
 * The longest start of `text` that still fits, at least `LEAST_KEEP_CHARS`, found by halving.
 * `fitsWith` is told the text to try; the last text tried that fits is left in place.
 */
function cutToFit(text: string, fitsWith: (candidate: string) => boolean): void {
  if (text.length <= LEAST_KEEP_CHARS) return;
  const keeping = (keep: number): string => `${text.slice(0, keep)}${cutNote(text.length - keep)}`;
  let low = LEAST_KEEP_CHARS;
  if (!fitsWith(keeping(low))) return;
  let high = text.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fitsWith(keeping(middle))) low = middle;
    else high = middle - 1;
  }
  if (!fitsWith(keeping(cleanCut(text, low)))) fitsWith(keeping(low));
}

/**
 * Returns a copy of `chatHistory` shortened so that, written out with the tools on offer,
 * it comes to at most `maxTokensCount` tokens; as near as it can get when it cannot.
 */
export function fitChatHistory(
  request: ContextFitRequest,
  offered: OfferedTools = {},
): ChatHistoryItem[] {
  const { maxTokensCount, tokenizer, chatWrapper } = request;
  // Counted exactly as the library's own check counts it.
  const tokens = (history: readonly ChatHistoryItem[]): number =>
    chatWrapper
      .generateContextState({
        chatHistory: [...history],
        ...(offered.functions ? { availableFunctions: offered.functions } : {}),
        ...(offered.documentFunctionParams === undefined
          ? {}
          : { documentFunctionParams: offered.documentFunctionParams }),
      })
      .contextText.tokenize(tokenizer).length;
  const history: ChatHistoryItem[] = request.chatHistory.map((item) => structuredClone(item));
  let list = "";
  const fits = (): boolean => tokens(history) + (list ? tokenizer(list).length : 0) <= maxTokensCount;
  if (fits()) return history;

  const start = history[0]?.type === "system" ? 1 : 0;
  const noted = history[start];
  const hasNotes = noted?.type === "user" && isTalkNotes(noted.text) && history[start + 1]?.type === "model";
  const first = hasNotes ? start + 2 : start;
  const lastUser = (): number => history.findLastIndex((item) => item.type === "user");

  // 1. Earlier turns' tool results and long arguments, oldest first.
  for (let index = first; index < lastUser(); index += 1) {
    for (const call of calls(history[index])) {
      if (shortenEarlierCall(call) && fits()) return history;
    }
  }

  // 2. Earlier turns themselves, oldest first. A turn runs from one of his messages to the next.
  // The files are read from the calls as they were: the ones here may have lost their paths by now.
  const whole = request.chatHistory;
  const room = roomForList(maxTokensCount - tokens(history.slice(0, start)));
  const fitsRoom = (text: string): boolean => tokenizer(text).length <= room;
  let files = FilesLeftOut.after(hasNotes ? filesInNotes(noted.text) : null);
  let turns = 0;
  let gone = first;
  const withNotice = (at: number): ChatHistoryItem[] => {
    const item = history[at];
    if (item?.type === "user") item.text = `${leftOutNotice(turns, list)}\n\n${item.text}`;
    return history;
  };
  while (lastUser() > first) {
    let end = first + 1;
    while (end < lastUser() && history[end]?.type !== "user") end += 1;
    if (end === lastUser() && hasAnswer(history.slice(first, end))) {
      // "How much is that together?" is on what she just answered. The text she read for it can go.
      for (const call of history.slice(first, end).flatMap((item) => calls(item))) {
        call.result = inPlaceOf(asText(call.result), call.name);
      }
      if (fits()) return list ? withNotice(first) : history;
      const hers = history.slice(first, end).findLast((item) => item.type === "model");
      const answer = hers?.response.findLastIndex((part) => typeof part === "string" && part.trim() !== "") ?? -1;
      if (hers && answer !== -1) {
        cutToFit(asText(hers.response[answer]), (candidate) => {
          hers.response[answer] = candidate;
          return fits();
        });
      }
      if (fits()) return list ? withNotice(first) : history;
    }
    history.splice(first, end - first);
    files = files.and(whole.slice(gone, gone + end - first));
    gone += end - first;
    turns += 1;
    list = files.text(fitsRoom);
    if (fits()) return list ? withNotice(first) : history;
  }
  // The notes hold more than the names of the files after them.
  list = "";
  if (hasNotes && !fits()) {
    history.splice(start, first - start);
    list = files.andTheNotes().text(fitsRoom);
    turns += 1;
    if (fits()) return list ? withNotice(start) : history;
  }
  list = "";
  if (fits()) return history;

  // 3. This turn's earlier tool results and long arguments, oldest first; the newest stays whole.
  const turn = history.slice(Math.max(start, lastUser()));
  const thisTurnCalls = turn.flatMap((item) => calls(item));
  const newest = thisTurnCalls.at(-1);
  for (const call of thisTurnCalls.slice(0, -1)) {
    if (shortenEarlierCall(call) && fits()) return history;
  }

  // 4. The end of the newest tool result.
  if (newest) {
    cutToFit(asText(newest.result), (candidate) => {
      newest.result = candidate;
      return fits();
    });
    if (fits()) return history;
  }

  // 5. The end of his message.
  const message = history[lastUser()];
  if (message?.type === "user") {
    cutToFit(message.text, (candidate) => {
      message.text = candidate;
      return fits();
    });
  }
  return history;
}

const hasAnswer = (exchange: readonly ChatHistoryItem[]): boolean =>
  exchange.some((item) => item.type === "model" && item.response.some((part) => typeof part === "string" && part.trim() !== ""));

/** The strategy given to the local sessions, in place of the library's own. */
const fitStrategy: NonNullable<LlamaChatSessionContextShiftOptions["strategy"]> = (request) => {
  const offered = offeredNow.getStore() ?? {};
  const chatHistory = fitChatHistory(request, offered);
  offered.ledger?.shortenedTo(
    chatHistory.map((item) => ({
      tool_calls: calls(item).map(({ name, params }) => ({
        function: { name, arguments: JSON.stringify(params ?? {}) },
      })),
    })),
  );
  return { chatHistory, metadata: null };
};

function offeredIn(
  options:
    | {
        functions?: ChatModelFunctions;
        documentFunctionParams?: boolean;
        repeatedCalls?: { readonly ledger?: CallKeeper };
      }
    | undefined,
): OfferedTools {
  return {
    ...(options?.repeatedCalls?.ledger ? { ledger: options.repeatedCalls.ledger } : {}),
    ...(options?.functions ? { functions: options.functions } : {}),
    ...(options?.documentFunctionParams === undefined
      ? {}
      : { documentFunctionParams: options.documentFunctionParams }),
  };
}

/**
 * Builds a local session that fits its conversation to the window the way above.
 *
 * The library does not tell a strategy which tools are on offer, so each reply and each
 * decision the session is asked for carries its tools along with it, where the strategy
 * can find them while that reply is being written (and only that one, if two overlap).
 */
export function withToolAwareContextFit<Session extends LlamaChatSession>(
  create: (contextShift: LlamaChatSessionContextShiftOptions) => Session,
): Session {
  const session = create({ strategy: fitStrategy });
  type PromptFn = LlamaChatSession["prompt"];
  type PromptWithMeta = LlamaChatSession["promptWithMeta"];
  type Decide = LlamaChatSession["decide"];
  const promptWithMeta = session.promptWithMeta.bind(session);
  const decide = session.decide.bind(session);
  const promptCarryingTools = (...args: Parameters<PromptWithMeta>): ReturnType<PromptWithMeta> =>
    offeredNow.run(offeredIn(args[1]), () => promptWithMeta(...args));
  const promptWithTruncationHandling = async (
    promptText: Parameters<PromptFn>[0],
    options?: Parameters<PromptFn>[1],
  ): Promise<string> => {
    const meta = await promptCarryingTools(promptText, options);
    let combined = meta.responseText;
    if (meta.stopReason === "maxTokens" && !options?.signal?.aborted) {
      const notice = "\n\n[Note: This reply was truncated at the output token limit.]";
      if (meta.responseText.trim().length > 0) {
        const contOptions = {
          ...(options ?? {}),
          functions: undefined,
        } as Parameters<PromptWithMeta>[1];
        const cont = await promptCarryingTools(
          "Your previous reply was cut off at the output token limit. Continue cleanly from exactly where you stopped without repeating earlier text.",
          contOptions,
        );
        combined += cont.responseText;
        if (cont.stopReason === "maxTokens" || cont.responseText.trim().length === 0) {
          combined += notice;
          options?.onTextChunk?.(notice);
        }
      } else {
        combined += notice;
        options?.onTextChunk?.(notice);
      }
    }
    return combined;
  };
  const decideCarryingTools = (...args: Parameters<Decide>): ReturnType<Decide> =>
    offeredNow.run(offeredIn(args[1]), () => decide(...args));
  session.promptWithMeta = promptCarryingTools as PromptWithMeta;
  session.prompt = promptWithTruncationHandling as PromptFn;
  session.decide = decideCarryingTools as Decide;
  return session;
}

/** True when an error body or message reports a context-window / prompt-too-long overflow. */
export function isContextOverflowText(text: string): boolean {
  return /exceed_context_size_error|exceeds the available context size|context_length_exceeded|maximum context length|too many tokens|prompt is too long|input is too long|context length exceeded|context window exceeded|too long for (?:the )?(?:context|model)/i.test(
    text,
  );
}

/** True for the library's or HTTP backend's errors that mean the conversation could not be made to fit. */
export function isContextOverflow(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return (
    /did not return a history that fits the context size|failed to compress chat history|is too small to fit the context shift size/i.test(
      text,
    ) || isContextOverflowText(text)
  );
}

/** Structural wire message shape shared across OpenAI-compatible and managed `llama-server` sessions. */
export interface WireContextMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | readonly unknown[] | null;
  reasoning_content?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
}

export interface WireContextFitResult<T extends WireContextMessage = WireContextMessage> {
  messages: T[];
  trimmed: boolean;
  droppedTurns: number;
  estimatedTokens: number;
  /** What it was made to fit into. */
  budget: number;
  /** True when Stage 0 pre-rot Context Folding compressed completed sub-trajectories. */
  folded?: boolean;
  foldedBranches?: number;
  foldTokensSaved?: number;
}

export interface WireContextFitOptions {
  /** Pre-rot active context ceiling in tokens (default `DEFAULT_PRE_ROT_CONTEXT_TOKENS = 32_768`). */
  preRotCeilingTokens?: number;
  /** Enable Stage 0 structured sub-trajectory Context Folding before destructive trimming. */
  enableContextFolding?: boolean;
  /** How many tokens a request comes to; `estimateWireTokens` when not given. */
  count?: (messages: readonly WireContextMessage[], tools: readonly unknown[]) => number;
  /** Where the conversation was cut before, so that it is cut there again; written to. */
  cut?: ContextCut;
  /** The most the turn he is in may take, where it alone is over the limit for a request. */
  mostForTurn?: number;
  /** Tokens to leave free in it. What is folded and what is not does not depend on them. */
  spare?: number;
}

/** How far a conversation was cut, in messages after the instructions, and which conversation. */
interface CutMade {
  readonly dropped: number;
  readonly shortened: number;
  /** Tells whether the messages up to there are still the same. */
  readonly of: string;
}

/** Which finished tool work was folded, by where it begins among the messages. */
interface FoldsMade {
  readonly starts: readonly number[];
  readonly end: number;
  /** Tells whether the messages up to the last of it are still the same. */
  readonly of: string;
}

/**
 * Remembers where a conversation was cut from one request to the next.
 *
 * A server reads on from where a request differs from the one before. A conversation cut to just
 * what fits is cut a little further with every message, so all of what is left is read each time.
 * With this it is cut well below the limit once, and at the same place until it is full again.
 */
export class ContextCut {
  made: CutMade | null = null;
  folds: FoldsMade | null = null;
}

/** The share of the room for earlier exchanges that a cut leaves filled. */
const CUT_TO = 0.6;

/** The messages as they are read; the ids of tool calls are not. */
function digestOf(messages: readonly WireContextMessage[]): string {
  const hash = createHash("sha256");
  for (const { role, content, tool_calls: made } of messages) {
    const calls = made?.map((call) => [call.function.name, call.function.arguments]);
    hash.update(JSON.stringify([role, content, calls]));
  }
  return hash.digest("base64");
}

/** True when an HTTP wire backend error reports a context-window overflow (e.g. `exceed_context_size_error`). */
export function isWireContextOverflowError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /returned HTTP (?:400|413|422)/i.test(msg) && isContextOverflowText(msg);
}

/** Extracts an exact server-reported token context limit from an HTTP 400 error body when present. */
export function parseReportedContextLimit(error: unknown): number | null {
  const msg = error instanceof Error ? error.message : String(error);
  const match =
    /available context size\s*\(\s*(\d+)\s*tokens?\s*\)|maximum context length is\s*(\d+)\s*tokens/i.exec(
      msg,
    );
  const parsed = Number(match?.[1] ?? match?.[2] ?? 0);
  return Number.isFinite(parsed) && parsed >= 1_024 ? parsed : null;
}

/** How large the server found a request it refused, when its error says so. */
export function parseReportedRequestTokens(error: unknown): number | null {
  const msg = error instanceof Error ? error.message : String(error);
  const parsed = Number(/request\s*\(\s*(\d+)\s*tokens?\s*\)/i.exec(msg)?.[1] ?? 0);
  return parsed > 0 ? parsed : null;
}

/**
 * Conservative char-per-token divisors calibrated against live Qwen3.5-9B BPE on unified main:
 * - Wire messages (system + user/assistant/tool text): keep conservative `3.5` chars/token so
 *   prose, CJK turns, and Stage 0 folding thresholds remain strictly conservative.
 * - Repetitive OpenAI JSON tool schemas (`JSON.stringify(tools)`): `3.8` ASCII chars/token
 *   (`1.6` for non-ASCII descriptions). Combined with `3.5` on `system` (`14,213` chars -> `4,061`
 *   est vs `3,516` real BPE), `system + 45 tools` (`31,224` JSON chars) estimates `12,278` tokens
 *   vs `~12,127` real BPE (`+151` conservative safety buffer) while leaving `~829` tokens of
 *   headroom under 16K `targetInput = 13,107` so full-tool follow-through retries never drop Turn 0.
 */
const MESSAGE_CHARS_PER_TOKEN = 3.5;
const MESSAGE_NON_ASCII_CHARS_PER_TOKEN = 1.6;
const MESSAGE_CJK_CHARS_PER_TOKEN = 0.85;
const MESSAGE_ASTRAL_CHARS_PER_TOKEN = 0.65;
const TOOL_SCHEMA_ASCII_CHARS_PER_TOKEN = 3.8;
const TOOL_SCHEMA_NON_ASCII_CHARS_PER_TOKEN = 1.6;

function isCjkCodeUnit(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/**
 * Estimates tokens for arbitrary text in O(N) time without undercounting CJK/Japanese/Chinese
 * or astral characters (pure ASCII stays exact at `3.5` chars/token).
 */
export function estimateTextTokensRaw(text: string): number {
  let ascii = 0;
  let cjk = 0;
  let astral = 0;
  let otherNonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      ascii += 1;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      astral += 1;
      i += 1;
    } else if (isCjkCodeUnit(code)) {
      cjk += 1;
    } else {
      otherNonAscii += 1;
    }
  }
  return (
    ascii / MESSAGE_CHARS_PER_TOKEN +
    cjk / MESSAGE_CJK_CHARS_PER_TOKEN +
    astral / MESSAGE_ASTRAL_CHARS_PER_TOKEN +
    otherNonAscii / MESSAGE_NON_ASCII_CHARS_PER_TOKEN
  );
}

export function estimateTextTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(estimateTextTokensRaw(text));
}

/**
 * What is kept for a picture at least, and for one whose size is not known. Vision models read a
 * square of the picture as one token: 32 by 32 pixels for the ones she comes with (Qwen3.5 and
 * 3.8), 28 by 28 for a Qwen2.5-VL. A screen of 1,280 by 800 takes 1,002 or 1,336 with the marks
 * around it.
 */
const LEAST_PICTURE_TOKENS = 1_336;
const PICTURE_SQUARE_PX = 32;
/** A picture that would take more is made smaller by llama.cpp until it does not. */
const MOST_PICTURE_TOKENS = 4_096;
/** Where a PNG names its size: its first 24 bytes, which are 32 letters of base64. */
const PNG_SIZE = /^data:image\/png;base64,(iVBORw0KGgo[A-Za-z0-9+/]{21})/;

/** What a picture takes of the context, by its size in pixels; the size of its data says nothing. */
export function estimatePictureTokens(url: string): number {
  const start = PNG_SIZE.exec(url)?.[1];
  if (start === undefined) return LEAST_PICTURE_TOKENS;
  const header = Buffer.from(start, "base64");
  const squares = (pixels: number): number => Math.ceil(pixels / PICTURE_SQUARE_PX);
  const tokens = squares(header.readUInt32BE(16)) * squares(header.readUInt32BE(20));
  return Math.min(MOST_PICTURE_TOKENS, Math.max(LEAST_PICTURE_TOKENS, tokens)) + 2;
}

function wireContentTokens(content: WireContextMessage["content"]): number {
  if (typeof content === "string") return estimateTextTokensRaw(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (typeof part === "object" && part !== null) {
      const rec = part as Record<string, unknown>;
      if (typeof rec["text"] === "string") {
        total += estimateTextTokensRaw(rec["text"]);
      } else if (rec["type"] === "image_url") {
        const url = (rec["image_url"] as { url?: unknown } | undefined)?.url;
        total += estimatePictureTokens(typeof url === "string" ? url : "");
      } else if (rec["type"] === "input_audio") {
        total += 1_536 / MESSAGE_CHARS_PER_TOKEN;
      }
    }
  }
  return total;
}

function estimateToolSchemaTokens(tools: readonly unknown[]): number {
  if (tools.length === 0) return 0;
  const serialized = JSON.stringify(tools);
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < serialized.length; i += 1) {
    if (serialized.charCodeAt(i) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return (
    ascii / TOOL_SCHEMA_ASCII_CHARS_PER_TOKEN +
    nonAscii / TOOL_SCHEMA_NON_ASCII_CHARS_PER_TOKEN
  );
}

/**
 * Conservative token estimate for wire messages plus offered tool JSON schemas.
 * Keeps ASCII `messages` at `3.5` chars/token while weighting CJK/non-ASCII/astral code points
 * conservatively and keeping the calibrated divisor (`3.8` ASCII, `1.6` non-ASCII) for tool schemas.
 */
export function estimateWireTokens(
  messages: readonly WireContextMessage[],
  tools: readonly unknown[] = [],
): number {
  let msgTokens = 0;
  for (const msg of messages) {
    msgTokens += 16 / MESSAGE_CHARS_PER_TOKEN + wireContentTokens(msg.content);
    if (typeof msg.reasoning_content === "string") {
      msgTokens += estimateTextTokensRaw(msg.reasoning_content);
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        msgTokens +=
          24 / MESSAGE_CHARS_PER_TOKEN +
          estimateTextTokensRaw(tc.function?.name ?? "") +
          estimateTextTokensRaw(tc.function?.arguments ?? "");
      }
    }
  }
  return Math.ceil(msgTokens + estimateToolSchemaTokens(tools));
}

/** What the notes on the older part of a talk begin with (`compaction.ts`). */
export const EARLIER_MARK = "[earlier]";

function isTalkNotes(text: string): boolean {
  return text.startsWith(EARLIER_MARK);
}

function droppedNotice(turns: number): string {
  return `[Note: ${turns} earlier turn(s) were compacted to stay within the model context window.]`;
}

/** With `list`, the files that came up in them (`talkFiles.ts`). */
function leftOutNotice(turns: number, list: string): string {
  return list ? `${droppedNotice(turns)}\n${list}` : droppedNotice(turns);
}

/** What the list of files may take of the room for the talk, and at most, in tokens. */
const LIST_SHARE = 1 / 8;
const LEAST_FOR_LIST = 150;
const MOST_FOR_LIST = 400;

function roomForList(forTheTalk: number): number {
  return Math.min(MOST_FOR_LIST, Math.max(LEAST_FOR_LIST, Math.floor(forTheTalk * LIST_SHARE)));
}

/** The app's own list at the head of the notes, or of a message that was told of dropped turns. */
function filesInNotes(text: string): TalkFiles {
  return takeFileList(text.slice(text.indexOf("\n") + 1)).list;
}

const noticeTokens = (turns: number, list: string): number => estimateTextTokens(leftOutNotice(turns, list)) + 2;

function textOf(message: WireContextMessage | undefined): string {
  return typeof message?.content === "string" ? message.content : "";
}

/** The calls of some messages, as the talk keeps them. */
function callsIn(messages: readonly WireContextMessage[]): ChatHistoryItem[] {
  const answers = new Map(messages.map((message) => [message.role === "tool" ? message.tool_call_id : undefined, message.content]));
  return messages.flatMap(({ tool_calls: made }) =>
    made === undefined
      ? []
      : [
          {
            type: "model" as const,
            response: made.map(({ id, function: { name, arguments: params } }) => ({
              type: "functionCall" as const,
              name,
              params: parsedArguments(params) as ChatModelFunctionCall["params"],
              result: answers.get(id) ?? "",
            })),
          },
        ],
  );
}

/** A message as it was before it was told how many turns were dropped ahead of it. */
export function withoutDroppedNotice(text: string): string {
  const turns = /^\[Note: (\d+) earlier turn/.exec(text)?.[1];
  if (turns === undefined) return text;
  const notice = droppedNotice(Number(turns));
  if (text.startsWith(`${notice}\n\n`)) return text.slice(notice.length + 2);
  // The list below it has no empty line in it.
  const isListed = text.startsWith(`${notice}\n`) && takeFileList(text.slice(notice.length + 1)).list.files.length > 0;
  const end = isListed ? text.indexOf("\n\n") : -1;
  return end === -1 ? text : text.slice(end + 2);
}

/** Shortens an earlier message's tool output, long arguments and reasoning. True if anything changed. */
function shortenEarlierMessage(m: WireContextMessage): boolean {
  if (m.role === "tool") {
    if (typeof m.content !== "string" || m.content.length <= SHORTEN_ABOVE_CHARS) return false;
    m.content = `${m.content.slice(0, EARLIER_KEEP_CHARS)}${EARLIER_RESULT_NOTE}`;
    return true;
  }
  if (m.role !== "assistant") return false;
  let changed = false;
  if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 200) {
    m.reasoning_content = "";
    changed = true;
  }
  for (const tc of m.tool_calls ?? []) {
    if (
      typeof tc.function?.arguments === "string" &&
      tc.function.arguments.length > SHORTEN_ABOVE_CHARS
    ) {
      tc.function.arguments = JSON.stringify(withoutLongArguments(parsedArguments(tc.function.arguments)));
      changed = true;
    }
  }
  return changed;
}

/**
 * Non-destructively fits OpenAI / managed `llama-server` wire messages into `maxInputTokens`
 * counting the offered tool schemas. When already within budget, returns a shallow reference
 * copy with byte-identical prefix so slot KV cache reuse stays untouched.
 *
 * Trimming hierarchy matches `fitChatHistory`:
 *  1. Earlier turns' bulky `role: "tool"` outputs, long assistant `tool_calls` arguments, and reasoning;
 *  2. Oldest complete non-system turn groups (leaving a concise omission notice), and the notes on
 *     what was before them last;
 *  3. Current turn's earlier `role: "tool"` outputs and long arguments (keeping the newest tool whole);
 *  4. Binary-search trim of the newest `role: "tool"` output (down to `LEAST_KEEP_CHARS`);
 *  5. Binary-search trim of the active `user` message (down to `LEAST_KEEP_CHARS`).
 */
export function fitWireMessagesToContext<T extends WireContextMessage>(
  messages: readonly T[],
  tools: readonly unknown[],
  maxInputTokens: number,
  options?: WireContextFitOptions,
): WireContextFitResult<T> {
  const most = Math.max(1_024, Math.floor(maxInputTokens));
  let budget = Math.max(1_024, most - Math.floor(options?.spare ?? 0));
  const cut = options?.cut;
  const preRotCeiling = options?.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS;
  const count = options?.count ?? estimateWireTokens;
  const initialTokens = count(messages, tools);

  // Stage 0 (FoldAgent 32K Pre-Rot Context Folding): compress completed multi-step tool
  // sub-trajectories into structured `<folded_branch>` digests before destructive truncation
  // whenever active context exceeds the 32K pre-rot ceiling OR folding is explicitly enabled.
  const shouldAttemptFold =
    options?.enableContextFolding === true || initialTokens > preRotCeiling;
  let workingMessages: readonly T[] = messages;
  let folded = false;
  let foldedBranches = 0;
  let foldTokensSaved = 0;

  if (shouldAttemptFold) {
    const before = cut?.folds ?? null;
    const foldRes = foldWireSubTrajectories(messages, {
      preRotCeilingTokens: preRotCeiling,
      maxInputTokens: most,
      tools,
      forceFold: initialTokens > budget,
      foldAgain:
        before !== null && digestOf(messages.slice(0, before.end)) === before.of
          ? before.starts
          : [],
    });
    if (foldRes.folded) {
      if (cut) {
        const starts = foldRes.foldedBranches.map((branch) => branch.startedAtStep);
        const last = foldRes.foldedBranches.at(-1);
        const end = 1 + (last?.foldedAtStep ?? last?.startedAtStep ?? -1);
        cut.folds = {
          starts,
          end,
          of: digestOf(messages.slice(0, end)),
        };
      }
      workingMessages = foldRes.messages;
      folded = true;
      foldedBranches = foldRes.branchesFolded;
      foldTokensSaved = foldRes.tokensSaved;
    }
  }

  const start = workingMessages[0]?.role === "system" ? 1 : 0;
  const noted = workingMessages[start];
  const hasNotes =
    noted?.role === "user" &&
    typeof noted.content === "string" &&
    isTalkNotes(noted.content) &&
    workingMessages[start + 1]?.role === "assistant" &&
    workingMessages.length > start + 2;
  // The notes on the older part of the talk hold more of it than any one exchange after them.
  let first = hasNotes ? start + 2 : start;
  const before = cut?.made ?? null;
  const sameCut =
    before !== null &&
    workingMessages.length > first + Math.max(before.dropped, before.shortened) &&
    digestOf(
      workingMessages.slice(first, first + Math.max(before.dropped, before.shortened)),
    ) === before.of
      ? before
      : null;

  const afterFoldTokens = folded ? count(workingMessages, tools) : initialTokens;
  if (afterFoldTokens <= budget && sameCut === null) {
    return {
      messages: [...workingMessages],
      trimmed: folded,
      droppedTurns: 0,
      estimatedTokens: afterFoldTokens,
      budget,
      ...(folded ? { folded, foldedBranches, foldTokensSaved } : {}),
    };
  }

  const wire: T[] = workingMessages.map((msg) => structuredClone(msg));
  // What is dropped is said with the files that came up in it, read from the calls as they were:
  // the ones here may be folded or have lost their paths by now.
  let room: number | undefined;
  const fitsRoom = (text: string): boolean =>
    estimateTextTokens(text) <= (room ??= roomForList(most - count(wire.slice(0, start), tools)));
  const oldest = textOf(messages[first]);
  let files = FilesLeftOut.after(
    hasNotes ? filesInNotes(textOf(noted)) : null,
    withoutDroppedNotice(oldest) === oldest ? undefined : filesInNotes(oldest),
  );
  let gone = first;
  let list = "";
  /** What stands in place of the exchanges dropped so far and the oldest `turns` that are left. */
  const withoutOldest = (turns = 1): { files: FilesLeftOut; gone: number; list: string } => {
    let end = gone;
    for (let turn = 0; turn < turns; turn += 1) {
      end += 1;
      while (end < messages.length && messages[end]?.role !== "user") end += 1;
    }
    const more = files.and(callsIn(messages.slice(gone, end)));
    return { files: more, gone: end, list: more.text(fitsRoom) };
  };
  const forList = (text: string): number => (text ? estimateTextTokens(leftOutNotice(droppedTurns, text)) + 2 : 0);
  const size = (): number => count(wire, tools) + forList(list);
  const fits = (): boolean => size() <= budget;
  let trimmed = folded;
  let droppedTurns = 0;
  const finishFit = (): WireContextFitResult<T> => ({
    messages: wire,
    trimmed,
    droppedTurns,
    estimatedTokens: count(wire, tools),
    budget,
    ...(folded ? { folded, foldedBranches, foldTokensSaved } : {}),
  });

  const lastUserIdx = (): number => {
    for (let i = wire.length - 1; i >= first; i -= 1) {
      if (wire[i]?.role === "user") return i;
    }
    return Math.max(first, wire.length - 1);
  };

  let droppedMessages = 0;
  let shortenedMessages = 0;
  /** 1 once only the last call of the exchange before this one is left. */
  let shortTurns = 0;
  const lastExchangeStart = (): number => {
    for (let i = lastUserIdx() - 1; i > first; i -= 1) if (wire[i]?.role === "user") return i;
    return first;
  };
  const oldestEnd = (): number => {
    const curLastUser = lastUserIdx();
    let groupEnd = first + 1;
    while (groupEnd < curLastUser && wire[groupEnd]?.role !== "user") groupEnd += 1;
    return groupEnd;
  };
  const dropOldest = (): void => {
    const groupEnd = oldestEnd();
    wire.splice(first, groupEnd - first);
    droppedMessages += groupEnd - first;
    droppedTurns += 1;
    trimmed = true;
  };

  // Cut where it was cut before.
  if (sameCut) {
    for (let i = first; i < first + sameCut.shortened; i += 1) {
      const m = wire[i];
      if (m && shortenEarlierMessage(m)) trimmed = true;
    }
    shortenedMessages = sameCut.shortened;
    while (droppedMessages < sameCut.dropped && lastUserIdx() > first) dropOldest();
    ({ files, gone, list } = withoutOldest(droppedTurns));
  }

  // What a new cut comes down to. Only what is earlier than this turn can be cut for it. A message
  // that alone takes more than a cut frees leads to another cut with the next one in any case, so
  // for it no more goes than must.
  const activeStartsAt = Math.max(first, lastUserIdx());
  const activeTokens = count([...wire.slice(0, first), ...wire.slice(activeStartsAt)], tools);
  const freed = Math.max(0, budget - activeTokens) * (1 - CUT_TO);
  const muchSaid =
    activeStartsAt === wire.length - 1 && activeTokens - count(wire.slice(0, first), tools) > freed;
  const cutTo = cut === undefined || muchSaid ? budget : budget - freed;
  const cutEnough = (): boolean => size() <= cutTo;
  const rememberCut = (): void => {
    if (!cut) return;
    const far = Math.max(droppedMessages, shortenedMessages);
    cut.made =
      far === 0
        ? null
        : {
            dropped: droppedMessages,
            shortened: shortenedMessages,
            of: digestOf(workingMessages.slice(first, first + far)),
          };
  };

  // 1. Earlier turns' verbose tool results, assistant arguments, and reasoning (oldest first).
  // The exchange before this one is shortened only as far as it must be.
  if (!fits()) {
    const lastExchange = lastExchangeStart();
    const initialLastUser = lastUserIdx();
    for (let i = first; i < initialLastUser; i += 1) {
      const m = wire[i];
      if (i >= lastExchange && fits()) break;
      if (!m || !shortenEarlierMessage(m)) continue;
      trimmed = true;
      shortenedMessages = Math.max(shortenedMessages, droppedMessages + i - first + 1);
      if (i >= lastExchange ? fits() : cutEnough()) break;
    }
  }

  // 2. Drop oldest complete non-system turn groups (never dropping the active turn, and never
  // dropping a sole short earlier turn when doing so yields negligible savings over the
  // compaction notice itself — e.g. a full-tool follow-through retry near the schema floor,
  // including a single Turn 0 with `[ship's clock]`/`[form]` or one short tool call on 16K+).
  const COMPACTION_NOTICE_FLOOR_TOKENS = budget >= 8_192 ? 220 : 92;
  // Counting goes through the whole conversation, so it is done once for each exchange dropped.
  let tokens = size();
  if (tokens > budget) {
    while (tokens > cutTo) {
      const curLastUser = lastUserIdx();
      if (curLastUser <= first) break;
      if (lastExchangeStart() === first) {
        if (tokens <= budget) break;
        const soleEarlierTokens = estimateWireTokens(wire.slice(first, curLastUser));
        if (droppedTurns === 0 && soleEarlierTokens <= COMPACTION_NOTICE_FLOOR_TOKENS) break;
        // "How much is that together?" is on what she just answered. The text she read for it can go.
        // Room that is only kept free for his next words does not cost it either.
        const short = shortExchange(wire.slice(first, curLastUser));
        const ways = [
          { exchange: short?.all ?? wire.slice(first, curLastUser), turns: 0, names: list },
          ...(short?.last ? [withoutOldest().list, ""].map((names) => ({ exchange: short.last ?? [], turns: 1, names })) : []),
        ];
        const fitsSo = ({ exchange, turns, names }: (typeof ways)[number]): boolean => {
          const notice = droppedTurns + turns > 0 ? noticeTokens(droppedTurns + turns, names) : 0;
          return count([...wire.slice(0, first), ...exchange, ...wire.slice(curLastUser)], tools) + notice <= most;
        };
        let way = ways.find(fitsSo);
        const [shortest] = ways.slice(-1);
        const answer = way || !shortest ? -1 : shortest.exchange.findLastIndex((m) => m.role === "assistant" && textOf(m).trim() !== "");
        // "Ten points with all it says on them": as much of a long answer as there is room for.
        if (shortest && answer !== -1) {
          cutToFit(textOf(shortest.exchange[answer]), (content) => {
            const shorter = { ...shortest, exchange: shortest.exchange.map((m, at) => (at === answer ? { ...m, content } : m)) };
            const isFitting = fitsSo(shorter);
            if (isFitting) way = shorter;
            return isFitting;
          });
        }
        if (way) {
          wire.splice(first, curLastUser - first, ...way.exchange);
          list = way.names;
          shortTurns = way.turns;
          trimmed = true;
          budget = most;
          tokens = size();
          break;
        }
      }
      const instead = withoutOldest();
      const without =
        count([...wire.slice(0, first), ...wire.slice(oldestEnd())], tools) + forList(instead.list);
      // A page he pasted, larger than all the cut is to free: it goes when it must.
      if (cut && tokens <= budget && tokens - without > freed) break;
      dropOldest();
      ({ files, gone, list } = instead);
      tokens = without;
    }
  }
  rememberCut();
  // The notes hold more than the names of the files after them.
  if (hasNotes && tokens > budget && list) {
    tokens -= forList(list);
    list = "";
  }
  if (
    hasNotes &&
    tokens > budget &&
    estimateWireTokens(wire.slice(start, first)) > COMPACTION_NOTICE_FLOOR_TOKENS
  ) {
    wire.splice(start, first - start);
    first = start;
    droppedTurns += 1;
    trimmed = true;
    list = files.andTheNotes().text(fitsRoom);
  }
  // What he says now goes before the names of old files.
  if (list && !fits()) list = "";
  if (droppedTurns + shortTurns > 0) {
    const notice = leftOutNotice(droppedTurns + shortTurns, list);
    list = "";
    const firstMsg = wire[first];
    if (firstMsg && firstMsg.role === "user") {
      if (typeof firstMsg.content === "string") {
        firstMsg.content = firstMsg.content ? `${notice}\n\n${firstMsg.content}` : notice;
      } else if (Array.isArray(firstMsg.content)) {
        firstMsg.content = [{ type: "text", text: `${notice}\n\n` }, ...firstMsg.content];
      } else {
        firstMsg.content = notice;
      }
    } else {
      wire.splice(first, 0, {
        role: "user",
        content: notice,
      } as T);
    }
  }
  // Nothing earlier is left to cut.
  budget = Math.max(budget, Math.floor(options?.mostForTurn ?? 0));
  if (fits()) {
    return finishFit();
  }

  // 3. Current turn's earlier tool results, reasoning, and long arguments (keep newest tool whole).
  const activeStart = Math.max(first, lastUserIdx());
  const inTurnToolIndices: number[] = [];
  for (let i = activeStart; i < wire.length; i += 1) {
    if (wire[i]?.role === "tool") inTurnToolIndices.push(i);
  }
  const newestToolIdx = inTurnToolIndices.at(-1);
  const shortenUntilFits = (indices: readonly number[]): void => {
    for (const idx of indices) {
      if (fits()) return;
      const m = wire[idx];
      if (m && shortenEarlierMessage(m)) trimmed = true;
    }
  };
  shortenUntilFits(inTurnToolIndices.slice(0, -1));
  const inTurnReplies: number[] = [];
  for (let i = activeStart; i < wire.length - 1; i += 1) {
    if (wire[i]?.role === "assistant") inTurnReplies.push(i);
  }
  shortenUntilFits(inTurnReplies);
  if (fits()) {
    return finishFit();
  }

  // 4. Binary-search trim of the newest tool result.
  if (newestToolIdx !== undefined) {
    const newestMsg = wire[newestToolIdx];
    if (newestMsg && typeof newestMsg.content === "string" && newestMsg.content.length > LEAST_KEEP_CHARS) {
      cutToFit(newestMsg.content, (candidate) => {
        newestMsg.content = candidate;
        return fits();
      });
      trimmed = true;
    }
    if (fits()) {
      return finishFit();
    }
  }

  // 5. Binary-search trim of the active user message.
  const activeUser = wire[lastUserIdx()];
  if (activeUser?.role === "user" && typeof activeUser.content === "string" && activeUser.content.length > LEAST_KEEP_CHARS) {
    cutToFit(activeUser.content, (candidate) => {
      activeUser.content = candidate;
      return fits();
    });
    trimmed = true;
  }

  return {
    messages: wire,
    trimmed,
    droppedTurns,
    estimatedTokens: count(wire, tools),
    budget,
    ...(folded ? { folded, foldedBranches, foldTokensSaved } : {}),
  };
}

/**
 * Runs FoldAgent 32K pre-rot sub-trajectory compression on `ChatHistoryItem[]` prior to
 * `fitChatHistory` so long local conversations retain structured findings instead of dropping turns.
 */
export function fitChatHistoryWithFolding(
  request: ContextFitRequest,
  offered: OfferedTools = {},
  options: { preRotCeilingTokens?: number; forceFold?: boolean } = {},
): {
  chatHistory: ChatHistoryItem[];
  folded: boolean;
  branchesFolded: number;
  tokensSaved: number;
  tainted: boolean;
} {
  const folded = foldChatHistorySubTrajectories(request.chatHistory, {
    preRotCeilingTokens: options.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
    forceFold: options.forceFold,
  });
  const fitted = fitChatHistory(
    {
      ...request,
      chatHistory: folded.chatHistory,
    },
    offered,
  );
  return {
    chatHistory: fitted,
    folded: folded.folded,
    branchesFolded: folded.branchesFolded,
    tokensSaved: folded.tokensSaved,
    tainted: folded.tainted,
  };
}

/** What he is told instead of the library's words when even the fitting above was not enough. */
export const TOO_LONG_TO_HOLD =
  "That was more than she can hold in mind at once, even with the older parts set aside. Ask again with less in it (a narrower command or a smaller file), or start a new conversation.";

/** A turn's error as he is shown it: the library's context errors in plain words, others as they are. */
export function plainTurnError(error: unknown): string {
  if (isContextOverflow(error)) return TOO_LONG_TO_HOLD;
  return error instanceof Error ? error.message : String(error);
}
