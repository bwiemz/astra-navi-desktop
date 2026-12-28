import type { ForgotLastTurn } from "./ipc.ts";
import { KEPT_PLACES, WORD_PLACES, type WordPlace } from "./wordPlaces.ts";

/**
 * Pure, dependency-free summary builder for cryptographic erasure receipts so UI
 * status lines and receipts report ONLY surfaces that actually executed.
 */

export interface ErasureSurfaceEntryLike {
  readonly executed?: boolean;
  readonly status?: string;
  /** Damaged copies set aside earlier that could not be looked through (`LiveSurfacePurgeResult`). */
  readonly uncheckedCopies?: number;
}

/** What the places of `shared/wordPlaces.ts` came to, by their ids. */
export interface WordPlacesReportLike {
  readonly places: readonly {
    readonly place: string;
    readonly purgedCount: number;
    readonly busy?: boolean;
    readonly uncheckedCopies?: number;
  }[];
  readonly kept: readonly string[];
}

export type ErasureSurfacesMapLike = Readonly<
  Record<string, (ErasureSurfaceEntryLike & Partial<WordPlacesReportLike>) | undefined>
>;

const wordPlaces: Readonly<Record<string, WordPlace>> = WORD_PLACES;
const keptPlaces: Readonly<Record<string, WordPlace & { why: string }>> = KEPT_PLACES;

/** The name of a place of `WORD_PLACES`, as he would say it. */
export function wordPlaceName(place: string): string {
  return wordPlaces[place]?.name ?? place;
}

export interface ErasureReceiptLike {
  readonly receiptId: string;
  readonly surfaces: ErasureSurfacesMapLike;
}

export interface ErasureSurfaceSummary {
  readonly executedCount: number;
  readonly executedSurfaces: readonly string[];
  readonly skippedSurfaces: readonly string[];
}

const CORE_SURFACE_KEYS = new Set([
  "sqliteAndVectors",
  "hkdfCompartmentKeys",
  "provenanceHypergraph",
  "sessionVcrCassettes",
  "evalAndTelemetryLogs",
  "lanPeerTombstones",
  "cowFilesystemSnapshots",
]);

const SURFACE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["projectKnowledgeGraph", "project knowledge graph"],
  ["projectLoraAdapters", "project LoRA adapters"],
  ["sqliteAndVectors", "SQLite & vectors"],
  ["hkdfCompartmentKeys", "HKDF compartment keys"],
  ["provenanceHypergraph", "provenance hypergraph"],
  ["sessionVcrCassettes", "VCR cassettes"],
  ["evalAndTelemetryLogs", "eval & telemetry logs"],
  ["lanPeerTombstones", "LAN peer tombstones"],
  ["cowFilesystemSnapshots", "CoW snapshot audit"],
  ["hostRamKvTier", "host-RAM KV tier"],
  ["dreaming3Adapters", "dreaming adapters"],
  ["visualEpisodic", "visual episodic memory"],
  ["spatialObjectMemory", "spatial object memory"],
  ["causalGround", "causal ground"],
  ["fastWeightShadow", "fast-weight shadow"],
  ["roomDigitalTwin", "room digital twin"],
  ["liveConversation", "conversation history"],
  ["journal", "journal"],
  ["companionState", "companion state"],
];

/** Classifies receipt surfaces into actually executed vs. skipped/not-run labels. */
export function summarizeExecutedErasureSurfaces(
  surfaces: ErasureSurfacesMapLike | null | undefined,
): ErasureSurfaceSummary {
  if (!surfaces || typeof surfaces !== "object") {
    return { executedCount: 0, executedSurfaces: [], skippedSurfaces: [] };
  }
  const executedSurfaces: string[] = [];
  const skippedSurfaces: string[] = [];
  const knownKeys = new Set<string>(["wordPlaces"]);

  for (const [key, label] of SURFACE_LABELS) {
    knownKeys.add(key);
    const entry = surfaces[key];
    if (key === "cowFilesystemSnapshots") {
      if (entry && typeof entry.status === "string" && entry.status.length > 0) {
        executedSurfaces.push(label);
      } else {
        skippedSurfaces.push(label);
      }
      continue;
    }
    if (!entry) {
      if (CORE_SURFACE_KEYS.has(key)) skippedSurfaces.push(label);
      continue;
    }
    if (entry.executed === true) {
      executedSurfaces.push(label);
    } else {
      skippedSurfaces.push(label);
    }
  }

  for (const { place, purgedCount } of surfaces.wordPlaces?.places ?? []) {
    if (purgedCount > 0) executedSurfaces.push(wordPlaceName(place));
  }

  for (const [key, entry] of Object.entries(surfaces)) {
    if (knownKeys.has(key) || !entry) continue;
    if (entry.executed === true) executedSurfaces.push(key);
    else if (entry.executed === false) skippedSurfaces.push(key);
  }

  return {
    executedCount: executedSurfaces.length,
    executedSurfaces,
    skippedSurfaces,
  };
}

/**
 * Names the damaged copies an erase could not look through, and what deletes them; null when there
 * are none. Erasing again does not help there.
 */
export function describeUncheckedCopies(surfaces: ErasureSurfacesMapLike): string | null {
  const fromTalk: [string, number][] = SURFACE_LABELS.map(([key, label]) => [
    label,
    surfaces[key]?.uncheckedCopies ?? 0,
  ]);
  const others: [string, number][] = [];
  for (const { place, uncheckedCopies = 0 } of surfaces.wordPlaces?.places ?? []) {
    const list = wordPlaces[place]?.fromTalk ? fromTalk : others;
    list.push([wordPlaceName(place).replace(/^the /, ""), uncheckedCopies]);
  }
  const told = [
    damagedCopies(fromTalk, (it) => `"Forget all past conversations" deletes ${it}.`),
    damagedCopies(
      others,
      (it) =>
        `The files, whose names hold ".unopened-", are in her data folder: delete ${it} there.`,
    ),
  ].filter((text) => text !== null);
  return told.length > 0 ? told.join(" ") : null;
}

function damagedCopies(
  places: readonly [string, number][],
  whatHelps: (it: string) => string,
): string | null {
  const where = places.filter(([, unchecked]) => unchecked > 0);
  const count = where.reduce((sum, [, unchecked]) => sum + unchecked, 0);
  if (count === 0) return null;
  const labels = where.map(([label]) => label).join(", ");
  const found =
    count === 1 ? `A damaged copy of the ${labels} does` : `${count} damaged copies (${labels}) do`;
  return `${found} not open and could not be checked. ${whatHelps(count === 1 ? "it" : "them")}`;
}

/** What he is told before all past conversations are forgotten. */
export const FORGET_CONVERSATIONS_DETAIL =
  'The word-for-word record of what you two have said is erased from this computer, with the unfinished matters, what she held for later, her background jobs and the research you asked for; a job or research still under way is stopped. Older copies of her data that an update or a restore left are deleted whole. This stays: what she has learned (her notes) and the moments she kept, without the lines of your talks beside them; the Deck Log, from which she may tell you things again, and the research reports in your folder "reports"; what you had her set up, such as reminders, the agenda, missions, workflow runs and standing orders; your settings and rules; and the record of what she did and what you allowed. This cannot be undone.';

/** What he is told when copies of her notes could not be looked through for lines of talks. */
export function describeDamagedNotes(copies: number): string {
  const [found, it] =
    copies === 1
      ? ["A damaged copy of her notes does not open", "it"]
      : [`${copies} damaged copies of her notes do not open`, "them"];
  return `${found}, so lines of your talks may still be in ${it}. ${copies === 1 ? "It is" : "They are"} kept, as notes you want back may be in ${it} too. The files, whose names begin with "memory.enc.unopened-", are in her data folder: delete ${it} there if you want ${it} gone.`;
}

/** What he is told of a "forget that last message"; null when it is simply gone. */
export function describeForgotLast({
  removed,
  kept = [],
  waiting,
  endsWithHer,
}: ForgotLastTurn): string | null {
  const told: string[] = [];
  if (waiting && waiting.length > 0) {
    told.push(
      `That message is gone from the conversation. Another program is using where these are kept, so it is still in them until she can take it out: ${waiting.join(", ")}.`,
      endsWithHer
        ? "Keep Astra Navi open until then: she could not note it for her next start."
        : "If you close Astra Navi before then, she goes on with it at the next start.",
    );
  } else if (waiting) {
    told.push("That message is gone everywhere now. Ask again to forget the one before it.");
  } else if (removed && kept.length > 0) {
    told.push("That message is forgotten.");
  }
  if (kept.length > 0) {
    told.push(`What was added since you said it stays, as you may still want it: ${kept.join(", ")}.`);
  }
  return told.length > 0 ? told.join(" ") : null;
}

/** Names what mentions it and was left alone on purpose, and why; null when nothing does. */
export function describeKeptPlaces(kept: readonly string[]): string | null {
  const named = kept.flatMap((id) => keptPlaces[id] ?? []);
  if (named.length === 0) return null;
  return `Left alone on purpose, though they mention it: ${named
    .map(({ name, why }) => `${name} (${why})`)
    .join("; ")}.`;
}

/** What the preview counted in the places of `WORD_PLACES`: "2 in reminders, 1 in timers". */
export function describeWordPlaceCounts(
  counts: Readonly<Record<string, number | undefined>> = {},
): string[] {
  return Object.entries(counts).flatMap(([place, count]) =>
    count ? [`${count} in ${wordPlaceName(place)}`] : [],
  );
}

/** What an erase by words looks for, and where it does not look. */
export const WHAT_AN_ERASE_LOOKS_FOR =
  "She looks for exactly these words, in any letter case, also where they are joined by signs (marten.holt, Marten_Holt) or written as one word (martenholt). " +
  "Other forms of a name (with an ending or a number after it, the last name first, a nickname, another spelling) are not found: erase each of them as well. " +
  "Of your own files only the Deck Log and the research reports she saved are looked through, not the others, their undo copies or backups you saved yourself.";

/** Formats an honest project-erasure status line naming only surfaces that actually ran. */
export function formatProjectErasureSummary(
  projectId: string,
  receipt: ErasureReceiptLike | null | undefined,
  residualRows = 0,
): string {
  if (!receipt) {
    return `Erased project "${projectId}" (${residualRows} residual rows).`;
  }
  const { executedCount, executedSurfaces } = summarizeExecutedErasureSurfaces(receipt.surfaces);
  const noun = executedCount === 1 ? "surface" : "surfaces";
  const ranList = executedSurfaces.length > 0 ? executedSurfaces.join(", ") : "none";
  return `Erased project "${projectId}" across ${executedCount} ${noun} (${ranList}; ${residualRows} residual rows, receipt ${receipt.receiptId}).`;
}
