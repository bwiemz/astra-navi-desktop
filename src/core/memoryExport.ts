import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
import {
  AUTOBIOGRAPHICAL_MEMORY_SCHEMA,
  buildAutobiographicalMemoryView,
  capturePersonaVoiceSnapshot,
  diffPersonaVoiceSnapshots,
  renderAutobiographicalMarkdown,
  verifyPersonaVoiceSnapshot,
  type AutobiographicalMemoryView,
  type AutobiographicalRoutineSummary,
  type PersonaVoiceContinuitySnapshot,
} from "./autobiographicalMemory.ts";
import type { CompanionStateData } from "./companionState.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";
import { EpisodicGraph, type EpisodeContext, type EpisodeKind, type EpisodeRecord } from "./episodic.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { describeLearned, inspectMemoryItem } from "./learned.ts";
import {
  BiTemporalEdgeSchema,
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isGraphEdgeExcluded,
  isUntrustedOrLocalOnlyMemory,
  MEMORY_KINDS,
  MemoryContractError,
  MemoryStore,
  parseReviewDecision,
  SET_ASIDE_KEEP_DAYS,
  type BiTemporalEdge,
  type Memory,
  type MemoryKind,
} from "./memory.ts";
import type { MemoryConnectorManager } from "./memoryConnectors/index.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  withoutSecrets,
  type LocalSecretBackendProbe,
} from "./secrets.ts";
import { HerStore } from "./store.ts";
import type { MemorySyncBridge } from "./sync/memorySyncBridge.ts";
import type { VaultRagIndex } from "./vaultRag.ts";

export const MEMORY_BUNDLE_SCHEMA = "astra.memory.v1";

/** The JSON-LD `@context` the export writes; a YAML bundle is read as if it carried it. */
const MEMORY_BUNDLE_CONTEXT = {
  "@vocab": "https://astranavi.app/schema/memory/v1#",
  schema: "https://schema.org/",
  memories: "schema:itemListElement",
  episodes: "schema:Event",
  validFrom: "schema:startDate",
  validUntil: "schema:endDate",
};

export type MemoryExportFormat = "jsonld" | "markdown" | "yaml";

export interface ExportMemoryBundleOptions {
  dataDir: string;
  format?: MemoryExportFormat;
  store?: HerStore;
  memoryStore?: MemoryStore;
  episodicGraph?: EpisodicGraph;
  exclusionPolicy?: ExclusionPolicy;
  encryptedStore?: EncryptedStore;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  passphrase?: string;
  includeInvalidated?: boolean;
  /** Optional transient affective state for the 4th autobiographical layer (`state_responsive`). */
  companionState?: CompanionStateData | null;
  /** Optional recurring work-rhythm summaries for the `pattern` autobiographical layer. */
  routines?: readonly AutobiographicalRoutineSummary[];
  /** Optional pinned persona/voice snapshot to include for companion identity continuity. */
  personaVoiceSnapshot?: PersonaVoiceContinuitySnapshot | null;
  /** When true, includes structured 4-layer `autobiographicalLayers` in JSON-LD / Markdown exports. */
  includeAutobiographicalLayers?: boolean;
}

export interface ImportMemoryBundleOptions {
  dataDir: string;
  bundle: unknown;
  store?: HerStore;
  memoryStore?: MemoryStore;
  episodicGraph?: EpisodicGraph;
  encryptedStore?: EncryptedStore;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  passphrase?: string;
  exclusionPolicy?: ExclusionPolicy;
}

export interface MemorySubsystemDeps {
  exclusionPolicy?: ExclusionPolicy;
  encryptedStore?: EncryptedStore;
  vaultRag?: VaultRagIndex;
  connectorManager?: MemoryConnectorManager;
  syncBridge?: MemorySyncBridge | (() => MemorySyncBridge | null | undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoTimestamp(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw.trim())) return false;
  return Number.isFinite(Date.parse(raw));
}

function sanitizeMemoryForExport(memory: Memory): Memory {
  const exported: Memory = {
    ...memory,
    text: withoutSecrets(memory.text),
    points: memory.points.map((p) => withoutSecrets(p)),
    tags: memory.tags.map((t) => withoutSecrets(t)),
    ...(memory.reason ? { reason: withoutSecrets(memory.reason) } : {}),
    ...(memory.sourceExcerpt ? { sourceExcerpt: withoutSecrets(memory.sourceExcerpt) } : {}),
    ...(memory.subject ? { subject: withoutSecrets(memory.subject) } : {}),
    ...(memory.field ? { field: withoutSecrets(memory.field) } : {}),
    ...(memory.value ? { value: withoutSecrets(memory.value) } : {}),
  };
  // Times of messages that are kept here only.
  delete exported.madeOf;
  delete exported.under;
  return exported;
}

function sanitizeEdgeForExport(edge: BiTemporalEdge): BiTemporalEdge {
  return {
    ...edge,
    sourceEntity: withoutSecrets(edge.sourceEntity),
    relation: withoutSecrets(edge.relation),
    targetEntity: withoutSecrets(edge.targetEntity),
  };
}

function sanitizeEpisodeForExport(ep: EpisodeRecord): EpisodeRecord {
  return {
    ...ep,
    contextBucket: withoutSecrets(ep.contextBucket),
    activeApp: withoutSecrets(ep.activeApp),
    summary: withoutSecrets(ep.summary),
    ...(ep.context
      ? {
          context: {
            ...(ep.context.windowTitle
              ? { windowTitle: withoutSecrets(ep.context.windowTitle) }
              : {}),
            ...(ep.context.fileUri ? { fileUri: withoutSecrets(ep.context.fileUri) } : {}),
            ...(ep.context.calendarEvent
              ? { calendarEvent: withoutSecrets(ep.context.calendarEvent) }
              : {}),
            ...(ep.context.participants
              ? { participants: ep.context.participants.map((p) => withoutSecrets(p)) }
              : {}),
            ...(ep.context.transcriptExcerpt
              ? { transcriptExcerpt: withoutSecrets(ep.context.transcriptExcerpt) }
              : {}),
            ...(ep.context.url ? { url: withoutSecrets(ep.context.url) } : {}),
          },
        }
      : {}),
  };
}

function toYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const str = String(value);
  return JSON.stringify(str);
}

function renderYamlBundle(payload: {
  schema: string;
  exportedAt: string;
  memories: readonly Memory[];
  episodes: readonly EpisodeRecord[];
}): string {
  const lines: string[] = [
    `schema: ${toYamlScalar(payload.schema)}`,
    `exportedAt: ${toYamlScalar(payload.exportedAt)}`,
    "memories:",
  ];
  if (payload.memories.length === 0) {
    lines.push("  []");
  } else {
    for (const m of payload.memories) {
      lines.push(`  - id: ${toYamlScalar(m.id)}`);
      lines.push(`    kind: ${toYamlScalar(m.kind)}`);
      lines.push(`    text: ${toYamlScalar(m.text)}`);
      lines.push(`    provenanceClass: ${toYamlScalar(inferProvenanceClass(m))}`);
      lines.push(`    pinned: ${Boolean(m.pinned)}`);
      lines.push(`    validFrom: ${toYamlScalar(m.validFrom ?? m.createdAt)}`);
      lines.push(`    validUntil: ${toYamlScalar(m.validUntil ?? null)}`);
    }
  }
  lines.push("episodes:");
  if (payload.episodes.length === 0) {
    lines.push("  []");
  } else {
    for (const ep of payload.episodes) {
      lines.push(`  - id: ${ep.id}`);
      lines.push(`    at: ${toYamlScalar(ep.at)}`);
      lines.push(`    kind: ${toYamlScalar(ep.kind)}`);
      lines.push(`    summary: ${toYamlScalar(ep.summary)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Exports long-term memories, bi-temporal lineage, graph edges, owner rules, and
 * contextual episodes into an open `astra.memory.v1` JSON-LD, Markdown, or YAML bundle,
 * excluding secrets, quarantined entries, `outside_tainted` records, and `ExclusionPolicy` matches.
 */
export async function exportMemoryBundle(
  options: ExportMemoryBundleOptions,
): Promise<Record<string, unknown>> {
  const dataDir = resolve(options.dataDir);
  const format: MemoryExportFormat = options.format ?? "jsonld";
  const dbPath = join(dataDir, "her.db");
  const memPath = join(dataDir, "memory.json");

  let resolvedEncryptedStore =
    options.store?.getEncryptedStore() ??
    options.memoryStore?.getEncryptedStore() ??
    options.encryptedStore ??
    undefined;
  if (!resolvedEncryptedStore && detectExistingCiphertextSync(dataDir).length > 0) {
    resolvedEncryptedStore = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({
        dataDir,
        keyring: options.keyring,
        secretBackend: options.secretBackend,
        passphrase: options.passphrase,
      }),
    );
  }
  resolvedEncryptedStore?.verifyKeyAccess();

  let localStore: HerStore | null = null;
  const store =
    options.store ??
    (existsSync(dbPath)
      ? (localStore = new HerStore(dbPath, { encryptedStore: resolvedEncryptedStore }))
      : undefined);

  try {
    let memoryStore = options.memoryStore;
    if (!memoryStore) {
      memoryStore = new MemoryStore(memPath, store, {
        encryptedStore: resolvedEncryptedStore,
      });
      await memoryStore.load();
    }
    const episodic = options.episodicGraph ?? (store ? new EpisodicGraph(store) : undefined);

    const includeInvalidated = options.includeInvalidated !== false;
    const rawMemories = memoryStore.allHistory();
    const excludedIds = new Set<string>();
    const exportedMemories: Memory[] = [];

    for (const m of rawMemories) {
      if (isUntrustedOrLocalOnlyMemory(m)) {
        excludedIds.add(m.id);
        continue;
      }
      if (!includeInvalidated && m.validUntil !== undefined && m.validUntil !== null) {
        continue;
      }
      if (options.exclusionPolicy?.isMemoryExcluded(m)) {
        excludedIds.add(m.id);
        continue;
      }
      exportedMemories.push(sanitizeMemoryForExport(m));
    }

    const edges = memoryStore
      .getEdges({
        includeInvalidated,
        includeQuarantined: false,
        includeOutsideTainted: false,
      })
      .filter(
        (e) =>
          (e.factId === null || !excludedIds.has(e.factId)) &&
          !isGraphEdgeExcluded(options.exclusionPolicy, e),
      )
      .map(sanitizeEdgeForExport);

    const ownerRules = memoryStore.ownerRules().map((r) => ({ ...r, text: withoutSecrets(r.text) }));
    const episodes = episodic
      ? episodic
          .queryEpisodes({
            includeInvalidated,
            includeOutsideTainted: false,
            exclusionPolicy: options.exclusionPolicy,
            limit: 500,
          })
          .filter(
            (ep) =>
              ep.activeApp !== "screen_timeline" &&
              !ep.contextBucket.startsWith("connector:") &&
              !options.exclusionPolicy?.isEpisodeExcluded(ep),
          )
          .map(sanitizeEpisodeForExport)
      : [];

    const exportedAt = new Date().toISOString();
    const autobiographicalView: AutobiographicalMemoryView | undefined =
      options.includeAutobiographicalLayers === true ||
      options.companionState !== undefined ||
      options.personaVoiceSnapshot !== undefined ||
      options.routines !== undefined
        ? buildAutobiographicalMemoryView({
            memories: exportedMemories,
            episodes,
            edges,
            ownerRules,
            routines: options.routines,
            companionState: options.companionState ?? null,
            personaVoiceSnapshot: options.personaVoiceSnapshot ?? null,
            generatedAt: exportedAt,
          })
        : undefined;

    if (format === "markdown") {
      if (options.includeAutobiographicalLayers === true && autobiographicalView) {
        return {
          schema: AUTOBIOGRAPHICAL_MEMORY_SCHEMA,
          format: "markdown",
          exportedAt,
          markdown: renderAutobiographicalMarkdown(autobiographicalView),
          memoryCount: exportedMemories.length,
          episodeCount: episodes.length,
          layerCounts: autobiographicalView.counts,
        };
      }
      const activeOnly = exportedMemories.filter((m) => isActiveMemory(m));
      const baseMd = describeLearned(activeOnly, memPath);
      const epLines =
        episodes.length > 0
          ? [
              "",
              "## Contextual Episodes",
              "",
              ...episodes.map((ep) => `- [${ep.at}] (${ep.activeApp}) ${ep.summary}`),
              "",
            ].join("\n")
          : "";
      return {
        schema: MEMORY_BUNDLE_SCHEMA,
        format: "markdown",
        exportedAt,
        markdown: `${baseMd}${epLines}`,
        memoryCount: exportedMemories.length,
        episodeCount: episodes.length,
      };
    }

    if (format === "yaml") {
      return {
        schema: MEMORY_BUNDLE_SCHEMA,
        format: "yaml",
        exportedAt,
        yaml: renderYamlBundle({
          schema: MEMORY_BUNDLE_SCHEMA,
          exportedAt,
          memories: exportedMemories,
          episodes,
        }),
        memoryCount: exportedMemories.length,
        episodeCount: episodes.length,
      };
    }

    return {
      schema: MEMORY_BUNDLE_SCHEMA,
      "@context": { ...MEMORY_BUNDLE_CONTEXT },
      exportedAt,
      memories: exportedMemories,
      edges,
      ownerRules,
      episodes,
      ...(autobiographicalView
        ? {
            autobiographicalLayers: autobiographicalView.layers,
            autobiographicalCounts: autobiographicalView.counts,
            ...(autobiographicalView.personaVoiceSnapshot
              ? { personaVoiceSnapshot: autobiographicalView.personaVoiceSnapshot }
              : {}),
          }
        : {}),
    };
  } finally {
    if (localStore && localStore.isOpen) {
      localStore.close();
    }
  }
}

/** Kinds of episode this app records; a bundle naming another is refused. */
const EPISODE_KINDS: readonly EpisodeKind[] = [
  "proactive_alert",
  "reminder",
  "standing_order",
  "window_action",
  "routine_offer",
  "memory_mutation",
  "dream_consolidation",
  "contextual_event",
];

/** Said when asked to import the Markdown export, which is written for reading only. */
export const MARKDOWN_EXPORT_NOT_IMPORTABLE =
  "The Markdown export is a copy for reading and cannot be imported. Export as JSON-LD (astra memory export) or YAML (astra memory export --format yaml) to move notes.";

/** The largest exported file `memory.import` reads from a path. */
const MAX_IMPORT_FILE_BYTES = 64 * 1024 * 1024;

/** The keys the YAML export writes for each list item; any other key is refused. */
const YAML_ITEM_KEYS: Record<"memories" | "episodes", ReadonlySet<string>> = {
  memories: new Set(["id", "kind", "text", "provenanceClass", "pinned", "validFrom", "validUntil"]),
  episodes: new Set(["id", "at", "kind", "summary"]),
};

function yamlLineError(lineNo: number, what: string): Error {
  return new Error(`Invalid YAML memory bundle: line ${lineNo} ${what}.`);
}

/**
 * Reads the YAML `exportMemoryBundle` writes, and only that: top-level `schema`, `exportedAt`,
 * `memories` and `episodes`, list items with the keys it writes, every value a JSON scalar.
 * Anything else is refused by line number, never quoted.
 */
function parseYamlBundle(text: string): Record<string, unknown> {
  const top = new Map<string, unknown>();
  const lists: Record<"memories" | "episodes", Record<string, unknown>[]> = {
    memories: [],
    episodes: [],
  };
  const emptied = new Set<string>();
  let section: "memories" | "episodes" | null = null;
  let item: Record<string, unknown> | null = null;
  const scalar = (raw: string, lineNo: number): unknown => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw yamlLineError(lineNo, "has a value this app does not write");
    }
  };
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1;
    if (line.trim() === "") continue;
    const topKey = /^([A-Za-z]+):(?: (.+))?$/.exec(line);
    if (topKey) {
      const [, key = "", value] = topKey;
      if (top.has(key)) throw yamlLineError(lineNo, "repeats a top-level key");
      item = null;
      if (key === "memories" || key === "episodes") {
        if (value !== undefined) throw yamlLineError(lineNo, "should start a list");
        top.set(key, lists[key]);
        section = key;
      } else if (key === "schema" || key === "exportedAt") {
        if (value === undefined) throw yamlLineError(lineNo, "has no value");
        top.set(key, scalar(value, lineNo));
        section = null;
      } else {
        throw yamlLineError(lineNo, "has a top-level key this app does not write");
      }
      continue;
    }
    if (section === null || emptied.has(section)) {
      throw yamlLineError(lineNo, "is not in the form this app writes");
    }
    if (line === "  []") {
      if (lists[section].length > 0) {
        throw yamlLineError(lineNo, "is not in the form this app writes");
      }
      emptied.add(section);
      continue;
    }
    const entry = /^( {2}- | {4})([A-Za-z]+): (.+)$/.exec(line);
    if (!entry) throw yamlLineError(lineNo, "is not in the form this app writes");
    const [, lead, key = "", value = ""] = entry;
    if (lead === "  - ") {
      item = {};
      lists[section].push(item);
    } else if (item === null) {
      throw yamlLineError(lineNo, "is not inside a list item");
    }
    if (!YAML_ITEM_KEYS[section].has(key)) {
      throw yamlLineError(lineNo, `has a key this app does not write in ${section}`);
    }
    if (Object.hasOwn(item, key)) throw yamlLineError(lineNo, "repeats a key");
    item[key] = scalar(value, lineNo);
  }
  if (!top.has("schema") || !top.has("memories")) {
    throw new Error('Invalid YAML memory bundle: it needs "schema" and "memories".');
  }
  // Episode ids in the file are the exporting device's row numbers; the importer never reads them.
  return {
    schema: top.get("schema"),
    "@context": MEMORY_BUNDLE_CONTEXT,
    memories: lists.memories,
    episodes: lists.episodes,
  };
}

/**
 * Reads the text of a file `astra memory export` wrote: JSON-LD (or the JSON the `memory.export`
 * RPC returns, for any format) or YAML. The Markdown export is refused: it is for reading.
 */
export function parseMemoryBundleText(text: string): unknown {
  const body = text.replace(/^\uFEFF/, "");
  const start = body.trimStart();
  if (start.startsWith("{")) {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      // The parser's own message can quote the file; say only what is wrong with it.
      throw new Error("Invalid memory bundle: the file is not valid JSON.");
    }
  }
  if (start.startsWith("schema:")) return { format: "yaml", yaml: body };
  if (start.startsWith("#")) throw new Error(MARKDOWN_EXPORT_NOT_IMPORTABLE);
  throw new Error(
    "Not a memory bundle: expected the JSON-LD or YAML that astra memory export writes.",
  );
}

/** The bundle as an object, whichever form the export took. */
function normalizeBundleInput(input: unknown): {
  bundle: Record<string, unknown>;
  format: "jsonld" | "yaml";
} {
  const parsed = typeof input === "string" ? parseMemoryBundleText(input) : input;
  if (!isRecord(parsed)) {
    throw new Error("Invalid memory bundle: expected JSON-LD object.");
  }
  if (parsed["format"] === "markdown") throw new Error(MARKDOWN_EXPORT_NOT_IMPORTABLE);
  if (parsed["format"] === "yaml") {
    if (typeof parsed["yaml"] !== "string") {
      throw new Error('Invalid memory bundle: "yaml" must be the exported YAML text.');
    }
    return { bundle: parseYamlBundle(parsed["yaml"]), format: "yaml" };
  }
  return { bundle: parsed, format: "jsonld" };
}

/** A link to leave out because the policy excludes either end or the fact it states. */
function edgeExcludedBy(policy: ExclusionPolicy, edge: BiTemporalEdge): boolean {
  return (
    isGraphEdgeExcluded(policy, edge) ||
    policy.isMemoryExcluded({
      tags: [edge.sourceEntity, edge.targetEntity],
      text: `${edge.sourceEntity} ${edge.relation} ${edge.targetEntity}`,
    }) ||
    policy.isExcluded({ path: edge.sourceEntity }) ||
    policy.isExcluded({ path: edge.targetEntity }) ||
    policy.isExcluded({ url: edge.sourceEntity }) ||
    policy.isExcluded({ url: edge.targetEntity })
  );
}

/** What `importMemoryBundle` did with a bundle. */
export interface ImportMemoryBundleResult {
  /** The form the bundle was in. */
  format: "jsonld" | "yaml";
  importedMemories: number;
  importedEdges: number;
  importedEpisodes: number;
  /**
   * Notes left as they are here: a note with the same id is already here, the note is excluded,
   * or a pinned or owner-written note here holds the same subject and field.
   */
  skippedMemories: number;
  /** Links left out: already here, excluded, or not on a note imported now. */
  skippedEdges: number;
  /** Episodes left out: already here (same time and summary), excluded, or empty. */
  skippedEpisodes: number;
  /** Owner rules in the bundle: exported for reading, never imported. */
  ownerRulesNotImported: number;
}

/**
 * Imports a bundle `exportMemoryBundle` wrote: JSON-LD (the object or its text) or YAML
 * (`{ format: "yaml", yaml }` or its text). The Markdown export is refused: it is for reading.
 *
 * The whole bundle is checked before anything is written, and refused whole when anything in it
 * is malformed, poisoned, tainted, or marked untrusted, local-only, quarantined or from a
 * connector. What comes in is marked imported (`source` and `provenanceClass` "imported",
 * whatever the file claims) and unpinned, so a file never gives its notes trust they did not
 * have. Nothing here is replaced: a note or link whose id is already here, and a note on the
 * same subject and field as a pinned or owner-written note here, is skipped and counted. Links
 * come only with the notes they belong to. Owner rules are never imported. A write that fails
 * part-way takes out what this import wrote.
 */
export async function importMemoryBundle(
  options: ImportMemoryBundleOptions,
): Promise<ImportMemoryBundleResult> {
  const { bundle: raw, format } = normalizeBundleInput(options.bundle);
  if (raw["schema"] !== MEMORY_BUNDLE_SCHEMA) {
    throw new Error(
      `Unsupported memory bundle schema "${String(raw["schema"] ?? "")}": expected "${MEMORY_BUNDLE_SCHEMA}".`,
    );
  }
  const atContext = raw["@context"];
  if (
    atContext === undefined ||
    atContext === null ||
    (typeof atContext !== "string" && !isRecord(atContext)) ||
    (typeof atContext === "string" && !atContext.trim())
  ) {
    throw new Error('Invalid memory bundle: missing required "@context".');
  }
  if (!Array.isArray(raw["memories"])) {
    throw new Error('Invalid memory bundle: "memories" must be an array.');
  }

  const validatedMemories: Memory[] = [];
  const bundleIds = new Set<string>();
  for (const item of raw["memories"]) {
    if (!isRecord(item)) {
      throw new Error("Invalid memory entry in bundle.");
    }
    const kindRaw = typeof item["kind"] === "string" ? item["kind"] : "";
    if (!(MEMORY_KINDS as readonly string[]).includes(kindRaw)) {
      throw new Error(`Unsupported memory kind "${kindRaw}" in bundle.`);
    }
    const text = typeof item["text"] === "string" ? item["text"].trim() : "";
    if (!text) {
      throw new Error("Memory entry in bundle must have non-empty text.");
    }
    for (const dateField of ["createdAt", "updatedAt", "validFrom", "ingestedAt"] as const) {
      if (item[dateField] !== undefined && !isValidIsoTimestamp(item[dateField])) {
        throw new Error(`Invalid ISO timestamp for "${dateField}" in bundle.`);
      }
    }
    if (
      item["validUntil"] !== undefined &&
      item["validUntil"] !== null &&
      !isValidIsoTimestamp(item["validUntil"])
    ) {
      throw new Error('Invalid ISO timestamp for "validUntil" in bundle.');
    }

    const points = Array.isArray(item["points"])
      ? item["points"].filter((p): p is string => typeof p === "string")
      : [];
    const tags = Array.isArray(item["tags"])
      ? item["tags"].filter((t): t is string => typeof t === "string")
      : [];
    const reason = typeof item["reason"] === "string" ? item["reason"] : undefined;
    const sourceExcerpt =
      typeof item["sourceExcerpt"] === "string" ? item["sourceExcerpt"] : undefined;
    const subject = typeof item["subject"] === "string" ? item["subject"] : undefined;
    const field = typeof item["field"] === "string" ? item["field"] : undefined;
    const value = typeof item["value"] === "string" ? item["value"] : undefined;

    // Unconditional poisoning screen regardless of claimed provenanceClass
    const poison = detectMemoryPoisoning(text, [
      ...points,
      ...(reason ? [reason] : []),
      ...(sourceExcerpt ? [sourceExcerpt] : []),
      ...(subject ? [subject] : []),
      ...(field ? [field] : []),
      ...(value ? [value] : []),
    ]);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked poisoned memory entry during bundle import (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
      );
    }

    if (item["provenanceClass"] === "outside_tainted") {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing outside_tainted memory entry.",
      );
    }
    // The export never writes these; a file that has them did not come from it, and importing
    // the note without its mark would let it reach a prompt, a peer or the cloud.
    if (
      item["quarantined"] === true ||
      item["tainted"] === true ||
      item["trust"] === "untrusted" ||
      item["classification"] === "local-only" ||
      item["connectorKind"] !== undefined ||
      isUntrustedOrLocalOnlyMemory({ kind: kindRaw as MemoryKind, tags })
    ) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing a note marked untrusted, tainted, local-only, quarantined or from a connector.",
      );
    }

    const id =
      typeof item["id"] === "string" && item["id"].trim()
        ? item["id"].trim()
        : randomBytes(4).toString("hex");
    if (bundleIds.has(id)) {
      throw new Error(`Invalid memory bundle: note "${id}" appears more than once.`);
    }
    bundleIds.add(id);

    const nowIso = new Date().toISOString();
    const createdAt = typeof item["createdAt"] === "string" ? item["createdAt"] : nowIso;
    const updatedAt = typeof item["updatedAt"] === "string" ? item["updatedAt"] : createdAt;
    // Marked imported and unpinned, whatever the file claims: a file is not the owner's word.
    validatedMemories.push({
      id,
      kind: kindRaw as MemoryKind,
      text,
      points,
      tags,
      createdAt,
      updatedAt,
      hits: typeof item["hits"] === "number" && Number.isFinite(item["hits"]) ? item["hits"] : 0,
      source: "imported",
      provenanceClass: "imported",
      ...(reason ? { reason } : {}),
      ...(sourceExcerpt ? { sourceExcerpt } : {}),
      ...(typeof item["namespace"] === "string" ? { namespace: item["namespace"] } : {}),
      ...(subject !== undefined ? { subject } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(value !== undefined ? { value } : {}),
      validFrom: typeof item["validFrom"] === "string" ? item["validFrom"] : createdAt,
      validUntil: typeof item["validUntil"] === "string" ? item["validUntil"] : null,
      ingestedAt: typeof item["ingestedAt"] === "string" ? item["ingestedAt"] : nowIso,
      // An episode id is a row number on the device that wrote it: here it would name an
      // unrelated episode, so it is not carried over.
      invalidatedByEpisodeId: null,
      sourceTurnId: typeof item["sourceTurnId"] === "string" ? item["sourceTurnId"] : null,
    });
  }

  if (raw["episodes"] !== undefined && !Array.isArray(raw["episodes"])) {
    throw new Error('Invalid memory bundle: "episodes" must be an array.');
  }
  const rawEpisodes = Array.isArray(raw["episodes"]) ? raw["episodes"] : [];
  const validatedEpisodes: {
    at: string;
    kind: EpisodeKind;
    contextBucket: string;
    activeApp: string;
    mode: string;
    summary: string;
    actionKey: string | null;
    context?: EpisodeContext;
  }[] = [];
  for (const ep of rawEpisodes) {
    if (!isRecord(ep)) throw new Error("Invalid episode entry in bundle.");
    const summary = typeof ep["summary"] === "string" ? ep["summary"].trim() : "";
    if (!summary) continue;
    if (ep["at"] !== undefined && !isValidIsoTimestamp(ep["at"])) {
      throw new Error('Invalid ISO timestamp for episode "at" in bundle.');
    }
    const epKind = ep["kind"] ?? "contextual_event";
    if (typeof epKind !== "string" || !(EPISODE_KINDS as readonly string[]).includes(epKind)) {
      throw new Error("Unsupported episode kind in bundle.");
    }
    if (ep["provenanceClass"] === "outside_tainted") {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing outside_tainted episode entry.",
      );
    }

    let validatedContext: EpisodeContext | undefined;
    if (ep["context"] !== undefined) {
      if (!isRecord(ep["context"])) {
        throw new Error("Invalid episode context in bundle.");
      }
      const c = ep["context"];
      const ctx: EpisodeContext = {};
      if (c["windowTitle"] !== undefined) {
        if (typeof c["windowTitle"] !== "string") throw new Error("Invalid episode context.windowTitle.");
        if (c["windowTitle"].trim()) ctx.windowTitle = c["windowTitle"].trim();
      }
      if (c["fileUri"] !== undefined) {
        if (typeof c["fileUri"] !== "string") throw new Error("Invalid episode context.fileUri.");
        if (c["fileUri"].trim()) ctx.fileUri = c["fileUri"].trim();
      }
      if (c["calendarEvent"] !== undefined) {
        if (typeof c["calendarEvent"] !== "string") throw new Error("Invalid episode context.calendarEvent.");
        if (c["calendarEvent"].trim()) ctx.calendarEvent = c["calendarEvent"].trim();
      }
      if (c["transcriptExcerpt"] !== undefined) {
        if (typeof c["transcriptExcerpt"] !== "string") {
          throw new Error("Invalid episode context.transcriptExcerpt.");
        }
        if (c["transcriptExcerpt"].trim()) ctx.transcriptExcerpt = c["transcriptExcerpt"].trim();
      }
      if (c["url"] !== undefined) {
        if (typeof c["url"] !== "string") throw new Error("Invalid episode context.url.");
        if (c["url"].trim()) ctx.url = c["url"].trim();
      }
      if (c["participants"] !== undefined) {
        if (!Array.isArray(c["participants"]) || !c["participants"].every((p) => typeof p === "string")) {
          throw new Error("Invalid episode context.participants.");
        }
        const cleanParticipants = c["participants"].map((p) => p.trim()).filter(Boolean);
        if (cleanParticipants.length > 0) ctx.participants = cleanParticipants;
      }
      if (Object.keys(ctx).length > 0) {
        validatedContext = ctx;
      }
    }

    const activeApp = typeof ep["activeApp"] === "string" ? ep["activeApp"] : "imported";
    const epPoison = detectMemoryPoisoning(summary, [
      activeApp,
      ...(validatedContext?.windowTitle ? [validatedContext.windowTitle] : []),
      ...(validatedContext?.fileUri ? [validatedContext.fileUri] : []),
      ...(validatedContext?.calendarEvent ? [validatedContext.calendarEvent] : []),
      ...(validatedContext?.transcriptExcerpt ? [validatedContext.transcriptExcerpt] : []),
      ...(validatedContext?.url ? [validatedContext.url] : []),
      ...(validatedContext?.participants ?? []),
    ]);
    if (epPoison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked poisoned episode entry during bundle import (${epPoison.category}).`,
      );
    }

    validatedEpisodes.push({
      at: typeof ep["at"] === "string" ? ep["at"] : new Date().toISOString(),
      kind: epKind as EpisodeKind,
      contextBucket:
        typeof ep["contextBucket"] === "string" ? ep["contextBucket"] : "imported:general:any",
      activeApp,
      mode: typeof ep["mode"] === "string" ? ep["mode"] : "active",
      summary,
      actionKey: typeof ep["actionKey"] === "string" ? ep["actionKey"] : null,
      ...(validatedContext ? { context: validatedContext } : {}),
    });
  }

  if (raw["edges"] !== undefined && !Array.isArray(raw["edges"])) {
    throw new Error('Invalid memory bundle: "edges" must be an array.');
  }
  const rawEdges = Array.isArray(raw["edges"]) ? raw["edges"] : [];
  const validatedEdges: BiTemporalEdge[] = [];
  const bundleEdgeIds = new Set<string>();
  for (const rawEdge of rawEdges) {
    const parsedEdge = BiTemporalEdgeSchema.safeParse(rawEdge);
    if (!parsedEdge.success) {
      throw new Error(`Invalid graph edge in bundle: ${parsedEdge.error.message}`);
    }
    const edge = parsedEdge.data;
    if (!isValidIsoTimestamp(edge.validFrom) || !isValidIsoTimestamp(edge.ingestedAt)) {
      throw new Error("Invalid ISO timestamp on graph edge in bundle.");
    }
    if (edge.validUntil !== null && !isValidIsoTimestamp(edge.validUntil)) {
      throw new Error('Invalid ISO timestamp for edge "validUntil" in bundle.');
    }
    if (edge.provenanceClass === "outside_tainted" || edge.quarantined) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing outside_tainted or quarantined graph edge.",
      );
    }
    const edgePoison = detectMemoryPoisoning(
      `${edge.sourceEntity} ${edge.relation} ${edge.targetEntity}`,
      edge.namespace ? [edge.namespace] : [],
    );
    if (edgePoison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked poisoned graph edge during bundle import (${edgePoison.category}).`,
      );
    }
    if (bundleEdgeIds.has(edge.id)) {
      throw new Error(`Invalid memory bundle: link "${edge.id}" appears more than once.`);
    }
    bundleEdgeIds.add(edge.id);
    validatedEdges.push({ ...edge, provenanceClass: "imported" });
  }
  const ownerRulesNotImported = Array.isArray(raw["ownerRules"]) ? raw["ownerRules"].length : 0;
  const emptyEpisodes = rawEpisodes.length - validatedEpisodes.length;

  const dataDir = resolve(options.dataDir);
  const dbPath = join(dataDir, "her.db");
  const memPath = join(dataDir, "memory.json");

  let resolvedEncryptedStore =
    options.store?.getEncryptedStore() ??
    options.memoryStore?.getEncryptedStore() ??
    options.encryptedStore ??
    undefined;
  if (!resolvedEncryptedStore && !options.store && !options.memoryStore) {
    resolvedEncryptedStore = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({
        dataDir,
        keyring: options.keyring,
        secretBackend: options.secretBackend,
        passphrase: options.passphrase,
      }),
    );
  }
  resolvedEncryptedStore?.verifyKeyAccess();

  let localStore: HerStore | null = null;
  const store =
    options.store ??
    (localStore = new HerStore(dbPath, { encryptedStore: resolvedEncryptedStore }));

  try {
    let memoryStore = options.memoryStore;
    if (!memoryStore) {
      memoryStore = new MemoryStore(memPath, store, {
        encryptedStore: resolvedEncryptedStore,
        exclusionPolicy: options.exclusionPolicy,
      });
      await memoryStore.load();
    }
    const episodic = options.episodicGraph ?? new EpisodicGraph(store);
    const policies = [options.exclusionPolicy, memoryStore.getExclusionPolicy()].filter(
      (p): p is ExclusionPolicy => p !== undefined && p !== null,
    );

    // Everything to write is decided before the first write.
    const here = memoryStore.allHistory();
    const idsHere = new Set(here.map((m) => m.id));
    const slotOf = (m: Memory): string | null =>
      m.subject && m.field ? JSON.stringify([m.namespace ?? "", m.subject, m.field]) : null;
    const protectedSlots = new Set(
      here
        .filter(
          (m) =>
            isActiveMemory(m) && (m.pinned === true || inferProvenanceClass(m) === "owner_direct"),
        )
        .map(slotOf)
        .filter((slot): slot is string => slot !== null),
    );
    const nowMs = Date.now();
    const memoriesToWrite = validatedMemories.filter((mem) => {
      if (idsHere.has(mem.id)) return false;
      if (policies.some((p) => p.isMemoryExcluded(mem))) return false;
      const until = mem.validUntil ? Date.parse(mem.validUntil) : Number.POSITIVE_INFINITY;
      const slot = until > nowMs ? slotOf(mem) : null;
      return slot === null || !protectedSlots.has(slot);
    });

    const importingIds = new Set(memoriesToWrite.map((m) => m.id));
    const edgeIdsHere = new Set(
      memoryStore
        .getEdges({
          includeInvalidated: true,
          includeQuarantined: true,
          includeOutsideTainted: true,
          includeExcluded: true,
        })
        .map((e) => e.id),
    );
    const edgesToWrite = validatedEdges.filter(
      (edge) =>
        edge.factId !== null &&
        importingIds.has(edge.factId) &&
        !edgeIdsHere.has(edge.id) &&
        !policies.some((p) => edgeExcludedBy(p, edge)),
    );

    const episodeKey = (ep: { at: string; summary: string }): string =>
      JSON.stringify([ep.at, ep.summary]);
    const episodesHere = new Set(
      episodic.queryEpisodes({ includeInvalidated: true, limit: 500 }).map(episodeKey),
    );
    const episodesToWrite = validatedEpisodes.filter((ep) => {
      const key = episodeKey(ep);
      if (episodesHere.has(key) || policies.some((p) => p.isEpisodeExcluded(ep))) return false;
      episodesHere.add(key);
      return true;
    });

    const writtenMemoryIds: string[] = [];
    const writtenEpisodeIds: number[] = [];
    try {
      for (const mem of memoriesToWrite) {
        // Noted first: a note put in before its write failed is taken out too.
        writtenMemoryIds.push(mem.id);
        await memoryStore.applyExternalRecord(mem, { allowOverwriteProtected: false });
      }
      for (const edge of edgesToWrite) {
        await memoryStore.restoreEdgeRecord(edge);
      }
      for (const ep of episodesToWrite) {
        writtenEpisodeIds.push(episodic.recordEpisode({ ...ep, provenanceClass: "imported" }));
      }
    } catch (error) {
      // Only I/O is left to fail after the checks above. Take out what this import wrote (every
      // id here was new, and links go with their notes), then report the failure itself.
      for (const id of writtenEpisodeIds) {
        try {
          episodic.deleteEpisode(id);
        } catch {
          // The write failure rethrown below is what the caller needs to see.
        }
      }
      await memoryStore.forgetIds(writtenMemoryIds, { byHerself: true }).catch(() => undefined);
      throw error;
    }

    store.settle();
    return {
      format,
      importedMemories: memoriesToWrite.length,
      importedEdges: edgesToWrite.length,
      importedEpisodes: episodesToWrite.length,
      skippedMemories: validatedMemories.length - memoriesToWrite.length,
      skippedEdges: validatedEdges.length - edgesToWrite.length,
      skippedEpisodes: emptyEpisodes + validatedEpisodes.length - episodesToWrite.length,
      ownerRulesNotImported,
    };
  } finally {
    if (localStore && localStore.isOpen) {
      localStore.close();
    }
  }
}

/**
 * Reads what `memory.import` was given: an absolute `path` to an exported file (read here, up to
 * 64 MiB, so a large export need not fit in one IPC frame), or the `bundle` itself.
 */
export async function readMemoryImportParams(params: Record<string, unknown>): Promise<unknown> {
  const path = params["path"];
  const bundle = params["bundle"];
  if (path !== undefined && bundle !== undefined) {
    throw new Error('memory.import takes "path" or "bundle", not both.');
  }
  if (path !== undefined) {
    if (typeof path !== "string" || !isAbsolute(path)) {
      throw new Error('memory.import "path" must be an absolute path to an exported file.');
    }
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`${path} is not a file.`);
    if (info.size > MAX_IMPORT_FILE_BYTES) {
      throw new Error(`${path} is larger than the 64 MiB a memory export can be.`);
    }
    return parseMemoryBundleText(await readFile(path, "utf8"));
  }
  if (bundle === undefined) {
    throw new Error('memory.import needs "path" (an exported file) or "bundle".');
  }
  return bundle;
}

function getEpisodic(daemon: AstraDaemon, store: HerStore): EpisodicGraph {
  return daemon.getEpisodicGraph() ?? new EpisodicGraph(store);
}

/**
 * Registers the M2 Owned Memory subsystem (`"memory"`) onto `AstraDaemon`, exposing
 * `memory.search`, `memory.inspect`, `memory.edit`, `memory.episodes`, `memory.export`,
 * `memory.import`, and `memory.sync` RPC handlers without modifying `src/daemon/runtime.ts`.
 */
export function registerMemorySubsystem(
  daemon: AstraDaemon,
  deps: MemorySubsystemDeps = {},
): void {
  let ctxRef: DaemonSubsystemContext | null = null;

  const wireExistingServices = (): void => {
    const mem = ctxRef?.memory ?? daemon.getMemoryStore();
    const rec = ctxRef?.recall ?? daemon.getRecall();
    const store = ctxRef?.store ?? daemon.getStore();
    if (mem && deps.exclusionPolicy) mem.setExclusionPolicy(deps.exclusionPolicy);
    if (rec) {
      if (deps.exclusionPolicy) rec.setExclusionPolicy(deps.exclusionPolicy);
      if (deps.vaultRag) rec.setVaultRag(deps.vaultRag);
      if (deps.connectorManager) rec.setConnectorManager(deps.connectorManager);
    }
    if (store && store.isOpen) store.ensureM2Tables();
  };

  wireExistingServices();

  const resolveContext = (): {
    store: HerStore;
    memory: MemoryStore;
    dataDir: string;
  } => {
    const store = ctxRef?.store ?? daemon.getStore();
    const memory = ctxRef?.memory ?? daemon.getMemoryStore();
    if (!store || !memory) {
      throw new Error("Memory subsystem core stores are not initialized.");
    }
    return { store, memory, dataDir: ctxRef?.dataDir ?? daemon.getDataDir() };
  };

  /** Forgets set-aside notes whose keeping time is over, and takes them out of recall too. */
  const purgeSetAside = async (memory: MemoryStore): Promise<void> => {
    const purged = await memory.purgeExpiredSetAside();
    if (purged.length > 0) (ctxRef?.recall ?? daemon.getRecall())?.drop(purged);
  };

  /** A note's review as the owner may see it now: excluded notes on either side are left out. */
  const reviewVisibleTo = (
    memory: MemoryStore,
    item: Memory,
  ): ReturnType<MemoryStore["reviewOf"]> => {
    if (deps.exclusionPolicy?.isMemoryExcluded(item)) return null;
    const review = memory.reviewOf(item);
    if (!review) return null;
    const conflictsWith = review.conflictsWith.filter(
      (other) => deps.exclusionPolicy?.isMemoryExcluded(other) !== true,
    );
    return conflictsWith.length > 0 ? { ...review, conflictsWith } : null;
  };

  daemon.registerSubsystem("memory", {
    start(ctx) {
      ctxRef = ctx;
      wireExistingServices();
    },
    health() {
      const store = daemon.getStore();
      return {
        ok: Boolean(store?.isOpen),
        detail: store?.isOpen ? "M2 memory subsystem ready" : "Store closed",
      };
    },
    rpcHandlers: {
      "memory.search": async (params) => {
        const { store } = resolveContext();
        const query = typeof params["query"] === "string" ? params["query"] : "";
        const limit = typeof params["limit"] === "number" ? params["limit"] : 6;
        const namespace =
          typeof params["namespace"] === "string" ? params["namespace"] : undefined;
        const asOf = typeof params["asOf"] === "string" ? params["asOf"] : undefined;
        const recall = ctxRef?.recall ?? daemon.getRecall();
        if (!recall) {
          throw new Error("Recall engine is not initialized.");
        }
        const patienceMs =
          typeof params["patienceMs"] === "number" ? params["patienceMs"] : 1500;
        const unified = await recall.unifiedSearch(query, {
          limit,
          namespace,
          asOf,
          patienceMs,
          allowLexicalFallback: true,
          exclusionPolicy: deps.exclusionPolicy,
          vaultRag: deps.vaultRag,
          connectorManager: deps.connectorManager,
        });
        const episodic = getEpisodic(daemon, store);
        const episodeHits = query.trim()
          ? episodic.queryEpisodes({ query, limit, exclusionPolicy: deps.exclusionPolicy })
          : [];
        return {
          results: unified.memories.map((r) => ({
            id: r.memory.id,
            kind: r.memory.kind,
            text: r.memory.text,
            score: r.score,
            provenanceClass: inferProvenanceClass(r.memory),
            sourceExcerpt: r.memory.sourceExcerpt ?? null,
            validFrom: r.memory.validFrom ?? r.memory.createdAt,
            validUntil: r.memory.validUntil ?? null,
          })),
          vaultHits: unified.vaultHits,
          connectorHits: unified.connectorHits,
          episodeHits,
          abstained: unified.abstained && episodeHits.length === 0,
          abstentionReason: episodeHits.length > 0 ? null : unified.abstentionReason,
        };
      },

      "memory.inspect": (params) => {
        const { memory } = resolveContext();
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('memory.inspect requires a non-empty "id".');
        const found = memory.get(id);
        if (!found || deps.exclusionPolicy?.isMemoryExcluded(found)) {
          throw new Error(`Memory "${id}" not found.`);
        }
        return inspectMemoryItem(found, reviewVisibleTo(memory, found));
      },

      "memory.edit": async (params) => {
        const { memory } = resolveContext();
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('memory.edit requires a non-empty "id".');
        const existing = memory.get(id);
        if (!existing || deps.exclusionPolicy?.isMemoryExcluded(existing)) {
          throw new Error(`Memory "${id}" not found.`);
        }
        let updated = existing;
        if (typeof params["text"] === "string") {
          const res = await memory.update(id, params["text"], {
            kind:
              typeof params["kind"] === "string" &&
              (MEMORY_KINDS as readonly string[]).includes(params["kind"])
                ? (params["kind"] as MemoryKind)
                : undefined,
            points: Array.isArray(params["points"])
              ? params["points"].filter((p): p is string => typeof p === "string")
              : undefined,
            reason: typeof params["reason"] === "string" ? params["reason"] : undefined,
            ownerConfirmed: true,
          });
          if (!res) throw new Error(`Memory "${id}" not found.`);
          updated = res;
        }
        if (typeof params["pinned"] === "boolean") {
          const res = await memory.pin(id, params["pinned"]);
          if (!res) throw new Error(`Memory "${id}" not found.`);
          updated = res;
        }
        daemon.getBrain()?.markInstructionsDirty();
        return inspectMemoryItem(updated, reviewVisibleTo(memory, updated));
      },

      "memory.forget": async (params) => {
        const { memory } = resolveContext();
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('memory.forget requires a non-empty "id".');
        const existing = memory.get(id);
        if (!existing || deps.exclusionPolicy?.isMemoryExcluded(existing)) {
          return { ok: true, removed: false, id };
        }
        const removed = await memory.forget(id);
        if (removed) {
          (ctxRef?.recall ?? daemon.getRecall())?.drop([id]);
          // What she has in mind for this talk may hold the note: she reads it anew.
          daemon.getBrain()?.markInstructionsDirty();
          const projectScopes = new Set<string>();
          if (typeof params["projectScopeId"] === "string" && params["projectScopeId"].trim()) {
            projectScopes.add(params["projectScopeId"].trim());
          }
          for (const tag of existing.tags ?? []) {
            if (tag.startsWith("project:") && tag.length > 8) {
              projectScopes.add(tag.slice(8).trim());
            }
          }
          if (projectScopes.size > 0 && !daemon.isLocked()) {
            const loraMgr = daemon.getProjectLoraDgm().getAdapterManager();
            for (const scope of projectScopes) {
              await loraMgr
                .forgetProjectAdapter(scope, { reason: `memory.forget(${id})` })
                .catch(() => undefined);
            }
          }
        }
        return { ok: true, removed, id };
      },

      // Notes a background pass found to disagree; nothing was changed on the owner's behalf.
      // The question and the other notes' words are read from the notes as they are now, so a
      // forgotten or excluded note never shows up here. Also the notes set aside (by dreaming,
      // or by the owner's "keep"), restorable until `keptUntil`.
      "memory.review.list": async () => {
        const { memory } = resolveContext();
        await purgeSetAside(memory);
        const items = [];
        for (const entry of memory.needingReview()) {
          const review = reviewVisibleTo(memory, entry.memory);
          if (!review) continue;
          items.push({
            ...inspectMemoryItem(entry.memory, review),
            code: review.code,
            question: review.question,
            flaggedAt: review.flaggedAt,
            conflictsWith: review.conflictsWith.map((other) => ({
              id: other.id,
              kind: other.kind,
              text: other.text,
            })),
          });
        }
        const setAside = memory
          .setAsideNotes()
          .filter((note) => deps.exclusionPolicy?.isMemoryExcluded(note) !== true)
          .flatMap((note) => {
            const record = note.setAside;
            if (!record) return [];
            const cause = memory.get(record.causeId);
            const causeVisible =
              cause !== undefined &&
              memory.getExclusionPolicy()?.isMemoryExcluded(cause) !== true &&
              deps.exclusionPolicy?.isMemoryExcluded(cause) !== true;
            return [
              {
                id: note.id,
                kind: note.kind,
                text: note.text,
                by: record.by,
                how: record.how,
                causeId: record.causeId,
                causeText: causeVisible ? cause.text : null,
                setAsideAt: record.at,
                keptUntil: memory.setAsideUntil(note),
              },
            ];
          });
        return { items, setAside, keptDays: SET_ASIDE_KEEP_DAYS };
      },

      // Brings a set-aside note back as it was; the next dreaming pass leaves it and the note
      // that replaced it both standing (as "keep both" would).
      "memory.review.restore": async (params) => {
        const { memory } = resolveContext();
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('memory.review.restore requires a non-empty "id".');
        await purgeSetAside(memory);
        // Only what the list shows can be restored: an excluded note stays out of sight.
        const existing = memory.get(id);
        if (
          !existing ||
          deps.exclusionPolicy?.isMemoryExcluded(existing) ||
          memory.getExclusionPolicy()?.isMemoryExcluded(existing)
        ) {
          return { ok: true, restored: false, id, causeId: null };
        }
        const { restored, causeId } = await memory.restoreSetAside(id);
        return { ok: true, restored, id, causeId };
      },

      // The owner's answer: keep this note (the others are set aside), keep both (never asked
      // again unless one is edited), or edit this note. Clearing the mark alone would only
      // have the next dreaming pass ask the same question again.
      "memory.review.resolve": async (params) => {
        const { memory } = resolveContext();
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('memory.review.resolve requires a non-empty "id".');
        const decision = parseReviewDecision(params);
        if (typeof decision === "string") throw new Error(decision);
        const existing = memory.get(id);
        if (!existing || deps.exclusionPolicy?.isMemoryExcluded(existing)) {
          return { ok: true, resolved: false, id, choice: decision.choice, setAside: [] };
        }
        const { resolved, setAside } = await memory.resolveReview(id, decision);
        const recall = ctxRef?.recall ?? daemon.getRecall();
        if (setAside.length > 0) recall?.drop(setAside);
        return { ok: true, resolved, id, choice: decision.choice, setAside };
      },

      "memory.episodes": (params) => {
        const { store } = resolveContext();
        const episodic = getEpisodic(daemon, store);
        const episodes = episodic.queryEpisodes({
          query: typeof params["query"] === "string" ? params["query"] : undefined,
          participant:
            typeof params["participant"] === "string" ? params["participant"] : undefined,
          filePattern:
            typeof params["filePattern"] === "string" ? params["filePattern"] : undefined,
          app: typeof params["app"] === "string" ? params["app"] : undefined,
          from: typeof params["from"] === "string" ? params["from"] : undefined,
          to: typeof params["to"] === "string" ? params["to"] : undefined,
          limit: typeof params["limit"] === "number" ? params["limit"] : undefined,
          exclusionPolicy: deps.exclusionPolicy,
        });
        return { episodes };
      },

      "memory.export": async (params) => {
        const { store, memory, dataDir } = resolveContext();
        const formatRaw = typeof params["format"] === "string" ? params["format"] : "jsonld";
        const format: MemoryExportFormat =
          formatRaw === "markdown" || formatRaw === "yaml" ? formatRaw : "jsonld";
        const includeAutobiographicalLayers = params["includeAutobiographicalLayers"] === true;
        const cfg = daemon.getConfigStore().value;
        const personaVoiceSnapshot = includeAutobiographicalLayers
          ? capturePersonaVoiceSnapshot({
              character: cfg.character,
              voice: {
                engine: cfg.voice.engine,
                voiceDesign: cfg.voice.design,
                speed: cfg.voice.speed,
              },
              language: cfg.language,
              systemPromptText: daemon.getBrain()?.instructions(),
              pinned: true,
            })
          : undefined;
        return exportMemoryBundle({
          dataDir,
          format,
          store,
          memoryStore: memory,
          episodicGraph: getEpisodic(daemon, store),
          exclusionPolicy: deps.exclusionPolicy,
          encryptedStore:
            store.getEncryptedStore() ??
            memory.getEncryptedStore() ??
            deps.encryptedStore ??
            undefined,
          ...(includeAutobiographicalLayers
            ? {
                includeAutobiographicalLayers: true,
                companionState: daemon.getCompanionState()?.snapshot() ?? null,
                personaVoiceSnapshot,
              }
            : {}),
        });
      },

      "memory.autobiographical.view": async (params) => {
        const { store, memory, dataDir } = resolveContext();
        const cfg = daemon.getConfigStore().value;
        const personaVoiceSnapshot = capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          systemPromptText: daemon.getBrain()?.instructions(),
          pinned: true,
        });
        const bundle = await exportMemoryBundle({
          dataDir,
          format: "jsonld",
          store,
          memoryStore: memory,
          episodicGraph: getEpisodic(daemon, store),
          exclusionPolicy: deps.exclusionPolicy,
          encryptedStore:
            store.getEncryptedStore() ??
            memory.getEncryptedStore() ??
            deps.encryptedStore ??
            undefined,
          includeInvalidated: params["includeInvalidated"] === true,
          includeAutobiographicalLayers: true,
          companionState: daemon.getCompanionState()?.snapshot() ?? null,
          personaVoiceSnapshot,
        });
        return {
          schema: AUTOBIOGRAPHICAL_MEMORY_SCHEMA,
          exportedAt: bundle["exportedAt"],
          counts: bundle["autobiographicalCounts"],
          layers: bundle["autobiographicalLayers"],
          personaVoiceSnapshot,
        };
      },

      "memory.autobiographical.export": async (params) => {
        const { store, memory, dataDir } = resolveContext();
        const formatRaw = params["format"] === "markdown" ? "markdown" : "jsonld";
        const cfg = daemon.getConfigStore().value;
        const personaVoiceSnapshot = capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          systemPromptText: daemon.getBrain()?.instructions(),
          pinned: true,
        });
        return exportMemoryBundle({
          dataDir,
          format: formatRaw,
          store,
          memoryStore: memory,
          episodicGraph: getEpisodic(daemon, store),
          exclusionPolicy: deps.exclusionPolicy,
          encryptedStore:
            store.getEncryptedStore() ??
            memory.getEncryptedStore() ??
            deps.encryptedStore ??
            undefined,
          includeInvalidated: params["includeInvalidated"] !== false,
          includeAutobiographicalLayers: true,
          companionState: daemon.getCompanionState()?.snapshot() ?? null,
          personaVoiceSnapshot,
        });
      },

      "memory.personaSnapshot.capture": () => {
        const cfg = daemon.getConfigStore().value;
        return capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          systemPromptText: daemon.getBrain()?.instructions(),
          pinned: true,
        });
      },

      "memory.personaSnapshot.verify": (params) => {
        const candidate = params["snapshot"] as PersonaVoiceContinuitySnapshot | undefined;
        if (!candidate || typeof candidate !== "object") {
          throw new Error('memory.personaSnapshot.verify requires a "snapshot" object.');
        }
        const integrity = verifyPersonaVoiceSnapshot(candidate);
        const cfg = daemon.getConfigStore().value;
        const current = capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          systemPromptText: daemon.getBrain()?.instructions(),
          pinned: true,
        });
        const drift = integrity.valid ? diffPersonaVoiceSnapshots(candidate, current) : null;
        return { integrity, drift, current };
      },

      // `astra memory import <file>`: what comes in is marked imported and unpinned, nothing here
      // is replaced, and a file with anything wrong in it is refused before anything is written.
      "memory.import": async (params) => {
        const { store, memory, dataDir } = resolveContext();
        const bundle = await readMemoryImportParams(params);
        const result = await importMemoryBundle({
          dataDir,
          bundle,
          store,
          memoryStore: memory,
          episodicGraph: getEpisodic(daemon, store),
          exclusionPolicy: deps.exclusionPolicy,
          encryptedStore:
            store.getEncryptedStore() ??
            memory.getEncryptedStore() ??
            deps.encryptedStore ??
            undefined,
        });
        return { ok: true, ...result };
      },

      "memory.sync": async () => {
        const bridge =
          typeof deps.syncBridge === "function" ? deps.syncBridge() : deps.syncBridge;
        if (!bridge) {
          return { ok: true, synced: 0, applied: 0, exported: 0, skipped: 0 };
        }
        const push = await bridge.pushLocalChanges();
        const pull = await bridge.applyRemoteChanges();
        return {
          ok: true,
          synced: push.exported + pull.applied,
          exported: push.exported,
          skipped: push.skipped,
          applied: pull.applied,
          rejected: pull.rejected,
        };
      },
    },
  });
}
