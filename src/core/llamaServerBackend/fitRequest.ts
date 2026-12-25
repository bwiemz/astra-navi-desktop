import {
  estimateWireTokens,
  fitWireMessagesToContext,
  type WireContextFitResult,
} from "../contextFit.ts";
import { DEFAULT_PRE_ROT_CONTEXT_TOKENS } from "../contextFolding.ts";
import type { PromptTokens } from "./promptTokens.ts";
import type { WireMessage } from "./types.ts";

/** How much of the context a request and the reply may take together while it is estimated. */
export const ESTIMATED_SHARE = 0.95;
const LEAST_TOKENS = 1_024;
/** The share kept for the reply, and what is left of it before his words themselves are cut. */
const FOR_REPLY = { estimated: 0.15, counted: 0.13, beforeHisWordsAreCut: 0.1 } as const;
export const DEFAULT_REPLY_TOKENS = 4_096;

export interface RequestLimits {
  readonly contextTokens: number;
  /** The most the reply may take. */
  readonly replyTokens?: number;
  readonly preRotCeilingTokens?: number;
  /** Less than usual once the server has refused a request. */
  readonly share?: number;
}

export interface FittedRequest {
  messages: WireMessage[];
  trimmed: boolean;
  droppedTurns: number;
  estimatedTokens: number;
  effectiveMaxTokens: number;
  knownCtx: number;
  folded: boolean;
  foldTokensSaved: number;
}

function replyShare({ contextTokens, replyTokens }: RequestLimits, share: number): number {
  const most = replyTokens ?? DEFAULT_REPLY_TOKENS;
  return Math.min(most, Math.max(LEAST_TOKENS, Math.floor(contextTokens * share)));
}

/** The most a request may take. Once the server counts, that is all that is not kept for the reply. */
export function mostOfRequest(limits: RequestLimits, counted: boolean): number {
  const { contextTokens, share = ESTIMATED_SHARE } = limits;
  const most =
    counted && share === ESTIMATED_SHARE
      ? contextTokens - replyShare(limits, FOR_REPLY.counted)
      : Math.floor(contextTokens * share) - replyShare(limits, FOR_REPLY.estimated);
  return Math.max(LEAST_TOKENS, most);
}

/** The least that is kept free for a message of his: a line, and what goes along with it. */
const LEAST_SPARE = 100;

/**
 * What to keep free for his next message in a request that is read before he has written it, so
 * that it is not his message for which the conversation is cut.
 */
export function spareForHisWords(messages: readonly WireMessage[], room: number): number {
  const his = messages.filter((message) => message.role === "user").slice(-3);
  const longest = Math.max(0, ...his.map((message) => estimateWireTokens([message])));
  return Math.floor(Math.max(0, Math.min(room / 3, Math.max(LEAST_SPARE, longest * 1.25))));
}

/**
 * Makes a request fit beside its reply. All that is sent for his conversation goes through here,
 * what is read ahead of his message too: the same conversation has to be cut at the same place.
 */
export async function fitRequest(
  promptTokens: PromptTokens,
  messages: readonly WireMessage[],
  tools: readonly unknown[],
  limits: RequestLimits & { readonly spare?: number },
  signal?: AbortSignal,
): Promise<FittedRequest> {
  const { contextTokens, replyTokens = DEFAULT_REPLY_TOKENS, spare = 0 } = limits;
  const counted =
    (await promptTokens.prepare(messages, tools, mostOfRequest(limits, false) - spare, signal)) &&
    promptTokens.fixed(messages, tools) !== null;
  const most = mostOfRequest(limits, counted);
  const mostForTurn = counted
    ? Math.max(most, contextTokens - replyShare(limits, FOR_REPLY.beforeHisWordsAreCut))
    : most;
  const fitTo = (less: number): WireContextFitResult<WireMessage> =>
    fitWireMessagesToContext(messages, tools, most - less, {
      preRotCeilingTokens: limits.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
      enableContextFolding: true,
      count: (list, offered) => promptTokens.count(list as WireMessage[], offered),
      cut: promptTokens.cut,
      mostForTurn: mostForTurn - less,
      spare,
    });
  let fit = fitTo(0);
  // A text cut short is judged by the density of the whole until the server has counted what is
  // left of it. If that is not enough, the next cut makes up for the rest.
  for (let round = 0, over = 0; fit.trimmed && round < 3; round += 1) {
    const allowed = fit.budget + over;
    await promptTokens.prepare(fit.messages, tools, allowed, signal);
    const excess = promptTokens.count(fit.messages, tools) - allowed;
    if (excess <= 0) break;
    if (round > 0) over += excess;
    fit = fitTo(over);
  }
  const estimatedTokens = promptTokens.count(fit.messages, tools);
  const headroom = Math.max(512, contextTokens - estimatedTokens - 256);
  return {
    messages: fit.messages,
    trimmed: fit.trimmed,
    droppedTurns: fit.droppedTurns,
    estimatedTokens,
    effectiveMaxTokens: Math.max(512, Math.min(replyTokens, Math.floor(headroom))),
    knownCtx: contextTokens,
    folded: fit.folded === true,
    foldTokensSaved: fit.foldTokensSaved ?? 0,
  };
}
