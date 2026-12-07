import {
  DEFAULT_MIC_DEVICE_PREFERENCE,
  type AudioInputDeviceInfo,
  type MicDevicePreference,
  type MicHotplugEventReason,
  type MicHotplugState,
  type MicHotplugStatusKind,
} from "../../shared/nativeVoiceIpc.ts";

/**
 * `V-6a`: Resilient USB Mic Hot-Plug & Device Selector Controller.
 *
 * 100% browser-safe and Node-safe (zero Node builtins, zero global DOM type assumptions)
 * so it compiles under both `tsconfig.node.json` and `tsconfig.web.json`.
 *
 * Key invariants:
 * - Tracks preferred `deviceId`, `preferredLabel`, and `preferredGroupId` so USB mics
 *   recover automatically even when Chromium rotates `deviceId` hashes across replugs.
 * - Listens to both `MediaStreamTrack.onended` and `navigator.mediaDevices` `"devicechange"`
 *   with debounced exponential backoff and serialized rebinds (never leaks orphan tracks).
 * - Falls back cleanly to the OS default microphone without tearing down the shared
 *   clock-locked `AudioContext` or losing WebRTC APM (`echoCancellation`, `noiseSuppression`,
 *   `autoGainControl`).
 * - Strictly respects `voiceMuted`, `micMuted`, and `handsOff` — never silently re-opens
 *   a muted or hands-off microphone on `devicechange` or `track.onended`.
 */

export interface MediaDeviceInfoLike {
  readonly deviceId: string;
  readonly groupId?: string;
  readonly kind: string;
  readonly label?: string;
}

export interface MediaStreamTrackLike {
  readonly kind?: string;
  readonly id?: string;
  readonly label?: string;
  readonly readyState?: string;
  onended?: ((ev: never) => unknown) | null;
  addEventListener?(type: "ended", listener: () => void): void;
  removeEventListener?(type: "ended", listener: () => void): void;
  getSettings?(): { deviceId?: string; groupId?: string };
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): readonly MediaStreamTrackLike[];
  getAudioTracks?(): readonly MediaStreamTrackLike[];
}

export interface MicAudioConstraints {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  channelCount: number;
  deviceId?: string | { exact: string } | { ideal: string };
}

export interface MediaDevicesLike {
  getUserMedia(constraints: { audio: MicAudioConstraints | boolean }): Promise<MediaStreamLike>;
  enumerateDevices?(): Promise<readonly MediaDeviceInfoLike[]>;
  addEventListener?(type: "devicechange", listener: () => void): void;
  removeEventListener?(type: "devicechange", listener: () => void): void;
}

export interface MicBlockedFlags {
  voiceMuted?: boolean;
  micMuted?: boolean;
  handsOff?: boolean;
}

export interface MicHotplugStreamBoundInfo {
  deviceId: string | null;
  label: string | null;
  groupId: string | null;
  usedFallbackDefault: boolean;
  reason: MicHotplugEventReason;
}

export interface MicHotplugControllerOptions {
  /** Injectable `navigator.mediaDevices` (auto-resolved from `globalThis.navigator` when omitted). */
  mediaDevices?: MediaDevicesLike | null;
  /** Initial preferred mic device / label / auto-rebind policy. */
  preference?: Partial<MicDevicePreference>;
  /** Debounce window for bursty OS `devicechange` notifications (default 250 ms). */
  debounceMs?: number;
  /** Initial reconnect backoff delay after `track.onended` or transient open failure (default 300 ms). */
  backoffBaseMs?: number;
  /** Maximum exponential backoff delay between reconnect retries (default 4000 ms). */
  backoffMaxMs?: number;
  /** Maximum consecutive failed reconnect retries before entering `"unavailable"` (default 5). */
  maxReconnectAttempts?: number;
  /** Optional dynamic guard checked before every automatic rebind (`voiceMuted` / `micMuted` / `handsOff`). */
  isBlocked?: () => MicBlockedFlags;
  /** Invoked whenever a microphone stream is opened or seamlessly rebound. */
  onStreamBound?: (
    stream: MediaStreamLike,
    info: MicHotplugStreamBoundInfo,
  ) => Promise<void> | void;
  /** Invoked when the active microphone track ends unexpectedly before replacement is bound. */
  onStreamLost?: (reason: MicHotplugEventReason) => void;
  /** Invoked whenever device list, active device, fallback state, or reconnect status changes. */
  onStateChange?: (state: MicHotplugState) => void;
  /** Injectable wall clock for deterministic unit tests. */
  now?: () => number;
}

export interface PreferredAudioInputMatch {
  device: AudioInputDeviceInfo | null;
  matchedBy: "deviceId" | "label" | "groupId" | "default" | "none";
}

function normalizeLabelForMatch(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:default|communications)\s*-\s*/i, "")
    .replace(/\s+/g, " ");
}

function normalizeBaseLabelWithoutUsbId(raw: string): string {
  return normalizeLabelForMatch(raw).replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").trim();
}

/** Normalizes raw `enumerateDevices()` entries into clean, deduplicated `AudioInputDeviceInfo` records. */
export function normalizeAudioInputDevices(
  rawDevices: readonly MediaDeviceInfoLike[],
): AudioInputDeviceInfo[] {
  const byId = new Map<string, AudioInputDeviceInfo>();
  let unlabeledCount = 0;

  for (const dev of rawDevices) {
    if (dev.kind !== "audioinput") continue;
    const deviceId = typeof dev.deviceId === "string" ? dev.deviceId.trim() : "";
    if (!deviceId) continue;
    const groupId = typeof dev.groupId === "string" ? dev.groupId.trim() : "";
    const rawLabel = typeof dev.label === "string" ? dev.label.trim() : "";
    const isDefault = deviceId === "default";
    const isCommunications = deviceId === "communications";
    let label = rawLabel;
    if (!label) {
      if (isDefault) label = "System Default Microphone";
      else if (isCommunications) label = "Communications Microphone";
      else {
        unlabeledCount += 1;
        label = `Microphone ${unlabeledCount}`;
      }
    }
    const existing = byId.get(deviceId);
    if (!existing || (rawLabel.length > 0 && existing.label.startsWith("Microphone "))) {
      byId.set(deviceId, {
        deviceId,
        groupId,
        label,
        isDefault,
        ...(isCommunications ? { isCommunications: true } : {}),
      });
    }
  }

  return [...byId.values()];
}

/**
 * Matches a saved `MicDevicePreference` against currently enumerated audio input devices.
 * Priority: exact `deviceId` -> normalized `preferredLabel` (survives Chromium USB deviceId rotation!)
 * -> unique `preferredGroupId` -> OS `"default"` / first available device.
 */
export function matchPreferredAudioInput(
  devices: readonly AudioInputDeviceInfo[],
  preference: MicDevicePreference,
): PreferredAudioInputMatch {
  if (devices.length === 0) {
    return { device: null, matchedBy: "none" };
  }

  const prefId = preference.preferredDeviceId.trim();
  const prefLabel = preference.preferredLabel?.trim() ?? "";
  const prefGroupId = preference.preferredGroupId?.trim() ?? "";
  const wantsExplicitDevice = Boolean((prefId && prefId !== "default") || prefLabel);

  if (wantsExplicitDevice) {
    if (prefId && prefId !== "default") {
      const exact = devices.find((d) => d.deviceId === prefId);
      if (exact) return { device: exact, matchedBy: "deviceId" };
    }

    if (prefLabel) {
      const normTarget = normalizeLabelForMatch(prefLabel);
      const exactLabel = devices.find(
        (d) => !d.isDefault && !d.isCommunications && normalizeLabelForMatch(d.label) === normTarget,
      );
      if (exactLabel) return { device: exactLabel, matchedBy: "label" };

      const baseTarget = normalizeBaseLabelWithoutUsbId(prefLabel);
      if (baseTarget) {
        const baseMatches = devices.filter(
          (d) =>
            !d.isDefault &&
            !d.isCommunications &&
            normalizeBaseLabelWithoutUsbId(d.label) === baseTarget,
        );
        if (baseMatches.length === 1 && baseMatches[0]) {
          return { device: baseMatches[0], matchedBy: "label" };
        }
      }
    }

    if (prefGroupId) {
      const groupMatches = devices.filter(
        (d) => !d.isDefault && !d.isCommunications && d.groupId === prefGroupId,
      );
      if (groupMatches.length === 1 && groupMatches[0]) {
        return { device: groupMatches[0], matchedBy: "groupId" };
      }
    }
  }

  const defaultDev = devices.find((d) => d.isDefault) ?? devices[0] ?? null;
  return { device: defaultDev, matchedBy: defaultDev ? "default" : "none" };
}

/** Builds WebRTC APM audio constraints preserving echo cancellation, noise suppression, and AGC. */
export function buildMicAudioConstraints(deviceId?: string | null): MicAudioConstraints {
  const cleanId = deviceId?.trim() ?? "";
  return {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    ...(cleanId && cleanId !== "default" ? { deviceId: { exact: cleanId } } : {}),
  };
}

function getGlobalMediaDevices(): MediaDevicesLike | null {
  const nav = (globalThis as { navigator?: { mediaDevices?: MediaDevicesLike } }).navigator;
  return nav?.mediaDevices ?? null;
}

function audioTracksOf(stream: MediaStreamLike): readonly MediaStreamTrackLike[] {
  if (typeof stream.getAudioTracks === "function") {
    const audio = stream.getAudioTracks();
    if (audio.length > 0) return audio;
  }
  return stream.getTracks();
}

function stopStreamTracks(stream: MediaStreamLike | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore tracks already stopped by the OS after USB disconnect.
    }
  }
}

function isDeviceNotFoundOrOverconstrained(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  return (
    name === "OverconstrainedError" ||
    name === "ConstraintNotSatisfiedError" ||
    name === "NotFoundError" ||
    name === "DevicesNotFoundError"
  );
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Manages resilient microphone acquisition, USB unplug/replug recovery, label-based device
 * identity matching across Chromium `deviceId` rotations, fallback to OS default mic, and
 * strict suppression while `voiceMuted` / `micMuted` / `handsOff` is active.
 */
export class MicHotplugController {
  private readonly explicitMediaDevices: MediaDevicesLike | null | undefined;
  private readonly debounceMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly isBlockedFn?: () => MicBlockedFlags;
  private readonly onStreamBound?: MicHotplugControllerOptions["onStreamBound"];
  private readonly onStreamLost?: MicHotplugControllerOptions["onStreamLost"];
  private readonly onStateChange?: MicHotplugControllerOptions["onStateChange"];
  private readonly now: () => number;

  private preference: MicDevicePreference;
  private blockedFlags: MicBlockedFlags = {};
  private wanted = false;
  private disposed = false;
  private generation = 0;

  private activeStream: MediaStreamLike | null = null;
  private detachTrackListeners: (() => void)[] = [];
  private deviceChangeBound = false;
  private boundMediaDevices: MediaDevicesLike | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private rebindChain: Promise<void> = Promise.resolve();

  private state: MicHotplugState;

  private readonly handleDeviceChange = (): void => {
    if (this.disposed) return;
    this.scheduleDeviceChangeCheck();
  };

  constructor(options: MicHotplugControllerOptions = {}) {
    this.explicitMediaDevices = options.mediaDevices;
    this.debounceMs = Math.max(0, Math.round(options.debounceMs ?? 250));
    this.backoffBaseMs = Math.max(20, Math.round(options.backoffBaseMs ?? 300));
    this.backoffMaxMs = Math.max(this.backoffBaseMs, Math.round(options.backoffMaxMs ?? 4_000));
    this.maxReconnectAttempts = Math.max(1, Math.round(options.maxReconnectAttempts ?? 5));
    this.isBlockedFn = options.isBlocked;
    this.onStreamBound = options.onStreamBound;
    this.onStreamLost = options.onStreamLost;
    this.onStateChange = options.onStateChange;
    this.now = options.now ?? (() => Date.now());
    this.preference = {
      ...DEFAULT_MIC_DEVICE_PREFERENCE,
      ...options.preference,
      preferredDeviceId:
        options.preference?.preferredDeviceId?.trim() || DEFAULT_MIC_DEVICE_PREFERENCE.preferredDeviceId,
    };
    this.state = {
      status: "idle",
      activeDeviceId: null,
      activeLabel: null,
      usingFallbackDefault: false,
      preferred: { ...this.preference },
      devices: [],
      reconnectAttempts: 0,
      lastReason: "initial",
      lastError: null,
      updatedAtMs: this.now(),
    };
  }

  private resolveMediaDevices(): MediaDevicesLike | null {
    if (this.explicitMediaDevices !== undefined) return this.explicitMediaDevices;
    return getGlobalMediaDevices();
  }

  private suppressionReason(): "hands-off-suppressed" | "muted-suppressed" | null {
    const dynamic = this.isBlockedFn?.() ?? {};
    const handsOff = dynamic.handsOff === true || this.blockedFlags.handsOff === true;
    if (handsOff) return "hands-off-suppressed";
    const muted =
      dynamic.micMuted === true ||
      dynamic.voiceMuted === true ||
      this.blockedFlags.micMuted === true ||
      this.blockedFlags.voiceMuted === true;
    if (muted) return "muted-suppressed";
    return null;
  }

  get isActive(): boolean {
    return this.activeStream !== null;
  }

  get isWanted(): boolean {
    return this.wanted;
  }

  getState(): MicHotplugState {
    return {
      ...this.state,
      preferred: { ...this.state.preferred },
      devices: this.state.devices.map((d) => ({ ...d })),
    };
  }

  /** Updates imperative mute/hands-off guard flags; cancels any pending hot-plug reconnect when blocked. */
  setBlockedState(flags: MicBlockedFlags): void {
    this.blockedFlags = {
      ...this.blockedFlags,
      ...(flags.voiceMuted !== undefined ? { voiceMuted: flags.voiceMuted } : {}),
      ...(flags.micMuted !== undefined ? { micMuted: flags.micMuted } : {}),
      ...(flags.handsOff !== undefined ? { handsOff: flags.handsOff } : {}),
    };
    const reason = this.suppressionReason();
    if (reason) {
      this.clearTimers();
      if (!this.activeStream && this.state.status !== "idle") {
        this.updateState({
          status: "muted",
          reconnectAttempts: 0,
          lastReason: reason,
        });
      }
    }
  }

  /** Lists currently available `audioinput` devices without opening the microphone. */
  async listDevices(): Promise<AudioInputDeviceInfo[]> {
    const md = this.resolveMediaDevices();
    if (!md || typeof md.enumerateDevices !== "function") {
      return [...this.state.devices];
    }
    try {
      const raw = await md.enumerateDevices();
      const normalized = normalizeAudioInputDevices(raw);
      this.updateState({ devices: normalized });
      return normalized;
    } catch {
      return [...this.state.devices];
    }
  }

  /**
   * Updates preferred microphone device/label/autoRebind policy.
   * When already capturing and not suppressed, seamlessly rebinds to the newly preferred device.
   */
  async setPreference(patch: Partial<MicDevicePreference>): Promise<MicHotplugState> {
    const nextId =
      patch.preferredDeviceId !== undefined
        ? patch.preferredDeviceId.trim() || "default"
        : this.preference.preferredDeviceId;
    const clearingExplicit = patch.preferredDeviceId !== undefined && nextId === "default";
    this.preference = {
      ...this.preference,
      ...patch,
      preferredDeviceId: nextId,
      ...(clearingExplicit && patch.preferredLabel === undefined ? { preferredLabel: undefined } : {}),
      ...(clearingExplicit && patch.preferredGroupId === undefined
        ? { preferredGroupId: undefined }
        : {}),
    };
    this.updateState({ preferred: { ...this.preference } });

    if (this.wanted && !this.disposed) {
      const suppressed = this.suppressionReason();
      if (suppressed) {
        this.updateState({ lastReason: suppressed });
        return this.getState();
      }
      await this.enqueueRebind("device-selected");
    }
    return this.getState();
  }

  /**
   * Starts microphone capture using the preferred device (falling back cleanly to OS default
   * if missing) and arms USB unplug (`track.onended`) + replug (`devicechange`) recovery.
   */
  async start(): Promise<{ stream: MediaStreamLike; state: MicHotplugState }> {
    if (this.disposed) {
      throw new Error("MicHotplugController has been disposed.");
    }
    const md = this.resolveMediaDevices();
    if (!md || typeof md.getUserMedia !== "function") {
      throw new Error("Microphone capture API (navigator.mediaDevices.getUserMedia) is unavailable.");
    }
    this.wanted = true;
    this.attachDeviceChangeListener(md);
    this.clearTimers();

    if (this.activeStream) {
      return { stream: this.activeStream, state: this.getState() };
    }

    const gen = ++this.generation;
    const stream = await this.openAndBindStream(md, gen, "initial");
    return { stream, state: this.getState() };
  }

  /** Stops microphone capture and disarms pending hot-plug retries. */
  stop(): void {
    this.wanted = false;
    this.generation += 1;
    this.clearTimers();
    this.detachCurrentTrackListeners();
    stopStreamTracks(this.activeStream);
    this.activeStream = null;
    this.updateState({
      status: "idle",
      activeDeviceId: null,
      activeLabel: null,
      usingFallbackDefault: false,
      reconnectAttempts: 0,
      lastReason: "stopped",
      lastError: null,
    });
  }

  /** Releases active capture tracks, timers, and `devicechange` listeners permanently. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.detachDeviceChangeListener();
  }

  private attachDeviceChangeListener(md: MediaDevicesLike): void {
    if (this.deviceChangeBound && this.boundMediaDevices === md) return;
    this.detachDeviceChangeListener();
    if (typeof md.addEventListener === "function") {
      md.addEventListener("devicechange", this.handleDeviceChange);
      this.deviceChangeBound = true;
      this.boundMediaDevices = md;
    }
  }

  private detachDeviceChangeListener(): void {
    if (this.deviceChangeBound && this.boundMediaDevices) {
      this.boundMediaDevices.removeEventListener?.("devicechange", this.handleDeviceChange);
    }
    this.deviceChangeBound = false;
    this.boundMediaDevices = null;
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private detachCurrentTrackListeners(): void {
    for (const detach of this.detachTrackListeners) {
      try {
        detach();
      } catch {
        // Ignore teardown errors on already-ended tracks.
      }
    }
    this.detachTrackListeners = [];
  }

  private attachTrackEndedListeners(stream: MediaStreamLike, gen: number): void {
    this.detachCurrentTrackListeners();
    const tracks = audioTracksOf(stream);
    for (const track of tracks) {
      const onEnded = (): void => {
        if (this.disposed || gen !== this.generation || this.activeStream !== stream) return;
        this.handleActiveTrackEnded(stream);
      };
      if (typeof track.addEventListener === "function") {
        track.addEventListener("ended", onEnded);
        this.detachTrackListeners.push(() => track.removeEventListener?.("ended", onEnded));
      } else {
        const previous = track.onended ?? null;
        track.onended = () => {
          onEnded();
          if (typeof previous === "function") {
            (previous as () => void)();
          }
        };
        this.detachTrackListeners.push(() => {
          track.onended = previous;
        });
      }
    }
  }

  private handleActiveTrackEnded(endedStream: MediaStreamLike): void {
    this.detachCurrentTrackListeners();
    stopStreamTracks(endedStream);
    if (this.activeStream === endedStream) {
      this.activeStream = null;
    }
    this.onStreamLost?.("track-ended");

    if (!this.wanted || this.disposed) {
      this.updateState({
        status: "idle",
        activeDeviceId: null,
        activeLabel: null,
        usingFallbackDefault: false,
        lastReason: "stopped",
      });
      return;
    }

    const suppressed = this.suppressionReason();
    if (suppressed) {
      this.clearTimers();
      this.updateState({
        status: "muted",
        activeDeviceId: null,
        activeLabel: null,
        usingFallbackDefault: false,
        reconnectAttempts: 0,
        lastReason: suppressed,
      });
      return;
    }

    if (this.preference.autoRebind === false) {
      this.updateState({
        status: "unavailable",
        activeDeviceId: null,
        activeLabel: null,
        usingFallbackDefault: false,
        lastReason: "track-ended",
      });
      return;
    }

    this.updateState({
      status: "reconnecting",
      activeDeviceId: null,
      activeLabel: null,
      usingFallbackDefault: false,
      lastReason: "track-ended",
    });
    this.scheduleReconnect("track-ended", 0);
  }

  private scheduleDeviceChangeCheck(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const run = (): void => {
      this.debounceTimer = null;
      void this.enqueueRebind("devicechange");
    };
    if (this.debounceMs === 0) {
      run();
    } else {
      this.debounceTimer = setTimeout(run, this.debounceMs);
    }
  }

  private scheduleReconnect(reason: MicHotplugEventReason, attempt: number): void {
    if (this.disposed || !this.wanted) return;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const delay =
      attempt === 0
        ? this.debounceMs
        : Math.min(this.backoffMaxMs, this.backoffBaseMs * Math.pow(2, attempt - 1));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.enqueueRebind(reason, attempt + 1);
    }, delay);
  }

  private enqueueRebind(reason: MicHotplugEventReason, attempt = 0): Promise<void> {
    this.rebindChain = this.rebindChain
      .catch(() => undefined)
      .then(() => this.performRebind(reason, attempt));
    return this.rebindChain;
  }

  private async performRebind(reason: MicHotplugEventReason, attempt: number): Promise<void> {
    if (this.disposed) return;
    const md = this.resolveMediaDevices();
    if (!md) return;

    // Passive device list refresh is always safe even when muted or idle.
    const devices = await this.listDevices();

    const suppressed = this.suppressionReason();
    if (suppressed) {
      this.clearTimers();
      this.updateState({
        status: this.activeStream ? this.state.status : "muted",
        reconnectAttempts: 0,
        lastReason: suppressed,
      });
      return;
    }

    if (!this.wanted) return;
    if (reason !== "device-selected" && this.preference.autoRebind === false) return;

    const match = matchPreferredAudioInput(devices, this.preference);
    const hasExplicitPref = Boolean(
      (this.preference.preferredDeviceId && this.preference.preferredDeviceId !== "default") ||
        this.preference.preferredLabel?.trim(),
    );

    // Check whether an already-active healthy stream even needs to be replaced on `devicechange`.
    if (reason === "devicechange" && this.activeStream) {
      const tracks = audioTracksOf(this.activeStream);
      const trackLive = tracks.length > 0 && tracks.every((t) => t.readyState !== "ended");
      const activeId = this.state.activeDeviceId;
      const activeStillPresent =
        !activeId ||
        activeId === "default" ||
        devices.length === 0 ||
        devices.some((d) => d.deviceId === activeId);

      // If we're on fallback default and the preferred USB device just came back, rebind to it!
      const preferredReturned =
        this.state.usingFallbackDefault &&
        hasExplicitPref &&
        match.device !== null &&
        (match.matchedBy === "deviceId" ||
          match.matchedBy === "label" ||
          match.matchedBy === "groupId");

      if (trackLive && activeStillPresent && !preferredReturned) {
        return;
      }
      if (preferredReturned) {
        reason = "preferred-returned";
      }
    }

    const gen = ++this.generation;
    this.updateState({
      status: "reconnecting",
      reconnectAttempts: attempt,
      lastReason: reason,
    });

    try {
      await this.openAndBindStream(md, gen, reason, devices);
    } catch (error) {
      if (gen !== this.generation || this.disposed || !this.wanted) return;
      const message = formatErrorMessage(error);
      if (attempt < this.maxReconnectAttempts) {
        this.updateState({
          status: "reconnecting",
          reconnectAttempts: attempt + 1,
          lastReason: reason,
          lastError: message,
        });
        this.scheduleReconnect(reason, attempt + 1);
      } else {
        this.updateState({
          status: isDeviceNotFoundOrOverconstrained(error) ? "unavailable" : "error",
          activeDeviceId: this.activeStream ? this.state.activeDeviceId : null,
          activeLabel: this.activeStream ? this.state.activeLabel : null,
          reconnectAttempts: attempt,
          lastReason: "error",
          lastError: message,
        });
      }
    }
  }

  private async openAndBindStream(
    md: MediaDevicesLike,
    gen: number,
    reason: MicHotplugEventReason,
    preEnumerated?: AudioInputDeviceInfo[],
  ): Promise<MediaStreamLike> {
    const devices = preEnumerated ?? (await this.listDevices());
    const hasExplicitPref = Boolean(
      (this.preference.preferredDeviceId && this.preference.preferredDeviceId !== "default") ||
        this.preference.preferredLabel?.trim(),
    );
    const match = matchPreferredAudioInput(devices, this.preference);

    let targetDeviceId: string | null = null;
    let usedFallbackDefault = false;

    if (hasExplicitPref) {
      if (
        match.device &&
        (match.matchedBy === "deviceId" ||
          match.matchedBy === "label" ||
          match.matchedBy === "groupId")
      ) {
        targetDeviceId = match.device.deviceId;
      } else if (devices.length === 0 && this.preference.preferredDeviceId !== "default") {
        // `enumerateDevices()` may be unavailable or empty before first permission grant; try preferred directly.
        targetDeviceId = this.preference.preferredDeviceId;
      } else {
        usedFallbackDefault = true;
      }
    }

    let stream: MediaStreamLike;
    try {
      stream = await md.getUserMedia({
        audio: buildMicAudioConstraints(targetDeviceId),
      });
    } catch (error) {
      // If an explicit preferred device disappeared mid-open, fall back to OS default without crashing!
      if (targetDeviceId && isDeviceNotFoundOrOverconstrained(error)) {
        usedFallbackDefault = true;
        targetDeviceId = null;
        stream = await md.getUserMedia({
          audio: buildMicAudioConstraints(null),
        });
      } else {
        throw error;
      }
    }

    // If stop(), dispose(), mute, or a newer rebind superseded us while getUserMedia was pending, drop cleanly!
    if (this.disposed || !this.wanted || gen !== this.generation || this.suppressionReason()) {
      stopStreamTracks(stream);
      const suppressed = this.suppressionReason();
      if (suppressed) {
        this.updateState({
          status: "muted",
          lastReason: suppressed,
        });
      }
      throw new Error("Microphone acquisition cancelled because capture state changed.");
    }

    const audioTrack = audioTracksOf(stream)[0];
    const trackSettings = audioTrack?.getSettings?.();
    const resolvedDeviceId =
      trackSettings?.deviceId?.trim() || targetDeviceId || match.device?.deviceId || "default";
    const resolvedGroupId = trackSettings?.groupId?.trim() || match.device?.groupId || null;
    const resolvedLabel =
      audioTrack?.label?.trim() ||
      devices.find((d) => d.deviceId === resolvedDeviceId)?.label ||
      match.device?.label ||
      (resolvedDeviceId === "default" ? "System Default Microphone" : null);

    // If Chromium rotated deviceId for a preferred USB mic matched by label/groupId, update saved deviceId
    // so subsequent checks match directly without unnecessary rebinds!
    if (
      !usedFallbackDefault &&
      hasExplicitPref &&
      resolvedDeviceId &&
      resolvedDeviceId !== "default"
    ) {
      this.preference = {
        ...this.preference,
        preferredDeviceId: resolvedDeviceId,
        ...(resolvedLabel ? { preferredLabel: resolvedLabel } : {}),
        ...(resolvedGroupId ? { preferredGroupId: resolvedGroupId } : {}),
      };
    }

    const previousStream = this.activeStream;
    this.detachCurrentTrackListeners();

    try {
      await this.onStreamBound?.(stream, {
        deviceId: resolvedDeviceId,
        label: resolvedLabel,
        groupId: resolvedGroupId,
        usedFallbackDefault,
        reason: usedFallbackDefault ? "fallback-default" : reason,
      });
    } catch (error) {
      stopStreamTracks(stream);
      throw error;
    }

    this.activeStream = stream;
    this.attachTrackEndedListeners(stream, gen);

    if (previousStream && previousStream !== stream) {
      stopStreamTracks(previousStream);
    }

    const finalStatus: MicHotplugStatusKind = usedFallbackDefault ? "fallback-default" : "active";
    const finalReason: MicHotplugEventReason = usedFallbackDefault
      ? "fallback-default"
      : match.matchedBy === "label" && reason === "devicechange"
        ? "preferred-returned"
        : reason;

    this.updateState({
      status: finalStatus,
      activeDeviceId: resolvedDeviceId,
      activeLabel: resolvedLabel,
      usingFallbackDefault: usedFallbackDefault,
      preferred: { ...this.preference },
      reconnectAttempts: 0,
      lastReason: finalReason,
      lastError: null,
    });

    return stream;
  }

  private updateState(patch: Partial<MicHotplugState>): void {
    this.state = {
      ...this.state,
      ...patch,
      updatedAtMs: this.now(),
    };
    this.onStateChange?.(this.getState());
  }
}
