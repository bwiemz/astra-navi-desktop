import {
  isMeetingActive,
  parsePipeWireInputStreams,
  type AttentionSignals,
} from "./attention.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { desktopIdle, type DesktopIdle } from "./idleCheck.ts";
import type { PlatformAdapter, PlatformAudioStream } from "./platform/adapter.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Shared OS Context Event Bus (`S-3` / `S-2b` / `O-4`).
 *
 * Consolidates active window, idle/screen-lock, fullscreen game, voice activity, focus stretch,
 * headset/audio playback, and OS mic-capture / call-hushing signals into a single lightweight
 * publisher so `AttentionArbiter`, `Initiative`, `CompanionSenses`, `EpisodicGraph`, and
 * `DailyRitualsManager` share one OS probe instead of duplicating polls.
 *
 * Privacy invariant:
 * - Every window `(app, title)` is filtered through `ExclusionPolicy` + canonical private/banking
 *   patterns BEFORE emission or caching. Excluded windows emit `activeApp: ""`, `windowTitle: ""`,
 *   `privacyRedacted: true`, while non-identifying signals (`idleSeconds`, `screenLocked`,
 *   `micCaptureActive`, `gamingActive`, `focusMinutes`) stay accurate.
 */

export type CallHushingSource = "pipewire" | "wasapi" | "coreaudio" | "app" | "none";

/** Pluggable call-hushing signal contract shared with Track 4 `CallHushingMonitor`. */
export interface CallHushingSignal {
  active: boolean;
  source: CallHushingSource;
  appName?: string;
  streamCount?: number;
  detectedAtMs: number;
}

export interface OsContextSnapshot {
  at: string;
  atMs: number;
  activeApp: string;
  windowTitle: string;
  windowFullScreen: boolean;
  idleSeconds: number;
  idleSignal: DesktopIdle["signal"];
  screenLocked: boolean;
  micCaptureActive: boolean;
  callHushingSource: CallHushingSource;
  callAppName?: string;
  voiceActive: boolean;
  focusMinutes: number;
  gamingActive: boolean;
  gameName: string | null;
  /** True once something really answered whether a game is on (a push, or a detector that did not fail). */
  gameKnown: boolean;
  /** True once something really answered whether the screen is locked (a push, or a probe that did not fail). */
  lockKnown: boolean;
  headsetActive: boolean;
  audioActive: boolean;
  phoneOnLan: boolean;
  /** True when the active window matched ExclusionPolicy/private patterns and was scrubbed before emission. */
  privacyRedacted: boolean;
  activeAudioStreams?: readonly PlatformAudioStream[];
}

export type OsContextField =
  | "activeApp"
  | "windowTitle"
  | "windowFullScreen"
  | "idleSeconds"
  | "screenLocked"
  | "micCaptureActive"
  | "callAppName"
  | "voiceActive"
  | "focusMinutes"
  | "gamingActive"
  | "gameName"
  | "gameKnown"
  | "lockKnown"
  | "headsetActive"
  | "audioActive"
  | "phoneOnLan"
  | "privacyRedacted";

export interface OsContextChangeEvent {
  snapshot: OsContextSnapshot;
  previous: OsContextSnapshot | null;
  changedFields: readonly OsContextField[];
}

export interface OsContextEventBusOptions {
  adapter?: PlatformAdapter;
  exclusionPolicy?: ExclusionPolicy | null;
  desktopIdleFn?: () => Promise<DesktopIdle>;
  /** Optional explicit screen-lock probe for platforms where `desktopIdle()` cannot disambiguate lock-at-0s. */
  isScreenLocked?: () => Promise<boolean> | boolean;
  /** Optional PipeWire node dump probe (`pw-dump`) used as fallback when no `CallHushingMonitor` push is active. */
  listPipeWireNodes?: () => Promise<string>;
  /** Live voice session indicator (e.g. PTT/wake/TTS active). */
  isVoiceActive?: () => boolean;
  /** Live paired-phone LAN presence indicator. */
  isPhoneOnLan?: () => boolean;
  /** Live active game query (e.g. `GameWatch.current()?.game ?? null`). */
  inGame?: () => string | null;
  /** Whether `inGame` has really looked yet; without it, `inGame` alone counts as known. */
  inGameKnown?: () => boolean;
  /** Live headset connection indicator (for headset-only game-lull banter). */
  isHeadsetActive?: () => boolean;
  /** Live audio output/active indicator. */
  isAudioActive?: () => boolean;
  /** Extra app substrings treated as deep-focus apps when tracking `focusMinutes`. */
  deepFocusApps?: readonly string[];
  /** Poll cadence in ms (default 3_000, minimum 500). */
  pollIntervalMs?: number;
  /** Idle threshold in seconds that breaks a continuous focus stretch (default 120). */
  focusBreakIdleSeconds?: number;
  /** Stale window for pushed `CallHushingSignal` before falling back to adapter/PipeWire probes (default 30_000 ms). */
  callHushingTtlMs?: number;
  now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 3_000;
const MIN_POLL_INTERVAL_MS = 500;
const DEFAULT_FOCUS_BREAK_IDLE_SECONDS = 120;
const DEFAULT_CALL_HUSHING_TTL_MS = 30_000;
/**
 * How long a lock the bus read itself holds through polls whose lock question went unanswered
 * (a slow or restarting screen saver), so one slow answer is not read as an unlock. Not longer:
 * a service gone for good would otherwise leave her locked.
 */
const UNANSWERED_LOCK_HOLD_MS = 15_000;
const MAX_APP_CHARS = 80;
const MAX_TITLE_CHARS = 180;

const HEADSET_STREAM_HINT_RE =
  /(?:headset|headphone|earbud|airpods|buds|arctis|hyperx|steelseries|logitech\s+g|sony\s+wh|bose|sennheiser|bluetooth|bluez)/i;

const FOCUS_STREAK_APP_RE =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|blender|kdenlive|krita|gimp|inkscape|obsidian|emacs|nvim|vim|helix|latex|texstudio|kicad|freecad|alacritty|kitty|wezterm|konsole|gnome-terminal|foot|xterm)/i;

function cleanOsText(raw: string, maxChars: number): string {
  const scrubbed = withoutSecrets(raw);
  return sanitizeVisualText(scrubbed, maxChars).replace(/\s+/g, " ").trim();
}

/**
 * Evaluates whether a window `(app, title)` is private/excluded and returns a strictly
 * filtered representation. Never returns sensitive window titles or secret material.
 */
export function sanitizeOsWindowContext(
  rawApp: string,
  rawTitle: string,
  exclusionPolicy?: ExclusionPolicy | null,
): { activeApp: string; windowTitle: string; privacyRedacted: boolean } {
  const trimmedApp = rawApp.trim();
  const trimmedTitle = rawTitle.trim();
  if (!trimmedApp && !trimmedTitle) {
    return { activeApp: "", windowTitle: "", privacyRedacted: false };
  }
  const excludedByPolicy =
    exclusionPolicy?.isExcluded({
      ...(trimmedApp ? { app: trimmedApp } : {}),
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
    }) === true;
  const privateByDefault =
    (trimmedApp.length > 0 && isPrivateAppName(trimmedApp)) ||
    (trimmedTitle.length > 0 &&
      (isPrivateWindowTitle(trimmedTitle) ||
        isBankingWindowTitle(trimmedTitle) ||
        CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(trimmedTitle)));

  if (excludedByPolicy || privateByDefault) {
    return { activeApp: "", windowTitle: "", privacyRedacted: true };
  }

  const activeApp = cleanOsText(trimmedApp, MAX_APP_CHARS);
  const windowTitle = cleanOsText(trimmedTitle, MAX_TITLE_CHARS);
  // Second check after scrubbing in case secret redaction or whitespace normalization changed matchability.
  if (
    exclusionPolicy?.isExcluded({
      ...(activeApp ? { app: activeApp } : {}),
      ...(windowTitle ? { title: windowTitle } : {}),
    })
  ) {
    return { activeApp: "", windowTitle: "", privacyRedacted: true };
  }
  return { activeApp, windowTitle, privacyRedacted: false };
}

function sanitizeOptionalAppName(
  rawApp: string | undefined,
  exclusionPolicy?: ExclusionPolicy | null,
): string | undefined {
  if (!rawApp || !rawApp.trim()) return undefined;
  const trimmed = rawApp.trim();
  if (isPrivateAppName(trimmed) || exclusionPolicy?.isExcluded({ app: trimmed })) {
    return undefined;
  }
  const clean = cleanOsText(trimmed, MAX_APP_CHARS);
  return clean || undefined;
}

function sanitizeAudioStreams(
  streams: readonly PlatformAudioStream[],
  exclusionPolicy?: ExclusionPolicy | null,
): PlatformAudioStream[] {
  const out: PlatformAudioStream[] = [];
  for (const stream of streams) {
    const appExcluded =
      isPrivateAppName(stream.app) ||
      exclusionPolicy?.isExcluded({ app: stream.app, title: stream.mediaName }) === true ||
      isPrivateWindowTitle(stream.mediaName) ||
      isBankingWindowTitle(stream.mediaName);
    if (appExcluded) {
      // Preserve capturing bit so call-hushing still fires without leaking private app/title names.
      if (stream.capturing === true) {
        out.push({
          id: stream.id,
          app: "private-audio",
          mediaName: "",
          capturing: true,
        });
      }
      continue;
    }
    out.push({
      ...stream,
      app: cleanOsText(stream.app, MAX_APP_CHARS) || "audio",
      mediaName: cleanOsText(stream.mediaName, MAX_TITLE_CHARS),
    });
  }
  return out;
}

function diffSnapshotFields(
  prev: OsContextSnapshot | null,
  next: OsContextSnapshot,
): OsContextField[] {
  if (!prev) {
    return [
      "activeApp",
      "windowTitle",
      "windowFullScreen",
      "idleSeconds",
      "screenLocked",
      "micCaptureActive",
      "voiceActive",
      "focusMinutes",
      "gamingActive",
      "gameName",
      "gameKnown",
      "lockKnown",
      "headsetActive",
      "audioActive",
      "phoneOnLan",
      "privacyRedacted",
      ...(next.callAppName !== undefined ? (["callAppName"] as const) : []),
    ];
  }
  const changed: OsContextField[] = [];
  const check = (field: OsContextField, a: unknown, b: unknown): void => {
    if (a !== b) changed.push(field);
  };
  check("activeApp", prev.activeApp, next.activeApp);
  check("windowTitle", prev.windowTitle, next.windowTitle);
  check("windowFullScreen", prev.windowFullScreen, next.windowFullScreen);
  // Bucket idleSeconds changes to avoid emitting on every 1s tick unless crossing meaningful thresholds.
  if (Math.floor(prev.idleSeconds / 15) !== Math.floor(next.idleSeconds / 15) || (prev.idleSeconds === 0) !== (next.idleSeconds === 0)) {
    changed.push("idleSeconds");
  }
  check("screenLocked", prev.screenLocked, next.screenLocked);
  check("micCaptureActive", prev.micCaptureActive, next.micCaptureActive);
  check("callAppName", prev.callAppName, next.callAppName);
  check("voiceActive", prev.voiceActive, next.voiceActive);
  check("focusMinutes", prev.focusMinutes, next.focusMinutes);
  check("gamingActive", prev.gamingActive, next.gamingActive);
  check("gameName", prev.gameName, next.gameName);
  check("gameKnown", prev.gameKnown, next.gameKnown);
  check("lockKnown", prev.lockKnown, next.lockKnown);
  check("headsetActive", prev.headsetActive, next.headsetActive);
  check("audioActive", prev.audioActive, next.audioActive);
  check("phoneOnLan", prev.phoneOnLan, next.phoneOnLan);
  check("privacyRedacted", prev.privacyRedacted, next.privacyRedacted);
  return changed;
}

function cloneSnapshot(snap: OsContextSnapshot): OsContextSnapshot {
  return {
    ...snap,
    ...(snap.activeAudioStreams
      ? { activeAudioStreams: snap.activeAudioStreams.map((s) => ({ ...s })) }
      : {}),
  };
}

export class OsContextEventBus {
  private readonly options: OsContextEventBusOptions;
  private exclusionPolicy: ExclusionPolicy | null;
  private readonly pollIntervalMs: number;
  private readonly focusBreakIdleSeconds: number;
  private readonly callHushingTtlMs: number;
  private readonly listeners = new Set<(event: OsContextChangeEvent) => void>();

  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<OsContextSnapshot> | null = null;
  private disposed = false;

  // Pushed runtime signals (so Voice, Presence, GameWatch, CallHushingMonitor never duplicate polling).
  private pushedCallHushing: CallHushingSignal | null = null;
  private pushedVoiceActive: boolean | null = null;
  private pushedPhoneOnLan: boolean | null = null;
  private pushedScreenLocked: boolean | null = null;
  /**
   * Whether the lock was on at the last poll, as the bus read it itself: on Linux, from the
   * screen saver service. False where it reads none (Windows, macOS: there only pushes tell).
   */
  private polledScreenLocked = false;
  /** When the bus last read the lock itself (a lock probe or the screen saver answered). */
  private lockAnsweredAtMs = Number.NEGATIVE_INFINITY;
  private pushedHeadsetActive: boolean | null = null;
  private pushedAudioActive: boolean | null = null;
  private pushedGameName: string | null | undefined = undefined;

  // Continuous focus-stretch tracker.
  private focusStretchStartMs: number | null = null;
  private snapshot: OsContextSnapshot;
  private hasEmitted = false;

  constructor(options: OsContextEventBusOptions = {}) {
    this.options = options;
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.pollIntervalMs = Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.trunc(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.focusBreakIdleSeconds = Math.max(
      10,
      Math.trunc(options.focusBreakIdleSeconds ?? DEFAULT_FOCUS_BREAK_IDLE_SECONDS),
    );
    this.callHushingTtlMs = Math.max(
      1_000,
      Math.trunc(options.callHushingTtlMs ?? DEFAULT_CALL_HUSHING_TTL_MS),
    );
    const nowMs = this.now();
    this.snapshot = {
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      activeApp: "",
      windowTitle: "",
      windowFullScreen: false,
      idleSeconds: 0,
      idleSignal: "none",
      screenLocked: false,
      micCaptureActive: false,
      callHushingSource: "none",
      voiceActive: false,
      focusMinutes: 0,
      gamingActive: false,
      gameName: null,
      gameKnown: false,
      lockKnown: false,
      headsetActive: false,
      audioActive: false,
      phoneOnLan: false,
      privacyRedacted: false,
    };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
    // Retroactively scrub cached snapshot if it now matches the updated ExclusionPolicy.
    if (this.snapshot.activeApp || this.snapshot.windowTitle) {
      const cleaned = sanitizeOsWindowContext(
        this.snapshot.activeApp,
        this.snapshot.windowTitle,
        policy,
      );
      if (cleaned.privacyRedacted) {
        this.snapshot = {
          ...this.snapshot,
          activeApp: "",
          windowTitle: "",
          privacyRedacted: true,
        };
      }
    }
    if (this.snapshot.callAppName && !sanitizeOptionalAppName(this.snapshot.callAppName, policy)) {
      const next = { ...this.snapshot };
      delete next.callAppName;
      this.snapshot = next;
    }
  }

  getExclusionPolicy(): ExclusionPolicy | null {
    return this.exclusionPolicy;
  }

  /** Returns the latest normalized snapshot (defensive copy). */
  current(): OsContextSnapshot {
    return cloneSnapshot(this.snapshot);
  }

  /**
   * Whether the bus's own OS/screensaver lock probe last reported locked.
   * Unlike `current().screenLocked`, this excludes synthetic values pushed via `setScreenLocked(true)` on suspend.
   */
  isPolledScreenLocked(): boolean {
    return this.polledScreenLocked;
  }

  /** Returns the latest snapshot once at least one poll or push has completed, otherwise null. */
  lastKnown(): OsContextSnapshot | null {
    return this.hasEmitted ? cloneSnapshot(this.snapshot) : null;
  }

  /** Subscribes to normalized OS context updates (all private/excluded windows already scrubbed). */
  subscribe(listener: (event: OsContextChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private isFocusStretchCandidate(input: {
    activeApp: string;
    windowFullScreen: boolean;
    micCaptureActive: boolean;
    screenLocked: boolean;
    idleSeconds: number;
    gamingActive: boolean;
  }): boolean {
    if (input.screenLocked || input.gamingActive || input.idleSeconds >= this.focusBreakIdleSeconds) {
      return false;
    }
    if (input.micCaptureActive) return true;
    const app = input.activeApp.trim();
    if (!app) return false;
    if (FOCUS_STREAK_APP_RE.test(app)) return true;
    const extras = this.options.deepFocusApps ?? [];
    if (extras.some((name) => name.trim() && app.toLowerCase().includes(name.trim().toLowerCase()))) {
      return true;
    }
    return input.windowFullScreen;
  }

  private computeFocusMinutes(
    nowMs: number,
    input: {
      activeApp: string;
      windowFullScreen: boolean;
      micCaptureActive: boolean;
      screenLocked: boolean;
      idleSeconds: number;
      gamingActive: boolean;
    },
  ): number {
    if (input.screenLocked || input.gamingActive || input.idleSeconds >= this.focusBreakIdleSeconds) {
      this.focusStretchStartMs = null;
      return 0;
    }
    if (this.isFocusStretchCandidate(input)) {
      if (this.focusStretchStartMs === null) {
        this.focusStretchStartMs = nowMs;
      }
      return Math.max(0, Math.floor((nowMs - this.focusStretchStartMs) / 60_000));
    }
    // User stepped out of a focus app into casual browsing/desktop -> reset stretch.
    this.focusStretchStartMs = null;
    return 0;
  }

  private commitSnapshot(next: OsContextSnapshot, forceEmit = false): OsContextSnapshot {
    const previous = this.hasEmitted ? cloneSnapshot(this.snapshot) : null;
    const changedFields = diffSnapshotFields(previous, next);
    this.snapshot = next;
    this.hasEmitted = true;
    if (forceEmit || changedFields.length > 0) {
      const event: OsContextChangeEvent = {
        snapshot: cloneSnapshot(next),
        previous,
        changedFields,
      };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Never let one subscriber break OS context distribution.
        }
      }
    }
    return cloneSnapshot(next);
  }

  /**
   * Pluggable CallHushingMonitor contract (Track 4 co-design): updates `micCaptureActive`
   * and optional `callAppName` immediately without waiting for the next poll cycle.
   */
  updateCallHushing(signal: CallHushingSignal): OsContextSnapshot {
    const nowMs = this.now();
    this.pushedCallHushing = {
      active: Boolean(signal.active),
      source: signal.source,
      ...(signal.appName !== undefined ? { appName: signal.appName } : {}),
      ...(signal.streamCount !== undefined ? { streamCount: signal.streamCount } : {}),
      detectedAtMs: Number.isFinite(signal.detectedAtMs) ? signal.detectedAtMs : nowMs,
    };
    const safeCallApp = signal.active
      ? sanitizeOptionalAppName(signal.appName, this.exclusionPolicy)
      : undefined;
    const focusMinutes = this.computeFocusMinutes(nowMs, {
      activeApp: this.snapshot.activeApp,
      windowFullScreen: this.snapshot.windowFullScreen,
      micCaptureActive: Boolean(signal.active),
      screenLocked: this.snapshot.screenLocked,
      idleSeconds: this.snapshot.idleSeconds,
      gamingActive: this.snapshot.gamingActive,
    });
    const base: OsContextSnapshot = {
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      micCaptureActive: Boolean(signal.active),
      callHushingSource: signal.active ? signal.source : "none",
      focusMinutes,
    };
    if (safeCallApp) {
      base.callAppName = safeCallApp;
    } else {
      delete base.callAppName;
    }
    return this.commitSnapshot(base);
  }

  /** Pushes live voice session state (wake/PTT/TTS) into the shared bus. */
  setVoiceActive(active: boolean): OsContextSnapshot {
    this.pushedVoiceActive = Boolean(active);
    const nowMs = this.now();
    return this.commitSnapshot({
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      voiceActive: Boolean(active),
    });
  }

  /** Pushes paired-phone LAN presence state into the shared bus. */
  setPhoneOnLan(present: boolean): OsContextSnapshot {
    this.pushedPhoneOnLan = Boolean(present);
    const nowMs = this.now();
    return this.commitSnapshot({
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      phoneOnLan: Boolean(present),
    });
  }

  /**
   * Pushes explicit OS screen-lock state into the shared bus. A pushed lock holds until a push
   * says unlocked, but a push cannot end a lock the bus still reads itself: on Linux the desktop
   * pushes only sleep and wake, and the lock screen is often still up after a wake. The
   * snapshot returned is what the bus now holds, which may be locked after an unlocked push.
   */
  setScreenLocked(locked: boolean): OsContextSnapshot {
    this.pushedScreenLocked = Boolean(locked);
    const screenLocked = this.lockedWith(this.pushedScreenLocked);
    const nowMs = this.now();
    const focusMinutes = this.computeFocusMinutes(nowMs, {
      activeApp: this.snapshot.activeApp,
      windowFullScreen: this.snapshot.windowFullScreen,
      micCaptureActive: this.snapshot.micCaptureActive,
      screenLocked,
      idleSeconds: this.snapshot.idleSeconds,
      gamingActive: this.snapshot.gamingActive,
    });
    return this.commitSnapshot({
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      screenLocked,
      lockKnown: true,
      focusMinutes,
    });
  }

  /**
   * Locked when a push says so or the bus's own reading does. An unlocked push used to
   * override that reading for good, so after one sleep and wake on Linux a lock went unseen.
   */
  private lockedWith(pushed: boolean | null): boolean {
    return pushed === true || this.polledScreenLocked;
  }

  /** Pushes headset / audio output state into the shared bus (gates headset-only game-lull banter). */
  setHeadsetActive(active: boolean, audioActive?: boolean): OsContextSnapshot {
    this.pushedHeadsetActive = Boolean(active);
    if (audioActive !== undefined) {
      this.pushedAudioActive = Boolean(audioActive);
    }
    const nowMs = this.now();
    return this.commitSnapshot({
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      headsetActive: Boolean(active),
      audioActive: audioActive !== undefined ? Boolean(audioActive) : this.snapshot.audioActive,
    });
  }

  /** Pushes active game name (or null when game ends) into the shared bus. */
  setGameState(gameName: string | null): OsContextSnapshot {
    const cleanGame = gameName ? sanitizeOptionalAppName(gameName, this.exclusionPolicy) ?? null : null;
    this.pushedGameName = gameName === null ? null : (cleanGame ?? "Game");
    const gamingActive = gameName !== null;
    const nowMs = this.now();
    const focusMinutes = this.computeFocusMinutes(nowMs, {
      activeApp: this.snapshot.activeApp,
      windowFullScreen: this.snapshot.windowFullScreen,
      micCaptureActive: this.snapshot.micCaptureActive,
      screenLocked: this.snapshot.screenLocked,
      idleSeconds: this.snapshot.idleSeconds,
      gamingActive,
    });
    return this.commitSnapshot({
      ...this.snapshot,
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      gamingActive,
      gameName: gamingActive ? (cleanGame ?? "Game") : null,
      gameKnown: true,
      focusMinutes,
    });
  }

  /**
   * Executes one coalesced OS probe (window layout + fullscreen game + audio streams +
   * desktopIdle + optional PipeWire input streams), filters through ExclusionPolicy BEFORE
   * emission, updates `focusMinutes`, and notifies subscribers on change.
   */
  async pollOnce(options: { forceEmit?: boolean } = {}): Promise<OsContextSnapshot> {
    if (this.polling) return this.polling;
    const work = this.runPoll(options.forceEmit === true).finally(() => {
      this.polling = null;
    });
    this.polling = work;
    return work;
  }

  private async runPoll(forceEmit: boolean): Promise<OsContextSnapshot> {
    const nowMs = this.now();
    const adapter = this.options.adapter;

    let rawApp = "";
    let rawTitle = "";
    let windowFullScreen = false;
    let detectedGame: string | null = null;
    let rawAudioStreams: PlatformAudioStream[] = [];

    const idleProbe = this.options.desktopIdleFn ?? desktopIdle;
    const [layoutRes, gameRes, streamsRes, idleRes, lockRes, pwRes] = await Promise.allSettled([
      adapter ? adapter.windowManager.layout() : Promise.resolve(null),
      adapter ? adapter.gameDetector.activeFullscreenGame() : Promise.resolve(null),
      adapter ? adapter.audioLoopback.listStreams() : Promise.resolve([] as PlatformAudioStream[]),
      idleProbe(),
      this.options.isScreenLocked
        ? Promise.resolve(this.options.isScreenLocked())
        : Promise.resolve(null),
      this.options.listPipeWireNodes ? this.options.listPipeWireNodes() : Promise.resolve(null),
    ]);

    if (layoutRes.status === "fulfilled" && layoutRes.value) {
      const activeWin =
        layoutRes.value.windows.find((w) => w.active && !w.minimized) ??
        layoutRes.value.windows.find((w) => !w.minimized);
      if (activeWin) {
        rawApp = activeWin.app || "";
        rawTitle = activeWin.title || "";
        windowFullScreen = activeWin.fullScreen;
      }
    }

    if (gameRes.status === "fulfilled" && gameRes.value) {
      detectedGame = gameRes.value;
    }
    if (streamsRes.status === "fulfilled" && Array.isArray(streamsRes.value)) {
      rawAudioStreams = [...streamsRes.value];
    }

    let idleSeconds = 0;
    let idleSignal: DesktopIdle["signal"] = "none";
    let screenLockedFromIdle = false;
    if (idleRes.status === "fulfilled" && idleRes.value) {
      idleSignal = idleRes.value.signal;
      if (idleRes.value.idleMs !== null && Number.isFinite(idleRes.value.idleMs)) {
        idleSeconds = Math.max(0, Math.floor(idleRes.value.idleMs / 1000));
        if (idleRes.value.signal === "screen-lock" && idleRes.value.idleMs > 0) {
          screenLockedFromIdle = true;
        }
      }
      // The screen saver said the lock screen is up (on X11 too, beside the idle time).
      if (idleRes.value.locked === true) screenLockedFromIdle = true;
    }

    const lockProbeAnswered = lockRes.status === "fulfilled" && typeof lockRes.value === "boolean";
    const idleAnsweredLock =
      idleRes.status === "fulfilled" &&
      (idleRes.value?.locked !== undefined || idleRes.value?.signal === "screen-lock");
    const lockKnown =
      this.pushedScreenLocked !== null || lockProbeAnswered || idleAnsweredLock;
    if (lockProbeAnswered || idleAnsweredLock) {
      this.polledScreenLocked = lockProbeAnswered ? lockRes.value === true : screenLockedFromIdle;
      this.lockAnsweredAtMs = nowMs;
    } else if (
      !this.polledScreenLocked ||
      nowMs - this.lockAnsweredAtMs >= UNANSWERED_LOCK_HOLD_MS
    ) {
      // Unanswered: a lock read moments ago still holds; otherwise nothing says it is locked.
      this.polledScreenLocked = screenLockedFromIdle;
    }
    const screenLocked = this.lockedWith(this.pushedScreenLocked);

    let pipeWireCaptureStreams: PlatformAudioStream[] = [];
    if (pwRes.status === "fulfilled" && typeof pwRes.value === "string" && pwRes.value.length > 0) {
      pipeWireCaptureStreams = parsePipeWireInputStreams(pwRes.value).map((s) => ({
        ...s,
        mediaName: s.mediaName ? `${s.mediaName} input` : "input",
        capturing: true,
      }));
    }

    const sanitizedStreams = sanitizeAudioStreams(
      [...rawAudioStreams, ...pipeWireCaptureStreams],
      this.exclusionPolicy,
    );

    // Filter active window strictly BEFORE emission or caching.
    const { activeApp, windowTitle, privacyRedacted } = sanitizeOsWindowContext(
      rawApp,
      rawTitle,
      this.exclusionPolicy,
    );

    // Resolve game state: live callback or pushed override or adapter game detector.
    const liveInGame = this.options.inGame ? this.options.inGame() : undefined;
    const rawGame =
      liveInGame !== undefined
        ? liveInGame
        : this.pushedGameName !== undefined
          ? this.pushedGameName
          : detectedGame;
    const gameKnown = this.options.inGame
      ? (this.options.inGameKnown?.() ?? true)
      : this.pushedGameName !== undefined || gameRes.status === "fulfilled";
    const gamingActive = rawGame !== null && rawGame.trim().length > 0;
    const safeGameName = gamingActive
      ? sanitizeOptionalAppName(rawGame ?? undefined, this.exclusionPolicy) ?? "Game"
      : null;

    // Resolve mic-capture / call-hushing signal (fresh pushed CallHushingSignal takes precedence).
    const freshPush =
      this.pushedCallHushing !== null &&
      nowMs - this.pushedCallHushing.detectedAtMs <= this.callHushingTtlMs
        ? this.pushedCallHushing
        : null;
    const capturingStream = sanitizedStreams.find((s) => s.capturing === true);
    let micCaptureActive = false;
    let callHushingSource: CallHushingSource = "none";
    let callAppName: string | undefined;

    if (freshPush) {
      micCaptureActive = freshPush.active;
      callHushingSource = freshPush.active ? freshPush.source : "none";
      if (freshPush.active) {
        callAppName = sanitizeOptionalAppName(freshPush.appName, this.exclusionPolicy);
      }
    } else if (capturingStream) {
      micCaptureActive = true;
      callHushingSource = pipeWireCaptureStreams.length > 0 ? "pipewire" : "app";
      if (capturingStream.app !== "private-audio") {
        callAppName = sanitizeOptionalAppName(capturingStream.app, this.exclusionPolicy);
      }
    }

    const voiceActive =
      this.pushedVoiceActive !== null
        ? this.pushedVoiceActive
        : (this.options.isVoiceActive?.() ?? false);

    const phoneOnLan =
      this.pushedPhoneOnLan !== null
        ? this.pushedPhoneOnLan
        : (this.options.isPhoneOnLan?.() ?? false);

    const audioActive =
      this.pushedAudioActive !== null
        ? this.pushedAudioActive
        : this.options.isAudioActive !== undefined
          ? this.options.isAudioActive()
          : sanitizedStreams.some((s) => s.muted !== true);

    const headsetActive =
      this.pushedHeadsetActive !== null
        ? this.pushedHeadsetActive
        : this.options.isHeadsetActive !== undefined
          ? this.options.isHeadsetActive()
          : sanitizedStreams.some(
              (s) => HEADSET_STREAM_HINT_RE.test(s.app) || HEADSET_STREAM_HINT_RE.test(s.mediaName),
            );

    const focusMinutes = this.computeFocusMinutes(nowMs, {
      activeApp,
      windowFullScreen,
      micCaptureActive,
      screenLocked,
      idleSeconds,
      gamingActive,
    });

    const next: OsContextSnapshot = {
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      activeApp,
      windowTitle,
      windowFullScreen,
      idleSeconds,
      idleSignal,
      screenLocked,
      micCaptureActive,
      callHushingSource,
      ...(callAppName ? { callAppName } : {}),
      voiceActive,
      focusMinutes,
      gamingActive,
      gameName: safeGameName,
      gameKnown,
      lockKnown,
      headsetActive,
      audioActive,
      phoneOnLan,
      privacyRedacted,
      ...(sanitizedStreams.length > 0 ? { activeAudioStreams: sanitizedStreams } : {}),
    };

    return this.commitSnapshot(next, forceEmit);
  }

  /** Converts the current shared OS snapshot directly into `AttentionSignals` for `AttentionArbiter`. */
  toAttentionSignals(options: { deepFocusApps?: readonly string[] } = {}): AttentionSignals {
    const snap = this.snapshot;
    const deepFocusApps = options.deepFocusApps ?? this.options.deepFocusApps;
    const base: AttentionSignals = {
      gameActive: snap.gamingActive,
      voiceActive: snap.voiceActive,
      screenLocked: snap.screenLocked,
      gameKnown: snap.gameKnown,
      lockKnown: snap.lockKnown,
      idleSeconds: snap.idleSeconds,
      phoneOnLan: snap.phoneOnLan,
      ...(snap.activeApp ? { activeApp: snap.activeApp } : {}),
      ...(deepFocusApps && deepFocusApps.length > 0 ? { deepFocusApps } : {}),
      focusMinutes: snap.focusMinutes,
      micCaptureActive: snap.micCaptureActive,
      ...(snap.callAppName ? { callAppName: snap.callAppName } : {}),
      activeWindowFullScreen: snap.windowFullScreen,
      ...(snap.activeAudioStreams && snap.activeAudioStreams.length > 0
        ? { activeAudioStreams: snap.activeAudioStreams }
        : {}),
    };
    return {
      ...base,
      inMeeting: isMeetingActive(base),
    };
  }

  /** Starts the single shared OS polling timer (`unref()`'d so it never blocks process shutdown). */
  start(): void {
    if (this.disposed || this.timer) return;
    void this.pollOnce().catch(() => undefined);
    this.timer = setInterval(() => {
      if (this.disposed) return;
      void this.pollOnce().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  /** Stops the polling timer while keeping current state and subscribers intact. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stops polling and removes all subscribers cleanly on shutdown. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }
}
