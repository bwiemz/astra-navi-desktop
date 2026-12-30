import { pruneDanglingReferences } from "./erasure.ts";
import { MemoryOsStateSchema, type MemoryOsState } from "./schemas.ts";

/** Sealed Memory OS filename inside `dataDir` (registered in `zpDataDir.ts` & `profileBackup.ts`). */
export const MEMORY_OS_SEALED_FILE = "memory-os.enc" as const;

const MIRROR = "mem-";
const MAX_ID = 128;

/** What her layered memory calls its own copy of the note `noteId`. */
export function mirrorIdOf(noteId: string): string {
  return `${MIRROR}${noteId}`.trim().slice(0, MAX_ID);
}

/** The core brief a dream writes: up to 18 of her notes, word for word. */
export const CORE_BRIEF_KEY = "tier1_precomputed_brief";

type CoreBrief = MemoryOsState["coreWorking"]["facts"][number];

export function coreBriefIn(state: MemoryOsState): CoreBrief | undefined {
  return state.coreWorking.facts.find((fact) => fact.key === CORE_BRIEF_KEY);
}

/** The next dream writes a new one. */
export function dropCoreBrief(state: MemoryOsState): void {
  state.coreWorking.facts = state.coreWorking.facts.filter((fact) => fact.key !== CORE_BRIEF_KEY);
}

/** Her layered memory as its file has it. Throws for anything else. */
export function parseMemoryOs(contents: Buffer): MemoryOsState {
  return MemoryOsStateSchema.parse(JSON.parse(contents.toString("utf8")));
}

/**
 * The notes it has words of, by their ids. Null when that can't be told: a brief from an older
 * version does not say which notes it was made of.
 */
export function notesMirroredIn(state: MemoryOsState): ReadonlySet<string> | null {
  const brief = coreBriefIn(state);
  if (brief?.provenanceParents.length === 0) return null;
  const mirrored = [...state.episodicEvents, ...state.proceduralSkills]
    .filter(({ id }) => id.startsWith(MIRROR))
    .map(({ id }) => id.slice(MIRROR.length));
  return new Set([...mirrored, ...(brief?.provenanceParents ?? [])]);
}

/** Takes the notes `ids` out of it, with a brief that was, or may have been, made of one. */
export function takeNotesOutOf(state: MemoryOsState, ids: ReadonlySet<string>): void {
  const mirrors = new Set([...ids].map(mirrorIdOf));
  state.episodicEvents = state.episodicEvents.filter(({ id }) => !mirrors.has(id));
  state.proceduralSkills = state.proceduralSkills.filter(({ id }) => !mirrors.has(id));
  pruneDanglingReferences(state, mirrors);
  const madeOf = coreBriefIn(state)?.provenanceParents ?? [];
  if (madeOf.length === 0 || madeOf.some((id) => ids.has(id))) dropCoreBrief(state);
}
