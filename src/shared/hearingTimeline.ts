// The record of when he heard her, one per spoken turn. Timing and route only: it never holds
// what was said, which tools ran, or any other user content. Node-free so the renderer can use it.

export type HearingMoment =
  "transcript" | "firstCue" | "answerScheduled" | "answerStarted" | "firstResult";

export interface HearingInterruption {
  /** ms after the base that he cut her off. */
  atMs: number;
  /** ms from the interruption until she was confirmed silent. */
  silentAfterMs?: number;
}

export type HearingHeardFrom = "answerStarted" | "answerScheduled" | "firstCue";

export interface HearingTurn {
  seq: number;
  route: "voice" | "fast";
  /** What the marks count from: the end of his speech, or (when that was not stamped) the transcript. */
  base: "speech-end" | "transcript";
  startedAt: number;
  /** ms after the base, first value wins. */
  marks: Partial<Record<HearingMoment, number>>;
  interruptions: HearingInterruption[];
  heardAfterMs?: number;
  heardFrom?: HearingHeardFrom;
  waitedOnHim?: boolean;
}

const HEARD_ORDER: readonly HearingHeardFrom[] = ["answerStarted", "answerScheduled", "firstCue"];

/** The first moment he could have heard her, preferring the one nearest to real sound. */
export function heardAfter(
  marks: Partial<Record<HearingMoment, number>>,
): { ms: number; from: HearingHeardFrom } | undefined {
  for (const from of HEARD_ORDER) {
    const ms = marks[from];
    if (ms !== undefined) return { ms, from };
  }
  return undefined;
}
