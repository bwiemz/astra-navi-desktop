import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpistemicDecisionRecord } from "./epistemicPolicySeam.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Real Owner Interruption & Reaction Telemetry Logger (`Phase v5.0`, feeding `v5.3` controller).
 *
 * Privacy Invariants:
 * 1. Persisted strictly encrypted at rest in `interruption-log.enc` via `EncryptedStore` /
 *    `SealedDocument` (ZERO plaintext writes in `dataDir`, ZERO writes on silent cold boot).
 * 2. Stores ONLY closed-enum categories (`triggerCategory`, `foregroundAppCategory`,
 *    `attentionState`, `decision`, `userReaction`) + scalar metrics (`reactionLatencyMs`,
 *    `netUtilityEstimate`, EFE scalars). NEVER stores raw window titles, screen text,
 *    message contents, or file paths!
 * 3. Exports PII-scrubbed JSONL (`exportJsonl()`) validated strictly against the closed schema.
 */

/** Sealed local owner interruption & reaction log filename stored inside `dataDir`. */
export const INTERRUPTION_LOG_SEALED_FILE = "interruption-log.enc" as const;

/** Default bounded window (5 min) within which unattributed reactions attach to a pending surfaced interruption. */
export const DEFAULT_REACTION_WINDOW_MS = 300_000 as const;

const SURFACED_INTERRUPTION_DECISIONS: ReadonlySet<InterruptionDecision> = new Set([
  "deliver_desktop",
  "overlay_non_intrusive",
  "route_mobile",
]);

const MAX_INTERRUPTION_EVENTS = 2_000;

export type InterruptionTriggerCategory =
  | "build_result"
  | "agenda"
  | "reminder"
  | "routine"
  | "mission"
  | "voice_alert"
  | "system_notice"
  | "proactive_checkin"
  | "other";

export type ForegroundAppCategory =
  | "ide_editor"
  | "browser"
  | "game"
  | "meeting_call"
  | "terminal"
  | "media_creative"
  | "office_docs"
  | "chat_social"
  | "system_idle"
  | "other";

export type InterruptionDecision =
  | "deliver_desktop"
  | "overlay_non_intrusive"
  | "route_mobile"
  | "queue_digest"
  | "suppress_quieted"
  | "efe_deferred";

export type InterruptionUserReaction =
  | "engaged"
  | "dismissed"
  | "silenced"
  | "cancelled"
  | "ignored"
  | "pending";

export type InterruptionAttentionState =
  | "deep_focus"
  | "gaming"
  | "conversational"
  | "idle_at_desk"
  | "away_from_desk";

const InterruptionEventRecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  triggerCategory: z.enum([
    "build_result",
    "agenda",
    "reminder",
    "routine",
    "mission",
    "voice_alert",
    "system_notice",
    "proactive_checkin",
    "other",
  ]),
  foregroundAppCategory: z.enum([
    "ide_editor",
    "browser",
    "game",
    "meeting_call",
    "terminal",
    "media_creative",
    "office_docs",
    "chat_social",
    "system_idle",
    "other",
  ]),
  gameModeActive: z.boolean(),
  attentionState: z.enum([
    "deep_focus",
    "gaming",
    "conversational",
    "idle_at_desk",
    "away_from_desk",
  ]),
  decision: z.enum([
    "deliver_desktop",
    "overlay_non_intrusive",
    "route_mobile",
    "queue_digest",
    "suppress_quieted",
    "efe_deferred",
  ]),
  suppressedReason: z
    .enum([
      "quieted_category",
      "category_backoff",
      "hourly_budget",
      "attention_state",
      "stale_result",
      "efe_deferred",
    ])
    .optional(),
  epistemicDecisionId: z.string().max(64).optional(),
  expectedFreeEnergy: z.number().finite().optional(),
  pragmaticRisk: z.number().finite().optional(),
  epistemicValue: z.number().finite().optional(),
  userReaction: z.enum(["engaged", "dismissed", "silenced", "cancelled", "ignored", "pending"]),
  reactionLatencyMs: z.number().int().min(0).nullable(),
  netUtilityEstimate: z.number().finite(),
});

export type InterruptionEventRecord = z.infer<typeof InterruptionEventRecordSchema>;

const InterruptionLogFileSchema = z.object({
  schemaVersion: z.literal(1),
  events: z.array(InterruptionEventRecordSchema).max(MAX_INTERRUPTION_EVENTS),
  updatedAt: z.string().min(1).max(64),
});

export type InterruptionLogFileState = z.infer<typeof InterruptionLogFileSchema>;

export interface InterruptionTelemetrySummary {
  totalEvents: number;
  byDecision: Record<InterruptionDecision, number>;
  byReaction: Record<InterruptionUserReaction, number>;
  gameModeEvents: number;
  gameModeDesktopInterruptions: number;
  meanNetUtility: number;
  meanReactionLatencyMs: number | null;
  lastEventAt: string | null;
}

const IDE_RE =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|nvim|vim|emacs|sublime|cursor|xcode|android studio|visual studio|unreal)/i;
const TERMINAL_RE =
  /(?:alacritty|kitty|wezterm|konsole|gnome-terminal|terminal|iterm|foot|xterm|powershell|wt\.exe|cmd\.exe|tmux)/i;
const BROWSER_RE = /(?:firefox|chrome|chromium|brave|edge|safari|vivaldi|opera|arc|librewolf|zen)/i;
const MEETING_RE = /(?:zoom|teams|meet|webex|jitsi|skype|facetime)/i;
const CHAT_RE = /(?:discord|vesktop|slack|telegram|signal|element|whatsapp|irc)/i;
const MEDIA_CREATIVE_RE =
  /(?:blender|kdenlive|krita|gimp|inkscape|davinci|premiere|photoshop|obs|vlc|mpv|spotify|audacity|godot|unity)/i;
const OFFICE_RE = /(?:obsidian|notion|libreoffice|word|excel|powerpoint|pages|numbers|keynote|latex|acrobat|pdf)/i;
const GAME_RE = /(?:steam|eldenring|cyberpunk|valorant|counter-strike|cs2|dota|minecraft|factorio|wuthering|genshin|lutris|heroic|wine|proton)/i;

/**
 * Classifies a raw foreground app or window identifier into a strictly closed, PII-free
 * category enum. Raw window titles and screen contents are discarded immediately.
 */
export function classifyForegroundAppCategory(
  rawAppName?: string | null,
  signals?: { gameActive?: boolean; inMeeting?: boolean; fullscreenEditor?: boolean },
): ForegroundAppCategory {
  if (signals?.gameActive === true) return "game";
  if (signals?.inMeeting === true) return "meeting_call";
  if (signals?.fullscreenEditor === true) return "ide_editor";

  const clean = (rawAppName ?? "").trim();
  if (!clean) return "system_idle";
  if (GAME_RE.test(clean)) return "game";
  if (MEETING_RE.test(clean)) return "meeting_call";
  if (IDE_RE.test(clean)) return "ide_editor";
  if (TERMINAL_RE.test(clean)) return "terminal";
  if (BROWSER_RE.test(clean)) return "browser";
  if (MEDIA_CREATIVE_RE.test(clean)) return "media_creative";
  if (OFFICE_RE.test(clean)) return "office_docs";
  if (CHAT_RE.test(clean)) return "chat_social";
  return "other";
}

/** Classifies a proactive notification kind/category into a closed enum (no raw text). */
export function classifyTriggerCategory(raw?: string | null): InterruptionTriggerCategory {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return "other";
  if (/build|compile|ci|test|watch/.test(clean)) return "build_result";
  if (/agenda|calendar|meeting|event/.test(clean)) return "agenda";
  if (/remind|timer|alarm/.test(clean)) return "reminder";
  if (/routine|habit|ritual/.test(clean)) return "routine";
  if (/mission|task|job|queue/.test(clean)) return "mission";
  if (/voice|speak|call|audio/.test(clean)) return "voice_alert";
  if (/system|update|battery|disk|gpu|health/.test(clean)) return "system_notice";
  if (/checkin|check-in|proactive|nudge|digest/.test(clean)) return "proactive_checkin";
  return "other";
}

/**
 * Computes a deterministic net-utility estimate in `[-1.5, 1.5]` combining the routing
 * decision, owner reaction, reaction latency, and focus/game context.
 */
export function computeInterruptionNetUtility(input: {
  decision: InterruptionDecision;
  userReaction: InterruptionUserReaction;
  reactionLatencyMs: number | null;
  gameModeActive: boolean;
  attentionState: InterruptionAttentionState;
}): number {
  const highCostContext =
    input.gameModeActive || input.attentionState === "gaming" || input.attentionState === "deep_focus";

  if (input.userReaction === "pending") {
    if (
      highCostContext &&
      (input.decision === "queue_digest" ||
        input.decision === "suppress_quieted" ||
        input.decision === "efe_deferred")
    ) {
      return 0.2;
    }
    return 0;
  }

  let base: number;
  switch (input.userReaction) {
    case "engaged":
      base = input.reactionLatencyMs !== null && input.reactionLatencyMs <= 10_000 ? 1.0 : 0.85;
      break;
    case "ignored":
      base = highCostContext ? -0.25 : -0.15;
      break;
    case "dismissed":
      base = input.reactionLatencyMs !== null && input.reactionLatencyMs <= 3_000 ? -0.8 : -0.6;
      if (highCostContext) base -= 0.2;
      break;
    case "silenced":
      base = highCostContext ? -1.05 : -0.85;
      break;
    case "cancelled":
      base = highCostContext ? -1.2 : -1.0;
      break;
  }

  return Number(Math.max(-1.5, Math.min(1.5, base)).toFixed(4));
}

export interface LogInterruptionInput {
  triggerKind?: string | null;
  triggerCategory?: InterruptionTriggerCategory;
  foregroundApp?: string | null;
  foregroundAppCategory?: ForegroundAppCategory;
  gameModeActive: boolean;
  attentionState: InterruptionAttentionState;
  decision: InterruptionDecision;
  suppressedReason?: InterruptionEventRecord["suppressedReason"];
  epistemicDecision?: EpistemicDecisionRecord;
  userReaction?: InterruptionUserReaction;
  reactionLatencyMs?: number | null;
  nowMs?: number;
}

/**
 * Encrypted local owner interruption & reaction telemetry store (`interruption-log.enc`).
 */
export class InterruptionTelemetryStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;
  private state: InterruptionLogFileState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: { encryptedStore: EncryptedStore; nowMs?: () => number }) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "interruption-log.json"),
      this.enc,
      INTERRUPTION_LOG_SEALED_FILE,
    );
  }

  private emptyState(): InterruptionLogFileState {
    return {
      schemaVersion: 1,
      events: [],
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async loadInternal(): Promise<InterruptionLogFileState> {
    if (this.state) {
      return {
        ...this.state,
        events: this.state.events.map((e) => ({ ...e })),
      };
    }
    try {
      const raw = await this.enc.readEncrypted(INTERRUPTION_LOG_SEALED_FILE);
      const parsed = InterruptionLogFileSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        throw new Error(
          `Invalid schema in ${INTERRUPTION_LOG_SEALED_FILE}: ${parsed.error.message}`,
        );
      }
      this.state = parsed.data;
      return {
        ...this.state,
        events: this.state.events.map((e) => ({ ...e })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.emptyState();
        return { ...this.state, events: [] };
      }
      throw new Error(
        `Failed to unseal ${INTERRUPTION_LOG_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  async load(): Promise<InterruptionLogFileState> {
    return this.runSerialized(() => this.loadInternal());
  }

  private async persistInternal(next: InterruptionLogFileState): Promise<void> {
    const validated = InterruptionLogFileSchema.parse({
      ...next,
      updatedAt: new Date(this.nowMs()).toISOString(),
    });
    this.state = validated;
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }

  /** Records a proactive interruption decision strictly stripped of window titles / raw text. */
  recordInterruption(input: LogInterruptionInput): Promise<InterruptionEventRecord> {
    const capturedNow = input.nowMs ?? this.nowMs();
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const now = capturedNow;
      const triggerCategory =
        input.triggerCategory ?? classifyTriggerCategory(input.triggerKind);
      const foregroundAppCategory =
        input.foregroundAppCategory ??
        classifyForegroundAppCategory(input.foregroundApp, {
          gameActive: input.gameModeActive || input.attentionState === "gaming",
        });
      const userReaction: InterruptionUserReaction = input.userReaction ?? "pending";
      const reactionLatencyMs =
        typeof input.reactionLatencyMs === "number" && Number.isFinite(input.reactionLatencyMs)
          ? Math.max(0, Math.round(input.reactionLatencyMs))
          : null;

      const record: InterruptionEventRecord = {
        schemaVersion: 1,
        id: `int-${randomUUID().slice(0, 12)}`,
        at: new Date(now).toISOString(),
        triggerCategory,
        foregroundAppCategory,
        gameModeActive: input.gameModeActive,
        attentionState: input.attentionState,
        decision: input.decision,
        ...(input.suppressedReason ? { suppressedReason: input.suppressedReason } : {}),
        ...(input.epistemicDecision
          ? {
              epistemicDecisionId: input.epistemicDecision.id,
              expectedFreeEnergy: input.epistemicDecision.expectedFreeEnergy,
              pragmaticRisk: input.epistemicDecision.pragmaticRisk,
              epistemicValue: input.epistemicDecision.epistemicValue,
            }
          : {}),
        userReaction,
        reactionLatencyMs,
        netUtilityEstimate: computeInterruptionNetUtility({
          decision: input.decision,
          userReaction,
          reactionLatencyMs,
          gameModeActive: input.gameModeActive,
          attentionState: input.attentionState,
        }),
      };

      state.events.push(record);
      if (state.events.length > MAX_INTERRUPTION_EVENTS) {
        state.events.splice(0, state.events.length - MAX_INTERRUPTION_EVENTS);
      }
      await this.persistInternal(state);
      return { ...record };
    });
  }

  /**
   * Attaches a real owner reaction (`engaged | dismissed | silenced | cancelled | ignored`)
   * to a specific event ID or (when `eventId` is omitted) ONLY to the most recent `pending`
   * actually-surfaced interruption (`deliver_desktop`, `overlay_non_intrusive`, `route_mobile`)
   * within `maxWindowMs` (default 5 min). Never overwrites already-resolved events and never
   * tags unseen deferred/suppressed events.
   */
  recordReaction(input: {
    eventId?: string;
    triggerCategory?: InterruptionTriggerCategory;
    reaction: Exclude<InterruptionUserReaction, "pending">;
    maxWindowMs?: number;
    nowMs?: number;
  }): Promise<InterruptionEventRecord | null> {
    const capturedNow = input.nowMs ?? this.nowMs();
    const maxWindowMs = Math.max(
      1_000,
      Math.trunc(input.maxWindowMs ?? DEFAULT_REACTION_WINDOW_MS),
    );
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      let target: InterruptionEventRecord | undefined;

      if (input.eventId) {
        target = state.events.find((e) => e.id === input.eventId);
      } else {
        for (let i = state.events.length - 1; i >= 0; i -= 1) {
          const candidate = state.events[i];
          if (!candidate) continue;
          if (candidate.userReaction !== "pending") continue;
          if (!SURFACED_INTERRUPTION_DECISIONS.has(candidate.decision)) continue;
          if (input.triggerCategory && candidate.triggerCategory !== input.triggerCategory) {
            continue;
          }
          const emittedAt = Date.parse(candidate.at);
          if (!Number.isFinite(emittedAt)) continue;
          const elapsedMs = capturedNow - emittedAt;
          if (elapsedMs < 0 || elapsedMs > maxWindowMs) continue;
          target = candidate;
          break;
        }
      }

      if (!target) return null;

      const now = capturedNow;
      const emittedAtMs = Date.parse(target.at);
      const reactionLatencyMs = Number.isFinite(emittedAtMs)
        ? Math.max(0, Math.round(now - emittedAtMs))
        : 0;

      target.userReaction = input.reaction;
      target.reactionLatencyMs = reactionLatencyMs;
      target.netUtilityEstimate = computeInterruptionNetUtility({
        decision: target.decision,
        userReaction: input.reaction,
        reactionLatencyMs,
        gameModeActive: target.gameModeActive,
        attentionState: target.attentionState,
      });

      await this.persistInternal(state);
      return { ...target };
    });
  }

  async listEvents(): Promise<InterruptionEventRecord[]> {
    const state = await this.load();
    return state.events.map((e) => ({ ...e }));
  }

  async getSummary(): Promise<InterruptionTelemetrySummary> {
    const state = await this.load();
    const byDecision: Record<InterruptionDecision, number> = {
      deliver_desktop: 0,
      overlay_non_intrusive: 0,
      route_mobile: 0,
      queue_digest: 0,
      suppress_quieted: 0,
      efe_deferred: 0,
    };
    const byReaction: Record<InterruptionUserReaction, number> = {
      engaged: 0,
      dismissed: 0,
      silenced: 0,
      cancelled: 0,
      ignored: 0,
      pending: 0,
    };

    let gameModeEvents = 0;
    let gameModeDesktopInterruptions = 0;
    let utilitySum = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const ev of state.events) {
      byDecision[ev.decision] += 1;
      byReaction[ev.userReaction] += 1;
      if (ev.gameModeActive) {
        gameModeEvents += 1;
        if (ev.decision === "deliver_desktop") {
          gameModeDesktopInterruptions += 1;
        }
      }
      utilitySum += ev.netUtilityEstimate;
      if (ev.reactionLatencyMs !== null) {
        latencySum += ev.reactionLatencyMs;
        latencyCount += 1;
      }
    }

    const totalEvents = state.events.length;
    const last = state.events[totalEvents - 1] ?? null;
    return {
      totalEvents,
      byDecision,
      byReaction,
      gameModeEvents,
      gameModeDesktopInterruptions,
      meanNetUtility: totalEvents > 0 ? Number((utilitySum / totalEvents).toFixed(4)) : 0,
      meanReactionLatencyMs:
        latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
      lastEventAt: last?.at ?? null,
    };
  }

  /**
   * Exports all interruption records as strictly schema-validated, PII-scrubbed JSONL
   * ready for offline `v5.3` interruption-controller policy evaluation.
   */
  async exportJsonl(): Promise<string> {
    const state = await this.load();
    if (state.events.length === 0) return "";
    return `${state.events
      .map((ev) => JSON.stringify(InterruptionEventRecordSchema.parse(ev)))
      .join("\n")}\n`;
  }

  /**
   * Cryptographic erasure cascade helper: purges matching interruption telemetry events
   * and re-seals `interruption-log.enc` durably via `opQueue`.
   */
  purgeEvents(filter: {
    eventIds?: readonly string[];
    epistemicDecisionIds?: readonly string[];
    matchTokens?: readonly string[];
    all?: boolean;
  }): Promise<number> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const before = state.events.length;
      if (filter.all === true) {
        state.events = [];
      } else {
        const idSet = new Set(filter.eventIds ?? []);
        const decSet = new Set(filter.epistemicDecisionIds ?? []);
        const tokens = (filter.matchTokens ?? [])
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t.length >= 3);
        state.events = state.events.filter((ev) => {
          if (idSet.has(ev.id)) return false;
          if (ev.epistemicDecisionId && decSet.has(ev.epistemicDecisionId)) return false;
          if (tokens.length > 0) {
            const hay = JSON.stringify(ev).toLowerCase();
            if (tokens.some((tok) => hay.includes(tok))) return false;
          }
          return true;
        });
      }
      const purged = before - state.events.length;
      if (purged > 0) {
        await this.persistInternal(state);
      }
      return purged;
    });
  }
}
