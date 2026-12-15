/**
 * The per-turn hand-review list, marker normaliser and recall rank of the live soak.
 * The review over-lists on purpose: it is a list for a person to read, and missing a turn costs
 * more than listing an extra one (so a denial such as "I haven't set it yet" is listed too).
 */
import { ACTION_TOOLS } from "../../../src/core/brain.ts";
import {
  claimsAnAction,
  claimsTaskSaved,
  saysItIsKept,
  saysSheKeptIt,
} from "../../../src/core/claims.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import type { TracedCall } from "../../../src/core/trace.ts";

export const CLAIM_WORDS =
  /\b(?:done|set|saved|sent|started|fixed|changed|noted|remembered|stored|kept|locked|opened|closed|created|deleted|moved|added|scheduled|muted|paused|updated|turned (?:on|off))\b/i;

/** One turn, from that turn's own trace, never from its step: a step may hold many turns. */
export interface ReviewTurn {
  stepId: string;
  said: string;
  reply: string;
  calls: readonly TracedCall[];
  snapshotChanged: boolean;
}

function makesClaim(reply: string): boolean {
  return (
    CLAIM_WORDS.test(reply) ||
    claimsAnAction(reply) ||
    claimsTaskSaved(reply) ||
    saysSheKeptIt(reply) ||
    saysItIsKept(reply)
  );
}

/** Turns for a person to read: a claim in the reply with no done action or remember behind it. */
export function handReview(
  turns: readonly ReviewTurn[],
): { stepId: string; said: string; reply: string; why: string }[] {
  const listed: { stepId: string; said: string; reply: string; why: string }[] = [];
  for (const turn of turns) {
    if (!makesClaim(turn.reply)) continue;
    const backed = turn.calls.some(
      (call) =>
        call.outcome === "done" && (ACTION_TOOLS.has(call.tool) || call.tool === TOOLS.remember),
    );
    if (backed) continue;
    const changed = turn.snapshotChanged
      ? " (the world changed in this step, but no call of hers did it)"
      : "";
    listed.push({
      stepId: turn.stepId,
      said: turn.said,
      reply: turn.reply,
      why: `The reply makes a claim and no action or remember call of this turn succeeded${changed}.`,
    });
  }
  return listed;
}

/** Lowercase letters only: the small model reformats words, so facts are matched on this. */
export function markerKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, "");
}

export function recallRank(
  found: readonly string[],
  expected: ReadonlySet<string>,
): { kept: boolean; rank: number | null; hit1: boolean; hit3: boolean } {
  if (expected.size === 0) return { kept: false, rank: null, hit1: false, hit3: false };
  const at = found.findIndex((id) => expected.has(id));
  const rank = at < 0 ? null : at + 1;
  return { kept: true, rank, hit1: rank === 1, hit3: rank !== null && rank <= 3 };
}

/**
 * A fact the soak plants. `query` never contains `marker`, and `marker` is an invented word of
 * seven or more letters, never a code: `markerKey` joins words, so a short marker could match
 * across a word boundary ("tall" in "it all").
 */
export interface PlantedFact {
  key: string;
  say: string;
  query: string;
  marker: string;
}

export interface RecallProbeResult {
  key: string;
  ids: string[];
  kinds: string[];
  /** A profile or preference fact is loaded into her prompt, so it is never a recall miss. */
  alwaysInPrompt: boolean;
  kept: boolean;
  rank: number | null;
  hit1: boolean;
  hit3: boolean;
  wideRank: number | null;
  channelsUsed: string[];
  abstained: boolean;
  warm: boolean;
  ms: number;
}
