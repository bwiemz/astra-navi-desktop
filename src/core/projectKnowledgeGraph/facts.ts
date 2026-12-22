import { randomUUID } from "node:crypto";
import {
  cleanText,
  normalizeKey,
  parseTimestampMs,
  tokenizeSearch,
  validateStringListInput,
} from "./helpers.ts";
import {
  assertSafeProjectId,
  ensureProjectMetaEntry,
  ProjectFactNodeSchema,
  ProjectKnowledgeGraphStateSchema,
} from "./schemas.ts";
import type {
  ProjectFactNode,
  ProjectFactQueryInput,
  ProjectKnowledgeGraphState,
  RecordProjectFactInput,
  StrictIsoTimestampParser,
} from "./types.ts";

function parseOptionalQueryTimestampMs(
  raw: string | number | null | undefined,
  fieldName: string,
  parseStrictIso: StrictIsoTimestampParser,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`Invalid ${fieldName}: expected finite epoch milliseconds.`);
    }
    return raw;
  }
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return null;
    return parseStrictIso(raw, fieldName).ms;
  }
  throw new Error(`Invalid ${fieldName}: expected ISO-8601 string or finite epoch milliseconds.`);
}

export function applyRecordFact(
  state: ProjectKnowledgeGraphState,
  input: RecordProjectFactInput,
  deps: { nowMs: number; parseStrictIso: StrictIsoTimestampParser },
): {
  stagedState: ProjectKnowledgeGraphState;
  fact: ProjectFactNode;
  supersededIds: string[];
} {
  const { nowMs, parseStrictIso } = deps;

  // ── 1. Validate EVERY input field before touching state or disk ──
  if (
    typeof input.projectId !== "string" ||
    typeof input.entity !== "string" ||
    typeof input.attribute !== "string" ||
    typeof input.value !== "string"
  ) {
    throw new Error("Project fact requires string projectId, entity, attribute, and value.");
  }
  const projectId = assertSafeProjectId(input.projectId);
  const entity = cleanText(input.entity, 180);
  const attribute = cleanText(input.attribute, 180);
  const value = cleanText(input.value, 4000);
  if (!projectId || !entity || !attribute || !value) {
    throw new Error("Project fact requires non-empty projectId, entity, attribute, and value.");
  }

  const nowIso = new Date(nowMs).toISOString();

  const validFromParsed =
    input.validFrom !== undefined
      ? parseStrictIso(input.validFrom, "validFrom")
      : { iso: nowIso, ms: nowMs };
  const explicitValidToParsed =
    input.validTo !== undefined && input.validTo !== null
      ? parseStrictIso(input.validTo, "validTo")
      : null;
  if (explicitValidToParsed !== null && explicitValidToParsed.ms <= validFromParsed.ms) {
    throw new Error(
      `Project fact validTo ("${explicitValidToParsed.iso}") must be strictly later than validFrom ("${validFromParsed.iso}").`,
    );
  }
  const ingestedAtParsed =
    input.ingestedAt !== undefined
      ? parseStrictIso(input.ingestedAt, "ingestedAt")
      : { iso: nowIso, ms: nowMs };

  let id: string;
  if (input.id !== undefined) {
    if (typeof input.id !== "string" || input.id.trim().length === 0) {
      throw new Error("Project fact id, when provided, must be a non-empty string.");
    }
    id = input.id.trim();
    if (state.facts.some((f) => f.id === id)) {
      throw new Error(`Project fact id "${id.slice(0, 64)}" already exists.`);
    }
  } else {
    id = `pfact-${randomUUID().slice(0, 12)}`;
  }

  let explicitSupersedesId: string | null = null;
  if (input.supersedesId !== undefined) {
    if (typeof input.supersedesId !== "string" || input.supersedesId.trim().length === 0) {
      throw new Error("Project fact supersedesId, when provided, must be a non-empty string.");
    }
    explicitSupersedesId = input.supersedesId.trim();
    const existingTarget = state.facts.find((f) => f.id === explicitSupersedesId);
    if (!existingTarget || existingTarget.projectId !== projectId) {
      throw new Error(
        `Cannot supersede unknown fact "${explicitSupersedesId.slice(0, 64)}" in project "${projectId}".`,
      );
    }
    const targetValidFromMs = parseTimestampMs(existingTarget.validFrom);
    if (targetValidFromMs !== null && validFromParsed.ms < targetValidFromMs) {
      throw new Error(
        `Cannot supersede fact "${explicitSupersedesId.slice(0, 64)}" with an earlier validFrom ("${validFromParsed.iso}" < "${existingTarget.validFrom}").`,
      );
    }
  }

  const relatedFiles = validateStringListInput(input.relatedFiles, "relatedFiles", 64, 320);
  const relatedSymbols = validateStringListInput(input.relatedSymbols, "relatedSymbols", 64, 180);
  const tags = validateStringListInput(input.tags, "tags", 32, 80);
  const baseProvenanceParents = validateStringListInput(
    input.provenanceParents,
    "provenanceParents",
    64,
    128,
  );

  if (input.summary !== undefined && typeof input.summary !== "string") {
    throw new Error("Project fact summary, when provided, must be a string.");
  }
  if (input.branch !== undefined && input.branch !== null && typeof input.branch !== "string") {
    throw new Error("Project fact branch, when provided, must be a string or null.");
  }
  if (
    input.commitSha !== undefined &&
    input.commitSha !== null &&
    typeof input.commitSha !== "string"
  ) {
    throw new Error("Project fact commitSha, when provided, must be a string or null.");
  }

  // Pre-validate candidate schema before allocating staged copy or mutating any slot.
  const preValidatedBase = ProjectFactNodeSchema.parse({
    id,
    partition: "owner_projects",
    projectId,
    entity,
    attribute,
    value,
    summary: cleanText(input.summary ?? `${entity} · ${attribute}: ${value}`, 4000),
    kind: input.kind ?? "architecture_decision",
    validFrom: validFromParsed.iso,
    validTo: explicitValidToParsed?.iso ?? null,
    explicitValidTo: explicitValidToParsed?.iso ?? null,
    ingestedAt: ingestedAtParsed.iso,
    source: input.source ?? "owner_direct",
    supersededBy: null,
    supersededAt: null,
    branch: input.branch ? cleanText(input.branch, 160) : null,
    commitSha: input.commitSha ? cleanText(input.commitSha, 64) : null,
    relatedFiles,
    relatedSymbols,
    tags,
    provenanceParents: [...new Set(baseProvenanceParents)].slice(0, 64),
  });

  // ── 2. Apply chronological bi-temporal interval updates onto a staged clone ──
  const stagedState: ProjectKnowledgeGraphState = structuredClone(state);
  ensureProjectMetaEntry(stagedState, projectId, nowMs, {
    ...(input.projectName ? { name: input.projectName } : {}),
    ...(input.branch ? { defaultBranch: input.branch } : {}),
  });

  const normEntity = normalizeKey(entity);
  const normAttr = normalizeKey(attribute);
  const newValidFromMs = validFromParsed.ms;
  const newIngestedAtMs = ingestedAtParsed.ms;
  const isFutureFact = newValidFromMs > nowMs;

  const supersededIdSet = new Set<string>();
  let candidateValidTo: string | null = preValidatedBase.explicitValidTo;
  const explicitValidToMs: number | null = explicitValidToParsed?.ms ?? null;
  let candidateSupersededBy: string | null = null;
  let candidateSupersededAt: string | null = null;

  interface IndexedSlotFact {
    readonly fact: ProjectFactNode;
    readonly index: number;
    readonly validFromMs: number;
    readonly validToMs: number | null;
    readonly ingestedAtMs: number;
  }

  const slotFacts: IndexedSlotFact[] = [];
  for (let idx = 0; idx < stagedState.facts.length; idx += 1) {
    const existing = stagedState.facts[idx];
    if (!existing) continue;
    if (existing.projectId !== projectId) continue;
    if (
      normalizeKey(existing.entity) !== normEntity ||
      normalizeKey(existing.attribute) !== normAttr
    ) {
      continue;
    }
    const existingValidFromMs = parseTimestampMs(existing.validFrom) ?? 0;
    const existingValidToMs = parseTimestampMs(existing.validTo);
    // Skip already-replaced zero-width tombstones (`validTo <= validFrom`).
    if (existingValidToMs !== null && existingValidToMs <= existingValidFromMs) {
      continue;
    }
    slotFacts.push({
      fact: existing,
      index: idx,
      validFromMs: existingValidFromMs,
      validToMs: existingValidToMs,
      ingestedAtMs: parseTimestampMs(existing.ingestedAt) ?? 0,
    });
  }

  slotFacts.sort(
    (a, b) =>
      a.validFromMs - b.validFromMs ||
      a.ingestedAtMs - b.ingestedAtMs ||
      a.index - b.index,
  );

  const sameTimestampFacts = slotFacts.filter((s) => s.validFromMs === newValidFromMs);
  const newerIngestedSameTs = sameTimestampFacts.find((s) => s.ingestedAtMs > newIngestedAtMs);

  if (newerIngestedSameTs) {
    // Older-ingested record for a timestamp already superseded by a newer ingestion.
    candidateValidTo = newerIngestedSameTs.fact.validFrom;
    candidateSupersededBy = newerIngestedSameTs.fact.id;
    candidateSupersededAt = newerIngestedSameTs.fact.ingestedAt;
  } else {
    // Same-timestamp replacement: newer (or equal-ingested later) version replaces older ones.
    for (const s of sameTimestampFacts) {
      s.fact.validTo = validFromParsed.iso;
      s.fact.supersededBy = id;
      s.fact.supersededAt = ingestedAtParsed.iso;
      supersededIdSet.add(s.fact.id);
    }

    // Historical backfill / pre-future insertion: NEVER displace or supersede any strictly newer fact!
    const nextNewer = slotFacts.find((s) => s.validFromMs > newValidFromMs) ?? null;
    if (nextNewer) {
      const nextNewerTruncatesCandidate =
        explicitValidToMs === null || nextNewer.validFromMs < explicitValidToMs;
      if (nextNewerTruncatesCandidate) {
        candidateValidTo = nextNewer.fact.validFrom;
        if (nextNewer.validFromMs <= nowMs) {
          candidateSupersededBy = nextNewer.fact.id;
          candidateSupersededAt =
            nextNewer.ingestedAtMs >= newIngestedAtMs
              ? nextNewer.fact.ingestedAt
              : ingestedAtParsed.iso;
        }
      }
    }

    // Reconcile strictly preceding facts whose interval extends past `newValidFromMs`.
    for (const s of slotFacts) {
      if (s.validFromMs >= newValidFromMs) continue;
      const overlapsNewStart = s.validToMs === null || s.validToMs > newValidFromMs;
      if (!overlapsNewStart) continue;

      s.fact.validTo = validFromParsed.iso;
      if (!isFutureFact) {
        s.fact.supersededBy = id;
        s.fact.supersededAt =
          s.ingestedAtMs >= newIngestedAtMs ? s.fact.ingestedAt : ingestedAtParsed.iso;
        supersededIdSet.add(s.fact.id);
      }
    }
  }

  // Apply explicit `supersedesId` (supports cross-slot explicit supersession cleanly).
  if (explicitSupersedesId) {
    const explicitTarget = stagedState.facts.find((f) => f.id === explicitSupersedesId);
    if (explicitTarget && !supersededIdSet.has(explicitTarget.id)) {
      const targetValidToMs = parseTimestampMs(explicitTarget.validTo);
      if (targetValidToMs === null || targetValidToMs > newValidFromMs) {
        explicitTarget.validTo = validFromParsed.iso;
      }
      if (!isFutureFact) {
        explicitTarget.supersededBy = id;
        explicitTarget.supersededAt = ingestedAtParsed.iso;
        supersededIdSet.add(explicitTarget.id);
      }
    }
  }

  const supersededIds = [...supersededIdSet];
  const fact = ProjectFactNodeSchema.parse({
    ...preValidatedBase,
    validTo: candidateValidTo,
    supersededBy: candidateSupersededBy,
    supersededAt: candidateSupersededAt,
    provenanceParents: [...new Set([...baseProvenanceParents, ...supersededIds])].slice(0, 64),
  });

  stagedState.facts.push(fact);
  // Validate full staged state ceiling (e.g. max 20,000 facts) before persisting.
  ProjectKnowledgeGraphStateSchema.parse(stagedState);

  return { stagedState, fact, supersededIds };
}

export function executeQueryFacts(
  state: ProjectKnowledgeGraphState,
  query: ProjectFactQueryInput,
  deps: { nowMs: number; parseStrictIso: StrictIsoTimestampParser },
): ProjectFactNode[] {
  const { nowMs, parseStrictIso } = deps;
  const limit = Math.max(1, Math.min(500, Math.trunc(query.limit ?? 100)));
  const asOfValidMs = parseOptionalQueryTimestampMs(query.asOfValid, "asOfValid", parseStrictIso);
  const asOfIngestedMs = parseOptionalQueryTimestampMs(
    query.asOfIngested,
    "asOfIngested",
    parseStrictIso,
  );
  const includeSuperseded = query.includeSuperseded === true;
  const effectiveAsOfValidMs = asOfValidMs ?? nowMs;
  const entityNeedle = query.entity ? normalizeKey(query.entity) : "";
  const attrNeedle = query.attribute ? normalizeKey(query.attribute) : "";
  const tokens = query.query ? tokenizeSearch(query.query) : [];

  // When querying at a historical `asOfIngestedMs`, pre-index all facts' ingestion timestamps
  // and all facts known as of `asOfIngestedMs` by `(projectId, entity, attribute)` so we
  // reconstruct exact interval bounds and supersession visibility as known at that timestamp.
  let factIngestedMsById: Map<string, number> | null = null;
  let slotKnownAtIngest: Map<
    string,
    Array<{ readonly id: string; readonly index: number; readonly validFromMs: number; readonly ingestedMs: number }>
  > | null = null;
  if (asOfIngestedMs !== null) {
    factIngestedMsById = new Map();
    slotKnownAtIngest = new Map();
    for (let idx = 0; idx < state.facts.length; idx += 1) {
      const f = state.facts[idx];
      if (!f) continue;
      const fIngestedMs = parseTimestampMs(f.ingestedAt) ?? 0;
      factIngestedMsById.set(f.id, fIngestedMs);
      if (fIngestedMs > asOfIngestedMs) continue;
      const slotKey = `${f.projectId}\0${normalizeKey(f.entity)}\0${normalizeKey(f.attribute)}`;
      let bucket = slotKnownAtIngest.get(slotKey);
      if (!bucket) {
        bucket = [];
        slotKnownAtIngest.set(slotKey, bucket);
      }
      bucket.push({
        id: f.id,
        index: idx,
        validFromMs: parseTimestampMs(f.validFrom) ?? 0,
        ingestedMs: fIngestedMs,
      });
    }
  }

  const matches: Array<{ fact: ProjectFactNode; score: number }> = [];

  for (let idx = 0; idx < state.facts.length; idx += 1) {
    const fact = state.facts[idx];
    if (!fact) continue;
    if (query.projectId && fact.projectId !== query.projectId) continue;
    if (query.kind && fact.kind !== query.kind) continue;
    if (entityNeedle && !normalizeKey(fact.entity).includes(entityNeedle)) continue;
    if (attrNeedle && !normalizeKey(fact.attribute).includes(attrNeedle)) continue;

    const ingestedMs = parseTimestampMs(fact.ingestedAt) ?? 0;
    const validFromMs = parseTimestampMs(fact.validFrom) ?? 0;
    const supersededAtMs = parseTimestampMs(fact.supersededAt);

    if (asOfIngestedMs !== null && ingestedMs > asOfIngestedMs) {
      continue;
    }

    // Determine whether supersession & interval bounding were known as of `asOfIngestedMs`
    // (verifying BOTH `supersededAt <= asOfIngestedMs` AND the superseding fact's own
    // `ingestedAt <= asOfIngestedMs` so future-ingested superseding facts never leak backward!).
    const supersederIngestedMs =
      asOfIngestedMs !== null && fact.supersededBy !== null
        ? (factIngestedMsById?.get(fact.supersededBy) ?? null)
        : null;
    const supersededKnown =
      fact.supersededBy !== null &&
      (asOfIngestedMs === null ||
        (supersededAtMs !== null &&
          supersededAtMs <= asOfIngestedMs &&
          (supersederIngestedMs === null || supersederIngestedMs <= asOfIngestedMs)));

    let effectiveValidToMs: number | null;
    if (asOfIngestedMs === null) {
      effectiveValidToMs = parseTimestampMs(fact.validTo);
    } else {
      effectiveValidToMs = parseTimestampMs(fact.explicitValidTo);
      if (supersededKnown) {
        const storedValidToMs = parseTimestampMs(fact.validTo);
        if (
          storedValidToMs !== null &&
          (effectiveValidToMs === null || storedValidToMs < effectiveValidToMs)
        ) {
          effectiveValidToMs = storedValidToMs;
        }
      }
      const slotKey = `${fact.projectId}\0${normalizeKey(fact.entity)}\0${normalizeKey(fact.attribute)}`;
      const peers = slotKnownAtIngest?.get(slotKey) ?? [];
      for (const peer of peers) {
        if (peer.id === fact.id) continue;
        if (peer.validFromMs > validFromMs) {
          if (effectiveValidToMs === null || peer.validFromMs < effectiveValidToMs) {
            effectiveValidToMs = peer.validFromMs;
          }
        } else if (
          peer.validFromMs === validFromMs &&
          (peer.ingestedMs > ingestedMs || (peer.ingestedMs === ingestedMs && peer.index > idx))
        ) {
          effectiveValidToMs = validFromMs;
        }
      }
    }

    const enforceValidInterval = !includeSuperseded || asOfValidMs !== null;
    if (enforceValidInterval) {
      // Strict half-open interval `[validFrom, validTo)` against `effectiveAsOfValidMs`:
      // - Future facts (`validFromMs > effectiveAsOfValidMs`) are NEVER returned prematurely.
      // - Superseded/expired facts (`effectiveValidToMs <= effectiveAsOfValidMs`) are excluded.
      if (validFromMs > effectiveAsOfValidMs) continue;
      if (effectiveValidToMs !== null && effectiveValidToMs <= effectiveAsOfValidMs) continue;
      if (!includeSuperseded && supersededKnown && effectiveValidToMs === null) continue;
    }

    let score = supersededKnown ? 1 : 10;
    if (tokens.length > 0) {
      const hay = [
        fact.entity,
        fact.attribute,
        fact.value,
        fact.summary,
        fact.branch ?? "",
        ...fact.relatedFiles,
        ...fact.relatedSymbols,
        ...fact.tags,
      ]
        .join(" ")
        .toLowerCase();
      let hit = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) hit += 1;
      }
      if (hit === 0) continue;
      score += hit * 5;
    }

    matches.push({ fact, score });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const bMs = parseTimestampMs(b.fact.validFrom) ?? 0;
    const aMs = parseTimestampMs(a.fact.validFrom) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return b.fact.validFrom.localeCompare(a.fact.validFrom);
  });

  return matches.slice(0, limit).map((m) => structuredClone(m.fact));
}
