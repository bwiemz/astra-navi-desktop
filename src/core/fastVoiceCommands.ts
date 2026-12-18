import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { listApps, openApp, rankApps, type DesktopApp } from "./apps.ts";
import type { BuildWatchSupervisor } from "./buildWatchSupervisor.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { FastFollowUps, FollowUpReading } from "./fastFollowUps.ts";
import type { GameWatch } from "./gameWatch.ts";
import type {
  MissionInboxActionContext,
  MissionInboxActResult,
  MissionInboxSource,
  MissionInboxStore,
  WhereWereWeReport,
} from "./missionInbox.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "./permissions.ts";
import type { ShmemControlPlane } from "./platform/nativeSubstrate.ts";
import { SealedDocument } from "./sealedFile.ts";
import type { StandingOrders } from "./standingOrders.ts";
import { withoutUnseen } from "./unseen.ts";
import { floatToPcm16le } from "./voice/pcm16.ts";

/**
 * Zero-LLM deterministic local fast-path matcher and executor for everyday voice commands:
 *   - Timers (set / cancel / time remaining, persisted durably via `writeFileDurably`)
 *   - Mute / unmute (mic / voice / all)
 *   - Stop / cancel (immediately interrupts TTS AND stops the bound Mission Inbox task)
 *   - Undo (routes directly to the bound Mission Inbox task's `snapshotUndo` rollback)
 *   - App launch (safely routed through `apps.ts` + permission checks, never raw shell)
 *   - Task / Mission Status & "Where were we?" (instant local readout from Mission Inbox)
 *
 * Pre-renders cached PCM16 earcon cues so Astra emits meaningful sound immediately on EOS
 * (well under 100 ms even while a game is running and CPU cores are busy).
 */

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

/**
 * Single canonical voice command ownership classification shared across desktop (`voiceControl.ts`)
 * and daemon (`voiceAudioHandlers.ts` / `runtime.ts`):
 * - Desktop-local hardware/UI commands (`desktop_local`): local audio mute/unmute, stop speaking,
 *   active local GuidedCoach step controls, desktop UI panels.
 * - Daemon-owned service commands (`daemon_service`): timer set/cancel/list/status, undo,
 *   task_status, handsOff, app_launch, chat.forgetLast, coach.start.
 *   When desktop is attached to a running daemon, pure daemon-owned commands MUST route to the
 *   daemon rather than being consumed locally.
 */
export function classifyVoiceCommandOwnership(
  cmd: VoiceCommandClassifiableInput,
): VoiceCommandOwnershipClassification {
  if (typeof cmd === "object" && cmd !== null) {
    switch (cmd.kind) {
      case "mute":
        return {
          owner: "desktop_local",
          mutating: true,
          requiresDesktopLocalHook: true,
          allowedWhenScreenLocked: cmd.muted === true,
          canonicalCommand: cmd.muted ? "mute.on" : "mute.off",
        };
      case "stop":
        return {
          owner: "desktop_local",
          mutating: true,
          requiresDesktopLocalHook: true,
          allowedWhenScreenLocked: true,
          canonicalCommand: "stop",
        };
      case "timer":
        return {
          owner: "daemon_service",
          mutating: cmd.subcommand !== "status" && cmd.subcommand !== "clarify",
          requiresDesktopLocalHook: false,
          allowedWhenScreenLocked: false,
          canonicalCommand: `timer.${cmd.subcommand}`,
        };
      case "undo":
        return {
          owner: "daemon_service",
          mutating: true,
          requiresDesktopLocalHook: false,
          allowedWhenScreenLocked: false,
          canonicalCommand: "undo",
        };
      case "task_status":
        return {
          owner: "daemon_service",
          mutating: false,
          requiresDesktopLocalHook: false,
          allowedWhenScreenLocked: false,
          canonicalCommand: "task_status",
        };
      case "app_launch":
        return {
          owner: "daemon_service",
          mutating: true,
          requiresDesktopLocalHook: false,
          allowedWhenScreenLocked: false,
          canonicalCommand: "app_launch",
        };
      case "hands_off":
        return {
          owner: "daemon_service",
          mutating: true,
          requiresDesktopLocalHook: true,
          allowedWhenScreenLocked: cmd.enabled === true,
          canonicalCommand: cmd.enabled ? "handsOff.on" : "handsOff.off",
        };
      case "watch":
        // Both name her projects, so neither is said on a locked screen.
        return {
          owner: "daemon_service",
          mutating: cmd.subcommand === "cancel",
          requiresDesktopLocalHook: false,
          allowedWhenScreenLocked: false,
          canonicalCommand: `watch.${cmd.subcommand}`,
        };
      case "mark_selection":
      case "reanchor_marks":
        // Both read his screen or his files: never on a locked screen, and never on words that
        // may be her own read-out. The desktop runs them, since it holds his clipboard.
        return {
          owner: "daemon_service",
          mutating: true,
          requiresDesktopLocalHook: true,
          allowedWhenScreenLocked: false,
          canonicalCommand: cmd.kind === "mark_selection" ? "marks.capture" : "marks.reanchor",
        };
      case "forget_marks":
        // Makes her hold less, so it works on a locked screen and over her read-out.
        return {
          owner: "daemon_service",
          mutating: true,
          requiresDesktopLocalHook: true,
          allowedWhenScreenLocked: true,
          canonicalCommand: "marks.forget",
        };
    }
  }

  const key = String(cmd).trim();
  const lower = key.toLowerCase();
  if (lower === "mute" || lower === "mute.on" || lower === "voice.mute") {
    return {
      owner: "desktop_local",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
      canonicalCommand: key || "mute",
    };
  }
  if (lower === "unmute" || lower === "mute.off") {
    return {
      owner: "desktop_local",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
      canonicalCommand: "mute.off",
    };
  }
  if (lower === "stop") {
    return {
      owner: "desktop_local",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
      canonicalCommand: "stop",
    };
  }
  if (
    lower === "coach.nextstep" ||
    lower === "coach.prevstep" ||
    lower === "coach.repeatstep" ||
    lower === "coach.stop" ||
    lower === "coach.step"
  ) {
    return {
      owner: "desktop_local",
      mutating: false,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
      canonicalCommand: key,
    };
  }
  if (lower === "ui.workbench" || lower === "ui.settings") {
    return {
      owner: "desktop_local",
      mutating: false,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
      canonicalCommand: key,
    };
  }
  if (lower === "handsoff" || lower === "handsoff.on" || lower === "hands_off") {
    return {
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
      canonicalCommand: "handsOff.on",
    };
  }
  if (lower === "handsoff.off") {
    return {
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
      canonicalCommand: "handsOff.off",
    };
  }
  if (
    lower === "timer.status" ||
    lower === "timer.list" ||
    lower === "timer.clarify" ||
    lower === "watch.list" ||
    lower === "task_status"
  ) {
    return {
      owner: "daemon_service",
      mutating: false,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: key,
    };
  }
  if (
    lower === "timer" ||
    lower === "timer.set" ||
    lower === "timer.set_many" ||
    lower === "timer.extend" ||
    lower === "timer.replace" ||
    lower === "timer.cancel"
  ) {
    return {
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: key,
    };
  }
  // Fail-closed default: service-owned mutating command executed by the daemon that owns state.
  return {
    owner: "daemon_service",
    mutating: true,
    requiresDesktopLocalHook: false,
    allowedWhenScreenLocked: false,
    canonicalCommand: key || "unknown",
  };
}

export type EarconKind = "confirm" | "timer_set" | "stopped" | "muted" | "status" | "timer_expired";

export const FAST_VOICE_EARCON_SAMPLE_RATE = 24_000;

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

const EXPLICIT_REFLEX_HALT_RE =
  /^(?:please\s+)?(?:stop|stop\s+that|stop\s+it|pause|pause\s+that|pause\s+it|hands\s*off|freeze|halt|abort|abort\s+that|cancel|cancel\s+that|belay\s+that|止めて|やめて|一時停止|停止|暂停|停下)$/i;

const EXPLICIT_HALT_EDGE_PUNCT_CHARS = new Set([
  ".",
  "!",
  "?",
  ",",
  ";",
  ":",
  "。",
  "！",
  "？",
  "、",
  "…",
  "—",
  "–",
  "\u0022",
  "\u0027",
  "\u0060",
  "~",
  "(",
  ")",
  "[",
  "]",
]);
const EXPLICIT_HALT_WAKE_PREFIX_RE = /^(?:(?:hey|ok(?:ay)?)\s+)?(?:astra|navi)(?:\s*[,!.:;、。]+\s*|\s+)/i;

function trimExplicitHaltEdgePunct(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end) {
    const ch = raw[start] ?? "";
    if (ch <= " " || EXPLICIT_HALT_EDGE_PUNCT_CHARS.has(ch)) start += 1;
    else break;
  }
  while (end > start) {
    const ch = raw[end - 1] ?? "";
    if (ch <= " " || EXPLICIT_HALT_EDGE_PUNCT_CHARS.has(ch)) end -= 1;
    else break;
  }
  return raw.slice(start, end);
}

/** True when a spoken utterance is an explicit halt (*"stop" / "pause" / "hands off"*). */
export function isExplicitReflexHaltUtterance(utterance: string | undefined): boolean {
  if (!utterance) return false;
  let clean = trimExplicitHaltEdgePunct(
    withoutUnseen(utterance.normalize("NFKC"), { instead: "" }).replace(/\s+/g, " ").trim(),
  );
  if (!clean) return false;
  clean = trimExplicitHaltEdgePunct(clean.replace(EXPLICIT_HALT_WAKE_PREFIX_RE, ""));
  return clean.length > 0 && EXPLICIT_REFLEX_HALT_RE.test(clean);
}

/**
 * Mode-aware `< 20 ms` voice barge-in controller (Phase `v7.5`):
 * - Always flushes active TTS immediately (`stopSpeaking?.()`).
 * - In `acting_desktop`: pauses pending clicks (`PAUSED_VOICE` + SHM `VOICE_PAUSE`, bumping `control_epoch`).
 * - In `acting_game_reflex`: keeps dodging autonomously while listening (`reflexContinues: true`)
 *   and halts ONLY on explicit *"stop" / "pause" / "hands off"* (incrementing SHM `control_epoch`
 *   and setting `VOICE_PAUSE | TAKEOVER_ABORT` in `< 20 ms`, typically `< 0.1 ms`!).
 */
export function handleVoiceBargeIn(input: {
  actingMode: VoiceActingMode;
  utterance?: string;
  shmemControlPlane?: ShmemControlPlane | null;
  stopSpeaking?: () => void;
  releaseLease?: (reason: "voice_stop") => void;
  nowMs?: () => number;
}): VoiceBargeInDecision {
  const clock = input.nowMs ?? (() => performance.now());
  const startMs = clock();

  let ttsFlushed = false;
  if (input.stopSpeaking) {
    input.stopSpeaking();
    ttsFlushed = true;
  }

  const explicitHalt = isExplicitReflexHaltUtterance(input.utterance);
  const plane = input.shmemControlPlane ?? null;

  if (input.actingMode === "acting_desktop") {
    const res = plane ? plane.triggerVoiceBargeIn("desktop", explicitHalt) : null;
    if (explicitHalt) {
      input.releaseLease?.("voice_stop");
    }
    return {
      actingMode: input.actingMode,
      ttsFlushed,
      pausedPendingClicks: true,
      reflexContinues: false,
      explicitHalt,
      shmemEpoch: res?.epoch ?? null,
      latencyMs: Math.max(0, clock() - startMs),
    };
  }

  if (input.actingMode === "acting_game_reflex") {
    if (!explicitHalt) {
      return {
        actingMode: input.actingMode,
        ttsFlushed,
        pausedPendingClicks: false,
        reflexContinues: true,
        explicitHalt: false,
        shmemEpoch: plane ? plane.controlEpoch() : null,
        latencyMs: Math.max(0, clock() - startMs),
      };
    }
    const res = plane ? plane.triggerVoiceBargeIn("game_reflex", true) : null;
    input.releaseLease?.("voice_stop");
    return {
      actingMode: input.actingMode,
      ttsFlushed,
      pausedPendingClicks: true,
      reflexContinues: false,
      explicitHalt: true,
      shmemEpoch: res?.epoch ?? null,
      latencyMs: Math.max(0, clock() - startMs),
    };
  }

  return {
    actingMode: "idle",
    ttsFlushed,
    pausedPendingClicks: false,
    reflexContinues: false,
    explicitHalt,
    shmemEpoch: plane ? plane.controlEpoch() : null,
    latencyMs: Math.max(0, clock() - startMs),
  };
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

// ---------- Pre-rendered instant PCM16 earcon cues ----------

interface ToneSegment {
  freqHz: number;
  durationMs: number;
  gain: number;
  gapAfterMs?: number;
}

const EARCON_RECIPES: Readonly<Record<EarconKind, readonly ToneSegment[]>> = {
  confirm: [
    { freqHz: 587.33, durationMs: 42, gain: 0.22, gapAfterMs: 12 },
    { freqHz: 880.0, durationMs: 68, gain: 0.24 },
  ],
  timer_set: [
    { freqHz: 523.25, durationMs: 36, gain: 0.2, gapAfterMs: 10 },
    { freqHz: 659.25, durationMs: 36, gain: 0.22, gapAfterMs: 10 },
    { freqHz: 783.99, durationMs: 60, gain: 0.24 },
  ],
  stopped: [
    { freqHz: 523.25, durationMs: 44, gain: 0.22, gapAfterMs: 10 },
    { freqHz: 349.23, durationMs: 70, gain: 0.22 },
  ],
  muted: [{ freqHz: 329.63, durationMs: 65, gain: 0.2 }],
  status: [
    { freqHz: 493.88, durationMs: 45, gain: 0.2, gapAfterMs: 12 },
    { freqHz: 659.25, durationMs: 55, gain: 0.2 },
  ],
  timer_expired: [
    { freqHz: 880.0, durationMs: 65, gain: 0.26, gapAfterMs: 28 },
    { freqHz: 1046.5, durationMs: 65, gain: 0.26, gapAfterMs: 28 },
    { freqHz: 1318.5, durationMs: 95, gain: 0.28 },
  ],
};

const earconCache = new Map<EarconKind, PreRenderedEarcon>();

function synthesizeEarcon(kind: EarconKind): PreRenderedEarcon {
  const sampleRate = FAST_VOICE_EARCON_SAMPLE_RATE;
  const recipe = EARCON_RECIPES[kind];
  const totalMs = recipe.reduce((acc, seg) => acc + seg.durationMs + (seg.gapAfterMs ?? 0), 0);
  const totalSamples = Math.max(1, Math.round((totalMs / 1000) * sampleRate));
  const samples = new Float32Array(totalSamples);

  let cursor = 0;
  for (const seg of recipe) {
    const count = Math.max(1, Math.round((seg.durationMs / 1000) * sampleRate));
    const fadeSamples = Math.min(Math.floor(count / 3), Math.round(0.008 * sampleRate));
    for (let i = 0; i < count && cursor + i < totalSamples; i += 1) {
      let env = 1;
      if (i < fadeSamples) env = i / Math.max(1, fadeSamples);
      else if (i > count - fadeSamples) env = (count - i) / Math.max(1, fadeSamples);
      const t = i / sampleRate;
      const fundamental = Math.sin(2 * Math.PI * seg.freqHz * t);
      const harmonic = 0.22 * Math.sin(2 * Math.PI * seg.freqHz * 2 * t);
      samples[cursor + i] = (fundamental + harmonic) * seg.gain * env;
    }
    cursor += count + Math.round(((seg.gapAfterMs ?? 0) / 1000) * sampleRate);
  }

  const pcm16le = floatToPcm16le(samples);
  return {
    kind,
    sampleRate,
    channels: 1,
    samples,
    pcm16le,
    durationMs: totalMs,
  };
}

/** Returns a pre-rendered, in-memory cached PCM16 earcon cue with zero disk/model latency. */
export function getFastVoiceEarcon(kind: EarconKind): PreRenderedEarcon {
  let cached = earconCache.get(kind);
  if (!cached) {
    cached = synthesizeEarcon(kind);
    earconCache.set(kind, cached);
  }
  return cached;
}

/** Pre-warms every fast-voice PCM16 earcon cue into RAM so first-sound latency is sub-millisecond. */
export function warmFastVoiceEarcons(): void {
  const kinds: readonly EarconKind[] = [
    "confirm",
    "timer_set",
    "stopped",
    "muted",
    "status",
    "timer_expired",
  ];
  for (const kind of kinds) {
    getFastVoiceEarcon(kind);
  }
}

// ---------- Durable local timer manager ----------

const TimerSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  durationMs: z.number().finite().positive(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

const TimerFileSchema = z.object({
  version: z.literal(1),
  timers: z.array(TimerSchema),
});

const MAX_ACTIVE_TIMERS = 32;
const MAX_TIMER_DURATION_MS = 24 * 60 * 60 * 1000;
const MIN_TIMER_DURATION_MS = 1_000;
const TIMER_POLL_CAP_MS = 30_000;

function labelWords(label: string): string[] {
  return label
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);
}

/** True when the name's words appear together, as whole words, in the label ("pasta" in "pasta sauce", never "tea" in "steak"). */
function labelContainsWords(label: string, name: string): boolean {
  const haystack = labelWords(label);
  const needle = labelWords(name);
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((word, k) => haystack[start + k] === word)) return true;
  }
  return false;
}

/**
 * The timers a spoken name means: an exact name first, else those whose name contains its words
 * as whole words. Status, cancel, edits and answers to "which one?" all match names this one way.
 */
export function timersNamed<T extends { label: string }>(active: readonly T[], name: string): T[] {
  const needle = name.trim().toLowerCase();
  if (!needle) return [...active];
  const exact = active.filter((t) => t.label.toLowerCase() === needle);
  return exact.length > 0 ? exact : active.filter((t) => labelContainsWords(t.label, needle));
}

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

/**
 * Durable timer manager for instant voice timer commands.
 * Persists active timers using `writeFileDurably` and emits live expiration alerts.
 */
export class FastVoiceTimerManager {
  private readonly options: FastVoiceTimerManagerOptions;
  private readonly sealed: SealedDocument | null;
  private timers: ActiveVoiceTimer[] = [];
  private expiredLog: ActiveVoiceTimer[] = [];
  private nextTick: NodeJS.Timeout | null = null;
  private started = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: FastVoiceTimerManagerOptions) {
    this.options = options;
    this.sealed = options.encryptedStore
      ? new SealedDocument(options.file, options.encryptedStore, "voice-timers.enc")
      : null;
  }

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Loads persisted timers from disk and starts scheduling active ones. */
  async start(): Promise<void> {
    if (this.started) return;
    try {
      const raw = this.sealed
        ? await this.sealed.read()
        : await readFile(this.options.file, "utf8");
      if (raw !== null) {
        let parsed: ReturnType<typeof TimerFileSchema.safeParse> | null;
        try {
          parsed = TimerFileSchema.safeParse(JSON.parse(raw));
        } catch {
          parsed = null;
        }
        if (!parsed?.success) {
          // It opened but is not a timer list she can read (damaged, or written by a newer
          // version): she starts with none, and the next save keeps his copy beside the new one.
          this.sealed?.keepAsideOnNextWrite();
          console.warn(
            "[fast-voice-timers] the saved timers could not be read; they are kept aside and she starts with none.",
          );
        } else {
          const now = this.nowMs();
          // Keep unexpired timers; fire timers that expired within the last 5 minutes.
          const recentCutoff = now - 5 * 60_000;
          const active: ActiveVoiceTimer[] = [];
          const missed: ActiveVoiceTimer[] = [];
          for (const t of parsed.data.timers) {
            const exp = Date.parse(t.expiresAt);
            if (!Number.isFinite(exp)) continue;
            if (exp > now) active.push({ ...t });
            else if (exp >= recentCutoff) missed.push({ ...t });
          }
          this.timers = active.slice(0, MAX_ACTIVE_TIMERS);
          for (const m of missed) {
            this.notifyExpired(m);
          }
          if (missed.length > 0 || active.length !== parsed.data.timers.length) {
            void this.persist();
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[fast-voice-timers] could not read saved timers:", error);
      }
    }
    this.started = true;
    this.schedule();
  }

  /** Stops the background scheduler timer cleanly (does not delete persisted timers). */
  stop(): void {
    this.started = false;
    if (this.nextTick) {
      clearTimeout(this.nextTick);
      this.nextTick = null;
    }
  }

  /** Waits for any in-flight durable disk save to settle. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  /** Returns active unexpired timers sorted soonest-first. */
  listActive(): ActiveVoiceTimer[] {
    const now = this.nowMs();
    return this.timers
      .filter((t) => Date.parse(t.expiresAt) > now)
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
      .map((t) => ({ ...t }));
  }

  /** Returns timers that have expired during this session (newest last). */
  listExpired(): ActiveVoiceTimer[] {
    return this.expiredLog.map((t) => ({ ...t }));
  }

  /**
   * Creates and schedules a timer in memory immediately (< 0.1 ms) and kicks off
   * durable disk persistence via `writeFileDurably`.
   */
  setTimer(durationMs: number, rawLabel?: string): ActiveVoiceTimer {
    // Overdue timers the scheduler has not reached yet still fill slots: fire them (they are due)
    // before counting, so the cap below never pushes out a timer that is still running.
    if (this.timers.length >= MAX_ACTIVE_TIMERS) this.tick();
    const clampedMs = Math.max(
      MIN_TIMER_DURATION_MS,
      Math.min(MAX_TIMER_DURATION_MS, Math.round(durationMs)),
    );
    const label = (rawLabel ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "timer";
    const now = this.nowMs();
    const timer: ActiveVoiceTimer = {
      id: `tmr-${randomBytes(4).toString("hex")}`,
      label,
      durationMs: clampedMs,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + clampedMs).toISOString(),
    };
    this.timers.push(timer);
    // Last resort for direct callers only: voice requests are refused before reaching the cap
    // (`planTimerCommand`), so they never evict a running timer.
    if (this.timers.length > MAX_ACTIVE_TIMERS) {
      this.timers.shift();
    }
    this.started = true;
    this.schedule();
    void this.persist();
    return { ...timer };
  }

  /** Cancels matching active timers (by label, all, or soonest active timer) and persists durably. */
  cancelTimer(labelQuery?: string | null, all = false): ActiveVoiceTimer[] {
    const active = this.listActive();
    if (active.length === 0) return [];
    let toRemove: ActiveVoiceTimer[];
    if (all) {
      toRemove = active;
    } else if (labelQuery && labelQuery.trim()) {
      toRemove = timersNamed(active, labelQuery);
    } else {
      const first = active[0];
      toRemove = first ? [first] : [];
    }
    if (toRemove.length === 0) return [];
    const dropIds = new Set(toRemove.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dropIds.has(t.id));
    this.schedule();
    void this.persist();
    return toRemove;
  }

  /** Cancels exactly the active timers with these ids and persists durably. */
  cancelTimersById(ids: readonly string[]): ActiveVoiceTimer[] {
    const wanted = new Set(ids);
    const toRemove = this.listActive().filter((t) => wanted.has(t.id));
    if (toRemove.length === 0) return [];
    const dropIds = new Set(toRemove.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dropIds.has(t.id));
    this.schedule();
    void this.persist();
    return toRemove;
  }

  /** Time left on an active timer by this manager's clock (0 once it is due). */
  remainingMsOf(timer: ActiveVoiceTimer): number {
    return Math.max(0, Date.parse(timer.expiresAt) - this.nowMs());
  }

  /**
   * Adds time to one active timer, keeping its id and label, and persists durably. Returns null,
   * changing nothing, when the timer is gone or the time left would fall outside the limits.
   */
  extendTimer(id: string, addMs: number): ActiveVoiceTimer | null {
    const now = this.nowMs();
    const index = this.timers.findIndex((t) => t.id === id && Date.parse(t.expiresAt) > now);
    const current = this.timers[index];
    if (!current) return null;
    const add = Math.round(addMs);
    const expiresAtMs = Date.parse(current.expiresAt) + add;
    if (add < MIN_TIMER_DURATION_MS || expiresAtMs - now > MAX_TIMER_DURATION_MS) return null;
    const updated: ActiveVoiceTimer = {
      ...current,
      durationMs: current.durationMs + add,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    this.timers[index] = updated;
    this.schedule();
    void this.persist();
    return { ...updated };
  }

  /**
   * Restarts one active timer at a new duration from now, keeping its id and label, and persists
   * durably. Returns null, changing nothing, when the timer is gone or the duration is out of range.
   */
  replaceTimer(id: string, durationMs: number): ActiveVoiceTimer | null {
    const now = this.nowMs();
    const index = this.timers.findIndex((t) => t.id === id && Date.parse(t.expiresAt) > now);
    const current = this.timers[index];
    if (!current) return null;
    const ms = Math.round(durationMs);
    if (ms < MIN_TIMER_DURATION_MS || ms > MAX_TIMER_DURATION_MS) return null;
    const updated: ActiveVoiceTimer = {
      ...current,
      durationMs: ms,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ms).toISOString(),
    };
    this.timers[index] = updated;
    this.schedule();
    void this.persist();
    return { ...updated };
  }

  /** Formats remaining time for matching active timer(s) in crisp spoken English. */
  remainingSummary(labelQuery?: string | null): string {
    const now = this.nowMs();
    let active = this.listActive();
    if (labelQuery && labelQuery.trim()) {
      active = timersNamed(active, labelQuery);
      if (active.length === 0) {
        return `No active timer matching "${labelQuery.trim()}".`;
      }
    }
    if (active.length === 0) return "No timers are running.";
    if (active.length === 1) {
      const first = active[0];
      if (!first) return "No timers are running.";
      const leftMs = Math.max(0, Date.parse(first.expiresAt) - now);
      const name = first.label === "timer" ? "the timer" : `the ${first.label} timer`;
      return `${formatDurationWords(leftMs)} left on ${name}.`;
    }
    const items = active.slice(0, 4).map((t) => {
      const leftMs = Math.max(0, Date.parse(t.expiresAt) - now);
      return `${t.label}: ${formatDurationWords(leftMs)}`;
    });
    return `${active.length} timers running — ${items.join("; ")}.`;
  }

  /** Manually triggers a clock check (useful in deterministic clock tests). */
  tick(): ActiveVoiceTimer[] {
    const now = this.nowMs();
    const due = this.timers.filter((t) => Date.parse(t.expiresAt) <= now);
    if (due.length === 0) {
      this.schedule();
      return [];
    }
    const dueIds = new Set(due.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dueIds.has(t.id));
    for (const timer of due) {
      this.notifyExpired(timer);
    }
    this.schedule();
    void this.persist();
    return due.map((t) => ({ ...t }));
  }

  private notifyExpired(timer: ActiveVoiceTimer): void {
    this.expiredLog.push({ ...timer });
    if (this.expiredLog.length > 40) this.expiredLog.shift();
    try {
      this.options.onExpired?.({ ...timer }, getFastVoiceEarcon("timer_expired"));
    } catch (error) {
      console.warn("[fast-voice-timers] onExpired listener failed:", error);
    }
  }

  private schedule(): void {
    if (this.nextTick) {
      clearTimeout(this.nextTick);
      this.nextTick = null;
    }
    if (!this.started || this.timers.length === 0) return;
    const soonest = this.timers.reduce<number>(
      (min, t) => Math.min(min, Date.parse(t.expiresAt)),
      Infinity,
    );
    if (!Number.isFinite(soonest)) return;
    const waitMs = Math.max(0, Math.min(soonest - this.nowMs(), TIMER_POLL_CAP_MS));
    this.nextTick = setTimeout(() => {
      this.tick();
    }, waitMs);
    this.nextTick.unref();
  }

  private persist(): Promise<void> {
    const payload = `${JSON.stringify({ version: 1, timers: this.timers }, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(this.options.file), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.options.file, payload);
      })
      .catch((error: unknown) => {
        console.warn("[fast-voice-timers] could not save timers:", error);
      });
    return this.writeChain;
  }
}

// ---------- Duration formatting ----------

export function formatDurationWords(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (seconds > 0 && hours === 0) {
    parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  }
  return parts.join(" ") || "0 seconds";
}

/** "a", "a and b", "a, b and c". */
function joinSpoken(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;
}

// ---------- Timer request understanding ----------
//
// A spoken timer request is read as a sequence of times, corrections and request boundaries,
// never by adding up every time it contains: "ten minutes, actually make that fifteen" is one
// 15-minute timer, "a minute and a half" is 90 seconds, "five minutes and another for ten" is
// two timers. What does not read cleanly is asked about (with no effects) or left to the
// conversation path, rather than turned into a wrong timer.

export type TimerUnit = "h" | "m" | "s";

const TIMER_UNIT_MS: Readonly<Record<TimerUnit, number>> = { h: 3_600_000, m: 60_000, s: 1_000 };
const TIMER_UNIT_RANK: Readonly<Record<TimerUnit, number>> = { h: 3, m: 2, s: 1 };

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const TENS_WORDS: ReadonlySet<string> = new Set([
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
]);

interface TimerToken {
  raw: string;
  low: string;
  punct: boolean;
}

const TIMER_TOKEN_RE = /\d+\.\d+|[a-z0-9]+(?:['-][a-z0-9]+)*|[,;:.!?]/gi;

function tokenizeTimerText(text: string): TimerToken[] {
  const tokens: TimerToken[] = [];
  for (const match of text.replace(/[‘’]/g, "'").matchAll(TIMER_TOKEN_RE)) {
    const raw = match[0];
    tokens.push({ raw, low: raw.toLowerCase(), punct: /^[,;:.!?]$/.test(raw) });
  }
  return tokens;
}

function lowAt(tokens: readonly TimerToken[], index: number): string {
  return tokens[index]?.low ?? "";
}

interface TimerNumber {
  value: number;
  end: number;
  /** "a" / "an": a number only when a unit follows ("a minute"). */
  article: boolean;
  /** Written in digits, so a one-letter unit ("5 m") is allowed after it. */
  digits: boolean;
}

function onesValue(word: string): number | null {
  const value = WORD_NUMBERS[word];
  return value !== undefined && value >= 1 && value <= 9 ? value : null;
}

function readTimerNumber(tokens: readonly TimerToken[], i: number): TimerNumber | null {
  const tok = tokens[i];
  if (!tok || tok.punct) return null;
  const word = tok.low;
  if (/^\d+(?:\.\d+)?$/.test(word)) {
    return { value: Number(word), end: i + 1, article: false, digits: true };
  }
  if (word === "a" || word === "an") {
    if (lowAt(tokens, i + 1) === "couple") {
      const end = lowAt(tokens, i + 2) === "of" ? i + 3 : i + 2;
      return { value: 2, end, article: false, digits: false };
    }
    return { value: 1, end: i + 1, article: true, digits: false };
  }
  const hyphenated = /^([a-z]+)-([a-z]+)$/.exec(word);
  if (hyphenated) {
    const tensWord = hyphenated[1] ?? "";
    const tens = WORD_NUMBERS[tensWord];
    const ones = onesValue(hyphenated[2] ?? "");
    return TENS_WORDS.has(tensWord) && tens !== undefined && ones !== null
      ? { value: tens + ones, end: i + 1, article: false, digits: false }
      : null;
  }
  const value = WORD_NUMBERS[word];
  if (value === undefined) return null;
  if (TENS_WORDS.has(word)) {
    const ones = onesValue(lowAt(tokens, i + 1));
    if (ones !== null) return { value: value + ones, end: i + 2, article: false, digits: false };
  }
  return { value, end: i + 1, article: false, digits: false };
}

function timerUnitOf(word: string, afterDigits: boolean): TimerUnit | null {
  if (/^(?:hours?|hrs?)$/.test(word)) return "h";
  if (/^(?:minutes?|mins?)$/.test(word)) return "m";
  if (/^(?:seconds?|secs?)$/.test(word)) return "s";
  if (afterDigits && (word === "h" || word === "m" || word === "s")) return word;
  return null;
}

function readTimerUnit(
  tokens: readonly TimerToken[],
  i: number,
  afterDigits: boolean,
): TimerUnit | null {
  const tok = tokens[i];
  return tok && !tok.punct ? timerUnitOf(tok.low, afterDigits) : null;
}

function isAndAHalf(tokens: readonly TimerToken[], i: number): boolean {
  return (
    lowAt(tokens, i) === "and" && lowAt(tokens, i + 1) === "a" && lowAt(tokens, i + 2) === "half"
  );
}

interface TimerAtom {
  amount: number;
  unit: TimerUnit;
  end: number;
  /** Said as "N more UNIT" / "N extra UNIT". */
  more: boolean;
}

const GLUED_DURATION_RE = /^(\d+(?:\.\d+)?)(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)$/;
const HYPHENATED_DURATION_RE =
  /^([a-z0-9]+(?:-[a-z]+)?)-(hours?|hrs?|minutes?|mins?|seconds?|secs?)$/;

/** "5-minute", "ten-minute", "twenty-five-minute", as speech-to-text often writes them. */
function readHyphenatedDuration(word: string): { amount: number; unit: TimerUnit } | null {
  const match = HYPHENATED_DURATION_RE.exec(word);
  if (!match) return null;
  const amountWord = match[1] ?? "";
  const num = readTimerNumber([{ raw: amountWord, low: amountWord, punct: false }], 0);
  const unit = timerUnitOf(match[2] ?? "", false);
  return num && num.end === 1 && !num.article && unit ? { amount: num.value, unit } : null;
}

/** One amount in one unit: "ten minutes", "a minute and a half", "two and a half hours", "half an hour", "10min". */
function readTimerAtom(tokens: readonly TimerToken[], i: number): TimerAtom | null {
  const tok = tokens[i];
  if (!tok || tok.punct) return null;
  const halfAt =
    (tok.low === "a" || tok.low === "an") && lowAt(tokens, i + 1) === "half" ? i + 1 : i;
  if (lowAt(tokens, halfAt) === "half") {
    const article = lowAt(tokens, halfAt + 1);
    const unitAt = article === "a" || article === "an" ? halfAt + 2 : halfAt + 1;
    const unit = readTimerUnit(tokens, unitAt, false);
    return unit ? { amount: 0.5, unit, end: unitAt + 1, more: false } : null;
  }
  let amount: number;
  let unit: TimerUnit | null;
  let end: number;
  let more = false;
  const glued = GLUED_DURATION_RE.exec(tok.low);
  const hyphenated = glued ? null : readHyphenatedDuration(tok.low);
  if (glued) {
    amount = Number(glued[1]);
    unit = timerUnitOf(glued[2] ?? "", true);
    end = i + 1;
  } else if (hyphenated) {
    ({ amount, unit } = hyphenated);
    end = i + 1;
  } else {
    const num = readTimerNumber(tokens, i);
    if (!num) return null;
    let at = num.end;
    if (!num.article && isAndAHalf(tokens, at)) {
      const halfUnit = readTimerUnit(tokens, at + 3, false);
      return halfUnit
        ? { amount: num.value + 0.5, unit: halfUnit, end: at + 4, more: false }
        : null;
    }
    const filler = lowAt(tokens, at);
    if ((filler === "more" || filler === "extra") && readTimerUnit(tokens, at + 1, num.digits)) {
      more = true;
      at += 1;
    }
    amount = num.value;
    unit = readTimerUnit(tokens, at, num.digits);
    end = at + 1;
    // "a second one" / "a second timer" asks for another timer, not for one second.
    if (num.article && unit === "s" && ["one", "timer"].includes(lowAt(tokens, end))) return null;
  }
  if (!unit) return null;
  if (isAndAHalf(tokens, end)) {
    amount += 0.5;
    end += 3;
  }
  return { amount, unit, end, more };
}

interface TimerDuration {
  ms: number;
  /** The single unit it was said in, or null for a compound ("an hour and twenty minutes"). */
  unit: TimerUnit | null;
  end: number;
  more: boolean;
}

/** A time, joining parts in falling units into one: "one hour and twenty minutes" is 80 minutes. */
function readTimerDuration(tokens: readonly TimerToken[], i: number): TimerDuration | null {
  const first = readTimerAtom(tokens, i);
  if (!first) return null;
  let ms = first.amount * TIMER_UNIT_MS[first.unit];
  let { end, more } = first;
  let last = first;
  let parts = 1;
  for (;;) {
    let at = end;
    if (lowAt(tokens, at) === ",") at += 1;
    if (lowAt(tokens, at) === "and") at += 1;
    const next = startsAnotherTimer(tokens, at) ? null : readTimerAtom(tokens, at);
    if (
      !next ||
      !Number.isInteger(last.amount) ||
      TIMER_UNIT_RANK[next.unit] >= TIMER_UNIT_RANK[last.unit]
    ) {
      break;
    }
    ms += next.amount * TIMER_UNIT_MS[next.unit];
    end = next.end;
    more = more || next.more;
    last = next;
    parts += 1;
  }
  return { ms, unit: parts === 1 ? first.unit : null, end, more };
}

/** A number with no unit, accepted only right after a correction or "another (one) for". */
function readBareAmount(
  tokens: readonly TimerToken[],
  i: number,
): { amount: number; end: number } | null {
  const num = readTimerNumber(tokens, i);
  if (!num || num.article) return null;
  if (isAndAHalf(tokens, num.end)) return { amount: num.value + 0.5, end: num.end + 3 };
  return { amount: num.value, end: num.end };
}

const PAUSE_WORDS: readonly (readonly string[])[] = [["wait"], ["hold", "on"], ["hang", "on"]];
const PAUSE_SPANS: readonly (readonly string[])[] = [
  ["a", "second"],
  ["a", "sec"],
  ["a", "minute"],
  ["a", "moment"],
  ["one", "second"],
  ["one", "sec"],
  ["one", "minute"],
];

/**
 * Words that take back the time said before them: "actually make that", "no", "I mean". A pause
 * that names a unit ("wait a second", "hold on a minute") is hesitation, never a time.
 */
const CORRECTION_LEADS: readonly (readonly string[])[] = [
  ["actually"],
  ["no"],
  ["nope"],
  ...PAUSE_WORDS,
  ...PAUSE_WORDS.flatMap((pause) => PAUSE_SPANS.map((span) => [...pause, ...span])),
  ...PAUSE_SPANS.map((span) => ["just", ...span]),
  ["sorry"],
  ["oops"],
  ["or", "rather"],
  ["rather"],
  ["scratch", "that"],
  ["correction"],
  ["i", "mean"],
  ["i", "meant"],
  ["make", "that"],
  ["make", "it"],
  ["change", "that", "to"],
  ["change", "it", "to"],
  ["let's", "do"],
  ["let's", "say"],
  ["let's", "make", "it"],
  ["lets", "do"],
  ["lets", "say"],
];

/** Words that may follow a correction before the new time: "actually, set it to ...". */
const CORRECTION_TAILS: readonly (readonly string[])[] = [
  ["set", "it", "to"],
  ["set", "it", "for"],
  ["do"],
  ["it's"],
  ["its"],
  ["that's"],
  ["to"],
  ["for"],
  ["um"],
  ["uh"],
];

function phraseLengthAt(
  tokens: readonly TimerToken[],
  i: number,
  phrases: readonly (readonly string[])[],
): number {
  let best = 0;
  for (const phrase of phrases) {
    if (phrase.length > best && phrase.every((word, k) => lowAt(tokens, i + k) === word)) {
      best = phrase.length;
    }
  }
  return best;
}

/**
 * Length of a correction lead at `i`, or 0. "make that" / "make it" followed by a timer's name
 * ("make that pasta timer 12 minutes") is an edit of that timer, not a correction.
 */
function correctionLeadAt(tokens: readonly TimerToken[], i: number): number {
  const length = phraseLengthAt(tokens, i, CORRECTION_LEADS);
  if (length < 2 || lowAt(tokens, i + length - 2) !== "make") return length;
  for (let k = i + length; k < i + length + 4; k += 1) {
    const tok = tokens[k];
    if (!tok || tok.punct) break;
    if (tok.low === "timer") return 0;
    if (readTimerNumber(tokens, k)?.article === false) break;
  }
  return length;
}

/** Reads a run of correction words starting at `i`; returns where it ends, or null. */
function readCorrection(tokens: readonly TimerToken[], i: number): number | null {
  const lead = correctionLeadAt(tokens, i);
  if (lead === 0) return null;
  let end = i + lead;
  for (;;) {
    let at = end;
    while (tokens[at]?.punct) at += 1;
    const length = correctionLeadAt(tokens, at) || phraseLengthAt(tokens, at, CORRECTION_TAILS);
    if (length === 0) break;
    end = at + length;
  }
  return end;
}

const SPLIT_JOINERS: ReadonlySet<string> = new Set([",", "and", "plus", "then", "also"]);
const SPLIT_VERBS: ReadonlySet<string> = new Set(["set", "start", "add", "make", "create", "put"]);

/** True when a second timer starts at `at`: "another", "a second", "one for", "a pasta timer". */
function startsAnotherTimer(tokens: readonly TimerToken[], at: number): boolean {
  const first = lowAt(tokens, at);
  const second = lowAt(tokens, at + 1);
  if (first === "another") return true;
  if (first === "a" && (second === "second" || second === "2nd")) {
    return ["one", "timer", "for", "called", "named"].includes(lowAt(tokens, at + 2));
  }
  if (first === "one" && ["for", "of", "called", "named"].includes(second)) return true;
  if (first === "one" && second === "more") {
    return ["timer", "for", "called", "named", "one"].includes(lowAt(tokens, at + 2));
  }
  if (first === "a" || first === "an" || first === "one") {
    for (let k = at + 1; k <= at + 4; k += 1) {
      const tok = tokens[k];
      if (!tok || tok.punct || tok.low === "and") return false;
      if (tok.low === "timer") return true;
    }
  }
  return false;
}

/** Reads a boundary between two timer requests ("and another for ..."); returns where the next starts. */
function readTimerSplit(tokens: readonly TimerToken[], i: number): number | null {
  const first = lowAt(tokens, i);
  if (first !== "," && first !== "and" && first !== "plus" && first !== "then") return null;
  let at = i;
  while (SPLIT_JOINERS.has(lowAt(tokens, at))) at += 1;
  if (SPLIT_VERBS.has(lowAt(tokens, at))) at += 1;
  return startsAnotherTimer(tokens, at) ? at : null;
}

type TimerItem =
  /** `numeric`: a number that was not read as part of a time ("5" in "5 and 10 minutes"). */
  | { kind: "word"; raw: string; low: string; numeric: boolean }
  | { kind: "punct" }
  | { kind: "time"; ms: number; unit: TimerUnit | null; more: boolean }
  | { kind: "bare"; amount: number }
  | { kind: "correction" }
  | { kind: "split" };

type TimerWordItem = Extract<TimerItem, { kind: "word" }>;

function scanTimerItems(tokens: readonly TimerToken[], allowSplits: boolean): TimerItem[] {
  const items: TimerItem[] = [];
  let i = 0;
  let splits = 0;
  let bareAllowed = false;
  while (i < tokens.length) {
    const split = allowSplits ? readTimerSplit(tokens, i) : null;
    if (split !== null) {
      items.push({ kind: "split" });
      splits += 1;
      bareAllowed = false;
      i = split;
      continue;
    }
    const correction = readCorrection(tokens, i);
    if (correction !== null) {
      items.push({ kind: "correction" });
      bareAllowed = true;
      i = correction;
      continue;
    }
    const time = readTimerDuration(tokens, i);
    if (time) {
      items.push({ kind: "time", ms: time.ms, unit: time.unit, more: time.more });
      bareAllowed = false;
      i = time.end;
      continue;
    }
    const bare = bareAllowed ? readBareAmount(tokens, i) : null;
    if (bare) {
      items.push({ kind: "bare", amount: bare.amount });
      bareAllowed = false;
      i = bare.end;
      continue;
    }
    const tok = tokens[i];
    if (!tok) break;
    if (tok.punct) {
      items.push({ kind: "punct" });
    } else {
      const numeric = readTimerNumber(tokens, i)?.article === false;
      items.push({ kind: "word", raw: tok.raw, low: tok.low, numeric });
      bareAllowed = splits > 0 && (tok.low === "for" || tok.low === "of");
    }
    i += 1;
  }
  return items;
}

/** Words that never belong to a timer's name. */
const LABEL_STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "my",
  "our",
  "your",
  "me",
  "us",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "for",
  "of",
  "to",
  "on",
  "in",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "but",
  "so",
  "then",
  "also",
  "because",
  "as",
  "if",
  "until",
  "till",
  "when",
  "while",
  "please",
  "thanks",
  "thank",
  "you",
  "now",
  "timer",
  "timers",
  "set",
  "start",
  "put",
  "add",
  "create",
  "make",
  "run",
  "begin",
  "give",
  "another",
  "second",
  "new",
  "quick",
  "short",
  "long",
  "countdown",
  "more",
  "extra",
  "one",
  "um",
  "uh",
  "er",
  "hmm",
  "okay",
  "ok",
  "well",
  "just",
  "called",
  "named",
  "labeled",
  "labelled",
  "is",
  "are",
  "was",
  "be",
  "i",
  "i'm",
  "im",
  "up",
  "again",
  "instead",
  "actually",
  "no",
  "wait",
  "right",
  "away",
]);
const LABEL_LEAD_WORDS: ReadonlySet<string> = new Set(["the", "my", "our", "your"]);
const LABEL_NAMING_WORDS: ReadonlySet<string> = new Set(["called", "named", "labeled", "labelled"]);
const LABEL_INTRO_WORDS: ReadonlySet<string> = new Set(["for", ...LABEL_NAMING_WORDS]);
const REQUEST_OPENERS: ReadonlySet<string> = new Set([
  "another",
  "one",
  "a",
  "an",
  "second",
  "2nd",
  "more",
  "timer",
]);
const TIMER_TRAILING_FILLERS: ReadonlySet<string> = new Set([
  "please",
  "thanks",
  "thank",
  "you",
  "now",
  "right",
  "away",
  "ok",
  "okay",
  "instead",
]);
const GENERIC_TIMER_NAMES: ReadonlySet<string> = new Set([
  "active",
  "current",
  "running",
  "next",
  "last",
  "only",
  "that",
  "this",
]);

function isLabelWord(item: TimerItem | undefined): item is TimerWordItem {
  return item?.kind === "word" && !LABEL_STOP_WORDS.has(item.low);
}

/** Up to three name words from `start`, after an optional "the" / "my". */
function readLabelAt(
  items: readonly TimerItem[],
  start: number,
): { label: string; end: number } | null {
  const isLeadWord = (item: TimerItem | undefined): boolean =>
    item?.kind === "word" && LABEL_LEAD_WORDS.has(item.low);
  let at = start;
  while (isLeadWord(items[at])) at += 1;
  const words: string[] = [];
  while (words.length < 3) {
    const item = items[at];
    if (!isLabelWord(item)) break;
    words.push(item.raw);
    at += 1;
  }
  return words.length > 0 ? { label: words.join(" "), end: at } : null;
}

/** The timer's name in one request: "called tea", "for the pasta", "a pasta timer". */
function extractTimerLabel(items: readonly TimerItem[]): string | null {
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (item?.kind === "word" && LABEL_NAMING_WORDS.has(item.low)) {
      const named = readLabelAt(items, k + 1);
      if (named) return named.label;
    }
  }
  let opensRequest = true;
  let previous: TimerItem | undefined;
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (!item || item.kind === "punct") continue;
    if (item.kind === "word" && item.low === "for") {
      const afterTime =
        previous?.kind === "time" ||
        previous?.kind === "bare" ||
        (previous?.kind === "word" && previous.low === "timer");
      if (afterTime || opensRequest) {
        const forLabel = readLabelAt(items, k + 1);
        if (forLabel) return forLabel.label;
      }
    }
    opensRequest = opensRequest && item.kind === "word" && REQUEST_OPENERS.has(item.low);
    previous = item;
  }
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (item?.kind !== "word" || item.low !== "timer") continue;
    const words: string[] = [];
    for (let back = k - 1; back >= 0 && words.length < 3; back -= 1) {
      const before = items[back];
      if (!isLabelWord(before)) break;
      words.unshift(before.raw);
    }
    if (words.length > 0) return words.join(" ");
  }
  return null;
}

/** After the final time, only a name ("for the pasta", "pasta timer") and politeness may follow. */
function trailingReadsAsLabel(items: readonly TimerItem[], start: number): boolean {
  let at = start;
  const skipPunct = (): void => {
    while (items[at]?.kind === "punct") at += 1;
  };
  skipPunct();
  let probe = at;
  while (probe - at < 3 && isLabelWord(items[probe])) probe += 1;
  const timerWord = items[probe];
  if (timerWord?.kind === "word" && (timerWord.low === "timer" || timerWord.low === "timers")) {
    at = probe + 1;
  }
  skipPunct();
  const intro = items[at];
  const forWhom = items[at + 1];
  if (
    intro?.kind === "word" &&
    intro.low === "for" &&
    forWhom?.kind === "word" &&
    (forWhom.low === "me" || forWhom.low === "us")
  ) {
    at += 2;
  } else if (intro?.kind === "word" && LABEL_INTRO_WORDS.has(intro.low)) {
    const label = readLabelAt(items, at + 1);
    if (!label) return false;
    at = label.end;
  }
  for (; at < items.length; at += 1) {
    const item = items[at];
    if (item?.kind === "punct") continue;
    if (item?.kind === "word" && TIMER_TRAILING_FILLERS.has(item.low)) continue;
    return false;
  }
  return true;
}

function clarifyTimer(reason: FastVoiceTimerClarifyReason, reply: string): ParsedFastVoiceCommand {
  return { kind: "timer", subcommand: "clarify", reason, reply };
}

export const UNCLEAR_CORRECTION_REPLY =
  "I couldn't tell which time you meant, so I didn't change anything. Please say it again.";

function unclearSplitReply(heard: readonly number[]): string {
  if (heard.length < 2) return UNCLEAR_CORRECTION_REPLY;
  return `I heard ${joinSpoken(heard.map(formatDurationWords))}. Is that one timer or ${heard.length}? Please say it again.`;
}

/** "5 and 10 minutes", "10 or 15 minutes", "5 to 10 minutes": a number left hanging before a time. */
function hasDanglingNumberBeforeTime(items: readonly TimerItem[]): boolean {
  return items.some((item, k) => {
    if (item.kind !== "word" || !item.numeric) return false;
    const joiner = items[k + 1];
    const joined =
      joiner?.kind === "punct" ||
      (joiner?.kind === "word" &&
        (joiner.low === "and" || joiner.low === "or" || joiner.low === "to"));
    return joined && items[k + 2]?.kind === "time";
  });
}

interface TimerReference {
  ms: number;
  unit: TimerUnit | null;
}

/**
 * What a unit-less number means, in the unit of `reference` (the time it corrects, or the request
 * before it). Null when that is unclear: the reference mixed units, or the result would be over ten
 * times larger or smaller than the reference ("an hour, no make it 20" is not 20 hours).
 */
function bareTimeFrom(amount: number, reference: TimerReference): number | null {
  if (!reference.unit) return null;
  const ms = amount * TIMER_UNIT_MS[reference.unit];
  const ratio = ms / reference.ms;
  return ratio >= 0.1 && ratio <= 10 ? ms : null;
}

/** "five more", "5 minutes extra": time added, not a new length. */
const TIMER_MORE_WORDS: ReadonlySet<string> = new Set(["more", "extra"]);

/** The unit a time was said in, or null when it is not a whole number of it ("a minute and a half"). */
function wholeUnitOf(ms: number, unit: TimerUnit | null): TimerUnit | null {
  return unit !== null && Number.isInteger(ms / TIMER_UNIT_MS[unit]) ? unit : null;
}

/**
 * Reads `text` as nothing but a time value: a time ("15 minutes", used as said), a bare number
 * ("fifteen", in the unit of `reference`; see `bareTimeFrom`), either one with "more" ("five
 * more", "5 more minutes"). `unit` is the unit it was said in, or null when mixed. Null when the
 * text is anything else; `{ unclear: true }` for a bare number that cannot be placed.
 */
export function readTimeValue(
  text: string,
  reference?: { ms: number; unit: TimerUnit | null },
): { ms: number; unit: TimerUnit | null; more: boolean } | { unclear: true } | null {
  const tokens = tokenizeTimerText(text);
  while (tokens.at(-1)?.punct) tokens.pop();
  if (tokens.length === 0) return null;
  const time = readTimerDuration(tokens, 0);
  if (time) {
    const trailingMore = !time.more && TIMER_MORE_WORDS.has(lowAt(tokens, time.end));
    if (time.end + (trailingMore ? 1 : 0) !== tokens.length) return null;
    return {
      ms: Math.round(time.ms),
      unit: wholeUnitOf(time.ms, time.unit),
      more: time.more || trailingMore,
    };
  }
  const bare = readBareAmount(tokens, 0);
  if (!bare) return null;
  const more = TIMER_MORE_WORDS.has(lowAt(tokens, bare.end));
  if (bare.end + (more ? 1 : 0) !== tokens.length) return null;
  const ms = reference ? bareTimeFrom(bare.amount, reference) : null;
  if (ms === null || !reference) return { unclear: true };
  return { ms: Math.round(ms), unit: reference.unit, more };
}

/**
 * The unit of the one time said in `text`, kept for a later bare number. Null when it says no
 * time, more than one (a corrected time counts as another), or a mixed one.
 */
export function spokenTimeUnit(text: string): TimerUnit | null {
  const times = scanTimerItems(tokenizeTimerText(text), false).filter(
    (item) => item.kind === "time" || item.kind === "bare",
  );
  const [only] = times;
  return times.length === 1 && only?.kind === "time" ? wholeUnitOf(only.ms, only.unit) : null;
}

type TimerSegmentReading =
  | { kind: "time"; ms: number; unit: TimerUnit | null; label: string | null }
  | { kind: "none" }
  | { kind: "ask"; command: ParsedFastVoiceCommand }
  | { kind: "unreadable" };

/**
 * Reads one timer request. Each later time must be introduced by a correction, which replaces
 * the time before it; two times with nothing between them is unclear and asks. A bare number
 * takes its unit from the time it corrects, or from `previous`, the request before (undefined
 * when there is none); see `bareTimeFrom`.
 */
function readTimerSegment(
  items: readonly TimerItem[],
  previous: TimerReference | undefined,
): TimerSegmentReading {
  const heard = items.flatMap((item) => (item.kind === "time" ? [item.ms] : []));
  if (hasDanglingNumberBeforeTime(items)) {
    return { kind: "ask", command: clarifyTimer("unclear_split", UNCLEAR_CORRECTION_REPLY) };
  }
  let current: { ms: number; unit: TimerUnit | null; at: number } | null = null;
  let correctionAt = -1;
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (!item) continue;
    if (item.kind === "correction") {
      if (current) correctionAt = k;
      continue;
    }
    if (item.kind !== "time" && item.kind !== "bare") continue;
    if (current && correctionAt < 0) {
      return { kind: "ask", command: clarifyTimer("unclear_split", unclearSplitReply(heard)) };
    }
    let ms: number;
    let unit: TimerUnit | null;
    if (item.kind === "time") {
      ms = item.ms;
      unit = item.unit;
    } else {
      const reference: TimerReference | undefined = current ?? previous;
      if (!reference) return { kind: "unreadable" };
      const resolved = bareTimeFrom(item.amount, reference);
      if (resolved === null) {
        return {
          kind: "ask",
          command: clarifyTimer("unclear_correction", UNCLEAR_CORRECTION_REPLY),
        };
      }
      ms = resolved;
      unit = reference.unit;
    }
    current = { ms, unit, at: k };
    correctionAt = -1;
  }
  if (!current) return { kind: "none" };
  if (correctionAt >= 0) {
    // A correction with no new time after it: a cut-off sentence asks; anything else is not ours.
    const onlyFillers = items
      .slice(correctionAt + 1)
      .every(
        (item) =>
          item.kind === "punct" || (item.kind === "word" && TIMER_TRAILING_FILLERS.has(item.low)),
      );
    return onlyFillers
      ? { kind: "ask", command: clarifyTimer("unclear_correction", UNCLEAR_CORRECTION_REPLY) }
      : { kind: "unreadable" };
  }
  if (!trailingReadsAsLabel(items, current.at + 1)) return { kind: "unreadable" };
  return {
    kind: "time",
    ms: Math.round(current.ms),
    unit: current.unit,
    label: extractTimerLabel(items),
  };
}

/** Polite or hesitant openings that do not change what is asked: "okay so um can you ...". */
const TIMER_LEAD_FILLER_RE =
  /^(?:(?:ok(?:ay)?|so|um+|uh+|er+|hmm+|well|alright|right|hey|oh|actually)\b[\s,]*)*(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|i'd\s+like\s+(?:you\s+)?to\s+|i\s+(?:want|need)\s+(?=(?:a|an|another)\s)|let'?s\s+|go\s+ahead\s+and\s+)?/i;

const TIMER_SET_START_RE =
  /^(?:please\s+)?(?:(?:set|start|put|add|create|make|run|begin|give\s+me|timer|another)\b|\d|a\s+|an\s+|(?:one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty|half)\b)/i;

const TIMER_NOT_A_REQUEST_RE = /\b(?:explain|what\s+is\s+a|how\s+does\s+a|write|code)\b/i;

const TIMER_COUNT_WORDS: Readonly<Record<string, number>> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  both: 2,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
};

/** "set two timers ..." states how many timers are wanted. */
function statedTimerCount(tokens: readonly TimerToken[]): number | null {
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const count = TIMER_COUNT_WORDS[lowAt(tokens, i)];
    if (count !== undefined && lowAt(tokens, i + 1) === "timers") return count;
  }
  return null;
}

export const TIMER_RANGE_WORDS = "Timers can run from 1 second to 24 hours";

export function timerInRange(ms: number): boolean {
  return ms >= MIN_TIMER_DURATION_MS && ms <= MAX_TIMER_DURATION_MS;
}

/** Reads a request for one or more new timers; null when it is not one this parser can read. */
function parseTimerSet(text: string): ParsedFastVoiceCommand | null {
  const body = text.replace(TIMER_LEAD_FILLER_RE, "");
  if (!TIMER_SET_START_RE.test(body)) return null;
  const tokens = tokenizeTimerText(body);
  const segments: TimerItem[][] = [[]];
  for (const item of scanTimerItems(tokens, true)) {
    if (item.kind === "split") segments.push([]);
    else segments.at(-1)?.push(item);
  }
  const specs: FastVoiceTimerSpec[] = [];
  let previous: TimerReference | undefined;
  for (let s = 0; s < segments.length; s += 1) {
    const reading = readTimerSegment(segments[s] ?? [], previous);
    if (reading.kind === "unreadable") return null;
    if (reading.kind === "ask") return reading.command;
    if (reading.kind === "none") {
      // "set two timers, one for 5 minutes and one for 10": the first part only announces them.
      if (s === 0 && segments.length > 1 && /\btimers\b/i.test(body)) continue;
      if (s === 0) return null;
      return clarifyTimer(
        "missing_time",
        "I didn't catch how long the next timer should be, so I didn't set any. Please say it again.",
      );
    }
    specs.push({ durationMs: reading.ms, label: reading.label ?? "timer" });
    previous = { ms: reading.ms, unit: reading.unit };
  }
  const [first] = specs;
  if (!first) return null;
  const stated = statedTimerCount(tokens);
  if (stated !== null && stated !== specs.length) {
    return clarifyTimer(
      "count_mismatch",
      `You asked for ${stated} timers but I caught ${specs.length}, so I didn't set any. Please say it again.`,
    );
  }
  if (stated === null && specs.length === 1 && /\btimers\b/i.test(body)) {
    return clarifyTimer(
      "count_mismatch",
      "You asked for timers but I caught only one time, so I didn't set any. Please say it again.",
    );
  }
  if (!specs.every((spec) => timerInRange(spec.durationMs))) {
    return clarifyTimer("out_of_range", `${TIMER_RANGE_WORDS}, so I didn't set one.`);
  }
  if (specs.length === 1) {
    return { kind: "timer", subcommand: "set", durationMs: first.durationMs, label: first.label };
  }
  return { kind: "timer", subcommand: "set_many", timers: specs };
}

/**
 * Collapses corrections for an edit: the corrected time takes the first time's place, giving a
 * skeleton like "add # to my timer". Null when the times do not read as one corrected time.
 */
function collapseTimerCorrections(
  items: readonly TimerItem[],
): { skeleton: string; ms: number } | null {
  const words: string[] = [];
  let current: TimerReference | null = null;
  let corrected = false;
  for (const item of items) {
    if (item.kind === "word") {
      words.push(item.low);
    } else if (item.kind === "correction") {
      if (current) corrected = true;
    } else if (item.kind === "time" || item.kind === "bare") {
      let next: TimerReference;
      if (item.kind === "time") {
        next = { ms: item.ms, unit: item.unit };
      } else {
        const resolved = current ? bareTimeFrom(item.amount, current) : null;
        if (!current || resolved === null) return null;
        next = { ms: resolved, unit: current.unit };
      }
      if (!current) words.push(item.kind === "time" && item.more ? "# more" : "#");
      else if (!corrected) return null;
      current = next;
      corrected = false;
    } else if (item.kind === "split") {
      return null;
    }
  }
  if (!current || corrected) return null;
  return { skeleton: words.join(" "), ms: Math.round(current.ms) };
}

const SKELETON_LABEL = "([a-z0-9][a-z0-9'_-]*(?: [a-z0-9][a-z0-9'_-]*){0,2})";
const SKELETON_TARGET = `(?:the |my |that |this )?(?:${SKELETON_LABEL} )?timer`;

/** "add 5 minutes to my timer", "give the pasta timer 2 more minutes", "5 more minutes on the timer". */
const TIMER_EXTEND_RES: readonly RegExp[] = [
  new RegExp(
    `^(?:add|put)(?: on)?(?: another| an extra| extra)? #(?: more| extra)? (?:to|on|onto) ${SKELETON_TARGET}$`,
  ),
  new RegExp(`^give ${SKELETON_TARGET}(?: another| an extra)? #(?: more| extra)?$`),
  new RegExp(`^(?:another #|# more|# extra) (?:on|to|for) ${SKELETON_TARGET}$`),
  new RegExp(`^(?:extend|lengthen) ${SKELETON_TARGET} by #$`),
];

/**
 * "give it 5 more minutes": the timer is only implied, so "more" (or "another") must be said, and
 * it is only taken as a timer edit while a timer is running (see `planTimerCommand`).
 */
const TIMER_IMPLICIT_EXTEND_RE = /^give it (?:another #|an extra #|# more|# extra)$/;

/** "change my timer to 15 minutes", "make the pasta timer 12 minutes". */
const TIMER_REPLACE_RES: readonly RegExp[] = [
  new RegExp(`^(?:change|reset|switch|update|adjust) ${SKELETON_TARGET} (?:to|for|into) #$`),
  new RegExp(`^make (?:the |my |that |this )(?:${SKELETON_LABEL} )?timer(?: into| for)? #$`),
];

function timerLabelQuery(raw: string | undefined): string | null {
  const words = (raw ?? "").split(" ").filter((word) => word && !LABEL_LEAD_WORDS.has(word));
  const label = words.join(" ");
  return label && !GENERIC_TIMER_NAMES.has(label) ? label : null;
}

/** Reads an edit of a running timer (extend or replace); null when it is not one. */
function parseTimerEdit(text: string): ParsedFastVoiceCommand | null {
  const body = text.replace(TIMER_LEAD_FILLER_RE, "");
  const collapsed = collapseTimerCorrections(scanTimerItems(tokenizeTimerText(body), false));
  if (!collapsed) return null;
  const skeleton = collapsed.skeleton
    .replace(/^please /, "")
    .replace(/(?: (?:please|thanks|thank you|now|instead))+$/, "");
  const outOfRange = (): ParsedFastVoiceCommand =>
    clarifyTimer("out_of_range", `${TIMER_RANGE_WORDS}, so I left your timers as they were.`);
  for (const re of TIMER_EXTEND_RES) {
    const match = re.exec(skeleton);
    if (!match) continue;
    if (!timerInRange(collapsed.ms)) return outOfRange();
    const labelQuery = timerLabelQuery(match[1]);
    return {
      kind: "timer",
      subcommand: "extend",
      addMs: collapsed.ms,
      labelQuery,
      implicit: false,
    };
  }
  if (TIMER_IMPLICIT_EXTEND_RE.test(skeleton)) {
    if (!timerInRange(collapsed.ms)) return outOfRange();
    return {
      kind: "timer",
      subcommand: "extend",
      addMs: collapsed.ms,
      labelQuery: null,
      implicit: true,
    };
  }
  for (const re of TIMER_REPLACE_RES) {
    const match = re.exec(skeleton);
    if (!match) continue;
    if (!timerInRange(collapsed.ms)) return outOfRange();
    const labelQuery = timerLabelQuery(match[1]);
    return { kind: "timer", subcommand: "replace", durationMs: collapsed.ms, labelQuery };
  }
  return null;
}

// ---------- Timer plans: one resolution shared by preview and execution ----------

type TimerCommand = Extract<ParsedFastVoiceCommand, { kind: "timer" }>;

const NO_TIMER_RUNNING = "No timer is running.";
const TIMERS_UNAVAILABLE = "Timers are not active right now.";

export function timerName(label: string): string {
  return label === "timer" ? "the timer" : `the ${label} timer`;
}

/** The refusal of an extend that would leave more than 24 hours on the timer. */
export function extendTooLongReply(label: string): string {
  return `Timers can't run longer than 24 hours, so I left ${timerName(label)} as it was.`;
}

function describeTimerSpecs(specs: readonly FastVoiceTimerSpec[]): string {
  return joinSpoken(
    specs.map(
      (spec) =>
        `${formatDurationWords(spec.durationMs)}${spec.label === "timer" ? "" : ` for ${spec.label}`}`,
    ),
  );
}

/** How many timers "which one?" names; past it she says "N more". */
export const TIMERS_NAMED_IN_QUESTION = 4;

export function whichTimerQuestion(
  candidates: readonly ActiveVoiceTimer[],
  timers: FastVoiceTimerManager,
): string {
  const labelCounts = new Map<string, number>();
  for (const t of candidates) {
    const key = t.label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const shown = candidates.slice(0, TIMERS_NAMED_IN_QUESTION).map((t) => {
    const left = formatDurationWords(timers.remainingMsOf(t));
    if (t.label === "timer") return `one with ${left} left`;
    return (labelCounts.get(t.label.toLowerCase()) ?? 0) > 1
      ? `${t.label} with ${left} left`
      : t.label;
  });
  if (candidates.length > TIMERS_NAMED_IN_QUESTION) {
    shown.push(`${candidates.length - TIMERS_NAMED_IN_QUESTION} more`);
  }
  return `${candidates.length} timers are running: ${joinSpoken(shown)}. Which one do you mean?`;
}

/**
 * Finds the one timer a command means: the only one running, or the one it names (an exact name
 * first, else whole words of a longer name). None, or several, change nothing.
 */
function resolveTimerTarget(
  timers: FastVoiceTimerManager,
  labelQuery: string | null,
): { timer: ActiveVoiceTimer } | { plan: FastVoiceTimerPlan } {
  const active = timers.listActive();
  const wanted = labelQuery?.trim() ?? "";
  const needle = wanted.toLowerCase();
  const candidates = timersNamed(active, wanted);
  const [only] = candidates;
  if (candidates.length === 1 && only) return { timer: only };
  if (!only) {
    const reply =
      active.length === 0 || !needle ? NO_TIMER_RUNNING : `No ${wanted} timer is running.`;
    return { plan: { action: "decline", reply } };
  }
  return {
    plan: {
      action: "ask",
      reply: whichTimerQuestion(candidates, timers),
      candidateIds: candidates.map((t) => t.id),
    },
  };
}

/** Says plainly why no timer was set when the request would pass the running limit. */
function timerCapacityReply(running: number, asked: number): string {
  const room = Math.max(0, MAX_ACTIVE_TIMERS - running);
  const what = asked === 1 ? "another" : `these ${asked}`;
  const roomPart = room === 0 ? "" : ` There's room for ${room} more.`;
  return `Only ${MAX_ACTIVE_TIMERS} timers can run at once and ${running} ${running === 1 ? "is" : "are"} running, so I didn't set ${what}.${roomPart}`;
}

/** Resolves a timer command against the running timers, without changing anything. */
function planTimerCommand(
  cmd: TimerCommand,
  timers: FastVoiceTimerManager | null,
): FastVoiceTimerPlan {
  if (cmd.subcommand === "clarify") {
    return cmd.reason === "out_of_range"
      ? { action: "decline", reply: cmd.reply }
      : { action: "ask", reply: cmd.reply, candidateIds: [] };
  }
  if (!timers) {
    // Nothing can be running, so "give it 5 more minutes" is not about a timer.
    return cmd.subcommand === "extend" && cmd.implicit
      ? { action: "fall_through" }
      : { action: "unavailable" };
  }
  switch (cmd.subcommand) {
    case "set":
    case "set_many": {
      const specs =
        cmd.subcommand === "set"
          ? [{ durationMs: cmd.durationMs, label: cmd.label }]
          : cmd.timers.map((spec) => ({ ...spec }));
      const running = timers.listActive().length;
      if (running + specs.length > MAX_ACTIVE_TIMERS) {
        return { action: "decline", reply: timerCapacityReply(running, specs.length) };
      }
      return { action: "set", timers: specs };
    }
    case "status":
      return { action: "status", labelQuery: cmd.labelQuery };
    case "cancel": {
      if (cmd.all) {
        const active = timers.listActive();
        if (active.length === 0) return { action: "decline", reply: NO_TIMER_RUNNING };
        return {
          action: "cancel",
          timerIds: active.map((t) => t.id),
          labels: active.map((t) => t.label),
          all: true,
        };
      }
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      return {
        action: "cancel",
        timerIds: [target.timer.id],
        labels: [target.timer.label],
        all: false,
      };
    }
    case "extend": {
      if (cmd.implicit && timers.listActive().length === 0) return { action: "fall_through" };
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      const remainingMs = timers.remainingMsOf(target.timer) + cmd.addMs;
      if (remainingMs > MAX_TIMER_DURATION_MS) {
        return { action: "decline", reply: extendTooLongReply(target.timer.label) };
      }
      return {
        action: "extend",
        timerId: target.timer.id,
        label: target.timer.label,
        addMs: cmd.addMs,
        remainingMs,
      };
    }
    case "replace": {
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      return {
        action: "replace",
        timerId: target.timer.id,
        label: target.timer.label,
        durationMs: cmd.durationMs,
      };
    }
  }
}

/** True when carrying out the plan does what was asked (a question or refusal is not success). */
function timerPlanSucceeds(plan: FastVoiceTimerPlan): boolean {
  return (
    plan.action === "set" ||
    plan.action === "extend" ||
    plan.action === "replace" ||
    plan.action === "amend_extend" ||
    plan.action === "cancel" ||
    plan.action === "status" ||
    plan.action === "leave"
  );
}

/** The amount an amended extend replaces: "5" when both were said in minutes, else "1 minute". */
function amendedFromWords(plan: Extract<FastVoiceTimerPlan, { action: "amend_extend" }>): string {
  const unitMs = plan.sharedUnit === null ? null : TIMER_UNIT_MS[plan.sharedUnit];
  return unitMs !== null && plan.oldAddMs % unitMs === 0
    ? String(plan.oldAddMs / unitMs)
    : formatDurationWords(plan.oldAddMs);
}

/**
 * Leaves `plan.remainingMs` on a just-extended timer: by extending it by the difference when that
 * adds time, else by restarting it with that time left (no manager method shortens a timer in
 * place). Null, changing nothing, when the timer is gone or the time is out of range.
 */
function amendExtend(
  timers: FastVoiceTimerManager,
  plan: Extract<FastVoiceTimerPlan, { action: "amend_extend" }>,
): ActiveVoiceTimer | null {
  const current = timers.listActive().find((t) => t.id === plan.timerId);
  if (!current) return null;
  const moreMs = plan.remainingMs - timers.remainingMsOf(current);
  return moreMs >= MIN_TIMER_DURATION_MS
    ? timers.extendTimer(plan.timerId, moreMs)
    : timers.replaceTimer(plan.timerId, plan.remainingMs);
}

/** The dry-run wording of a plan, completing "[Dry-run preview] Would ...". */
function previewTimerPlan(plan: FastVoiceTimerPlan, timers: FastVoiceTimerManager | null): string {
  switch (plan.action) {
    case "set": {
      const [only] = plan.timers;
      if (plan.timers.length === 1 && only) {
        const namePart = only.label === "timer" ? "" : ` for ${only.label}`;
        return `set a timer for ${formatDurationWords(only.durationMs)}${namePart}.`;
      }
      return `set ${plan.timers.length} timers: ${describeTimerSpecs(plan.timers)}.`;
    }
    case "extend":
      return `add ${formatDurationWords(plan.addMs)} to ${timerName(plan.label)} (${formatDurationWords(plan.remainingMs)} left).`;
    case "replace":
      return `change ${timerName(plan.label)} to ${formatDurationWords(plan.durationMs)}.`;
    case "amend_extend":
      return `add ${formatDurationWords(plan.addMs)} to ${timerName(plan.label)}, not ${amendedFromWords(plan)} (${formatDurationWords(plan.remainingMs)} left).`;
    case "cancel": {
      const [only] = plan.labels;
      if (plan.all) return "cancel all active timers.";
      return plan.labels.length === 1 && only !== undefined
        ? `cancel ${timerName(only)}.`
        : `cancel ${plan.labels.length} timers.`;
    }
    case "status":
      return `check timer status (${timers ? timers.remainingSummary(plan.labelQuery) : "No timers are running."})`;
    case "ask":
      return `ask: ${plan.reply}`;
    case "decline":
    case "leave":
      return `reply: ${plan.reply}`;
    case "unavailable":
      return `reply: ${TIMERS_UNAVAILABLE}`;
    case "fall_through":
      return "leave this to the conversation.";
  }
}

// ---------- Deterministic local utterance parser ----------

const WAKE_PREFIX_RE = /^(?:hey\s+|ok(?:ay)?\s+)?(?:astra(?:\s+navi)?)[,:\s]+/i;
const SHELL_META_RE = /[;&|`$><\r\n\0]/;
const FILE_EXT_RE =
  /\.(?:md|ts|tsx|js|jsx|mjs|cjs|json|txt|py|rs|cpp|cc|c|h|hpp|html|css|yml|yaml|toml|pdf|png|jpg|jpeg|gif|csv|log|sh|bat|ps1)$/i;
const NON_APP_QUERY_RE =
  /^(?:a|an|the|this|that|my|our)\s+(?:file|folder|directory|link|url|page|tab|discussion|conversation|door|window|pod\s+bay|document|note|report|chat|email|message|ticket|issue|pull\s+request|pr|mission|task)\b/i;

const APP_ALIAS_QUERIES: Readonly<Record<string, readonly string[]>> = {
  "vs code": ["visual studio code", "code", "vs code"],
  vscode: ["visual studio code", "code"],
  "visual studio code": ["visual studio code", "code"],
  unreal: ["unreal editor", "unreal engine", "unreal"],
  "unreal engine": ["unreal editor", "unreal engine", "unreal"],
  "unreal editor": ["unreal editor", "unreal engine"],
  chrome: ["google chrome", "chromium", "chrome"],
  firefox: ["firefox", "mozilla firefox"],
  terminal: ["konsole", "gnome terminal", "alacritty", "kitty", "terminal"],
};

function stripTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch === "." || ch === "!" || ch === "?") {
      end -= 1;
    } else {
      break;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

const WATCH_LIST_RE =
  /^(?:what\s+are\s+you\s+(?:watching|keeping\s+an\s+eye\s+on)|are\s+you\s+watching\s+anything)$/i;
const WATCH_CANCEL_RE = /^(?:please\s+)?(?:you\s+can\s+)?stop\s+watching(?:\s+(.+))?$/i;

/** "stop watching the Orbit build" names Orbit; "stop watching" and "...the build" name nothing. */
function parseWatchCommand(text: string): ParsedFastVoiceCommand | null {
  if (WATCH_LIST_RE.test(text)) return { kind: "watch", subcommand: "list" };
  const cancel = WATCH_CANCEL_RE.exec(text);
  if (!cancel) return null;
  const target = (cancel[1] ?? "")
    .replace(/^the\s+/i, "")
    .replace(/(?:^|\s+)(?:build|project)$/i, "")
    .trim();
  if (target === "") return { kind: "watch", subcommand: "cancel", target: null };
  // A long or odd tail is conversation ("stop watching me type, it's creepy"), not a name.
  if (target.length > 60 || target.split(/\s+/).length > 4 || !/^[\w][\w .-]*$/.test(target)) {
    return null;
  }
  return { kind: "watch", subcommand: "cancel", target };
}

export function cleanUtterance(raw: string): string {
  const withoutWake = raw.replace(/\s+/g, " ").trim().replace(WAKE_PREFIX_RE, "");
  return stripTrailingPunctuation(withoutWake).trim();
}

/**
 * Deterministic zero-LLM parser for everyday voice commands.
 * Returns `null` when an utterance should go to the normal LLM conversation path.
 */
export function parseFastVoiceCommand(utterance: string): ParsedFastVoiceCommand | null {
  const text = cleanUtterance(utterance);
  if (!text || text.length > 180) return null;

  // 1. Timer cancel / query / set (checked BEFORE generic stop/cancel so "cancel timer" stays timer)
  const cancelAllMatch =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:all\s+(?:of\s+)?(?:the\s+|my\s+)?timers?)$/i.exec(
      text,
    );
  if (cancelAllMatch) {
    return { kind: "timer", subcommand: "cancel", labelQuery: null, all: true };
  }
  const cancelNamedBefore =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:the\s+|my\s+)?([a-z0-9][a-z0-9 _-]{0,40})\s+timer$/i.exec(
      text,
    );
  if (cancelNamedBefore) {
    const rawLabel = (cancelNamedBefore[1] ?? "").trim();
    const isGeneric = /^(?:active|current|running|next|last|my|the)$/i.test(rawLabel);
    return {
      kind: "timer",
      subcommand: "cancel",
      labelQuery: isGeneric ? null : rawLabel,
      all: false,
    };
  }
  const cancelTimerMatch =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:the\s+|my\s+)?timer(?:\s+(?:for|named|called)\s+([a-z0-9][a-z0-9 _-]{0,40}))?$/i.exec(
      text,
    );
  if (cancelTimerMatch) {
    return {
      kind: "timer",
      subcommand: "cancel",
      labelQuery: cancelTimerMatch[1]?.trim() || null,
      all: false,
    };
  }

  const queryTimeMatch =
    /^(?:how\s+(?:much\s+time|long)(?:\s+is)?\s+left(?:\s+on\s+(?:the\s+|my\s+)?(?:([a-z0-9][a-z0-9 _-]{0,40})\s+)?timer)?|(?:check|status\s+of)\s+(?:the\s+|my\s+)?(?:([a-z0-9][a-z0-9 _-]{0,40})\s+)?timers?|timer\s+status|what\s+timers?\s+are\s+(?:running|set|active))$/i.exec(
      text,
    );
  if (queryTimeMatch) {
    const labelQuery = (queryTimeMatch[1] ?? queryTimeMatch[2] ?? "").trim() || null;
    return { kind: "timer", subcommand: "status", labelQuery };
  }

  // Edits of a running timer ("add 5 minutes to my timer", "change my timer to 15 minutes").
  const timerEdit = parseTimerEdit(text);
  if (timerEdit) return timerEdit;

  // New timers, with corrections, fractions and several requests in one utterance.
  if (/\btimers?\b/i.test(text) && !TIMER_NOT_A_REQUEST_RE.test(text)) {
    const timerSet = parseTimerSet(text);
    if (timerSet) return timerSet;
  }

  // 2. Hands-Off kill-switch (unified across standalone desktop, attached daemon, and phone)
  if (/^(?:please\s+)?(?:hands\s+off|enable\s+hands\s+off)$/i.test(text)) {
    return { kind: "hands_off", enabled: true };
  }
  if (/^(?:please\s+)?(?:resume\s+hands|hands\s+on|disable\s+hands\s+off)$/i.test(text)) {
    return { kind: "hands_off", enabled: false };
  }

  // 3. Mute / Unmute
  const unmuteMatch =
    /^(?:please\s+)?unmute(?:\s+(?:the\s+|my\s+)?(mic|microphone|astra|voice|audio|sound|all))?$/i.exec(
      text,
    );
  if (unmuteMatch) {
    const rawTarget = (unmuteMatch[1] ?? "").toLowerCase();
    const target =
      rawTarget === "mic" || rawTarget === "microphone"
        ? "mic"
        : rawTarget === "astra" ||
            rawTarget === "voice" ||
            rawTarget === "audio" ||
            rawTarget === "sound"
          ? "voice"
          : "all";
    return { kind: "mute", muted: false, target };
  }

  const muteMatch =
    /^(?:please\s+)?(?:mute(?:\s+(?:the\s+|my\s+)?(mic|microphone|astra|voice|audio|sound|all))?|quiet\s+please|be\s+quiet|shush)$/i.exec(
      text,
    );
  if (muteMatch) {
    const rawTarget = (muteMatch[1] ?? "").toLowerCase();
    const target =
      rawTarget === "mic" || rawTarget === "microphone"
        ? "mic"
        : rawTarget === "astra" ||
            rawTarget === "voice" ||
            rawTarget === "audio" ||
            rawTarget === "sound"
          ? "voice"
          : "all";
    return { kind: "mute", muted: true, target };
  }

  // 3. Stop / Cancel
  if (
    /^(?:please\s+)?(?:stop|stop\s+that|stop\s+it|cancel|cancel\s+that|belay\s+that|abort|abort\s+that|halt|never\s*mind)$/i.test(
      text,
    )
  ) {
    return { kind: "stop" };
  }

  // 4. Undo
  if (
    /^(?:please\s+)?(?:undo|undo\s+that|undo\s+(?:the\s+)?last\s+(?:action|change|edit|task)|revert\s+that|roll\s*(?:that\s+)?back|rollback\s+that)$/i.test(
      text,
    )
  ) {
    return { kind: "undo" };
  }

  // 5. Task / Mission Status & "Where were we?"
  const whereMatch = /^(?:where\s+were\s+we|catch\s+me\s+up|recap)$/i.exec(text);
  if (whereMatch) {
    return { kind: "task_status", variant: "where_were_we" };
  }
  if (
    /^(?:task\s+status|mission\s+status|inbox\s+status|status\s+update|what(?:'s|\s+is|\s+are)\s+(?:you\s+doing|you\s+working\s+on|running|active|in\s+the\s+inbox|the\s+task\s+status|the\s+mission\s+status))$/i.test(
      text,
    )
  ) {
    return { kind: "task_status", variant: "status" };
  }

  // 5b. What she is watching, and stopping a watch.
  const watchCommand = parseWatchCommand(text);
  if (watchCommand) return watchCommand;

  // 5c. His marks ("these two"). "yes" alone is never a re-anchor: it may be her read-out (G26).
  const marksCommand = parseMarksCommand(text);
  if (marksCommand) return marksCommand;

  // 6. Safe App Launch ("open VS Code", "launch Unreal", "open Firefox")
  const appMatch = /^(?:please\s+)?(?:open|launch|start)\s+(.+)$/i.exec(text);
  if (appMatch) {
    const query = (appMatch[1] ?? "").trim();
    const words = query.split(/\s+/).filter(Boolean);
    if (
      query.length >= 2 &&
      query.length <= 64 &&
      words.length <= 5 &&
      !query.startsWith("-") &&
      !SHELL_META_RE.test(query) &&
      !/^(?:https?:\/\/|www\.)/i.test(query) &&
      !/[/\\~]/.test(query) &&
      !query.includes("..") &&
      !FILE_EXT_RE.test(query) &&
      !NON_APP_QUERY_RE.test(query)
    ) {
      return { kind: "app_launch", query };
    }
  }

  return null;
}

/** "mark this", "mark this as A", "forget A", "clear both", "clear these two", "re-anchor A". */
function parseMarksCommand(text: string): ParsedFastVoiceCommand | null {
  const label = (raw: string): MarkLabel => (raw.toUpperCase() === "A" ? "A" : "B");
  const mark = /^(?:please\s+)?mark\s+(?:this|that)(?:\s+as\s+([ab]))?$/i.exec(text);
  if (mark) return { kind: "mark_selection", label: mark[1] ? label(mark[1]) : null };
  const forget = /^(?:please\s+)?forget\s+([ab])$/i.exec(text);
  if (forget?.[1]) return { kind: "forget_marks", which: label(forget[1]) };
  if (/^(?:please\s+)?clear\s+(?:both|these\s+two)$/i.test(text)) {
    return { kind: "forget_marks", which: "both" };
  }
  const reanchor = /^(?:please\s+)?re[-\s]?anchor\s+([ab]|both)$/i.exec(text);
  if (reanchor?.[1]) {
    const which = reanchor[1].toLowerCase() === "both" ? "both" : label(reanchor[1]);
    return { kind: "reanchor_marks", which };
  }
  return null;
}

// ---------- Cached installed-apps lookup for sub-millisecond voice app launches ----------

const APP_CACHE_TTL_MS = 60_000;
let cachedApps: { apps: DesktopApp[]; atMs: number } | null = null;

async function getInstalledApps(
  customListApps?: () => Promise<DesktopApp[]>,
): Promise<DesktopApp[]> {
  if (customListApps) return customListApps();
  const now = Date.now();
  if (cachedApps && now - cachedApps.atMs < APP_CACHE_TTL_MS) {
    return cachedApps.apps;
  }
  const apps = await listApps();
  cachedApps = { apps, atMs: now };
  return apps;
}

/** Pre-warms the installed application catalog cache for zero-disk-scan voice launches. */
export async function warmFastVoiceAppIndex(
  customListApps?: () => Promise<DesktopApp[]>,
): Promise<DesktopApp[]> {
  const apps = await (customListApps ?? listApps)();
  if (!customListApps) {
    cachedApps = { apps, atMs: Date.now() };
  }
  return apps;
}

function resolveBestDesktopApp(apps: readonly DesktopApp[], query: string): DesktopApp | null {
  const normalized = query.trim().toLowerCase();
  const candidates = APP_ALIAS_QUERIES[normalized] ?? [query];
  for (const candidate of candidates) {
    const ranked = rankApps(apps, candidate, 1);
    if (ranked[0]) return ranked[0];
  }
  return null;
}

// ---------- Telemetry ring buffer ----------

const MAX_TELEMETRY_RECORDS = 200;
const recentTelemetry: FastVoiceLatencyTelemetry[] = [];

export function getFastVoiceTelemetry(): readonly FastVoiceLatencyTelemetry[] {
  return [...recentTelemetry];
}

export function clearFastVoiceTelemetry(): void {
  recentTelemetry.length = 0;
}

function recordTelemetry(
  entry: FastVoiceLatencyTelemetry,
  sink?: (telemetry: FastVoiceLatencyTelemetry) => void,
): void {
  recentTelemetry.push(entry);
  if (recentTelemetry.length > MAX_TELEMETRY_RECORDS) {
    recentTelemetry.shift();
  }
  try {
    sink?.(entry);
  } catch (error) {
    console.warn("[fast-voice] telemetry callback failed:", error);
  }
}

// ---------- "What are you watching?" and "stop watching" ----------

const WATCH_UNAVAILABLE_REPLY = "I can't check that right now.";

/** `A or B`, or `A, B or C`. */
function orList(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** The one order a spoken name means: its whole title, else one whole word of it. */
function orderNamed(
  orders: readonly { id: string; title: string }[],
  target: string,
): { id: string; title: string } | null {
  const wanted = target.toLowerCase();
  const whole = orders.filter((o) => o.title.toLowerCase() === wanted);
  if (whole.length === 1) return whole[0] ?? null;
  if (whole.length > 1) return null;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "i");
  const partial = orders.filter((o) => word.test(o.title));
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

/**
 * Answers a watch command from the supervisor and the standing orders, never the brain. With
 * `dryRun` the reply is worked out from the lists alone and nothing is cancelled. Null when
 * "stop watching" names nothing of hers, or there is nothing of hers to stop: she can also
 * keep an eye on the screen, so the brain has it. `answer`: his answer to her "Which one: …?",
 * carried out by the stored id. `candidates`: what her own "Which one: …?" named, in order.
 */
async function runWatchCommand(
  parsed: Extract<ParsedFastVoiceCommand, { kind: "watch" }>,
  ctx: FastVoiceCommandContext,
  dryRun: boolean,
  answer?: WatchAnswer,
): Promise<{ reply: string; ok: boolean; candidates?: WatchCandidate[] } | null> {
  const refused = (reply: string) => ({ reply, ok: false });
  const supervisor = ctx.buildWatch;
  if (!supervisor) return refused(WATCH_UNAVAILABLE_REPLY);
  const orders = ctx.standingOrders?.list() ?? [];

  if (parsed.subcommand === "list") {
    const building = supervisor.describe();
    const titles = orders.map((o) => o.title).join(", ");
    const hasBuilds = supervisor.list().some((w) => w.status !== "ended");
    if (!hasBuilds && orders.length === 0) {
      return { reply: "I'm not watching any builds or standing orders.", ok: true };
    }
    if (orders.length === 0) return { reply: building, ok: true };
    const orderLine = `I'm ${hasBuilds ? "also " : ""}keeping watch on: ${titles}.`;
    return { reply: hasBuilds ? `${building} ${orderLine}` : orderLine, ok: true };
  }

  const builds = supervisor.list().filter((w) => w.status !== "ended");
  const stoppedBuild = (name: string) => `Stopped watching the ${name} build.`;
  const stopOrder = async (order: { id: string; title: string }) => {
    if (!dryRun) await ctx.standingOrders?.cancel(order.id);
    return { reply: `Stopped keeping watch on ${order.title}.`, ok: true };
  };
  const whichOne = (candidates: WatchCandidate[]) => ({
    reply: `Which one: ${orList(candidates.map((c) => c.name))}?`,
    ok: true,
    candidates,
  });

  if (answer !== undefined) {
    if (answer.action === "leave") return { reply: "Okay, I'm still watching them.", ok: true };
    if (answer.action === "ask") return whichOne(answer.candidates);
    // Re-checked by id first: one that ended since she asked is said so, and nothing else is tried.
    const { candidate } = answer;
    if (candidate.type === "build") {
      const build = builds.find((w) => w.id === candidate.id);
      if (!build) return refused(`I'm no longer watching the ${candidate.name} build.`);
      if (!dryRun) await supervisor.cancel(build.id);
      return { reply: stoppedBuild(build.projectName), ok: true };
    }
    const order = orders.find((o) => o.id === candidate.id);
    return order ? stopOrder(order) : refused(`I'm no longer keeping watch on ${candidate.name}.`);
  }

  if (parsed.target === null) {
    const total = builds.length + orders.length;
    if (total === 0) return null;
    if (total > 1) {
      return whichOne([
        ...builds.map((w) => ({ id: w.id, name: w.projectName, type: "build" as const })),
        ...orders.map((o) => ({ id: o.id, name: o.title, type: "order" as const })),
      ]);
    }
    const [build] = builds;
    if (build) {
      if (!dryRun) await supervisor.cancel(build.id);
      return { reply: stoppedBuild(build.projectName), ok: true };
    }
    const [order] = orders;
    return order ? stopOrder(order) : null;
  }

  const target = parsed.target;
  if (dryRun) {
    const build = builds.find((w) => w.projectName.toLowerCase() === target.toLowerCase());
    if (build) return { reply: stoppedBuild(build.projectName), ok: true };
  } else {
    const outcome = await supervisor.cancel(target);
    if (outcome.ok) {
      return { reply: stoppedBuild(outcome.commitment.subject.projectName), ok: true };
    }
    if (outcome.reason === "ambiguous") {
      return { reply: `Which one: ${orList(outcome.names)}?`, ok: true };
    }
  }
  const order = orderNamed(orders, target);
  return order ? stopOrder(order) : null;
}

/**
 * Whether a locked screen forbids `parsed` when it comes from `source`. The lock guards the PC's
 * own microphone and routes. A paired phone signs in on its own and is how she is used away from
 * a locked desk, so it keeps working, except that it may not turn hands-off mode off.
 *
 * The daemon passes "phone" for the station's paired-device route and for `chat.send` with
 * `away: true`. That flag is the IPC client's own claim, but only a signed-in local process can
 * send it, and one already runs as the user: the lock stops whoever is at the PC, not IPC.
 */
function forbiddenWhileLocked(
  parsed: ParsedFastVoiceCommand,
  source: MissionInboxSource | undefined,
): boolean {
  if (source === "phone") return parsed.kind === "hands_off" && !parsed.enabled;
  return !classifyVoiceCommandOwnership(parsed).allowedWhenScreenLocked;
}

/**
 * Whether `cmd` may act on words that could be her own read-out heard back: only a command that
 * makes her do less (allowed on a locked screen) or only reads. Derived from the one ownership
 * classification, never a list kept by hand, so a new command is refused until it is classified.
 */
export function actsOverReadOut(cmd: VoiceCommandClassifiableInput): boolean {
  const { allowedWhenScreenLocked, mutating } = classifyVoiceCommandOwnership(cmd);
  return allowedWhenScreenLocked || !mutating;
}

/** How every lock-screen refusal reply ends, live or dry run. */
const LOCK_SCREEN_REFUSAL_END = " while the screen is locked.";

/** Whether a fast reply is the refusal of a command not allowed on a locked screen. */
export function isLockScreenRefusal(reply: string): boolean {
  return reply.endsWith(LOCK_SCREEN_REFUSAL_END);
}

/**
 * How a refusal on the lock screen names the command: as an action ("Cannot unmute while ...")
 * and, for a dry-run preview, as a gerund ("Would refuse unmuting while ...").
 */
function lockedRefusalWording(parsed: ParsedFastVoiceCommand): { action: string; gerund: string } {
  switch (parsed.kind) {
    case "timer":
      return { action: "use timers", gerund: "using timers" };
    case "undo":
      return { action: "undo the last action", gerund: "undoing the last action" };
    case "task_status":
      return { action: "read out task status", gerund: "reading out task status" };
    case "app_launch":
      return { action: "open apps", gerund: "opening apps" };
    case "mute":
      return parsed.muted
        ? { action: "mute", gerund: "muting" }
        : { action: "unmute", gerund: "unmuting" };
    case "hands_off":
      return parsed.enabled
        ? { action: "enable hands-off mode", gerund: "enabling hands-off mode" }
        : { action: "disable hands-off mode", gerund: "disabling hands-off mode" };
    case "stop":
      return { action: "stop", gerund: "stopping" };
    case "watch":
      return parsed.subcommand === "list"
        ? { action: "read out what I'm watching", gerund: "reading out what I'm watching" }
        : { action: "stop a watch", gerund: "stopping a watch" };
    case "mark_selection":
      return { action: "mark things", gerund: "marking things" };
    case "forget_marks":
      return { action: "forget marks", gerund: "forgetting marks" };
    case "reanchor_marks":
      return { action: "re-anchor marks", gerund: "re-anchoring marks" };
  }
}

// ---------- Main zero-LLM fast-path handler ----------

/**
 * Matches and executes everyday voice commands locally BEFORE any LLM call.
 * Emits a pre-rendered PCM16 earcon cue synchronously so EOS -> first meaningful sound
 * stays instant (even under active Game Mode + CPU contention) and records exact latency telemetry.
 */
export async function tryHandleFastVoiceCommand(
  utterance: string,
  ctx: FastVoiceCommandContext = {},
): Promise<FastVoiceCommandResult> {
  const clock = ctx.nowMs ?? (() => performance.now());
  const eosAtMs = ctx.eosAtMs ?? clock();

  const explicit = parseFastVoiceCommand(utterance);
  // A bare follow-up ("make that fifteen") parses to nothing, and "give it 5 more minutes" names
  // no timer. Just after a fast timer action, the memory reads both as that timer, by its id.
  // While her "which one?" is open, it reads his answer ("the pasta one") the same way.
  const implicitExtend =
    explicit?.kind === "timer" && explicit.subcommand === "extend" && explicit.implicit;
  // Over a read-out the memory is not read: those words may be hers, not his.
  const reading =
    ctx.overReadOut !== true && (explicit === null || implicitExtend)
      ? (ctx.followUps?.read(utterance, ctx.timers ?? null) ?? null)
      : null;
  const parsed = reading?.parsed ?? explicit;
  // Nothing else acts over a read-out, and the memory neither learns from it nor drops a question.
  if (ctx.overReadOut === true && (parsed === null || !actsOverReadOut(parsed))) {
    return { matched: false };
  }
  const result: FastVoiceCommandResult = parsed
    ? await runFastVoiceCommand(parsed, reading, ctx, clock, eosAtMs)
    : { matched: false };
  if (ctx.overReadOut === true) return result;
  if (result.matched && parsed) {
    ctx.followUps?.noteOutcome(result, reading, ctx.dryRun === true, { parsed, utterance });
  } else if (ctx.dryRun !== true) {
    // Words that are no answer drop her open question and go on as today; a binding stays.
    ctx.followUps?.dropQuestion();
  }
  return result;
}

/** Said where his marks are not kept: the phone, or her daemon's own voice. */
export const MARKS_ONLY_AT_PC = "I can only work with your marks at your PC.";
const MARKS_UNREACHABLE = "I couldn't reach your marks just now.";

type MarksCommand = Extract<
  ParsedFastVoiceCommand,
  { kind: "mark_selection" | "forget_marks" | "reanchor_marks" }
>;

function marksPreview(parsed: MarksCommand): string {
  const which = (w: MarkLabel | "both"): string => (w === "both" ? "both marks" : w);
  switch (parsed.kind) {
    case "mark_selection":
      return parsed.label === null
        ? "mark what you selected"
        : `mark what you selected as ${parsed.label}`;
    case "forget_marks":
      return `forget ${which(parsed.which)}`;
    case "reanchor_marks":
      return `re-anchor ${which(parsed.which)}`;
  }
}

/** A capture says nothing here: her line about it comes with the marks, as a read-out. */
async function runMarksCommand(
  parsed: MarksCommand,
  marks: FastVoiceMarks,
): Promise<{ ok: boolean; reply: string }> {
  try {
    switch (parsed.kind) {
      case "mark_selection":
        await marks.capture(parsed.label);
        return { ok: true, reply: "" };
      case "forget_marks":
        return { ok: true, reply: await marks.forget(parsed.which) };
      case "reanchor_marks":
        return { ok: true, reply: await marks.reanchor(parsed.which) };
    }
  } catch {
    return { ok: false, reply: MARKS_UNREACHABLE };
  }
}

/**
 * Carries out one command: as parsed, or as the memory read a follow-up (`reading`), in which
 * case it is gated as the command it stands for and its plan names the timer by id.
 */
async function runFastVoiceCommand(
  parsed: ParsedFastVoiceCommand,
  reading: FollowUpReading | null,
  ctx: FastVoiceCommandContext,
  clock: () => number,
  eosAtMs: number,
): Promise<FastVoiceCommandResult> {
  const matchedAtMs = clock();

  const gameState = ctx.getGameState
    ? ctx.getGameState()
    : (() => {
        const cur = ctx.gameWatch?.current() ?? null;
        return { active: cur !== null, name: cur?.game ?? null };
      })();

  let firstSoundAtMs = matchedAtMs;
  const emitCue = (kind: EarconKind): FastVoiceAudioFrame => {
    const earcon = getFastVoiceEarcon(kind);
    firstSoundAtMs = clock();
    const frame: FastVoiceAudioFrame = {
      earcon: kind,
      sampleRate: earcon.sampleRate,
      channels: 1,
      pcm16le: earcon.pcm16le,
      samples: earcon.samples,
      emittedAtMs: firstSoundAtMs,
    };
    try {
      ctx.onAudioFrame?.(frame);
    } catch (error) {
      console.warn("[fast-voice] onAudioFrame listener failed:", error);
    }
    return frame;
  };

  const dispatchShortPhrase = (reply: string, earcon: EarconKind): void => {
    if (!ctx.speakShortPhrase || !reply.trim()) return;
    try {
      const maybePromise = ctx.speakShortPhrase(reply, earcon);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Short-phrase TTS failure never blocks or breaks fast command execution.
    }
  };

  const buildTelemetry = (executedAtMs: number): FastVoiceLatencyTelemetry => {
    const entry: FastVoiceLatencyTelemetry = {
      commandKind: parsed.kind,
      eosAtMs,
      matchedAtMs,
      executedAtMs,
      firstSoundAtMs,
      eosToFirstSoundMs: Math.max(0, firstSoundAtMs - eosAtMs),
      gameActive: gameState.active,
      gameName: gameState.name,
    };
    recordTelemetry(entry, ctx.onTelemetry);
    return entry;
  };

  const dryRun = ctx.dryRun === true;

  // --- LOCK SCREEN --- Fail closed, by the same rule `voiceControl.ts` applies before it runs or
  // forwards a command. It is enforced here too because the daemon's routes (`voice.fastCommand`,
  // spoken `chat.send`, the phone) and `DaemonVoice` reach this function with no gate of their own.
  if (ctx.isScreenLocked?.() === true && forbiddenWhileLocked(parsed, ctx.source)) {
    const audioFrame = emitCue("stopped");
    const executedAtMs = clock();
    const { action, gerund } = lockedRefusalWording(parsed);
    const reply = dryRun
      ? `[Dry-run preview] Would refuse ${gerund}${LOCK_SCREEN_REFUSAL_END}`
      : `Cannot ${action}${LOCK_SCREEN_REFUSAL_END}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: parsed.kind,
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  // --- 0. HANDS-OFF ---
  if (parsed.kind === "hands_off") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = parsed.enabled
        ? "[Dry-run preview] Would enable hands-off mode."
        : "[Dry-run preview] Would disable hands-off mode.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "hands_off",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        handsOff: parsed.enabled,
      };
    }
    if (!ctx.setHandsOff) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = "Hands-off control is not available right now.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "hands_off",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
      };
    }
    const earconKind: EarconKind = parsed.enabled ? "stopped" : "confirm";
    if (parsed.enabled && ctx.shmemControlPlane) {
      ctx.shmemControlPlane.triggerVoiceBargeIn(
        ctx.actingMode === "acting_game_reflex" ? "game_reflex" : "desktop",
        true,
      );
      ctx.releaseLease?.("voice_stop");
    }
    const audioFrame = emitCue(earconKind);
    await ctx.setHandsOff(parsed.enabled);
    const executedAtMs = clock();
    const reply = parsed.enabled ? "Hands-off mode enabled." : "Hands-off mode disabled.";
    dispatchShortPhrase(reply, earconKind);
    return {
      matched: true,
      ok: true,
      commandKind: "hands_off",
      reply,
      earcon: earconKind,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      handsOff: parsed.enabled,
    };
  }

  // --- 1. TIMERS ---
  if (parsed.kind === "timer") {
    // Resolved once, against the timers running now: the preview and the live path act on it alike.
    // A follow-up the memory read comes with its plan, made by the bound timer's id.
    const plan = reading?.plan ?? planTimerCommand(parsed, ctx.timers ?? null);
    if (plan.action === "fall_through") {
      return { matched: false };
    }
    const clarifying = plan.action === "ask" ? { needsClarification: true } : {};
    const candidates =
      plan.action === "ask" && ctx.timers
        ? {
            activeTimers: ctx.timers.listActive().filter((t) => plan.candidateIds.includes(t.id)),
          }
        : {};

    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = `[Dry-run preview] Would ${previewTimerPlan(plan, ctx.timers ?? null)}`;
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: timerPlanSucceeds(plan),
        commandKind: "timer",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        timerPlan: plan,
        ...clarifying,
        ...candidates,
      };
    }

    // A question, a refusal or "neither": say it, change nothing (it needs no timer service).
    if (plan.action === "ask" || plan.action === "decline" || plan.action === "leave") {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      dispatchShortPhrase(plan.reply, "status");
      return {
        matched: true,
        ok: timerPlanSucceeds(plan),
        commandKind: "timer",
        reply: plan.reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        timerPlan: plan,
        ...clarifying,
        ...candidates,
      };
    }

    const timers = ctx.timers;
    if (!timers || plan.action === "unavailable") {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = TIMERS_UNAVAILABLE;
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "timer",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        timerPlan: plan,
      };
    }

    if (plan.action === "set") {
      // Schedule immediately in memory and emit instant earcon BEFORE waiting on disk fsync.
      const created = plan.timers.map((spec) => timers.setTimer(spec.durationMs, spec.label));
      const audioFrame = emitCue("timer_set");
      const executedAtMs = clock();
      const [timer] = created;
      const reply =
        created.length === 1 && timer
          ? `Timer set for ${formatDurationWords(timer.durationMs)}${timer.label === "timer" ? "" : ` for ${timer.label}`}.`
          : `${created.length} timers set: ${describeTimerSpecs(created)}.`;
      dispatchShortPhrase(reply, "timer_set");
      const telemetry = buildTelemetry(executedAtMs);
      // Ensure durable write completes before the caller's promise settles.
      await timers.flush();
      return {
        matched: true,
        ok: true,
        commandKind: "timer",
        reply,
        earcon: "timer_set",
        audioFrame,
        telemetry,
        ...(timer ? { timer } : {}),
        createdTimers: created,
        timerPlan: plan,
      };
    }

    if (plan.action === "extend" || plan.action === "replace" || plan.action === "amend_extend") {
      const updated =
        plan.action === "extend"
          ? timers.extendTimer(plan.timerId, plan.addMs)
          : plan.action === "replace"
            ? timers.replaceTimer(plan.timerId, plan.durationMs)
            : amendExtend(timers, plan);
      const earconKind: EarconKind = updated ? "timer_set" : "status";
      const audioFrame = emitCue(earconKind);
      const executedAtMs = clock();
      const name = timerName(plan.label);
      const left = updated ? `${formatDurationWords(timers.remainingMsOf(updated))} left.` : "";
      const reply = !updated
        ? `${name.charAt(0).toUpperCase()}${name.slice(1)} has already finished.`
        : plan.action === "extend"
          ? `Added ${formatDurationWords(plan.addMs)} to ${name}. ${left}`
          : plan.action === "replace"
            ? `Changed ${name} to ${formatDurationWords(updated.durationMs)}.`
            : `Added ${formatDurationWords(plan.addMs)} to ${name}, not ${amendedFromWords(plan)}. ${left}`;
      dispatchShortPhrase(reply, earconKind);
      const telemetry = buildTelemetry(executedAtMs);
      await timers.flush();
      return {
        matched: true,
        ok: updated !== null,
        commandKind: "timer",
        reply,
        earcon: earconKind,
        audioFrame,
        telemetry,
        ...(updated ? { timer: updated } : {}),
        timerPlan: plan,
      };
    }

    if (plan.action === "cancel") {
      const cancelled = timers.cancelTimersById(plan.timerIds);
      const earconKind: EarconKind = cancelled.length > 0 ? "stopped" : "status";
      const audioFrame = emitCue(earconKind);
      const executedAtMs = clock();
      const [only] = cancelled;
      const reply =
        cancelled.length === 0
          ? NO_TIMER_RUNNING
          : cancelled.length === 1 && only
            ? `Cancelled ${timerName(only.label)}.`
            : `Cancelled ${cancelled.length} timers.`;
      dispatchShortPhrase(reply, earconKind);
      const telemetry = buildTelemetry(executedAtMs);
      await timers.flush();
      return {
        matched: true,
        ok: cancelled.length > 0,
        commandKind: "timer",
        reply,
        earcon: earconKind,
        audioFrame,
        telemetry,
        cancelledTimers: cancelled,
        timerPlan: plan,
      };
    }

    // status
    const activeTimers = timers.listActive();
    const reply = timers.remainingSummary(plan.labelQuery);
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "timer",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      activeTimers,
      timerPlan: plan,
    };
  }

  // --- 2. MUTE / UNMUTE ---
  if (parsed.kind === "mute") {
    const label =
      parsed.target === "mic" ? "Microphone" : parsed.target === "voice" ? "Astra voice" : "Audio";
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = `[Dry-run preview] Would ${parsed.muted ? "mute" : "unmute"} ${label.toLowerCase()}.`;
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "mute",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        muted: { muted: parsed.muted, target: parsed.target },
      };
    }
    const earconKind: EarconKind = parsed.muted ? "muted" : "confirm";
    const audioFrame = emitCue(earconKind);
    await ctx.setMuted?.(parsed.muted, parsed.target);
    const executedAtMs = clock();
    const reply = `${label} ${parsed.muted ? "muted" : "unmuted"}.`;
    if (!parsed.muted || parsed.target === "mic") {
      dispatchShortPhrase(reply, earconKind);
    }
    return {
      matched: true,
      ok: true,
      commandKind: "mute",
      reply,
      earcon: earconKind,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      muted: { muted: parsed.muted, target: parsed.target },
    };
  }

  // --- 3. STOP / CANCEL ---
  if (parsed.kind === "stop") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = "[Dry-run preview] Would stop speaking and halt the active task.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "stop",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
      };
    }
    // Interrupt active TTS playback, SHM epoch fence, and brain turn FIRST, then emit crisp stopped cue!
    // None of this waits on, or depends on, how the task's cancel turns out.
    if (ctx.shmemControlPlane) {
      ctx.shmemControlPlane.triggerVoiceBargeIn(
        ctx.actingMode === "acting_game_reflex" ? "game_reflex" : "desktop",
        true,
      );
      ctx.releaseLease?.("voice_stop");
    }
    ctx.stopSpeaking?.();
    ctx.interruptTurn?.();
    const audioFrame = emitCue("stopped");
    const inbox = ctx.missionInbox;
    const stopTask = inbox
      ? (actionCtx: MissionInboxActionContext) => inbox.stopActiveTask(actionCtx)
      : ctx.stopTaskElsewhere;
    let inboxResult: MissionInboxActResult | undefined;
    // Where the task is kept gave no answer (an attached daemon that went away): whether it
    // stopped is not known, so it is not said to have.
    let unanswered = false;
    if (stopTask) {
      try {
        inboxResult = await stopTask({
          source: ctx.source ?? "voice",
          ...(ctx.deviceName ? { deviceName: ctx.deviceName } : {}),
        });
      } catch {
        unanswered = true;
      }
    }
    const executedAtMs = clock();
    const stopOutcome = inboxResult?.stopOutcome;
    const unconfirmed = unanswered || stopOutcome === "unconfirmed";
    // A task's message says what its stop came to; with no task, speech is all that stopped.
    // "Stopped talking" is said only where this path really cut speech.
    const reply = unanswered
      ? ctx.stopSpeaking
        ? "I've stopped talking, but I couldn't confirm the task stopped."
        : "I couldn't confirm the task stopped."
      : inboxResult && stopOutcome
        ? unconfirmed && ctx.stopSpeaking
          ? `I've stopped talking. ${inboxResult.message}`
          : inboxResult.message
        : "Stopped.";
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: !unconfirmed,
      commandKind: "stop",
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(inboxResult ? { inboxResult } : {}),
    };
  }

  // --- 4. UNDO ---
  if (parsed.kind === "undo") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = "[Dry-run preview] Would undo the last active Mission Inbox action.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "undo",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
      };
    }
    if (!ctx.missionInbox) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = "Mission Inbox undo is not available right now.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "undo",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
      };
    }
    // Emit immediate acknowledgement audio cue before disk rollback finishes, then execute real undo.
    const audioFrame = emitCue("confirm");
    const inboxResult = await ctx.missionInbox.undoActiveTask({
      source: ctx.source ?? "voice",
      ...(ctx.deviceName ? { deviceName: ctx.deviceName } : {}),
    });
    const executedAtMs = clock();
    const reply = inboxResult.message;
    dispatchShortPhrase(reply, inboxResult.ok ? "confirm" : "stopped");
    return {
      matched: true,
      ok: inboxResult.ok,
      commandKind: "undo",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      inboxResult,
    };
  }

  // --- 5. TASK / MISSION STATUS & "WHERE WERE WE?" ---
  if (parsed.kind === "task_status") {
    const report: WhereWereWeReport = ctx.missionInbox
      ? ctx.missionInbox.whereWereWe()
      : {
          taskId: null,
          objective: null,
          verified: [],
          nextDecision: null,
          spokenSummary: "Nothing is currently active in the Mission Inbox.",
        };
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    const reply = dryRun
      ? `[Dry-run preview] Would report task status (${report.spokenSummary})`
      : report.spokenSummary;
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "task_status",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
      whereWereWe: report,
    };
  }

  // --- 5b. WHAT SHE IS WATCHING / STOP WATCHING ---
  if (parsed.kind === "watch") {
    // An answer to her "Which one: …?" comes with the watch it means, by id.
    const outcome = await runWatchCommand(parsed, ctx, dryRun, reading?.watchTarget);
    if (!outcome) return { matched: false };
    const earcon: EarconKind = outcome.ok ? "status" : "stopped";
    const audioFrame = emitCue(earcon);
    const executedAtMs = clock();
    dispatchShortPhrase(outcome.reply, earcon);
    return {
      matched: true,
      ok: outcome.ok,
      commandKind: "watch",
      reply: outcome.reply,
      earcon,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
      ...(outcome.candidates ? { watchCandidates: outcome.candidates } : {}),
    };
  }

  // --- 5c. HIS MARKS ("these two") --- The cue first: a capture may take a moment.
  if (
    parsed.kind === "mark_selection" ||
    parsed.kind === "forget_marks" ||
    parsed.kind === "reanchor_marks"
  ) {
    const marks = dryRun ? null : (ctx.marks ?? null);
    const earcon: EarconKind = dryRun ? "status" : marks === null ? "stopped" : "confirm";
    const audioFrame = emitCue(earcon);
    const outcome = dryRun
      ? { ok: true, reply: `[Dry-run preview] Would ${marksPreview(parsed)}.` }
      : marks === null
        ? { ok: false, reply: MARKS_ONLY_AT_PC }
        : await runMarksCommand(parsed, marks);
    const executedAtMs = clock();
    dispatchShortPhrase(outcome.reply, earcon);
    return {
      matched: true,
      ok: outcome.ok,
      commandKind: parsed.kind,
      reply: outcome.reply,
      earcon,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  // --- 6. APP LAUNCH (strictly via apps.ts + permission verdict, zero shell injection) ---
  const installed = await getInstalledApps(ctx.listApps);
  const app = resolveBestDesktopApp(installed, parsed.query);
  if (!app) {
    // Unknown app name: do not hijack general conversation or invent commands.
    return { matched: false };
  }

  if (dryRun) {
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    const reply = `[Dry-run preview] Would open ${app.name}.`;
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "app_launch",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      dryRun: true,
    };
  }

  const policy =
    typeof ctx.policyContext === "function"
      ? ctx.policyContext()
      : (ctx.policyContext ?? { workspace: process.cwd() });
  const verdict = ctx.checkAppPermission
    ? await ctx.checkAppPermission(app)
    : await toolVerdict(TOOLS.openApp, { id: app.id }, policy);
  if (verdict.decision !== "allow") {
    const audioFrame = emitCue("stopped");
    const executedAtMs = clock();
    const reason =
      "reason" in verdict && typeof verdict.reason === "string" && verdict.reason
        ? verdict.reason
        : "Launching apps is currently blocked by permissions.";
    const reply = `Cannot launch ${app.name}: ${reason}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: "app_launch",
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
    };
  }

  // Permission passed and exact desktop-entry id matched: emit instant earcon cue right as launch starts!
  const audioFrame = emitCue("confirm");
  const launcher = ctx.openApp ?? openApp;
  try {
    const launched = await launcher(app.id);
    const executedAtMs = clock();
    const reply = `Opening ${launched.name}.`;
    dispatchShortPhrase(reply, "confirm");
    return {
      matched: true,
      ok: true,
      commandKind: "app_launch",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      launchedApp: launched,
    };
  } catch (error) {
    const executedAtMs = clock();
    const reply = `Could not open ${app.name}: ${error instanceof Error ? error.message : String(error)}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: "app_launch",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
    };
  }
}
