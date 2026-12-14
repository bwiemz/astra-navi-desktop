import { createHash } from "node:crypto";
import {
  characterOverrideFromConfig,
  defaultCharacterConfig,
  type CharacterConfig,
} from "./characterLayer.ts";
import type {
  CompanionHighlightEntry,
  CompanionStateData,
  RunningJokeEntry,
} from "./companionState.ts";
import type { EpisodeRecord } from "./episodic.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  type BiTemporalEdge,
  type Memory,
  type OwnerRule,
} from "./memory.ts";
import { sanitizePersonaText } from "./personaCard.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * User-Owned 4-Layer Autobiographical Memory & Persona/Voice Continuity Snapshot
 * (Roadmap H1.4a / §6.4 — Zero "Companion Death").
 *
 * Organizes local-first encrypted companion memory into 4 explicit, inspectable layers:
 * 1. `episodic`         — shared wins, milestones, inside jokes, and contextual episodes
 * 2. `pattern`          — work rhythms, preferences, recurring habits, and procedural skills
 * 3. `semantic`         — grounded facts, user/project profiles, topics, bi-temporal KG edges, owner rules
 * 4. `state_responsive` — transient mood, energy, trust tier, recent topic & rapport style (strictly local / encrypted-peer-only)
 *
 * Pairs every view/export with a SHA-256-verified, user-owned `PersonaVoiceContinuitySnapshot`
 * pinning character identity and voice settings so upgrades or cross-device syncs never silently
 * alter the companion's personality or voice.
 */

export const AUTOBIOGRAPHICAL_MEMORY_SCHEMA = "astra.autobiographical-memory.v1" as const;
export const PERSONA_CONTINUITY_SCHEMA = "astra.persona-continuity.v1" as const;

export const AUTOBIOGRAPHICAL_MEMORY_LAYERS = [
  "episodic",
  "pattern",
  "semantic",
  "state_responsive",
] as const;
export type AutobiographicalMemoryLayer = (typeof AUTOBIOGRAPHICAL_MEMORY_LAYERS)[number];

export interface AutobiographicalRoutineSummary {
  id: string;
  title: string;
  days: number;
  usualTime?: string | null;
}

export interface PersonaVoiceContinuityConfigInput {
  character?: Partial<CharacterConfig> | null;
  voice?: {
    engine?: string;
    voiceDesign?: string;
    speed?: number;
    ttsModelPin?: string;
  } | null;
  language?: string;
  /** Optional rendered system-prompt fingerprint (never stores raw private prompt text). */
  systemPromptText?: string;
  pinned?: boolean;
  capturedAt?: string;
}

export interface PersonaVoiceContinuitySnapshot {
  schema: typeof PERSONA_CONTINUITY_SCHEMA;
  capturedAt: string;
  pinned: boolean;
  persona: {
    displayName: string;
    userAddress: string;
    greetingStyle: string;
    traits: string[];
    speakInThirdPerson: boolean;
    bio: string;
    source: CharacterConfig["source"];
    sourceName: string;
    usesDefaultPersona: boolean;
  };
  voice: {
    engine: string;
    voiceDesign: string;
    speed: number;
    language: string;
    ttsModelPin: string | null;
  };
  promptTemplateHash: string | null;
  snapshotHash: string;
}

export interface PersonaVoiceSnapshotVerification {
  valid: boolean;
  expectedHash: string;
  actualHash: string;
  reason?: string;
}

export interface PersonaVoiceDriftReport {
  drifted: boolean;
  changedFields: string[];
  pinnedHash: string;
  currentHash: string;
}

export interface EpisodicLayerView {
  layer: "episodic";
  description: string;
  memories: Memory[];
  episodes: EpisodeRecord[];
  sharedHighlights: CompanionHighlightEntry[];
  runningJokes: RunningJokeEntry[];
}

export interface PatternLayerView {
  layer: "pattern";
  description: string;
  preferences: Memory[];
  skills: Memory[];
  routines: AutobiographicalRoutineSummary[];
}

export interface SemanticLayerView {
  layer: "semantic";
  description: string;
  facts: Memory[];
  profiles: Memory[];
  projects: Memory[];
  topics: Memory[];
  edges: BiTemporalEdge[];
  ownerRules: OwnerRule[];
}

export interface StateResponsiveLayerView {
  layer: "state_responsive";
  description: string;
  localOnly: true;
  cloudEgressBlocked: true;
  transient: true;
  state: {
    mood: CompanionStateData["mood"];
    energy: CompanionStateData["energy"];
    trustTier: CompanionStateData["trustTier"];
    recentTopic: string | null;
    rapportStyle: string | null;
    cleanTurnCount: number;
    updatedAt: string;
  } | null;
}

export interface AutobiographicalMemoryView {
  schema: typeof AUTOBIOGRAPHICAL_MEMORY_SCHEMA;
  generatedAt: string;
  syncPolicy: {
    localFirst: true;
    encryptedPeerOnly: true;
    cloudEgressBlocked: true;
  };
  counts: Record<AutobiographicalMemoryLayer, number> & { total: number };
  layers: {
    episodic: EpisodicLayerView;
    pattern: PatternLayerView;
    semantic: SemanticLayerView;
    state_responsive: StateResponsiveLayerView;
  };
  personaVoiceSnapshot: PersonaVoiceContinuitySnapshot | null;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalPayloadForHash(
  snapshot: Omit<PersonaVoiceContinuitySnapshot, "snapshotHash" | "capturedAt" | "pinned">,
): string {
  return JSON.stringify({
    schema: snapshot.schema,
    persona: {
      displayName: snapshot.persona.displayName,
      userAddress: snapshot.persona.userAddress,
      greetingStyle: snapshot.persona.greetingStyle,
      traits: [...snapshot.persona.traits],
      speakInThirdPerson: snapshot.persona.speakInThirdPerson,
      bio: snapshot.persona.bio,
      source: snapshot.persona.source,
      sourceName: snapshot.persona.sourceName,
      usesDefaultPersona: snapshot.persona.usesDefaultPersona,
    },
    voice: {
      engine: snapshot.voice.engine,
      voiceDesign: snapshot.voice.voiceDesign,
      speed: snapshot.voice.speed,
      language: snapshot.voice.language,
      ttsModelPin: snapshot.voice.ttsModelPin,
    },
    promptTemplateHash: snapshot.promptTemplateHash,
  });
}

/**
 * Classifies a `Memory` record into its autobiographical layer (`episodic`, `pattern`, or `semantic`).
 * `state_responsive` is reserved exclusively for transient affective `CompanionStateData`.
 */
export function classifyMemoryAutobiographicalLayer(
  memory: Pick<Memory, "kind">,
): Exclude<AutobiographicalMemoryLayer, "state_responsive"> {
  if (memory.kind === "episode") return "episodic";
  if (memory.kind === "preference" || memory.kind === "skill") return "pattern";
  return "semantic";
}

/**
 * Captures a user-owned, SHA-256-hashed persona + voice continuity snapshot so companion
 * identity and voice settings stay pinned across updates and encrypted PC/phone/watch syncs.
 */
export function capturePersonaVoiceSnapshot(
  input: PersonaVoiceContinuityConfigInput = {},
): PersonaVoiceContinuitySnapshot {
  const def = defaultCharacterConfig();
  const mergedChar: CharacterConfig = {
    userAddress:
      input.character?.userAddress !== undefined
        ? sanitizePersonaText(withoutSecrets(input.character.userAddress), 40)
        : def.userAddress,
    displayName:
      input.character?.displayName !== undefined
        ? sanitizePersonaText(withoutSecrets(input.character.displayName), 48) || def.displayName
        : def.displayName,
    greetingStyle:
      input.character?.greetingStyle !== undefined
        ? sanitizePersonaText(withoutSecrets(input.character.greetingStyle), 120)
        : def.greetingStyle,
    traits: Array.isArray(input.character?.traits)
      ? input.character.traits
          .map((t) => sanitizePersonaText(withoutSecrets(String(t)), 80))
          .filter(Boolean)
          .slice(0, 12)
      : [...def.traits],
    speakInThirdPerson:
      typeof input.character?.speakInThirdPerson === "boolean"
        ? input.character.speakInThirdPerson
        : def.speakInThirdPerson,
    bio:
      input.character?.bio !== undefined
        ? sanitizePersonaText(withoutSecrets(input.character.bio), 400)
        : def.bio,
    source: input.character?.source ?? def.source,
    sourceName:
      input.character?.sourceName !== undefined
        ? sanitizePersonaText(withoutSecrets(input.character.sourceName), 80)
        : def.sourceName,
    untrusted: input.character?.untrusted === true,
  };

  const usesDefaultPersona = characterOverrideFromConfig(mergedChar) === undefined;
  const speedRaw = input.voice?.speed;
  const speed =
    typeof speedRaw === "number" && Number.isFinite(speedRaw)
      ? Math.round(Math.max(0.5, Math.min(2.0, speedRaw)) * 100) / 100
      : 1;

  const base: Omit<PersonaVoiceContinuitySnapshot, "snapshotHash" | "capturedAt" | "pinned"> = {
    schema: PERSONA_CONTINUITY_SCHEMA,
    persona: {
      userAddress: mergedChar.userAddress,
      displayName: mergedChar.displayName,
      greetingStyle: mergedChar.greetingStyle,
      traits: mergedChar.traits,
      speakInThirdPerson: mergedChar.speakInThirdPerson,
      bio: mergedChar.bio,
      source: mergedChar.source,
      sourceName: mergedChar.sourceName,
      usesDefaultPersona,
    },
    voice: {
      engine: sanitizePersonaText(withoutSecrets(input.voice?.engine ?? "light"), 40) || "light",
      voiceDesign:
        sanitizePersonaText(withoutSecrets(input.voice?.voiceDesign ?? "default"), 64) || "default",
      speed,
      language: sanitizePersonaText(withoutSecrets(input.language ?? "en"), 12) || "en",
      ttsModelPin: input.voice?.ttsModelPin?.trim()
        ? sanitizePersonaText(withoutSecrets(input.voice.ttsModelPin), 120)
        : null,
    },
    promptTemplateHash:
      typeof input.systemPromptText === "string" && input.systemPromptText.length > 0
        ? sha256Hex(input.systemPromptText)
        : null,
  };

  return {
    ...base,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    pinned: input.pinned !== false,
    snapshotHash: sha256Hex(canonicalPayloadForHash(base)),
  };
}

function isValidSnapshotShape(candidate: unknown): candidate is PersonaVoiceContinuitySnapshot {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const obj = candidate as Record<string, unknown>;
  if (typeof obj["schema"] !== "string" || typeof obj["snapshotHash"] !== "string") return false;
  const persona = obj["persona"];
  if (!persona || typeof persona !== "object" || Array.isArray(persona)) return false;
  const p = persona as Record<string, unknown>;
  if (
    typeof p["displayName"] !== "string" ||
    typeof p["userAddress"] !== "string" ||
    typeof p["greetingStyle"] !== "string" ||
    !Array.isArray(p["traits"]) ||
    !p["traits"].every((t) => typeof t === "string") ||
    typeof p["speakInThirdPerson"] !== "boolean" ||
    typeof p["bio"] !== "string" ||
    typeof p["source"] !== "string" ||
    typeof p["sourceName"] !== "string" ||
    typeof p["usesDefaultPersona"] !== "boolean"
  ) {
    return false;
  }
  const voice = obj["voice"];
  if (!voice || typeof voice !== "object" || Array.isArray(voice)) return false;
  const v = voice as Record<string, unknown>;
  if (
    typeof v["engine"] !== "string" ||
    typeof v["voiceDesign"] !== "string" ||
    typeof v["speed"] !== "number" ||
    !Number.isFinite(v["speed"]) ||
    typeof v["language"] !== "string" ||
    (v["ttsModelPin"] !== null && typeof v["ttsModelPin"] !== "string")
  ) {
    return false;
  }
  if (obj["promptTemplateHash"] !== null && typeof obj["promptTemplateHash"] !== "string") {
    return false;
  }
  return true;
}

/** Verifies integrity of a serialized `PersonaVoiceContinuitySnapshot` against its `snapshotHash`. */
export function verifyPersonaVoiceSnapshot(
  snapshot: PersonaVoiceContinuitySnapshot,
): PersonaVoiceSnapshotVerification {
  if (!isValidSnapshotShape(snapshot)) {
    const rawHash =
      snapshot &&
      typeof snapshot === "object" &&
      typeof (snapshot as unknown as Record<string, unknown>)["snapshotHash"] === "string"
        ? String((snapshot as unknown as Record<string, unknown>)["snapshotHash"])
        : "";
    return {
      valid: false,
      expectedHash: "",
      actualHash: rawHash,
      reason: "Malformed persona/voice continuity snapshot (missing or invalid required fields).",
    };
  }
  const recomputed = sha256Hex(
    canonicalPayloadForHash({
      schema: snapshot.schema,
      persona: snapshot.persona,
      voice: snapshot.voice,
      promptTemplateHash: snapshot.promptTemplateHash,
    }),
  );
  if (snapshot.schema !== PERSONA_CONTINUITY_SCHEMA) {
    return {
      valid: false,
      expectedHash: recomputed,
      actualHash: snapshot.snapshotHash,
      reason: `Unsupported persona continuity schema "${String(snapshot.schema)}".`,
    };
  }
  const valid = recomputed === snapshot.snapshotHash;
  return {
    valid,
    expectedHash: recomputed,
    actualHash: snapshot.snapshotHash,
    ...(valid ? {} : { reason: "Persona/voice continuity snapshot hash mismatch (tampered or modified)." }),
  };
}

/** Compares a pinned persona/voice snapshot against the current live configuration to detect silent drift. */
export function diffPersonaVoiceSnapshots(
  pinned: PersonaVoiceContinuitySnapshot,
  current: PersonaVoiceContinuitySnapshot,
): PersonaVoiceDriftReport {
  if (!isValidSnapshotShape(pinned) || !isValidSnapshotShape(current)) {
    return {
      drifted: true,
      changedFields: ["snapshot.malformed"],
      pinnedHash:
        pinned && typeof pinned === "object" && typeof (pinned as unknown as Record<string, unknown>)["snapshotHash"] === "string"
          ? String((pinned as unknown as Record<string, unknown>)["snapshotHash"])
          : "",
      currentHash:
        current && typeof current === "object" && typeof (current as unknown as Record<string, unknown>)["snapshotHash"] === "string"
          ? String((current as unknown as Record<string, unknown>)["snapshotHash"])
          : "",
    };
  }
  const changedFields: string[] = [];
  const personaKeys: (keyof PersonaVoiceContinuitySnapshot["persona"])[] = [
    "displayName",
    "userAddress",
    "greetingStyle",
    "traits",
    "speakInThirdPerson",
    "bio",
    "source",
    "sourceName",
    "usesDefaultPersona",
  ];
  for (const key of personaKeys) {
    if (JSON.stringify(pinned.persona[key]) !== JSON.stringify(current.persona[key])) {
      changedFields.push(`persona.${key}`);
    }
  }
  const voiceKeys: (keyof PersonaVoiceContinuitySnapshot["voice"])[] = [
    "engine",
    "voiceDesign",
    "speed",
    "language",
    "ttsModelPin",
  ];
  for (const key of voiceKeys) {
    if (pinned.voice[key] !== current.voice[key]) {
      changedFields.push(`voice.${key}`);
    }
  }
  if (
    pinned.promptTemplateHash !== null &&
    current.promptTemplateHash !== null &&
    pinned.promptTemplateHash !== current.promptTemplateHash
  ) {
    changedFields.push("promptTemplateHash");
  }

  return {
    drifted: changedFields.length > 0,
    changedFields,
    pinnedHash: pinned.snapshotHash,
    currentHash: current.snapshotHash,
  };
}

export interface BuildAutobiographicalMemoryViewInput {
  memories: readonly Memory[];
  episodes?: readonly EpisodeRecord[];
  edges?: readonly BiTemporalEdge[];
  ownerRules?: readonly OwnerRule[];
  routines?: readonly AutobiographicalRoutineSummary[];
  companionState?: CompanionStateData | null;
  personaVoiceSnapshot?: PersonaVoiceContinuitySnapshot | null;
  generatedAt?: string;
}

/**
 * Organizes already-filtered, secret-scrubbed memory stores into the 4 inspectable user-owned
 * autobiographical layers (*Episodic*, *Pattern*, *Semantic*, *State-Responsive*) with pinned
 * persona/voice continuity metadata.
 */
export function buildAutobiographicalMemoryView(
  input: BuildAutobiographicalMemoryViewInput,
): AutobiographicalMemoryView {
  const episodicMemories: Memory[] = [];
  const preferences: Memory[] = [];
  const skills: Memory[] = [];
  const facts: Memory[] = [];
  const profiles: Memory[] = [];
  const projects: Memory[] = [];
  const topics: Memory[] = [];

  for (const mem of input.memories) {
    const layer = classifyMemoryAutobiographicalLayer(mem);
    if (layer === "episodic") {
      episodicMemories.push(mem);
    } else if (layer === "pattern") {
      if (mem.kind === "preference") preferences.push(mem);
      else skills.push(mem);
    } else {
      if (mem.kind === "profile") profiles.push(mem);
      else if (mem.kind === "project") projects.push(mem);
      else if (mem.kind === "topic") topics.push(mem);
      else facts.push(mem);
    }
  }

  const episodes = [...(input.episodes ?? [])];
  const edges = [...(input.edges ?? [])];
  const ownerRules = [...(input.ownerRules ?? [])];
  const routines = (input.routines ?? []).map((r) => ({
    ...r,
    title: withoutSecrets(r.title),
  }));

  const sharedHighlights: CompanionHighlightEntry[] = (
    input.companionState?.recentHighlights ?? []
  ).map((h) => ({
    ...h,
    summary: withoutSecrets(h.summary),
  }));
  const runningJokes: RunningJokeEntry[] = (input.companionState?.runningJokes ?? []).map((j) => ({
    ...j,
    label: withoutSecrets(j.label),
  }));

  const stateView = input.companionState
    ? {
        mood: input.companionState.mood,
        energy: input.companionState.energy,
        trustTier: input.companionState.trustTier,
        recentTopic: input.companionState.recentTopic
          ? withoutSecrets(input.companionState.recentTopic)
          : null,
        rapportStyle: input.companionState.rapportStyle
          ? withoutSecrets(input.companionState.rapportStyle)
          : null,
        cleanTurnCount: input.companionState.cleanTurnCount,
        updatedAt: input.companionState.updatedAt,
      }
    : null;

  const episodicCount =
    episodicMemories.length + episodes.length + sharedHighlights.length + runningJokes.length;
  const patternCount = preferences.length + skills.length + routines.length;
  const semanticCount =
    facts.length + profiles.length + projects.length + topics.length + edges.length + ownerRules.length;
  const stateResponsiveCount = stateView ? 1 : 0;

  return {
    schema: AUTOBIOGRAPHICAL_MEMORY_SCHEMA,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    syncPolicy: {
      localFirst: true,
      encryptedPeerOnly: true,
      cloudEgressBlocked: true,
    },
    counts: {
      episodic: episodicCount,
      pattern: patternCount,
      semantic: semanticCount,
      state_responsive: stateResponsiveCount,
      total: episodicCount + patternCount + semanticCount + stateResponsiveCount,
    },
    layers: {
      episodic: {
        layer: "episodic",
        description: "Shared wins, milestones, inside jokes, and contextual episodes.",
        memories: episodicMemories,
        episodes,
        sharedHighlights,
        runningJokes,
      },
      pattern: {
        layer: "pattern",
        description: "Work rhythms, preferences, recurring routines, and learned workflows.",
        preferences,
        skills,
        routines,
      },
      semantic: {
        layer: "semantic",
        description: "Grounded facts, profiles, projects, topics, bi-temporal edges, and owner rules.",
        facts,
        profiles,
        projects,
        topics,
        edges,
        ownerRules,
      },
      state_responsive: {
        layer: "state_responsive",
        description: "Transient affective mood, energy, trust tier, and rapport state (local/encrypted-peer only).",
        localOnly: true,
        cloudEgressBlocked: true,
        transient: true,
        state: stateView,
      },
    },
    personaVoiceSnapshot: input.personaVoiceSnapshot ?? null,
  };
}

/** Renders a clean human-readable Markdown export of the 4 autobiographical layers + pinned persona snapshot. */
export function renderAutobiographicalMarkdown(view: AutobiographicalMemoryView): string {
  const lines: string[] = [
    "# Autobiographical Memory Export (4-Layer Companion Continuity)",
    "",
    `- Schema: \`${view.schema}\``,
    `- Generated: ${view.generatedAt}`,
    `- Privacy: local-first, encrypted-peer-only, cloud egress blocked`,
    "",
  ];

  if (view.personaVoiceSnapshot) {
    const p = view.personaVoiceSnapshot.persona;
    const v = view.personaVoiceSnapshot.voice;
    lines.push("## Pinned Persona & Voice Continuity Snapshot", "");
    lines.push(`- Companion: ${p.displayName} (addresses user as "${p.userAddress}")`);
    lines.push(`- Default Persona: ${p.usesDefaultPersona ? "yes" : "custom"}`);
    lines.push(`- Voice: engine=${v.engine}, design=${v.voiceDesign}, speed=${v.speed}, lang=${v.language}`);
    lines.push(`- Snapshot SHA-256: \`${view.personaVoiceSnapshot.snapshotHash}\``);
    lines.push("");
  }

  lines.push(`## 1. Episodic Layer (${view.counts.episodic})`, "");
  for (const h of view.layers.episodic.sharedHighlights) {
    lines.push(`- [${h.kind}] ${h.summary} (${h.recordedAt})`);
  }
  for (const j of view.layers.episodic.runningJokes) {
    lines.push(`- [inside-joke] ${j.label}`);
  }
  for (const m of view.layers.episodic.memories.filter((item) => isActiveMemory(item))) {
    lines.push(`- (${inferProvenanceClass(m)}) ${m.text}`);
  }
  for (const ep of view.layers.episodic.episodes) {
    lines.push(`- [${ep.at}] (${ep.activeApp}) ${ep.summary}`);
  }
  lines.push("");

  lines.push(`## 2. Pattern Layer (${view.counts.pattern})`, "");
  for (const r of view.layers.pattern.routines) {
    lines.push(`- [routine] ${r.title} (${r.days} days${r.usualTime ? `, ~${r.usualTime}` : ""})`);
  }
  for (const m of [...view.layers.pattern.preferences, ...view.layers.pattern.skills].filter((item) =>
    isActiveMemory(item),
  )) {
    lines.push(`- [${m.kind}] ${m.text}`);
  }
  lines.push("");

  lines.push(`## 3. Semantic Layer (${view.counts.semantic})`, "");
  for (const m of [
    ...view.layers.semantic.profiles,
    ...view.layers.semantic.projects,
    ...view.layers.semantic.facts,
    ...view.layers.semantic.topics,
  ].filter((item) => isActiveMemory(item))) {
    lines.push(`- [${m.kind}] ${m.text}`);
  }
  for (const rule of view.layers.semantic.ownerRules) {
    lines.push(`- [owner-rule] ${rule.text}`);
  }
  lines.push("");

  lines.push(`## 4. State-Responsive Layer (${view.counts.state_responsive})`, "");
  if (view.layers.state_responsive.state) {
    const st = view.layers.state_responsive.state;
    lines.push(`- Mood: ${st.mood} | Energy: ${st.energy} | Trust tier: ${st.trustTier}`);
    if (st.recentTopic) lines.push(`- Recent topic: ${st.recentTopic}`);
    if (st.rapportStyle) lines.push(`- Rapport style: ${st.rapportStyle}`);
  } else {
    lines.push("- (no active transient state)");
  }
  lines.push("");

  return lines.join("\n");
}
