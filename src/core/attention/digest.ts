import { MAX_TRACKED_LINEAGES, oneLine } from "./constants.ts";
import type {
  AttentionItem,
  BuildLineage,
  DigestItem,
  DigestLineageGroup,
  LineageEntry,
} from "./types.ts";

/** Identity of a build lineage, or null when any part of it is missing and it must not merge. */
export function lineageKey(lineage: BuildLineage | undefined): string | null {
  if (!lineage) return null;
  const parts = [lineage.workspace, lineage.branch, lineage.target, lineage.run].map((part) =>
    typeof part === "string" ? part.trim() : "",
  );
  if (parts.some((part) => part.length === 0)) return null;
  if (lineage.outcome !== "failed" && lineage.outcome !== "passed") return null;
  if (!Number.isFinite(lineage.sequence)) return null;
  return JSON.stringify(parts);
}

/** Records a lineage's newest known result; past the cap the oldest lineage is forgotten. */
export function rememberLineageEntry(
  lineageLatest: Map<string, LineageEntry[1]>,
  key: string,
  latest: LineageEntry[1],
): void {
  lineageLatest.delete(key);
  lineageLatest.set(key, latest);
  if (lineageLatest.size > MAX_TRACKED_LINEAGES) {
    const oldest = lineageLatest.keys().next().value;
    if (oldest !== undefined) lineageLatest.delete(oldest);
  }
}

/**
 * Notes a routed build result as the newest known state of its lineage. Returns true when
 * it is stale: older than a result already known, or that same result again (same sequence
 * and outcome, whatever its ID: Initiative gives every event a fresh one). A re-send of an
 * event still queued changes nothing.
 */
export function noteLineageEntry(
  lineageLatest: Map<string, LineageEntry[1]>,
  digest: readonly DigestItem[],
  item: AttentionItem,
): { stale: boolean; edited: boolean } {
  const key = lineageKey(item.buildLineage);
  if (key === null || !item.buildLineage) return { stale: false, edited: false };
  const { sequence, outcome } = item.buildLineage;
  const latest = lineageLatest.get(key);
  if (
    latest &&
    (sequence < latest.sequence ||
      (sequence === latest.sequence && (latest.id === item.id || latest.outcome === outcome)))
  ) {
    return { stale: true, edited: false };
  }
  if (digest.some((entry) => entry.id === item.id)) return { stale: false, edited: false };
  rememberLineageEntry(lineageLatest, key, { sequence, outcome, id: item.id });
  return { stale: false, edited: true };
}

export function pushDigestItem(
  digest: DigestItem[],
  restoredIds: Set<string>,
  maxDigest: number,
  now: () => Date,
  item: AttentionItem,
  stale = false,
): boolean {
  // The same event sent twice is queued once; the first copy stays where it was.
  if (digest.some((entry) => entry.id === item.id)) return false;
  digest.push({
    id: item.id,
    kind: item.kind,
    urgency: item.urgency,
    text: item.text,
    plain: item.plain ?? item.text,
    queuedAt: item.at ?? now().toISOString(),
    ...(item.buildLineage ? { buildLineage: { ...item.buildLineage } } : {}),
    ...(stale ? { stale: true as const } : {}),
  });
  if (digest.length > maxDigest) {
    const dropped = digest.shift();
    if (dropped) restoredIds.delete(dropped.id);
  }
  return true;
}

/** The final state of one build lineage in plain words, or null when it is no longer news. */
export function formatLineageLine(
  lineageLatest: ReadonlyMap<string, LineageEntry[1]>,
  group: DigestLineageGroup,
  ambiguous: boolean,
): string | null {
  const final = group.entries[group.entries.length - 1];
  const lineage = final?.buildLineage;
  if (!final || !lineage) return null;
  // A newer result of this build was told (or quieted) outside the digest after this one.
  const latest = lineageLatest.get(group.key);
  if (latest && latest.id !== final.id) return null;
  if (group.entries.length === 1) return final.plain;
  const where = ambiguous ? ` (${oneLine(lineage.workspace, "end")})` : "";
  const name = `${oneLine(lineage.label) || oneLine(lineage.target)}${where} on ${oneLine(lineage.branch)}`;
  const earlier = group.entries.slice(0, -1);
  const failures = earlier.filter((entry) => entry.buildLineage?.outcome === "failed").length;
  if (lineage.outcome === "passed") {
    if (failures === 0) return `${name} passed.`;
    return `${name} passed after ${failures === 1 ? "a retry" : `${failures} retries`}.`;
  }
  if (failures < earlier.length) return `${name} failed after passing. Latest: ${final.plain}`;
  return `${name} failed ${group.entries.length} times. Latest: ${final.plain}`;
}

/** One line per item, except that each build lineage gets one line for its final state. */
export function formatDigestLines(
  lineageLatest: ReadonlyMap<string, LineageEntry[1]>,
  items: readonly DigestItem[],
): string[] {
  const slots: (string | DigestLineageGroup)[] = [];
  const groups = new Map<string, DigestLineageGroup>();
  for (const entry of items) {
    const key = lineageKey(entry.buildLineage);
    if (key === null) {
      slots.push(entry.plain);
      continue;
    }
    if (entry.stale) continue;
    let group = groups.get(key);
    if (!group) {
      group = { key, entries: [] };
      groups.set(key, group);
      slots.push(group);
    }
    group.entries.push(entry);
  }
  // Two lineages that would read the same (one project in two workspaces) say which is which.
  const sameName = new Map<string, number>();
  const nameOf = (group: DigestLineageGroup): string => {
    const lineage = group.entries[group.entries.length - 1]?.buildLineage;
    return JSON.stringify([
      oneLine(lineage?.label) || oneLine(lineage?.target),
      oneLine(lineage?.branch),
    ]);
  };
  for (const group of groups.values()) {
    sameName.set(nameOf(group), (sameName.get(nameOf(group)) ?? 0) + 1);
  }
  const lines: string[] = [];
  for (const slot of slots) {
    if (typeof slot === "string") {
      lines.push(slot);
      continue;
    }
    const line = formatLineageLine(lineageLatest, slot, (sameName.get(nameOf(slot)) ?? 0) > 1);
    if (line !== null) lines.push(line);
  }
  return lines;
}
