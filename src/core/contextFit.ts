import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ChatHistoryItem,
  ChatModelFunctionCall,
  ChatModelFunctions,
  ChatWrapper,
  LlamaChatSession,
  LlamaChatSessionContextShiftOptions,
  Tokenizer,
} from "node-llama-cpp";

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
 *  2. earlier turns themselves, oldest first;
 *  3. this turn's earlier tool results and long arguments, oldest first;
 *  4. the end of this turn's newest tool result;
 *  5. the end of his message.
 * Her instructions are never touched. Only the copy the model reads is shortened: the
 * conversation she keeps is left whole.
 */

/** The tools offered with the message being answered, as the chat wrapper writes them out. */
interface OfferedTools {
  functions?: ChatModelFunctions;
  documentFunctionParams?: boolean;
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
    call.params = { ...EARLIER_PARAMS };
    delete call.rawCall;
    changed = true;
  }
  return changed;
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
  fitsWith(keeping(low));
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
  const fits = (): boolean => tokens(history) <= maxTokensCount;
  if (fits()) return history;

  const first = history[0]?.type === "system" ? 1 : 0;
  const lastUser = (): number => history.findLastIndex((item) => item.type === "user");

  // 1. Earlier turns' tool results and long arguments, oldest first.
  for (let index = first; index < lastUser(); index += 1) {
    for (const call of calls(history[index])) {
      if (shortenEarlierCall(call) && fits()) return history;
    }
  }

  // 2. Earlier turns themselves, oldest first. A turn runs from one of his messages to the next.
  while (lastUser() > first) {
    let end = first + 1;
    while (end < lastUser() && history[end]?.type !== "user") end += 1;
    history.splice(first, end - first);
    if (fits()) return history;
  }

  // 3. This turn's earlier tool results and long arguments, oldest first; the newest stays whole.
  const turn = history.slice(Math.max(first, lastUser()));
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

/** The strategy given to the local sessions, in place of the library's own. */
const fitStrategy: NonNullable<LlamaChatSessionContextShiftOptions["strategy"]> = (request) => ({
  chatHistory: fitChatHistory(request, offeredNow.getStore() ?? {}),
  metadata: null,
});

function offeredIn(
  options: { functions?: ChatModelFunctions; documentFunctionParams?: boolean } | undefined,
): OfferedTools {
  return {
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
  type PromptWithMeta = LlamaChatSession["promptWithMeta"];
  type Decide = LlamaChatSession["decide"];
  const promptWithMeta = session.promptWithMeta.bind(session);
  const decide = session.decide.bind(session);
  const promptCarryingTools = (...args: Parameters<PromptWithMeta>): ReturnType<PromptWithMeta> =>
    offeredNow.run(offeredIn(args[1]), () => promptWithMeta(...args));
  const decideCarryingTools = (...args: Parameters<Decide>): ReturnType<Decide> =>
    offeredNow.run(offeredIn(args[1]), () => decide(...args));
  session.promptWithMeta = promptCarryingTools as PromptWithMeta;
  session.decide = decideCarryingTools as Decide;
  return session;
}

/** True for the library's errors that mean the conversation could not be made to fit. */
export function isContextOverflow(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /did not return a history that fits the context size|failed to compress chat history|is too small to fit the context shift size/i.test(
    text,
  );
}

/** What he is told instead of the library's words when even the fitting above was not enough. */
export const TOO_LONG_TO_HOLD =
  "That was more than she can hold in mind at once, even with the older parts set aside. Ask again with less in it (a narrower command or a smaller file), or start a new conversation.";

/** A turn's error as he is shown it: the library's context errors in plain words, others as they are. */
export function plainTurnError(error: unknown): string {
  if (isContextOverflow(error)) return TOO_LONG_TO_HOLD;
  return error instanceof Error ? error.message : String(error);
}
