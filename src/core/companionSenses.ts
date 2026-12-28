import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Mood } from "../shared/ipc.ts";
import { deriveAttentionState, type AttentionArbiter } from "./attention.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { lockScreen as defaultLinuxLockScreen } from "./desktop.ts";
import type { LocalEventBus } from "./eventBus.ts";
import type { ApprovalCard } from "./missionApproval.ts";
import type { PinnedMissionView } from "./missionPlan.ts";
import { defaultPostureForMood, type CompanionPostureName } from "./moodStream.ts";
import type { PostureHint } from "./multimodal.ts";
import { isListed, NEVER_READ_BY_DEFAULT, plainText } from "./notices.ts";
import type { OsContextEventBus } from "./osEventBus.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
} from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";
import { allWords, listOfWords, takeOut, type WordsKept } from "./wordsKept.ts";

/**
 * Companion Senses: unified phone notification intake, Do-Not-Disturb / Game Mode
 * queueing, and Home / Away presence automation (PC screen lock + welcome-back routine).
 *
 * Security & privacy invariants:
 * - Opt-in gated (`notificationsEnabled`, `presenceEnabled`, `lockOnAway`).
 * - Notifications live strictly in memory (bounded ring buffers), never persisted in plain files.
 * - Sensitive apps (password managers, 2FA authenticators, banking, user skip list) are redacted
 *   at intake (`notRead: true`, empty title/text) and secrets are scrubbed via `withoutSecrets`.
 * - Screen lock uses fixed-argument `PlatformAdapter.windowManager.lockScreen()` (`loginctl
 *   lock-session` on Linux) with an inspectable dry-run/audit log so live verification never
 *   breaks an active desktop session while proving the exact lock command invocation.
 */

export const NOTIFICATION_CATEGORIES = [
  "msg",
  "call",
  "email",
  "social",
  "alarm",
  "reminder",
  "other",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_PRIORITIES = ["low", "default", "high", "urgent"] as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number];

export const NOTIFICATION_SOURCES = ["android", "ios-ancs", "companion"] as const;
export type NotificationSource = (typeof NOTIFICATION_SOURCES)[number];

export const PRESENCE_STATES = ["home", "away"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];

export const PRESENCE_SOURCES = ["wifi", "bluetooth", "combined"] as const;
export type PresenceSource = (typeof PRESENCE_SOURCES)[number];

export type DndReason = "manual" | "game" | "quiet-hours" | "focus";

const TimestampSchema = z.union([
  z.number().finite().positive(),
  z.string().min(1).max(64),
]);

export const PhoneNotificationInputSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  app: z.string().trim().min(1).max(80),
  packageName: z.string().trim().max(160).optional(),
  title: z.string().max(500).default(""),
  text: z.string().max(2000).default(""),
  timestamp: TimestampSchema.optional(),
  category: z.enum(NOTIFICATION_CATEGORIES).default("other"),
  priority: z.enum(NOTIFICATION_PRIORITIES).default("default"),
  source: z.enum(NOTIFICATION_SOURCES).default("android"),
});
export type PhoneNotificationInput = z.input<typeof PhoneNotificationInputSchema>;

/**
 * Home or away, and nothing of the Wi-Fi it was told by. Phones that also name their router (a
 * `bssidHash`) are still heard: the field is left out here, so it is neither kept nor given out.
 */
export const PresenceInputSchema = z.object({
  state: z.enum(PRESENCE_STATES),
  source: z.enum(PRESENCE_SOURCES).default("combined"),
  deviceName: z.string().trim().min(1).max(60),
  timestamp: TimestampSchema.optional(),
  immediate: z.boolean().optional(),
});
export type PresenceInput = z.input<typeof PresenceInputSchema>;

export interface PhoneNotificationRecord {
  id: string;
  app: string;
  packageName: string;
  title: string;
  text: string;
  timestamp: string;
  receivedAt: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  source: NotificationSource;
  deviceId: string;
  deviceName: string;
  notRead: boolean;
  queuedDuringDnd: boolean;
  read: boolean;
}

const wordsOfNotification = ({ app, title, text }: PhoneNotificationRecord): string[] => [
  app,
  title,
  text,
];

export interface DndSnapshot {
  dndActive: boolean;
  reasons: DndReason[];
  manualDnd: boolean;
  gameActive: boolean;
  gameName: string | null;
  quietHoursActive: boolean;
  focusActive: boolean;
  queueSize: number;
}

export interface NotificationIntakeResult {
  ok: true;
  id: string;
  status: "delivered" | "queued" | "suppressed" | "duplicate";
  dndActive: boolean;
  dndReasons: DndReason[];
  queueSize: number;
  unreadCount: number;
  notification?: PhoneNotificationRecord;
}

export interface NotificationFlushResult {
  flushedCount: number;
  flushedNotifications: PhoneNotificationRecord[];
  summary: string;
  dndActive: boolean;
  reasons: DndReason[];
}

export interface LockAuditEntry {
  at: string;
  deviceName: string;
  source: PresenceSource;
  command: string;
  args: string[];
  dryRun: boolean;
  invoked: boolean;
  ok: boolean;
  error?: string;
}

export interface MissionBriefingSummary {
  completed: string[];
  waiting: string[];
  running: string[];
  pinned: PinnedMissionView | null;
}

export interface WelcomeBackPromptContext {
  at: string;
  deviceName: string;
  awayMinutes: number | null;
  timeOfDay: "morning" | "afternoon" | "evening" | "night";
  notifications: readonly PhoneNotificationRecord[];
  completedMissions: readonly string[];
  waitingMissions: readonly string[];
  waitingApprovals: readonly { id: string; title: string; mission: string }[];
  fallbackSummary: string;
}

export interface WelcomeBackBriefing {
  at: string;
  deviceName: string;
  mood: Mood;
  posture: CompanionPostureName;
  postureHint: PostureHint;
  summary: string;
  /** True when the greeting was naturally phrased by the awake Brain rather than a static fallback template. */
  phrasedByBrain?: boolean;
  /** Natural prompt text handed to Initiative/Brain when awake. */
  eventPrompt?: string;
  deliveredCount: number;
  unreadNotifications: number;
  notifications: PhoneNotificationRecord[];
  completedMissions: string[];
  waitingMissions: string[];
  waitingApprovals: { id: string; title: string; mission: string }[];
}

export interface PresenceSnapshot {
  state: PresenceState | "unknown";
  source: PresenceSource | "none";
  deviceName: string;
  updatedAt: string | null;
  pendingTransition: {
    targetState: PresenceState;
    firstSeenAt: string;
    confirmAfterMs: number;
  } | null;
  lockOnAway: boolean;
  lockDryRun: boolean;
  lastLock: LockAuditEntry | null;
  lastWelcomeBack: WelcomeBackBriefing | null;
}

export interface PresenceUpdateResult {
  ok: true;
  state: PresenceState | "unknown";
  previousState: PresenceState | "unknown";
  changed: boolean;
  deduplicated: boolean;
  pendingTransition: boolean;
  action: "none" | "locked" | "lock-dry-run" | "lock-disabled" | "welcome-back";
  locked: boolean;
  lockAudit: LockAuditEntry | null;
  welcomeBack: WelcomeBackBriefing | null;
  at: string;
}

export interface CompanionSensesEvent {
  type: "dnd" | "presence" | "phone-notification" | "welcome-back" | "mood";
  payload: Record<string, unknown>;
}

export interface QuietHoursWindow {
  /** Local hour 0..23 when quiet hours start (inclusive). */
  startHour: number;
  /** Local hour 0..23 when quiet hours end (exclusive). */
  endHour: number;
}

export interface CompanionSensesOptions {
  /** Opt-in gate for phone/ANCS notification forwarding. */
  notificationsEnabled?: boolean;
  /** Opt-in gate for phone Home/Away presence updates. */
  presenceEnabled?: boolean;
  /** Opt-in gate for locking the PC screen when presence transitions to `away`. */
  lockOnAway?: boolean;
  /** Live lock-on-away provider (e.g. `() => config.value.presenceLockOnAway`). */
  getLockOnAway?: () => boolean;
  /** When true, logs exact platform lock command without locking the live session. */
  lockDryRun?: boolean;
  /** Optional hysteresis delay (ms) for single-source `away` transitions (default 0). */
  awayHysteresisMs?: number;
  /** Minimum ms between consecutive PC lock invocations (default 15_000). */
  lockCooldownMs?: number;
  /** Optional local quiet-hours window (e.g. `{ startHour: 23, endHour: 7 }`). */
  quietHours?: QuietHoursWindow | null;
  /** Live quiet-hours provider (e.g. `() => config.value.quietHours`). */
  getQuietHours?: () => QuietHoursWindow | null;
  /** Live DND query (e.g. `() => config.value.doNotDisturb`). */
  doNotDisturb?: () => boolean;
  /** Live GameWatch query (e.g. `() => gameWatch.current()?.game ?? null`). */
  inGame?: () => string | null;
  /** Live focus/meeting query (e.g. ScreenWatch / AttentionArbiter focus state). */
  isFocusActive?: () => boolean;
  /** Optional `AttentionArbiter` providing live `isFocusActive()` when `isFocusActive` callback is omitted. */
  attentionArbiter?: AttentionArbiter;
  /** Optional shared `OsContextEventBus` driving live focus detection & auto-flush when focus ends. */
  osEventBus?: OsContextEventBus;
  /** True while Astra's Brain model is loaded in memory (so welcome-back greetings can be naturally phrased without cold GPU wake). */
  brainAwake?: () => boolean;
  /** Optional Brain phrasing hook invoked on welcome-back ONLY when `brainAwake()` is true. */
  phraseWelcomeBack?: (ctx: WelcomeBackPromptContext) => Promise<string | null> | string | null;
  /** Optional custom user form of address for welcome-back prompts. */
  userAddress?: () => string;
  /** Optional hook receiving a ready-to-deliver Initiative event when awake on welcome-back. */
  onWelcomeBackEvent?: (event: {
    text: string;
    plain: string;
    outsideText: boolean;
    briefing: WelcomeBackBriefing;
  }) => void;
  /** Extra apps whose notifications must never be read. */
  skipApps?: () => readonly string[];
  /** Platform adapter for `windowManager.lockScreen()`. */
  adapter?: PlatformAdapter;
  /** Custom lock hook (overrides default `adapter.windowManager.lockScreen` / `loginctl`). */
  lockScreen?: () => Promise<void>;
  /** Optional local event bus receiving companion notifications, DND, and presence events. */
  eventBus?: LocalEventBus;
  /** Optional provider returning active/completed/waiting missions for welcome-back briefings. */
  getMissionsSummary?: () => MissionBriefingSummary;
  /** Optional provider returning open approval cards for welcome-back briefings. */
  getPendingApprovals?: () => ApprovalCard[];
  /** Called when one or more phone notifications are delivered or flushed after DND ends. */
  onDeliverNotifications?: (
    notifications: readonly PhoneNotificationRecord[],
    summary: string,
    reason: "immediate" | "dnd-ended" | "game-ended" | "welcome-back",
  ) => void;
  /** Called when presence transitions to `home` and welcome-back routine runs. */
  onWelcomeBack?: (briefing: WelcomeBackBriefing) => void;
  /** Called when companion senses request a live mood/posture update (e.g. welcome-back). */
  onMood?: (mood: Mood, posture?: PostureHint) => void;
  /** Listener invoked on every state change for SSE / Station broadcasting. */
  onEvent?: (event: CompanionSensesEvent) => void;
  now?: () => number;
  platform?: NodeJS.Platform;
}

const MAX_QUEUED = 40;
const MAX_DELIVERED = 60;
const MAX_SEEN_IDS = 500;
const MAX_LOCK_AUDIT = 20;
const MAX_TITLE_CHARS = 120;
const MAX_TEXT_CHARS = 300;
const MAX_APP_CHARS = 60;
const MAX_PKG_CHARS = 120;

const SENSITIVE_NOTIFICATION_PACKAGES = [
  "authenticator",
  "authy",
  "keepass",
  "bitwarden",
  "1password",
  "onepassword",
  "agilebits",
  "dashlane",
  "lastpass",
  "enpass",
  "nordpass",
  "roboform",
  "protonpass",
  "wallet",
  "bank",
  "chase",
  "wellsfargo",
  "paypal",
  "venmo",
  "cashapp",
  "metamask",
  "coinbase",
  "duo",
  "okta",
  "yubico",
] as const;

function normalizeTimestamp(raw: number | string | undefined, fallbackMs: number): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function platformLockCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): {
  command: string;
  args: string[];
} {
  if (platform === "win32") {
    return {
      command: windowsSystemProgram("rundll32.exe", env),
      args: ["user32.dll,LockWorkStation"],
    };
  }
  if (platform === "darwin") {
    return { command: "pmset", args: ["displaysleepnow"] };
  }
  return { command: "loginctl", args: ["lock-session"] };
}

function isInQuietHours(window: QuietHoursWindow | null | undefined, nowMs: number): boolean {
  if (!window) return false;
  const hour = new Date(nowMs).getHours();
  if (window.startHour === window.endHour) return false;
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour;
  }
  return hour >= window.startHour || hour < window.endHour;
}

export function formatNotificationLine(n: PhoneNotificationRecord): string {
  if (n.notRead) {
    return `[${n.app}] (private notification — content redacted)`;
  }
  const body = [n.title, n.text].filter(Boolean).join(": ");
  return `[${n.app}] ${body || "(empty notification)"}`;
}

export function formatNotificationsSummary(
  items: readonly PhoneNotificationRecord[],
  lead?: string,
): string {
  if (items.length === 0) return "";
  const lines = items.map((item) => `- ${formatNotificationLine(item)}`);
  if (lead) {
    return `${lead} (${items.length} phone notification${items.length === 1 ? "" : "s"}):\n${lines.join("\n")}`;
  }
  if (items.length === 1 && items[0]) {
    return `Phone notification: ${formatNotificationLine(items[0])}`;
  }
  return `${items.length} phone notifications arrived:\n${lines.join("\n")}`;
}

export const DEFAULT_AWAY_HYSTERESIS_MS = 60_000;

export class CompanionSenses {
  private readonly options: CompanionSensesOptions;
  private notificationsEnabled: boolean;
  private presenceEnabled: boolean;
  private lockOnAwayOverride: boolean | null;
  private lockDryRun: boolean;
  private awayHysteresisMs: number;
  private lockCooldownMs: number;
  private quietHours: QuietHoursWindow | null;

  // Explicit runtime overrides layered cleanly over live config/GameWatch queries.
  private manualDndOverride: boolean | null = null;
  private gameActiveOverride: boolean | null = null;
  private gameNameOverride: string | null = null;
  private focusActiveOverride: boolean | null = null;
  private quietHoursOverride: boolean | null = null;

  private readonly queued: PhoneNotificationRecord[] = [];
  private readonly delivered: PhoneNotificationRecord[] = [];
  private readonly seenIds = new Set<string>();
  private readonly lockAuditLog: LockAuditEntry[] = [];
  private readonly listeners = new Set<(event: CompanionSensesEvent) => void>();

  private presenceState: PresenceState | "unknown" = "unknown";
  private presenceSource: PresenceSource | "none" = "none";
  private presenceDevice = "";
  private presenceUpdatedAt: string | null = null;
  private pendingAway: {
    targetState: PresenceState;
    firstSeenAtMs: number;
    deviceName: string;
    source: PresenceSource;
  } | null = null;
  private lastLockAtMs = 0;
  private awaySinceMs: number | null = null;
  private lastWelcomeBack: WelcomeBackBriefing | null = null;
  private osBusUnsub: (() => void) | null = null;
  private osEventBus: OsContextEventBus | null = null;
  private lastObservedFocus = false;

  constructor(options: CompanionSensesOptions = {}) {
    this.options = options;
    this.notificationsEnabled = options.notificationsEnabled ?? true;
    this.presenceEnabled = options.presenceEnabled ?? true;
    this.lockOnAwayOverride = options.lockOnAway !== undefined ? options.lockOnAway : null;
    this.lockDryRun =
      options.lockDryRun ??
      Boolean(
        process.env["AI_CHAN_REHEARSE_DESKTOP"] || process.env["ASTRA_PRESENCE_LOCK_DRY_RUN"],
      );
    this.awayHysteresisMs = Math.max(
      0,
      Math.trunc(options.awayHysteresisMs ?? DEFAULT_AWAY_HYSTERESIS_MS),
    );
    this.lockCooldownMs = Math.max(0, Math.trunc(options.lockCooldownMs ?? 15_000));
    this.quietHours = options.quietHours ?? null;
    if (options.osEventBus) {
      this.attachOsEventBus(options.osEventBus);
    }
  }

  /** Subscribes `CompanionSenses` to a shared `OsContextEventBus` for live focus DND & post-focus notification flushing. */
  attachOsEventBus(bus: OsContextEventBus): () => void {
    this.osBusUnsub?.();
    this.osEventBus = bus;
    const syncFocus = (): void => {
      const state = deriveAttentionState(bus.toAttentionSignals());
      const focusNow = state === "deep_focus";
      const prevFocus = this.lastObservedFocus;
      this.lastObservedFocus = focusNow;
      if (prevFocus !== focusNow) {
        const snap = this.dndState();
        this.emitDndEvent(snap);
        if (prevFocus && !focusNow && !snap.dndActive && this.queued.length > 0) {
          this.flushQueuedNotifications("While you were focused", "dnd-ended");
        }
      }
    };
    if (bus.lastKnown()) syncFocus();
    const unsub = bus.subscribe(() => {
      syncFocus();
    });
    const detach = (): void => {
      unsub();
      if (this.osBusUnsub === detach) this.osBusUnsub = null;
      if (this.osEventBus === bus) this.osEventBus = null;
    };
    this.osBusUnsub = detach;
    return detach;
  }

  /** Releases shared OS event bus subscriptions cleanly on shutdown. */
  dispose(): void {
    this.osBusUnsub?.();
    this.osBusUnsub = null;
    this.osEventBus = null;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get isNotificationsEnabled(): boolean {
    return this.notificationsEnabled;
  }

  get isPresenceEnabled(): boolean {
    return this.presenceEnabled;
  }

  subscribe(listener: (event: CompanionSensesEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitCompanionEvent(event: CompanionSensesEvent): void {
    this.options.onEvent?.(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  configure(patch: {
    notificationsEnabled?: boolean;
    presenceEnabled?: boolean;
    lockOnAway?: boolean;
    lockDryRun?: boolean;
    awayHysteresisMs?: number;
    lockCooldownMs?: number;
    quietHours?: QuietHoursWindow | null;
  }): void {
    if (patch.notificationsEnabled !== undefined) {
      this.notificationsEnabled = patch.notificationsEnabled;
    }
    if (patch.presenceEnabled !== undefined) {
      this.presenceEnabled = patch.presenceEnabled;
    }
    if (patch.lockOnAway !== undefined) {
      this.lockOnAwayOverride = patch.lockOnAway;
    }
    if (patch.lockDryRun !== undefined) {
      this.lockDryRun = patch.lockDryRun;
    }
    if (patch.awayHysteresisMs !== undefined && Number.isFinite(patch.awayHysteresisMs)) {
      this.awayHysteresisMs = Math.max(0, Math.trunc(patch.awayHysteresisMs));
    }
    if (patch.lockCooldownMs !== undefined && Number.isFinite(patch.lockCooldownMs)) {
      this.lockCooldownMs = Math.max(0, Math.trunc(patch.lockCooldownMs));
    }
    if (patch.quietHours !== undefined) {
      this.quietHours = patch.quietHours;
    }
  }

  // ---------- DND / Game Mode / Quiet Hours / Focus ----------

  dndState(): DndSnapshot {
    const manualDnd = this.manualDndOverride ?? (this.options.doNotDisturb?.() ?? false);
    const liveGame = this.options.inGame?.() ?? null;
    const gameActive =
      this.gameActiveOverride !== null ? this.gameActiveOverride : liveGame !== null;
    const gameName = gameActive ? (this.gameNameOverride ?? liveGame ?? "Active game") : null;
    const activeQuietHours = this.quietHours ?? this.options.getQuietHours?.() ?? null;
    const quietHoursActive =
      this.quietHoursOverride !== null
        ? this.quietHoursOverride
        : isInQuietHours(activeQuietHours, this.now());
    const liveFocus =
      this.options.isFocusActive?.() ??
      (this.options.attentionArbiter
        ? this.options.attentionArbiter.isFocusActive()
        : this.osEventBus?.lastKnown()
          ? deriveAttentionState(this.osEventBus.toAttentionSignals()) === "deep_focus"
          : false);
    const focusActive = this.focusActiveOverride ?? liveFocus;

    const reasons: DndReason[] = [];
    if (manualDnd) reasons.push("manual");
    if (gameActive) reasons.push("game");
    if (quietHoursActive) reasons.push("quiet-hours");
    if (focusActive) reasons.push("focus");

    return {
      dndActive: reasons.length > 0,
      reasons,
      manualDnd,
      gameActive,
      gameName,
      quietHoursActive,
      focusActive,
      queueSize: this.queued.length,
    };
  }

  /**
   * Updates DND / game-mode / quiet-hours / focus overrides and automatically flushes
   * queued notifications if DND transitions from active -> inactive (or `flush: true`).
   */
  setDndState(patch: {
    manualDnd?: boolean;
    gameActive?: boolean;
    gameName?: string | null;
    quietHoursActive?: boolean;
    focusActive?: boolean;
    flush?: boolean;
  }): NotificationFlushResult {
    const before = this.dndState();
    const endedGameName = before.gameName;

    if (patch.manualDnd !== undefined) this.manualDndOverride = patch.manualDnd;
    if (patch.gameActive !== undefined) {
      this.gameActiveOverride = patch.gameActive;
      if (!patch.gameActive) this.gameNameOverride = null;
    }
    if (patch.gameName !== undefined) {
      this.gameNameOverride = patch.gameName ? plainText(patch.gameName, 80) : null;
    }
    if (patch.quietHoursActive !== undefined) this.quietHoursOverride = patch.quietHoursActive;
    if (patch.focusActive !== undefined) this.focusActiveOverride = patch.focusActive;

    const after = this.dndState();
    this.emitDndEvent(after);

    const transitionedOff = before.dndActive && !after.dndActive;
    const shouldFlush = !after.dndActive && (transitionedOff || patch.flush === true);
    if (shouldFlush && this.queued.length > 0) {
      const wasGame = before.gameActive && !after.gameActive;
      const lead = wasGame
        ? `While you were playing ${endedGameName || "your game"}`
        : "While Do Not Disturb was active";
      return this.flushQueuedNotifications(lead, wasGame ? "game-ended" : "dnd-ended");
    }

    return {
      flushedCount: 0,
      flushedNotifications: [],
      summary: "",
      dndActive: after.dndActive,
      reasons: after.reasons,
    };
  }

  /** Hook for `GameWatch.onStarted` to notify connected companions immediately. */
  onGameStarted(game: string): void {
    this.gameActiveOverride = null;
    this.gameNameOverride = plainText(game, 80);
    this.emitDndEvent(this.dndState());
  }

  /** Hook for `GameWatch.onEnded`: flushes queued phone notifications once the match ends. */
  onGameEnded(game: string, minutes?: number): NotificationFlushResult {
    this.gameActiveOverride = false;
    this.gameNameOverride = null;
    const after = this.dndState();
    this.emitDndEvent(after);
    if (after.dndActive || this.queued.length === 0) {
      return {
        flushedCount: 0,
        flushedNotifications: [],
        summary: "",
        dndActive: after.dndActive,
        reasons: after.reasons,
      };
    }
    const cleanGame = plainText(game, 80) || "your game";
    const dur = typeof minutes === "number" && minutes > 0 ? ` (${minutes} min)` : "";
    return this.flushQueuedNotifications(
      `After your ${cleanGame}${dur} match`,
      "game-ended",
    );
  }

  /** Hook when desktop manual Do-Not-Disturb toggles off. */
  onDndChanged(): NotificationFlushResult {
    const state = this.dndState();
    this.emitDndEvent(state);
    if (!state.dndActive && this.queued.length > 0) {
      return this.flushQueuedNotifications("While Do Not Disturb was active", "dnd-ended");
    }
    return {
      flushedCount: 0,
      flushedNotifications: [],
      summary: "",
      dndActive: state.dndActive,
      reasons: state.reasons,
    };
  }

  // ---------- Phone Notification Intake & Delivery ----------

  private isSensitiveNotification(app: string, packageName: string, title: string): boolean {
    const names = [app, packageName].filter(Boolean);
    const skip = [
      ...NEVER_READ_BY_DEFAULT,
      ...SENSITIVE_NOTIFICATION_PACKAGES,
      ...(this.options.skipApps?.() ?? []),
    ];
    if (isListed(names, skip)) return true;
    if (isPrivateAppName(app) || (packageName && isPrivateAppName(packageName))) return true;
    if (
      title &&
      (CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title) || isBankingWindowTitle(title))
    ) {
      return true;
    }
    return false;
  }

  private rememberSeenId(id: string): void {
    this.seenIds.add(id);
    if (this.seenIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
  }

  receiveNotification(
    raw: PhoneNotificationInput,
    device: { id: string; name: string },
  ): NotificationIntakeResult {
    const dnd = this.dndState();
    if (!this.notificationsEnabled) {
      return {
        ok: true,
        id: raw.id ?? randomUUID(),
        status: "suppressed",
        dndActive: dnd.dndActive,
        dndReasons: dnd.reasons,
        queueSize: this.queued.length,
        unreadCount: this.unreadCount(),
      };
    }

    const parsed = PhoneNotificationInputSchema.parse(raw);
    const nowMs = this.now();
    const id = parsed.id ?? randomUUID();

    if (this.seenIds.has(id)) {
      return {
        ok: true,
        id,
        status: "duplicate",
        dndActive: dnd.dndActive,
        dndReasons: dnd.reasons,
        queueSize: this.queued.length,
        unreadCount: this.unreadCount(),
      };
    }
    this.rememberSeenId(id);

    const app = plainText(parsed.app, MAX_APP_CHARS) || "Phone";
    const packageName = plainText(parsed.packageName ?? "", MAX_PKG_CHARS);
    const notRead = this.isSensitiveNotification(app, packageName, parsed.title);
    const title = notRead ? "" : plainText(withoutSecrets(parsed.title), MAX_TITLE_CHARS);
    const text = notRead ? "" : plainText(withoutSecrets(parsed.text), MAX_TEXT_CHARS);

    const record: PhoneNotificationRecord = {
      id,
      app,
      packageName,
      title,
      text,
      timestamp: normalizeTimestamp(parsed.timestamp, nowMs),
      receivedAt: new Date(nowMs).toISOString(),
      category: parsed.category,
      priority: parsed.priority,
      source: parsed.source,
      deviceId: device.id,
      deviceName: plainText(device.name, 60) || "Phone",
      notRead,
      queuedDuringDnd: dnd.dndActive,
      read: false,
    };

    if (dnd.dndActive) {
      this.queued.push(record);
      if (this.queued.length > MAX_QUEUED) this.queued.shift();
      this.options.eventBus?.emit({
        source: "api",
        topic: "companion/notification/queued",
        payload: {
          id: record.id,
          app: record.app,
          source: record.source,
          category: record.category,
          queueSize: this.queued.length,
          dndReasons: dnd.reasons,
        },
        at: nowMs,
      });
      this.emitCompanionEvent({
        type: "phone-notification",
        payload: {
          action: "queued",
          count: 1,
          queuedNotifications: this.queued.length,
          unreadNotifications: this.unreadCount(),
        },
      });
      return {
        ok: true,
        id: record.id,
        status: "queued",
        dndActive: true,
        dndReasons: dnd.reasons,
        queueSize: this.queued.length,
        unreadCount: this.unreadCount(),
        notification: record,
      };
    }

    this.pushDelivered(record);
    const summary = formatNotificationsSummary([record]);
    this.options.eventBus?.emit({
      source: "api",
      topic: "companion/notification/delivered",
      payload: {
        id: record.id,
        app: record.app,
        source: record.source,
        category: record.category,
        notRead: record.notRead,
        summary,
      },
      at: nowMs,
    });
    this.options.onDeliverNotifications?.([record], summary, "immediate");
    this.emitCompanionEvent({
      type: "phone-notification",
      payload: {
        action: "delivered",
        count: 1,
        queuedNotifications: this.queued.length,
        unreadNotifications: this.unreadCount(),
        preview: formatNotificationLine(record),
      },
    });

    return {
      ok: true,
      id: record.id,
      status: "delivered",
      dndActive: false,
      dndReasons: [],
      queueSize: this.queued.length,
      unreadCount: this.unreadCount(),
      notification: record,
    };
  }

  flushQueuedNotifications(
    lead = "While Do Not Disturb was active",
    reason: "dnd-ended" | "game-ended" | "welcome-back" = "dnd-ended",
  ): NotificationFlushResult {
    const dnd = this.dndState();
    if (dnd.dndActive && reason !== "welcome-back") {
      return {
        flushedCount: 0,
        flushedNotifications: [],
        summary: "",
        dndActive: true,
        reasons: dnd.reasons,
      };
    }
    if (this.queued.length === 0) {
      return {
        flushedCount: 0,
        flushedNotifications: [],
        summary: "",
        dndActive: dnd.dndActive,
        reasons: dnd.reasons,
      };
    }

    const flushed = this.queued.splice(0);
    for (const item of flushed) {
      this.pushDelivered(item);
    }
    const summary = formatNotificationsSummary(flushed, lead);
    const nowMs = this.now();

    this.options.eventBus?.emit({
      source: "api",
      topic: "companion/notification/flushed",
      payload: {
        count: flushed.length,
        reason,
        summary,
        ids: flushed.map((n) => n.id),
      },
      at: nowMs,
    });
    this.options.onDeliverNotifications?.(flushed, summary, reason);
    this.emitCompanionEvent({
      type: "phone-notification",
      payload: {
        action: "flushed",
        count: flushed.length,
        queuedNotifications: this.queued.length,
        unreadNotifications: this.unreadCount(),
        preview: summary.slice(0, 300),
      },
    });

    return {
      flushedCount: flushed.length,
      flushedNotifications: flushed,
      summary,
      dndActive: dnd.dndActive,
      reasons: dnd.reasons,
    };
  }

  private pushDelivered(record: PhoneNotificationRecord): void {
    this.delivered.push(record);
    if (this.delivered.length > MAX_DELIVERED) {
      this.delivered.splice(0, this.delivered.length - MAX_DELIVERED);
    }
  }

  /** His phone's notifications, those still held for him too, and what she greeted him back with. */
  readonly words: WordsKept = allWords(
    ...[this.queued, this.delivered].map((list) =>
      listOfWords<PhoneNotificationRecord>({
        all: () => list,
        words: wordsOfNotification,
        at: ({ receivedAt }) => receivedAt,
        remove: (gone) => takeOut(list, gone),
      }),
    ),
    listOfWords<WelcomeBackBriefing>({
      all: () => (this.lastWelcomeBack ? [this.lastWelcomeBack] : []),
      words: ({ summary, eventPrompt, notifications, completedMissions }) => [
        summary,
        eventPrompt,
        ...notifications.flatMap(wordsOfNotification),
        ...completedMissions,
      ],
      at: ({ at }) => at,
      remove: () => {
        this.lastWelcomeBack = null;
      },
    }),
  );

  queuedNotifications(): PhoneNotificationRecord[] {
    return this.queued.map((entry) => ({ ...entry }));
  }

  deliveredNotifications(): PhoneNotificationRecord[] {
    return [...this.delivered].reverse().map((entry) => ({ ...entry }));
  }

  unreadCount(): number {
    let unread = 0;
    for (const item of this.delivered) {
      if (!item.read) unread += 1;
    }
    return unread;
  }

  ackNotifications(input: { ids?: readonly string[]; clearAll?: boolean }): number {
    if (input.clearAll) {
      for (const item of this.delivered) item.read = true;
      return 0;
    }
    const target = new Set(input.ids ?? []);
    if (target.size === 0) return this.unreadCount();
    for (const item of this.delivered) {
      if (target.has(item.id)) item.read = true;
    }
    return this.unreadCount();
  }

  // ---------- Home / Away Presence ----------

  private effectiveLockOnAway(): boolean {
    return this.lockOnAwayOverride ?? (this.options.getLockOnAway?.() ?? false);
  }

  presenceSnapshot(): PresenceSnapshot {
    const lastLockEntry = this.lockAuditLog[this.lockAuditLog.length - 1];
    return {
      state: this.presenceState,
      source: this.presenceSource,
      deviceName: this.presenceDevice,
      updatedAt: this.presenceUpdatedAt,
      pendingTransition: this.pendingAway
        ? {
            targetState: this.pendingAway.targetState,
            firstSeenAt: new Date(this.pendingAway.firstSeenAtMs).toISOString(),
            confirmAfterMs: this.awayHysteresisMs,
          }
        : null,
      lockOnAway: this.effectiveLockOnAway(),
      lockDryRun: this.lockDryRun,
      lastLock: lastLockEntry ? { ...lastLockEntry } : null,
      lastWelcomeBack: this.lastWelcomeBack ? { ...this.lastWelcomeBack } : null,
    };
  }

  lockAudit(): LockAuditEntry[] {
    return this.lockAuditLog.map((entry) => ({ ...entry }));
  }

  async updatePresence(
    raw: PresenceInput,
    device?: { id: string; name: string },
  ): Promise<PresenceUpdateResult> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (!this.presenceEnabled) {
      return {
        ok: true,
        state: this.presenceState,
        previousState: this.presenceState,
        changed: false,
        deduplicated: false,
        pendingTransition: false,
        action: "none",
        locked: false,
        lockAudit: null,
        welcomeBack: null,
        at: nowIso,
      };
    }

    const parsed = PresenceInputSchema.parse(raw);
    const previousState = this.presenceState;
    const deviceName = plainText(parsed.deviceName || device?.name || "Phone", 60) || "Phone";
    const eventTimeIso = normalizeTimestamp(parsed.timestamp, nowMs);

    // Deduplication: repeated identical state cancels any pending opposite transition and does not re-trigger actions.
    if (parsed.state === this.presenceState) {
      this.pendingAway = null;
      this.presenceSource = parsed.source;
      this.presenceDevice = deviceName;
      this.presenceUpdatedAt = eventTimeIso;
      return {
        ok: true,
        state: this.presenceState,
        previousState,
        changed: false,
        deduplicated: true,
        pendingTransition: false,
        action: "none",
        locked: false,
        lockAudit: null,
        welcomeBack: null,
        at: eventTimeIso,
      };
    }

    // Hysteresis for single-source `away` transitions when configured (> 0 ms).
    const needsAwayHysteresis =
      parsed.state === "away" &&
      this.presenceState === "home" &&
      this.awayHysteresisMs > 0 &&
      parsed.immediate !== true;

    if (needsAwayHysteresis) {
      if (!this.pendingAway || this.pendingAway.targetState !== "away") {
        this.pendingAway = {
          targetState: "away",
          firstSeenAtMs: nowMs,
          deviceName,
          source: parsed.source,
        };
        return {
          ok: true,
          state: this.presenceState,
          previousState,
          changed: false,
          deduplicated: false,
          pendingTransition: true,
          action: "none",
          locked: false,
          lockAudit: null,
          welcomeBack: null,
          at: eventTimeIso,
        };
      }
      if (nowMs - this.pendingAway.firstSeenAtMs < this.awayHysteresisMs) {
        return {
          ok: true,
          state: this.presenceState,
          previousState,
          changed: false,
          deduplicated: false,
          pendingTransition: true,
          action: "none",
          locked: false,
          lockAudit: null,
          welcomeBack: null,
          at: eventTimeIso,
        };
      }
    }

    this.pendingAway = null;
    this.presenceState = parsed.state;
    this.presenceSource = parsed.source;
    this.presenceDevice = deviceName;
    this.presenceUpdatedAt = eventTimeIso;

    this.options.eventBus?.emit({
      source: "api",
      topic: `companion/presence/${parsed.state}`,
      payload: {
        state: parsed.state,
        previousState,
        source: parsed.source,
        deviceName,
        at: eventTimeIso,
      },
      at: nowMs,
    });
    this.emitCompanionEvent({
      type: "presence",
      payload: {
        state: parsed.state,
        previousState,
        source: parsed.source,
        deviceName,
        at: eventTimeIso,
      },
    });

    if (parsed.state === "away") {
      this.awaySinceMs = nowMs;
      const lockOutcome = await this.handleAwayLock(deviceName, parsed.source, nowMs, parsed.immediate === true);
      return {
        ok: true,
        state: "away",
        previousState,
        changed: true,
        deduplicated: false,
        pendingTransition: false,
        action: lockOutcome.action,
        locked: lockOutcome.locked,
        lockAudit: lockOutcome.audit,
        welcomeBack: null,
        at: eventTimeIso,
      };
    }

    // Transitioned to `home`: run the welcome-back routine!
    const awayMinutes =
      this.awaySinceMs !== null && nowMs >= this.awaySinceMs
        ? Math.round((nowMs - this.awaySinceMs) / 60_000)
        : null;
    this.awaySinceMs = null;
    const briefing = await this.runWelcomeBackRoutine(deviceName, nowMs, awayMinutes);
    return {
      ok: true,
      state: "home",
      previousState,
      changed: true,
      deduplicated: false,
      pendingTransition: false,
      action: "welcome-back",
      locked: false,
      lockAudit: null,
      welcomeBack: briefing,
      at: eventTimeIso,
    };
  }

  private async handleAwayLock(
    deviceName: string,
    source: PresenceSource,
    nowMs: number,
    immediate: boolean,
  ): Promise<{
    action: "locked" | "lock-dry-run" | "lock-disabled" | "none";
    locked: boolean;
    audit: LockAuditEntry | null;
  }> {
    if (!this.effectiveLockOnAway()) {
      return { action: "lock-disabled", locked: false, audit: null };
    }
    if (!immediate && this.lastLockAtMs > 0 && nowMs - this.lastLockAtMs < this.lockCooldownMs) {
      return { action: "none", locked: false, audit: null };
    }
    this.lastLockAtMs = nowMs;

    const { command, args } = platformLockCommand(this.options.platform);
    const at = new Date(nowMs).toISOString();

    if (this.lockDryRun) {
      const entry: LockAuditEntry = {
        at,
        deviceName,
        source,
        command,
        args,
        dryRun: true,
        invoked: false,
        ok: true,
      };
      this.recordLockAudit(entry);
      this.options.eventBus?.emit({
        source: "api",
        topic: "companion/presence/lock",
        payload: { ...entry },
        at: nowMs,
      });
      return { action: "lock-dry-run", locked: true, audit: entry };
    }

    try {
      if (this.options.lockScreen) {
        await this.options.lockScreen();
      } else if (this.options.adapter) {
        await this.options.adapter.windowManager.lockScreen();
      } else {
        await defaultLinuxLockScreen();
      }
      const entry: LockAuditEntry = {
        at,
        deviceName,
        source,
        command,
        args,
        dryRun: false,
        invoked: true,
        ok: true,
      };
      this.recordLockAudit(entry);
      this.options.eventBus?.emit({
        source: "api",
        topic: "companion/presence/lock",
        payload: { ...entry },
        at: nowMs,
      });
      return { action: "locked", locked: true, audit: entry };
    } catch (error) {
      const entry: LockAuditEntry = {
        at,
        deviceName,
        source,
        command,
        args,
        dryRun: false,
        invoked: true,
        ok: false,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      };
      this.recordLockAudit(entry);
      return { action: "none", locked: false, audit: entry };
    }
  }

  private recordLockAudit(entry: LockAuditEntry): void {
    this.lockAuditLog.push(entry);
    if (this.lockAuditLog.length > MAX_LOCK_AUDIT) this.lockAuditLog.shift();
  }

  private async runWelcomeBackRoutine(
    deviceName: string,
    nowMs: number,
    awayMinutes: number | null = null,
  ): Promise<WelcomeBackBriefing> {
    const at = new Date(nowMs).toISOString();
    const dnd = this.dndState();
    let flushed: PhoneNotificationRecord[] = [];
    if (!dnd.dndActive && this.queued.length > 0) {
      const res = this.flushQueuedNotifications("While you were away", "welcome-back");
      flushed = res.flushedNotifications;
    }

    const unreadDelivered = this.delivered.filter((n) => !n.read);
    const highlighted = flushed.length > 0 ? flushed : unreadDelivered.slice(-5);
    const missions = this.options.getMissionsSummary?.() ?? {
      completed: [],
      waiting: [],
      running: [],
      pinned: null,
    };
    const approvals = (this.options.getPendingApprovals?.() ?? []).map((card) => ({
      id: card.id,
      title: card.title,
      mission: card.mission,
    }));

    const parts: string[] = [];
    if (highlighted.length > 0) {
      parts.push(
        `${highlighted.length} notification${highlighted.length === 1 ? "" : "s"} (${highlighted
          .slice(0, 3)
          .map((n) => formatNotificationLine(n))
          .join("; ")})`,
      );
    }
    if (missions.completed.length > 0) {
      parts.push(
        `${missions.completed.length} completed mission${missions.completed.length === 1 ? "" : "s"} (${missions.completed.slice(0, 3).join(", ")})`,
      );
    }
    if (missions.waiting.length > 0) {
      parts.push(
        `${missions.waiting.length} waiting mission${missions.waiting.length === 1 ? "" : "s"} (${missions.waiting.slice(0, 3).join(", ")})`,
      );
    }
    if (approvals.length > 0) {
      parts.push(
        `${approvals.length} pending approval${approvals.length === 1 ? "" : "s"} (${approvals.slice(0, 2).map((a) => a.title).join(", ")})`,
      );
    }

    const fallbackSummary =
      parts.length > 0
        ? `Welcome back! While you were away: ${parts.join(" • ")}.`
        : "Welcome back! Everything stayed calm while you were away.";

    const hour = new Date(nowMs).getHours();
    const timeOfDay: WelcomeBackPromptContext["timeOfDay"] =
      hour < 6 ? "night" : hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
    const promptContext: WelcomeBackPromptContext = {
      at,
      deviceName,
      awayMinutes,
      timeOfDay,
      notifications: highlighted.map((n) => ({ ...n })),
      completedMissions: [...missions.completed],
      waitingMissions: [...missions.waiting],
      waitingApprovals: approvals,
      fallbackSummary,
    };

    const userAddress = this.options.userAddress?.();
    const awayLead =
      awayMinutes !== null && awayMinutes >= 2
        ? ` after being away about ${awayMinutes} minutes`
        : "";
    const rawEventPrompt =
      parts.length > 0
        ? `${replaceInternalCaptain("Captain just returned to the PC", userAddress)}${awayLead} (${timeOfDay}). Give a brief, warm, natural welcome-back in one or two sentences and mention: ${parts.join("; ")}.`
        : `${replaceInternalCaptain("Captain just returned to the PC", userAddress)}${awayLead} (${timeOfDay}). Everything stayed quiet while they were away; give one crisp, warm, natural welcome-back line.`;

    let summary = fallbackSummary;
    let phrasedByBrain = false;
    const isBrainAwake = this.options.brainAwake?.() === true;
    if (isBrainAwake && this.options.phraseWelcomeBack) {
      try {
        const phrased = await this.options.phraseWelcomeBack(promptContext);
        const cleaned = typeof phrased === "string" ? plainText(withoutSecrets(phrased), 420) : "";
        if (cleaned) {
          summary = cleaned;
          phrasedByBrain = true;
        }
      } catch {
        // Keep safe fallback summary if Brain phrasing fails.
      }
    }

    const welcomePosture = defaultPostureForMood("happy");
    const briefing: WelcomeBackBriefing = {
      at,
      deviceName,
      mood: "happy",
      posture: welcomePosture.name,
      postureHint: welcomePosture.hint,
      summary,
      phrasedByBrain,
      eventPrompt: rawEventPrompt,
      deliveredCount: flushed.length,
      unreadNotifications: this.unreadCount(),
      notifications: highlighted.map((n) => ({ ...n })),
      completedMissions: [...missions.completed],
      waitingMissions: [...missions.waiting],
      waitingApprovals: approvals,
    };
    this.lastWelcomeBack = briefing;

    // Update live moodStream to welcoming expression!
    this.options.onMood?.(briefing.mood, briefing.postureHint);
    this.emitCompanionEvent({
      type: "mood",
      payload: {
        mood: briefing.mood,
        posture: briefing.posture,
        postureHint: briefing.postureHint,
        at,
      },
    });
    this.emitCompanionEvent({
      type: "welcome-back",
      payload: {
        summary: briefing.summary,
        phrasedByBrain,
        deliveredCount: briefing.deliveredCount,
        completedMissions: briefing.completedMissions,
        waitingApprovals: briefing.waitingApprovals.length,
        mood: briefing.mood,
        at,
      },
    });
    this.options.eventBus?.emit({
      source: "api",
      topic: "companion/presence/welcome-back",
      payload: {
        deviceName,
        summary: briefing.summary,
        phrasedByBrain,
        deliveredCount: briefing.deliveredCount,
        unreadNotifications: briefing.unreadNotifications,
        completedMissions: briefing.completedMissions.length,
        waitingApprovals: briefing.waitingApprovals.length,
      },
      at: nowMs,
    });
    if (isBrainAwake && this.options.onWelcomeBackEvent) {
      this.options.onWelcomeBackEvent({
        text: rawEventPrompt,
        plain: summary,
        outsideText: highlighted.length > 0,
        briefing,
      });
    }
    this.options.onWelcomeBack?.(briefing);

    return briefing;
  }

  private emitDndEvent(snapshot: DndSnapshot): void {
    this.options.eventBus?.emit({
      source: "api",
      topic: "companion/dnd/changed",
      payload: { ...snapshot },
      at: this.now(),
    });
    this.emitCompanionEvent({
      type: "dnd",
      payload: {
        active: snapshot.dndActive,
        reasons: snapshot.reasons,
        gameActive: snapshot.gameActive,
        gameName: snapshot.gameName,
        queuedNotifications: snapshot.queueSize,
      },
    });
  }
}
