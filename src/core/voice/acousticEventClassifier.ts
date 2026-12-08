import {
  AcousticEventClassifier,
  isClockOrAlarmContext,
  isGameQueueContext,
  isPassiveMediaContext,
  type AcousticClassification,
  type AcousticEventClassifierOptions,
  type AcousticEventLabel,
  type AcousticOsContext,
  type AcousticReaction,
  type HighPrecisionAcousticEvent,
} from "../acousticEvents.ts";
import {
  AttentionArbiter,
  type AttentionRouteDecision,
  type AttentionSignals,
} from "../attention.ts";
import { scrubAudioBuffer } from "../omniAudioInput.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type OnnxPoolRegistration,
  type ResourceGovernor,
} from "../resourceGovernor.ts";

/**
 * `VO-6`: Live 1 Hz `AcousticEventClassifier` Loop.
 *
 * Security, calm-proactivity, and resource invariants:
 * - Runs at **1 Hz** (`intervalMs = 1_000`) strictly in volatile RAM with **`0` VRAM** (`cpu`).
 * - Lazy ONNX session loading registered in `ResourceGovernor.onnxPool` with 5-min idle eviction
 *   (`DEFAULT_ONNX_IDLE_EVICT_MS = 300_000`) and `withLease` scoping.
 * - ZERO top-level static ML imports.
 * - Strictly gated by `AttentionArbiter` (`<= 3/hr` unsolicited interruption budget, Focus/Meeting
 *   suppression, 2-dismissal exponential backoff, category quiet).
 * - Instant pause + explicit RAM audio zeroing (`scrubAudioBuffer`) the moment `handsOff` OR
 *   `screenLocked` activates.
 */

export const ACOUSTIC_CLASSIFIER_ONNX_POOL_ID = "voice:acoustic-classifier";
export const ACOUSTIC_CLASSIFIER_ESTIMATED_RAM_BYTES = 64 * MIB;
export const ACOUSTIC_CLASSIFIER_INTERVAL_MS = 1_000; // 1 Hz
export const ACOUSTIC_CLASSIFIER_MAX_UNSOLICITED_PER_HOUR = 3;

export {
  AcousticEventClassifier,
  isClockOrAlarmContext,
  isGameQueueContext,
  isPassiveMediaContext,
};
export type {
  AcousticClassification,
  AcousticEventClassifierOptions,
  AcousticEventLabel,
  AcousticOsContext,
  AcousticReaction,
  HighPrecisionAcousticEvent,
};

export interface AcousticLoopTickResult {
  tickAtMs: number;
  paused: boolean;
  pauseReason: "hands-off" | "screen-locked" | "stopped" | null;
  classification: AcousticClassification | null;
  delivered: boolean;
  arbiterDecision: AttentionRouteDecision | null;
}

export interface LiveAcousticEventLoopOptions {
  /** Sampling cadence in ms (default `1_000 ms` = 1 Hz). */
  intervalMs?: number;
  /** Sample rate of incoming 1-second PCM audio frames (default `16_000`). */
  sampleRate?: number;
  /** Optional local ONNX acoustic classifier model path (lazy loaded via `onnxPool`). */
  modelPath?: string;
  /** Narrowed high-precision mode (`match_found` / `alarm` only, default `true`). */
  narrowedOnly?: boolean;
  /** Optional custom pre-constructed `AcousticEventClassifier` instance. */
  classifier?: AcousticEventClassifier;
  /**
   * Shared `AttentionArbiter` enforcing the `<= 3/hr` unsolicited interruption budget.
   * If omitted, creates a dedicated `AttentionArbiter({ maxInterruptionsPerHour: 3 })`.
   */
  attentionArbiter?: AttentionArbiter;
  /** Shared `ResourceGovernor` registering the CPU ONNX session in `onnxPool` (`0` VRAM). */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  onnxPoolSessionId?: string;
  idleEvictMs?: number;
  /** Pulls the latest 1-second volatile PCM audio window from RAM capture ring. */
  readAudioWindow: () => Float32Array | null | Promise<Float32Array | null>;
  /** Optional OS context provider fused with acoustic detection to suppress false positives. */
  getOsContext?: () => AcousticOsContext | null;
  /** Optional live `AttentionSignals` provider for `AttentionArbiter.route(...)`. */
  getAttentionSignals?: () => AttentionSignals;
  /** Optional live `handsOff` predicate (causes instant pause + RAM zeroing). */
  isHandsOff?: () => boolean;
  /** Optional live `screenLocked` predicate (causes instant pause + RAM zeroing). */
  isScreenLocked?: () => boolean;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Callback fired ONLY when an alertable acoustic event clears `AttentionArbiter` gating. */
  onAlert?: (event: {
    classification: AcousticClassification;
    decision: AttentionRouteDecision;
    atMs: number;
  }) => void;
}

/**
 * Live 1 Hz `AcousticEventClassifier` loop with `0` VRAM, lazy `ResourceGovernor.onnxPool`
 * lifecycle tracking, `AttentionArbiter` `<= 3/hr` unsolicited budget enforcement, and
 * instant `handsOff` / screen-lock pause + RAM zeroing.
 */
export class LiveAcousticEventLoop {
  readonly frequencyHz = 1;
  readonly intervalMs: number;
  readonly sampleRate: number;
  readonly vramBytes = 0;
  readonly executionProvider = "cpu" as const;

  private readonly classifier: AcousticEventClassifier;
  private readonly ownsClassifier: boolean;
  private readonly arbiter: AttentionArbiter;
  private readonly ownsArbiter: boolean;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onnxPoolSessionId: string;
  private readonly idleEvictMs: number;
  private readonly readAudioWindow: LiveAcousticEventLoopOptions["readAudioWindow"];
  private readonly getOsContext?: () => AcousticOsContext | null;
  private readonly getAttentionSignals?: () => AttentionSignals;
  private readonly isHandsOffSource?: () => boolean;
  private readonly isScreenLockedSource?: () => boolean;
  private readonly now: () => number;
  private readonly onAlert?: LiveAcousticEventLoopOptions["onAlert"];

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private handsOffFlag = false;
  private screenLockedFlag = false;
  private inFlight = false;
  private onnxWarmed = false;
  private registeredInPool = false;
  private disposed = false;
  private lastPcmScratch: Float32Array | null = null;
  private tickCount = 0;
  private deliveredAlerts = 0;
  private suppressedAlerts = 0;
  private alertSeq = 0;

  constructor(options: LiveAcousticEventLoopOptions) {
    this.intervalMs = Math.max(
      100,
      Math.round(options.intervalMs ?? ACOUSTIC_CLASSIFIER_INTERVAL_MS),
    );
    this.sampleRate = Math.max(8_000, Math.min(48_000, Math.round(options.sampleRate ?? 16_000)));
    this.ownsClassifier = !options.classifier;
    this.classifier =
      options.classifier ??
      new AcousticEventClassifier({
        ...(options.modelPath ? { modelPath: options.modelPath } : {}),
        ...(options.getOsContext ? { getOsContext: options.getOsContext } : {}),
        narrowedOnly: options.narrowedOnly !== false,
      });
    this.ownsArbiter = !options.attentionArbiter;
    this.arbiter =
      options.attentionArbiter ??
      new AttentionArbiter({
        maxInterruptionsPerHour: ACOUSTIC_CLASSIFIER_MAX_UNSOLICITED_PER_HOUR,
        now: () => new Date(this.now()),
      });
    // Enforce hard <= 3/hr unsolicited ceiling even if a higher-budget arbiter was injected.
    if (this.arbiter.getInterruptionBudget() > ACOUSTIC_CLASSIFIER_MAX_UNSOLICITED_PER_HOUR) {
      this.arbiter.setInterruptionBudget(ACOUSTIC_CLASSIFIER_MAX_UNSOLICITED_PER_HOUR);
    }
    this.resourceGovernorSource = options.resourceGovernor;
    this.onnxPoolSessionId = options.onnxPoolSessionId ?? ACOUSTIC_CLASSIFIER_ONNX_POOL_ID;
    this.idleEvictMs = Math.max(0, Math.round(options.idleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS));
    this.readAudioWindow = options.readAudioWindow;
    this.getOsContext = options.getOsContext;
    this.getAttentionSignals = options.getAttentionSignals;
    this.isHandsOffSource = options.isHandsOff;
    this.isScreenLockedSource = options.isScreenLocked;
    this.now = options.now ?? (() => Date.now());
    this.onAlert = options.onAlert;
  }

  /** Instant pause when `handsOff` toggles on, scrubbing any buffered PCM audio in RAM. */
  setHandsOff(active: boolean): void {
    this.handsOffFlag = active;
    if (active) {
      this.scrubPendingAudio();
    }
  }

  /** Instant pause when screen locks, scrubbing any buffered PCM audio in RAM. */
  setScreenLocked(locked: boolean): void {
    this.screenLockedFlag = locked;
    if (locked) {
      this.scrubPendingAudio();
    }
  }

  getPauseReason(): "hands-off" | "screen-locked" | null {
    if (this.handsOffFlag || this.isHandsOffSource?.() === true) return "hands-off";
    if (this.screenLockedFlag || this.isScreenLockedSource?.() === true) return "screen-locked";
    return null;
  }

  isRunning(): boolean {
    return this.running && !this.disposed;
  }

  getStats(): {
    running: boolean;
    paused: boolean;
    pauseReason: "hands-off" | "screen-locked" | null;
    tickCount: number;
    deliveredAlerts: number;
    suppressedAlerts: number;
    unsolicitedBudgetPerHour: number;
    vramBytes: 0;
  } {
    const pauseReason = this.getPauseReason();
    return {
      running: this.isRunning(),
      paused: pauseReason !== null,
      pauseReason,
      tickCount: this.tickCount,
      deliveredAlerts: this.deliveredAlerts,
      suppressedAlerts: this.suppressedAlerts,
      unsolicitedBudgetPerHour: this.arbiter.getInterruptionBudget(),
      vramBytes: 0,
    };
  }

  /** Starts the 1 Hz polling loop (unref'd timer so process shutdown never hangs). */
  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
  }

  /** Stops the 1 Hz polling loop and scrubs buffered PCM audio from RAM. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.scrubPendingAudio();
  }

  /**
   * Executes one deterministic 1 Hz classification cycle.
   * Safe for direct invocation in unit tests without wall-clock sleeps.
   */
  async tick(): Promise<AcousticLoopTickResult> {
    const tickAtMs = this.now();
    if (this.disposed) {
      return {
        tickAtMs,
        paused: true,
        pauseReason: "stopped",
        classification: null,
        delivered: false,
        arbiterDecision: null,
      };
    }

    const pauseReason = this.getPauseReason();
    if (pauseReason !== null) {
      this.scrubPendingAudio();
      return {
        tickAtMs,
        paused: true,
        pauseReason,
        classification: null,
        delivered: false,
        arbiterDecision: null,
      };
    }

    if (this.inFlight) {
      return {
        tickAtMs,
        paused: false,
        pauseReason: null,
        classification: null,
        delivered: false,
        arbiterDecision: null,
      };
    }

    this.inFlight = true;
    this.tickCount += 1;
    let windowSamples: Float32Array | null = null;
    try {
      await this.ensurePoolRegisteredAndWarmed();

      // Re-check privacy pause right before reading audio.
      const recheckPause = this.getPauseReason();
      if (recheckPause !== null || this.disposed) {
        this.scrubPendingAudio();
        return {
          tickAtMs,
          paused: true,
          pauseReason: recheckPause ?? "stopped",
          classification: null,
          delivered: false,
          arbiterDecision: null,
        };
      }

      const raw = await this.readAudioWindow();
      if (!raw || raw.length === 0) {
        return {
          tickAtMs,
          paused: false,
          pauseReason: null,
          classification: null,
          delivered: false,
          arbiterDecision: null,
        };
      }
      // Copy into scrubbable scratch buffer so we can unconditionally zero it in finally.
      windowSamples = new Float32Array(raw);
      this.lastPcmScratch = windowSamples;

      const sampleCopy = windowSamples;
      const osContext = this.getOsContext ? this.getOsContext() : undefined;
      const pool = this.resolveOnnxPool();
      const classification = pool
        ? await pool.withLease(this.onnxPoolSessionId, () =>
            this.classifier.classify(sampleCopy, this.sampleRate, osContext),
          )
        : await this.classifier.classify(sampleCopy, this.sampleRate, osContext);

      // Re-check instant pause after async inference before emitting any alert!
      const postPause = this.getPauseReason();
      if (postPause !== null || this.disposed) {
        return {
          tickAtMs,
          paused: true,
          pauseReason: postPause ?? "stopped",
          classification: null,
          delivered: false,
          arbiterDecision: null,
        };
      }

      if (classification.alertableEvent === "none") {
        return {
          tickAtMs,
          paused: false,
          pauseReason: null,
          classification,
          delivered: false,
          arbiterDecision: null,
        };
      }

      // Gate EVERY unsolicited acoustic alert strictly through AttentionArbiter (<= 3/hr budget).
      const signals: AttentionSignals = this.getAttentionSignals?.() ?? {
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
      };
      this.alertSeq += 1;
      const eventLabel =
        classification.alertableEvent === "match_found"
          ? "Game match-found chime detected."
          : "Timer or alarm chime detected.";
      const decision = this.arbiter.route(
        {
          id: `acoustic-${this.alertSeq}`,
          kind: "notification",
          category: `acoustic:${classification.alertableEvent}`,
          urgency: "timely",
          text: eventLabel,
          at: new Date(tickAtMs).toISOString(),
        },
        signals,
      );

      const delivered =
        decision.action === "deliver_desktop" ||
        decision.action === "route_mobile" ||
        decision.action === "overlay_non_intrusive";
      if (delivered) {
        this.deliveredAlerts += 1;
        this.onAlert?.({ classification, decision, atMs: tickAtMs });
      } else {
        this.suppressedAlerts += 1;
      }

      return {
        tickAtMs,
        paused: false,
        pauseReason: null,
        classification,
        delivered,
        arbiterDecision: decision,
      };
    } finally {
      if (windowSamples) {
        scrubAudioBuffer(windowSamples);
      }
      this.scrubPendingAudio();
      this.inFlight = false;
    }
  }

  /** Stops the 1 Hz loop, zeroes RAM buffers, disposes ONNX session, and unregisters from `onnxPool`. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stop();
    this.registeredInPool = false;
    this.onnxWarmed = false;
    this.resolveOnnxPool()?.unregister(this.onnxPoolSessionId);
    if (this.ownsClassifier) {
      await this.classifier.dispose();
    }
    if (this.ownsArbiter) {
      this.arbiter.dispose();
    }
  }

  private scrubPendingAudio(): void {
    if (this.lastPcmScratch) {
      scrubAudioBuffer(this.lastPcmScratch);
      this.lastPcmScratch = null;
    }
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private buildPoolRegistration(): OnnxPoolRegistration {
    return {
      id: this.onnxPoolSessionId,
      label: "1 Hz AcousticEventClassifier (CPU ONNX)",
      owner: "voice",
      executionProvider: "cpu",
      estimatedRamBytes: ACOUSTIC_CLASSIFIER_ESTIMATED_RAM_BYTES,
      estimatedVramBytes: 0,
      idleEvictMs: this.idleEvictMs,
      priority: 8,
      dispose: () => this.evictFromPool(),
    };
  }

  private async evictFromPool(): Promise<void> {
    this.registeredInPool = false;
    this.onnxWarmed = false;
    await this.classifier.dispose();
  }

  private async ensurePoolRegisteredAndWarmed(): Promise<void> {
    const pool = this.resolveOnnxPool();
    if (!this.onnxWarmed) {
      if (pool) {
        await pool.prepareAllocation({
          id: this.onnxPoolSessionId,
          label: "1 Hz AcousticEventClassifier (CPU ONNX)",
          estimatedRamBytes: ACOUSTIC_CLASSIFIER_ESTIMATED_RAM_BYTES,
        });
      }
      await this.classifier.warm();
      this.onnxWarmed = true;
    }
    if (pool && !this.registeredInPool) {
      pool.register(this.buildPoolRegistration());
      this.registeredInPool = true;
    } else if (pool) {
      pool.touch(this.onnxPoolSessionId);
    }
  }
}
