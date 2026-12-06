import type { PlatformAdapter, PlatformAudioStream } from "./platform/adapter.ts";

/**
 * Cross-Device Attention & Interruption Arbiter (Tier 10 §6.2).
 *
 * Unifies desktop activity, full-screen games, live voice sessions, active meetings,
 * fullscreen editors, and mobile LAN presence into one attention state machine and routes
 * outbound notifications by urgency tier without waking the GPU unnecessarily.
 */

export type AttentionState =
  | "deep_focus"
  | "gaming"
  | "conversational"
  | "idle_at_desk"
  | "away_from_desk";

export type UrgencyTier = "critical" | "timely" | "digestible";

export interface AttentionSignals {
  gameActive: boolean;
  voiceActive: boolean;
  screenLocked: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
  activeApp?: string;
  deepFocusApps?: readonly string[];
  focusMinutes?: number;
  inMeeting?: boolean;
  fullscreenEditor?: boolean;
  activeAudioStreams?: readonly PlatformAudioStream[];
  activeWindowFullScreen?: boolean;
}

export interface AttentionItem {
  id: string;
  kind: string;
  urgency: UrgencyTier;
  text: string;
  plain?: string;
  at?: string;
}

export interface DigestItem {
  id: string;
  kind: string;
  urgency: UrgencyTier;
  text: string;
  plain: string;
  queuedAt: string;
}

export type RouteAction =
  | "deliver_desktop"
  | "overlay_non_intrusive"
  | "route_mobile"
  | "queue_digest";

export interface AttentionRouteDecision {
  state: AttentionState;
  action: RouteAction;
  wakeGpu: boolean;
  notifyMobile: boolean;
  queuedDigestSize: number;
  item: AttentionItem;
}

const MAX_DIGEST_ITEMS = 40;
const AWAY_IDLE_SECONDS = 300;
const DEFAULT_MAX_INTERRUPTIONS_PER_HOUR = 12;
const DEFAULT_BUDGET_WINDOW_MS = 60 * 60_000;
const DEFAULT_FOCUS_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|blender|kdenlive|krita|gimp|inkscape|obsidian|emacs|nvim|vim|latex|texstudio|kicad|freecad)/i;
const FULLSCREEN_EDITOR_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|emacs|nvim|vim|nano|helix|alacritty|kitty|wezterm|konsole|gnome-terminal|foot|xterm)/i;
const MEETING_APP_PATTERN =
  /(?:zoom|teams|microsoft teams|google meet|meet\.google|discord|vesktop|slack|webex|jitsi|element|skype)/i;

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

/** Probes current platform window layout, fullscreen game/editor state, and PipeWire audio streams. */
export async function detectFocusContext(options: {
  adapter?: PlatformAdapter;
  listPipeWireNodes?: () => Promise<string>;
  deepFocusApps?: readonly string[];
  gameActive?: boolean;
  idleSeconds?: number;
  screenLocked?: boolean;
  voiceActive?: boolean;
  phoneOnLan?: boolean;
  focusMinutes?: number;
} = {}): Promise<AttentionSignals> {
  let activeApp: string | undefined;
  let activeWindowFullScreen = false;
  let gameActive = options.gameActive ?? false;
  let audioStreams: PlatformAudioStream[] = [];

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
  const baseSignals: AttentionSignals = {
    gameActive,
    voiceActive: options.voiceActive ?? false,
    screenLocked: options.screenLocked ?? false,
    idleSeconds: options.idleSeconds ?? 0,
    phoneOnLan: options.phoneOnLan ?? false,
    ...(activeApp ? { activeApp } : {}),
    ...(options.deepFocusApps ? { deepFocusApps: options.deepFocusApps } : {}),
    ...(options.focusMinutes !== undefined ? { focusMinutes: options.focusMinutes } : {}),
    activeWindowFullScreen,
    ...(combinedStreams.length > 0 ? { activeAudioStreams: combinedStreams } : {}),
  };

  return {
    ...baseSignals,
    inMeeting: isMeetingActive(baseSignals),
    fullscreenEditor: isFullscreenEditorActive(baseSignals),
  };
}

export interface AttentionArbiterOptions {
  maxDigest?: number;
  now?: () => Date;
  maxInterruptionsPerHour?: number;
  interruptionBudget?: number;
  budgetWindowMs?: number;
}

export class AttentionArbiter {
  private readonly digest: DigestItem[] = [];
  private readonly maxDigest: number;
  private readonly now: () => Date;
  private readonly interruptionBudget: number;
  private readonly budgetWindowMs: number;
  private readonly recentInterruptions: number[] = [];

  constructor(options: AttentionArbiterOptions = {}) {
    this.maxDigest = Math.max(1, options.maxDigest ?? MAX_DIGEST_ITEMS);
    this.now = options.now ?? (() => new Date());
    const rawBudget = options.interruptionBudget ?? options.maxInterruptionsPerHour;
    this.interruptionBudget =
      rawBudget !== undefined && Number.isFinite(rawBudget)
        ? Math.max(0, Math.trunc(rawBudget))
        : DEFAULT_MAX_INTERRUPTIONS_PER_HOUR;
    this.budgetWindowMs = Math.max(
      1000,
      Math.trunc(options.budgetWindowMs ?? DEFAULT_BUDGET_WINDOW_MS),
    );
  }

  get queuedCount(): number {
    return this.digest.length;
  }

  queuedDigest(): readonly DigestItem[] {
    return [...this.digest];
  }

  private pruneInterruptions(nowMs: number): void {
    const cutoff = nowMs - this.budgetWindowMs;
    while (this.recentInterruptions.length > 0 && (this.recentInterruptions[0] ?? 0) <= cutoff) {
      this.recentInterruptions.shift();
    }
  }

  private budgetExceeded(nowMs: number): boolean {
    this.pruneInterruptions(nowMs);
    return this.recentInterruptions.length >= this.interruptionBudget;
  }

  private recordInterruption(nowMs: number): void {
    this.pruneInterruptions(nowMs);
    this.recentInterruptions.push(nowMs);
  }

  private pushDigest(item: AttentionItem): void {
    this.digest.push({
      id: item.id,
      kind: item.kind,
      urgency: item.urgency,
      text: item.text,
      plain: item.plain ?? item.text,
      queuedAt: item.at ?? this.now().toISOString(),
    });
    if (this.digest.length > this.maxDigest) {
      this.digest.shift();
    }
  }

  /** Deterministically decides delivery channel and GPU wake policy for an outbound item. */
  route(item: AttentionItem, signals: AttentionSignals): AttentionRouteDecision {
    const state = deriveAttentionState(signals);
    const nowMs = this.now().getTime();

    if (state === "gaming" || state === "deep_focus") {
      if (item.urgency === "critical") {
        return {
          state,
          action: "overlay_non_intrusive",
          wakeGpu: false,
          notifyMobile: signals.phoneOnLan,
          queuedDigestSize: this.digest.length,
          item,
        };
      }
      this.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        item,
      };
    }

    if (state === "away_from_desk") {
      if (item.urgency === "critical" || item.urgency === "timely") {
        return {
          state,
          action: "route_mobile",
          wakeGpu: false,
          notifyMobile: true,
          queuedDigestSize: this.digest.length,
          item,
        };
      }
      this.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        item,
      };
    }

    if (state === "conversational") {
      if (item.urgency === "digestible") {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          item,
        };
      }
      if (item.urgency !== "critical" && this.budgetExceeded(nowMs)) {
        this.pushDigest(item);
        return {
          state,
          action: "queue_digest",
          wakeGpu: false,
          notifyMobile: false,
          queuedDigestSize: this.digest.length,
          item,
        };
      }
      if (item.urgency !== "critical") {
        this.recordInterruption(nowMs);
      }
      return {
        state,
        action: "deliver_desktop",
        wakeGpu: true,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        item,
      };
    }

    // idle_at_desk
    if (item.urgency !== "critical" && this.budgetExceeded(nowMs)) {
      this.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: this.digest.length,
        item,
      };
    }
    if (item.urgency !== "critical") {
      this.recordInterruption(nowMs);
    }
    return {
      state,
      action: "deliver_desktop",
      wakeGpu: true,
      notifyMobile: false,
      queuedDigestSize: this.digest.length,
      item,
    };
  }

  /** Flushes all queued digest items into a concise post-session summary. */
  flushDigest(lead?: string): { count: number; summary: string; items: DigestItem[] } {
    const items = this.digest.splice(0);
    if (items.length === 0) {
      return { count: 0, summary: "", items: [] };
    }
    const header = lead ? `${lead} ` : "";
    const lines = items.map((entry) => `- ${entry.plain}`);
    return {
      count: items.length,
      summary: `${header}${items.length} queued update${items.length === 1 ? "" : "s"}:\n${lines.join("\n")}`,
      items,
    };
  }
}
