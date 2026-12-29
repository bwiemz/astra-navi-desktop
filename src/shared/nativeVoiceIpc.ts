/**
 * Browser-safe shared contracts for Phase 1 Native Voice Polish:
 * - `V-6a` USB Mic Hot-Plug & Device Selection (`AudioInputDeviceInfo`, `MicDevicePreference`, `MicHotplugState`)
 * - `A-3b` OS-Mic Call-Hushing (`CallHushingSignal`, `CallHushingState`, `CallHushingNativeFrame`)
 * - `V-4b` Optional `>= 16 GB` / LAN Expressive GPU TTS (`ExpressiveGpuTtsConfig`, `ExpressiveGpuTtsStatus`)
 *
 * Strictly zero Node builtins, `process`, `Buffer`, or DOM-only globals so `src/core/*`,
 * `src/main/*`, `src/preload/*`, `src/renderer/*`, and `R-4b` Settings UI can import every
 * type directly under both `tsconfig.node.json` and `tsconfig.web.json`.
 */

export const NATIVE_VOICE_IPC_CHANNELS = {
  micHotplugState: "voice:mic-hotplug-state",
  micDevicePreference: "voice:mic-device-preference",
  callHushingSignal: "voice:call-hushing-signal",
  callHushingState: "voice:call-hushing-state",
  expressiveTtsStatus: "voice:expressive-tts-status",
  pipewireAecStatus: "voice:pipewire-aec-status",
  pipewireAecToggle: "voice:pipewire-aec-toggle",
  liveRoomCalibrationRun: "voice:live-room-calibration-run",
  voiceStudioPackBuild: "voice:studio-pack-build",
  voiceStudioPackValidate: "voice:studio-pack-validate",
  smartTurnStatus: "voice:smart-turn-status",
  smartTurnConfigure: "voice:smart-turn-configure",
  duplexVoiceStatus: "voice:duplex-status",
  duplexVoiceConfigure: "voice:duplex-configure",
  duplexVoiceProbe: "voice:duplex-probe",
  duplexVoiceTaskResolve: "voice:duplex-task-resolve",
} as const;

export type NativeVoiceIpcChannel =
  (typeof NATIVE_VOICE_IPC_CHANNELS)[keyof typeof NATIVE_VOICE_IPC_CHANNELS];

// --- V-6a: USB Mic Hot-Plug & Device Selector ----------------------------

export interface AudioInputDeviceInfo {
  deviceId: string;
  groupId: string;
  label: string;
  isDefault: boolean;
  isCommunications?: boolean;
}

export interface MicDevicePreference {
  /** Preferred WebRTC `audioinput` deviceId, or `"default"` / empty for OS default mic. */
  preferredDeviceId: string;
  /**
   * Last known human-readable device label used to recover a USB mic when Chromium
   * rotates `deviceId` hashes across unplug/replug cycles.
   */
  preferredLabel?: string;
  /** Optional Chromium `groupId` tie-breaker across USB replugs. */
  preferredGroupId?: string;
  /** Automatically rebind on USB unplug/replug & fall back to OS default (default `true`). */
  autoRebind?: boolean;
}

export const DEFAULT_MIC_DEVICE_PREFERENCE: Readonly<MicDevicePreference> = {
  preferredDeviceId: "default",
  autoRebind: true,
};

export type MicHotplugStatusKind =
  | "idle"
  | "active"
  | "reconnecting"
  | "fallback-default"
  | "unavailable"
  | "muted"
  | "error";

export type MicHotplugEventReason =
  | "initial"
  | "device-selected"
  | "track-ended"
  | "devicechange"
  | "preferred-returned"
  | "fallback-default"
  | "muted-suppressed"
  | "hands-off-suppressed"
  | "stopped"
  | "error";

export interface MicHotplugState {
  status: MicHotplugStatusKind;
  activeDeviceId: string | null;
  activeLabel: string | null;
  usingFallbackDefault: boolean;
  preferred: MicDevicePreference;
  devices: AudioInputDeviceInfo[];
  reconnectAttempts: number;
  lastReason: MicHotplugEventReason;
  lastError: string | null;
  updatedAtMs: number;
}

// --- A-3b: OS-Mic Call-Hushing -------------------------------------------

export type CallHushingSource = "pipewire" | "wasapi" | "coreaudio" | "app" | "none";

/**
 * Exact 1:1 signal contract consumed by `OsContextEventBus.updateCallHushing(signal)`
 * (`feat/p1-soul-memory`) and `R-4b` Settings UI.
 */
export interface CallHushingSignal {
  active: boolean;
  source: CallHushingSource;
  appName?: string;
  streamCount?: number;
  detectedAtMs: number;
}

export interface ActiveMicCaptureClient {
  appName: string;
  binary?: string;
  pid?: number;
  mediaName?: string;
  source: Exclude<CallHushingSource, "none">;
  corked?: boolean;
}

/**
 * Native substrate `media_state` / `micActiveClients` frame ingested from
 * Subtrack 4A (`NativeSubstrateSupervisor`) on Windows (WASAPI) or macOS (CoreAudio).
 */
export interface CallHushingNativeFrame {
  source?: Exclude<CallHushingSource, "none">;
  micActive?: boolean;
  micActiveClients?: readonly (string | ActiveMicCaptureClient)[];
  activeApp?: string;
  timestampMs?: number;
}

export type CallHushingPhase = "clear" | "pending-hush" | "hushed" | "releasing";

export interface CallHushingConfig {
  /** Automatically hush proactive speech & wake-word triggers during external calls. */
  enabled: boolean;
  /** Quick engage debounce in ms when an external mic stream appears (default 250 ms). */
  engageDebounceMs: number;
  /** Gentle release hold in ms after external mic streams end to prevent mic-toggle chatter (default 4000 ms). */
  releaseHoldMs: number;
  /** Linux PipeWire/PulseAudio poll interval in ms when background polling is started (default 2000 ms). */
  pollIntervalMs: number;
}

export const DEFAULT_CALL_HUSHING_CONFIG: Readonly<CallHushingConfig> = {
  enabled: true,
  engageDebounceMs: 250,
  releaseHoldMs: 4_000,
  pollIntervalMs: 2_000,
};

export interface CallHushingState {
  enabled: boolean;
  active: boolean;
  phase: CallHushingPhase;
  source: CallHushingSource;
  appName: string | null;
  streamCount: number;
  clients: ActiveMicCaptureClient[];
  hushedSinceMs: number | null;
  releaseScheduledAtMs: number | null;
  lastSignal: CallHushingSignal;
  updatedAtMs: number;
}

// --- V-4b: Optional >= 16 GB / LAN Expressive GPU TTS --------------------

export type ExpressiveGpuTtsMode = "off" | "local-gpu" | "lan-pinned";

export type ExpressiveGpuTtsEngine =
  | "qwen3-tts"
  | "kokoro-gpu"
  | "chatterbox-turbo"
  | "openai-audio-wav";

export type ExpressiveGpuTtsFallbackReason =
  | "none"
  | "loading"
  | "disabled"
  | "consent-required"
  | "vram-tier-below-16gb"
  | "insufficient-free-vram"
  | "game-mode"
  | "pin-required"
  | "pin-mismatch"
  | "host-rejected"
  | "offline-or-unreachable"
  | "timeout"
  | "http-error"
  | "unsupported-language";

/**
 * Configuration for the optional `>= 16 GB` local / pinned-LAN expressive GPU TTS backend.
 * Strictly default-OFF (`enabled: false`) and `R-2` consent-gated (`userConsented: false`)
 * so default boot makes zero network requests.
 */
export interface ExpressiveGpuTtsConfig {
  /** Default `false`. Zero network or GPU TTS requests while disabled. */
  enabled: boolean;
  /** Explicit `R-2` user consent flag; required before any local/LAN GPU TTS request is sent. */
  userConsented: boolean;
  /** Operating mode: `"off"`, `"local-gpu"` (loopback >=16 GB VRAM), or `"lan-pinned"` (LAN HTTPS + SHA-256 DER pin). */
  mode: ExpressiveGpuTtsMode;
  /** Endpoint wire format / engine family. */
  engine: ExpressiveGpuTtsEngine;
  /** Optional provider label (e.g. `"qwen3-tts"`, `"kokoro-gpu"`, `"openai-compatible"`). */
  provider?: string;
  /** Loopback (`http://127.0.0.1:<port>`) or private-LAN HTTPS (`https://192.168.x.y:<port>`) base URL. */
  endpointUrl: string;
  /** Optional explicit HTTP path override (defaults to `/v1/tts/stream` or `/v1/audio/speech`). */
  endpointPath?: string;
  /** Model identifier sent in request JSON (e.g. `"qwen3-tts-0.6b"`, `"kokoro-gpu"`, `"tts-1"`). */
  model: string;
  /** Speaker/voice identifier requested from the expressive GPU TTS server. */
  voice: string;
  /** Expected sample rate for raw PCM16 responses (default `24000`). */
  sampleRate: number;
  /** Requested response audio framing (`"pcm_s16le"` or `"wav"`). */
  responseFormat: "pcm_s16le" | "wav";
  /**
   * Required 64-hex SHA-256 DER certificate pin for `"lan-pinned"` HTTPS mode.
   * Verified on `secureConnect` BEFORE transmitting any speech text or HTTP headers.
   */
  pinnedCertSha256: string;
  /** Optional private CA PEM used alongside the mandatory SHA-256 DER certificate pin. */
  caCertPem?: string;
  /** Per-request timeout in ms (default `12000`). */
  timeoutMs: number;
  /** Minimum nominal GPU VRAM tier in GiB for `"local-gpu"` mode (default `16`). */
  minVramGb: number;
  /** Minimum free GPU VRAM in GiB required before invoking `"local-gpu"` TTS (default `2.0`). */
  minFreeVramGb: number;
  /** Explicit user override allowing local GPU TTS on `< 16 GB` tiers (default `false`). */
  allowBelow16GbOverride: boolean;
  /** Optional environment variable name holding a Bearer token (never surfaced in status views). */
  authTokenEnv?: string;
  /** Optional sealed Bearer token stored in config (never surfaced in status views or bundles). */
  authToken?: string;
}

export const DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG: Readonly<ExpressiveGpuTtsConfig> = {
  enabled: false,
  userConsented: false,
  mode: "off",
  engine: "qwen3-tts",
  endpointUrl: "",
  model: "qwen3-tts-0.6b",
  voice: "astra",
  sampleRate: 24_000,
  responseFormat: "pcm_s16le",
  pinnedCertSha256: "",
  timeoutMs: 12_000,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  allowBelow16GbOverride: false,
};

/** Secret-free live status view for Settings UI (`R-4b`), diagnostics, and `DaemonVoice`. */
export interface ExpressiveGpuTtsStatus {
  enabled: boolean;
  userConsented: boolean;
  mode: ExpressiveGpuTtsMode;
  engine: ExpressiveGpuTtsEngine;
  activeBackend: "expressive-gpu" | "onnx-fallback";
  endpointHost: string | null;
  endpointScope: "none" | "loopback" | "private-lan" | "rejected";
  tlsPinned: boolean;
  pinPrefix: string | null;
  vramTier: string | null;
  gpuEligible: boolean;
  gameModeYielded: boolean;
  lastFallbackReason: ExpressiveGpuTtsFallbackReason;
  lastError: string | null;
  lastLatencyMs: number | null;
  updatedAtMs: number;
}

// --- VO-5: Live-Room AEC3 Calibration & PipeWire Canonical AEC Toggle -----

export interface PipeWireAecToggleRequest {
  enabled: boolean;
  nodeName?: string;
  captureTarget?: string;
  playbackTarget?: string;
}

export interface PipeWireAecStatusView {
  ok: boolean;
  supported: boolean;
  enabled: boolean;
  canonicalTrack: true;
  moduleId: number | null;
  alreadyLoaded: boolean;
  deduplicated: boolean;
  duplicateNativeAecDetected: boolean;
  activeCount: number;
  message: string;
}

export interface LiveRoomCalibrationView {
  sampleRate: number;
  decimatedFromRate: number | null;
  aec3ErleDb: number;
  nlmsErleDb: number;
  rawMicRms: number;
  aec3ResidualRms: number;
  couplingStatus: "coupled" | "isolated";
  bargeInStatus: "ready_aec" | "ready_isolated" | "needs_aec";
  bargeInReady: boolean;
  estimatedLagMs: number;
  recommendedMinSnrDb: number;
  recommendedMinResidualRms: number;
  wakePassRate: number;
  notes: string[];
}

// --- VO-7: Consent-Gated `.anpack` Voice Studio IPC Contracts -------------

export type VoiceStudioSpeakerRole = "self" | "authorized-voice-actor" | "synthetic-design";
export type VoiceStudioTargetEngine =
  | "pocket-tts"
  | "kokoro-82m"
  | "qwen3-tts-0.6b"
  | "qwen3-tts-1.7b";

export interface VoiceStudioConsentInput {
  schemaVersion: 1;
  consentConfirmed: boolean;
  noImpersonationConfirmed: boolean;
  speakerRole: VoiceStudioSpeakerRole;
  speakerName: string;
  attestedBy: string;
  attestedAtIso: string;
  statement: string;
}

export interface VoiceStudioPackBuildRequest {
  packDir: string;
  id: string;
  name: string;
  version?: string;
  author: string;
  license?: string;
  description?: string;
  targetEngine: VoiceStudioTargetEngine;
  languages?: ("en" | "ja" | "zh")[];
  defaultSpeed?: number;
  xVectorOnly?: boolean;
  voiceDesignPrompt?: string;
  consent: VoiceStudioConsentInput;
}

export interface VoiceStudioPackResultView {
  ok: boolean;
  packDir: string;
  packId: string | null;
  signed: boolean;
  filesWritten: string[];
  violations: string[];
  message: string;
}

// --- Phase v7.0: Smart Turn v3 ONNX Audio Endpointing IPC Contracts -------

export interface SmartTurnConfigureRequest {
  /** Turn-completion sigmoid probability threshold (`0.35..0.95`). */
  completeThreshold?: number;
  /** Enable subtle non-interrupting avatar nods on hesitation holds (`> 600 ms`). */
  holdNodEnabled?: boolean;
}

export interface SmartTurnStatusView {
  modelId: string;
  revision: string;
  spdxLicense: string;
  onnxOnDisk: boolean;
  onnxSessionLoaded: boolean;
  activeSource: "onnx-int8" | "prosody-lexical-fallback";
  p50CpuMs: number | null;
  p95CpuMs: number | null;
  lastInferenceMs: number | null;
  inferenceCount: number;
  completeThreshold: number;
  hesitationThreshold: number;
  holdNodEnabled: boolean;
  holdNodTriggerMs: number;
  holdEventsCount: number;
  commitCount: number;
  lastDecision: "continue" | "commit" | "hold-hesitation" | null;
  lastProbability: number | null;
}

// --- Phase v8.1 Track 1: Policy-Split Thinker-Talker Full-Duplex Voice ---

export type DuplexTalkerBackendKind =
  | "llama-server-audio-speech"
  | "llama-server-audio-speech-hibiki-mimi"
  | "apache2-streaming-pcm-cascade"
  | "unavailable";

export type DuplexInputPipelineMode =
  | "cascaded-smart-turn-v3"
  | "native-libmtmd-audio-in";

export type DuplexPreferredTalkerMode =
  | "auto"
  | "http-audio-speech"
  | "apache2-pcm-cascade";

export type GanderTaskResolveAction = "cancel" | "supersede" | "keep_reflex";

export interface DuplexVoiceProbeResult {
  endpointUrl: string;
  reachable: boolean;
  audioSpeechSupported: boolean;
  audioTranscriptionsSupported: boolean;
  hibikiMimiDetected: boolean;
  serverHeader: string | null;
  latencyMs: number;
  probedAtMs: number;
  detail: string;
}

export interface DuplexVoiceConfigureRequest {
  enabled?: boolean;
  bargeIn?: boolean;
  speechEndpointUrl?: string;
  hibikiMimiByoOptIn?: boolean;
  noisyRoomAutoFallback?: boolean;
  preferredTalkerMode?: DuplexPreferredTalkerMode;
}

export interface DuplexTaskResolveRequest {
  action: GanderTaskResolveAction;
  reason?: string;
  supersedeReflex?: boolean;
}

export interface DuplexTaskResolveResult {
  ok: boolean;
  action: GanderTaskResolveAction;
  speechHalted: boolean;
  bargeInStopMs: number;
  reflexPreserved: boolean;
  reflexHalted: boolean;
  cancelledAsyncTasks: number;
  shmemControlEpoch: number;
  shmemSafetyFlags: number;
  reason: string;
}

export interface DuplexShmemStatusView {
  attached: boolean;
  controlEpoch: number;
  safetyFlags: number;
  leaseState: number;
  takeoverAbortActive: boolean;
  antiCheatLocked: boolean;
  voicePauseActive: boolean;
  reflexPreservedCount: number;
  reflexSuppressedCount: number;
  activeAsyncTasks: number;
  lastTaskResolveAction: GanderTaskResolveAction | null;
}

export interface DuplexVoiceStatusView {
  enabled: boolean;
  bargeInEnabled: boolean;
  activeTalkerBackend: DuplexTalkerBackendKind;
  activeTtsEngineName: string;
  realTtsBackendAvailable: boolean;
  unavailableReason: string | null;
  preferredTalkerMode: DuplexPreferredTalkerMode;
  inputPipelineMode: DuplexInputPipelineMode;
  speechEndpointUrl: string;
  speechEndpointProbe: DuplexVoiceProbeResult | null;
  hibikiMimiByoOptIn: boolean;
  hibikiMimiLicense: "CC-BY-4.0 (BYO opt-in only, never bundled)";
  noisyRoomAutoFallback: boolean;
  noisyRoomMaxErrorDeltaPt: number;
  noisyRoomErrorDeltaPt: number;
  noisyRoomFallbackTriggered: boolean;
  noisyRoomFallbackReason: string | null;
  ttfaTargetMs: number;
  bargeInTargetMs: number;
  ttfaP50Ms: number | null;
  ttfaP95Ms: number | null;
  lastTtfaMs: number | null;
  bargeInP50Ms: number | null;
  bargeInP95Ms: number | null;
  lastBargeInStopMs: number | null;
  turnsCompleted: number;
  bargeInCount: number;
  turnEosCutoffCount: number;
  ambientToolEscalationsBlocked: number;
  strippedControlArtifactsCount: number;
  shmemDuplex: DuplexShmemStatusView;
  updatedAtMs: number;
}
