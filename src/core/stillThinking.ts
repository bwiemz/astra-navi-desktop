import type { BrainEvent } from "../shared/ipc.ts";
import type { PromptReadProgress } from "./llamaStreamDeadline.ts";

/**
 * "Still thinking" while her brain reads a long request (group decision G25).
 *
 * On a processor-only brain her first request takes a minute or more to read, and nothing is
 * written until it is read. Past `STILL_THINKING_AFTER_MS` of reading, the surfaces are told she
 * is still at it and how far she has read, so a wait that long never looks like a hang. A brain on
 * a graphics card reads the same request in under a second, so it never shows.
 *
 * Only the server's counts reach the event: its label is this module's own words, and its
 * progress a number worked out from those counts.
 */

/** How long a read runs before the surfaces are told. */
export const STILL_THINKING_AFTER_MS = 5_000;

export const STILL_THINKING_LABEL = "Still thinking";

export type WaitingEvent = Extract<BrainEvent, { type: "waiting" }>;

export interface StillThinking {
  /** Each progress report of the step being read. */
  progress: (report: PromptReadProgress) => void;
  /** Her reply has begun (words, thinking or a tool call), or the turn is over. */
  end: () => void;
}

export function stillThinking(emit: (event: WaitingEvent) => void): StillThinking {
  /** The whole percent last shown, or null while nothing is shown. */
  let shown: number | null = null;
  return {
    progress: (report) => {
      if (report.elapsedMs < STILL_THINKING_AFTER_MS || report.total <= 0) return;
      const share = Math.min(1, Math.max(0, report.processed / report.total));
      const percent = Math.floor(share * 100);
      if (percent === shown) return;
      shown = percent;
      emit({ type: "waiting", label: STILL_THINKING_LABEL, progress: share });
    },
    end: () => {
      if (shown === null) return;
      shown = null;
      emit({ type: "waiting", label: null, progress: null });
    },
  };
}
