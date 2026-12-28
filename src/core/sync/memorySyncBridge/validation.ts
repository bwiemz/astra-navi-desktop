import { createHash } from "node:crypto";
import { z } from "zod";
import { lazySchema } from "../../../shared/lazySchema.ts";
import {
  COMPANION_ENERGIES,
  COMPANION_MOODS,
  COMPANION_TRUST_TIERS,
  MAX_RECENT_TOPIC_CHARS,
  type CompanionEnergy,
  type CompanionMood,
  type CompanionTrustTier,
} from "../../companionState.ts";
import type {
  EpisodeContext,
  EpisodeKind,
  EpisodeRecord,
  PeerEpisodeFields,
} from "../../episodic.ts";
import type { ExclusionPolicy } from "../../exclusionPolicy.ts";
import { detectMemoryPoisoning, MEMORY_KINDS } from "../../memory.ts";
import { scrubSecretsForSync } from "../../peerSync.ts";
import { withoutSecrets } from "../../secrets.ts";
import { scrubCredentialTokens } from "../../supportBundle.ts";
import type {
  SyncedCompanionState,
  SyncedMissionInboxStatus,
  SyncedMissionInboxSummary,
  SyncedOpenLoop,
  SyncRecordIssue,
} from "./types.ts";

export const PUSHED_MEMORY_IDS_META_KEY = "pushed_memory_ids";
export const PUSHED_EPISODE_KEYS_META_KEY = "pushed_episode_keys";
export const OFFLINE_TURNS_META_KEY = "offline_phone_turns";
export const REVOCATION_RECORDS_META_KEY = "revocation_records";
export const REPLICATED_COMPANION_STATE_META_KEY = "replicated_companion_states";
export const REPLICATED_OPEN_LOOPS_META_KEY = "replicated_open_loops";
export const REPLICATED_MISSION_INBOX_META_KEY = "replicated_mission_inbox";
export const MAX_STORED_OFFLINE_TURNS = 200;
export const MAX_OFFLINE_TURNS_PER_BATCH = 50;
export const MAX_OFFLINE_MEMORIES_PER_TURN = 16;
export const MAX_REPLICATED_CONTINUITY_ENTRIES = 100;
export const CONTINUITY_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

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
export const EPISODE_PUSH_WINDOW = 100;
/**
 * The key an episode travels under: `ep-<row id>-<tag>`, the tag binding it to when the row
 * was written, so a row id given out again names a different episode. `ep-<row id>` is what
 * older versions sent.
 */
export const EPISODE_KEY_RE = /^ep-\d{1,15}(?:-[0-9a-f]{12})?$/;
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
export const EPISODE_FIELD_CAPS = {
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

export const MAX_REPORTED_ISSUES = 50;
/** Peer records dated further ahead than this wait (unapplied) until the clock catches up. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;
/** Largest instant a JS Date can hold; later "timestamps" cannot be real. */
export const MAX_DATE_MS = 8.64e15;

/** Node ids travel in config (`wave2.lanPeers[].id`), so they follow the same shape. */
export const SYNC_NODE_ID_RE = /^[a-zA-Z0-9._-]{2,64}$/;

export const PinnedPeerSchema = lazySchema(() => z.object({
  nodeId: z.string().regex(SYNC_NODE_ID_RE),
  label: z.string().min(1).max(80),
  ed25519PublicKeyPem: z.string().min(1).max(2048),
  x25519PublicKeyPem: z.string().min(1).max(2048),
  pairedAt: z.string().min(1),
}));

export const IdentitySchema = lazySchema(() => z.object({
  nodeId: z.string().min(1),
  rootKeyHex: z.string().regex(/^[0-9a-f]{64}$/i),
  ed25519PublicKeyPem: z.string().min(1),
  ed25519PrivateKeyPem: z.string().min(1),
  x25519PublicKeyPem: z.string().min(1),
  x25519PrivateKeyPem: z.string().min(1),
  createdAt: z.string().min(1),
  pairedPeers: z.array(PinnedPeerSchema).max(24).default([]),
  nodeIdAliases: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
}));

export const OfflineTurnMemoryInputSchema = lazySchema(() => z.object({
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._:-]{2,120}$/)
    .optional(),
  kind: z.enum(MEMORY_KINDS).default("fact"),
  text: z.string().trim().min(1).max(600),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
}));

export const OfflinePhoneTurnInputSchema = lazySchema(() => z.object({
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
}));

/**
 * Digest of a pushed memory body, leaving out the recall counter: a memory only counts as
 * changed (and gets a new, higher version) when what it says changes.
 */
export function pushedDigest(value: unknown): string {
  const body = isRecord(value) ? { ...value, hits: undefined } : value;
  return createHash("sha256")
    .update(JSON.stringify(body) ?? "", "utf8")
    .digest("hex")
    .slice(0, 32);
}

/** Key of `appliedVersionsInMemory` (the stand-in for `sync_applied` while her.db is closed). */
export function appliedMapKey(namespace: string, originNodeId: string, key: string): string {
  return namespace === "memory"
    ? `${originNodeId}\u0000${key}`
    : `${namespace}\u0000${originNodeId}\u0000${key}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function pushIssue(list: SyncRecordIssue[], issue: SyncRecordIssue): void {
  if (list.length < MAX_REPORTED_ISSUES) list.push(issue);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function scrubField(raw: string): string {
  return scrubCredentialTokens(scrubSecretsForSync(withoutSecrets(raw)));
}

/**
 * Returns a rejection reason if `value` carries ANY forbidden sync taint or local-only marker
 * (`localOnly`, `readOutsideText`, `audioTaint`, `visualTaint`, `contextPulseTaint`, etc.).
 */
export function detectForbiddenSyncTaintImpl(value: Record<string, unknown>): string | null {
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

export function parseSyncedCompanionState(
  value: unknown,
  exclusionPolicy?: ExclusionPolicy,
): SyncedCompanionState | string {
  if (!isRecord(value)) return "Companion state body is not an object.";
  const taint = detectForbiddenSyncTaintImpl(value);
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

export function parseSyncedOpenLoop(
  value: unknown,
  expectedKey: string,
  exclusionPolicy?: ExclusionPolicy,
): SyncedOpenLoop | string {
  if (!isRecord(value)) return "Open loop body is not an object.";
  const taint = detectForbiddenSyncTaintImpl(value);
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

export function parseSyncedMissionInboxSummary(
  value: unknown,
  expectedKey: string,
  exclusionPolicy?: ExclusionPolicy,
): SyncedMissionInboxSummary | string {
  if (!isRecord(value)) return "Mission inbox summary body is not an object.";
  const taint = detectForbiddenSyncTaintImpl(value);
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
export function sharedEpisodePayload(ep: EpisodeRecord): Record<string, unknown> {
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
export function parsePeerEpisode(value: unknown): PeerEpisodeFields | string {
  if (!isRecord(value)) return "Record body is not an object.";
  const taint = detectForbiddenSyncTaintImpl(value);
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
export function episodeSyncKeyImpl(ep: Pick<EpisodeRecord, "id" | "at" | "ingestedAt">): string {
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
export function episodeWithheld(
  ep: EpisodeRecord,
  exclusion: ExclusionPolicy | undefined,
): string | null {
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
