import { randomUUID } from "node:crypto";
import type { BrainEvent } from "../../shared/ipc.ts";

/**
 * Tells him something in words that are written already, with her brain left asleep: shown and
 * spoken as a reply she began herself. Only while no reply is running, or the two would mix.
 */
export function tellWrittenWords(emit: (event: BrainEvent) => void, words: string): void {
  emit({
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: true,
    reply: randomUUID(),
  });
  emit({ type: "reply-start" });
  emit({ type: "text", delta: words });
  emit({ type: "reply-end" });
  emit({ type: "status", state: "idle" });
}
