import { desktopIdle, type DesktopIdle } from "../idleCheck.ts";
import type { OsContextEventBus, OsContextSnapshot } from "../osEventBus.ts";
import type { PlatformAdapter, PlatformAudioStream } from "../platform/adapter.ts";
import {
  AWAY_IDLE_SECONDS,
  DEFAULT_FOCUS_APPS,
  FULLSCREEN_EDITOR_APPS,
  MEETING_APP_PATTERN,
} from "./constants.ts";
import type { AttentionSignals, AttentionState } from "./types.ts";

/** Parses `pw-dump` JSON output for active PipeWire audio input/call streams (`Stream/Input/Audio`). */
export function parsePipeWireInputStreams(pwDumpJson: string): PlatformAudioStream[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(pwDumpJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const streams: PlatformAudioStream[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const info = obj["info"] as Record<string, unknown> | undefined;
    const props = info?.["props"] as Record<string, unknown> | undefined;
    if (!props) continue;
    const mediaClass = props["media.class"];
    if (mediaClass !== "Stream/Input/Audio") continue;
    const state = info?.["state"];
    if (typeof state === "string" && state.toLowerCase() === "suspended") continue;
    streams.push({
      id: String(obj["id"] ?? ""),
      app: String(props["application.name"] ?? props["node.name"] ?? "unknown"),
      mediaName: String(props["media.name"] ?? ""),
    });
  }
  return streams;
}

export function isMeetingActive(signals: AttentionSignals): boolean {
  if (signals.inMeeting === true) return true;
  if (signals.micCaptureActive === true) return true;
  if (signals.callAppName && MEETING_APP_PATTERN.test(signals.callAppName)) return true;
  if (signals.activeApp && MEETING_APP_PATTERN.test(signals.activeApp)) return true;
  for (const stream of signals.activeAudioStreams ?? []) {
    const label = `${stream.app} ${stream.mediaName}`;
    // A microphone in use is a call. Known by the stream itself, not by "input" in its name: on
    // Windows these entries are window titles, and Windows 11's own "Windows Input Experience"
    // made her think someone was in a meeting whenever it had a window.
    if (MEETING_APP_PATTERN.test(label) || stream.capturing === true) {
      return true;
    }
  }
  return false;
}

export function isFullscreenEditorActive(signals: AttentionSignals): boolean {
  if (signals.fullscreenEditor === true) return true;
  if (
    signals.activeWindowFullScreen === true &&
    signals.activeApp &&
    FULLSCREEN_EDITOR_APPS.test(signals.activeApp)
  ) {
    return true;
  }
  return false;
}

/** Classifies the user's current attention state from local + mobile presence signals. */
export function deriveAttentionState(signals: AttentionSignals): AttentionState {
  if (signals.gameActive) return "gaming";
  if (signals.screenLocked || signals.idleSeconds >= AWAY_IDLE_SECONDS) return "away_from_desk";
  if (signals.voiceActive) return "conversational";
  if (isMeetingActive(signals) || isFullscreenEditorActive(signals)) {
    return "deep_focus";
  }
  const app = signals.activeApp?.trim() ?? "";
  const extraFocusMatch =
    app.length > 0 &&
    (signals.deepFocusApps ?? []).some((name) => app.toLowerCase().includes(name.trim().toLowerCase()));
  if ((signals.focusMinutes ?? 0) >= 10 || (app.length > 0 && (DEFAULT_FOCUS_APPS.test(app) || extraFocusMatch))) {
    return "deep_focus";
  }
  return "idle_at_desk";
}

/** Converts a normalized shared OS event bus snapshot directly into `AttentionSignals`. */
export function signalsFromOsContext(
  snapshot: OsContextSnapshot,
  deepFocusApps?: readonly string[],
): AttentionSignals {
  const base: AttentionSignals = {
    gameActive: snapshot.gamingActive,
    voiceActive: snapshot.voiceActive,
    screenLocked: snapshot.screenLocked,
    gameKnown: snapshot.gameKnown,
    lockKnown: snapshot.lockKnown,
    idleSeconds: snapshot.idleSeconds,
    phoneOnLan: snapshot.phoneOnLan,
    ...(snapshot.activeApp ? { activeApp: snapshot.activeApp } : {}),
    ...(deepFocusApps && deepFocusApps.length > 0 ? { deepFocusApps } : {}),
    focusMinutes: snapshot.focusMinutes,
    micCaptureActive: snapshot.micCaptureActive,
    ...(snapshot.callAppName ? { callAppName: snapshot.callAppName } : {}),
    activeWindowFullScreen: snapshot.windowFullScreen,
    ...(snapshot.activeAudioStreams && snapshot.activeAudioStreams.length > 0
      ? { activeAudioStreams: snapshot.activeAudioStreams }
      : {}),
  };
  return {
    ...base,
    inMeeting: isMeetingActive(base),
    fullscreenEditor: isFullscreenEditorActive(base),
  };
}

/** Probes current platform window layout, fullscreen game/editor state, desktop idle, and PipeWire/mic audio streams. */
export async function detectFocusContext(options: {
  osEventBus?: OsContextEventBus;
  adapter?: PlatformAdapter;
  listPipeWireNodes?: () => Promise<string>;
  desktopIdleFn?: () => Promise<DesktopIdle>;
  /** When true (or when `desktopIdleFn` is provided), probes real OS desktop idle/screen-lock via `desktopIdle()`. */
  probeIdle?: boolean;
  deepFocusApps?: readonly string[];
  gameActive?: boolean;
  idleSeconds?: number;
  screenLocked?: boolean;
  voiceActive?: boolean;
  phoneOnLan?: boolean;
  focusMinutes?: number;
  micCaptureActive?: boolean;
  callAppName?: string;
} = {}): Promise<AttentionSignals> {
  if (options.osEventBus && !options.adapter) {
    const base = options.osEventBus.toAttentionSignals({ deepFocusApps: options.deepFocusApps });
    const merged: AttentionSignals = {
      ...base,
      ...(options.gameActive !== undefined ? { gameActive: options.gameActive } : {}),
      ...(options.voiceActive !== undefined ? { voiceActive: options.voiceActive } : {}),
      ...(options.screenLocked !== undefined ? { screenLocked: options.screenLocked } : {}),
      ...(options.idleSeconds !== undefined ? { idleSeconds: options.idleSeconds } : {}),
      ...(options.phoneOnLan !== undefined ? { phoneOnLan: options.phoneOnLan } : {}),
      ...(options.focusMinutes !== undefined ? { focusMinutes: options.focusMinutes } : {}),
      ...(options.micCaptureActive !== undefined
        ? { micCaptureActive: options.micCaptureActive }
        : {}),
      ...(options.callAppName !== undefined ? { callAppName: options.callAppName } : {}),
    };
    return {
      ...merged,
      inMeeting: isMeetingActive(merged),
      fullscreenEditor: isFullscreenEditorActive(merged),
    };
  }

  let activeApp: string | undefined;
  let activeWindowFullScreen = false;
  let gameActive = options.gameActive ?? false;
  let audioStreams: PlatformAudioStream[] = [];
  let idleSeconds = options.idleSeconds;
  let screenLocked = options.screenLocked;

  if (options.adapter) {
    const [layoutRes, gameRes, streamsRes] = await Promise.allSettled([
      options.adapter.windowManager.layout(),
      options.adapter.gameDetector.activeFullscreenGame(),
      options.adapter.audioLoopback.listStreams(),
    ]);
    if (layoutRes.status === "fulfilled") {
      const activeWin =
        layoutRes.value.windows.find((w) => w.active && !w.minimized) ??
        layoutRes.value.windows.find((w) => !w.minimized);
      if (activeWin) {
        activeApp = activeWin.app || activeWin.title;
        activeWindowFullScreen = activeWin.fullScreen;
      }
    }
    if (gameRes.status === "fulfilled" && gameRes.value !== null) {
      gameActive = true;
    }
    if (streamsRes.status === "fulfilled") {
      audioStreams = [...streamsRes.value];
    }
  }

  if (
    (options.desktopIdleFn || options.probeIdle === true) &&
    (idleSeconds === undefined || screenLocked === undefined)
  ) {
    try {
      const idle = await (options.desktopIdleFn ?? desktopIdle)();
      if (idleSeconds === undefined && idle.idleMs !== null && Number.isFinite(idle.idleMs)) {
        idleSeconds = Math.max(0, Math.floor(idle.idleMs / 1000));
      }
      if (
        screenLocked === undefined &&
        idle.signal === "screen-lock" &&
        idle.idleMs !== null &&
        idle.idleMs > 0
      ) {
        screenLocked = true;
      }
      // The screen saver said the lock screen is up (on X11 too, beside the idle time).
      if (screenLocked === undefined && idle.locked === true) screenLocked = true;
    } catch {
      // Fall back to safe defaults if desktop idle probe is unavailable.
    }
  }

  let inputStreams: PlatformAudioStream[] = [];
  if (options.listPipeWireNodes) {
    try {
      const raw = await options.listPipeWireNodes();
      inputStreams = parsePipeWireInputStreams(raw).map((s) => ({
        ...s,
        mediaName: s.mediaName ? `${s.mediaName} input` : "input",
        capturing: true,
      }));
    } catch {
      inputStreams = [];
    }
  }

  const combinedStreams = [...audioStreams, ...inputStreams];
  const micCaptureActive =
    options.micCaptureActive ?? combinedStreams.some((s) => s.capturing === true);
  const baseSignals: AttentionSignals = {
    gameActive,
    voiceActive: options.voiceActive ?? false,
    screenLocked: screenLocked ?? false,
    idleSeconds: idleSeconds ?? 0,
    phoneOnLan: options.phoneOnLan ?? false,
    ...(activeApp ? { activeApp } : {}),
    ...(options.deepFocusApps ? { deepFocusApps: options.deepFocusApps } : {}),
    ...(options.focusMinutes !== undefined ? { focusMinutes: options.focusMinutes } : {}),
    micCaptureActive,
    ...(options.callAppName ? { callAppName: options.callAppName } : {}),
    activeWindowFullScreen,
    ...(combinedStreams.length > 0 ? { activeAudioStreams: combinedStreams } : {}),
  };

  return {
    ...baseSignals,
    inMeeting: isMeetingActive(baseSignals),
    fullscreenEditor: isFullscreenEditorActive(baseSignals),
  };
}
