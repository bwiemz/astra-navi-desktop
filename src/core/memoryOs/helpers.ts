import { createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type {
  BitemporalEpisodicRecord,
  CompartmentKeyRecord,
  CompartmentVaultEntry,
  MemoryOsState,
  ProceduralSkillRecord,
  SemanticNote,
} from "./schemas.ts";
import type { MemoryOsIndexes, MemoryOsStats } from "./types.ts";

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "for", "from", "has", "have",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "were", "with",
]);

export function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function tokenizeMemoryText(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of matches) {
    if (STOP_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 48) break;
  }
  return out;
}

export function parseTimestampMs(ts: string | number | null | undefined): number | null {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : null;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : null;
}

export function toIsoTimestamp(ts: string | number | undefined, fallbackMs: number): string {
  if (typeof ts === "number" && Number.isFinite(ts)) return new Date(ts).toISOString();
  if (typeof ts === "string" && ts.trim().length > 0) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function digestErasureIdentifierImpl(id: string): string {
  return createHash("sha256").update(`astra-erased-id:v1:${id}`, "utf8").digest("hex");
}

export function compartmentAad(compartmentId: string, entryId: string, epoch: number): Buffer {
  return Buffer.from(`astra-memory-os:v1|${compartmentId}|${entryId}|${epoch}`, "utf8");
}

export function deriveCompartmentAesKey(
  masterKey: Buffer,
  salt: Buffer,
  compartmentId: string,
  epoch: number,
): Buffer {
  const info = Buffer.from(`astra-memory-os:compartment:${compartmentId}:epoch:${epoch}`, "utf8");
  const raw = hkdfSync("sha256", masterKey, salt, info, 32);
  return Buffer.from(raw);
}

export function emptyMemoryOsState(nowMs: number): MemoryOsState {
  return {
    schemaVersion: 1,
    masterKeyB64: randomBytes(32).toString("base64"),
    coreWorking: { facts: [], scratchpad: [] },
    episodicEvents: [],
    semanticNotes: [],
    proceduralSkills: [],
    resourceArtifacts: [],
    compartmentVault: {
      compartments: [],
      entries: [],
      erasedCompartments: [],
    },
    erasedNodeIdDigests: [],
    erasedCompartmentDigests: [],
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function slotKey(compartmentId: string, entity: string, attribute: string): string {
  return `${normalizeKey(compartmentId)}\u0000${normalizeKey(entity)}\u0000${normalizeKey(attribute)}`;
}

export function indexEpisodicRecord(
  indexes: MemoryOsIndexes,
  ev: BitemporalEpisodicRecord,
): void {
  indexes.episodicById.set(ev.id, ev);
  const sk = slotKey(ev.compartmentId, ev.entity, ev.attribute);
  const slotArr = indexes.episodicBySlot.get(sk) ?? [];
  slotArr.push(ev);
  indexes.episodicBySlot.set(sk, slotArr);

  const ek = normalizeKey(ev.entity);
  const entArr = indexes.episodicByEntity.get(ek) ?? [];
  entArr.push(ev);
  indexes.episodicByEntity.set(ek, entArr);

  const tokens = tokenizeMemoryText(
    `${ev.entity} ${ev.attribute} ${ev.value} ${ev.summary} ${ev.tags.join(" ")}`,
  );
  for (const tok of tokens) {
    let bucket = indexes.episodicTokenIndex.get(tok);
    if (!bucket) {
      bucket = new Set();
      indexes.episodicTokenIndex.set(tok, bucket);
    }
    bucket.add(ev.id);
  }
}

export function indexSemanticNote(indexes: MemoryOsIndexes, note: SemanticNote): void {
  indexes.semanticById.set(note.id, note);
  const tokens = tokenizeMemoryText(
    `${note.title} ${note.content} ${note.keywords.join(" ")} ${note.tags.join(" ")}`,
  );
  for (const tok of tokens) {
    let bucket = indexes.semanticTokenIndex.get(tok);
    if (!bucket) {
      bucket = new Set();
      indexes.semanticTokenIndex.set(tok, bucket);
    }
    bucket.add(note.id);
  }
}

export function rebuildMemoryOsIndexes(indexes: MemoryOsIndexes, state: MemoryOsState): void {
  indexes.episodicBySlot.clear();
  indexes.episodicByEntity.clear();
  indexes.episodicById.clear();
  indexes.semanticById.clear();
  indexes.semanticTokenIndex.clear();
  indexes.episodicTokenIndex.clear();

  for (const ev of state.episodicEvents) {
    indexEpisodicRecord(indexes, ev);
  }
  for (const note of state.semanticNotes) {
    indexSemanticNote(indexes, note);
  }
}

export function computeStats(state: MemoryOsState): MemoryOsStats {
  let episodicActiveCount = 0;
  for (const ev of state.episodicEvents) {
    if (ev.supersededAt === null && ev.validTo === null) episodicActiveCount += 1;
  }
  let semanticLinkCount = 0;
  for (const n of state.semanticNotes) {
    semanticLinkCount += n.links.length;
  }
  return {
    coreFactCount: state.coreWorking.facts.length,
    scratchpadCount: state.coreWorking.scratchpad.length,
    episodicTotalCount: state.episodicEvents.length,
    episodicActiveCount,
    semanticNoteCount: state.semanticNotes.length,
    semanticLinkCount,
    proceduralSkillCount: state.proceduralSkills.length,
    resourceArtifactCount: state.resourceArtifacts.length,
    activeCompartmentCount: state.compartmentVault.compartments.length,
    vaultEntryCount: state.compartmentVault.entries.length,
    erasedCompartmentCount: state.compartmentVault.erasedCompartments.length,
    erasedNodeDigestCount: state.erasedNodeIdDigests.length,
  };
}

export function cloneSemanticNote(note: SemanticNote): SemanticNote {
  return {
    ...note,
    keywords: [...note.keywords],
    tags: [...note.tags],
    links: note.links.map((l) => ({ ...l })),
    provenanceParents: [...note.provenanceParents],
  };
}

export function cloneProceduralSkill(skill: ProceduralSkillRecord): ProceduralSkillRecord {
  return {
    ...skill,
    steps: [...skill.steps],
    preconditions: [...skill.preconditions],
    tags: [...skill.tags],
    provenanceParents: [...skill.provenanceParents],
  };
}

export function decryptVaultEntryInternal<T = unknown>(
  state: MemoryOsState,
  comp: CompartmentKeyRecord,
  entry: CompartmentVaultEntry,
): T {
  const masterKey = Buffer.from(state.masterKeyB64, "base64");
  const salt = Buffer.from(comp.saltB64, "base64");
  const derivedKey = deriveCompartmentAesKey(masterKey, salt, comp.compartmentId, entry.epoch);
  try {
    const iv = Buffer.from(entry.ivB64, "base64");
    const tag = Buffer.from(entry.tagB64, "base64");
    const ct = Buffer.from(entry.ciphertextB64, "base64");
    const aad = compartmentAad(comp.compartmentId, entry.entryId, entry.epoch);
    const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as T;
  } finally {
    derivedKey.fill(0);
    masterKey.fill(0);
    salt.fill(0);
  }
}

export function ensureCompartmentKeyInternal(
  state: MemoryOsState,
  compartmentId: string,
  nowMs: number,
  label?: string,
): CompartmentKeyRecord {
  const cleanId = compartmentId.trim();
  if (!cleanId) throw new Error("Compartment ID cannot be empty.");
  const existing = state.compartmentVault.compartments.find((c) => c.compartmentId === cleanId);
  if (existing) return existing;

  const priorErased = state.compartmentVault.erasedCompartments.find(
    (e) => e.compartmentId === cleanId,
  );
  const nextEpoch = (priorErased?.lastEpoch ?? 0) + 1;
  const nowIso = new Date(nowMs).toISOString();
  const created: CompartmentKeyRecord = {
    compartmentId: cleanId,
    label: label?.trim() || cleanId,
    epoch: nextEpoch,
    saltB64: randomBytes(32).toString("base64"),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  state.compartmentVault.compartments.push(created);
  return created;
}
