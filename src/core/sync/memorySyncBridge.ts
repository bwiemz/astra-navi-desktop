import {
  createHash,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  COMPANION_ENERGIES,
  COMPANION_MOODS,
  COMPANION_TRUST_TIERS,
  MAX_RECENT_TOPIC_CHARS,
  type CompanionEnergy,
  type CompanionMood,
  type CompanionTrustTier,
} from "../companionState.ts";
import { writeFileDurablySync } from "../durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "../encryptedStore.ts";
import type {
  EpisodeContext,
  EpisodeKind,
  EpisodeRecord,
  EpisodicGraph,
  PeerEpisodeFields,
} from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isUntrustedOrLocalOnlyMemory,
  MEMORY_KINDS,
  MemoryContractError,
  type Memory,
  type MemoryKind,
  type MemoryStore,
} from "../memory.ts";
import {
  generatePeerKeypair,
  isValidRevocationRecord,
  scrubSecretsForSync,
  type PairedPeerKeys,
  type PeerStateSyncEngine,
  type SignedRevocationRecord,
  type SyncRecord,
} from "../peerSync.ts";
import { lookupKey, metaNumber, metaText, openMeta, sealMeta } from "../sealedColumns.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { scrubCredentialTokens } from "../supportBundle.ts";

const PUSHED_MEMORY_IDS_META_KEY = "pushed_memory_ids";
const PUSHED_EPISODE_KEYS_META_KEY = "pushed_episode_keys";
const OFFLINE_TURNS_META_KEY = "offline_phone_turns";
const REVOCATION_RECORDS_META_KEY = "revocation_records";
const REPLICATED_COMPANION_STATE_META_KEY = "replicated_companion_states";
const REPLICATED_OPEN_LOOPS_META_KEY = "replicated_open_loops";
const REPLICATED_MISSION_INBOX_META_KEY = "replicated_mission_inbox";
const MAX_STORED_OFFLINE_TURNS = 200;
const MAX_OFFLINE_TURNS_PER_BATCH = 50;
const MAX_OFFLINE_MEMORIES_PER_TURN = 16;
const MAX_REPLICATED_CONTINUITY_ENTRIES = 100;
const CONTINUITY_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const COMPANION_MOOD_SET: ReadonlySet<string> = new Set(COMPANION_MOODS);
const COMPANION_ENERGY_SET: ReadonlySet<string> = new Set(COMPANION_ENERGIES);
const COMPANION_TRUST_SET: ReadonlySet<string> = new Set(COMPANION_TRUST_TIERS);
const OPEN_LOOP_STATUS_SET: ReadonlySet<string> = new Set(["active", "closed", "expired"]);
const MISSION_INBOX_STATUS_SET: ReadonlySet<string> = new Set([
  "running",
  "waiting_decision",
  "paused",
  "completed",
  "stopped",
  "undone",
  "failed",
]);
const FORBIDDEN_COMPANION_PROSE_KEYS: ReadonlySet<string> = new Set([
  "rawProse",
  "prose",
  "privateProse",
  "privateNotes",
  "transcript",
  "transcriptExcerpt",
  "conversation",
  "messages",
  "screenCapture",
  "journal",
  "rapportStyle",
  "runningJokes",
]);
/** How many of the newest episodes each push offers; older ones already sent stay sent. */
const EPISODE_PUSH_WINDOW = 100;
/**
 * The key an episode travels under: `ep-<row id>-<tag>`, the tag binding it to when the row
 * was written, so a row id given out again names a different episode. `ep-<row id>` is what
 * older versions sent.
 */
const EPISODE_KEY_RE = /^ep-\d{1,15}(?:-[0-9a-f]{12})?$/;
/**
 * Kinds of episode that travel. A note's change (`memory_mutation`) and a dreaming pass
 * (`dream_consolidation`) quote notes, and notes travel under their own rules (a local-only or
 * excluded note never does), so those episodes stay on the device that wrote them.
 */
const SHARED_EPISODE_KINDS: ReadonlySet<string> = new Set<EpisodeKind>([
  "proactive_alert",
  "reminder",
  "standing_order",
  "window_action",
  "routine_offer",
  "contextual_event",
]);
/** The most one field of a shared episode may hold (characters); more is refused on arrival. */
const EPISODE_FIELD_CAPS = {
  summary: 300,
  contextBucket: 120,
  activeApp: 120,
  mode: 40,
  windowTitle: 300,
  fileUri: 1000,
  calendarEvent: 300,
  transcriptExcerpt: 1000,
  url: 1000,
  participant: 120,
  participants: 16,
} as const;
type EpisodeTextField = Exclude<keyof typeof EPISODE_FIELD_CAPS, "participants">;
const EPISODE_CONTEXT_TEXT_FIELDS = [
  "windowTitle",
  "fileUri",
  "calendarEvent",
  "transcriptExcerpt",
  "url",
] as const;
const MAX_REPORTED_ISSUES = 50;
const SYNC_IDENTITY_ENC = "sync-identity.enc";
const MAX_PAIRED_PEERS = 24;
/** Peer records dated further ahead than this wait (unapplied) until the clock catches up. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
/** Largest instant a JS Date can hold; later "timestamps" cannot be real. */
const MAX_DATE_MS = 8.64e15;

/** Node ids travel in config (`wave2.lanPeers[].id`), so they follow the same shape. */
export const SYNC_NODE_ID_RE = /^[a-zA-Z0-9._-]{2,64}$/;

const PinnedPeerSchema = z.object({
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().min(1).max(80),
  ed25519PublicKeyPem: z.string().min(1).max(2048),
  x25519PublicKeyPem: z.string().min(1).max(2048),
  pairedAt: z.string().min(1),
});
/** A device paired through the one-time code flow, pinned inside the sealed sync identity. */
export type PinnedSyncPeer = z.infer<typeof PinnedPeerSchema>;

export interface UserSyncIdentity {
  nodeId: string;
  /**
   * Unused: sync keys are made per paired device (X25519 + HKDF), so there is no shared root
   * key to back up. Still generated and read so existing identity files keep loading.
   */
  rootKeyHex: string;
  ed25519PublicKeyPem: string;
  ed25519PrivateKeyPem: string;
  x25519PublicKeyPem: string;
  x25519PrivateKeyPem: string;
  createdAt: string;
  /** Devices paired with this one; their keys are pinned here, never taken from config. */
  pairedPeers: PinnedSyncPeer[];
  /** Former node ids (this device's and its peers') -> their key-bound ids. */
  nodeIdAliases?: Record<string, string>;
}

const IdentitySchema = z.object({
  nodeId: z.string().min(1),
  rootKeyHex: z.string().regex(/^[0-9a-f]{64}$/i),
  ed25519PublicKeyPem: z.string().min(1),
  ed25519PrivateKeyPem: z.string().min(1),
  x25519PublicKeyPem: z.string().min(1),
  x25519PrivateKeyPem: z.string().min(1),
  createdAt: z.string().min(1),
  pairedPeers: z.array(PinnedPeerSchema).max(24).default([]),
  nodeIdAliases: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
});

/** One record that sync left out, and why. */
export interface SyncRecordIssue {
  key: string;
  originNodeId: string;
  reason: string;
}

export interface MemorySyncBridgeOptions {
  dataDir?: string;
  store: HerStore;
  memoryStore: MemoryStore;
  episodicGraph?: EpisodicGraph;
  syncEngine: PeerStateSyncEngine;
  exclusionPolicy?: ExclusionPolicy;
  encryptedStore?: EncryptedStore;
}

export interface PushChangesResult {
  exported: number;
  skipped: number;
  tombstones: number;
  /** This device's own episodes put into the CRDT (withheld ones count in `skipped`). */
  episodesExported: number;
  /** Deletions (and withdrawals) of episodes sent before. */
  episodeTombstones: number;
  /** Local memories and episodes that could not be prepared for sync; the rest were pushed. */
  failures: SyncRecordIssue[];
}

export interface ApplyRemoteChangesResult {
  applied: number;
  rejected: number;
  /** Peer records that were refused or kept back (first 50), so nothing is dropped silently. */
  rejections: SyncRecordIssue[];
}

export const OfflineTurnMemoryInputSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._:-]{2,120}$/)
    .optional(),
  kind: z.enum(MEMORY_KINDS).default("fact"),
  text: z.string().trim().min(1).max(600),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
});
export type OfflineTurnMemoryInput = z.input<typeof OfflineTurnMemoryInputSchema>;

export const OfflinePhoneTurnInputSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._:-]{2,120}$/),
  said: z.string().trim().min(1).max(2000),
  reply: z.string().trim().min(1).max(6000),
  at: z.string().trim().min(1).max(64),
  mood: z.string().trim().max(24).optional(),
  model: z.string().trim().max(120).optional(),
  memories: z.array(OfflineTurnMemoryInputSchema).max(MAX_OFFLINE_MEMORIES_PER_TURN).optional(),
});
export type OfflinePhoneTurnInput = z.input<typeof OfflinePhoneTurnInputSchema>;

export interface OfflinePhoneTurnRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  said: string;
  reply: string;
  at: string;
  syncedAt: string;
  mood?: string;
  model?: string;
}

export interface OfflineTurnSyncResult {
  accepted: number;
  duplicates: number;
  rejected: number;
  memoriesSynced: number;
  episodesSynced: number;
  issues: SyncRecordIssue[];
  syncedTurnIds: string[];
}

export type SyncContinuityTaintMeta = {
  localOnly?: boolean;
  classification?: string;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  tainted?: boolean;
  trust?: string;
  provenanceClass?: string;
  connectorKind?: unknown;
  turnOfferedMcp?: boolean;
  taintFlags?: readonly string[];
};

/** Clean untainted companion continuity snapshot (zero raw private prose). */
export interface SyncedCompanionState {
  version: 1;
  mood: CompanionMood;
  energy: CompanionEnergy;
  recentTopic: string | null;
  trustTier: CompanionTrustTier;
  updatedAt: string;
}

export interface PublishCompanionStateInput extends SyncContinuityTaintMeta {
  version?: 1;
  key?: string;
  mood: CompanionMood;
  energy: CompanionEnergy;
  recentTopic?: string | null;
  trustTier: CompanionTrustTier;
  updatedAt?: string;
}

/** Clean non-localOnly open loop reminder/follow-up replicated across paired PCs. */
export interface SyncedOpenLoop {
  id: string;
  topic: string;
  status: "active" | "closed" | "expired";
  dueAt?: string | null;
  expiresAt: string;
  updatedAt: string;
}

export interface PublishOpenLoopInput extends SyncContinuityTaintMeta {
  id: string;
  topic: string;
  status?: "active" | "closed" | "expired";
  dueAt?: string | null;
  expiresAt: string;
  updatedAt?: string;
}

export type SyncedMissionInboxStatus =
  | "running"
  | "waiting_decision"
  | "paused"
  | "completed"
  | "stopped"
  | "undone"
  | "failed";

/** Read-only mirrored mission inbox summary replicated across paired PCs. */
export interface SyncedMissionInboxSummary {
  taskId: string;
  missionId?: string;
  title: string;
  summary: string;
  status: SyncedMissionInboxStatus;
  progress: string;
  readOnlyMirror: true;
  updatedAt: string;
}

export interface PublishMissionInboxInput extends SyncContinuityTaintMeta {
  taskId: string;
  missionId?: string;
  title: string;
  summary?: string;
  status: SyncedMissionInboxStatus;
  progress?: string;
  updatedAt?: string;
}

export type PublishContinuityResult =
  | { ok: true; record: SyncRecord }
  | { ok: false; reason: string };

export type SyncAppliedNamespace =
  | "memory"
  | "episode"
  | "offline_turn"
  | "companion_state"
  | "open_loop"
  | "mission_inbox";

/** The last version of an own memory put into the CRDT. */
interface PushedVersion {
  ts: number;
  /** Digest of the pushed content (see `pushedDigest`); "" when unknown. */
  digest: string;
}

/**
 * Digest of a pushed memory body, leaving out the recall counter: a memory only counts as
 * changed (and gets a new, higher version) when what it says changes.
 */
function pushedDigest(value: unknown): string {
  const body = isRecord(value) ? { ...value, hits: undefined } : value;
  return createHash("sha256")
    .update(JSON.stringify(body) ?? "", "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * A peer record this device holds a copy of ("held"), or one whose copy the user forgot here
 * ("suppressed": no version applies again, whatever its owner sends later, tombstones included,
 * until the user takes it back with `unforgetPeerRecord`; episodes have no take-back).
 */
type PeerCopyState = "held" | "suppressed";

type ApplyOutcome =
  { kind: "applied" } | { kind: "noop" } | { kind: "rejected"; reason: string; final: boolean };

/** Key of `appliedVersionsInMemory` (the stand-in for `sync_applied` while her.db is closed). */
function appliedMapKey(namespace: string, originNodeId: string, key: string): string {
  return namespace === "memory"
    ? `${originNodeId}\u0000${key}`
    : `${namespace}\u0000${originNodeId}\u0000${key}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pushIssue(list: SyncRecordIssue[], issue: SyncRecordIssue): void {
  if (list.length < MAX_REPORTED_ISSUES) list.push(issue);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubField(raw: string): string {
  return scrubCredentialTokens(scrubSecretsForSync(withoutSecrets(raw)));
}

/**
 * Returns a rejection reason if `value` carries ANY forbidden sync taint or local-only marker
 * (`localOnly`, `readOutsideText`, `audioTaint`, `visualTaint`, `contextPulseTaint`, etc.).
 */
export function detectForbiddenSyncTaint(value: Record<string, unknown>): string | null {
  if (value["localOnly"] === true || value["classification"] === "local-only") {
    return "Record is marked localOnly and cannot leave this device.";
  }
  if (value["readOutsideText"] === true) {
    return "Record carries readOutsideText taint and cannot be synced.";
  }
  if (value["audioTaint"] === true) {
    return "Record carries audioTaint and cannot be synced.";
  }
  if (value["visualTaint"] === true) {
    return "Record carries visualTaint and cannot be synced.";
  }
  if (value["contextPulseTaint"] === true) {
    return "Record carries contextPulseTaint and cannot be synced.";
  }
  if (
    value["tainted"] === true ||
    value["trust"] === "untrusted" ||
    value["provenanceClass"] === "outside_tainted" ||
    value["provenanceClass"] === "passive_os_event" ||
    value["sourceKind"] === "passive_os_event" ||
    value["connectorKind"] !== undefined ||
    value["turnOfferedMcp"] === true
  ) {
    return "Record is marked untrusted, tainted, local-only, or connector-sourced.";
  }
  const flags = value["taintFlags"];
  if (Array.isArray(flags) && flags.length > 0) {
    return "Record carries active taintFlags and cannot be synced.";
  }
  return null;
}

function containsSecretMaterial(raw: string): boolean {
  if (!raw) return false;
  return (
    withoutSecrets(raw) !== raw ||
    scrubSecretsForSync(raw) !== raw ||
    scrubCredentialTokens(raw) !== raw
  );
}

function parseSyncedCompanionState(
  value: unknown,
  exclusionPolicy?: ExclusionPolicy,
): SyncedCompanionState | string {
  if (!isRecord(value)) return "Companion state body is not an object.";
  const taint = detectForbiddenSyncTaint(value);
  if (taint) return taint;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_COMPANION_PROSE_KEYS.has(key)) {
      return `Companion state carries forbidden raw prose field "${key}".`;
    }
  }
  const rawVersion = value["version"];
  if (rawVersion !== undefined && rawVersion !== 1) {
    return "Companion state version is unsupported.";
  }
  const mood = value["mood"];
  const energy = value["energy"];
  const trustTier = value["trustTier"];
  if (typeof mood !== "string" || !COMPANION_MOOD_SET.has(mood)) {
    return "Companion state mood is invalid.";
  }
  if (typeof energy !== "string" || !COMPANION_ENERGY_SET.has(energy)) {
    return "Companion state energy is invalid.";
  }
  if (typeof trustTier !== "string" || !COMPANION_TRUST_SET.has(trustTier)) {
    return "Companion state trustTier is invalid.";
  }
  const rawTopic = value["recentTopic"];
  let recentTopic: string | null = null;
  if (rawTopic !== undefined && rawTopic !== null) {
    if (typeof rawTopic !== "string") return "Companion state recentTopic must be text or null.";
    const trimmed = rawTopic.replace(/\s+/g, " ").trim();
    if (trimmed.length > MAX_RECENT_TOPIC_CHARS) {
      return `Companion state recentTopic exceeds ${MAX_RECENT_TOPIC_CHARS} characters.`;
    }
    if (containsSecretMaterial(trimmed)) {
      return "Companion state recentTopic contains secret material and is blocked from sync.";
    }
    if (trimmed) {
      const poison = detectMemoryPoisoning(trimmed, []);
      if (poison.poisoned) return `Suspected memory poisoning (${poison.category}).`;
      if (exclusionPolicy?.isMemoryExcluded({ text: trimmed, tags: ["companion_state"] })) {
        return "Companion state matches this device's exclusion rules.";
      }
      recentTopic = trimmed;
    }
  }
  const updatedAtRaw = value["updatedAt"];
  const updatedAt =
    typeof updatedAtRaw === "string" && Number.isFinite(Date.parse(updatedAtRaw))
      ? updatedAtRaw
      : new Date().toISOString();
  return {
    version: 1,
    mood: mood as CompanionMood,
    energy: energy as CompanionEnergy,
    recentTopic,
    trustTier: trustTier as CompanionTrustTier,
    updatedAt,
  };
}

function parseSyncedOpenLoop(
  value: unknown,
  expectedKey: string,
  exclusionPolicy?: ExclusionPolicy,
): SyncedOpenLoop | string {
  if (!isRecord(value)) return "Open loop body is not an object.";
  const taint = detectForbiddenSyncTaint(value);
  if (taint) return taint;
  const id = typeof value["id"] === "string" ? value["id"].trim() : "";
  if (!id || !CONTINUITY_ID_RE.test(id)) return "Open loop id is missing or invalid.";
  if (id !== expectedKey) {
    return `Open loop id mismatch: body names "${id}" but signed key is "${expectedKey}".`;
  }
  const rawTopic = typeof value["topic"] === "string" ? value["topic"].replace(/\s+/g, " ").trim() : "";
  if (!rawTopic || rawTopic.length > 120) {
    return "Open loop topic is missing or exceeds 120 characters.";
  }
  if (containsSecretMaterial(rawTopic)) {
    return "Open loop topic contains secret material and is blocked from sync.";
  }
  const poison = detectMemoryPoisoning(rawTopic, []);
  if (poison.poisoned) return `Suspected memory poisoning (${poison.category}).`;
  if (exclusionPolicy?.isMemoryExcluded({ text: rawTopic, tags: ["open_loop"] })) {
    return "Open loop matches this device's exclusion rules.";
  }
  const status = value["status"];
  if (typeof status !== "string" || !OPEN_LOOP_STATUS_SET.has(status)) {
    return "Open loop status is invalid.";
  }
  const expiresAt = value["expiresAt"];
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) {
    return "Open loop expiresAt must be a valid ISO timestamp.";
  }
  const dueAtRaw = value["dueAt"];
  let dueAt: string | null | undefined;
  if (dueAtRaw !== undefined) {
    if (dueAtRaw === null) {
      dueAt = null;
    } else if (typeof dueAtRaw === "string" && Number.isFinite(Date.parse(dueAtRaw))) {
      dueAt = dueAtRaw;
    } else {
      return "Open loop dueAt must be a valid ISO timestamp or null.";
    }
  }
  const updatedAtRaw = value["updatedAt"];
  const updatedAt =
    typeof updatedAtRaw === "string" && Number.isFinite(Date.parse(updatedAtRaw))
      ? updatedAtRaw
      : new Date().toISOString();
  return {
    id,
    topic: rawTopic,
    status: status as SyncedOpenLoop["status"],
    ...(dueAt !== undefined ? { dueAt } : {}),
    expiresAt,
    updatedAt,
  };
}

function parseSyncedMissionInboxSummary(
  value: unknown,
  expectedKey: string,
  exclusionPolicy?: ExclusionPolicy,
): SyncedMissionInboxSummary | string {
  if (!isRecord(value)) return "Mission inbox summary body is not an object.";
  const taint = detectForbiddenSyncTaint(value);
  if (taint) return taint;
  const taskId = typeof value["taskId"] === "string" ? value["taskId"].trim() : "";
  if (!taskId || !CONTINUITY_ID_RE.test(taskId)) {
    return "Mission inbox taskId is missing or invalid.";
  }
  if (taskId !== expectedKey) {
    return `Mission inbox taskId mismatch: body names "${taskId}" but signed key is "${expectedKey}".`;
  }
  const missionIdRaw = value["missionId"];
  let missionId: string | undefined;
  if (missionIdRaw !== undefined) {
    if (typeof missionIdRaw !== "string" || !CONTINUITY_ID_RE.test(missionIdRaw.trim())) {
      return "Mission inbox missionId is invalid.";
    }
    missionId = missionIdRaw.trim();
  }
  const title = typeof value["title"] === "string" ? value["title"].replace(/\s+/g, " ").trim() : "";
  if (!title || title.length > 140) {
    return "Mission inbox title is missing or exceeds 140 characters.";
  }
  const summary =
    typeof value["summary"] === "string" ? value["summary"].replace(/\s+/g, " ").trim() : "";
  if (summary.length > 300) {
    return "Mission inbox summary exceeds 300 characters.";
  }
  const progress =
    typeof value["progress"] === "string" ? value["progress"].replace(/\s+/g, " ").trim() : "";
  if (progress.length > 120) {
    return "Mission inbox progress exceeds 120 characters.";
  }
  if (
    containsSecretMaterial(title) ||
    containsSecretMaterial(summary) ||
    containsSecretMaterial(progress)
  ) {
    return "Mission inbox summary contains secret material and is blocked from sync.";
  }
  const poison = detectMemoryPoisoning(title, [summary, progress]);
  if (poison.poisoned) return `Suspected memory poisoning (${poison.category}).`;
  if (
    exclusionPolicy?.isMemoryExcluded({
      text: title,
      sourceExcerpt: summary,
      tags: ["mission_inbox"],
    })
  ) {
    return "Mission inbox summary matches this device's exclusion rules.";
  }
  const status = value["status"];
  if (typeof status !== "string" || !MISSION_INBOX_STATUS_SET.has(status)) {
    return "Mission inbox status is invalid.";
  }
  const updatedAtRaw = value["updatedAt"];
  const updatedAt =
    typeof updatedAtRaw === "string" && Number.isFinite(Date.parse(updatedAtRaw))
      ? updatedAtRaw
      : new Date().toISOString();
  return {
    taskId,
    ...(missionId ? { missionId } : {}),
    title,
    summary,
    status: status as SyncedMissionInboxStatus,
    progress,
    readOnlyMirror: true,
    updatedAt,
  };
}

/** An episode's words as they are sent: scrubbed of secrets and cut to the caps a peer takes. */
function sharedEpisodePayload(ep: EpisodeRecord): Record<string, unknown> {
  const cap = (raw: string, field: EpisodeTextField): string =>
    scrubField(raw).trim().slice(0, EPISODE_FIELD_CAPS[field]);
  const ctx = ep.context;
  const context: EpisodeContext = {};
  for (const field of EPISODE_CONTEXT_TEXT_FIELDS) {
    const raw = ctx?.[field];
    if (raw) context[field] = cap(raw, field);
  }
  const participants = (ctx?.participants ?? [])
    .slice(0, EPISODE_FIELD_CAPS.participants)
    .map((p) => cap(p, "participant"))
    .filter(Boolean);
  if (participants.length > 0) context.participants = participants;
  return {
    at: ep.at,
    kind: ep.kind,
    contextBucket: cap(ep.contextBucket, "contextBucket"),
    activeApp: cap(ep.activeApp, "activeApp"),
    mode: cap(ep.mode, "mode"),
    summary: cap(ep.summary, "summary"),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

/**
 * Reads a paired device's episode the way a peer's note is read: anything marked untrusted,
 * tainted, local-only or connector-sourced, a kind that is not shared, or a field that is not
 * text or is over its cap is refused (the reason is returned). What is kept is scrubbed of
 * secrets again.
 */
function parsePeerEpisode(value: unknown): PeerEpisodeFields | string {
  if (!isRecord(value)) return "Record body is not an object.";
  const taint = detectForbiddenSyncTaint(value);
  if (taint) return taint;
  const kind = value["kind"];
  if (typeof kind !== "string" || !SHARED_EPISODE_KINDS.has(kind)) {
    return `Episode kind "${String(kind).slice(0, 40)}" is not one that devices share.`;
  }
  const at = value["at"];
  if (typeof at !== "string" || at.length > 40 || !Number.isFinite(Date.parse(at))) {
    return "Episode time is not a valid date.";
  }
  const text = (field: EpisodeTextField, raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length <= EPISODE_FIELD_CAPS[field] ? scrubField(trimmed) : null;
  };
  const summary = text("summary", value["summary"]);
  const contextBucket = text("contextBucket", value["contextBucket"]);
  const activeApp = text("activeApp", value["activeApp"]);
  const mode = text("mode", value["mode"]);
  if (summary === null || contextBucket === null || activeApp === null || mode === null) {
    return "Episode summary, context, app or mode is missing, not text, or longer than this device takes.";
  }
  if (!summary) return "Record has no text.";
  if (activeApp === "screen_timeline" || contextBucket.startsWith("connector:")) {
    return "Record is marked untrusted, tainted, local-only, or connector-sourced.";
  }
  const rawCtx = value["context"];
  const context: EpisodeContext = {};
  if (rawCtx !== undefined) {
    if (!isRecord(rawCtx)) return "Episode context is not an object.";
    for (const field of EPISODE_CONTEXT_TEXT_FIELDS) {
      if (rawCtx[field] === undefined) continue;
      const clean = text(field, rawCtx[field]);
      if (clean === null) {
        return `Episode context.${field} is not text or is longer than this device takes.`;
      }
      if (clean) context[field] = clean;
    }
    const rawParticipants = rawCtx["participants"];
    if (rawParticipants !== undefined) {
      if (
        !Array.isArray(rawParticipants) ||
        rawParticipants.length > EPISODE_FIELD_CAPS.participants
      ) {
        return "Episode context.participants is not a short list.";
      }
      const participants: string[] = [];
      for (const raw of rawParticipants) {
        const clean = text("participant", raw);
        if (clean === null) {
          return "Episode context.participants holds something other than short names.";
        }
        if (clean) participants.push(clean);
      }
      if (participants.length > 0) context.participants = participants;
    }
  }
  return {
    at,
    kind: kind as EpisodeKind,
    contextBucket,
    activeApp,
    mode,
    summary,
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

/** See `EPISODE_KEY_RE`. */
export function episodeSyncKey(ep: Pick<EpisodeRecord, "id" | "at" | "ingestedAt">): string {
  const tag = createHash("sha256")
    .update(`${ep.id}|${ep.at}|${ep.ingestedAt ?? ""}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `ep-${ep.id}-${tag}`;
}

/**
 * Why one of this device's own episodes is not sent to paired devices, or null when it may be.
 * A copy of another device's episode is never sent on as this device's.
 */
function episodeWithheld(ep: EpisodeRecord, exclusion: ExclusionPolicy | undefined): string | null {
  if (ep.syncOriginNodeId !== undefined || ep.provenanceClass === "peer_synced") return "peer copy";
  if (ep.validUntil !== null && ep.validUntil !== undefined) return "no longer current";
  if (
    ep.provenanceClass === "outside_tainted" ||
    ep.provenanceClass === "passive_os_event" ||
    ep.passiveOsEvent === true ||
    ep.sourceKind === "passive_os_event" ||
    ep.activeApp === "screen_timeline" ||
    ep.contextBucket.startsWith("connector:")
  ) {
    return "untrusted";
  }
  if (!SHARED_EPISODE_KINDS.has(ep.kind)) return "quotes notes";
  if (exclusion?.isEpisodeExcluded(ep)) return "excluded";
  return null;
}

/**
 * The sync node id of the device holding this Ed25519 signing key: `desktop-` plus 128 bits of
 * SHA-256 over the key's SPKI encoding. Because the id is a function of the key, a device can only
 * use the id of a key it can sign with, so it cannot claim (and take over) another device's id.
 */
export function syncNodeIdForKey(ed25519PublicKeyPem: string): string {
  const der = createPublicKey(ed25519PublicKeyPem).export({ type: "spki", format: "der" });
  return `desktop-${createHash("sha256").update(der).digest("hex").slice(0, 32)}`;
}

/** True when `nodeId` is the id derived from this Ed25519 key (false for unparsable keys). */
export function nodeIdMatchesKey(nodeId: string, ed25519PublicKeyPem: string): boolean {
  try {
    return syncNodeIdForKey(ed25519PublicKeyPem) === nodeId;
  } catch {
    return false;
  }
}

function sameKey(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** Without `nodeId` the identity gets the id derived from its new signing key (see above). */
function generateUserSyncIdentity(nodeId?: string): UserSyncIdentity {
  const ed = generatePeerKeypair(nodeId ?? "sync");
  const x = generateKeyPairSync("x25519");
  return {
    nodeId: nodeId ?? syncNodeIdForKey(ed.publicKeyPem),
    rootKeyHex: randomBytes(32).toString("hex"),
    ed25519PublicKeyPem: ed.publicKeyPem,
    ed25519PrivateKeyPem: ed.privateKeyPem,
    x25519PublicKeyPem: x.publicKey.export({ type: "spki", format: "pem" }).toString(),
    x25519PrivateKeyPem: x.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    createdAt: new Date().toISOString(),
    pairedPeers: [],
  };
}

/**
 * Writes the sync identity (keys and pinned peers) back to disk: sealed in `sync-identity.enc`
 * when an EncryptedStore is given, else the legacy 0600 `sync-identity.json`.
 */
export function saveUserSyncIdentity(
  identity: UserSyncIdentity,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): void {
  const body = JSON.stringify(IdentitySchema.parse(identity), null, 2);
  if (encryptedStore) {
    encryptedStore.writeEncryptedSync(SYNC_IDENTITY_ENC, body);
    return;
  }
  if (dataDir) {
    const absDir = resolve(dataDir);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    writeFileDurablySync(join(absDir, "sync-identity.json"), body);
  }
}

/**
 * Moves an identity onto the node id derived from its signing key. Older identities carry
 * `desktop-<sha1(workspace path)>`, identical on two machines with the same user name and path
 * (so each would take the other's records for its own), and nothing tied that id to the key.
 * Pins move to their peer's key-bound id too (the peer migrates the same way); a pin whose key
 * cannot be read is dropped. Every old -> new id is kept in `nodeIdAliases` so the bridge can
 * carry stored forgets, applied versions, and peer copies over (`MemorySyncBridge`).
 */
export function ensureKeyBoundSyncNodeId(
  identity: UserSyncIdentity,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): UserSyncIdentity {
  const nodeId = syncNodeIdForKey(identity.ed25519PublicKeyPem);
  const aliases: Record<string, string> = { ...identity.nodeIdAliases };
  let changed = false;
  if (identity.nodeId !== nodeId) {
    aliases[identity.nodeId] = nodeId;
    changed = true;
  }
  const pairedPeers: PinnedSyncPeer[] = [];
  for (const pin of identity.pairedPeers) {
    let derived: string;
    try {
      derived = syncNodeIdForKey(pin.ed25519PublicKeyPem);
    } catch {
      changed = true;
      continue;
    }
    if (derived !== pin.nodeId) {
      aliases[pin.nodeId] = derived;
      changed = true;
    }
    if (derived === nodeId || pairedPeers.some((p) => p.nodeId === derived)) {
      changed = true;
      continue;
    }
    pairedPeers.push(derived === pin.nodeId ? pin : { ...pin, nodeId: derived });
  }
  if (!changed) return identity;
  const next: UserSyncIdentity = { ...identity, nodeId, pairedPeers, nodeIdAliases: aliases };
  saveUserSyncIdentity(next, dataDir, encryptedStore);
  return next;
}

/**
 * Generates or loads a persistent user-owned sync identity (root key + Ed25519 + X25519). A new
 * identity takes `nodeId` when given, else the id derived from its signing key.
 */
export function loadOrCreateUserSyncIdentity(
  nodeId: string | undefined,
  dataDir?: string,
  encryptedStore?: EncryptedStore,
): UserSyncIdentity {
  if (encryptedStore) {
    const encName = "sync-identity.enc";
    // An older version's readable identity: brought in only when it is hers (left there when
    // her data was first sealed, as it was then: `plainCopyIsHers`). Any other is never read
    // as hers, and is left where it is, named; one of hers beside the sealed copy goes.
    const legacyFile = dataDir ? join(resolve(dataDir), "sync-identity.json") : null;
    let legacy: Buffer | null = null;
    if (legacyFile && existsSync(legacyFile)) {
      const st = lstatSync(legacyFile);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlinked sync identity file "${legacyFile}".`);
      }
      legacy = readFileNoFollowSync(legacyFile);
    }
    const legacyIsHers =
      legacy !== null && legacyFile !== null && plainCopyIsHers(encryptedStore, legacyFile, legacy);
    if (legacy !== null && legacyFile !== null && !legacyIsHers) {
      notePlainCopyLeft(encryptedStore, legacyFile);
    }
    try {
      const plaintext = encryptedStore.readEncryptedSync(encName).toString("utf8");
      const parsed = IdentitySchema.safeParse(JSON.parse(plaintext));
      if (!parsed.success) {
        throw new Error(`Corrupted encrypted sync identity "${encName}".`);
      }
      if (legacyIsHers && legacyFile !== null) {
        noteBroughtIn(encryptedStore, legacyFile);
        rmSync(legacyFile, { force: true });
      }
      return parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
    }

    if (legacy !== null && legacyFile !== null && legacyIsHers) {
      const parsed = IdentitySchema.safeParse(JSON.parse(legacy.toString("utf8")));
      if (!parsed.success) {
        throw new Error(`Corrupted sync identity file "${legacyFile}".`);
      }
      encryptedStore.writeEncryptedSync(encName, JSON.stringify(parsed.data, null, 2));
      noteBroughtIn(encryptedStore, legacyFile);
      rmSync(legacyFile, { force: true });
      return parsed.data;
    }

    const identity = generateUserSyncIdentity(nodeId);
    encryptedStore.writeEncryptedSync(encName, JSON.stringify(identity, null, 2));
    return identity;
  }

  if (dataDir) {
    const absDir = resolve(dataDir);
    const idFile = join(absDir, "sync-identity.json");
    if (existsSync(idFile)) {
      const st = lstatSync(idFile);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlinked sync identity file "${idFile}".`);
      }
      const parsed = IdentitySchema.safeParse(
        JSON.parse(readFileNoFollowSync(idFile).toString("utf8")),
      );
      if (!parsed.success) {
        throw new Error(`Corrupted sync identity file "${idFile}".`);
      }
      return parsed.data;
    }
    const identity = generateUserSyncIdentity(nodeId);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    writeFileDurablySync(idFile, JSON.stringify(identity, null, 2));
    return identity;
  }

  return generateUserSyncIdentity(nodeId);
}

/** Derives a 256-bit shared sync secret via X25519 ECDH + HKDF-SHA256. */
export function deriveSharedSecretFromX25519(
  localPrivateKeyPem: string,
  peerPublicKeyPem: string,
  salt = "astranavi-x25519-sync-salt",
): Buffer {
  const priv = createPrivateKey(localPrivateKeyPem);
  const pub = createPublicKey(peerPublicKeyPem);
  const dh = diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(hkdfSync("sha256", dh, Buffer.from(salt, "utf8"), "astranavi-sync-v1", 32));
}

/**
 * Bridges `MemoryStore`, `HerStore`, and `EpisodicGraph` deltas and tombstones into
 * `PeerStateSyncEngine` under user-held keys, enforcing taint, quarantine, exclusion,
 * poison screening, and `owner_direct`/pinned immutability guards.
 *
 * Ownership: a memory record belongs to the device that wrote it. A peer's record lands under
 * its CRDT key as a `peer_synced` copy stamped with the peer's node id, and only that peer can
 * later update or delete the copy. A record aimed at any other local memory, or whose body
 * names a different id than its signed key, is refused and reported, never applied.
 *
 * Episodes travel the same way. A peer's episode lands in a new local row (`peer_synced`,
 * stamped with the peer's node id and key), found again through `sync_peer_copies`; the key a
 * peer sends never names a local row, so a peer can only change or delete its own copies.
 */
export class MemorySyncBridge {
  readonly dataDir: string | null;
  private readonly store: HerStore;
  private readonly memoryStore: MemoryStore;
  private readonly episodicGraph?: EpisodicGraph;
  private readonly syncEngine: PeerStateSyncEngine;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly encryptedStore?: EncryptedStore;
  private identity: UserSyncIdentity;
  /** Own memories put into the CRDT: id -> the last version pushed (persisted in sync_meta). */
  private readonly pushedIds = new Map<string, PushedVersion>();
  /** Own episodes put into the CRDT: key -> the last version pushed (persisted in sync_meta). */
  private readonly pushedEpisodes = new Map<string, PushedVersion>();
  private readonly pairwiseKeyCache = new Map<string, Buffer>();
  /** Fallback for `sync_peer_copies` when the HerStore is closed. */
  private readonly peerCopiesInMemory = new Map<string, PeerCopyState>();
  /** Fallback for `sync_applied` when the HerStore is closed. */
  private readonly appliedVersionsInMemory = new Map<string, number>();
  /** Latest refused peer records (newest last), for status views; RAM only. */
  private readonly recentRejectionsLog: SyncRecordIssue[] = [];
  /** Fallback store for synced offline phone turns when `HerStore` is closed. */
  private offlineTurnsInMemory: OfflinePhoneTurnRecord[] = [];
  /** Verified remote companion continuity snapshots keyed by `${originNodeId}\0${key}`. */
  private readonly replicatedCompanionStates = new Map<
    string,
    SyncedCompanionState & { originNodeId: string; key: string }
  >();
  /** Verified remote open loops keyed by `${originNodeId}\0${id}`. */
  private readonly replicatedOpenLoops = new Map<
    string,
    SyncedOpenLoop & { originNodeId: string }
  >();
  /** Verified remote read-only mission inbox summaries keyed by `${originNodeId}\0${taskId}`. */
  private readonly replicatedMissionInbox = new Map<
    string,
    SyncedMissionInboxSummary & { originNodeId: string }
  >();
  /** Tail of the running `applyRemoteChanges` calls, which run one at a time. */
  private applyQueue: Promise<void> = Promise.resolve();
  private aliasedCopiesCarried: Promise<void> | null = null;

  constructor(options: MemorySyncBridgeOptions) {
    this.dataDir = options.dataDir ? resolve(options.dataDir) : null;
    this.store = options.store;
    this.memoryStore = options.memoryStore;
    this.episodicGraph = options.episodicGraph;
    this.syncEngine = options.syncEngine;
    this.exclusionPolicy = options.exclusionPolicy ?? options.memoryStore.getExclusionPolicy() ?? undefined;
    this.encryptedStore =
      options.encryptedStore ??
      options.store.getEncryptedStore() ??
      options.memoryStore.getEncryptedStore() ??
      undefined;
    this.identity = loadOrCreateUserSyncIdentity(
      options.syncEngine.nodeId,
      this.dataDir ?? undefined,
      this.encryptedStore,
    );
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.carryOverAliasedRows();
      this.loadPersistedPushedIds();
      this.loadPersistedRevocations();
      this.loadPersistedContinuityReplicas();
    }
    this.seedPushedIdsFromEngine();
  }

  /**
   * After a node id migration (`ensureKeyBoundSyncNodeId`), moves stored forgets, applied
   * versions, and copy states from former ids to the key-bound ones. Idempotent.
   */
  private carryOverAliasedRows(): void {
    for (const [from, to] of Object.entries(this.identity.nodeIdAliases ?? {})) {
      if (from === to) continue;
      const enc = this.rowEnc();
      const fromKey = this.nodeKey(from);
      const toKey = this.nodeKey(to);
      this.store.together(() => {
        // Tombstones are keyed by (id, namespace), so moving their owner cannot collide.
        for (const row of this.store.all<{ id: string; namespace: string; meta: string }>(
          "SELECT id, namespace, meta FROM sync_tombstones WHERE origin_node_id = ?",
          fromKey,
        )) {
          const keys = [row.id, row.namespace];
          this.store.run(
            "UPDATE sync_tombstones SET origin_node_id = ?, meta = ? WHERE id = ? AND namespace = ?",
            toKey,
            sealMeta(enc, "sync_tombstones", keys, {
              ...openMeta(enc, "sync_tombstones", keys, row.meta),
              originNodeId: to,
            }),
            row.id,
            row.namespace,
          );
        }
        // Should rows exist under both ids, they are merged, never replaced: the newer applied
        // version wins, and a suppressed copy stays suppressed.
        for (const row of this.store.all<{ namespace: string; record_key: string; meta: string }>(
          "SELECT namespace, record_key, meta FROM sync_applied WHERE origin_node_id = ?",
          fromKey,
        )) {
          const meta = openMeta(
            enc,
            "sync_applied",
            [row.namespace, fromKey, row.record_key],
            row.meta,
          );
          this.writeAppliedVersion(
            row.namespace,
            to,
            row.record_key,
            metaText(meta, "recordKey") ?? "",
            metaNumber(meta, "updatedAtMs") ?? 0,
          );
        }
        this.store.run("DELETE FROM sync_applied WHERE origin_node_id = ?", fromKey);
        for (const row of this.store.all<{ record_key: string; meta: string }>(
          "SELECT record_key, meta FROM sync_peer_copies WHERE origin_node_id = ?",
          fromKey,
        )) {
          const meta = openMeta(enc, "sync_peer_copies", [fromKey, row.record_key], row.meta);
          const moved = metaText(meta, "state");
          const there = this.readPeerCopyState(toKey, row.record_key);
          const state = there === "suppressed" || moved === "suppressed" ? "suppressed" : moved;
          if (state !== "held" && state !== "suppressed") continue;
          this.store.run(
            "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
            toKey,
            row.record_key,
            // The rest of what the row says (an episode copy's local row id) moves with it.
            sealMeta(enc, "sync_peer_copies", [toKey, row.record_key], {
              ...meta,
              originNodeId: to,
              recordKey: metaText(meta, "recordKey") ?? "",
              state,
            }),
          );
        }
        this.store.run("DELETE FROM sync_peer_copies WHERE origin_node_id = ?", fromKey);
      });
    }
  }

  /** The key the rows of the sync tables are sealed with, when there is one. */
  private rowEnc(): EncryptedStore | null {
    return this.encryptedStore ?? null;
  }

  /** What the sync tables hold in place of a device id: its keyed digest (see `LOOKUP_COLUMNS`). */
  private nodeKey(nodeId: string): string {
    return lookupKey(this.rowEnc(), "sync-node", nodeId);
  }

  /** What the sync tables hold in place of a record's key: its keyed digest. */
  private recordKeyOf(key: string): string {
    return lookupKey(this.rowEnc(), "sync-key", key);
  }

  /** One of this bridge's own settings, kept sealed under the keyed digest of its name. */
  private readSyncMeta(name: string): string | null {
    const key = lookupKey(this.rowEnc(), "sync-meta", name);
    const row = this.store.one<{ meta: string }>("SELECT meta FROM sync_meta WHERE key = ?", key);
    return row ? metaText(openMeta(this.rowEnc(), "sync_meta", [key], row.meta), "value") : null;
  }

  private writeSyncMeta(name: string, value: string): void {
    const key = lookupKey(this.rowEnc(), "sync-meta", name);
    this.store.run(
      "INSERT OR REPLACE INTO sync_meta (key, meta) VALUES (?, ?)",
      key,
      sealMeta(this.rowEnc(), "sync_meta", [key], {
        key: name,
        value,
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  private deleteSyncMeta(name: string): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const key = lookupKey(this.rowEnc(), "sync-meta", name);
    this.store.run("DELETE FROM sync_meta WHERE key = ?", key);
  }

  /** A record forgotten on `originNodeId`, kept so the forget outlasts a restart. */
  private writeTombstone(
    key: string,
    deletedAt: string,
    originNodeId: string,
    namespace: "memory" | "episode" = "memory",
  ): void {
    const id = this.recordKeyOf(key);
    this.store.run(
      "INSERT OR REPLACE INTO sync_tombstones (id, namespace, origin_node_id, meta) VALUES (?, ?, ?, ?)",
      id,
      namespace,
      this.nodeKey(originNodeId),
      sealMeta(this.rowEnc(), "sync_tombstones", [id, namespace], {
        id: key,
        deletedAt,
        originNodeId,
      }),
    );
  }

  private readAppliedVersion(namespace: string, nodeKey: string, recordKey: string): number | null {
    const row = this.store.one<{ meta: string }>(
      "SELECT meta FROM sync_applied WHERE namespace = ? AND origin_node_id = ? AND record_key = ?",
      namespace,
      nodeKey,
      recordKey,
    );
    if (!row) return null;
    return (
      metaNumber(
        openMeta(this.rowEnc(), "sync_applied", [namespace, nodeKey, recordKey], row.meta),
        "updatedAtMs",
      ) ?? 0
    );
  }

  /** Records a version as handled; the stored version only ever moves forward. */
  private writeAppliedVersion(
    namespace: string,
    originNodeId: string,
    recordKey: string,
    plainKey: string,
    updatedAtMs: number,
  ): void {
    const nodeKey = this.nodeKey(originNodeId);
    this.store.together(() => {
      const prev = this.readAppliedVersion(namespace, nodeKey, recordKey);
      if (prev !== null && prev >= updatedAtMs) return;
      this.store.run(
        "INSERT OR REPLACE INTO sync_applied (namespace, origin_node_id, record_key, meta) VALUES (?, ?, ?, ?)",
        namespace,
        nodeKey,
        recordKey,
        sealMeta(this.rowEnc(), "sync_applied", [namespace, nodeKey, recordKey], {
          originNodeId,
          recordKey: plainKey,
          updatedAtMs,
        }),
      );
    });
  }

  private readPeerCopyState(nodeKey: string, recordKey: string): PeerCopyState | null {
    const row = this.store.one<{ meta: string }>(
      "SELECT meta FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
      nodeKey,
      recordKey,
    );
    if (!row) return null;
    const state = metaText(
      openMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], row.meta),
      "state",
    );
    return state === "held" || state === "suppressed" ? state : null;
  }

  /**
   * Re-owns peer copies still stamped with a former node id. Done once per run when it works; a
   * copy that could not be moved is reported in `recentRejections` and tried again next round.
   */
  private carryOverAliasedCopies(): Promise<void> {
    this.aliasedCopiesCarried ??= (async () => {
      const aliases = this.identity.nodeIdAliases ?? {};
      if (Object.keys(aliases).length === 0) return;
      let failed = false;
      for (const memory of [...this.memoryStore.allHistory()]) {
        const to = memory.syncOriginNodeId ? aliases[memory.syncOriginNodeId] : undefined;
        if (!to) continue;
        try {
          // The same memory with only its owner's id moved to that owner's new id, so a pinned
          // copy may be rewritten: nothing else about it changes, and it stays pinned.
          await this.memoryStore.applyExternalRecord(
            { ...memory, syncOriginNodeId: to },
            { allowOverwriteProtected: true },
          );
        } catch (error) {
          failed = true;
          this.logRejection({
            key: memory.id,
            originNodeId: to,
            reason: `Could not move this copy to its owner's new device id, so its owner's changes are refused: ${errorMessage(error)}`,
          });
        }
      }
      if (failed) this.aliasedCopiesCarried = null;
    })();
    return this.aliasedCopiesCarried;
  }

  private loadPersistedPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    this.loadPushedVersions(PUSHED_MEMORY_IDS_META_KEY, this.pushedIds);
    this.loadPushedVersions(PUSHED_EPISODE_KEYS_META_KEY, this.pushedEpisodes);
  }

  private loadPushedVersions(name: string, into: Map<string, PushedVersion>): void {
    try {
      const stored = this.readSyncMeta(name);
      if (stored === null) return;
      const parsed: unknown = JSON.parse(stored);
      // Older builds stored a plain id list; newer ones map id -> [version time, content digest].
      const entries: [unknown, unknown][] = Array.isArray(parsed)
        ? parsed.map((id) => [id, null])
        : isRecord(parsed)
          ? Object.entries(parsed)
          : [];
      for (const [id, version] of entries) {
        if (typeof id !== "string" || !id.trim()) continue;
        const [ts, digest] = Array.isArray(version) ? version : [];
        this.notePushed(
          id,
          {
            ts: typeof ts === "number" && Number.isFinite(ts) ? ts : 0,
            digest: typeof digest === "string" ? digest : "",
          },
          into,
        );
      }
    } catch {
      // Ignore malformed persisted set and recover from syncEngine/current state.
    }
  }

  private notePushed(
    id: string,
    version: PushedVersion,
    into: Map<string, PushedVersion> = this.pushedIds,
  ): void {
    const prev = into.get(id);
    if (!prev || version.ts >= prev.ts) into.set(id, version);
  }

  private seedPushedIdsFromEngine(): void {
    for (const rec of this.syncEngine.allRecords(false)) {
      if (rec.originNodeId !== this.syncEngine.nodeId) continue;
      const version = { ts: rec.updatedAtMs, digest: pushedDigest(rec.value) };
      if (rec.namespace === "memory") this.notePushed(rec.key, version);
      else if (rec.namespace === "episode") this.notePushed(rec.key, version, this.pushedEpisodes);
    }
  }

  private persistPushedIds(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const encode = (versions: Map<string, PushedVersion>): string =>
      JSON.stringify(Object.fromEntries([...versions].map(([id, v]) => [id, [v.ts, v.digest]])));
    this.writeSyncMeta(PUSHED_MEMORY_IDS_META_KEY, encode(this.pushedIds));
    this.writeSyncMeta(PUSHED_EPISODE_KEYS_META_KEY, encode(this.pushedEpisodes));
  }

  /** Public half of this device's sync identity; `nodeId` is the id used on the wire. */
  getIdentity(): Pick<
    UserSyncIdentity,
    "nodeId" | "ed25519PublicKeyPem" | "x25519PublicKeyPem" | "createdAt"
  > {
    return {
      nodeId: this.syncEngine.nodeId,
      ed25519PublicKeyPem: this.identity.ed25519PublicKeyPem,
      x25519PublicKeyPem: this.identity.x25519PublicKeyPem,
      createdAt: this.identity.createdAt,
    };
  }

  /**
   * X25519 + HKDF-SHA256 secret shared with one peer. With `peerNodeId` the HKDF salt also binds
   * both node ids, which is how pairwise sync keys are made.
   */
  derivePeerSyncSecret(peerX25519PublicKeyPem: string, peerNodeId?: string): Buffer {
    if (!peerNodeId) {
      return deriveSharedSecretFromX25519(
        this.identity.x25519PrivateKeyPem,
        peerX25519PublicKeyPem,
      );
    }
    const pair = [this.syncEngine.nodeId, peerNodeId].sort().join("|");
    return deriveSharedSecretFromX25519(
      this.identity.x25519PrivateKeyPem,
      peerX25519PublicKeyPem,
      `astranavi-sync-pairwise-v1|${pair}`,
    );
  }

  /** Devices pinned by the pairing flow. */
  listPinnedPeers(): readonly PinnedSyncPeer[] {
    return this.identity.pairedPeers.map((p) => ({ ...p }));
  }

  /** Ed25519 signature (base64) by this device's sync key, proving the pairing peer holds it. */
  signAsThisDevice(payload: Buffer): string {
    return cryptoSign(null, payload, createPrivateKey(this.identity.ed25519PrivateKeyPem)).toString(
      "base64",
    );
  }

  /**
   * Pins a paired device's keys inside the sealed identity. Refuses without an EncryptedStore so
   * pairing state never lands in a plaintext file, refuses an id not derived from the device's
   * own signing key, and never replaces a pin: a device already pinned under this id with other
   * keys must be unpaired first (`astra sync unpair <nodeId>`). Re-pinning identical keys only
   * refreshes the label. Returns true when the pin is new.
   */
  pinPeer(peer: PinnedSyncPeer): boolean {
    if (!this.encryptedStore) {
      throw new Error(
        "Pairing needs the encrypted store: pinned devices live in sync-identity.enc.",
      );
    }
    const clean = PinnedPeerSchema.parse(peer);
    if (clean.nodeId === this.syncEngine.nodeId) {
      throw new Error("A device cannot pair with itself (same sync node id).");
    }
    if (!nodeIdMatchesKey(clean.nodeId, clean.ed25519PublicKeyPem)) {
      throw new Error(`Device id "${clean.nodeId}" is not derived from its signing key.`);
    }
    const existing = this.identity.pairedPeers.find((p) => p.nodeId === clean.nodeId);
    if (
      existing &&
      !(
        sameKey(existing.ed25519PublicKeyPem, clean.ed25519PublicKeyPem) &&
        sameKey(existing.x25519PublicKeyPem, clean.x25519PublicKeyPem)
      )
    ) {
      throw new Error(
        `Device "${clean.nodeId}" is already paired with different keys; unpair it first.`,
      );
    }
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== clean.nodeId);
    if (others.length >= MAX_PAIRED_PEERS) {
      throw new Error(`Maximum of ${MAX_PAIRED_PEERS} paired devices reached.`);
    }
    const pin = existing ? { ...existing, label: clean.label } : clean;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: [...others, pin] };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    this.pairwiseKeyCache.delete(clean.nodeId);
    return !existing;
  }

  /** Removes a pinned device. Returns true when one was pinned. */
  unpinPeer(peerNodeId: string): boolean {
    const others = this.identity.pairedPeers.filter((p) => p.nodeId !== peerNodeId);
    this.pairwiseKeyCache.delete(peerNodeId);
    if (others.length === this.identity.pairedPeers.length) return false;
    const next: UserSyncIdentity = { ...this.identity, pairedPeers: others };
    saveUserSyncIdentity(next, this.dataDir ?? undefined, this.encryptedStore);
    this.identity = next;
    return true;
  }

  /** Pinned Ed25519 key and pairwise AES key for a paired device, or null when not paired. */
  pairedPeerKeys(peerNodeId: string): PairedPeerKeys | null {
    const pin = this.identity.pairedPeers.find((p) => p.nodeId === peerNodeId);
    // Every envelope is checked against this key, so a sender id is honoured only for the key
    // it was derived from.
    if (!pin || !nodeIdMatchesKey(peerNodeId, pin.ed25519PublicKeyPem)) return null;
    let key = this.pairwiseKeyCache.get(peerNodeId);
    if (!key) {
      key = this.derivePeerSyncSecret(pin.x25519PublicKeyPem, peerNodeId);
      this.pairwiseKeyCache.set(peerNodeId, key);
    }
    return { ed25519PublicKeyPem: pin.ed25519PublicKeyPem, sharedKey: key };
  }

  revokeDevice(peerNodeId: string, reason = "Revoked by owner"): boolean {
    const revoked = this.syncEngine.revokePeer(peerNodeId, reason);
    this.unpinPeer(peerNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.writeSyncMeta(`revoked:${peerNodeId}`, "true");
      this.persistRevocations();
    }
    return revoked;
  }

  /** Unpins and persists a peer revocation received via verified revocation epoch gossip. */
  handleRemoteRevocation(record: SignedRevocationRecord): void {
    this.unpinPeer(record.revokedNodeId);
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.writeSyncMeta(`revoked:${record.revokedNodeId}`, "true");
      this.persistRevocations();
    }
  }

  /** Persists all current signed revocation records into sealed `sync_meta`. */
  persistRevocations(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const records = this.syncEngine.gossipRevocations();
    this.writeSyncMeta(REVOCATION_RECORDS_META_KEY, JSON.stringify(records));
  }

  /**
   * Clears persisted revocation markers for a peer explicitly re-paired by the owner
   * (`allowReTrustRevoked: true`) so restart and subsequent revocation gossip do not
   * re-revoke the re-trusted peer.
   */
  clearPeerRevocation(peerNodeId: string): void {
    const clean = peerNodeId.trim();
    if (!clean) return;
    if (this.store.isOpen && this.store.hasTable("sync_meta")) {
      this.deleteSyncMeta(`revoked:${clean}`);
      this.persistRevocations();
    }
  }

  private loadPersistedRevocations(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    try {
      const raw = this.readSyncMeta(REVOCATION_RECORDS_META_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const valid = parsed.filter((entry): entry is SignedRevocationRecord =>
        isValidRevocationRecord(entry),
      );
      if (valid.length > 0) {
        this.syncEngine.hydrateRevocationRecords(valid);
      }
    } catch {
      // Ignore malformed persisted revocations; fail closed on any active engine revocation.
    }
  }

  private loadPersistedContinuityReplicas(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    const loadMap = <T extends { originNodeId: string }>(
      metaKey: string,
      keyOf: (item: T) => string,
      into: Map<string, T>,
      validate: (item: unknown) => T | null,
    ): void => {
      try {
        const raw = this.readSyncMeta(metaKey);
        if (!raw) return;
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        for (const entry of parsed) {
          const valid = validate(entry);
          if (valid) into.set(keyOf(valid), valid);
        }
      } catch {
        // Ignore malformed sealed continuity replica cache.
      }
    };

    loadMap(
      REPLICATED_COMPANION_STATE_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.key}`,
      this.replicatedCompanionStates,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["key"] !== "string") {
          return null;
        }
        const parsed = parseSyncedCompanionState(entry, this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"], key: entry["key"] };
      },
    );

    loadMap(
      REPLICATED_OPEN_LOOPS_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.id}`,
      this.replicatedOpenLoops,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["id"] !== "string") {
          return null;
        }
        const parsed = parseSyncedOpenLoop(entry, entry["id"], this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"] };
      },
    );

    loadMap(
      REPLICATED_MISSION_INBOX_META_KEY,
      (item) => `${item.originNodeId}\u0000${item.taskId}`,
      this.replicatedMissionInbox,
      (entry) => {
        if (!isRecord(entry) || typeof entry["originNodeId"] !== "string" || typeof entry["taskId"] !== "string") {
          return null;
        }
        const parsed = parseSyncedMissionInboxSummary(entry, entry["taskId"], this.exclusionPolicy);
        if (typeof parsed === "string") return null;
        return { ...parsed, originNodeId: entry["originNodeId"] };
      },
    );
  }

  private persistContinuityReplicas(): void {
    if (!this.store.isOpen || !this.store.hasTable("sync_meta")) return;
    this.writeSyncMeta(
      REPLICATED_COMPANION_STATE_META_KEY,
      JSON.stringify([...this.replicatedCompanionStates.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
    this.writeSyncMeta(
      REPLICATED_OPEN_LOOPS_META_KEY,
      JSON.stringify([...this.replicatedOpenLoops.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
    this.writeSyncMeta(
      REPLICATED_MISSION_INBOX_META_KEY,
      JSON.stringify([...this.replicatedMissionInbox.values()].slice(-MAX_REPLICATED_CONTINUITY_ENTRIES)),
    );
  }

  /**
   * Publishes a clean, untainted `companion_state` continuity snapshot (`mood`, `energy`,
   * `recentTopic`, `trustTier` — zero raw private prose) into the sync CRDT. Strictly blocks
   * any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishCompanionState(input: PublishCompanionStateInput): PublishContinuityResult {
    const key = (input.key?.trim() || "current").slice(0, 120);
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid companion_state key." };
    }
    const validated = parseSyncedCompanionState(input, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("companion_state", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "companion_state", validated, tsMs);
    return { ok: true, record };
  }

  /**
   * Publishes a clean, non-`localOnly` `open_loop` reminder/follow-up into the sync CRDT.
   * Strictly blocks any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishOpenLoop(input: PublishOpenLoopInput): PublishContinuityResult {
    const key = input.id.trim();
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid open_loop id." };
    }
    const candidate = {
      ...input,
      id: key,
      status: input.status ?? "active",
    };
    const validated = parseSyncedOpenLoop(candidate, key, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("open_loop", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "open_loop", validated, tsMs);
    return { ok: true, record };
  }

  /** Emits a CRDT tombstone removing an open loop this device previously published. */
  deleteOpenLoop(id: string): SyncRecord {
    const key = id.trim();
    const tsMs = Math.max(
      Date.now(),
      (this.syncEngine.get("open_loop", key)?.updatedAtMs ?? 0) + 1,
    );
    return this.syncEngine.delete(key, "open_loop", tsMs);
  }

  /**
   * Publishes a clean, untainted read-only mirrored `mission_inbox` summary into the sync CRDT.
   * Strictly blocks any `localOnly`, tainted, poisoned, excluded, or secret-bearing payload.
   */
  publishMissionInboxSummary(input: PublishMissionInboxInput): PublishContinuityResult {
    const key = input.taskId.trim();
    if (!CONTINUITY_ID_RE.test(key)) {
      return { ok: false, reason: "Invalid mission_inbox taskId." };
    }
    const candidate = {
      ...input,
      taskId: key,
      summary: input.summary ?? "",
      progress: input.progress ?? "",
      readOnlyMirror: true as const,
    };
    const validated = parseSyncedMissionInboxSummary(candidate, key, this.exclusionPolicy);
    if (typeof validated === "string") {
      return { ok: false, reason: validated };
    }
    const updatedMs = Date.parse(validated.updatedAt);
    const tsMs = Math.max(
      Number.isFinite(updatedMs) ? Math.min(updatedMs, Date.now()) : Date.now(),
      (this.syncEngine.get("mission_inbox", key)?.updatedAtMs ?? -1) + 1,
    );
    const record = this.syncEngine.put(key, "mission_inbox", validated, tsMs);
    return { ok: true, record };
  }

  /** Emits a CRDT tombstone removing a mission inbox summary this device previously published. */
  deleteMissionInboxSummary(taskId: string): SyncRecord {
    const key = taskId.trim();
    const tsMs = Math.max(
      Date.now(),
      (this.syncEngine.get("mission_inbox", key)?.updatedAtMs ?? 0) + 1,
    );
    return this.syncEngine.delete(key, "mission_inbox", tsMs);
  }

  /** Verified remote companion continuity snapshots received from paired PCs. */
  getReplicatedCompanionStates(): Array<SyncedCompanionState & { originNodeId: string; key: string }> {
    return [...this.replicatedCompanionStates.values()].map((item) => ({ ...item }));
  }

  /** Verified remote clean open loops received from paired PCs. */
  getReplicatedOpenLoops(): Array<SyncedOpenLoop & { originNodeId: string }> {
    return [...this.replicatedOpenLoops.values()].map((item) => ({ ...item }));
  }

  /** Verified remote read-only mirrored mission inbox summaries received from paired PCs. */
  getReplicatedMissionInboxSummaries(): Array<SyncedMissionInboxSummary & { originNodeId: string }> {
    return [...this.replicatedMissionInbox.values()].map((item) => ({ ...item }));
  }

  /** Pushes eligible local memory deltas and deletion tombstones into `PeerStateSyncEngine`. */
  async pushLocalChanges(): Promise<PushChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.loadPersistedPushedIds();
    }
    this.seedPushedIdsFromEngine();
    let exported = 0;
    let skipped = 0;
    let tombstones = 0;
    const failures: SyncRecordIssue[] = [];
    const ownTombstones = this.readOwnTombstones();

    const currentIds = new Set<string>();
    const allMemories = this.memoryStore.allHistory();

    for (const memory of allMemories) {
      try {
        const outcome = this.pushOneMemory(memory, currentIds, ownTombstones);
        if (outcome === "exported") exported += 1;
        else if (outcome === "withheld") skipped += 1;
      } catch (error) {
        // One memory that cannot be prepared must not stop the rest (and must not be tombstoned).
        currentIds.add(memory.id);
        skipped += 1;
        pushIssue(failures, {
          key: memory.id,
          originNodeId: this.syncEngine.nodeId,
          reason: errorMessage(error),
        });
      }
    }

    // Emit CRDT tombstones for previously exported memories that were forgotten locally
    for (const [prevId, lastPushed] of [...this.pushedIds]) {
      if (currentIds.has(prevId)) continue;
      // A forget must outrank the last version sent, even one stamped by a clock that ran ahead.
      const nowMs = Math.max(
        Date.now(),
        lastPushed.ts + 1,
        (this.syncEngine.get("memory", prevId)?.updatedAtMs ?? 0) + 1,
      );
      try {
        // Durable first: if this write fails, the id stays in pushedIds and is retried next push.
        if (this.store.isOpen) {
          this.writeTombstone(prevId, new Date(nowMs).toISOString(), this.syncEngine.nodeId);
        }
        this.syncEngine.delete(prevId, "memory", nowMs);
        this.pushedIds.delete(prevId);
        ownTombstones.set(prevId, nowMs);
        tombstones += 1;
      } catch (error) {
        pushIssue(failures, {
          key: prevId,
          originNodeId: this.syncEngine.nodeId,
          reason: `Forget not sent yet: ${errorMessage(error)}`,
        });
      }
    }

    // The CRDT lives in RAM, so re-announce every durable tombstone this device wrote: a forget
    // must still reach a peer that syncs after a restart, and must beat older copies of the record.
    for (const [id, deletedAtMs] of ownTombstones) {
      this.syncEngine.delete(id, "memory", deletedAtMs);
    }

    let episodesExported = 0;
    let episodeTombstones = 0;
    if (this.episodicGraph && this.store.isOpen) {
      try {
        const episodes = this.pushEpisodes(this.episodicGraph, failures);
        episodesExported = episodes.exported;
        skipped += episodes.withheld;
        episodeTombstones = episodes.tombstones;
      } catch (error) {
        // Episodes that cannot be read this round never hold back the notes, nor the pull.
        pushIssue(failures, {
          key: "episodes",
          originNodeId: this.syncEngine.nodeId,
          reason: `Episodes not sent this round: ${errorMessage(error)}`,
        });
      }
    }

    this.persistPushedIds();

    return { exported, skipped, tombstones, episodesExported, episodeTombstones, failures };
  }

  /**
   * Puts this device's newest episodes that may leave it into the CRDT, and a tombstone for each
   * one sent before that has since been deleted or may no longer leave (excluded, no longer
   * current). One that only fell out of the newest window stays sent. Tombstones are kept in
   * `sync_tombstones` and announced again on every push, like a forgotten note's.
   */
  private pushEpisodes(
    graph: EpisodicGraph,
    failures: SyncRecordIssue[],
  ): { exported: number; withheld: number; tombstones: number } {
    let exported = 0;
    let withheld = 0;
    let tombstones = 0;
    const nodeId = this.syncEngine.nodeId;
    const ownTombstones = this.readOwnTombstones("episode");
    const current = new Set<string>();
    // Another device's episodes are left out before the window is counted: they are never sent
    // on as this one's, never tombstoned from here, and never crowd out this device's own.
    // A row that cannot be opened is reported and skipped; the others are still sent.
    const own = graph.listActive(EPISODE_PUSH_WINDOW, {
      ownOnly: true,
      onUnreadable: (id, error) =>
        pushIssue(failures, {
          key: `episode row ${id}`,
          originNodeId: nodeId,
          reason: `Episode could not be read: ${errorMessage(error)}`,
        }),
    });
    for (const ep of own) {
      if (ep.syncOriginNodeId !== undefined || ep.provenanceClass === "peer_synced") continue;
      const key = episodeSyncKey(ep);
      try {
        if (episodeWithheld(ep, this.exclusionPolicy) !== null) {
          withheld += 1;
          continue;
        }
        current.add(key);
        this.pushOneEpisode(ep, key, ownTombstones);
        exported += 1;
      } catch (error) {
        // One episode that cannot be prepared must not stop the rest, nor be tombstoned.
        current.add(key);
        withheld += 1;
        pushIssue(failures, { key, originNodeId: nodeId, reason: errorMessage(error) });
      }
    }

    for (const [key, lastPushed] of [...this.pushedEpisodes]) {
      if (current.has(key)) continue;
      try {
        if (this.episodeStillShared(graph, key)) continue;
        // Outranks the last version sent, even one stamped by a clock that ran ahead.
        const deletedAtMs = Math.max(
          Date.now(),
          lastPushed.ts + 1,
          (this.syncEngine.get("episode", key)?.updatedAtMs ?? 0) + 1,
        );
        // Durable first: if this write fails, the key stays pushed and is retried next push.
        this.writeTombstone(key, new Date(deletedAtMs).toISOString(), nodeId, "episode");
        this.syncEngine.delete(key, "episode", deletedAtMs);
        this.pushedEpisodes.delete(key);
        ownTombstones.set(key, deletedAtMs);
        tombstones += 1;
      } catch (error) {
        pushIssue(failures, {
          key,
          originNodeId: nodeId,
          reason: `Deletion not sent yet: ${errorMessage(error)}`,
        });
      }
    }

    // The CRDT lives in RAM: every deletion this device made is announced again, so it reaches
    // a peer that syncs after a restart and beats any older copy of the episode.
    for (const [key, deletedAtMs] of ownTombstones) {
      this.syncEngine.delete(key, "episode", deletedAtMs);
    }
    return { exported, withheld, tombstones };
  }

  /** True when the episode sent under `key` is still here, still that episode, and may be sent. */
  private episodeStillShared(graph: EpisodicGraph, key: string): boolean {
    const id = Number(/^ep-(\d{1,15})-/.exec(key)?.[1]);
    if (!Number.isSafeInteger(id)) return false;
    const ep = graph.getEpisode(id);
    if (!ep || episodeSyncKey(ep) !== key) return false;
    return episodeWithheld(ep, this.exclusionPolicy) === null;
  }

  private pushOneEpisode(ep: EpisodeRecord, key: string, ownTombstones: Map<string, number>): void {
    const payload = sharedEpisodePayload(ep);
    const digest = pushedDigest(payload);
    const prev = this.pushedEpisodes.get(key);
    let tsMs: number;
    if (prev && prev.digest === digest) {
      // Unchanged since the last push: the same version, never re-stamped.
      tsMs = prev.ts;
    } else {
      // A first version is dated when the episode happened, a change when it is sent; neither
      // ahead of now, and always after the version already sent.
      const nowMs = Date.now();
      const atMs = Date.parse(ep.at);
      const base = !prev && Number.isFinite(atMs) ? Math.min(atMs, nowMs) : nowMs;
      tsMs = Math.max(
        base,
        (prev?.ts ?? -1) + 1,
        (this.syncEngine.get("episode", key)?.updatedAtMs ?? -1) + 1,
      );
    }
    const tombstonedAt = ownTombstones.get(key);
    if (tombstonedAt !== undefined) {
      // Withdrawn earlier (say while excluded) and shareable again: it must outrank its tombstone.
      tsMs = Math.max(tsMs, tombstonedAt + 1);
      ownTombstones.delete(key);
      this.store.run(
        "DELETE FROM sync_tombstones WHERE id = ? AND namespace = 'episode' AND origin_node_id = ?",
        this.recordKeyOf(key),
        this.nodeKey(this.syncEngine.nodeId),
      );
    }
    this.syncEngine.put(key, "episode", payload, tsMs);
    this.notePushed(key, { ts: tsMs, digest }, this.pushedEpisodes);
  }

  /** Durable tombstones this device wrote for its own records: key -> deleted-at (ms). */
  private readOwnTombstones(namespace: "memory" | "episode" = "memory"): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.store.isOpen || !this.store.hasTable("sync_tombstones")) return out;
    const rows = this.store.all<{ id: string; meta: string }>(
      "SELECT id, meta FROM sync_tombstones WHERE namespace = ? AND origin_node_id = ?",
      namespace,
      this.nodeKey(this.syncEngine.nodeId),
    );
    for (const row of rows) {
      const meta = openMeta(this.rowEnc(), "sync_tombstones", [row.id, namespace], row.meta);
      const id = metaText(meta, "id");
      const ms = Date.parse(metaText(meta, "deletedAt") ?? "");
      if (id !== null && Number.isFinite(ms)) out.set(id, ms);
    }
    return out;
  }

  /**
   * Puts one local memory into the CRDT when it may leave this device: "withheld" when it is
   * untrusted, local-only, or excluded; "peer_copy" for another device's record (never re-sent).
   */
  private pushOneMemory(
    memory: Memory,
    currentIds: Set<string>,
    ownTombstones: Map<string, number>,
  ): "exported" | "withheld" | "peer_copy" {
    const prov = inferProvenanceClass(memory);
    if (prov === "peer_synced") {
      // Another device owns this record; never re-stamp it with this node's origin.
      currentIds.add(memory.id);
      return "peer_copy";
    }
    if (isUntrustedOrLocalOnlyMemory(memory)) return "withheld";
    if (this.exclusionPolicy?.isMemoryExcluded(memory)) return "withheld";
    // The old version an edit keeps is this device's undo history: sent under a fresh id, it
    // would bring back to a peer the very words that peer may have forgotten.
    if (memory.setAside?.by === "owner_edit") return "withheld";
    if (memory.heldForReview === true) return "withheld"; // a guess waiting on his review list

    currentIds.add(memory.id);
    const payload = {
      id: memory.id,
      kind: memory.kind,
      text: scrubField(memory.text),
      points: memory.points.map((p) => scrubField(p)),
      tags: memory.tags.map((t) => scrubField(t)),
      ...(memory.pinned !== undefined ? { pinned: memory.pinned } : {}),
      ...(memory.source !== undefined ? { source: memory.source } : {}),
      provenanceClass: prov,
      ...(memory.reason ? { reason: scrubField(memory.reason) } : {}),
      ...(memory.sourceExcerpt ? { sourceExcerpt: scrubField(memory.sourceExcerpt) } : {}),
      ...(memory.namespace !== undefined ? { namespace: memory.namespace } : {}),
      ...(memory.subject !== undefined ? { subject: scrubField(memory.subject) } : {}),
      ...(memory.field !== undefined ? { field: scrubField(memory.field) } : {}),
      ...(memory.value !== undefined ? { value: scrubField(memory.value) } : {}),
      validFrom: memory.validFrom ?? memory.createdAt,
      validUntil: memory.validUntil ?? null,
      ingestedAt: memory.ingestedAt ?? memory.createdAt,
      invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
      hits: memory.hits,
    };
    const digest = pushedDigest(payload);
    const prev = this.pushedIds.get(memory.id);
    let tsMs: number;
    if (prev && prev.digest === digest) {
      // Unchanged since the last push: the same version, never re-stamped.
      tsMs = prev.ts;
    } else {
      // A new version is never dated ahead of now (it would outrank every later edit and
      // forget) and always outranks the version already sent, whatever the clocks said then.
      const nowMs = Date.now();
      const updatedMs = Date.parse(memory.updatedAt);
      tsMs = Math.max(
        Number.isFinite(updatedMs) ? Math.min(updatedMs, nowMs) : nowMs,
        (prev?.ts ?? -1) + 1,
        (this.syncEngine.get("memory", memory.id)?.updatedAtMs ?? -1) + 1,
      );
    }
    const tombstonedAt = ownTombstones.get(memory.id);
    if (tombstonedAt !== undefined) {
      // Withheld earlier (e.g. excluded, then the rule was lifted): the live record must outrank
      // its own tombstone or it would never reach peers again.
      tsMs = Math.max(tsMs, tombstonedAt + 1);
      ownTombstones.delete(memory.id);
      if (this.store.isOpen) {
        this.store.run(
          "DELETE FROM sync_tombstones WHERE id = ? AND namespace = 'memory' AND origin_node_id = ?",
          this.recordKeyOf(memory.id),
          this.nodeKey(this.syncEngine.nodeId),
        );
      }
    }
    this.syncEngine.put(memory.id, "memory", payload, tsMs);
    this.notePushed(memory.id, { ts: tsMs, digest });
    return "exported";
  }

  /**
   * Applies verified remote CRDT records into `MemoryStore` under ownership, poison, exclusion,
   * and provenance guards. Every record is judged on its own: one that is refused is skipped and
   * reported in `rejections`, and the records after it still apply.
   */
  async applyRemoteChanges(): Promise<ApplyRemoteChangesResult> {
    // The listener, the sync loop, and `sync.pull` can all call this; one run at a time keeps an
    // older run from finishing after a newer one and undoing what it applied.
    const run = this.applyQueue.then(() => this.applyRemoteChangesNow());
    this.applyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async applyRemoteChangesNow(): Promise<ApplyRemoteChangesResult> {
    await this.carryOverAliasedCopies();
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
    let applied = 0;
    let rejected = 0;
    const rejections: SyncRecordIssue[] = [];

    let continuityDirty = false;
    for (const rec of this.syncEngine.allRecords(true)) {
      if (rec.originNodeId === this.syncEngine.nodeId) continue;
      const namespace = rec.namespace;
      if (
        namespace !== "memory" &&
        namespace !== "episode" &&
        namespace !== "companion_state" &&
        namespace !== "open_loop" &&
        namespace !== "mission_inbox"
      ) {
        continue;
      }
      let outcome: ApplyOutcome;
      try {
        // Each version of a peer record is handled once. A copy this device forgot therefore
        // stays forgotten, and a tombstone keeps beating older copies after a restart.
        const lastSeen = this.lastAppliedVersion(rec.originNodeId, rec.key, namespace);
        if (lastSeen !== null && rec.updatedAtMs <= lastSeen) continue;
        outcome =
          this.checkRecordTime(rec) ??
          (namespace === "memory"
            ? await this.applyOneRemoteMemory(rec)
            : namespace === "episode"
              ? this.applyOneRemoteEpisode(rec)
              : namespace === "companion_state"
                ? this.applyOneRemoteCompanionState(rec)
                : namespace === "open_loop"
                  ? this.applyOneRemoteOpenLoop(rec)
                  : this.applyOneRemoteMissionInbox(rec));
        if (outcome.kind !== "rejected" || outcome.final) {
          this.markAppliedVersion(rec.originNodeId, rec.key, rec.updatedAtMs, namespace);
        }
      } catch (error) {
        // Contract refusals are final for this version; anything else (say a locked store) is
        // reported now and retried on the next round.
        outcome = {
          kind: "rejected",
          reason: errorMessage(error),
          final: error instanceof MemoryContractError,
        };
      }
      if (outcome.kind === "rejected") {
        rejected += 1;
        const issue = { key: rec.key, originNodeId: rec.originNodeId, reason: outcome.reason };
        pushIssue(rejections, issue);
        this.logRejection(issue);
      } else if (outcome.kind === "applied") {
        applied += 1;
        if (
          namespace === "companion_state" ||
          namespace === "open_loop" ||
          namespace === "mission_inbox"
        ) {
          continuityDirty = true;
        }
      }
    }

    if (continuityDirty) {
      this.persistContinuityReplicas();
    }

    return { applied, rejected, rejections };
  }

  private applyOneRemoteCompanionState(rec: SyncRecord): ApplyOutcome {
    const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
    if (rec.deleted) {
      return this.replicatedCompanionStates.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
    }
    if (!CONTINUITY_ID_RE.test(rec.key)) {
      return { kind: "rejected", reason: "Invalid companion_state key.", final: true };
    }
    const parsed = parseSyncedCompanionState(rec.value, this.exclusionPolicy);
    if (typeof parsed === "string") {
      return { kind: "rejected", reason: parsed, final: true };
    }
    this.replicatedCompanionStates.set(mapKey, {
      ...parsed,
      originNodeId: rec.originNodeId,
      key: rec.key,
    });
    return { kind: "applied" };
  }

  private applyOneRemoteOpenLoop(rec: SyncRecord): ApplyOutcome {
    const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
    if (rec.deleted) {
      return this.replicatedOpenLoops.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
    }
    const parsed = parseSyncedOpenLoop(rec.value, rec.key, this.exclusionPolicy);
    if (typeof parsed === "string") {
      return { kind: "rejected", reason: parsed, final: true };
    }
    this.replicatedOpenLoops.set(mapKey, {
      ...parsed,
      originNodeId: rec.originNodeId,
    });
    return { kind: "applied" };
  }

  private applyOneRemoteMissionInbox(rec: SyncRecord): ApplyOutcome {
    const mapKey = `${rec.originNodeId}\u0000${rec.key}`;
    if (rec.deleted) {
      return this.replicatedMissionInbox.delete(mapKey) ? { kind: "applied" } : { kind: "noop" };
    }
    const parsed = parseSyncedMissionInboxSummary(rec.value, rec.key, this.exclusionPolicy);
    if (typeof parsed === "string") {
      return { kind: "rejected", reason: parsed, final: true };
    }
    this.replicatedMissionInbox.set(mapKey, {
      ...parsed,
      originNodeId: rec.originNodeId,
    });
    return { kind: "applied" };
  }

  /**
   * A record whose time is no real date is refused for good. One dated more than five minutes
   * ahead waits, unapplied: recording its version would freeze every later version of it.
   */
  private checkRecordTime(rec: SyncRecord): ApplyOutcome | null {
    if (!Number.isFinite(rec.updatedAtMs) || Math.abs(rec.updatedAtMs) > MAX_DATE_MS) {
      return { kind: "rejected", reason: "Record time is not a valid date.", final: true };
    }
    if (rec.updatedAtMs > Date.now() + MAX_FUTURE_SKEW_MS) {
      return {
        kind: "rejected",
        reason: `Record is dated ${new Date(rec.updatedAtMs).toISOString()}, more than five minutes ahead; check that device's clock.`,
        final: false,
      };
    }
    return null;
  }

  /**
   * Takes back a forget of another device's record on this device, so its owner's latest version
   * applies again on the next sync. Returns false when that record was not forgotten here.
   */
  unforgetPeerRecord(originNodeId: string, key: string): boolean {
    const state = this.peerCopyState(originNodeId, key);
    // A copy forgotten since its owner last sent a version is still "held"; only the next
    // version would mark it suppressed.
    const forgotten =
      state === "suppressed" || (state === "held" && this.memoryStore.get(key) === undefined);
    if (!forgotten) return false;
    this.setPeerCopyState(originNodeId, key, null);
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      this.store.run(
        "DELETE FROM sync_applied WHERE namespace = 'memory' AND origin_node_id = ? AND record_key = ?",
        this.nodeKey(originNodeId),
        this.recordKeyOf(key),
      );
    } else {
      this.appliedVersionsInMemory.delete(`${originNodeId}\u0000${key}`);
    }
    return true;
  }

  private peerCopyState(originNodeId: string, key: string): PeerCopyState | null {
    if (this.store.isOpen && this.store.hasTable("sync_peer_copies")) {
      return this.readPeerCopyState(this.nodeKey(originNodeId), this.recordKeyOf(key));
    }
    return this.peerCopiesInMemory.get(`${originNodeId}\u0000${key}`) ?? null;
  }

  private setPeerCopyState(originNodeId: string, key: string, state: PeerCopyState | null): void {
    if (this.store.isOpen && this.store.hasTable("sync_peer_copies")) {
      const nodeKey = this.nodeKey(originNodeId);
      const recordKey = this.recordKeyOf(key);
      if (state === null) {
        this.store.run(
          "DELETE FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
          nodeKey,
          recordKey,
        );
      } else {
        this.store.run(
          "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
          nodeKey,
          recordKey,
          sealMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], {
            originNodeId,
            recordKey: key,
            state,
          }),
        );
      }
      return;
    }
    const mapKey = `${originNodeId}\u0000${key}`;
    if (state === null) this.peerCopiesInMemory.delete(mapKey);
    else this.peerCopiesInMemory.set(mapKey, state);
  }

  /** Adds to `recentRejections`; a record refused again (say each round) keeps one entry. */
  private logRejection(issue: SyncRecordIssue): void {
    const seen = this.recentRejectionsLog.findIndex(
      (r) => r.key === issue.key && r.originNodeId === issue.originNodeId,
    );
    if (seen >= 0) this.recentRejectionsLog.splice(seen, 1);
    this.recentRejectionsLog.push(issue);
    if (this.recentRejectionsLog.length > MAX_REPORTED_ISSUES) this.recentRejectionsLog.shift();
  }

  /** Peer records refused in recent rounds (up to 50), including ones applied by the listener. */
  recentRejections(): readonly SyncRecordIssue[] {
    return this.recentRejectionsLog.map((r) => ({ ...r }));
  }

  private lastAppliedVersion(
    originNodeId: string,
    key: string,
    namespace: SyncAppliedNamespace = "memory",
  ): number | null {
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      return this.readAppliedVersion(namespace, this.nodeKey(originNodeId), this.recordKeyOf(key));
    }
    return this.appliedVersionsInMemory.get(appliedMapKey(namespace, originNodeId, key)) ?? null;
  }

  /** Records the version as handled; the stored version only ever moves forward. */
  private markAppliedVersion(
    originNodeId: string,
    key: string,
    updatedAtMs: number,
    namespace: SyncAppliedNamespace = "memory",
  ): void {
    if (this.store.isOpen && this.store.hasTable("sync_applied")) {
      this.writeAppliedVersion(namespace, originNodeId, this.recordKeyOf(key), key, updatedAtMs);
      return;
    }
    const mapKey = appliedMapKey(namespace, originNodeId, key);
    const prev = this.appliedVersionsInMemory.get(mapKey);
    this.appliedVersionsInMemory.set(
      mapKey,
      prev === undefined ? updatedAtMs : Math.max(prev, updatedAtMs),
    );
  }

  /** Where a peer's episode copy is noted in `sync_peer_copies`, apart from its note keys. */
  private episodeCopyRowKey(key: string): string {
    return this.recordKeyOf(`episode\u0000${key}`);
  }

  /** What this device holds of a peer's episode: held (in which local row) or suppressed. */
  private readEpisodeCopy(
    originNodeId: string,
    key: string,
  ): { state: PeerCopyState; localId: number | null } | null {
    const nodeKey = this.nodeKey(originNodeId);
    const recordKey = this.episodeCopyRowKey(key);
    const row = this.store.one<{ meta: string }>(
      "SELECT meta FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
      nodeKey,
      recordKey,
    );
    if (!row) return null;
    const meta = openMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], row.meta);
    const state = metaText(meta, "state");
    if (state !== "held" && state !== "suppressed") return null;
    const localId = metaNumber(meta, "localEpisodeId");
    return { state, localId: localId !== null && Number.isSafeInteger(localId) ? localId : null };
  }

  private writeEpisodeCopy(
    originNodeId: string,
    key: string,
    copy: { state: PeerCopyState; localId: number | null } | null,
  ): void {
    const nodeKey = this.nodeKey(originNodeId);
    const recordKey = this.episodeCopyRowKey(key);
    if (copy === null) {
      this.store.run(
        "DELETE FROM sync_peer_copies WHERE origin_node_id = ? AND record_key = ?",
        nodeKey,
        recordKey,
      );
      return;
    }
    this.store.run(
      "INSERT OR REPLACE INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, ?, ?)",
      nodeKey,
      recordKey,
      sealMeta(this.rowEnc(), "sync_peer_copies", [nodeKey, recordKey], {
        originNodeId,
        recordKey: key,
        namespace: "episode",
        state: copy.state,
        localEpisodeId: copy.localId,
      }),
    );
  }

  /**
   * Decides and applies one peer episode record (an upsert or a tombstone) under the rules a
   * peer's note is held to: refused when marked untrusted, tainted, local-only or
   * connector-sourced, of a kind that is not shared, over a size cap, suspected poisoning, or
   * excluded here; secrets scrubbed; kept as `peer_synced`. The peer's key never names a local
   * row: its copy is found through `sync_peer_copies`, so a peer reaches only its own copies.
   */
  private applyOneRemoteEpisode(rec: SyncRecord): ApplyOutcome {
    const reject = (reason: string): ApplyOutcome => ({ kind: "rejected", reason, final: true });
    if (!EPISODE_KEY_RE.test(rec.key)) {
      return reject("Episode key is not in the shape episodes travel under.");
    }
    const graph = this.episodicGraph;
    if (!graph || !this.store.isOpen || !this.store.hasTable("sync_peer_copies")) {
      return {
        kind: "rejected",
        reason: "Episodes cannot be kept on this device right now.",
        final: false,
      };
    }
    const origin = { nodeId: rec.originNodeId, key: rec.key };
    const copy = this.readEpisodeCopy(rec.originNodeId, rec.key);
    const status =
      copy?.localId != null ? graph.peerCopyStatus(copy.localId, origin) : ("missing" as const);
    if (status === "edited") return reject(`Kept "${rec.key}": it was changed on this device.`);

    if (rec.deleted) {
      if (status === "copy" && copy?.localId != null) {
        // Taken away because its owner deleted it: a later version from the owner (shared
        // again) may bring it back, since nobody forgot it here.
        graph.deleteEpisode(copy.localId);
        this.writeEpisodeCopy(rec.originNodeId, rec.key, null);
        return { kind: "applied" };
      }
      // Forgotten here (suppressed, or held with its row gone): the mark stays, whatever the
      // owner does with the episode later, so no re-sent version brings it back.
      if (copy?.state === "held") {
        this.writeEpisodeCopy(rec.originNodeId, rec.key, { state: "suppressed", localId: null });
      }
      return { kind: "noop" };
    }

    // The user deleted this device's copy: no later version from its owner brings it back.
    if (copy?.state === "suppressed") return { kind: "noop" };
    if (copy?.state === "held" && status === "missing") {
      this.writeEpisodeCopy(rec.originNodeId, rec.key, { state: "suppressed", localId: null });
      return { kind: "noop" };
    }

    const episode = parsePeerEpisode(rec.value);
    if (typeof episode === "string") return reject(episode);
    const ctx = episode.context;
    const poison = detectMemoryPoisoning(episode.summary, [
      episode.activeApp,
      episode.contextBucket,
      episode.mode,
      ...(ctx?.windowTitle ? [ctx.windowTitle] : []),
      ...(ctx?.fileUri ? [ctx.fileUri] : []),
      ...(ctx?.calendarEvent ? [ctx.calendarEvent] : []),
      ...(ctx?.transcriptExcerpt ? [ctx.transcriptExcerpt] : []),
      ...(ctx?.url ? [ctx.url] : []),
      ...(ctx?.participants ?? []),
    ]);
    if (poison.poisoned) return reject(`Suspected memory poisoning (${poison.category}).`);
    if (this.exclusionPolicy?.isEpisodeExcluded(episode)) {
      return reject("Record matches this device's exclusion rules.");
    }

    if (status === "copy" && copy?.localId != null) {
      if (!graph.replacePeerEpisode(copy.localId, episode, origin)) {
        return { kind: "rejected", reason: "The copy changed meanwhile.", final: false };
      }
      return { kind: "applied" };
    }
    // The copy and the note of where it is are written together: a retry after a failed write
    // must not leave a copy no peer record leads to.
    this.store.together(() => {
      const localId = graph.recordPeerEpisode(episode, origin);
      this.writeEpisodeCopy(rec.originNodeId, rec.key, { state: "held", localId });
    });
    return { kind: "applied" };
  }

  /** Decides and applies one peer memory record (an upsert or a tombstone). */
  private async applyOneRemoteMemory(rec: SyncRecord): Promise<ApplyOutcome> {
    const reject = (reason: string): ApplyOutcome => ({ kind: "rejected", reason, final: true });
    const existing = this.memoryStore.get(rec.key);
    if (
      existing &&
      !(
        existing.provenanceClass === "peer_synced" && existing.syncOriginNodeId === rec.originNodeId
      )
    ) {
      return reject(
        `Peer "${rec.originNodeId}" does not own local memory "${rec.key}"; it can only change records it wrote.`,
      );
    }

    if (rec.deleted) {
      if (existing?.pinned === true) {
        return reject(`Kept "${rec.key}": it is pinned on this device.`);
      }
      if (!existing) {
        // Forgotten here (suppressed, or held with the copy gone): the mark stays, whatever
        // the owner does with the note later, so no re-sent version brings it back. Only the
        // user can lift it (`unforgetPeerRecord`).
        if (this.peerCopyState(rec.originNodeId, rec.key) === "held") {
          this.setPeerCopyState(rec.originNodeId, rec.key, "suppressed");
        }
        return { kind: "noop" };
      }
      const forgotten = await this.memoryStore.forget(rec.key);
      // Taken away because its owner forgot it: a later version from the owner (shared again)
      // may bring it back, since nobody forgot it here.
      this.setPeerCopyState(rec.originNodeId, rec.key, null);
      if (!forgotten) return { kind: "noop" };
      if (this.store.isOpen) {
        this.writeTombstone(rec.key, new Date(rec.updatedAtMs).toISOString(), rec.originNodeId);
      }
      return { kind: "applied" };
    }

    // The user forgot this device's copy: no later version from its owner brings it back.
    const copyState = this.peerCopyState(rec.originNodeId, rec.key);
    if (copyState === "suppressed") return { kind: "noop" };
    if (copyState === "held" && !existing) {
      this.setPeerCopyState(rec.originNodeId, rec.key, "suppressed");
      return { kind: "noop" };
    }

    if (!isRecord(rec.value)) return reject("Record body is not an object.");
    const val = rec.value;
    if (val["id"] !== undefined && val["id"] !== rec.key) {
      return reject(
        `Record id mismatch: body names "${String(val["id"])}" but the signed key is "${rec.key}".`,
      );
    }
    const text = typeof val["text"] === "string" ? val["text"].trim() : "";
    const kindRaw = typeof val["kind"] === "string" ? val["kind"] : "fact";
    const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(kindRaw)
      ? (kindRaw as MemoryKind)
      : "fact";
    if (!text) return reject("Record has no text.");
    const points = Array.isArray(val["points"])
      ? val["points"].filter((p): p is string => typeof p === "string")
      : [];
    const tags = Array.isArray(val["tags"])
      ? val["tags"].filter((t): t is string => typeof t === "string")
      : [];

    const taintReason = detectForbiddenSyncTaint(val);
    if (taintReason || tags.includes("connector")) {
      return reject(
        taintReason ?? "Record is marked untrusted, tainted, local-only, or connector-sourced.",
      );
    }

    const reason = typeof val["reason"] === "string" ? val["reason"] : undefined;
    const sourceExcerpt =
      typeof val["sourceExcerpt"] === "string" ? val["sourceExcerpt"] : undefined;
    const subject = typeof val["subject"] === "string" ? val["subject"] : undefined;
    const field = typeof val["field"] === "string" ? val["field"] : undefined;
    const valueField = typeof val["value"] === "string" ? val["value"] : undefined;

    const poison = detectMemoryPoisoning(text, [
      ...points,
      ...(reason ? [reason] : []),
      ...(sourceExcerpt ? [sourceExcerpt] : []),
      ...(subject ? [subject] : []),
      ...(field ? [field] : []),
      ...(valueField ? [valueField] : []),
    ]);
    if (poison.poisoned) {
      return reject(`Suspected memory poisoning (${poison.category}).`);
    }

    if (
      this.exclusionPolicy?.isMemoryExcluded({
        sourceExcerpt,
        tags,
        text,
        points,
        reason,
        value: valueField,
        subject,
        field,
      })
    ) {
      return reject("Record matches this device's exclusion rules.");
    }

    const nowIso = new Date(rec.updatedAtMs).toISOString();
    // Trust markers in the body (provenanceClass, pinned, source) are the sender's claims and are
    // ignored: an imported copy is always `peer_synced` / `imported`, owned by its sender, unpinned.
    const incomingMemory: Memory = {
      id: rec.key,
      kind,
      text,
      points,
      tags,
      createdAt: typeof val["createdAt"] === "string" ? val["createdAt"] : nowIso,
      updatedAt: typeof val["updatedAt"] === "string" ? val["updatedAt"] : nowIso,
      hits: typeof val["hits"] === "number" && Number.isFinite(val["hits"]) ? val["hits"] : 0,
      source: "imported",
      provenanceClass: "peer_synced",
      syncOriginNodeId: rec.originNodeId,
      ...(reason !== undefined ? { reason } : {}),
      ...(sourceExcerpt !== undefined ? { sourceExcerpt } : {}),
      ...(typeof val["namespace"] === "string" ? { namespace: val["namespace"] } : {}),
      ...(subject !== undefined ? { subject } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(valueField !== undefined ? { value: valueField } : {}),
      validFrom: typeof val["validFrom"] === "string" ? val["validFrom"] : nowIso,
      validUntil: typeof val["validUntil"] === "string" ? val["validUntil"] : null,
      ingestedAt: typeof val["ingestedAt"] === "string" ? val["ingestedAt"] : nowIso,
      invalidatedByEpisodeId:
        typeof val["invalidatedByEpisodeId"] === "number" ? val["invalidatedByEpisodeId"] : null,
    };

    await this.memoryStore.applyExternalRecord(incomingMemory);
    this.setPeerCopyState(rec.originNodeId, rec.key, "held");
    return { kind: "applied" };
  }

  /** Reads sealed synced offline phone turns from `sync_meta` (or RAM fallback when store is closed). */
  listSyncedOfflineTurns(limit = 50): OfflinePhoneTurnRecord[] {
    const cap = Math.max(1, Math.min(MAX_STORED_OFFLINE_TURNS, Math.trunc(limit)));
    const all = this.readOfflineTurnsLedger();
    return all.slice(-cap).reverse();
  }

  private readOfflineTurnsLedger(): OfflinePhoneTurnRecord[] {
    if (this.store.isOpen && this.store.hasTable("sync_meta")) {
      const raw = this.readSyncMeta(OFFLINE_TURNS_META_KEY);
      if (!raw) return [];
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
          (entry): entry is OfflinePhoneTurnRecord =>
            isRecord(entry) &&
            typeof entry["id"] === "string" &&
            typeof entry["said"] === "string" &&
            typeof entry["reply"] === "string" &&
            typeof entry["at"] === "string",
        );
      } catch {
        return [];
      }
    }
    return [...this.offlineTurnsInMemory];
  }

  private writeOfflineTurnsLedger(turns: readonly OfflinePhoneTurnRecord[]): void {
    const trimmed = turns.slice(-MAX_STORED_OFFLINE_TURNS);
    if (this.store.isOpen && this.store.hasTable("sync_meta")) {
      this.writeSyncMeta(OFFLINE_TURNS_META_KEY, JSON.stringify(trimmed));
      return;
    }
    this.offlineTurnsInMemory = [...trimmed];
  }

  /**
   * Idempotently ingests offline conversation turns generated by a paired phone's on-device
   * small model while the PC was unreachable. Screens every turn and extracted memory for
   * secret leakage, exclusion policy, and memory poisoning, deduplicates by `(deviceId, turn.id)`
   * across restarts, and persists transcripts + episodes + `peer_synced` memories.
   */
  async ingestOfflinePhoneTurns(input: {
    deviceId: string;
    deviceName?: string;
    turns: readonly OfflinePhoneTurnInput[];
  }): Promise<OfflineTurnSyncResult> {
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
    const cleanDeviceId =
      input.deviceId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48) || "phone";
    const originNodeId = `phone-${cleanDeviceId}`;
    const deviceName = scrubField(input.deviceName ?? "Phone").trim().slice(0, 60) || "Phone";
    const batch = input.turns.slice(0, MAX_OFFLINE_TURNS_PER_BATCH);

    const ledger = this.readOfflineTurnsLedger();
    let ledgerDirty = false;
    let accepted = 0;
    let duplicates = 0;
    let rejected = 0;
    let memoriesSynced = 0;
    let episodesSynced = 0;
    const issues: SyncRecordIssue[] = [];
    const syncedTurnIds: string[] = [];

    for (const rawTurn of batch) {
      const parsed = OfflinePhoneTurnInputSchema.safeParse(rawTurn);
      if (!parsed.success) {
        rejected += 1;
        const issue: SyncRecordIssue = {
          key: typeof (rawTurn as { id?: unknown })?.id === "string"
            ? String((rawTurn as { id: string }).id).slice(0, 120)
            : "unknown-turn",
          originNodeId,
          reason: parsed.error.issues[0]?.message ?? "Malformed offline turn.",
        };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }

      const turn = parsed.data;
      const turnAtMs = Date.parse(turn.at);
      if (!Number.isFinite(turnAtMs) || Math.abs(turnAtMs) > MAX_DATE_MS) {
        rejected += 1;
        const issue = { key: turn.id, originNodeId, reason: "Offline turn timestamp is invalid." };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }
      if (turnAtMs > Date.now() + MAX_FUTURE_SKEW_MS) {
        rejected += 1;
        const issue = {
          key: turn.id,
          originNodeId,
          reason: "Offline turn timestamp is more than five minutes in the future.",
        };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }

      const alreadySeen =
        this.lastAppliedVersion(originNodeId, turn.id, "offline_turn") !== null ||
        ledger.some((entry) => entry.deviceId === cleanDeviceId && entry.id === turn.id);
      if (alreadySeen) {
        duplicates += 1;
        syncedTurnIds.push(turn.id);
        continue;
      }

      const said = scrubField(turn.said).trim().slice(0, 2000);
      const reply = scrubField(turn.reply).trim().slice(0, 6000);
      const model = turn.model ? scrubField(turn.model).trim().slice(0, 120) : undefined;
      if (!said || !reply) {
        rejected += 1;
        const issue = { key: turn.id, originNodeId, reason: "Offline turn is empty after scrubbing." };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }

      const poison = detectMemoryPoisoning(said, [reply]);
      if (poison.poisoned) {
        rejected += 1;
        const issue = {
          key: turn.id,
          originNodeId,
          reason: `Suspected memory poisoning (${poison.category}).`,
        };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }

      if (
        this.exclusionPolicy?.isMemoryExcluded({
          text: said,
          sourceExcerpt: reply,
          tags: ["mobile-offline"],
        })
      ) {
        rejected += 1;
        const issue = {
          key: turn.id,
          originNodeId,
          reason: "Offline turn matches this device's exclusion rules.",
        };
        pushIssue(issues, issue);
        this.logRejection(issue);
        continue;
      }

      const nowIso = new Date().toISOString();
      const atIso = new Date(turnAtMs).toISOString();
      const record: OfflinePhoneTurnRecord = {
        id: turn.id,
        deviceId: cleanDeviceId,
        deviceName,
        said,
        reply,
        at: atIso,
        syncedAt: nowIso,
        ...(turn.mood ? { mood: turn.mood } : {}),
        ...(model ? { model } : {}),
      };

      // Persist episodic record when EpisodicGraph + HerStore are available.
      const graph = this.episodicGraph;
      if (graph && this.store.isOpen) {
        const epDigest = createHash("sha256")
          .update(`${originNodeId}|${turn.id}`, "utf8")
          .digest("hex")
          .slice(0, 12);
        const epKey = `ep-0-${epDigest}`;
        const summary = `Offline chat (${deviceName}): "${said.slice(0, 120)}" -> "${reply.slice(0, 120)}"`.slice(
          0,
          EPISODE_FIELD_CAPS.summary,
        );
        const excerpt = `User: ${said}\nAstra (${model ?? "on-device"}): ${reply}`.slice(
          0,
          EPISODE_FIELD_CAPS.transcriptExcerpt,
        );
        try {
          this.store.together(() => {
            const localId = graph.recordPeerEpisode(
              {
                at: atIso,
                kind: "contextual_event",
                contextBucket: "mobile:offline-chat",
                activeApp: "pocket-astra",
                mode: model ? `offline:${model.slice(0, 30)}` : "offline",
                summary,
                context: { transcriptExcerpt: excerpt },
              },
              { nodeId: originNodeId, key: epKey },
            );
            this.writeEpisodeCopy(originNodeId, epKey, { state: "held", localId });
          });
          episodesSynced += 1;
        } catch (error) {
          pushIssue(issues, {
            key: `${turn.id}:episode`,
            originNodeId,
            reason: errorMessage(error),
          });
        }
      }

      // Persist any extracted memories attached to the offline turn under peer_synced provenance.
      const turnMemories = turn.memories ?? [];
      for (let i = 0; i < turnMemories.length; i += 1) {
        const memInput = turnMemories[i];
        if (!memInput) continue;
        const memText = scrubField(memInput.text).trim().slice(0, 600);
        if (!memText) continue;
        const memKey =
          memInput.id ??
          `phone-off-${createHash("sha256").update(`${originNodeId}|${turn.id}|${i}|${memText}`).digest("hex").slice(0, 16)}`;
        const memPoison = detectMemoryPoisoning(memText, memInput.tags);
        if (memPoison.poisoned) {
          pushIssue(issues, {
            key: memKey,
            originNodeId,
            reason: `Suspected memory poisoning (${memPoison.category}).`,
          });
          continue;
        }
        const tags = [...new Set([...memInput.tags.map((t) => scrubField(t).trim()).filter(Boolean), "mobile-offline"])];
        if (this.exclusionPolicy?.isMemoryExcluded({ text: memText, tags })) {
          pushIssue(issues, {
            key: memKey,
            originNodeId,
            reason: "Memory matches this device's exclusion rules.",
          });
          continue;
        }
        const existing = this.memoryStore.get(memKey);
        if (
          existing &&
          !(existing.provenanceClass === "peer_synced" && existing.syncOriginNodeId === originNodeId)
        ) {
          pushIssue(issues, {
            key: memKey,
            originNodeId,
            reason: `Offline memory id "${memKey}" collides with a local memory owned by this PC.`,
          });
          continue;
        }
        const incomingMemory: Memory = {
          id: memKey,
          kind: memInput.kind,
          text: memText,
          points: [],
          tags,
          createdAt: atIso,
          updatedAt: atIso,
          hits: 0,
          source: "imported",
          provenanceClass: "peer_synced",
          syncOriginNodeId: originNodeId,
          sourceExcerpt: `Offline phone chat (${deviceName}): ${said.slice(0, 180)}`,
          validFrom: atIso,
          validUntil: null,
          ingestedAt: nowIso,
          invalidatedByEpisodeId: null,
        };
        try {
          await this.memoryStore.applyExternalRecord(incomingMemory);
          this.setPeerCopyState(originNodeId, memKey, "held");
          memoriesSynced += 1;
        } catch (error) {
          pushIssue(issues, {
            key: memKey,
            originNodeId,
            reason: errorMessage(error),
          });
        }
      }

      ledger.push(record);
      ledgerDirty = true;
      this.markAppliedVersion(originNodeId, turn.id, turnAtMs, "offline_turn");
      accepted += 1;
      syncedTurnIds.push(turn.id);
    }

    if (ledgerDirty) {
      this.writeOfflineTurnsLedger(ledger);
    }

    return {
      accepted,
      duplicates,
      rejected,
      memoriesSynced,
      episodesSynced,
      issues,
      syncedTurnIds,
    };
  }
}
