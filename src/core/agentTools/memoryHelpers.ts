import type { CorrectionResult, Memory } from "../memory.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
} from "../memory.ts";
import {
  hasEnded,
  isAboutAnother,
  isDeniedNote,
  isSaidOfAnother,
  type NewNote,
  saysWhatHeDenies,
  type Standing,
  standingOf,
} from "../memory/noteStanding.ts";
import {
  ownerReferencesOldNoteCrossScript,
  provenanceMark,
  sharedWordShare,
  SIMILAR_MEANING,
  SIMILAR_SHARE,
} from "../memoryProvenance.ts";
import { mayDisagree } from "../polarity.ts";
import { cutWhole, oneLine } from "../turnBudget.ts";
import { PLACEHOLDER_REPLACES, SINGLE_FACT_KINDS } from "./constants.ts";
import type { ToolHost } from "./types.ts";

export function formatMemory(memory: Memory): string {
  const tags = memory.tags.length > 0 ? ` #${memory.tags.join(" #")}` : "";
  const points = memory.points.length > 0 ? `: ${memory.points.join("; ")}` : "";
  const mark = provenanceMark(inferProvenanceClass(memory));
  return `[${memory.id}] (${memory.kind}, ${mark}, ${memory.updatedAt.slice(0, 10)}) ${memory.text}${points}${tags}`;
}

/** What she is told after `remember` named a note to correct. */
export function describeCorrection(
  result: CorrectionResult,
  address: string,
  lookup: (id: string) => Memory | undefined,
  hideKept = false,
): string {
  switch (result.outcome) {
    case "replaced":
      return `Corrected: ${formatMemory(result.memory)} (the old note is kept for 30 days in case this was wrong)`;
    case "held": {
      const kept = hideKept ? undefined : lookup(result.keptId);
      return `Kept what ${address} told you; your reading is on the review list.${kept ? ` ${formatMemory(kept)}` : ""}`;
    }
    case "refused": {
      const why = {
        // A note the id names is here but not current: an id that names none is saved anew (G36).
        unknown: "that note was set aside or is waiting for review",
        unrelated: "that note is about something else; check the id",
        same: "that note already says this",
        owner_rule: `that is one of ${address}'s rules; only ${address} can change it`,
        untrusted: "that note came from outside text",
      }[result.reason];
      // Worded as `FAILED_RESULT` reads a failure, so a refused correction is no tool that worked.
      return `Nothing was changed: ${why}.`;
    }
  }
}

export function replacesId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  return id && !PLACEHOLDER_REPLACES.has(id.toLowerCase()) ? id : undefined;
}

/**
 * The stored note or rule `replaces` names, or undefined when it names none. Her notes are shown to her
 * as "text [4e80a3d5]", and the small brain copies the brackets: "[4e80a3d5]" is that note when
 * exactly that note is here, and nothing else is stripped or guessed.
 */
export function storedNoteId(host: ToolHost, id: string): string | undefined {
  // One of his rules is known too: `correct` refuses it, and it is never saved beside.
  const stored = (candidate: string): boolean =>
    host.memory.get(candidate) !== undefined ||
    host.memory.ownerRules().some((rule) => rule.id === candidate);
  if (stored(id)) return id;
  const bare = /^\[\s*([^[\]\s]+)\s*\]$/.exec(id)?.[1];
  return bare !== undefined && stored(bare) ? bare : undefined;
}

/** A `replaces` value she made up, as it is put back to her: one line, never long. */
export function shownId(id: string): string {
  return cutWhole(oneLine(id).replace(/"/g, "'"), 41, "…");
}

/** How much two notes must share for one to correct the other. */
const RELATED_SHARE = 0.45;
/** A correction is held against this many notes at most. */
const MAY_CORRECT = 3;

/** An older note that a new one may correct, and what speaks for it. */
export interface OldNote {
  memory: Memory;
  standing: Exclude<Standing, "both">;
  /** One denies what the other says. */
  disagrees: boolean;
  /** He names in one script what the older note says in another. */
  crossRef: boolean;
  sharesWords: boolean;
  /** He says that what it tells has ended: "I switched from Vodafone to O2". */
  hasEnded: boolean;
}

/**
 * The older notes that `note` may correct, the likeliest first: the one that says what he denies,
 * wherever it is, then those closest in meaning, filled up with those that share its words. A
 * note that stays true beside the new one is none of them.
 */
export function notesItMayCorrect(
  host: ToolHost,
  kind: Memory["kind"],
  closest: readonly { memory: Memory }[],
  note: NewNote,
  ownerMessages: readonly string[],
): OldNote[] {
  const { text, addressTerms } = note;
  const readOld = (memory: Memory): Omit<OldNote, "standing"> => ({
    memory,
    disagrees: mayDisagree(text, memory.text),
    crossRef: ownerReferencesOldNoteCrossScript(memory.text, text, ownerMessages, addressTerms),
    sharesWords: sharedWordShare(memory.text, text, addressTerms) >= RELATED_SHARE,
    hasEnded: hasEnded(memory.text, note),
  });
  const near = closest.map(({ memory }) => memory).filter((memory) => memory.kind === kind);
  const candidates = near.map(readOld);
  const others =
    near.length >= MAY_CORRECT && note.denied.length === 0
      ? []
      : host.memory
          .all()
          .filter((m) => m.kind === kind && isActiveMemory(m) && !isHeldForReview(m))
          .filter((m) => near.every(({ id }) => id !== m.id));
  for (const memory of others) {
    if (candidates.length >= MAY_CORRECT) break;
    const old = readOld(memory);
    if (old.disagrees || old.crossRef || old.sharesWords) candidates.push(old);
  }
  // "Too" in his words may add to what is noted of another, and then to nothing else.
  const alike = candidates.filter((old) => isSaidOfAnother(old.memory.text, note));
  const read = alike.length > 0 ? { ...note, added: [] } : note;
  // When the likeliest note stays true, the next one is not wrong for want of a better.
  let staysTrue = false;
  const found = candidates.flatMap((old): OldNote[] => {
    const standing = standingOf(old.memory.text, read);
    if (standing === "both" && !alike.includes(old)) {
      staysTrue ||= old.disagrees || old.crossRef || old.sharesWords;
    }
    if (standing === "both" || (standing === "open" && staysTrue)) return [];
    return [{ ...old, standing, sharesWords: old.sharesWords || standing !== "open" }];
  });
  const isDenied = found.some(({ standing }) => standing === "denied");
  const far = isDenied ? undefined : others.find((memory) => isDeniedNote(memory.text, note));
  if (far) found.push({ ...readOld(far), standing: "denied" });
  const rankOf = ({ memory, standing }: OldNote): number =>
    standing === "denied" ? 0 : saysWhatHeDenies(memory.text, note) ? 1 : 2;
  return found.sort((a, b) => rankOf(a) - rankOf(b));
}

export function nearNote(
  host: ToolHost,
  input: { kind: Memory["kind"]; text: string },
  closest: { memory: Memory; score: number } | null,
  note: NewNote,
): Memory | null {
  // Asking whether Jo's news corrects a note about him invites the wrong answer.
  const aboutAnother = (m: Memory): boolean => isAboutAnother(m.text, note);
  const usableSameKind = (m: Memory): boolean =>
    m.kind === input.kind && isActiveMemory(m) && !isHeldForReview(m);
  if (closest && closest.score >= SIMILAR_MEANING) {
    const found = host.memory.get(closest.memory.id);
    if (found && usableSameKind(found) && !aboutAnother(found)) return found;
  }
  let best: Memory | null = null;
  let bestShare = SIMILAR_SHARE;
  for (const m of host.memory.all()) {
    if (!usableSameKind(m)) continue;
    const share = sharedWordShare(m.text, input.text, note.addressTerms);
    if (share >= bestShare && !aboutAnother(m)) {
      best = m;
      bestShare = share;
    }
  }
  if (best) return best;
  if (!SINGLE_FACT_KINDS.has(input.kind)) return null;
  for (const m of host.memory.all()) {
    if (m.kind === input.kind || !SINGLE_FACT_KINDS.has(m.kind)) continue;
    if (!isActiveMemory(m) || isHeldForReview(m)) continue;
    const share = sharedWordShare(m.text, input.text, note.addressTerms);
    if (share >= bestShare && !aboutAnother(m)) {
      best = m;
      bestShare = share;
    }
  }
  return best;
}

