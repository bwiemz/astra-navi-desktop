import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AstraDaemon, DaemonSubsystemContext } from "../daemon/runtime.ts";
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
  PROVENANCE_CLASSES,
  type BiTemporalEdge,
  type Memory,
  type MemoryKind,
  type ProvenanceClass,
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
  preserveProvenance?: boolean;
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
  return {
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

    if (format === "markdown") {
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
      "@context": {
        "@vocab": "https://astranavi.app/schema/memory/v1#",
        schema: "https://schema.org/",
        memories: "schema:itemListElement",
        episodes: "schema:Event",
        validFrom: "schema:startDate",
        validUntil: "schema:endDate",
      },
      exportedAt,
      memories: exportedMemories,
      edges,
      ownerRules,
      episodes,
    };
  } finally {
    if (localStore && localStore.isOpen) {
      localStore.close();
    }
  }
}

/**
 * Validates and imports an `astra.memory.v1` JSON-LD bundle, rejecting malformed schemas,
 * missing `@context`, invalid bi-temporal timestamps, and any `detectMemoryPoisoning` hit
 * before touching disk or SQLite.
 */
export async function importMemoryBundle(
  options: ImportMemoryBundleOptions,
): Promise<{ importedMemories: number; importedEdges: number; importedEpisodes: number }> {
  const raw = options.bundle;
  if (!isRecord(raw)) {
    throw new Error("Invalid memory bundle: expected JSON-LD object.");
  }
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

    const rawProv = typeof item["provenanceClass"] === "string" ? item["provenanceClass"] : undefined;
    if (rawProv === "outside_tainted") {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing outside_tainted memory entry.",
      );
    }
    const provenanceClass: ProvenanceClass =
      options.preserveProvenance !== false &&
      rawProv &&
      (PROVENANCE_CLASSES as readonly string[]).includes(rawProv)
        ? (rawProv as ProvenanceClass)
        : "imported";

    const nowIso = new Date().toISOString();
    const createdAt = typeof item["createdAt"] === "string" ? item["createdAt"] : nowIso;
    const updatedAt = typeof item["updatedAt"] === "string" ? item["updatedAt"] : createdAt;
    validatedMemories.push({
      id: typeof item["id"] === "string" && item["id"].trim() ? item["id"].trim() : `imp-${validatedMemories.length + 1}`,
      kind: kindRaw as MemoryKind,
      text,
      points,
      tags,
      createdAt,
      updatedAt,
      hits: typeof item["hits"] === "number" && Number.isFinite(item["hits"]) ? item["hits"] : 0,
      ...(typeof item["pinned"] === "boolean" ? { pinned: item["pinned"] } : {}),
      source: "imported",
      provenanceClass,
      ...(reason ? { reason } : {}),
      ...(sourceExcerpt ? { sourceExcerpt } : {}),
      ...(typeof item["namespace"] === "string" ? { namespace: item["namespace"] } : {}),
      ...(typeof item["subject"] === "string" ? { subject: item["subject"] } : {}),
      ...(typeof item["field"] === "string" ? { field: item["field"] } : {}),
      ...(value !== undefined ? { value } : {}),
      validFrom: typeof item["validFrom"] === "string" ? item["validFrom"] : createdAt,
      validUntil: typeof item["validUntil"] === "string" ? item["validUntil"] : null,
      ingestedAt: typeof item["ingestedAt"] === "string" ? item["ingestedAt"] : nowIso,
      invalidatedByEpisodeId:
        typeof item["invalidatedByEpisodeId"] === "number" ? item["invalidatedByEpisodeId"] : null,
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
      kind: (typeof ep["kind"] === "string" ? ep["kind"] : "contextual_event") as EpisodeKind,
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
    validatedEdges.push(edge);
  }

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

    let importedMemories = 0;
    const excludedMemoryIds = new Set<string>();
    for (const mem of validatedMemories) {
      if (options.exclusionPolicy?.isMemoryExcluded(mem)) {
        excludedMemoryIds.add(mem.id);
        continue;
      }
      await memoryStore.applyExternalRecord(mem, { allowOverwriteProtected: false });
      importedMemories += 1;
    }

    let importedEdges = 0;
    for (const edge of validatedEdges) {
      if (edge.factId !== null && excludedMemoryIds.has(edge.factId)) continue;
      if (
        options.exclusionPolicy &&
        (options.exclusionPolicy.isMemoryExcluded({
          tags: [edge.sourceEntity, edge.targetEntity],
          text: `${edge.sourceEntity} ${edge.relation} ${edge.targetEntity}`,
        }) ||
          options.exclusionPolicy.isExcluded({ path: edge.sourceEntity }) ||
          options.exclusionPolicy.isExcluded({ path: edge.targetEntity }) ||
          options.exclusionPolicy.isExcluded({ url: edge.sourceEntity }) ||
          options.exclusionPolicy.isExcluded({ url: edge.targetEntity }))
      ) {
        continue;
      }
      await memoryStore.restoreEdgeRecord(edge);
      importedEdges += 1;
    }

    let importedEpisodes = 0;
    const existingEps = episodic.queryEpisodes({ includeInvalidated: true, limit: 500 });
    for (const ep of validatedEpisodes) {
      if (options.exclusionPolicy?.isEpisodeExcluded(ep)) {
        continue;
      }
      const dup = existingEps.some((e) => e.at === ep.at && e.summary === ep.summary);
      if (dup) continue;
      episodic.recordEpisode({
        at: ep.at,
        kind: ep.kind,
        contextBucket: ep.contextBucket,
        activeApp: ep.activeApp,
        mode: ep.mode,
        summary: ep.summary,
        actionKey: ep.actionKey,
        provenanceClass: "imported",
        context: ep.context,
      });
      importedEpisodes += 1;
    }

    store.settle();
    return { importedMemories, importedEdges, importedEpisodes };
  } finally {
    if (localStore && localStore.isOpen) {
      localStore.close();
    }
  }
}

function getEpisodic(daemon: AstraDaemon, store: HerStore): EpisodicGraph {
  return daemon.getEpisodicGraph() ?? new EpisodicGraph(store);
}

/**
 * Registers the M2 Owned Memory subsystem (`"memory"`) onto `AstraDaemon`, exposing
 * `memory.search`, `memory.inspect`, `memory.edit`, `memory.episodes`, `memory.export`,
 * and `memory.sync` RPC handlers without modifying `src/daemon/runtime.ts`.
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
        }
        return { ok: true, removed, id };
      },

      // Notes a background pass found to disagree; nothing was changed on the owner's behalf.
      // The question and the other notes' words are read from the notes as they are now, so a
      // forgotten or excluded note never shows up here.
      "memory.review.list": () => {
        const { memory } = resolveContext();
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
        return { items };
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
        });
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
