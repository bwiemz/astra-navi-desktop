import type { DesktopApp } from "../apps.ts";
import type { BuildWatchSupervisor } from "../buildWatchSupervisor.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { FastFollowUps } from "../fastFollowUps.ts";
import type { GameWatch } from "../gameWatch.ts";
import type {
  MissionInboxActionContext,
  MissionInboxActResult,
  MissionInboxSource,
  MissionInboxStore,
  WhereWereWeReport,
} from "../missionInbox.ts";
import type { PolicyContext } from "../permissions.ts";
import type { ShmemControlPlane } from "../platform/nativeSubstrate.ts";
import type { StandingOrders } from "../standingOrders.ts";
import type { FastVoiceTimerManager } from "./earconsAndTimers.ts";

export type FastVoiceCommandKind =
  | "timer"
  | "mute"
  | "stop"
  | "undo"
  | "app_launch"
  | "task_status"
  | "hands_off"
  | "watch"
  | "mark_selection"
  | "forget_marks"
  | "reanchor_marks";

/** One of his two marks ("these two", 8A). */
export type MarkLabel = "A" | "B";

/**
 * His marks as the desktop holds them for her voice ("these two", 8A). Each call goes to her
 * daemon; `forget` and `reanchor` answer with the line she says.
 */
export interface FastVoiceMarks {
  /** Takes a mark (the next free label when null). Her line about it comes with the marks, as a read-out. */
  capture(label: MarkLabel | null): Promise<void>;
  forget(which: MarkLabel | "both"): Promise<string>;
  /** Moves a stale mark to where it is now; "yes" alone never reaches this. */
  reanchor(which: MarkLabel | "both"): Promise<string>;
}

/**
 * Canonical ownership boundary between desktop-local hardware/UI controls and daemon-owned
 * service state across BOTH standalone and attached desktop modes.
 */
export type VoiceCommandOwner = "desktop_local" | "daemon_service";

export interface VoiceCommandOwnershipClassification {
  owner: VoiceCommandOwner;
  /** True when the command mutates service or host state (must preview with 0 side effects in dry-run). */
  mutating: boolean;
  /** True when desktop MUST run local kill-switches/audio/UI hooks even when attached to a daemon. */
  requiresDesktopLocalHook: boolean;
  /** True when safe to honor on a locked screen (fail-closed except mute-on, stop, handsOff-on). */
  allowedWhenScreenLocked: boolean;
  /** Canonical command identifier shared across desktop and daemon. */
  canonicalCommand: string;
}

export type VoiceCommandClassifiableInput =
  | ParsedFastVoiceCommand
  | FastVoiceCommandKind
  | "handsOff"
  | "handsOff.on"
  | "handsOff.off"
  | "coach.start"
  | "coach.nextStep"
  | "coach.prevStep"
  | "coach.repeatStep"
  | "coach.stop"
  | "coach.step"
  | "voice.mute"
  | "unmute"
  | "ui.workbench"
  | "ui.settings"
  | "chat.forgetLast"
  | "timer.set"
  | "timer.set_many"
  | "timer.extend"
  | "timer.replace"
  | "timer.cancel"
  | "timer.list"
  | "timer.status"
  | "timer.clarify"
  | (string & {});

export type EarconKind = "confirm" | "timer_set" | "stopped" | "muted" | "status" | "timer_expired";

export interface PreRenderedEarcon {
  kind: EarconKind;
  sampleRate: number;
  channels: 1;
  samples: Float32Array;
  pcm16le: Buffer;
  durationMs: number;
}

export interface FastVoiceAudioFrame {
  earcon: EarconKind;
  sampleRate: number;
  channels: 1;
  pcm16le: Buffer;
  samples: Float32Array;
  emittedAtMs: number;
}

export interface FastVoiceLatencyTelemetry {
  commandKind: FastVoiceCommandKind;
  eosAtMs: number;
  matchedAtMs: number;
  executedAtMs: number;
  firstSoundAtMs: number;
  eosToFirstSoundMs: number;
  gameActive: boolean;
  gameName: string | null;
}

export interface ActiveVoiceTimer {
  id: string;
  label: string;
  durationMs: number;
  createdAt: string;
  expiresAt: string;
}

/** One timer a spoken request asks for. */
export interface FastVoiceTimerSpec {
  durationMs: number;
  label: string;
}

/** Why a timer request was answered with a question or a refusal instead of being carried out. */
export type FastVoiceTimerClarifyReason =
  "unclear_split" | "unclear_correction" | "missing_time" | "count_mismatch" | "out_of_range";

export type ParsedFastVoiceCommand =
  | { kind: "timer"; subcommand: "set"; durationMs: number; label: string }
  | { kind: "timer"; subcommand: "set_many"; timers: FastVoiceTimerSpec[] }
  /** `implicit`: the timer was only implied ("give it 5 more minutes"), never named. */
  | {
      kind: "timer";
      subcommand: "extend";
      addMs: number;
      labelQuery: string | null;
      implicit: boolean;
    }
  | { kind: "timer"; subcommand: "replace"; durationMs: number; labelQuery: string | null }
  | { kind: "timer"; subcommand: "cancel"; labelQuery: string | null; all: boolean }
  | { kind: "timer"; subcommand: "status"; labelQuery: string | null }
  /** The request was heard but is unclear or out of range: say `reply` and change nothing. */
  | { kind: "timer"; subcommand: "clarify"; reason: FastVoiceTimerClarifyReason; reply: string }
  | { kind: "mute"; muted: boolean; target: "mic" | "voice" | "all" }
  | { kind: "stop" }
  | { kind: "undo" }
  | { kind: "app_launch"; query: string }
  | { kind: "task_status"; variant: "where_were_we" | "status" }
  | { kind: "hands_off"; enabled: boolean }
  | { kind: "watch"; subcommand: "list" }
  /** `target`: the project or order named, or null for "whichever she is watching". */
  | { kind: "watch"; subcommand: "cancel"; target: string | null }
  /** "mark this" (`label` null: the next free one), "mark this as A". */
  | { kind: "mark_selection"; label: MarkLabel | null }
  | { kind: "forget_marks"; which: MarkLabel | "both" }
  | { kind: "reanchor_marks"; which: MarkLabel | "both" };

/** Active execution mode governing mode-aware `< 20 ms` voice barge-in behavior. */
export type VoiceActingMode = "idle" | "acting_desktop" | "acting_game_reflex";

/** Result of mode-aware `< 20 ms` voice barge-in handling at speech onset or command arrival. */
export interface VoiceBargeInDecision {
  readonly actingMode: VoiceActingMode;
  readonly ttsFlushed: boolean;
  readonly pausedPendingClicks: boolean;
  readonly reflexContinues: boolean;
  readonly explicitHalt: boolean;
  readonly shmemEpoch: bigint | null;
  readonly latencyMs: number;
}

export interface FastVoiceCommandContext {
  /** High-resolution timestamp (ms, e.g. `performance.now()`) when end-of-sentence fired. */
  eosAtMs?: number;
  /** Optional high-resolution clock override (defaults to `performance.now`). */
  nowMs?: () => number;
  /** Surface where the utterance originated. */
  source?: MissionInboxSource;
  /** Optional paired device name when triggered from Pocket Astra. */
  deviceName?: string;
  /** Durable active timer manager. */
  timers?: FastVoiceTimerManager | null;
  /**
   * The short-lived memory of her last fast timer action. With it, a bare "make that fifteen"
   * changes that timer by its id; every matched command updates it (see `FastFollowUps`).
   */
  followUps?: FastFollowUps | null;
  /** Unified Mission Inbox shared across desktop, CLI, and phone. */
  missionInbox?: MissionInboxStore | null;
  /**
   * Stops the active task where the Mission Inbox is kept, when this process does not keep it
   * (a desktop attached to her daemon). Used by "stop" only when `missionInbox` is not given.
   */
  stopTaskElsewhere?: (actionCtx: MissionInboxActionContext) => Promise<MissionInboxActResult>;
  /** Active GameWatch instance for gameActive/gameName latency telemetry. */
  gameWatch?: Pick<GameWatch, "current"> | null;
  /** Alternative game state getter when GameWatch is not directly passed. */
  getGameState?: () => { active: boolean; name: string | null };
  /** Preview / dry-run mode: resolved BEFORE any command mutates timers, handsOff, undo, or apps. */
  dryRun?: boolean;
  /**
   * Optional screen-lock predicate, read once per command. While it returns true, a command that
   * `classifyVoiceCommandOwnership` does not mark `allowedWhenScreenLocked` is refused aloud and
   * changes nothing. From a paired phone (`source: "phone"`) only turning hands-off mode off is
   * refused (see `forbiddenWhileLocked`).
   */
  isScreenLocked?: () => boolean;
  /**
   * The utterance may be the tail of her own read-out heard back by the mic, so its words are not
   * his. Only a command that `actsOverReadOut` still runs; any other reads as nothing, and the
   * follow-up memory is neither read nor changed.
   */
  overReadOut?: boolean;
  /** Toggles hands-off mode on the owning service (and local kill-switches when present). */
  setHandsOff?: (enabled: boolean) => Promise<unknown> | unknown;
  /** Toggles mic/voice/all mute state. */
  setMuted?: (muted: boolean, target: "mic" | "voice" | "all") => Promise<void> | void;
  /** Immediately interrupts any active TTS playback. */
  stopSpeaking?: () => void;
  /** Interrupts any active brain turn. */
  interruptTurn?: () => void;
  /** Installed desktop apps provider (defaults to cached `listApps` from `apps.ts`). */
  listApps?: () => Promise<DesktopApp[]>;
  /** Safe app launcher (defaults to `openApp` from `apps.ts`). */
  openApp?: (id: string) => Promise<DesktopApp>;
  /** Policy context used by `toolVerdict(TOOLS.openApp, ...)`. */
  policyContext?: PolicyContext | (() => PolicyContext);
  /** Optional custom app permission checker overriding `toolVerdict`. */
  checkAppPermission?: (
    app: DesktopApp,
  ) =>
    | Promise<{ decision: "allow" | "ask" | "refuse"; reason?: string }>
    | { decision: "allow" | "ask" | "refuse"; reason?: string };
  /** The build-watch supervisor, for "what are you watching?" and "stop watching". */
  buildWatch?: Pick<BuildWatchSupervisor, "list" | "describe" | "cancel"> | null;
  /** Her standing orders, which "stop watching" can also end. */
  standingOrders?: Pick<StandingOrders, "list" | "cancel"> | null;
  /** His marks ("these two", 8A): only the desktop at his PC has them. */
  marks?: FastVoiceMarks | null;
  /** Synchronous sink receiving the immediate pre-rendered PCM16 earcon audio frame. */
  onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
  /** Non-blocking short-phrase TTS dispatch triggered right after the instant earcon. */
  speakShortPhrase?: (text: string, earcon: EarconKind) => Promise<void> | void;
  /** Telemetry recorder hook called on every handled fast command. */
  onTelemetry?: (telemetry: FastVoiceLatencyTelemetry) => void;
  /** Optional `ANHF v2` `ShmemControlPlane` for `< 20 ms` synchronous epoch-fenced voice stop/barge-in. */
  shmemControlPlane?: ShmemControlPlane | null;
  /** Current execution mode for mode-aware voice barge-in (`idle` | `acting_desktop` | `acting_game_reflex`). */
  actingMode?: VoiceActingMode;
  /** Optional hook releasing an active `ExplicitUserIntentLease` on voice stop/hands-off. */
  releaseLease?: (reason: "voice_stop") => void;
}

/**
 * What a timer command resolves to against the timers running right now. The dry-run preview
 * and the live path both act on this one value, so a preview always names what would happen.
 * `ask` and `decline` change nothing; `fall_through` hands the utterance to the conversation.
 */
export type FastVoiceTimerPlan =
  | { action: "set"; timers: FastVoiceTimerSpec[] }
  /** `remainingMs`: time left on the timer once `addMs` is added. */
  | { action: "extend"; timerId: string; label: string; addMs: number; remainingMs: number }
  | { action: "replace"; timerId: string; label: string; durationMs: number }
  /**
   * A bare edit just after an extend: `addMs` is added instead of `oldAddMs`, counted from the
   * expiry before that extend, leaving `remainingMs`. `sharedUnit`: the unit both amounts were
   * said in, or null when they differ (the old amount is then said in full words).
   */
  | {
      action: "amend_extend";
      timerId: string;
      label: string;
      oldAddMs: number;
      addMs: number;
      remainingMs: number;
      sharedUnit: TimerUnit | null;
    }
  | { action: "cancel"; timerIds: string[]; labels: string[]; all: boolean }
  | { action: "status"; labelQuery: string | null }
  | { action: "ask"; reply: string; candidateIds: string[] }
  | { action: "decline"; reply: string }
  /** "Neither" to her "which one?": say `reply` and change nothing, which is what he asked. */
  | { action: "leave"; reply: string }
  | { action: "unavailable" }
  | { action: "fall_through" };

/** A build watch or standing order her "Which one: …?" named after "stop watching". */
export interface WatchCandidate {
  id: string;
  name: string;
  type: "build" | "order";
}

/**
 * His answer to her "Which one: …?": stop one watch by its id, ask again among the few a name
 * fits, or leave them all as they are.
 */
export type WatchAnswer =
  | { action: "stop"; candidate: WatchCandidate }
  | { action: "ask"; candidates: WatchCandidate[] }
  | { action: "leave" };

export type FastVoiceCommandResult =
  | { matched: false }
  | {
      matched: true;
      ok: boolean;
      commandKind: FastVoiceCommandKind;
      reply: string;
      earcon: EarconKind;
      audioFrame: FastVoiceAudioFrame;
      telemetry: FastVoiceLatencyTelemetry;
      dryRun?: boolean;
      handsOff?: boolean;
      /** The timer set (the first, when several were), extended or changed. */
      timer?: ActiveVoiceTimer;
      /** Every timer a set request created, in the order they were asked for. */
      createdTimers?: ActiveVoiceTimer[];
      cancelledTimers?: ActiveVoiceTimer[];
      activeTimers?: ActiveVoiceTimer[];
      timerPlan?: FastVoiceTimerPlan;
      /** The watches her "Which one: …?" named, in the order she named them. */
      watchCandidates?: WatchCandidate[];
      /** True when the reply is a question and nothing was changed. */
      needsClarification?: boolean;
      muted?: { muted: boolean; target: "mic" | "voice" | "all" };
      launchedApp?: DesktopApp;
      inboxResult?: MissionInboxActResult;
      whereWereWe?: WhereWereWeReport;
    };

export interface FastVoiceTimerManagerOptions {
  /** Path where active timers are durably persisted (`<data>/voice-timers.json`). */
  file: string;
  /** Optional encrypted store sealing timers on disk via `writeFileDurably`. */
  encryptedStore?: EncryptedStore | null;
  /** Called when an active timer expires. */
  onExpired?: (timer: ActiveVoiceTimer, earcon: PreRenderedEarcon) => void;
  /** Optional clock override for deterministic testing. */
  now?: () => number;
}

export type TimerUnit = "h" | "m" | "s";

export interface TimerToken {
  raw: string;
  low: string;
  punct: boolean;
}

export interface TimerNumber {
  value: number;
  end: number;
  /** "a" / "an": a number only when a unit follows ("a minute"). */
  article: boolean;
  /** Written in digits, so a one-letter unit ("5 m") is allowed after it. */
  digits: boolean;
}

export interface TimerAtom {
  amount: number;
  unit: TimerUnit;
  end: number;
  /** Said as "N more UNIT" / "N extra UNIT". */
  more: boolean;
}

export interface TimerDuration {
  ms: number;
  /** The single unit it was said in, or null for a compound ("an hour and twenty minutes"). */
  unit: TimerUnit | null;
  end: number;
  more: boolean;
}

export type TimerItem =
  /** `numeric`: a number that was not read as part of a time ("5" in "5 and 10 minutes"). */
  | { kind: "word"; raw: string; low: string; numeric: boolean }
  | { kind: "punct" }
  | { kind: "time"; ms: number; unit: TimerUnit | null; more: boolean }
  | { kind: "bare"; amount: number }
  | { kind: "correction" }
  | { kind: "split" };

export type TimerWordItem = Extract<TimerItem, { kind: "word" }>;

export interface TimerReference {
  ms: number;
  unit: TimerUnit | null;
}

export type TimerSegmentReading =
  | { kind: "time"; ms: number; unit: TimerUnit | null; label: string | null }
  | { kind: "none" }
  | { kind: "ask"; command: ParsedFastVoiceCommand }
  | { kind: "unreadable" };

export type TimerCommand = Extract<ParsedFastVoiceCommand, { kind: "timer" }>;
