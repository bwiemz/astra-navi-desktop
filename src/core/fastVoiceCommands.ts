import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { listApps, openApp, rankApps, type DesktopApp } from "./apps.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { GameWatch } from "./gameWatch.ts";
import type {
  MissionInboxActResult,
  MissionInboxSource,
  MissionInboxStore,
  WhereWereWeReport,
} from "./missionInbox.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "./permissions.ts";
import { SealedDocument } from "./sealedFile.ts";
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
  | "hands_off";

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
  | "timer.cancel"
  | "timer.list"
  | "timer.status"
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
          mutating: cmd.subcommand !== "status",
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
  if (lower === "timer.status" || lower === "timer.list" || lower === "task_status") {
    return {
      owner: "daemon_service",
      mutating: false,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: key,
    };
  }
  if (lower === "timer" || lower === "timer.set" || lower === "timer.cancel") {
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

export type EarconKind =
  | "confirm"
  | "timer_set"
  | "stopped"
  | "muted"
  | "status"
  | "timer_expired";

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

export type ParsedFastVoiceCommand =
  | { kind: "timer"; subcommand: "set"; durationMs: number; label: string }
  | { kind: "timer"; subcommand: "cancel"; labelQuery: string | null; all: boolean }
  | { kind: "timer"; subcommand: "status"; labelQuery: string | null }
  | { kind: "mute"; muted: boolean; target: "mic" | "voice" | "all" }
  | { kind: "stop" }
  | { kind: "undo" }
  | { kind: "app_launch"; query: string }
  | { kind: "task_status"; variant: "where_were_we" | "status" }
  | { kind: "hands_off"; enabled: boolean };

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
  /** Unified Mission Inbox shared across desktop, CLI, and phone. */
  missionInbox?: MissionInboxStore | null;
  /** Active GameWatch instance for gameActive/gameName latency telemetry. */
  gameWatch?: Pick<GameWatch, "current"> | null;
  /** Alternative game state getter when GameWatch is not directly passed. */
  getGameState?: () => { active: boolean; name: string | null };
  /** Preview / dry-run mode: resolved BEFORE any command mutates timers, handsOff, undo, or apps. */
  dryRun?: boolean;
  /** Optional screen-lock predicate preserving fail-closed lock-screen security invariants. */
  isScreenLocked?: () => boolean;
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
  ) => Promise<{ decision: "allow" | "ask" | "refuse"; reason?: string }> | { decision: "allow" | "ask" | "refuse"; reason?: string };
  /** Synchronous sink receiving the immediate pre-rendered PCM16 earcon audio frame. */
  onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
  /** Non-blocking short-phrase TTS dispatch triggered right after the instant earcon. */
  speakShortPhrase?: (text: string, earcon: EarconKind) => Promise<void> | void;
  /** Telemetry recorder hook called on every handled fast command. */
  onTelemetry?: (telemetry: FastVoiceLatencyTelemetry) => void;
}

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
      timer?: ActiveVoiceTimer;
      cancelledTimers?: ActiveVoiceTimer[];
      activeTimers?: ActiveVoiceTimer[];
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
        const parsed = TimerFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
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
    const clampedMs = Math.max(
      MIN_TIMER_DURATION_MS,
      Math.min(MAX_TIMER_DURATION_MS, Math.round(durationMs)),
    );
    const label =
      (rawLabel ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "timer";
    const now = this.nowMs();
    const timer: ActiveVoiceTimer = {
      id: `tmr-${randomBytes(4).toString("hex")}`,
      label,
      durationMs: clampedMs,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + clampedMs).toISOString(),
    };
    this.timers.push(timer);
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
      const needle = labelQuery.trim().toLowerCase();
      toRemove = active.filter((t) => t.label.toLowerCase().includes(needle));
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

  /** Formats remaining time for matching active timer(s) in crisp spoken English. */
  remainingSummary(labelQuery?: string | null): string {
    const now = this.nowMs();
    let active = this.listActive();
    if (labelQuery && labelQuery.trim()) {
      const needle = labelQuery.trim().toLowerCase();
      active = active.filter((t) => t.label.toLowerCase().includes(needle));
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

// ---------- Duration formatting & parsing ----------

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  couple: 2,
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
  fortyfive: 45,
  fifty: 50,
  sixty: 60,
  ninety: 90,
};

function parseSpokenNumber(raw: string): number | null {
  const clean = raw.trim().toLowerCase().replace(/-/g, " ");
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (clean === "half a" || clean === "half an" || clean === "a half") return 0.5;
  const direct = WORD_NUMBERS[clean];
  if (direct !== undefined) return direct;
  const parts = clean.split(/\s+/);
  if (parts.length === 2) {
    const first = WORD_NUMBERS[parts[0] ?? ""];
    const second = WORD_NUMBERS[parts[1] ?? ""];
    if (first !== undefined && second !== undefined && first >= 20 && second < 10) {
      return first + second;
    }
  }
  return null;
}

const DURATION_TOKEN_RE =
  /\b(half\s+an?|a\s+couple(?:\s+of)?|\d+(?:\.\d+)?|(?:twenty|thirty|forty|fifty)[\s-](?:one|two|three|four|five|six|seven|eight|nine)|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|ninety)\s*(hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi;

function parseDurationExpression(text: string): { durationMs: number; stripped: string } | null {
  let totalMs = 0;
  let matchedAny = false;
  const stripped = text.replace(DURATION_TOKEN_RE, (_full, rawAmt: string, rawUnit: string) => {
    const normalizedAmt = rawAmt.toLowerCase().replace(/\s+/g, " ").trim();
    const amount =
      normalizedAmt.startsWith("a couple") ? 2 : parseSpokenNumber(normalizedAmt);
    if (amount === null) return _full;
    const unit = rawUnit.toLowerCase();
    let mult = 1000;
    if (unit.startsWith("h")) mult = 3_600_000;
    else if (unit.startsWith("m")) mult = 60_000;
    totalMs += amount * mult;
    matchedAny = true;
    return " ";
  });
  if (!matchedAny || totalMs < MIN_TIMER_DURATION_MS || totalMs > MAX_TIMER_DURATION_MS) {
    return null;
  }
  return { durationMs: Math.round(totalMs), stripped };
}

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

function cleanUtterance(raw: string): string {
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

  if (/\btimer\b/i.test(text) && !/\b(?:explain|what\s+is\s+a|how\s+does\s+a|write|code)\b/i.test(text)) {
    const isSetIntent =
      /^(?:please\s+)?(?:set|start|put|add|create|make|run|timer\b|\d|a\s+|an\s+|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|fifteen\b|twenty\b|thirty\b|forty\b|fifty\b|sixty\b|half\b)/i.test(
        text,
      );
    if (isSetIntent) {
      const parsedDur = parseDurationExpression(text);
      if (parsedDur) {
        let label = "timer";
        const forAfter = /\b(?:for|called|named)\s+([a-z0-9][a-z0-9 _-]{0,40})$/i.exec(
          parsedDur.stripped.replace(/\s+/g, " ").trim(),
        );
        if (forAfter?.[1]) {
          label = forAfter[1].trim();
        } else {
          const beforeTimer =
            /(?:set|start|put|add|create|make)\s+(?:a|an|the)?\s*([a-z0-9][a-z0-9 _-]{0,30})\s+timer\b/i.exec(
              parsedDur.stripped.replace(/\s+/g, " ").trim(),
            );
          const candidate = beforeTimer?.[1]?.trim() ?? "";
          if (candidate && !/^(?:a|an|the|my|new|quick|short|long)$/i.test(candidate)) {
            label = candidate;
          }
        }
        return {
          kind: "timer",
          subcommand: "set",
          durationMs: parsedDur.durationMs,
          label,
        };
      }
    }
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

// ---------- Cached installed-apps lookup for sub-millisecond voice app launches ----------

const APP_CACHE_TTL_MS = 60_000;
let cachedApps: { apps: DesktopApp[]; atMs: number } | null = null;

async function getInstalledApps(customListApps?: () => Promise<DesktopApp[]>): Promise<DesktopApp[]> {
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

  const parsed = parseFastVoiceCommand(utterance);
  if (!parsed) {
    return { matched: false };
  }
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

  // --- 0. HANDS-OFF ---
  if (parsed.kind === "hands_off") {
    const locked = ctx.isScreenLocked?.() === true;
    if (locked && !parsed.enabled) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = dryRun
        ? "[Dry-run preview] Would refuse disabling hands-off mode while the screen is locked."
        : "Cannot disable hands-off mode while the screen is locked.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "hands_off",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        ...(dryRun ? { dryRun: true } : {}),
      };
    }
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
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      let reply: string;
      if (parsed.subcommand === "set") {
        const namePart = parsed.label === "timer" ? "" : ` for ${parsed.label}`;
        reply = `[Dry-run preview] Would set a timer for ${formatDurationWords(parsed.durationMs)}${namePart}.`;
      } else if (parsed.subcommand === "cancel") {
        reply = parsed.all
          ? "[Dry-run preview] Would cancel all active timers."
          : parsed.labelQuery
            ? `[Dry-run preview] Would cancel the ${parsed.labelQuery} timer.`
            : "[Dry-run preview] Would cancel the active timer.";
      } else {
        const summary = ctx.timers
          ? ctx.timers.remainingSummary(parsed.labelQuery)
          : "No timers are running.";
        reply = `[Dry-run preview] Would check timer status (${summary})`;
      }
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "timer",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
      };
    }

    const timers = ctx.timers;
    if (!timers) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = "Timers are not active right now.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "timer",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
      };
    }

    if (parsed.subcommand === "set") {
      // Schedule immediately in memory and emit instant earcon BEFORE waiting on disk fsync.
      const timer = timers.setTimer(parsed.durationMs, parsed.label);
      const audioFrame = emitCue("timer_set");
      const executedAtMs = clock();
      const namePart = timer.label === "timer" ? "" : ` for ${timer.label}`;
      const reply = `Timer set for ${formatDurationWords(timer.durationMs)}${namePart}.`;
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
        timer,
      };
    }

    if (parsed.subcommand === "cancel") {
      const cancelled = timers.cancelTimer(parsed.labelQuery, parsed.all);
      const earconKind: EarconKind = cancelled.length > 0 ? "stopped" : "status";
      const audioFrame = emitCue(earconKind);
      const executedAtMs = clock();
      const reply =
        cancelled.length === 0
          ? parsed.labelQuery
            ? `No active timer found for ${parsed.labelQuery}.`
            : "No active timers to cancel."
          : cancelled.length === 1
            ? `Cancelled ${cancelled[0]?.label === "timer" ? "the timer" : `the ${cancelled[0]?.label} timer`}.`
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
      };
    }

    // status
    const activeTimers = timers.listActive();
    const reply = timers.remainingSummary(parsed.labelQuery);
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
    };
  }

  // --- 2. MUTE / UNMUTE ---
  if (parsed.kind === "mute") {
    const label =
      parsed.target === "mic"
        ? "Microphone"
        : parsed.target === "voice"
          ? "Astra voice"
          : "Audio";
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
    // Interrupt active TTS playback and brain turn FIRST, then emit crisp stopped cue!
    // None of this waits on, or depends on, how the task's cancel turns out.
    ctx.stopSpeaking?.();
    ctx.interruptTurn?.();
    const audioFrame = emitCue("stopped");
    const inboxResult = ctx.missionInbox
      ? await ctx.missionInbox.stopActiveTask({
          source: ctx.source ?? "voice",
          ...(ctx.deviceName ? { deviceName: ctx.deviceName } : {}),
        })
      : undefined;
    const executedAtMs = clock();
    const stopOutcome = inboxResult?.stopOutcome;
    const unconfirmed = stopOutcome === "unconfirmed";
    // A task's message says what its stop came to; with no task, speech is all that stopped.
    // "Stopped talking" is said only where this path really cut speech.
    const reply =
      inboxResult && stopOutcome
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
      : ctx.policyContext ?? { workspace: process.cwd() };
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
