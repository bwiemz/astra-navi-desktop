import { heardAfter, type HearingMoment, type HearingTurn } from "../shared/hearingTimeline.ts";

const CAPACITY = 50;
/** A turn stops taking marks this long after its last one. */
const IDLE_CLOSE_MS = 120_000;
/** A stopped acknowledgement counts only this soon after the interruption it answers. */
const SILENCE_WINDOW_MS = 10_000;

/** The slice of a turn's trace this record needs. A `TurnTrace` fits it. */
export interface HearingTraceInput {
  at: string;
  spoken: boolean;
  away?: boolean;
  calls: readonly { outcome: string; asked: boolean; endedAt?: number }[];
}

export interface HearingTimeline {
  begin(o: { speechEndAt?: number }): void;
  setRoute(r: "fast"): void;
  mark(m: Exclude<HearingMoment, "firstResult">, at: number): void;
  interrupted(at: number): void;
  silent(at: number): void;
  waited(): void;
  /**
   * A turn opens not armed: her answer audio, barge-ins and waits belong to whichever reply is
   * running, which may be an earlier turn's, so they are ignored until the reply that answers
   * this turn announces itself. Only the transcript is recorded before then.
   */
  arm(): void;
  /** Stops taking marks (a reply that is not this turn's has begun). Late silence and traces still join. */
  disarm(): void;
  /** A typed turn began at `at`: a time only, so the panel never shows a spoken number for it. */
  noteTyped(at: number): void;
  latestTypedAt(): number | undefined;
  attachTrace(t: HearingTraceInput): void;
  latest(): HearingTurn | undefined;
  recent(n: number): HearingTurn[];
  transcriptAt(): number | undefined;
}

interface Entry {
  turn: HearingTurn;
  /** Absolute time the marks count from; unknown until the transcript when no speech end was stamped. */
  baseAt: number | undefined;
  lastMarkAt: number;
  /** Absolute times of the interruptions, parallel to turn.interruptions. */
  interruptedAt: number[];
  armed?: boolean;
}

export function createHearingTimeline(
  o: { now?: () => number; capacity?: number } = {},
): HearingTimeline {
  const now = o.now ?? Date.now;
  const capacity = o.capacity ?? CAPACITY;
  const ring: Entry[] = [];
  let nextSeq = 1;
  let typedAt: number | undefined;

  const open = (): Entry | undefined => {
    const entry = ring[ring.length - 1];
    return entry !== undefined && now() - entry.lastMarkAt <= IDLE_CLOSE_MS ? entry : undefined;
  };

  const refreshHeard = (turn: HearingTurn): void => {
    const heard = heardAfter(turn.marks);
    if (heard === undefined) return;
    turn.heardAfterMs = heard.ms;
    turn.heardFrom = heard.from;
  };

  const copy = (turn: HearingTurn): HearingTurn => ({
    ...turn,
    marks: { ...turn.marks },
    interruptions: turn.interruptions.map((i) => ({ ...i })),
  });

  return {
    begin({ speechEndAt }) {
      const stamp = now();
      ring.push({
        turn: {
          seq: nextSeq++,
          route: "voice",
          base: speechEndAt === undefined ? "transcript" : "speech-end",
          startedAt: speechEndAt ?? stamp,
          marks: {},
          interruptions: [],
        },
        baseAt: speechEndAt,
        lastMarkAt: stamp,
        interruptedAt: [],
      });
      if (ring.length > capacity) ring.splice(0, ring.length - capacity);
    },

    setRoute() {
      const entry = open();
      if (entry !== undefined) entry.turn.route = "fast";
    },

    mark(moment, at) {
      const entry = open();
      if (entry === undefined) return;
      if (moment !== "transcript" && entry.armed !== true) return;
      if (entry.baseAt === undefined) {
        // Only the transcript can set the base when the end of his speech was not stamped.
        if (moment !== "transcript") return;
        entry.baseAt = at;
        entry.turn.startedAt = at;
      }
      if (at < entry.baseAt || entry.turn.marks[moment] !== undefined) return;
      entry.turn.marks[moment] = at - entry.baseAt;
      entry.lastMarkAt = now();
      refreshHeard(entry.turn);
    },

    interrupted(at) {
      const entry = open();
      if (entry?.baseAt === undefined || entry.armed !== true || at < entry.baseAt) return;
      entry.turn.interruptions.push({ atMs: at - entry.baseAt });
      entry.interruptedAt.push(at);
      entry.lastMarkAt = now();
    },

    silent(at) {
      // The acknowledgement can land after the next turn began, so look back for the newest
      // interruption still waiting for one.
      for (let e = ring.length - 1; e >= 0; e -= 1) {
        const entry = ring[e];
        if (entry === undefined) continue;
        for (let i = entry.interruptedAt.length - 1; i >= 0; i -= 1) {
          const interruption = entry.turn.interruptions[i];
          const interruptedAt = entry.interruptedAt[i];
          if (interruption === undefined || interruptedAt === undefined) continue;
          if (interruption.silentAfterMs !== undefined) return;
          const gap = at - interruptedAt;
          if (gap >= 0 && gap <= SILENCE_WINDOW_MS) interruption.silentAfterMs = gap;
          return;
        }
      }
    },

    waited() {
      const entry = open();
      if (entry?.armed === true) entry.turn.waitedOnHim = true;
    },

    arm() {
      const entry = open();
      if (entry !== undefined) entry.armed = true;
    },

    disarm() {
      const entry = ring[ring.length - 1];
      if (entry !== undefined) entry.armed = false;
    },

    noteTyped(at) {
      if (typedAt === undefined || at > typedAt) typedAt = at;
    },

    latestTypedAt() {
      return typedAt;
    },

    attachTrace(trace) {
      if (!trace.spoken || trace.away === true) return;
      const startedAt = Date.parse(trace.at);
      if (Number.isNaN(startedAt)) return;
      for (let e = 0; e < ring.length; e += 1) {
        const entry = ring[e];
        if (entry === undefined || entry.turn.startedAt > startedAt) continue;
        const next = ring[e + 1];
        if (next !== undefined && startedAt >= next.turn.startedAt) continue;
        const firstDone = trace.calls.findIndex((call) => call.outcome === "done");
        const upTo = firstDone === -1 ? trace.calls.length : firstDone + 1;
        if (trace.calls.slice(0, upTo).some((call) => call.asked)) entry.turn.waitedOnHim = true;
        const endedAt = trace.calls[firstDone]?.endedAt;
        if (
          entry.baseAt !== undefined &&
          endedAt !== undefined &&
          endedAt >= entry.baseAt &&
          entry.turn.marks.firstResult === undefined
        ) {
          entry.turn.marks.firstResult = endedAt - entry.baseAt;
        }
        return;
      }
    },

    latest() {
      const entry = ring[ring.length - 1];
      return entry === undefined ? undefined : copy(entry.turn);
    },

    recent(n) {
      return ring.slice(Math.max(0, ring.length - n)).map((entry) => copy(entry.turn));
    },

    transcriptAt() {
      const entry = open();
      const ms = entry?.turn.marks.transcript;
      return entry?.baseAt === undefined || ms === undefined ? undefined : entry.baseAt + ms;
    },
  };
}
