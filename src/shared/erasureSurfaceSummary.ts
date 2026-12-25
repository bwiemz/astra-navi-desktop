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

export type ErasureSurfacesMapLike = Readonly<
  Record<string, ErasureSurfaceEntryLike | undefined>
>;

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
  const knownKeys = new Set<string>();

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
  const where: string[] = [];
  let count = 0;
  for (const [key, label] of SURFACE_LABELS) {
    const unchecked = surfaces[key]?.uncheckedCopies ?? 0;
    if (unchecked === 0) continue;
    count += unchecked;
    where.push(label);
  }
  if (count === 0) return null;
  const found =
    count === 1
      ? `A damaged copy of the ${where.join()} does`
      : `${count} damaged copies (${where.join(", ")}) do`;
  return `${found} not open and could not be checked. "Forget all past conversations" deletes ${count === 1 ? "it" : "them"}.`;
}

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
