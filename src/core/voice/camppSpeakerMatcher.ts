import {
  CamppSpeakerMatcher,
  computeCamppFbankFeatures,
  type CamppExtractorFn,
  type CamppSpeakerMatch,
  type CamppSpeakerMatcherOptions,
  type HouseholdProfile,
} from "../household.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type ResourceGovernor,
} from "../resourceGovernor.ts";

/**
 * `VO-5`: Voice-layer wiring & runtime security invariant enforcement for `CamppSpeakerMatcher`.
 *
 * Security invariant (enforced in BOTH TypeScript types AND runtime):
 * - **`authEligible: false`** ALWAYS.
 * - Voice speaker embeddings (CAM++ CPU ONNX / acoustic fallback) are strictly for
 *   conversational personalization hints ("probably Alex") and NEVER accepted as an
 *   authentication, unlock, PIN bypass, or permission-grant factor!
 * - Runs strictly on CPU (`0` VRAM) and registers optionally with `ResourceGovernor.onnxPool`.
 */

export const CAMPP_ONNX_POOL_ID = "voice:speaker:campp";
export const CAMPP_ESTIMATED_RAM_BYTES = 48 * MIB;
export const CAMPP_SPEAKER_AUTH_ELIGIBLE = false as const;

export { CamppSpeakerMatcher, computeCamppFbankFeatures };
export type { CamppExtractorFn, CamppSpeakerMatch, CamppSpeakerMatcherOptions };

export interface HardenedCamppSpeakerMatch extends CamppSpeakerMatch {
  readonly authEligible: false;
  readonly personalizationOnly: true;
}

export class VoiceSpeakerAuthRejectionError extends Error {
  readonly code = "voice-speaker-auth-forbidden" as const;

  constructor(message: string) {
    super(message);
    this.name = "VoiceSpeakerAuthRejectionError";
  }
}

/**
 * Runtime guard enforcing that a `CamppSpeakerMatch` can NEVER be accepted as an
 * authentication, unlock, or grant-elevation factor — and rejects tampered payloads
 * that attempt to flip `authEligible` to anything other than `false`.
 */
export function assertCamppMatchNotAuthEligible(
  match: { authEligible?: unknown } | null | undefined,
  context = "speaker-matching",
): asserts match is { authEligible: false } {
  if (!match || typeof match !== "object") {
    throw new VoiceSpeakerAuthRejectionError(
      `Invalid CAM++ speaker match object in ${context}; voice ID is never an auth factor.`,
    );
  }
  if (match.authEligible !== false) {
    throw new VoiceSpeakerAuthRejectionError(
      `Security invariant violation in ${context}: CamppSpeakerMatcher authEligible MUST be strictly false (got ${String(match.authEligible)}).`,
    );
  }
}

/**
 * Always fails closed when any caller attempts to use a voice speaker match as an
 * authentication, device-unlock, encryption-unlock, or permission-grant factor.
 */
export function rejectVoiceSpeakerAsAuthFactor(
  _match: CamppSpeakerMatch,
  requestedPrivilege: "unlock" | "authenticate" | "grant" | "owner-handoff" = "authenticate",
): never {
  throw new VoiceSpeakerAuthRejectionError(
    `Refused "${requestedPrivilege}": CAM++ speaker recognition carries authEligible: false and is NEVER accepted as an authentication or unlock factor.`,
  );
}

/** Freezes a speaker match with non-writable, non-configurable `authEligible: false`. */
function hardenMatchResult(raw: CamppSpeakerMatch): HardenedCamppSpeakerMatch {
  const result = {
    ...raw,
    provider: "cpu" as const,
    authEligible: false as const,
    personalizationOnly: true as const,
  };
  Object.defineProperty(result, "authEligible", {
    value: false,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  Object.defineProperty(result, "personalizationOnly", {
    value: true,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  return Object.freeze(result);
}

export interface VoiceCamppMatcherOptions extends CamppSpeakerMatcherOptions {
  /** Optional `ResourceGovernor` tracking the CPU CAM++ session inside `onnxPool` (0 VRAM). */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  onnxPoolSessionId?: string;
  idleEvictMs?: number;
}

/**
 * Voice-pipeline adapter around `CamppSpeakerMatcher` that enforces:
 * - Strictly CPU-only (`provider: "cpu"`, `0` VRAM)
 * - `ResourceGovernor.onnxPool` lifecycle tracking with 5-min idle eviction
 * - Frozen, non-writable runtime `authEligible: false` on every returned match
 */
export class VoiceCamppSpeakerMatcher {
  readonly provider = "cpu" as const;
  readonly vramBytes = 0;
  readonly authEligible = CAMPP_SPEAKER_AUTH_ELIGIBLE;

  private readonly inner: CamppSpeakerMatcher;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onnxPoolSessionId: string;
  private readonly idleEvictMs: number;
  private registeredInPool = false;

  constructor(options: VoiceCamppMatcherOptions = {}) {
    this.inner = new CamppSpeakerMatcher(options);
    this.resourceGovernorSource = options.resourceGovernor;
    this.onnxPoolSessionId = options.onnxPoolSessionId ?? CAMPP_ONNX_POOL_ID;
    this.idleEvictMs = Math.max(0, Math.round(options.idleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS));
  }

  /** Extracts an embedding on CPU while respecting `ResourceGovernor.onnxPool` budget/leases. */
  async extractEmbedding(
    pcm16k: Float32Array,
    sampleRate = 16_000,
  ): Promise<{ embedding: number[]; method: "campp-sherpa-onnx" | "acoustic-fallback" }> {
    const pool = this.resolveOnnxPool();
    if (pool && !this.registeredInPool) {
      await pool.prepareAllocation({
        id: this.onnxPoolSessionId,
        label: "CAM++ Speaker Matcher (CPU ONNX)",
        estimatedRamBytes: CAMPP_ESTIMATED_RAM_BYTES,
      });
      pool.register({
        id: this.onnxPoolSessionId,
        label: "CAM++ Speaker Matcher (CPU ONNX)",
        owner: "voice",
        executionProvider: "cpu",
        estimatedRamBytes: CAMPP_ESTIMATED_RAM_BYTES,
        estimatedVramBytes: 0,
        idleEvictMs: this.idleEvictMs,
        priority: 10,
        dispose: () => this.dispose(),
      });
      this.registeredInPool = true;
    }

    if (pool) {
      return pool.withLease(this.onnxPoolSessionId, () =>
        this.inner.extractEmbedding(pcm16k, sampleRate),
      );
    }
    return this.inner.extractEmbedding(pcm16k, sampleRate);
  }

  /** Matches a precomputed embedding, returning an immutable `authEligible: false` result. */
  matchEmbedding(
    embedding: readonly number[],
    profiles: readonly HouseholdProfile[],
    method: "campp-sherpa-onnx" | "acoustic-fallback" = "campp-sherpa-onnx",
  ): HardenedCamppSpeakerMatch {
    const raw = this.inner.matchEmbedding(embedding, profiles, method);
    assertCamppMatchNotAuthEligible(raw, "VoiceCamppSpeakerMatcher.matchEmbedding");
    return hardenMatchResult(raw);
  }

  /** End-to-end utterance matching returning an immutable `authEligible: false` result. */
  async matchUtterance(
    pcm16k: Float32Array,
    profiles: readonly HouseholdProfile[],
    sampleRate = 16_000,
  ): Promise<HardenedCamppSpeakerMatch> {
    const { embedding, method } = await this.extractEmbedding(pcm16k, sampleRate);
    return this.matchEmbedding(embedding, profiles, method);
  }

  /** Explicitly checks whether a speaker match may unlock or authenticate (ALWAYS returns `false`). */
  canAuthenticate(match: CamppSpeakerMatch): false {
    void match;
    return false;
  }

  async dispose(): Promise<void> {
    this.registeredInPool = false;
    this.resolveOnnxPool()?.unregister(this.onnxPoolSessionId);
    await this.inner.dispose();
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }
}
