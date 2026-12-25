import { estimateWireTokens } from "../contextFit.ts";
import type { Slot0ThinkingFlushGuard } from "../ttcRouter.ts";
import { CHAT_SLOT_ID, type RunningConnection, type WireMessage } from "./types.ts";

/** What a slot holds after a step of his conversation. */
interface HeldChat {
  readonly slotId: number;
  /** The cells it takes: the prompt and what was written after it. */
  readonly tokens: number;
  readonly system: string;
  readonly tools: readonly unknown[];
}

/** What a picture takes of the working memory; its size in the request says nothing about it. */
const PICTURE_TOKENS = 1_500;

function pictureCount(messages: readonly WireMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) if (part.type === "image_url") count += 1;
  }
  return count;
}

export function systemTextOf(messages: readonly WireMessage[]): string {
  const first = messages[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

/**
 * Which slot of the running server holds his conversation, so that other work leaves it there.
 *
 * With `--kv-unified` all slots share one set of cells. A request that does not fit beside what
 * another slot holds makes the server clear that slot, and what it held is read again from the
 * start. A slot that is given a different prompt fares better: a server with a prompt cache
 * (`--cache-ram`) keeps the old one in memory and brings it back when he goes on.
 */
export class ChatSlot {
  private held: HeldChat | null = null;
  /** False while the slot holds only what was read ahead of his first message. */
  private talked = false;

  /** A step of a conversation ended. One without tools takes the place of nothing but its own slot's. */
  noteStep(step: {
    slotId: number;
    messages: readonly WireMessage[];
    tools: readonly unknown[];
    tokens: number;
    ahead?: boolean;
  }): void {
    const system = systemTextOf(step.messages);
    if (
      step.tools.length === 0 &&
      this.held !== null &&
      (step.slotId !== this.held.slotId || this.held.tools.length > 0)
    ) {
      return;
    }
    this.held = { slotId: step.slotId, tokens: step.tokens, system, tools: step.tools };
    this.talked = step.ahead !== true;
  }

  /** Whether some of his conversation is in a slot, and not just the part every message shares. */
  holdsConversation(): boolean {
    return this.held !== null && this.talked;
  }

  /** Whether what every message begins with is in a slot, with or without a conversation. */
  holdsAnything(): boolean {
    return this.held !== null;
  }

  /**
   * The tools a step of his conversation that may use none is sent with. The template writes the
   * tools first, so in the conversation's slot they must be the ones it was last sent with, or
   * nothing is shared. In another slot they would only take the room the conversation needs.
   * `known` is what the session has sent before; a session opened for one event has sent nothing.
   */
  toolsUnused(slotId: number, system: string, known: readonly unknown[]): readonly unknown[] {
    const held = this.held;
    if (held === null) return known;
    if (held.slotId !== slotId) return [];
    return held.system === system ? held.tools : known;
  }

  /**
   * The slot for a request that is no part of his conversation: one the conversation is not in,
   * unless the server would have to clear the conversation to make room for it.
   */
  forOther(
    conn: RunningConnection,
    guard: Slot0ThinkingFlushGuard,
    messages: readonly WireMessage[],
    maxTokens: number,
    tools: readonly unknown[] = [],
  ): number {
    const free = guard.selectSlotForStatelessVerifier(conn.parallelSlots);
    if (conn.parallelSlots < 2) {
      guard.noteSlot0Replaced();
      return free;
    }
    const held = this.held;
    const chat = held?.slotId ?? CHAT_SLOT_ID;
    const other = free !== chat ? free : chat === CHAT_SLOT_ID ? 1 : CHAT_SLOT_ID;
    const needs =
      estimateWireTokens(messages, tools) + pictureCount(messages) * PICTURE_TOKENS + maxTokens;
    const clearsChat =
      conn.kvUnified && held !== null && held.tokens + needs > conn.contextSize;
    const keepsPrompts = (conn.cacheRamMb ?? 0) > 0;
    const slot = clearsChat && keepsPrompts ? chat : other;
    if (clearsChat && !keepsPrompts) this.held = null;
    if (slot === CHAT_SLOT_ID || (clearsChat && chat === CHAT_SLOT_ID)) guard.noteSlot0Replaced();
    return slot;
  }
}

const slots = new WeakMap<RunningConnection, ChatSlot>();

/** The one for this server process; a server started anew begins with an empty one. */
export function chatSlotOf(conn: RunningConnection): ChatSlot {
  let slot = slots.get(conn);
  if (!slot) slots.set(conn, (slot = new ChatSlot()));
  return slot;
}
