import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.ts";
import {
  getFastVoiceEarcon,
  tryHandleFastVoiceCommand,
  type EarconKind,
  type FastVoiceCommandContext,
  type FastVoiceCommandResult,
  type PreRenderedEarcon,
} from "../fastVoiceCommands.ts";
import { LANGUAGE_CODES, LANGUAGES, type LanguageCode } from "../languages.ts";
import { GIB, type ResourceGovernor } from "../resourceGovernor.ts";
import type {
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsStatus,
} from "../../shared/nativeVoiceIpc.ts";
import {
  HEARD_WHOLE,
  type SpeechContext,
  type SpokenAudio,
  type VoiceBackend,
} from "./backend.ts";
import {
  ExpressiveGpuTtsBackend,
  selectStreamingTtsTier,
  validateExpressiveGpuTtsEndpoint,
  type StreamingTtsProfileId,
  type StreamingTtsTierSelectionResult,
} from "./expressiveGpuTts.ts";
import { disposeKokoro, kokoroFiles, KOKORO_REPO, type KokoroLikeEngine } from "./kokoroModel.ts";
import { loadKokoro } from "./kokoroProcess.ts";
import { ONNX_VOICE_PRESETS, OnnxVoice } from "./onnxVoice.ts";

/**
 * Her voice in the headless daemon: the small Kokoro model (`OnnxVoice`), for whoever asks the
 * daemon to speak (a Wyoming satellite, `astra say`). Nothing is loaded until the first
 * request, every request shares the one loaded model, and it is freed after a quiet while and
 * when the daemon stops.
 *
 * It only ever speaks in a voice that ships with the app: the ONNX presets and Kokoro's own
 * built-in voices. No request can hand it a recording to imitate.
 */

export const VOICE_MODEL_NAME = "Kokoro-82M";
export const VOICE_MODEL_SIZE_MB = 92;

/**
 * Kokoro's built-in English voices. Their data ships inside the `kokoro-js` package and is
 * read from there, so naming one fetches nothing. (tests/daemonVoice.test.ts checks this list
 * against the package.)
 */
export const KOKORO_BUILT_IN_VOICES: readonly string[] = [
  "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole",
  "af_nova", "af_river", "af_sarah", "af_sky", "am_adam", "am_echo", "am_eric", "am_fenrir",
  "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa", "bf_emma", "bf_isabella",
  "bm_george", "bm_lewis", "bf_alice", "bf_lily", "bm_daniel", "bm_fable",
]; // prettier-ignore

/** Longest text one request may ask her to speak. */
export const MAX_SPEECH_CHARS = 2_000;
/** Requests being spoken or waiting their turn; one more is refused rather than queued. */
export const MAX_PENDING_SPEECH = 5;

export type DaemonVoiceErrorCode =
  | "voice_off"
  | "model_not_downloaded"
  | "unknown_voice"
  | "unsupported_language"
  | "empty_text"
  | "text_too_long"
  | "audio_too_long"
  | "busy"
  | "cancelled"
  | "stopped";

/** Why she did not speak, in words that can be shown to whoever asked. */
export class DaemonVoiceError extends Error {
  readonly code: DaemonVoiceErrorCode;

  constructor(code: DaemonVoiceErrorCode, message: string) {
    super(message);
    this.name = "DaemonVoiceError";
    this.code = code;
  }
}

export interface DaemonVoiceOptions {
  /** Where the speech models are kept (`<data>/models/speech`). */
  cacheDir: string;
  /** Her voice settings, read on every request: which voice, how fast, and whether at all. */
  settings: () => Config["voice"];
  /** The language she speaks when a request names none. */
  language: () => LanguageCode;
  /**
   * Whether the model may be fetched from Hugging Face when it is not on disk: the user's
   * own yes. Without it (the default) only files already here are read, and nothing is sent.
   */
  mayDownload?: () => boolean;
  /** How long without a request before the model is freed; 0 keeps it loaded. */
  idleRestMs?: () => number;
  /** Stands in for loading Kokoro (tests): no model file is read and nothing is fetched. */
  loadEngine?: (cacheDir: string) => Promise<KokoroLikeEngine>;
  /**
   * Optional `V-4b` Expressive GPU TTS config provider (`>= 16 GB` local or pinned-LAN HTTPS).
   * Strictly default-OFF; when omitted or disabled, DaemonVoice uses Kokoro-82M CPU ONNX with
   * zero network traffic.
   */
  expressiveGpuTts?: () => Partial<ExpressiveGpuTtsConfig> | undefined;
  /** Optional `ResourceGovernor` consulted when `expressiveGpuTts` is configured in local GPU mode. */
  resourceGovernor?: ResourceGovernor;
  /** Optional live free GPU VRAM probe (bytes) for local expressive GPU TTS headroom checks. */
  getFreeVramBytes?: () => Promise<number | null> | number | null;
  /** Optional Game Mode active predicate (forces clean fallback to CPU Kokoro-82M). */
  isGameModeActive?: () => boolean;
  /** Optional offline predicate (skips LAN expressive GPU TTS with zero network traffic). */
  isOffline?: () => boolean;
  /** Optional explicit auth token for expressive GPU TTS (never exposed in status). */
  expressiveAuthToken?: string;
}

export interface SpeechRequest {
  text: string;
  /** One of her shipped voices; the configured one when left out. */
  voice?: string;
  /** A language code such as "en" or "en-US"; her configured language when left out. */
  language?: string;
  /** Stop with an error once the speech, as 16-bit PCM, would be larger than this. */
  maxAudioBytes?: number;
  /** Enforce receipt verification for autonomous/model-generated completion claims (default false for direct caller-supplied TTS). */
  enforceToolReceipts?: boolean;
  signal?: AbortSignal;
  /**
   * Given every clause as soon as it is made, in order; the whole is returned all the same. It
   * must only take the sound: the next request waits for this one. A request that fails after some
   * parts were given is still refused, so what was given is then not all of it.
   */
  onPart?: (samples: Float32Array, sampleRate: number) => void;
  /**
   * The parts are played as they come. The start of a long first clause may then be cut off to be
   * heard sooner, which costs a little of its flow.
   */
  heardAsMade?: boolean;
  /**
   * The same for parts that are played behind other speech: how much of all that is made and not
   * yet heard, in milliseconds. The start is cut off only when she would fall silent without it.
   */
  soundAheadMs?: () => number;
  /** The same sentence goes on in the next request: no pause belongs between the two. */
  continues?: boolean;
}

export interface Speech {
  /** One channel, in [-1, 1]. */
  samples: Float32Array;
  sampleRate: number;
  /** The voice it was spoken in. */
  voice: string;
}

export interface ShippedVoice {
  name: string;
  description: string;
  languages: readonly LanguageCode[];
}

export interface DaemonVoiceStatus {
  /** False while `voice.speak` is "never". */
  enabled: boolean;
  /** The voice the settings choose, or null when they name none she has. */
  voice: string | null;
  speed: number;
  model: string;
  sizeMb: number;
  /** The user's yes to fetching the model. */
  downloadAllowed: boolean;
  onDisk: boolean;
  loaded: boolean;
  state: "off" | "loaded" | "not-downloaded" | "idle";
  detail: string;
  /** Optional live status of `V-4b` expressive GPU TTS when configured on this daemon. */
  expressiveTts?: ExpressiveGpuTtsStatus;
}

/** The shipped voice a name stands for, or null: nothing else can be spoken in. */
export function shippedVoice(name: string): string | null {
  const key = name.trim().toLowerCase();
  if (Object.hasOwn(ONNX_VOICE_PRESETS, key) || KOKORO_BUILT_IN_VOICES.includes(key)) return key;
  return null;
}

/**
 * The voice her settings choose. `voice.design` comes first, as in the desktop app, when it
 * names an ONNX voice ("bright" does; "perky" and "aria" are reference clips of the Python
 * voice, which the daemon does not run); otherwise `voice.name`, the built-in voice.
 */
export function configuredVoice(settings: Config["voice"]): string | null {
  return shippedVoice(settings.design) ?? shippedVoice(settings.name);
}

/** The voices a listener may advertise: the named presets, each with what it can speak. */
export function shippedVoicePresets(): ShippedVoice[] {
  return Object.values(ONNX_VOICE_PRESETS).map((preset) => ({
    name: preset.id,
    description: preset.label,
    languages: [...preset.languages],
  }));
}

function namesOfShippedVoices(): string {
  return [...Object.keys(ONNX_VOICE_PRESETS), ...KOKORO_BUILT_IN_VOICES].join(", ");
}

function speechLanguage(requested: string | undefined, configured: LanguageCode): LanguageCode {
  const raw = requested?.trim();
  if (!raw) return configured;
  const primary = raw.toLowerCase().split(/[-_]/)[0] ?? "";
  const known = LANGUAGE_CODES.find((code) => code === primary);
  if (!known) {
    throw new DaemonVoiceError(
      "unsupported_language",
      `She has no voice for the language "${raw.slice(0, 40)}".`,
    );
  }
  return known;
}

interface SpeechPlan {
  text: string;
  voice: string;
  language: LanguageCode;
  backend: VoiceBackend;
}

export class DaemonVoice {
  private readonly options: DaemonVoiceOptions;
  private engine: Promise<KokoroLikeEngine> | null = null;
  private engineLoaded = false;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private restTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private activeAbort: AbortController | null = null;
  private interruptGeneration = 0;
  private gameModeYielded = false;
  private lastExpressiveStatus: ExpressiveGpuTtsStatus | null = null;
  /** Settles when every model that was let go has been freed. */
  private freeing: Promise<void> = Promise.resolve();

  constructor(options: DaemonVoiceOptions) {
    this.options = options;
  }

  /** Whether every file the model needs is already in the cache folder on this computer. */
  isOnDisk(): boolean {
    return kokoroFiles("q8").every((file) =>
      existsSync(join(this.options.cacheDir, KOKORO_REPO, file)),
    );
  }

  status(): DaemonVoiceStatus {
    const settings = this.options.settings();
    const enabled = settings.speak !== "never";
    const downloadAllowed = this.mayDownload();
    const onDisk = this.isOnDisk();
    const state: DaemonVoiceStatus["state"] = !enabled
      ? "off"
      : this.engineLoaded
        ? "loaded"
        : !this.options.loadEngine && !onDisk && !downloadAllowed
          ? "not-downloaded"
          : "idle";
    const detail =
      state === "off"
        ? 'Her voice is switched off ("voice.speak" is "never"); nothing is loaded.'
        : state === "loaded"
          ? "Her voice is loaded."
          : state === "not-downloaded"
            ? notDownloadedMessage()
            : "Her voice loads the first time she is asked to speak.";
    const expressiveTts = this.expressiveTtsStatus();
    return {
      enabled,
      voice: configuredVoice(settings),
      speed: settings.speed,
      model: VOICE_MODEL_NAME,
      sizeMb: VOICE_MODEL_SIZE_MB,
      downloadAllowed,
      onDisk,
      loaded: this.engineLoaded,
      state,
      detail,
      ...(expressiveTts ? { expressiveTts } : {}),
    };
  }

  /** Returns live `V-4b` Expressive GPU TTS status when configured on this daemon, else `null`. */
  expressiveTtsStatus(): ExpressiveGpuTtsStatus | null {
    if (!this.options.expressiveGpuTts) return null;
    const rawCfg = this.options.expressiveGpuTts();
    const currentGameMode = this.gameModeYielded || this.options.isGameModeActive?.() === true;
    if (
      this.lastExpressiveStatus &&
      this.lastExpressiveStatus.enabled === Boolean(rawCfg?.enabled) &&
      this.lastExpressiveStatus.userConsented === Boolean(rawCfg?.userConsented) &&
      this.lastExpressiveStatus.mode === (rawCfg?.mode ?? "off") &&
      this.lastExpressiveStatus.gameModeYielded === currentGameMode
    ) {
      return { ...this.lastExpressiveStatus };
    }
    const settings = this.options.settings();
    const probeFallback = new OnnxVoice({
      cacheDir: this.options.cacheDir,
      voice: configuredVoice(settings) ?? "af_heart",
      speed: settings.speed,
      loadEngine: () => this.loadedEngine(),
      shareSession: false,
    });
    const probe = this.createExpressiveWrapper(probeFallback);
    return probe.status();
  }

  /** Yields optional GPU TTS to fullscreen games (falls back cleanly to CPU Kokoro-82M). */
  yieldForGame(): void {
    this.gameModeYielded = true;
    this.lastExpressiveStatus = null;
  }

  /** Restores optional GPU TTS eligibility after Game Mode ends. */
  resumeAfterGame(): void {
    this.gameModeYielded = false;
    this.lastExpressiveStatus = null;
  }

  /**
   * Resolves the active streaming sentence-incremental TTS tier (`kokoro-82m` CPU default,
   * Apache-2.0 `qwen3-tts-0.6b`, or opt-in MIT `chatterbox-turbo`) honoring VRAM co-residency,
   * Game Mode, Hands-Off, and pinned-LAN rules.
   */
  async selectStreamingTtsTier(options: {
    requestedProfile?: StreamingTtsProfileId;
    coResidentBrainParamsB?: number;
    handsOff?: boolean;
  } = {}): Promise<StreamingTtsTierSelectionResult> {
    const rawCfg = this.options.expressiveGpuTts?.();
    const rec = this.options.resourceGovernor?.recommendProfile() ?? null;
    let freeVramGb: number | null = null;
    if (this.options.getFreeVramBytes) {
      try {
        const bytes = await this.options.getFreeVramBytes();
        if (typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0) {
          freeVramGb = bytes / GIB;
        }
      } catch {
        freeVramGb = null;
      }
    } else if (rec && rec.freeVramBytes > 0) {
      freeVramGb = rec.freeVramBytes / GIB;
    }

    const transport = rawCfg?.mode === "lan-pinned" ? "lan-pinned" : "local";
    const endpointCheck =
      transport === "lan-pinned" && rawCfg
        ? validateExpressiveGpuTtsEndpoint({
            mode: rawCfg.mode ?? "off",
            endpointUrl: rawCfg.endpointUrl ?? "",
            pinnedCertSha256: rawCfg.pinnedCertSha256 ?? "",
          })
        : null;

    return selectStreamingTtsTier({
      requestedProfile: options.requestedProfile,
      userOptIn: Boolean(rawCfg?.enabled && rawCfg?.userConsented),
      totalVramGb: rec?.profile.nominalVramGb ?? 0,
      freeVramGb,
      coResidentBrainParamsB: options.coResidentBrainParamsB,
      transport,
      lanPinnedVerified: endpointCheck?.ok === true,
      gameModeActive: this.gameModeYielded || this.options.isGameModeActive?.() === true,
      handsOff: options.handsOff === true,
      offline: this.options.isOffline?.() === true,
    });
  }

  /**
   * Speaks the text and returns the sound. Requests are spoken one at a time, in the order
   * they came; whatever is wrong with one is said before anything is loaded for it.
   */
  async speak(request: SpeechRequest): Promise<Speech> {
    const plan = this.plan(request);
    if (this.pending >= MAX_PENDING_SPEECH) {
      throw new DaemonVoiceError(
        "busy",
        "She is still speaking for earlier requests; ask again in a moment.",
      );
    }
    this.pending += 1;
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    const gen = this.interruptGeneration;
    const spoken = this.queue.then(() => this.speakNow(plan, request, gen));
    this.queue = spoken.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await spoken;
    } finally {
      this.pending -= 1;
      this.restWhenQuiet();
    }
  }

  /**
   * The same, given out clause by clause as they are made. Whoever stops taking them ends the
   * request.
   */
  async *speakInParts(request: Omit<SpeechRequest, "onPart">): AsyncGenerator<SpokenAudio> {
    const nobodyListens = new AbortController();
    const made: SpokenAudio[] = [];
    let finished = false;
    let wake = (): void => undefined;
    const spoken = this.speak({
      ...request,
      signal: AbortSignal.any([
        nobodyListens.signal,
        ...(request.signal ? [request.signal] : []),
      ]),
      onPart: (samples, sampleRate) => {
        made.push({ samples, sampleRate });
        wake();
      },
    });
    const noteEnd = (): void => {
      finished = true;
      wake();
    };
    spoken.then(noteEnd, noteEnd);
    try {
      for (;;) {
        const part = made.shift();
        if (part) yield part;
        else if (finished) break;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
      // Whatever went wrong is told after everything that was made has been given out.
      await spoken;
    } finally {
      nobodyListens.abort();
    }
  }

  /**
   * Immediately interrupts active and queued TTS playback (for instant "stop" voice commands).
   * Returns true if any speech was in flight or queued.
   */
  interrupt(): boolean {
    const hadActive = this.pending > 0 || this.activeAbort !== null;
    this.interruptGeneration += 1;
    this.activeAbort?.abort();
    return hadActive;
  }

  /** Returns a pre-rendered in-memory PCM16 earcon cue with zero Kokoro load latency. */
  instantCue(kind: EarconKind): PreRenderedEarcon {
    return getFastVoiceEarcon(kind);
  }

  /**
   * Evaluates an utterance against the zero-LLM fast voice command path before any LLM turn.
   * Automatically wires `stopSpeaking` to `this.interrupt()` and optional non-blocking short-phrase TTS.
   */
  async tryFastCommand(
    utterance: string,
    ctx: FastVoiceCommandContext = {},
  ): Promise<FastVoiceCommandResult> {
    return tryHandleFastVoiceCommand(utterance, {
      ...ctx,
      stopSpeaking: () => {
        this.interrupt();
        ctx.stopSpeaking?.();
      },
      speakShortPhrase:
        ctx.speakShortPhrase ??
        ((phrase) => {
          if (this.disposed) return;
          const st = this.status();
          if (!st.enabled) return;
          if (!this.engineLoaded && !this.isOnDisk() && !this.options.loadEngine) return;
          void this.speak({ text: phrase }).catch(() => undefined);
        }),
    });
  }

  /** Frees the model unless she is speaking. It loads again by itself when next asked. */
  async rest(): Promise<void> {
    if (this.pending > 0) return;
    await this.freeEngine();
  }

  /** Frees the model for good; whatever is being spoken or waiting is stopped. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    this.activeAbort?.abort();
    await this.queue;
    await this.freeEngine();
  }

  private mayDownload(): boolean {
    return this.options.mayDownload?.() ?? false;
  }

  /** Everything that can be refused without the model, checked before it is asked for. */
  private plan(request: SpeechRequest): SpeechPlan {
    this.assertOn();
    const text = request.text.trim();
    if (!text) throw new DaemonVoiceError("empty_text", "There is no text to speak.");
    if (text.length > MAX_SPEECH_CHARS) {
      throw new DaemonVoiceError(
        "text_too_long",
        `That is too long to speak in one request (${text.length} characters; the limit is ${MAX_SPEECH_CHARS}). Send it in parts.`,
      );
    }
    const settings = this.options.settings();
    const asked = request.voice?.trim();
    const voice = asked ? shippedVoice(asked) : configuredVoice(settings);
    if (!voice) {
      const named = asked
        ? `"${asked.slice(0, 40)}"`
        : `The voice in her settings ("${settings.name.slice(0, 40)}")`;
      throw new DaemonVoiceError(
        "unknown_voice",
        `${named} is not one of her voices. She speaks only in the voices that ship with her: ${namesOfShippedVoices()}.`,
      );
    }
    const language = speechLanguage(request.language, this.options.language());
    // A voice of its own per request (it holds no model): the one loaded model is behind all.
    const onnxBackend = new OnnxVoice({
      cacheDir: this.options.cacheDir,
      voice,
      speed: settings.speed,
      loadEngine: () => this.loadedEngine(),
      shareSession: false,
    });
    const backend: VoiceBackend = this.options.expressiveGpuTts
      ? this.createExpressiveWrapper(onnxBackend, voice)
      : onnxBackend;
    if (!backend.supports(language)) {
      throw new DaemonVoiceError(
        "unsupported_language",
        `Her built-in voice speaks English only, so she cannot speak ${LANGUAGES[language].label} here.`,
      );
    }
    return { text, voice, language, backend };
  }

  private createExpressiveWrapper(
    fallbackBackend: OnnxVoice,
    voiceOverride?: string,
  ): ExpressiveGpuTtsBackend {
    return new ExpressiveGpuTtsBackend({
      config: () => {
        const cfg = this.options.expressiveGpuTts?.();
        if (!cfg) return undefined;
        return voiceOverride && !cfg.voice ? { ...cfg, voice: voiceOverride } : cfg;
      },
      fallbackBackend,
      resourceGovernor: this.options.resourceGovernor,
      getFreeVramBytes: this.options.getFreeVramBytes,
      isGameModeActive: () => this.gameModeYielded || this.options.isGameModeActive?.() === true,
      isOffline: this.options.isOffline,
      authToken: this.options.expressiveAuthToken,
      onStatusChange: (status) => {
        this.lastExpressiveStatus = status;
      },
    });
  }

  private assertOn(): void {
    if (this.disposed) {
      throw new DaemonVoiceError("stopped", "The daemon is stopping, so she cannot speak.");
    }
    if (this.options.settings().speak === "never") {
      // Switched off since she last spoke: what was loaded for it is let go.
      void this.rest();
      throw new DaemonVoiceError(
        "voice_off",
        'Her voice is switched off ("voice.speak" is "never" in her settings), so nothing was loaded and nothing was spoken.',
      );
    }
  }

  private async speakNow(plan: SpeechPlan, request: SpeechRequest, gen: number): Promise<Speech> {
    // The settings may have changed, or the daemon stopped, while this waited its turn.
    this.assertOn();
    const cancelled = (): DaemonVoiceError =>
      new DaemonVoiceError("cancelled", "The request ended before she had finished speaking.");
    if (gen !== this.interruptGeneration || request.signal?.aborted) throw cancelled();
    const whyEnded = (): DaemonVoiceError =>
      this.disposed
        ? new DaemonVoiceError("stopped", "The daemon is stopping, so she cannot speak.")
        : cancelled();
    const localAbort = new AbortController();
    // A request that has ended does not wait for its clause: the voice may be stuck on it.
    const ended = new Promise<never>((_, reject) => {
      localAbort.signal.addEventListener("abort", () => reject(whyEnded()), { once: true });
    });
    ended.catch(() => undefined);
    const onExternalAbort = (): void => localAbort.abort();
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    this.activeAbort = localAbort;
    const maxSamples =
      request.maxAudioBytes === undefined ? Infinity : Math.floor(request.maxAudioBytes / 2);
    const parts: Float32Array[] = [];
    let total = 0;
    let sampleRate = 24_000;
    let heardUntil = 0;
    const ofThese = (): number => Math.max(0, heardUntil - performance.now());
    const context: SpeechContext = {
      ...(request.heardAsMade ? { soundAheadMs: ofThese } : HEARD_WHOLE),
      ...(request.soundAheadMs ? { soundAheadMs: request.soundAheadMs } : {}),
      ...(request.continues ? { continues: true } : {}),
      signal: localAbort.signal,
    };
    let clauses: AsyncIterator<SpokenAudio> | null = null;
    try {
      // Clause by clause, so that a request that ended or grew too long stops there.
      const stream =
        typeof plan.backend.synthesizeStream === "function"
          ? plan.backend.synthesizeStream(plan.text, plan.language, undefined, context)
          : (async function* () {
              const spoken = await plan.backend.synthesize(plan.text, plan.language);
              yield { chunkIndex: 0, text: plan.text, ...spoken };
            })();
      const goOn = (): void => {
        if (localAbort.signal.aborted) throw whyEnded();
      };
      clauses = stream[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([clauses.next(), ended]);
        if (next.done === true) break;
        goOn();
        const chunk = next.value;
        if (parts.length === 0) sampleRate = chunk.sampleRate;
        total += chunk.samples.length;
        if (total > maxSamples) {
          throw new DaemonVoiceError(
            "audio_too_long",
            `That is too long to speak in one request (more than about ${Math.floor(maxSamples / sampleRate)} seconds of speech). Send it in parts.`,
          );
        }
        parts.push(chunk.samples);
        heardUntil =
          Math.max(performance.now(), heardUntil) + (chunk.samples.length / chunk.sampleRate) * 1000;
        if (chunk.samples.length > 0) request.onPart?.(chunk.samples, chunk.sampleRate);
        // Whoever takes the parts may have ended the request: the next clause is then not made.
        goOn();
      }
      if (total === 0) {
        // Said as a failure: an empty sound handed back would look like speech that worked.
        throw new DaemonVoiceError("empty_text", "There was nothing in that text to speak.");
      }
      const samples = new Float32Array(total);
      let offset = 0;
      for (const part of parts) {
        samples.set(part, offset);
        offset += part.length;
      }
      return { samples, sampleRate, voice: plan.voice };
    } finally {
      // Not waited for, as above: the voice lets go of what it has not begun, so that the next
      // request waits for one unwanted clause at most.
      localAbort.abort();
      clauses?.return?.().catch(() => undefined);
      request.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeAbort === localAbort) this.activeAbort = null;
    }
  }

  /** The one loaded model, loading it if this is the first request (or the first since a rest). */
  private loadedEngine(): Promise<KokoroLikeEngine> {
    if (!this.engine) {
      const loading = this.load();
      this.engine = loading;
      loading.then(
        () => {
          if (this.engine === loading) this.engineLoaded = true;
        },
        () => {
          // A failed load is tried again by the next request, not remembered.
          if (this.engine === loading) this.engine = null;
        },
      );
    }
    return this.engine;
  }

  private async load(): Promise<KokoroLikeEngine> {
    // A model being let go is gone first: there are never two in memory.
    await this.freeing;
    if (this.options.loadEngine) return this.options.loadEngine(this.options.cacheDir);
    const mayDownload = this.mayDownload();
    // Not here and not allowed: refused before the library is asked, so nothing is fetched.
    if (!mayDownload && !this.isOnDisk()) {
      throw new DaemonVoiceError("model_not_downloaded", notDownloadedMessage());
    }
    // Files already here are read and checked without asking anyone; one that is missing or
    // does not match its pin is fetched only once the user has allowed it. The model runs in a
    // process of its own, so the daemon answers its other clients while she speaks.
    return loadKokoro({ cacheDir: this.options.cacheDir, quantization: "q8", mayDownload });
  }

  /**
   * Lets the loaded model go. Returns once it, and any model let go just before it, is
   * really freed: stopping waits for that, and the next load starts only after it.
   */
  private freeEngine(): Promise<void> {
    const loaded = this.engine;
    this.engine = null;
    this.engineLoaded = false;
    if (loaded) {
      this.freeing = this.freeing.then(async () => {
        try {
          await disposeKokoro(await loaded);
        } catch {
          // A load that failed left nothing to free.
        }
      });
    }
    return this.freeing;
  }

  private restWhenQuiet(): void {
    if (this.pending > 0 || this.disposed) return;
    // Switched off while she was speaking: let go now, not after the quiet while.
    if (this.options.settings().speak === "never") {
      void this.rest();
      return;
    }
    const after = this.options.idleRestMs?.() ?? 0;
    if (!(after > 0)) return;
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => void this.rest(), after);
    this.restTimer.unref();
  }
}

function notDownloadedMessage(): string {
  return (
    `The voice model (${VOICE_MODEL_NAME}, about ${VOICE_MODEL_SIZE_MB} MB) is not on this ` +
    "computer, and downloading it from Hugging Face has not been allowed, so she cannot " +
    "speak here yet. Nothing was fetched."
  );
}
