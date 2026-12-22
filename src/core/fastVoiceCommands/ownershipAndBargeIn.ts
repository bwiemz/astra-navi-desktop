import { performance } from "node:perf_hooks";
import type { ShmemControlPlane } from "../platform/nativeSubstrate.ts";
import { withoutUnseen } from "../unseen.ts";
import type {
  VoiceActingMode,
  VoiceBargeInDecision,
  VoiceCommandClassifiableInput,
  VoiceCommandOwnershipClassification,
} from "./types.ts";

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
export function classifyVoiceCommandOwnershipImpl(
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
export function isExplicitReflexHaltUtteranceImpl(utterance: string | undefined): boolean {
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
export function handleVoiceBargeInImpl(input: {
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

  const explicitHalt = isExplicitReflexHaltUtteranceImpl(input.utterance);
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
