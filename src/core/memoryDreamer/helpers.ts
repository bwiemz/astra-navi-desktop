import {
  searchableText,
  type Memory,
  type ProvenanceClass,
} from "../memory.ts";
import { mayDisagree } from "../polarity.ts";
import { unpackVector } from "../store.ts";
import type { DreamingRunDeps, DreamingWindowState } from "./types.ts";

/**
 * Shared constants and pure/vector helpers for `memoryDreamer` phases.
 */

export const DEFAULT_DREAM_MIN_IDLE_MINUTES = 15;
export const DEFAULT_DREAM_DEDUPE_COSINE = 0.92;
export const MAX_DREAM_GPU_TEMP_C = 72;
export const DEFAULT_DREAM_MAX_GPU_BUSY_PERCENT = 60;
export const DEFAULT_DREAM_MIN_FREE_VRAM_RATIO = 0.25;
/** Default ACT-R base-level activation threshold below which stale `agent_inferred` noise is archived (`SA-4`). */
export const DEFAULT_ACTR_DECAY_THRESHOLD = -1.5;
/** Minimum age in days before an unpinned `agent_inferred` memory becomes eligible for ACT-R decay archival. */
export const DEFAULT_ACTR_MIN_AGE_DAYS = 14;
export const DEFAULT_AMEM_NEIGHBOR_COSINE = 0.78;
export const DEFAULT_STALE_CONTRADICTION_THRESHOLD = 0.72;

export const QUESTION_OR_HYPOTHETICAL_RE =
  /^(?:what|why|how|where|when|who|which|can|could|would|should|do|does|did|is|are|will|if|suppose|pretend|imagine|hypothetically)\b/i;

export const OWNED_PROFILE_FIELDS: ReadonlySet<string> = new Set([
  "editor",
  "ide",
  "os",
  "operating_system",
  "city",
  "hometown",
  "timezone",
  "language",
  "name",
  "nickname",
  "role",
  "job",
  "doctor",
  "pet",
  "dog",
  "cat",
  "coffee",
  "tea",
  "drink",
  "food",
  "color",
  "colour",
  "keyboard",
  "shell",
  "terminal",
  "browser",
  "project",
  "gpu",
  "cpu",
  "monitor",
  "headphones",
  "mic",
  "camera",
  "music",
  "hobby",
  "team",
  "company",
  "employer",
  "school",
  "university",
  "major",
  "allergy",
  "diet",
  "pronouns",
  "schedule",
]);

export function normalizeKey(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/**
 * Two notes about one `(subject, field)` hold the same belief: same value, and nothing in the
 * words says otherwise ("I used to drive a Volvo" is not "I drive a Volvo").
 */
export function sameBelief(a: Memory, b: Memory): boolean {
  const valueA = normalizeKey(a.value ?? a.text);
  const valueB = normalizeKey(b.value ?? b.text);
  return valueA === valueB && !mayDisagree(a.text, b.text);
}

/** Why the user counts as present, in words `dreaming.status` can show. */
export function presenceReason(state: DreamingWindowState): string {
  const present = "Deferred: user is currently present (not away).";
  if (state.gameActive || state.conversationActive === true) return present;
  const wait = state.minIdleMinutes ?? 0;
  switch (state.idleSignal) {
    case "screen-lock":
      return `Deferred: this desktop does not report idle time, so dreaming waits until the screen has been locked for ${wait} minutes.`;
    case "last-chat":
      return `Deferred: this desktop reports neither idle time nor screen lock, so dreaming waits until ${wait} minutes after your last chat.`;
    case "none":
      return "Deferred: can't tell whether you're away: this desktop reports neither idle time nor screen lock, and there has been no chat since start, so you count as present.";
    default:
      return present;
  }
}

export function provenanceRank(cls: ProvenanceClass): number {
  switch (cls) {
    case "owner_direct":
      return 3;
    case "agent_inferred":
      return 2;
    case "imported":
      return 1;
    case "peer_synced":
      return 1;
    case "passive_os_event":
      return 0;
    case "outside_tainted":
      return 0;
  }
}

export function cleanTripleValue(raw: string): string {
  const cleaned = raw
    .replace(/\s+(?:and|but)\s+(?:my|i(?:'m|'ve|'ll)?)\b.*$/i, "")
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ");
  let end = cleaned.length;
  while (end > 0 && ".!?;:,".includes(cleaned[end - 1] ?? "")) {
    end -= 1;
  }
  return cleaned.slice(0, end).trim();
}

/** What `work` comes to, or null once `signal` stops the pass: a model can take minutes. */
export async function unlessStopped<T>(
  signal: AbortSignal | undefined,
  work: Promise<T>,
): Promise<T | null> {
  if (!signal) return work;
  let onAbort = (): void => undefined;
  const stopped = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function resolveVectors(
  memories: readonly Memory[],
  deps: DreamingRunDeps,
): Promise<Map<string, Float32Array>> {
  const vectors = new Map<string, Float32Array>();
  if (deps.vectors) {
    for (const [id, vec] of deps.vectors.entries()) vectors.set(id, vec);
  }
  if (deps.db && deps.db.isOpen && deps.db.hasTable("memory_vectors")) {
    const rows = deps.db.all<{ id: string; vector: Uint8Array }>(
      "SELECT id, vector FROM memory_vectors WHERE kind = 'passage'",
    );
    for (const row of rows) {
      if (vectors.has(row.id)) continue;
      const unpacked = unpackVector(row.vector, deps.db.getEncryptedStore());
      if (unpacked) vectors.set(row.id, unpacked);
    }
  }
  if (deps.recall) {
    const missing = memories.filter((m) => !vectors.has(m.id));
    if (missing.length > 0) {
      try {
        const embedded = await unlessStopped(
          deps.signal,
          deps.recall.embedder.embed(
            missing.map((m) => searchableText(m)),
            "passage",
          ),
        );
        missing.forEach((m, idx) => {
          const vec = embedded?.[idx];
          if (vec) vectors.set(m.id, vec);
        });
      } catch {
        // Offline / embedder unavailable: exact-key and structured dedupe still proceeds cleanly.
      }
    }
  }
  return vectors;
}

export function resolveMaybeGetter<T>(value: T | (() => T) | undefined): T | undefined {
  return typeof value === "function" ? (value as () => T)() : value;
}
