import { randomUUID } from "node:crypto";
import type { ConfigStore } from "./config.ts";
import { VocabularyEntrySchema, type VocabularyEntry } from "./vocabulary.ts";
import { vocabularyRefusal, type VocabularyCandidate } from "./vocabularyGuards.ts";

/**
 * The two ways the words she knows change. Nothing else may call
 * `ConfigStore.setVocabulary`, so every entry has passed the save guards and carries a
 * stamp made here, never one a caller supplied.
 */

export async function addVocabularyEntry(
  store: ConfigStore,
  candidate: VocabularyCandidate,
  names: { herName: string; otherNames: readonly string[] },
  now: () => Date = () => new Date(),
): Promise<VocabularyEntry> {
  const term = candidate.term.trim();
  const heardAs = candidate.heardAs.map((form) => form.trim());
  const sayAs = candidate.sayAs?.trim() ?? "";
  const existing = store.value.voice.vocabulary;
  const reason = vocabularyRefusal(
    { term, heardAs, ...(sayAs !== "" ? { sayAs } : {}) },
    existing,
    names,
  );
  if (reason !== null) throw new Error(reason);
  // Built from the trimmed fields only: an id, addedBy or addedAt on the candidate is ignored.
  const entry = VocabularyEntrySchema.parse({
    id: randomUUID(),
    term,
    heardAs,
    ...(sayAs !== "" ? { sayAs } : {}),
    addedBy: "settings",
    addedAt: now().toISOString(),
  });
  await store.setVocabulary([...existing, entry]);
  return entry;
}

/** Removes the entry with this id. False when there is none. */
export async function forgetVocabularyEntry(store: ConfigStore, id: string): Promise<boolean> {
  const existing = store.value.voice.vocabulary;
  if (!existing.some((entry) => entry.id === id)) return false;
  await store.setVocabulary(existing.filter((entry) => entry.id !== id));
  return true;
}
