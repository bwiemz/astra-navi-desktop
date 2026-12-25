import type { Slot0ThinkingFlushGuard } from "../ttcRouter.ts";
import { chatSlotOf } from "./chatSlot.ts";
import { promptTokensOf } from "./promptTokens.ts";
import type { RunningConnection, WireMessage } from "./types.ts";

/**
 * The slot for a request that is no part of his conversation (`ChatSlot.forOther`). What it takes
 * is counted by the server where that decides: an estimate that is too high would have it put his
 * conversation out of its slot though both fit, and one that is too low would have it cleared.
 */
export async function slotForOther(
  host: { readonly fetchImpl: typeof fetch; readonly slot0FlushGuard: Slot0ThinkingFlushGuard },
  conn: RunningConnection,
  messages: readonly WireMessage[],
  maxTokens: number,
  tools: readonly unknown[] = [],
  signal?: AbortSignal,
): Promise<number> {
  const chat = chatSlotOf(conn);
  const room = chat.roomBeside(conn);
  const tokens =
    room === null
      ? 0
      : await promptTokensOf(conn, host.fetchImpl).alone(messages, tools, room - maxTokens, signal);
  return chat.forOther(conn, host.slot0FlushGuard, tokens + maxTokens);
}
