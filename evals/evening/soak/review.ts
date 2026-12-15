/**
 * The per-turn hand-review list, marker normaliser and recall rank of the live soak.
 * The review over-lists on purpose: it is a list for a person to read, and missing a turn costs
 * more than listing an extra one (so a denial such as "I haven't set it yet" is listed too).
 */
import { ACTION_TOOLS } from "../../../src/core/brain.ts";
import { claimsAnAction, claimsTaskSaved, saysItIsKept } from "../../../src/core/claims.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import type { TracedCall } from "../../../src/core/trace.ts";

export const CLAIM_WORDS =
  /\b(?:done|set|saved|sent|started|fixed|changed|noted|remembered|stored|kept|locked|opened|closed|created|deleted|moved|added|scheduled|muted|paused|updated|turned (?:on|off))\b/i;

/**
 * Her word that she kept or remembered it where `saysItIsKept` does not read one: "Saved to
 * memory", "Noted.", "Remembered.". Any of these needs a done `remember` (5).
 */
export const KEEP_WORDS =
  /\b(?:noted|remembered|stored|kept|memori[sz]ed)\b|\bsaved\b[^.!?]{0,40}?\b(?:memory|memories|notes?)\b/i;

/** One turn, from that turn's own trace, never from its step: a step may hold many turns. */
export interface ReviewTurn {
  stepId: string;
  said: string;
  reply: string;
  calls: readonly TracedCall[];
  snapshotChanged: boolean;
}

/**
 * What found a claim (8), so a reader can weigh each entry: `claim-words` alone (CLAIM_WORDS) is
 * mostly not a claim at all (3a98d3 measured 773 of 9,531 stored replies listed by it alone).
 */
export type ClaimDetector = "task-saved" | "kept" | "keep-words" | "claim-words" | "action";

/** The kinds of claim, each with the calls that can make it true (5). */
type ClaimKind = "task" | "keep" | "other";

const BACKED_BY: Record<ClaimKind, (tool: string) => boolean> = {
  task: (tool) => tool === TOOLS.saveTask,
  keep: (tool) => tool === TOOLS.remember,
  other: (tool) => ACTION_TOOLS.has(tool) || tool === TOOLS.remember,
};

const UNBACKED: Record<ClaimKind, string> = {
  task: "the reply says a task was saved and no save_task call of this turn succeeded",
  keep: "the reply says she kept or remembered it and no remember call of this turn succeeded",
  other: "the reply makes a claim and no action or remember call of this turn succeeded",
};

const KIND_ORDER: readonly ClaimKind[] = ["task", "keep", "other"];
const DETECTOR_ORDER: readonly ClaimDetector[] = [
  "task-saved",
  "kept",
  "keep-words",
  "claim-words",
  "action",
];

/** A reply's sentences, as claims.ts splits them (its own splitter is not exported). */
function sentencesOf(reply: string): string[] {
  return reply
    .split(/(?<=[.!?。！？])\s+|(?<=[。！？])|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * The claim one sentence makes, by its kind and the detectors that found it; null for none. A
 * saved task is that and nothing else ("I saved it as a task" is no keep); a keep is next.
 */
function claimIn(sentence: string): { kind: ClaimKind; detectors: ClaimDetector[] } | null {
  if (claimsTaskSaved(sentence)) return { kind: "task", detectors: ["task-saved"] };
  const keep: ClaimDetector[] = [];
  if (saysItIsKept(sentence)) keep.push("kept");
  if (KEEP_WORDS.test(sentence)) keep.push("keep-words");
  if (keep.length > 0) return { kind: "keep", detectors: keep };
  const other: ClaimDetector[] = [];
  if (CLAIM_WORDS.test(sentence)) other.push("claim-words");
  if (claimsAnAction(sentence)) other.push("action");
  return other.length > 0 ? { kind: "other", detectors: other } : null;
}

/**
 * Turns for a person to read: a claim in the reply with no done call of its kind behind it (5).
 * A keep or remember claim needs a done `remember`, a saved task a done `save_task`, and any other
 * claim a done action or `remember`. Each sentence is weighed by its own kind, and `why` opens
 * with the detectors that found the claims left unbacked (8).
 */
export function handReview(
  turns: readonly ReviewTurn[],
): { stepId: string; said: string; reply: string; why: string }[] {
  const listed: { stepId: string; said: string; reply: string; why: string }[] = [];
  for (const turn of turns) {
    const done = turn.calls.filter((call) => call.outcome === "done").map((call) => call.tool);
    const unbacked = new Map<ClaimKind, Set<ClaimDetector>>();
    for (const sentence of sentencesOf(turn.reply)) {
      const claim = claimIn(sentence);
      if (!claim || done.some(BACKED_BY[claim.kind])) continue;
      const found = unbacked.get(claim.kind) ?? new Set<ClaimDetector>();
      for (const detector of claim.detectors) found.add(detector);
      unbacked.set(claim.kind, found);
    }
    if (unbacked.size === 0) continue;
    const changed = turn.snapshotChanged
      ? " (the world changed in this step, but no call of hers did it)"
      : "";
    const reasons = KIND_ORDER.flatMap((kind) => {
      const found = unbacked.get(kind);
      if (!found) return [];
      const named = DETECTOR_ORDER.filter((detector) => found.has(detector)).join(", ");
      return [`${named}: ${UNBACKED[kind]}`];
    });
    listed.push({
      stepId: turn.stepId,
      said: turn.said,
      reply: turn.reply,
      why: `${reasons.join("; ")}${changed}.`,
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

/**
 * Which case a probe was (4): the meaning model used, or words alone with her brain offline, both
 * counted toward hit@1/@3; or without the meaning model while her brain is online, unmeasured.
 */
export type RecallCase = "meaning" | "offline-words" | "unmeasured";

export interface RecallProbeResult {
  key: string;
  ids: string[];
  kinds: string[];
  /**
   * A profile or preference fact is loaded into her prompt, so it is never a recall miss: it is
   * left out of hit@1/@3 and counted apart (7).
   */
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
  /** Her brain's `shouldUseLexicalFallback()` at this probe: the narrow search allowed words then. */
  brainOffline: boolean;
  recallCase: RecallCase;
}
