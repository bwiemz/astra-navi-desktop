import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_CALL_HUSHING_CONFIG,
  type ActiveMicCaptureClient,
  type CallHushingConfig,
  type CallHushingNativeFrame,
  type CallHushingPhase,
  type CallHushingSignal,
  type CallHushingSource,
  type CallHushingState,
} from "../../shared/nativeVoiceIpc.ts";
import { unlessAbsent } from "../absentPrograms.ts";
import type { AudioChanges } from "../platform/audioChanges.ts";

/**
 * `A-3b`: OS-Mic Call-Hushing Monitor.
 *
 * Detects when another OS application (Discord, Zoom, Meet, Teams, OBS, Steam voice, etc.)
 * holds an active microphone capture stream so Astra automatically hushes proactive speech
 * and wake-word interruptions during live calls while keeping explicit push-to-talk / click
 * responsive.
 *
 * Cross-platform architecture:
 * - Linux (PipeWire / PulseAudio): safe `execFile`-only `pactl list source-outputs` parser
 *   excluding Astra's own PID(s), `parec` live-subtitles/loopback streams, speaker `.monitor`
 *   captures, and desktop peak-meter UIs.
 * - Windows (WASAPI) / macOS (CoreAudio): pluggable `CallHushingProbe` and direct
 *   `ingestNativeFrame()` accepting Subtrack 4A `NativeSubstrateSupervisor` `media_state` /
 *   `micActiveClients` frames with zero shell interpolation.
 * - Hysteresis state machine: fast engage debounce (`engageDebounceMs`, default 250 ms) and
 *   gentle release hold (`releaseHoldMs`, default 4000 ms) to prevent mic-toggle chatter.
 * - Emits exact 1:1 `CallHushingSignal` objects ready for `OsContextEventBus.updateCallHushing()`.
 */

const execFileAsync = promisify(execFile);

const DEFAULT_EXCLUDED_BINARIES = new Set<string>([
  "parec",
  "pacat",
  "astra-navi",
  "astra-navi-desktop",
  "ai-chan",
  "pavucontrol",
  "pavucontrol-qt",
]);

const DEFAULT_EXCLUDED_APP_PATTERNS: readonly RegExp[] = [
  /\bastra[\s_-]*navi\b/i,
  /\bai[\s_-]*chan\b/i,
  /^pulseaudio volume control$/i,
  /^plasma pa$/i,
  /^pavucontrol$/i,
  /^volume control$/i,
];

const GENERIC_CAPTURE_APP_NAMES = new Set<string>([
  "webrtc voiceengine",
  "audio callback driver",
  "audiocallbackdriver",
  "chromium input",
  "alsa plug-in",
  "cubeb",
]);

const PRETTY_BINARY_LABELS: Readonly<Record<string, string>> = {
  discord: "Discord",
  discordcanary: "Discord",
  discordptb: "Discord",
  vesktop: "Discord (Vesktop)",
  armcord: "Discord (ArmCord)",
  zoom: "Zoom",
  "zoom.real": "Zoom",
  teams: "Microsoft Teams",
  "teams-for-linux": "Microsoft Teams",
  obs: "OBS Studio",
  "obs-studio": "OBS Studio",
  steam: "Steam Voice",
  steamwebhelper: "Steam Voice",
  chrome: "Google Chrome",
  "google-chrome": "Google Chrome",
  chromium: "Chromium",
  "chromium-browser": "Chromium",
  brave: "Brave",
  "brave-browser": "Brave",
  firefox: "Firefox",
  "firefox-bin": "Firefox",
  slack: "Slack",
  telegram: "Telegram",
  "telegram-desktop": "Telegram",
  signal: "Signal",
  "signal-desktop": "Signal",
  mumble: "Mumble",
  ts3client_linux_amd64: "TeamSpeak",
};

export interface ParsePactlOptions {
  /** PIDs belonging to Astra (main, renderer, audio utility, child parec) to exclude. */
  excludePids?: Iterable<number>;
  /** Additional lowercase app names to exclude. */
  excludeAppNames?: Iterable<string>;
  /** Additional lowercase executable basenames to exclude. */
  excludeBinaries?: Iterable<string>;
  /** Whether to exclude `process.pid` automatically (default `true`). */
  excludeCurrentProcessPid?: boolean;
}

interface RawPactlBlock {
  corked: boolean;
  properties: Record<string, string>;
}

function unquotePactlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parsePactlBlocks(stdout: string): RawPactlBlock[] {
  const blocks: RawPactlBlock[] = [];
  let current: RawPactlBlock | null = null;
  let inProperties = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (/^Source Output #\d+/i.test(rawLine.trim())) {
      if (current) blocks.push(current);
      current = { corked: false, properties: {} };
      inProperties = false;
      continue;
    }
    if (!current) continue;

    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed === "Properties:") {
      inProperties = true;
      continue;
    }

    if (!inProperties) {
      const corkMatch = /^Corked:\s*(yes|no)$/i.exec(trimmed);
      if (corkMatch) {
        current.corked = (corkMatch[1] ?? "").toLowerCase() === "yes";
      }
      continue;
    }

    // Properties lines look like `application.name = "Discord"`
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim().toLowerCase();
      const val = unquotePactlValue(trimmed.slice(eq + 1));
      if (key) current.properties[key] = val;
    }
  }

  if (current) blocks.push(current);
  return blocks;
}

function isMonitorOrPeakStream(props: Record<string, string>): boolean {
  if ((props["stream.capture.sink"] ?? "").toLowerCase() === "true") return true;
  const mediaName = (props["media.name"] ?? "").trim().toLowerCase();
  const nodeName = (props["node.name"] ?? "").trim().toLowerCase();
  const appId = (props["application.id"] ?? "").trim().toLowerCase();
  const target = (props["target.object"] ?? props["node.target"] ?? "").trim().toLowerCase();

  if (target.endsWith(".monitor") || target.includes("monitor_of")) return true;
  if (mediaName === "peak detect" || mediaName === "peak-detect" || nodeName.includes("peak-detect")) {
    return true;
  }
  if (appId === "org.pulseaudio.pavucontrol" || appId === "org.kde.plasma.volume") {
    return true;
  }
  if (mediaName.includes("astra-navi") || mediaName.includes("live-subtitles")) {
    return true;
  }
  return false;
}

function normalizeBinaryName(rawBinary: string | undefined): string {
  if (!rawBinary) return "";
  return basename(rawBinary.trim()).toLowerCase();
}

function resolveFriendlyAppName(
  rawAppName: string | undefined,
  rawBinary: string | undefined,
  rawMediaName: string | undefined,
): string {
  const appName = rawAppName?.trim() ?? "";
  const binClean = rawBinary ? basename(rawBinary.trim()) : "";
  const binLower = binClean.toLowerCase();
  const prettyBin = PRETTY_BINARY_LABELS[binLower];

  if (appName && !GENERIC_CAPTURE_APP_NAMES.has(appName.toLowerCase())) {
    if (prettyBin && appName.toLowerCase() === binLower) return prettyBin;
    return appName;
  }
  if (prettyBin) return prettyBin;
  if (binClean) return binClean;
  if (appName) return appName;
  if (rawMediaName?.trim()) return rawMediaName.trim();
  return "Active call";
}

function buildExclusionSets(options: ParsePactlOptions): {
  pids: Set<number>;
  binaries: Set<string>;
  appNames: Set<string>;
} {
  const pids = new Set<number>();
  if (options.excludeCurrentProcessPid !== false) {
    pids.add(process.pid);
  }
  if (options.excludePids) {
    for (const pid of options.excludePids) {
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  const binaries = new Set<string>(DEFAULT_EXCLUDED_BINARIES);
  if (options.excludeBinaries) {
    for (const b of options.excludeBinaries) {
      const norm = normalizeBinaryName(b);
      if (norm) binaries.add(norm);
    }
  }
  const appNames = new Set<string>();
  if (options.excludeAppNames) {
    for (const name of options.excludeAppNames) {
      const norm = name.trim().toLowerCase();
      if (norm) appNames.add(norm);
    }
  }
  return { pids, binaries, appNames };
}

function isExcludedClient(
  client: { pid?: number; binary?: string; appName: string; mediaName?: string; corked?: boolean },
  exclusions: { pids: Set<number>; binaries: Set<string>; appNames: Set<string> },
): boolean {
  if (client.corked) return true;
  if (client.pid !== undefined && exclusions.pids.has(client.pid)) return true;
  const binLower = normalizeBinaryName(client.binary);
  if (binLower && exclusions.binaries.has(binLower)) return true;
  const appLower = client.appName.trim().toLowerCase();
  if (appLower && exclusions.appNames.has(appLower)) return true;
  for (const pattern of DEFAULT_EXCLUDED_APP_PATTERNS) {
    if (pattern.test(client.appName) || (client.binary && pattern.test(client.binary))) {
      return true;
    }
  }
  const mediaLower = (client.mediaName ?? "").toLowerCase();
  if (mediaLower.includes("astra-navi") || mediaLower.includes("live-subtitles")) {
    return true;
  }
  return false;
}

/**
 * Parses `pactl list source-outputs` output on Linux (PipeWire / PulseAudio) into active
 * external microphone capture clients, strictly excluding corked streams, `.monitor` speaker
 * loopbacks, peak-detect meters, `parec` streams, and Astra's own PID(s).
 */
export function parsePactlSourceOutputs(
  stdout: string,
  options: ParsePactlOptions = {},
): ActiveMicCaptureClient[] {
  if (!stdout.trim()) return [];
  const exclusions = buildExclusionSets(options);
  const clients: ActiveMicCaptureClient[] = [];

  for (const block of parsePactlBlocks(stdout)) {
    if (block.corked) continue;
    if (isMonitorOrPeakStream(block.properties)) continue;

    const rawAppName = block.properties["application.name"];
    const rawBinary = block.properties["application.process.binary"];
    const rawMediaName = block.properties["media.name"];
    const pidRaw = block.properties["application.process.id"];
    const parsedPid = pidRaw ? Number.parseInt(pidRaw, 10) : Number.NaN;
    const pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : undefined;

    const appName = resolveFriendlyAppName(rawAppName, rawBinary, rawMediaName);
    const candidate: ActiveMicCaptureClient = {
      appName,
      ...(rawBinary ? { binary: basename(rawBinary.trim()) } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(rawMediaName ? { mediaName: rawMediaName } : {}),
      source: "pipewire",
      corked: false,
    };

    if (
      isExcludedClient(
        {
          ...candidate,
          // Check both raw application.name and resolved friendly label against exclusions.
          appName: rawAppName?.trim() || candidate.appName,
        },
        exclusions,
      )
    ) {
      continue;
    }

    clients.push(candidate);
  }

  return clients;
}

/** Cross-platform probe contract for Linux PipeWire/PulseAudio, Windows WASAPI, or macOS CoreAudio. */
export interface CallHushingProbe {
  readonly source: Exclude<CallHushingSource, "none">;
  /** Whether the last look got no answer: its empty list then says nothing. */
  readonly failed?: boolean;
  probe(): Promise<readonly ActiveMicCaptureClient[]>;
}

export interface LinuxPactlProbeOptions {
  /** Static list or dynamic getter of Astra PIDs (main, renderer, audio utility, parec) to exclude. */
  excludePids?: Iterable<number> | (() => Iterable<number>);
  excludeAppNames?: Iterable<string>;
  excludeBinaries?: Iterable<string>;
  excludeCurrentProcessPid?: boolean;
  /** Optional custom `pactl list source-outputs` runner for deterministic testing (default uses `execFile`). */
  runPactl?: () => Promise<string>;
  /** Subprocess timeout in ms (default 2500 ms). */
  timeoutMs?: number;
}

/** Safe `execFile`-only Linux PipeWire/PulseAudio microphone stream probe (zero shell interpolation). */
export class LinuxPactlCallProbe implements CallHushingProbe {
  readonly source = "pipewire" as const;
  failed = false;
  private readonly options: LinuxPactlProbeOptions;
  private readonly timeoutMs: number;

  constructor(options: LinuxPactlProbeOptions = {}) {
    this.options = options;
    this.timeoutMs = Math.max(250, Math.min(10_000, Math.round(options.timeoutMs ?? 2_500)));
  }

  async probe(): Promise<ActiveMicCaptureClient[]> {
    let stdout: string;
    try {
      if (this.options.runPactl) {
        stdout = await this.options.runPactl();
      } else {
        const res = await unlessAbsent("pactl", () =>
          execFileAsync("pactl", ["list", "source-outputs"], {
            encoding: "utf8",
            timeout: this.timeoutMs,
            maxBuffer: 1024 * 1024,
          }),
        );
        stdout = res.stdout ?? "";
      }
      this.failed = false;
    } catch {
      // Missing pactl / headless container without audio daemon: fail open to clear (no false hush).
      this.failed = true;
      return [];
    }

    const excludePids =
      typeof this.options.excludePids === "function"
        ? this.options.excludePids()
        : this.options.excludePids;

    return parsePactlSourceOutputs(stdout, {
      excludePids,
      excludeAppNames: this.options.excludeAppNames,
      excludeBinaries: this.options.excludeBinaries,
      excludeCurrentProcessPid: this.options.excludeCurrentProcessPid,
    });
  }
}

/** Structural mirror of Subtrack 4A `NativeMediaStateResult` (keeps voice core free of platform imports). */
export interface NativeSubstrateMediaStateLike {
  micActive: boolean;
  micActiveClients: readonly {
    pid?: number;
    app: string;
    streamName?: string;
  }[];
  source: string;
}

/** Maps a native helper `media_state.source` string (e.g. `"wasapi-gsmtc"`, `"pulseaudio+mpris"`, `"coreaudio"`) to a `CallHushingSource`. */
export function resolveCallHushingSourceFromNative(
  rawSource: string | undefined,
  fallback?: Exclude<CallHushingSource, "none">,
): Exclude<CallHushingSource, "none"> {
  const s = (rawSource ?? "").trim().toLowerCase();
  if (s === "wasapi" || s.includes("wasapi")) return "wasapi";
  if (s === "coreaudio" || s.includes("coreaudio")) return "coreaudio";
  if (s === "pipewire" || s.includes("pipewire") || s.includes("pulseaudio") || s.includes("pactl")) {
    return "pipewire";
  }
  if (s === "app") return "app";
  if (fallback) return fallback;
  return process.platform === "win32"
    ? "wasapi"
    : process.platform === "darwin"
      ? "coreaudio"
      : "app";
}

/**
 * Adapts a Subtrack 4A `NativeSubstrateSupervisor.queryMediaState()` (`NativeMediaStateResult`)
 * into a `CallHushingNativeFrame` ready for `CallHushingMonitor.ingestNativeFrame()` across
 * Windows (WASAPI), macOS (CoreAudio), and Linux (PipeWire/PulseAudio).
 */
export function nativeMediaStateToCallHushingFrame(
  media: NativeSubstrateMediaStateLike,
  options: {
    defaultSource?: Exclude<CallHushingSource, "none">;
    timestampMs?: number;
  } = {},
): CallHushingNativeFrame {
  const source = resolveCallHushingSourceFromNative(media.source, options.defaultSource);
  const micActiveClients: ActiveMicCaptureClient[] = [];
  for (const client of media.micActiveClients) {
    const appRaw = client.app?.trim() ?? "";
    const streamRaw = client.streamName?.trim() ?? "";
    if (!appRaw && !streamRaw) continue;
    micActiveClients.push({
      appName: appRaw || streamRaw,
      ...(appRaw ? { binary: basename(appRaw) } : {}),
      ...(client.pid !== undefined ? { pid: client.pid } : {}),
      ...(streamRaw ? { mediaName: streamRaw } : {}),
      source,
      corked: false,
    });
  }
  return {
    source,
    micActive: media.micActive,
    micActiveClients,
    ...(options.timestampMs !== undefined ? { timestampMs: options.timestampMs } : {}),
  };
}

/**
 * One-call bridge from Subtrack 4A `NativeSubstrateSupervisor` / `PlatformAdapter.nativeSubstrate`
 * `media_state` results directly into `CallHushingMonitor.ingestNativeFrame()`.
 */
export function bridgeNativeMediaStateToCallHushing(
  monitor: Pick<CallHushingMonitor, "ingestNativeFrame">,
  media: NativeSubstrateMediaStateLike | null,
  options: {
    defaultSource?: Exclude<CallHushingSource, "none">;
    timestampMs?: number;
  } = {},
): CallHushingSignal | null {
  if (!media) return null;
  return monitor.ingestNativeFrame(nativeMediaStateToCallHushingFrame(media, options));
}

/** Normalizes a native substrate `media_state` / `micActiveClients` frame into filtered active clients. */
export function normalizeNativeCallFrame(
  frame: CallHushingNativeFrame,
  options: ParsePactlOptions & { defaultSource?: Exclude<CallHushingSource, "none"> } = {},
): { source: Exclude<CallHushingSource, "none">; clients: ActiveMicCaptureClient[] } {
  const source: Exclude<CallHushingSource, "none"> = resolveCallHushingSourceFromNative(
    frame.source,
    options.defaultSource,
  );
  const exclusions = buildExclusionSets(options);
  const clients: ActiveMicCaptureClient[] = [];

  if (Array.isArray(frame.micActiveClients)) {
    for (const entry of frame.micActiveClients) {
      if (typeof entry === "string") {
        const name = entry.trim();
        if (!name) continue;
        const candidate: ActiveMicCaptureClient = {
          appName: resolveFriendlyAppName(name, name, undefined),
          binary: basename(name),
          source,
          corked: false,
        };
        if (!isExcludedClient(candidate, exclusions)) {
          clients.push(candidate);
        }
      } else if (entry && typeof entry === "object") {
        const duck = entry as ActiveMicCaptureClient & { app?: string; streamName?: string };
        const rawApp = duck.appName ?? duck.app;
        const rawBin = duck.binary ?? duck.app;
        const rawMedia = duck.mediaName ?? duck.streamName;
        const appName = resolveFriendlyAppName(rawApp, rawBin, rawMedia);
        const candidate: ActiveMicCaptureClient = {
          appName,
          ...(rawBin ? { binary: basename(rawBin.trim()) } : {}),
          ...(duck.pid !== undefined ? { pid: duck.pid } : {}),
          ...(rawMedia ? { mediaName: rawMedia } : {}),
          source: duck.source ? resolveCallHushingSourceFromNative(duck.source, source) : source,
          corked: duck.corked === true,
        };
        if (
          !isExcludedClient(
            {
              ...candidate,
              appName: rawApp?.trim() || candidate.appName,
            },
            exclusions,
          )
        ) {
          clients.push(candidate);
        }
      }
    }
  } else if (frame.micActive === true) {
    const appName = resolveFriendlyAppName(frame.activeApp, frame.activeApp, undefined);
    const candidate: ActiveMicCaptureClient = {
      appName,
      source,
      corked: false,
    };
    if (!isExcludedClient(candidate, exclusions)) {
      clients.push(candidate);
    }
  }

  return { source, clients };
}

/** Pluggable probe wrapper for Windows WASAPI / macOS CoreAudio native substrate frames. */
export class NativeSubstrateCallProbe implements CallHushingProbe {
  readonly source: Exclude<CallHushingSource, "none">;
  private readonly getFrame: () => Promise<CallHushingNativeFrame | null> | CallHushingNativeFrame | null;
  private readonly filterOptions: ParsePactlOptions;

  constructor(options: {
    source: Exclude<CallHushingSource, "none">;
    getFrame: () => Promise<CallHushingNativeFrame | null> | CallHushingNativeFrame | null;
    excludePids?: Iterable<number>;
    excludeAppNames?: Iterable<string>;
    excludeBinaries?: Iterable<string>;
    excludeCurrentProcessPid?: boolean;
  }) {
    this.source = options.source;
    this.getFrame = options.getFrame;
    this.filterOptions = {
      excludePids: options.excludePids,
      excludeAppNames: options.excludeAppNames,
      excludeBinaries: options.excludeBinaries,
      excludeCurrentProcessPid: options.excludeCurrentProcessPid,
    };
  }

  async probe(): Promise<ActiveMicCaptureClient[]> {
    const frame = await this.getFrame();
    if (!frame) return [];
    return normalizeNativeCallFrame(frame, {
      ...this.filterOptions,
      defaultSource: this.source,
    }).clients;
  }
}

/**
 * Creates a `NativeSubstrateCallProbe` directly wired to a Subtrack 4A
 * `NativeSubstrateSupervisor` or `PlatformAdapter.nativeSubstrate` handle.
 */
export function createNativeSubstrateCallProbe(
  substrate: {
    queryMediaState: () => Promise<NativeSubstrateMediaStateLike | null>;
  },
  options: ParsePactlOptions & {
    source?: Exclude<CallHushingSource, "none">;
  } = {},
): NativeSubstrateCallProbe {
  const defaultSource: Exclude<CallHushingSource, "none"> =
    options.source ??
    (process.platform === "win32"
      ? "wasapi"
      : process.platform === "darwin"
        ? "coreaudio"
        : "pipewire");
  return new NativeSubstrateCallProbe({
    source: defaultSource,
    getFrame: async () => {
      const media = await substrate.queryMediaState().catch(() => null);
      if (!media) return null;
      return nativeMediaStateToCallHushingFrame(media, { defaultSource });
    },
    excludePids: options.excludePids,
    excludeAppNames: options.excludeAppNames,
    excludeBinaries: options.excludeBinaries,
    excludeCurrentProcessPid: options.excludeCurrentProcessPid,
  });
}

export interface CallHushingMonitorOptions {
  config?: Partial<CallHushingConfig>;
  /** Optional active probe polled periodically (e.g. `LinuxPactlCallProbe` or `NativeSubstrateCallProbe`). */
  probe?: CallHushingProbe;
  /**
   * Tells when a recording starts, changes or ends. While it does, the probe is asked on that and
   * otherwise only every `PROBE_ANYWAY_MS`; whenever it does not, at every poll. Started and
   * stopped with the polling.
   */
  audioChanges?: AudioChanges;
  /** Optional exclusion options used when ingesting push frames via `ingestNativeFrame()`. */
  nativeFilter?: ParsePactlOptions;
  /** Injectable monotonic wall clock for deterministic hysteresis testing. */
  now?: () => number;
  /** Optional initial subscriber notified whenever the effective `CallHushingSignal` changes. */
  onSignal?: (signal: CallHushingSignal, state: CallHushingState) => void;
}

/** The longest the probe is left unasked while `audioChanges` reports no recording changing. */
const PROBE_ANYWAY_MS = 30_000;

function signalsEqual(a: CallHushingSignal, b: CallHushingSignal): boolean {
  return (
    a.active === b.active &&
    a.source === b.source &&
    a.appName === b.appName &&
    a.streamCount === b.streamCount
  );
}

/**
 * Hysteresis-debounced OS-mic call-hushing monitor.
 *
 * - Fast hush engagement (`engageDebounceMs`, default 250 ms) when an external mic stream appears.
 * - Gentle release hold (`releaseHoldMs`, default 4000 ms) after external streams end so mute/unmute
 *   toggles during calls never chatter.
 * - Emits exact `CallHushingSignal` payloads compatible 1:1 with `OsContextEventBus.updateCallHushing()`.
 */
export class CallHushingMonitor {
  private config: CallHushingConfig;
  private readonly probe?: CallHushingProbe;
  private readonly audioChanges?: AudioChanges;
  private readonly nativeFilter: ParsePactlOptions;
  private readonly now: () => number;
  private readonly listeners = new Set<(signal: CallHushingSignal, state: CallHushingState) => void>();

  private phase: CallHushingPhase = "clear";
  private active = false;
  private source: CallHushingSource = "none";
  private appName: string | null = null;
  private clients: ActiveMicCaptureClient[] = [];
  private pendingClients: ActiveMicCaptureClient[] = [];
  private pendingSource: CallHushingSource = "none";
  private engageDeadlineMs: number | null = null;
  private hushedSinceMs: number | null = null;
  private releaseDeadlineMs: number | null = null;
  private lastSignal: CallHushingSignal;
  private updatedAtMs: number;

  private engageTimer: ReturnType<typeof setTimeout> | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  /** Whether a recording changed since the probe was last asked. */
  private recordingChanged = true;
  private probedAtMs = Number.NEGATIVE_INFINITY;
  private stopListening: (() => void) | null = null;
  private disposed = false;

  constructor(options: CallHushingMonitorOptions = {}) {
    this.config = {
      ...DEFAULT_CALL_HUSHING_CONFIG,
      ...options.config,
      engageDebounceMs: Math.max(
        0,
        Math.round(options.config?.engageDebounceMs ?? DEFAULT_CALL_HUSHING_CONFIG.engageDebounceMs),
      ),
      releaseHoldMs: Math.max(
        0,
        Math.round(options.config?.releaseHoldMs ?? DEFAULT_CALL_HUSHING_CONFIG.releaseHoldMs),
      ),
      pollIntervalMs: Math.max(
        250,
        Math.round(options.config?.pollIntervalMs ?? DEFAULT_CALL_HUSHING_CONFIG.pollIntervalMs),
      ),
    };
    this.probe = options.probe;
    this.audioChanges = options.audioChanges;
    this.nativeFilter = options.nativeFilter ?? {};
    this.now = options.now ?? (() => Date.now());
    const initTs = this.now();
    this.updatedAtMs = initTs;
    this.lastSignal = {
      active: false,
      source: "none",
      streamCount: 0,
      detectedAtMs: initTs,
    };
    if (options.onSignal) {
      this.listeners.add(options.onSignal);
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  getSignal(): CallHushingSignal {
    return { ...this.lastSignal };
  }

  getState(): CallHushingState {
    return {
      enabled: this.config.enabled,
      active: this.active,
      phase: this.phase,
      source: this.source,
      appName: this.appName,
      streamCount: this.clients.length,
      clients: this.clients.map((c) => ({ ...c })),
      hushedSinceMs: this.hushedSinceMs,
      releaseScheduledAtMs: this.releaseDeadlineMs,
      lastSignal: { ...this.lastSignal },
      updatedAtMs: this.updatedAtMs,
    };
  }

  onSignal(listener: (signal: CallHushingSignal, state: CallHushingState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setEnabled(enabled: boolean): CallHushingSignal {
    this.config = { ...this.config, enabled };
    if (!enabled) {
      this.clearTransitionTimers();
      this.stopPolling();
      this.resetToClear(this.now());
    }
    return this.getSignal();
  }

  /** Starts periodic `unref()`'d polling against the configured probe (no-op when disabled or no probe). */
  start(): void {
    if (this.disposed || !this.config.enabled || !this.probe) return;
    if (this.pollTimer !== null) return;
    void this.pollNow();
    this.pollTimer = setInterval(() => {
      if (this.mustProbe()) void this.pollNow();
    }, this.config.pollIntervalMs);
    this.pollTimer.unref?.();
    this.stopListening =
      this.audioChanges?.onChange((change) => {
        if (change === "playing") return;
        this.recordingChanged = true;
        // Never oftener than the polls: a program that changes its recording all the time waits
        // for the next one.
        if (this.sinceProbeMs() >= this.config.pollIntervalMs) void this.pollNow();
      }) ?? null;
    this.audioChanges?.start();
  }

  private sinceProbeMs(): number {
    return performance.now() - this.probedAtMs;
  }

  private mustProbe(): boolean {
    if (this.audioChanges?.live !== true || this.recordingChanged) return true;
    return this.sinceProbeMs() >= PROBE_ANYWAY_MS;
  }

  /** Stops periodic polling and pending hysteresis timers. */
  stop(): void {
    this.stopPolling();
    this.clearTransitionTimers();
  }

  /** Stops all timers and clears listeners permanently. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }

  /** Runs a single probe cycle immediately and feeds the hysteresis state machine. */
  async pollNow(): Promise<CallHushingSignal> {
    if (this.disposed || !this.config.enabled || !this.probe) {
      return this.getSignal();
    }
    if (this.pollingInFlight) {
      return this.getSignal();
    }
    this.pollingInFlight = true;
    this.recordingChanged = false;
    this.probedAtMs = performance.now();
    try {
      const clients = await this.probe.probe();
      if (this.probe.failed === true) this.recordingChanged = true;
      if (this.disposed || !this.config.enabled) return this.getSignal();
      return this.observeClients(clients, this.probe.source, this.now());
    } finally {
      this.pollingInFlight = false;
    }
  }

  /**
   * Push-ingests a native substrate `media_state` / `micActiveClients` frame from Windows WASAPI
   * or macOS CoreAudio (`NativeSubstrateSupervisor`) with zero shell invocation.
   */
  ingestNativeFrame(frame: CallHushingNativeFrame): CallHushingSignal {
    if (this.disposed || !this.config.enabled) return this.getSignal();
    const { source, clients } = normalizeNativeCallFrame(frame, this.nativeFilter);
    const ts =
      typeof frame.timestampMs === "number" && Number.isFinite(frame.timestampMs)
        ? frame.timestampMs
        : this.now();
    return this.observeClients(clients, source, ts);
  }

  /**
   * Feeds a fresh observation of active external microphone capture clients into the
   * hysteresis state machine.
   */
  observeClients(
    clients: readonly ActiveMicCaptureClient[],
    source: Exclude<CallHushingSource, "none">,
    nowMs = this.now(),
  ): CallHushingSignal {
    if (this.disposed || !this.config.enabled) return this.getSignal();
    const activeClients = clients.filter((c) => !c.corked);
    this.updatedAtMs = nowMs;

    if (activeClients.length > 0) {
      // Cancel any pending release hold: the call is still active (prevents mic-toggle chatter!).
      this.clearReleaseTimer();
      this.releaseDeadlineMs = null;

      if (this.active) {
        this.phase = "hushed";
        this.clients = activeClients.map((c) => ({ ...c }));
        this.source = activeClients[0]?.source ?? source;
        this.appName = activeClients[0]?.appName ?? this.appName;
        this.maybeEmitSignal(nowMs);
        return this.getSignal();
      }

      this.pendingClients = activeClients.map((c) => ({ ...c }));
      this.pendingSource = activeClients[0]?.source ?? source;

      if (this.config.engageDebounceMs === 0) {
        this.commitEngage(nowMs);
        return this.getSignal();
      }

      if (this.engageDeadlineMs === null) {
        this.engageDeadlineMs = nowMs + this.config.engageDebounceMs;
        this.phase = "pending-hush";
        this.armEngageTimer(this.config.engageDebounceMs);
      } else if (nowMs >= this.engageDeadlineMs) {
        this.commitEngage(nowMs);
      }
      return this.getSignal();
    }

    // No external mic capture clients observed right now.
    this.pendingClients = [];
    this.pendingSource = "none";
    this.clearEngageTimer();
    this.engageDeadlineMs = null;

    if (!this.active) {
      if (this.phase !== "clear") {
        this.phase = "clear";
      }
      return this.getSignal();
    }

    // Currently hushed: hold for `releaseHoldMs` (3-5 s default) before releasing.
    if (this.config.releaseHoldMs === 0) {
      this.resetToClear(nowMs);
      return this.getSignal();
    }

    if (this.releaseDeadlineMs === null) {
      this.releaseDeadlineMs = nowMs + this.config.releaseHoldMs;
      this.phase = "releasing";
      this.armReleaseTimer(this.config.releaseHoldMs);
    } else if (nowMs >= this.releaseDeadlineMs) {
      this.resetToClear(nowMs);
    }
    return this.getSignal();
  }

  /**
   * Evaluates any pending engage/release hysteresis deadlines against `nowMs`.
   * Useful for deterministic unit tests using an injectable clock without real sleeps.
   */
  tick(nowMs = this.now()): CallHushingSignal {
    if (this.disposed || !this.config.enabled) return this.getSignal();
    if (
      !this.active &&
      this.phase === "pending-hush" &&
      this.engageDeadlineMs !== null &&
      nowMs >= this.engageDeadlineMs &&
      this.pendingClients.length > 0
    ) {
      this.commitEngage(nowMs);
    }
    if (
      this.active &&
      this.phase === "releasing" &&
      this.releaseDeadlineMs !== null &&
      nowMs >= this.releaseDeadlineMs
    ) {
      this.resetToClear(nowMs);
    }
    return this.getSignal();
  }

  private commitEngage(nowMs: number): void {
    this.clearEngageTimer();
    this.engageDeadlineMs = null;
    this.clearReleaseTimer();
    this.releaseDeadlineMs = null;
    this.active = true;
    this.phase = "hushed";
    this.clients = this.pendingClients.map((c) => ({ ...c }));
    this.source =
      this.clients[0]?.source ??
      (this.pendingSource !== "none" ? this.pendingSource : "app");
    this.appName = this.clients[0]?.appName ?? "Active call";
    this.hushedSinceMs = nowMs;
    this.updatedAtMs = nowMs;
    this.maybeEmitSignal(nowMs);
  }

  private resetToClear(nowMs: number): void {
    this.clearTransitionTimers();
    this.engageDeadlineMs = null;
    this.releaseDeadlineMs = null;
    this.pendingClients = [];
    this.pendingSource = "none";
    this.active = false;
    this.phase = "clear";
    this.source = "none";
    this.appName = null;
    this.clients = [];
    this.hushedSinceMs = null;
    this.updatedAtMs = nowMs;
    this.maybeEmitSignal(nowMs);
  }

  private maybeEmitSignal(nowMs: number): void {
    const next: CallHushingSignal = this.active
      ? {
          active: true,
          source: this.source,
          ...(this.appName ? { appName: this.appName } : {}),
          streamCount: this.clients.length,
          detectedAtMs: nowMs,
        }
      : {
          active: false,
          source: "none",
          streamCount: 0,
          detectedAtMs: nowMs,
        };
    if (signalsEqual(this.lastSignal, next)) return;
    this.lastSignal = next;
    const stateSnapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener({ ...next }, stateSnapshot);
      } catch {
        // Isolate subscriber errors so OS-mic hushing never crashes voice control.
      }
    }
  }

  private armEngageTimer(delayMs: number): void {
    this.clearEngageTimer();
    this.engageTimer = setTimeout(() => {
      this.engageTimer = null;
      this.tick(this.now());
    }, delayMs);
    this.engageTimer.unref?.();
  }

  private armReleaseTimer(delayMs: number): void {
    this.clearReleaseTimer();
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      this.tick(this.now());
    }, delayMs);
    this.releaseTimer.unref?.();
  }

  private clearEngageTimer(): void {
    if (this.engageTimer !== null) {
      clearTimeout(this.engageTimer);
      this.engageTimer = null;
    }
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private clearTransitionTimers(): void {
    this.clearEngageTimer();
    this.clearReleaseTimer();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopListening?.();
    this.stopListening = null;
    this.audioChanges?.stop();
  }
}
