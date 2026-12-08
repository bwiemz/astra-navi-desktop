import { spawn, type ChildProcess } from "node:child_process";
import type { LanguageCode } from "../languages.ts";
import {
  GIB,
  MIB,
  resolveVramBudgetTierId,
  type ResourceGovernor,
  type VramBudgetTierId,
} from "../resourceGovernor.ts";
import type { ExpressiveGpuTtsConfig } from "../../shared/nativeVoiceIpc.ts";
import type { ProsodyHints, SpokenAudio, SpokenAudioStreamChunk, VoiceBackend } from "./backend.ts";
import {
  buildQwenTtsCppArgs,
  Qwen3StreamingTtsBackend,
  type Qwen3TtsCheckpointRole,
} from "./experimentalMultilingualVoice.ts";
import { validateExpressiveGpuTtsEndpoint } from "./expressiveGpuTts.ts";

/**
 * `VO-7`: Managed **Qwen3-TTS-12Hz-0.6B** Runtime Manager & **Chatterbox-Turbo** BYO HTTP Preset.
 *
 * Architectural & security invariants:
 * - **ONE first-party managed Expressive GPU TTS runtime**: `Qwen3-TTS-12Hz-0.6B`
 *   (`~2.2 GiB` VRAM, Apache-2.0, EN/JA/ZH), with optional `Qwen3-TTS-12Hz-1.7B` strictly
 *   restricted to `>= 32 GB` VRAM tiers (`"32gb"` / `"enterprise"`).
 * - Strictly default-OFF (`enabled: false`) and requires explicit `R-2` user consent
 *   (`userConsented: true`) before spawning or calling GPU TTS.
 * - Auto-blocked on `"8gb"` and `"12gb"` VRAM tiers (consults `ResourceGovernor`).
 * - Auto-yielded during `GameWatch` / Game Mode: immediately stops the managed GPU process,
 *   releases its `ResourceGovernor` VRAM slot, and falls back transparently to 0-VRAM CPU TTS.
 * - **`Chatterbox-Turbo` is strictly a BYO HTTP preset config ONLY** — NO second managed
 *   launcher is ever permitted!
 * - Zero shell interpolation: managed spawn executes `spawn(binaryPath, argv, { shell: false })`
 *   bound strictly to `127.0.0.1`.
 */

export type ManagedQwen3TtsVariant = "qwen3-tts-12hz-0.6b" | "qwen3-tts-12hz-1.7b";

export interface ManagedQwen3TtsProfile {
  readonly id: ManagedQwen3TtsVariant;
  readonly modelRepo: string;
  readonly license: "Apache-2.0";
  readonly managed: true;
  readonly estimatedVramGb: number;
  readonly estimatedVramBytes: number;
  readonly estimatedRamBytes: number;
  readonly languages: readonly ["en", "ja", "zh"];
  readonly minVramTier: VramBudgetTierId;
  readonly minTotalVramGb: number;
  readonly blockedTiers: readonly VramBudgetTierId[];
  readonly defaultEnabled: false;
  readonly requiresR2Consent: true;
  readonly sampleRate: 24_000;
}

export const MANAGED_QWEN3_TTS_06B_PROFILE: ManagedQwen3TtsProfile = Object.freeze({
  id: "qwen3-tts-12hz-0.6b",
  modelRepo: "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
  license: "Apache-2.0",
  managed: true,
  estimatedVramGb: 2.2,
  estimatedVramBytes: Math.round(2.2 * GIB),
  estimatedRamBytes: 512 * MIB,
  languages: ["en", "ja", "zh"] as const,
  minVramTier: "16gb",
  minTotalVramGb: 16,
  blockedTiers: ["8gb", "12gb"] as const,
  defaultEnabled: false,
  requiresR2Consent: true,
  sampleRate: 24_000,
});

export const OPTIONAL_QWEN3_TTS_17B_PROFILE: ManagedQwen3TtsProfile = Object.freeze({
  id: "qwen3-tts-12hz-1.7b",
  modelRepo: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
  license: "Apache-2.0",
  managed: true,
  estimatedVramGb: 4.5,
  estimatedVramBytes: Math.round(4.5 * GIB),
  estimatedRamBytes: 768 * MIB,
  languages: ["en", "ja", "zh"] as const,
  minVramTier: "32gb",
  minTotalVramGb: 32,
  blockedTiers: ["8gb", "12gb", "16gb", "24gb"] as const,
  defaultEnabled: false,
  requiresR2Consent: true,
  sampleRate: 24_000,
});

export const MANAGED_QWEN3_TTS_PROFILES: Readonly<
  Record<ManagedQwen3TtsVariant, ManagedQwen3TtsProfile>
> = Object.freeze({
  "qwen3-tts-12hz-0.6b": MANAGED_QWEN3_TTS_06B_PROFILE,
  "qwen3-tts-12hz-1.7b": OPTIONAL_QWEN3_TTS_17B_PROFILE,
});

/**
 * **Chatterbox-Turbo** BYO HTTP preset config ONLY.
 * Explicitly `managed: false` — Astra ships ONE managed GPU TTS runtime (`Qwen3-TTS-12Hz`)
 * and NEVER spawns a second managed launcher for Chatterbox-Turbo.
 */
export interface ChatterboxTurboByoPresetSpec {
  readonly id: "chatterbox-turbo-byo";
  readonly label: string;
  readonly managed: false;
  readonly transport: "byo-http";
  readonly license: "MIT";
  readonly defaultEndpointPath: "/v1/audio/speech";
  readonly defaultModel: "chatterbox-turbo";
  readonly defaultSampleRate: 24_000;
  readonly responseFormat: "wav";
  readonly languages: readonly ["en"];
  readonly notes: string;
}

export const CHATTERBOX_TURBO_BYO_PRESET: ChatterboxTurboByoPresetSpec = Object.freeze({
  id: "chatterbox-turbo-byo",
  label: "Chatterbox-Turbo (BYO HTTP Preset Only)",
  managed: false,
  transport: "byo-http",
  license: "MIT",
  defaultEndpointPath: "/v1/audio/speech",
  defaultModel: "chatterbox-turbo",
  defaultSampleRate: 24_000,
  responseFormat: "wav",
  languages: ["en"] as const,
  notes:
    "Strictly a user-run BYO HTTP endpoint preset (loopback or TLS-pinned private LAN). No second managed GPU launcher is spawned.",
});

/**
 * Enforces the single-managed-GPU-TTS-runtime invariant (`VO-7`):
 * rejects any attempt to launch a second managed runtime (such as `chatterbox-turbo`).
 */
export function assertSingleManagedGpuTtsRuntime(runtimeId: string): ManagedQwen3TtsVariant {
  const normalized = runtimeId.trim().toLowerCase();
  if (normalized === "qwen3-tts-12hz-0.6b" || normalized === "qwen3-tts-12hz-1.7b") {
    return normalized;
  }
  throw new Error(
    `Refused managed GPU TTS runtime "${runtimeId}": only Qwen3-TTS-12Hz (0.6B / >=32GB 1.7B) is a first-party managed runtime; Chatterbox-Turbo is BYO HTTP preset ONLY.`,
  );
}

/**
 * Builds and validates a **Chatterbox-Turbo** BYO HTTP `ExpressiveGpuTtsConfig`.
 * Enforces R-2 consent and loopback / TLS-pinned private-LAN endpoint validation, and NEVER
 * starts a managed subprocess.
 */
export function buildChatterboxTurboByoConfig(input: {
  mode: "local-gpu" | "lan-pinned";
  endpointUrl: string;
  userConsented: boolean;
  pinnedCertSha256?: string;
  voice?: string;
  authToken?: string;
}): ExpressiveGpuTtsConfig {
  if (input.userConsented !== true) {
    throw new Error("Explicit R-2 user consent is required to configure Chatterbox-Turbo BYO HTTP.");
  }
  const validation = validateExpressiveGpuTtsEndpoint({
    mode: input.mode,
    endpointUrl: input.endpointUrl,
    pinnedCertSha256: input.pinnedCertSha256 ?? "",
    endpointPath: CHATTERBOX_TURBO_BYO_PRESET.defaultEndpointPath,
  });
  if (!validation.ok) {
    throw new Error(
      validation.error ?? "Chatterbox-Turbo BYO HTTP endpoint failed locality/pin validation.",
    );
  }
  return {
    enabled: true,
    userConsented: true,
    mode: input.mode,
    engine: "openai-audio-wav",
    provider: CHATTERBOX_TURBO_BYO_PRESET.id,
    endpointUrl: input.endpointUrl.trim(),
    endpointPath: CHATTERBOX_TURBO_BYO_PRESET.defaultEndpointPath,
    model: CHATTERBOX_TURBO_BYO_PRESET.defaultModel,
    voice: input.voice?.trim() || "astra",
    sampleRate: CHATTERBOX_TURBO_BYO_PRESET.defaultSampleRate,
    responseFormat: CHATTERBOX_TURBO_BYO_PRESET.responseFormat,
    pinnedCertSha256: validation.pinnedSha256,
    timeoutMs: 12_000,
    minVramGb: 16,
    minFreeVramGb: 2.0,
    allowBelow16GbOverride: false,
    ...(input.authToken?.trim() ? { authToken: input.authToken.trim() } : {}),
  };
}

export type Qwen3TtsEligibilityReason =
  | "eligible"
  | "disabled"
  | "r2-consent-required"
  | "vram-tier-blocked"
  | "vram-1.7b-requires-32gb"
  | "game-watch-yielded";

export interface Qwen3TtsEligibility {
  allowed: boolean;
  reason: Qwen3TtsEligibilityReason;
  variant: ManagedQwen3TtsVariant;
  vramTier: VramBudgetTierId;
  estimatedVramGb: number;
  fallbackToCpu: boolean;
  detail: string;
}

/**
 * Pure policy evaluation for managed `Qwen3-TTS-12Hz-0.6B` (and `>= 32 GB` optional `1.7B`).
 */
export function evaluateManagedQwen3TtsEligibility(params: {
  enabled: boolean;
  userConsented: boolean;
  variant?: ManagedQwen3TtsVariant;
  vramTier?: VramBudgetTierId;
  totalVramBytes?: number | null;
  resourceGovernor?: ResourceGovernor;
  gameWatchActive?: boolean;
}): Qwen3TtsEligibility {
  const variant: ManagedQwen3TtsVariant = params.variant ?? "qwen3-tts-12hz-0.6b";
  const profile = MANAGED_QWEN3_TTS_PROFILES[variant];
  const vramTier: VramBudgetTierId =
    params.vramTier ??
    params.resourceGovernor?.recommendProfile().tier ??
    resolveVramBudgetTierId(params.totalVramBytes ?? 0, "auto");

  if (!params.enabled) {
    return {
      allowed: false,
      reason: "disabled",
      variant,
      vramTier,
      estimatedVramGb: profile.estimatedVramGb,
      fallbackToCpu: true,
      detail: "Managed Qwen3-TTS is off by default; using 0-VRAM CPU TTS.",
    };
  }
  if (!params.userConsented) {
    return {
      allowed: false,
      reason: "r2-consent-required",
      variant,
      vramTier,
      estimatedVramGb: profile.estimatedVramGb,
      fallbackToCpu: true,
      detail: "Managed Qwen3-TTS requires explicit R-2 user consent; using 0-VRAM CPU TTS.",
    };
  }
  if (params.gameWatchActive === true) {
    return {
      allowed: false,
      reason: "game-watch-yielded",
      variant,
      vramTier,
      estimatedVramGb: profile.estimatedVramGb,
      fallbackToCpu: true,
      detail: "GameWatch active: yielded Qwen3-TTS GPU VRAM (~2.2 GiB) and fell back to 0-VRAM CPU TTS.",
    };
  }
  if (vramTier === "8gb" || vramTier === "12gb") {
    return {
      allowed: false,
      reason: "vram-tier-blocked",
      variant,
      vramTier,
      estimatedVramGb: profile.estimatedVramGb,
      fallbackToCpu: true,
      detail: `Managed Qwen3-TTS auto-blocked on "${vramTier}" VRAM tier (requires >= 16 GB VRAM); using 0-VRAM CPU TTS.`,
    };
  }
  if (variant === "qwen3-tts-12hz-1.7b" && vramTier !== "32gb" && vramTier !== "enterprise") {
    return {
      allowed: false,
      reason: "vram-1.7b-requires-32gb",
      variant,
      vramTier,
      estimatedVramGb: profile.estimatedVramGb,
      fallbackToCpu: true,
      detail: `Optional Qwen3-TTS-12Hz-1.7B requires >= 32 GB VRAM (detected "${vramTier}"); use 0.6B or 0-VRAM CPU TTS.`,
    };
  }
  return {
    allowed: true,
    reason: "eligible",
    variant,
    vramTier,
    estimatedVramGb: profile.estimatedVramGb,
    fallbackToCpu: false,
    detail: `Managed ${variant} eligible on "${vramTier}" VRAM tier (~${profile.estimatedVramGb} GiB VRAM, Apache-2.0, EN/JA/ZH).`,
  };
}

export interface ManagedProcessHandle {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on?(event: "exit", listener: (code: number | null) => void): void;
}

export type Qwen3SpawnFn = (
  binaryPath: string,
  args: readonly string[],
) => ManagedProcessHandle;

export interface Qwen3TtsManagerOptions {
  /** Default-OFF (`false`). */
  enabled?: boolean;
  /** Explicit R-2 user consent required (`false` by default). */
  userConsented?: boolean;
  /** Managed Qwen3-TTS checkpoint size (default `"qwen3-tts-12hz-0.6b"`). */
  variant?: ManagedQwen3TtsVariant;
  checkpointRole?: Qwen3TtsCheckpointRole;
  /** Path to local managed `qwentts-server` binary. */
  binaryPath?: string;
  /** Path to local Qwen3-TTS model weights. */
  modelPath?: string;
  /** Local loopback bind port (default `19090`). */
  port?: number;
  speaker?: string;
  /** Zero-VRAM CPU fallback backend (e.g. `KyutaiPocketTtsBackend` or `OnnxVoice`). */
  cpuFallbackBackend: VoiceBackend;
  /** Shared `ResourceGovernor` for VRAM tier evaluation and slot reservation/release. */
  resourceGovernor?: ResourceGovernor;
  /** Explicit VRAM tier override when no `ResourceGovernor` is supplied. */
  vramTier?: VramBudgetTierId;
  /** Optional `GameWatch` live predicate. */
  isGameWatchActive?: () => boolean;
  /** Injectable process spawner (defaults to `spawn(..., { shell: false })`). */
  spawnImpl?: Qwen3SpawnFn;
  /** Injectable fetch implementation for managed loopback HTTP synthesis. */
  fetchImpl?: typeof fetch;
  /** Injectable pre-built GPU backend (for deterministic tests without launching a subprocess). */
  gpuBackendFactory?: (endpointUrl: string, variant: ManagedQwen3TtsVariant) => VoiceBackend;
}

export interface Qwen3TtsManagerStatus {
  enabled: boolean;
  userConsented: boolean;
  variant: ManagedQwen3TtsVariant;
  state: "off" | "blocked-vram" | "consent-required" | "yielded-for-game" | "running" | "stopped";
  activePath: "managed-qwen3-gpu" | "cpu-fallback";
  vramTier: VramBudgetTierId;
  allocatedVramBytes: number;
  gameWatchYielded: boolean;
  endpointUrl: string | null;
  lastReason: string;
}

export const QWEN3_TTS_RESOURCE_SLOT_ID = "voice:gpu:qwen3-tts";

/**
 * First-party manager for the single managed Expressive GPU TTS runtime (`Qwen3-TTS-12Hz-0.6B`,
 * `~2.2 GiB` VRAM, Apache-2.0, EN/JA/ZH, optional `1.7B` on `>= 32 GB` VRAM).
 * Enforces default-OFF + R-2 consent, auto-blocks on `8gb`/`12gb`, and auto-yields to 0-VRAM
 * CPU TTS during `GameWatch`.
 */
export class Qwen3TtsManager implements VoiceBackend {
  readonly kind = "expressive-gpu-local" as const;

  private enabled: boolean;
  private userConsented: boolean;
  private variant: ManagedQwen3TtsVariant;
  private readonly checkpointRole: Qwen3TtsCheckpointRole;
  private readonly binaryPath: string;
  private readonly modelPath: string;
  private readonly port: number;
  private readonly speaker: string;
  private readonly cpuFallbackBackend: VoiceBackend;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly explicitVramTier?: VramBudgetTierId;
  private readonly isGameWatchActiveSource?: () => boolean;
  private readonly spawnImpl: Qwen3SpawnFn;
  private readonly fetchImpl?: typeof fetch;
  private readonly gpuBackendFactory?: Qwen3TtsManagerOptions["gpuBackendFactory"];

  private gameWatchActive = false;
  private childProcess: ManagedProcessHandle | null = null;
  private gpuBackend: VoiceBackend | null = null;
  private allocatedVramBytes = 0;
  private lastReason = "Managed Qwen3-TTS is off by default.";

  constructor(options: Qwen3TtsManagerOptions) {
    this.variant = assertSingleManagedGpuTtsRuntime(options.variant ?? "qwen3-tts-12hz-0.6b");
    this.enabled = options.enabled === true;
    this.userConsented = options.userConsented === true;
    this.checkpointRole = options.checkpointRole ?? "custom-voice";
    this.binaryPath = options.binaryPath?.trim() || "qwentts-server";
    this.modelPath = options.modelPath?.trim() || "";
    this.port = Math.max(1024, Math.min(65535, Math.round(options.port ?? 19_090)));
    this.speaker = options.speaker?.trim() || "astra";
    this.cpuFallbackBackend = options.cpuFallbackBackend;
    this.resourceGovernor = options.resourceGovernor;
    this.explicitVramTier = options.vramTier;
    this.isGameWatchActiveSource = options.isGameWatchActive;
    this.spawnImpl =
      options.spawnImpl ??
      ((bin, args) =>
        spawn(bin, [...args], {
          shell: false,
          stdio: "ignore",
        }) as unknown as ChildProcess);
    this.fetchImpl = options.fetchImpl;
    this.gpuBackendFactory = options.gpuBackendFactory;
  }

  get label(): string {
    return this.isGpuRunning()
      ? `Managed ${this.variant} (GPU)`
      : `${this.cpuFallbackBackend.label} [Qwen3-TTS fallback]`;
  }

  get isGpuBacked(): boolean {
    return this.isGpuRunning();
  }

  isGpuRunning(): boolean {
    return this.gpuBackend !== null && !this.isGameWatchNow();
  }

  evaluateEligibility(): Qwen3TtsEligibility {
    return evaluateManagedQwen3TtsEligibility({
      enabled: this.enabled,
      userConsented: this.userConsented,
      variant: this.variant,
      vramTier: this.explicitVramTier,
      resourceGovernor: this.resourceGovernor,
      gameWatchActive: this.isGameWatchNow(),
    });
  }

  getStatus(): Qwen3TtsManagerStatus {
    const elig = this.evaluateEligibility();
    const running = this.isGpuRunning();
    const state: Qwen3TtsManagerStatus["state"] = running
      ? "running"
      : elig.reason === "disabled"
        ? "off"
        : elig.reason === "r2-consent-required"
          ? "consent-required"
          : elig.reason === "game-watch-yielded"
            ? "yielded-for-game"
            : elig.reason === "vram-tier-blocked" || elig.reason === "vram-1.7b-requires-32gb"
              ? "blocked-vram"
              : "stopped";

    return {
      enabled: this.enabled,
      userConsented: this.userConsented,
      variant: this.variant,
      state,
      activePath: running ? "managed-qwen3-gpu" : "cpu-fallback",
      vramTier: elig.vramTier,
      allocatedVramBytes: this.allocatedVramBytes,
      gameWatchYielded: this.isGameWatchNow(),
      endpointUrl: running ? `http://127.0.0.1:${this.port}` : null,
      lastReason: running ? elig.detail : this.lastReason || elig.detail,
    };
  }

  /** Updates runtime enablement, R-2 consent, or checkpoint variant (automatically stops if ineligible). */
  async configure(patch: {
    enabled?: boolean;
    userConsented?: boolean;
    variant?: string;
  }): Promise<Qwen3TtsManagerStatus> {
    if (patch.variant !== undefined) {
      this.variant = assertSingleManagedGpuTtsRuntime(patch.variant);
    }
    if (patch.enabled !== undefined) this.enabled = patch.enabled;
    if (patch.userConsented !== undefined) this.userConsented = patch.userConsented;
    const elig = this.evaluateEligibility();
    this.lastReason = elig.detail;
    if (!elig.allowed) {
      await this.stopGpuRuntime(elig.detail);
    }
    return this.getStatus();
  }

  /**
   * Starts the managed loopback `Qwen3-TTS-12Hz` process if and only if enabled, R-2 consented,
   * VRAM tier eligible, and `GameWatch` is NOT active. Never spawns on `8gb`/`12gb` or during games.
   */
  async startManagedRuntime(): Promise<{ started: boolean; status: Qwen3TtsManagerStatus }> {
    const elig = this.evaluateEligibility();
    this.lastReason = elig.detail;
    if (!elig.allowed) {
      await this.stopGpuRuntime(elig.detail);
      return { started: false, status: this.getStatus() };
    }
    if (this.gpuBackend) {
      return { started: true, status: this.getStatus() };
    }

    const profile = MANAGED_QWEN3_TTS_PROFILES[this.variant];
    const endpointUrl = `http://127.0.0.1:${this.port}`;

    // Register VRAM slot with ResourceGovernor before spawning managed GPU runtime.
    this.resourceGovernor?.registerSlot({
      id: QWEN3_TTS_RESOURCE_SLOT_ID,
      kind: "voice",
      label: `Managed ${this.variant} (GPU TTS)`,
      vramBytes: profile.estimatedVramBytes,
      ramBytes: profile.estimatedRamBytes,
      priority: 30,
      evictable: true,
      onEvict: () => this.stopGpuRuntime("Evicted by ResourceGovernor VRAM pressure."),
    });
    this.allocatedVramBytes = profile.estimatedVramBytes;

    if (this.gpuBackendFactory) {
      this.gpuBackend = this.gpuBackendFactory(endpointUrl, this.variant);
    } else {
      const args = buildQwenTtsCppArgs({
        modelPath: this.modelPath || profile.modelRepo,
        checkpointRole: this.checkpointRole,
        speaker: this.speaker,
        host: "127.0.0.1",
        port: this.port,
        stepStreaming: true,
      });
      const child = this.spawnImpl(this.binaryPath, args);
      this.childProcess = child;
      child.on?.("exit", () => {
        if (this.childProcess === child) {
          this.childProcess = null;
          this.gpuBackend = null;
          this.allocatedVramBytes = 0;
          void this.resourceGovernor?.releaseSlot(QWEN3_TTS_RESOURCE_SLOT_ID);
        }
      });
      this.gpuBackend = new Qwen3StreamingTtsBackend({
        endpointUrl,
        tier: this.variant === "qwen3-tts-12hz-1.7b" ? "qwen3-tts-1.7b" : "qwen3-tts-0.6b",
        engine: "qwentts-cpp",
        checkpointRole: this.checkpointRole,
        speaker: this.speaker,
        fetchImpl: this.fetchImpl,
        yieldFallbackBackend: this.cpuFallbackBackend,
      });
    }

    return { started: true, status: this.getStatus() };
  }

  /** Hook called by `GameWatch` transitions — instantly yields GPU VRAM and switches to CPU TTS. */
  async onGameWatchChange(active: boolean): Promise<Qwen3TtsManagerStatus> {
    this.gameWatchActive = active;
    if (active) {
      await this.yieldForGame();
    } else {
      this.resumeAfterGame();
    }
    return this.getStatus();
  }

  async yieldForGame(): Promise<void> {
    this.gameWatchActive = true;
    await this.stopGpuRuntime(
      "GameWatch active: yielded managed Qwen3-TTS GPU VRAM (~2.2 GiB) and fell back to 0-VRAM CPU TTS.",
    );
  }

  resumeAfterGame(): void {
    this.gameWatchActive = false;
    this.lastReason = this.evaluateEligibility().detail;
  }

  supports(language: LanguageCode): boolean {
    if (this.evaluateEligibility().allowed) {
      return language === "en" || language === "ja" || language === "zh";
    }
    return this.cpuFallbackBackend.supports(language);
  }

  async warm(): Promise<void> {
    const elig = this.evaluateEligibility();
    if (elig.allowed) {
      const { started } = await this.startManagedRuntime();
      if (started && this.gpuBackend) {
        try {
          await this.gpuBackend.warm();
          return;
        } catch {
          await this.stopGpuRuntime("Managed Qwen3-TTS warmup failed; falling back to CPU TTS.");
        }
      }
    }
    await this.cpuFallbackBackend.warm();
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioStreamChunk> {
    const elig = this.evaluateEligibility();
    if (elig.allowed) {
      const { started } = await this.startManagedRuntime();
      if (started && this.gpuBackend && this.gpuBackend.supports(language)) {
        try {
          if (this.gpuBackend.synthesizeStream) {
            for await (const chunk of this.gpuBackend.synthesizeStream(sentence, language, prosody)) {
              yield chunk;
            }
            return;
          }
          const audio = await this.gpuBackend.synthesize(sentence, language);
          yield { chunkIndex: 0, text: sentence, ...audio };
          return;
        } catch {
          await this.stopGpuRuntime("Managed Qwen3-TTS error; fell back to 0-VRAM CPU TTS.");
        }
      }
    } else if (this.gpuBackend) {
      await this.stopGpuRuntime(elig.detail);
    }

    if (this.cpuFallbackBackend.synthesizeStream) {
      for await (const chunk of this.cpuFallbackBackend.synthesizeStream(sentence, language, prosody)) {
        yield chunk;
      }
      return;
    }
    const audio = await this.cpuFallbackBackend.synthesize(sentence, language);
    yield { chunkIndex: 0, text: sentence, ...audio };
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: SpokenAudio[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
    }
    if (chunks.length === 0) {
      return { samples: new Float32Array(0), sampleRate: 24_000 };
    }
    const total = chunks.reduce((sum, c) => sum + c.samples.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk.samples, offset);
      offset += chunk.samples.length;
    }
    return { samples: merged, sampleRate: chunks[0]?.sampleRate ?? 24_000 };
  }

  async rest(): Promise<void> {
    await this.stopGpuRuntime("Managed Qwen3-TTS rested.");
    await this.cpuFallbackBackend.rest();
  }

  async dispose(): Promise<void> {
    await this.stopGpuRuntime("Managed Qwen3-TTS disposed.");
    await this.cpuFallbackBackend.dispose();
  }

  private isGameWatchNow(): boolean {
    return this.gameWatchActive || this.isGameWatchActiveSource?.() === true;
  }

  private async stopGpuRuntime(reason: string): Promise<void> {
    this.lastReason = reason;
    const backend = this.gpuBackend;
    this.gpuBackend = null;
    if (backend) {
      await backend.dispose().catch(() => undefined);
    }
    const child = this.childProcess;
    this.childProcess = null;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child process.
      }
    }
    this.allocatedVramBytes = 0;
    await this.resourceGovernor?.releaseSlot(QWEN3_TTS_RESOURCE_SLOT_ID);
  }
}
