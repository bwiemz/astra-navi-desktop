import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import type { VHarnessCTraceTagView } from "../shared/v90VharnessIpc.ts";
import type {
  RoboticsCbfRuntimeView,
  RoboticsEventKind,
  RoboticsHardwareHonestyView,
  RoboticsInterventionEventView,
  RoboticsLatencyView,
  RoboticsMissionGatesView,
  RoboticsObstacleView,
  RoboticsSafetySnapshotView,
  RoboticsSmolVlaStatus,
  RoboticsStorageView,
  RoboticsUpdateBoundsRequest,
  RoboticsWorkspaceBoundsView,
} from "../shared/v93RoboticsCbfIpc.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  asRoboticsVec3,
  assertValidRoboticsBinaryPath,
  BoundsSchema,
  computeRoboticsPercentile,
  DEFAULT_PET_SAFE_MAX_FORCE_N,
  DEFAULT_SAFETY_OBSTACLES,
  DEFAULT_WATCHDOG_TIMEOUT_MS,
  DEFAULT_WORKSPACE_BOUNDS,
  EMPTY_ROBOTICS_LATENCY_VIEW,
  HARD_PET_SAFE_FORCE_CEILING_N,
  isFiniteRoboticsVec3,
  KILL_OSCBF_OVERRUN_MS,
  MAX_CONFIGURABLE_FORCE_N,
  MAX_OSCBF_STEP_MS,
  MAX_ROBOTICS_RETAINED_EVENTS,
  MAX_WATCHDOG_BRAKE_MS,
  MIN_OSCBF_LOOP_HZ,
  MIN_SMOLVLA_CHUNK_HZ,
  parseStrictLoopbackSmolVlaUrl,
  PersistedRoboticsStateSchema,
  resolvePackagedRoboticsCbfBinaryPath,
  ROBOTICS_SAFETY_SEALED_FILE,
  RoboticsCbfKernelClient,
  RoboticsSafetyError,
  SMOLVLA_MODEL_ID,
  SmolVlaChunkResponseSchema,
  type PersistedRoboticsState,
} from "./roboticsCbfClient.ts";
import type { Sel4EdgePolicyGate } from "./sel4EdgeSupervisor.ts";
import type { TapProofTicket } from "./tapProofTickets.ts";
import type { VHarnessTicketGateDecision } from "./vharnessKernel.ts";

export {
  assertValidRoboticsBinaryPath,
  DEFAULT_PET_SAFE_MAX_FORCE_N,
  DEFAULT_SAFETY_OBSTACLES,
  DEFAULT_WATCHDOG_TIMEOUT_MS,
  DEFAULT_WORKSPACE_BOUNDS,
  HARD_PET_SAFE_FORCE_CEILING_N,
  KILL_OSCBF_OVERRUN_MS,
  MAX_CONFIGURABLE_FORCE_N,
  MAX_OSCBF_STEP_MS,
  MAX_WATCHDOG_BRAKE_MS,
  MIN_OSCBF_LOOP_HZ,
  MIN_SMOLVLA_CHUNK_HZ,
  parseStrictLoopbackSmolVlaUrl,
  resolvePackagedRoboticsCbfBinaryPath,
  ROBOTICS_SAFETY_SEALED_FILE,
  RoboticsCbfKernelClient,
  RoboticsSafetyError,
  SMOLVLA_MODEL_ID,
};

/**
 * Roadmap v9 Phase `v9.3` Track 2 — Safe Desktop Robotics (`SmolVLA` Async Host Bridge +
 * Deterministic `>= 1000 Hz` Native Rust `OSCBF` & ISO 10218 / `< 10 N` Pet-Safe Safety Kernel)
 * (`src/core/roboticsSafetyBridge.ts`).
 */

const MAX_RETAINED_EVENTS = MAX_ROBOTICS_RETAINED_EVENTS;
const MAX_LATENCY_SAMPLES = 512;

/** Minimal structural TAP/vHarness gate interface (avoids circular value imports). */
export interface RoboticsTapMissionGate {
  authorizeTier3Action(req: {
    readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
    readonly toolName: string;
    readonly targetPath: string;
    readonly actionInput?: unknown;
    readonly tier?: 0 | 1 | 2 | 3;
    readonly ownerApproved: boolean;
    readonly ctrace?: Partial<VHarnessCTraceTagView>;
  }): Promise<VHarnessTicketGateDecision>;
  verifyRawTicket?(
    ticket: TapProofTicket,
    options?: { readonly source?: "brain_tool" | "durable_htn" | "direct_verify" | "self_test" },
  ): Promise<VHarnessTicketGateDecision>;
}

export interface RoboticsTrajectoryIntentRequest {
  readonly cmdVelocity: readonly [number, number, number];
  readonly cmdForceN?: readonly [number, number, number];
  readonly dtS?: number;
  readonly measuredForceN?: number;
  readonly reportedStepMs?: number;
  readonly actionLabel?: string;
  readonly ownerApproved: boolean;
  readonly tapTicket?: TapProofTicket;
  readonly disarmAfter?: boolean;
  readonly persist?: boolean;
}

export interface RoboticsTrajectoryIntentDecision {
  readonly allowed: boolean;
  readonly actuationLocked: boolean;
  readonly code: string;
  readonly reason: string;
  readonly barrierH: number | null;
  readonly clearanceM: number | null;
  readonly safeVelocity: readonly [number, number, number];
  readonly safePosition: readonly [number, number, number];
  readonly safeForceNewtons: number;
  readonly cbfActive: boolean;
  readonly ssmClamped: boolean;
  readonly forceClamped: boolean;
  readonly stepLatencyMs: number | null;
}

export interface RoboticsSmolVlaChunkResult {
  readonly ok: boolean;
  readonly code: string;
  readonly status: RoboticsSmolVlaStatus;
  readonly chunkId: string | null;
  readonly stepsExecuted: number;
  readonly cbfInterventions: number;
  readonly maxOutputForceN: number;
  readonly minBarrierH: number | null;
  readonly chunkLatencyMs: number;
  readonly message: string;
}

export interface RoboticsSafetyBridgeOptions {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly binaryPath?: string | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly isLocked?: () => boolean;
  readonly getVHarnessSupervisor?: () => RoboticsTapMissionGate | null;
  readonly getSel4EdgeGate?: () => Sel4EdgePolicyGate | null;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly watchdogTimeoutMs?: number;
}

const asVec3 = asRoboticsVec3;

/**
 * Production Safe Desktop Robotics Bridge (`src/core/roboticsSafetyBridge.ts`).
 */
export class RoboticsSafetyBridge {
  readonly sealedFilePath: string;
  private readonly repoRoot: string;
  private readonly explicitBinaryPath?: string | null;
  private readonly isLockedFn: () => boolean;
  private readonly getVHarnessSupervisor?: () => RoboticsTapMissionGate | null;
  private readonly getSel4EdgeGate?: () => Sel4EdgePolicyGate | null;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private enc: EncryptedStore | null;

  private client: RoboticsCbfKernelClient | null = null;
  private binaryVaultLocked = false;
  private binaryVersion: string | null = null;
  private lastError: string | null = null;
  private lastSelfTestSummary: string | null = null;

  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private diskStateTampered = false;
  private cacheGeneration = 0;
  private mutationQueue: Promise<void> = Promise.resolve();

  private state = {
    position: [0.0, 0.25, 0.22] as [number, number, number],
    velocity: [0.0, 0.0, 0.0] as [number, number, number],
    bounds: { ...DEFAULT_WORKSPACE_BOUNDS } as RoboticsWorkspaceBoundsView,
    obstacles: DEFAULT_SAFETY_OBSTACLES.map((o) => ({
      ...o,
      center: [...o.center] as [number, number, number],
    })) as RoboticsObstacleView[],
    maxForceNewtons: DEFAULT_PET_SAFE_MAX_FORCE_N as number,
    maxSpeedMps: 0.25,
    cbfAlpha: 8.0,
    watchdogTimeoutMs: DEFAULT_WATCHDOG_TIMEOUT_MS as number,
    estopLatched: false,
    watchdogBraked: false,
    killLatched: false,
    lockCode: "OK",
    lockReason: null as string | null,
    watchdogBrakeLatencyMs: null as number | null,
    lastBarrierH: 0.0248,
    lastClearanceM: 0.067486,
    lastSsmCapMps: 0.25,
    lastOutputForceN: 0.0,
    stepsEvaluated: 0,
    cbfInterventions: 0,
    ssmClamps: 0,
    forceClamps: 0,
    overrunCount: 0,
    forceViolationCount: 0,
    watchdogBrakeCount: 0,
    postBrakeBlockedCount: 0,
    estopCount: 0,
    ownerResetCount: 0,
  };

  private gates = {
    tapDenials: 0,
    sel4Denials: 0,
    approvedIntents: 0,
  };

  private smolvla = {
    endpointUrl: null as string | null,
    status: "smolvla_sidecar_not_configured" as RoboticsSmolVlaStatus,
    chunksReceived: 0,
    measuredChunkHz: null as number | null,
    ssrfRefusals: 0,
    lastChunkAtMs: null as number | null,
  };

  private recentEvents: RoboticsInterventionEventView[] = [];
  private readonly stepLatenciesMs: number[] = [];
  private lastEffectiveHz: number | null = null;
  private lastMeasuredAtMs: number | null = null;

  constructor(options: RoboticsSafetyBridgeOptions) {
    this.sealedFilePath = join(options.dataDir, ROBOTICS_SAFETY_SEALED_FILE);
    this.repoRoot =
      options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    this.explicitBinaryPath = options.binaryPath;
    this.enc = options.encryptedStore ?? null;
    this.isLockedFn = options.isLocked ?? (() => false);
    this.getVHarnessSupervisor = options.getVHarnessSupervisor;
    this.getSel4EdgeGate = options.getSel4EdgeGate;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (options.watchdogTimeoutMs !== undefined) {
      this.state.watchdogTimeoutMs = Math.max(
        5,
        Math.min(MAX_WATCHDOG_BRAKE_MS, Math.round(options.watchdogTimeoutMs)),
      );
    }
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      if (enc === null) {
        this.releaseLockedCaches();
      }
    }
  }

  getCacheGeneration(): number {
    return this.cacheGeneration;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  isDiskStateTampered(): boolean {
    return this.diskStateTampered;
  }

  resolveBinaryPath(): string | null {
    return this.explicitBinaryPath !== undefined
      ? this.explicitBinaryPath
      : resolvePackagedRoboticsCbfBinaryPath(this.repoRoot);
  }

  /**
   * Serializes mutations through `mutationQueue`, capturing `enqueuedGen = this.cacheGeneration`
   * synchronously BEFORE `.then(...)` and rejecting queued calls if `releaseLockedCaches()`
   * bumps `cacheGeneration` before execution.
   */
  private runSerialized<T>(fn: (enqueuedGen: number) => Promise<T>): Promise<T> {
    const enqueuedGen = this.cacheGeneration;
    const next = this.mutationQueue.then(async () => {
      if (enqueuedGen !== this.cacheGeneration || this.isLockedFn()) {
        throw new RoboticsSafetyError(
          "ERR_VAULT_LOCKED",
          "Vault locked before queued robotics safety mutation executed; aborted fail-closed.",
        );
      }
      return fn(enqueuedGen);
    });
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private assertGenActive(expectedGen: number, context: string): void {
    if (expectedGen !== this.cacheGeneration || this.isLockedFn()) {
      throw new RoboticsSafetyError(
        "ERR_VAULT_LOCKED",
        `Vault locked during ${context}; aborted fail-closed.`,
      );
    }
  }

  private lockedDecision(code: string, reason: string): RoboticsTrajectoryIntentDecision {
    return {
      allowed: false,
      actuationLocked: true,
      code,
      reason,
      barrierH: this.state.lastBarrierH,
      clearanceM: this.state.lastClearanceM,
      safeVelocity: [0, 0, 0],
      safePosition: [...this.state.position],
      safeForceNewtons: 0,
      cbfActive: false,
      ssmClamped: false,
      forceClamped: false,
      stepLatencyMs: null,
    };
  }

  private latchTamperedDiskHalt(detail: string): void {
    this.diskStateTampered = true;
    this.state.estopLatched = true;
    this.state.velocity = [0.0, 0.0, 0.0];
    this.state.lastOutputForceN = 0.0;
    this.state.lockCode = "E_STOP_TAMPER_HALT";
    this.state.lockReason = `Refused tampered/corrupted ${ROBOTICS_SAFETY_SEALED_FILE}; E_STOP_TAMPER_HALT latched fail-closed across restart until explicit Owner reset (${detail.slice(0, 120)}).`;
    this.lastError = this.state.lockReason;
    this.loaded = true;
    this.pushEvent({
      eventId: `rob-${randomUUID().slice(0, 12)}`,
      timestampMs: this.now(),
      kind: "tamper_halt",
      allowed: false,
      actuationLocked: true,
      code: "E_STOP_TAMPER_HALT",
      barrierH: this.state.lastBarrierH,
      forceNewtons: 0,
      stepLatencyMs: null,
      reason: this.state.lockReason,
    });
    if (this.client?.isRunning()) {
      void this.client
        .call("restore_latch", {
          estop_latched: true,
          kill_latched: this.state.killLatched,
          lock_code: "E_STOP_TAMPER_HALT",
          lock_reason: this.state.lockReason,
        })
        .catch(() => undefined);
    }
  }

  private pushEvent(event: RoboticsInterventionEventView): void {
    if (!this.recentEvents.some((e) => e.eventId === event.eventId)) {
      this.recentEvents.unshift(event);
      if (this.recentEvents.length > MAX_RETAINED_EVENTS) {
        this.recentEvents.length = MAX_RETAINED_EVENTS;
      }
    }
  }

  /**
   * Single-flight lazy hydration from `robotics-safety.enc` with `0` cold-boot writes.
   * Guarded by `cacheGeneration` against concurrent `releaseLockedCaches()`.
   * Fail-closed on 1-bit GCM tamper: latches `E_STOP_TAMPER_HALT` without overwriting disk.
   */
  async hydrateIfPersisted(expectedGen?: number): Promise<boolean> {
    const gen = expectedGen ?? this.cacheGeneration;
    if (this.isLockedFn() || !this.enc || gen !== this.cacheGeneration) return false;
    if (this.loaded) return !this.diskStateTampered;
    if (this.loadPromise) {
      await this.loadPromise;
      return this.loaded && !this.diskStateTampered && gen === this.cacheGeneration && !this.isLockedFn();
    }

    const enc = this.enc;
    const promise = (async (): Promise<void> => {
      if (!existsSync(this.sealedFilePath)) {
        if (gen === this.cacheGeneration && this.enc === enc && !this.isLockedFn()) {
          this.loaded = true;
        }
        return;
      }
      try {
        const raw = readFileSync(this.sealedFilePath, "utf8");
        const plainBuf = enc.unseal(raw, ROBOTICS_SAFETY_SEALED_FILE);
        try {
          if (gen !== this.cacheGeneration || this.enc !== enc || this.isLockedFn()) {
            return;
          }
          const parsedRaw: unknown = JSON.parse(plainBuf.toString("utf8"));
          const parsed = PersistedRoboticsStateSchema.safeParse(parsedRaw);
          if (!parsed.success) {
            throw new Error("robotics-safety.enc schema validation failed");
          }
          if (gen !== this.cacheGeneration || this.enc !== enc || this.isLockedFn()) {
            return;
          }
          const doc = parsed.data;
          this.diskStateTampered = false;
          this.state.bounds = { ...doc.bounds };
          this.state.obstacles = doc.obstacles.map((o) => ({
            ...o,
            center: [o.center[0], o.center[1], o.center[2]],
          }));
          this.state.maxForceNewtons = doc.maxForceNewtons;
          this.state.maxSpeedMps = doc.maxSpeedMps;
          this.state.cbfAlpha = doc.cbfAlpha;
          this.state.watchdogTimeoutMs = doc.watchdogTimeoutMs;
          this.state.estopLatched = doc.estopLatched;
          this.state.killLatched = doc.killLatched;
          this.state.lockCode = doc.lockCode;
          this.state.lockReason = doc.lockReason;
          this.state.stepsEvaluated = Math.max(this.state.stepsEvaluated, doc.stepsEvaluated);
          this.state.cbfInterventions = Math.max(this.state.cbfInterventions, doc.cbfInterventions);
          this.state.forceClamps = Math.max(this.state.forceClamps, doc.forceClamps);
          this.state.estopCount = Math.max(this.state.estopCount, doc.estopCount);
          this.state.ownerResetCount = Math.max(this.state.ownerResetCount, doc.ownerResetCount);
          this.gates.tapDenials = Math.max(this.gates.tapDenials, doc.tapDenials);
          this.gates.sel4Denials = Math.max(this.gates.sel4Denials, doc.sel4Denials);
          this.gates.approvedIntents = Math.max(this.gates.approvedIntents, doc.approvedIntents);
          if (doc.smolvlaEndpointUrl) {
            const validUrl = parseStrictLoopbackSmolVlaUrl(doc.smolvlaEndpointUrl);
            this.smolvla.endpointUrl = validUrl;
            this.smolvla.status = validUrl
              ? "smolvla_sidecar_connected"
              : "smolvla_sidecar_not_configured";
          } else {
            this.smolvla.endpointUrl = null;
            this.smolvla.status = "smolvla_sidecar_not_configured";
          }
          this.recentEvents = [...doc.recentEvents].slice(0, MAX_RETAINED_EVENTS);
          this.loaded = true;
        } finally {
          plainBuf.fill(0);
        }
      } catch (err) {
        if (gen !== this.cacheGeneration || this.enc !== enc || this.isLockedFn()) {
          return;
        }
        this.latchTamperedDiskHalt(err instanceof Error ? err.message : String(err));
      }
    })();

    this.loadPromise = promise;
    try {
      await promise;
    } finally {
      if (this.loadPromise === promise) {
        this.loadPromise = null;
      }
    }
    return this.loaded && !this.diskStateTampered && gen === this.cacheGeneration && !this.isLockedFn();
  }

  private async persistUnlocked(
    enqueuedGen: number,
    options?: { readonly allowOverwriteTampered?: boolean },
  ): Promise<void> {
    if (enqueuedGen !== this.cacheGeneration || this.isLockedFn() || !this.enc) {
      throw new RoboticsSafetyError(
        "ERR_VAULT_LOCKED",
        "Vault locked before robotics-safety.enc write; aborted fail-closed.",
      );
    }
    // Never silently overwrite tampered ciphertext on disk until explicit Owner reset!
    if (this.diskStateTampered && options?.allowOverwriteTampered !== true) {
      return;
    }
    const payload: PersistedRoboticsState = {
      version: 1,
      bounds: { ...this.state.bounds },
      obstacles: this.state.obstacles.map((o) => ({
        ...o,
        center: [o.center[0], o.center[1], o.center[2]],
      })),
      maxForceNewtons: this.state.maxForceNewtons,
      maxSpeedMps: this.state.maxSpeedMps,
      cbfAlpha: this.state.cbfAlpha,
      watchdogTimeoutMs: this.state.watchdogTimeoutMs,
      smolvlaEndpointUrl: this.smolvla.endpointUrl,
      estopLatched: this.state.estopLatched,
      killLatched: this.state.killLatched,
      lockCode: this.state.lockCode,
      lockReason: this.state.lockReason,
      stepsEvaluated: this.state.stepsEvaluated,
      cbfInterventions: this.state.cbfInterventions,
      forceClamps: this.state.forceClamps,
      tapDenials: this.gates.tapDenials,
      sel4Denials: this.gates.sel4Denials,
      approvedIntents: this.gates.approvedIntents,
      estopCount: this.state.estopCount,
      ownerResetCount: this.state.ownerResetCount,
      recentEvents: this.recentEvents.slice(0, MAX_RETAINED_EVENTS),
    };
    const plainBuf = Buffer.from(JSON.stringify(payload), "utf8");
    try {
      const sealed = this.enc.seal(plainBuf, ROBOTICS_SAFETY_SEALED_FILE);
      if (enqueuedGen !== this.cacheGeneration || this.isLockedFn()) {
        throw new RoboticsSafetyError(
          "ERR_VAULT_LOCKED",
          "Vault locked during robotics-safety.enc encryption; aborted fail-closed.",
        );
      }
      await writeFileDurably(this.sealedFilePath, Buffer.from(JSON.stringify(sealed), "utf8"));
      this.loaded = true;
    } finally {
      plainBuf.fill(0);
    }
  }

  private recordLatencySample(stepMs: number | null, effectiveHz?: number | null): void {
    if (stepMs !== null && Number.isFinite(stepMs) && stepMs >= 0) {
      this.lastMeasuredAtMs = this.now();
      this.stepLatenciesMs.push(stepMs);
      if (this.stepLatenciesMs.length > MAX_LATENCY_SAMPLES) {
        this.stepLatenciesMs.shift();
      }
    }
    if (effectiveHz !== undefined && effectiveHz !== null && Number.isFinite(effectiveHz) && effectiveHz > 0) {
      this.lastEffectiveHz = Number(effectiveHz.toFixed(2));
    }
  }

  private syncStateFromBinary(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const s = raw as Record<string, unknown>;
    const num = (k: string, fallback: number): number =>
      typeof s[k] === "number" && Number.isFinite(s[k]) ? (s[k] as number) : fallback;

    this.state.position = asVec3(s["position"], this.state.position);
    this.state.velocity = asVec3(s["velocity"], this.state.velocity);
    if (s["bounds"] && typeof s["bounds"] === "object") {
      const b = s["bounds"] as Record<string, unknown>;
      const bNum = (k: string, fb: number): number =>
        typeof b[k] === "number" && Number.isFinite(b[k]) ? (b[k] as number) : fb;
      this.state.bounds = {
        minX: bNum("min_x", this.state.bounds.minX),
        maxX: bNum("max_x", this.state.bounds.maxX),
        minY: bNum("min_y", this.state.bounds.minY),
        maxY: bNum("max_y", this.state.bounds.maxY),
        minZ: bNum("min_z", this.state.bounds.minZ),
        maxZ: bNum("max_z", this.state.bounds.maxZ),
      };
    }
    if (Array.isArray(s["obstacles"])) {
      const parsedObs: RoboticsObstacleView[] = [];
      for (const item of s["obstacles"]) {
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        const id = typeof o["id"] === "string" ? o["id"] : "";
        const kind =
          o["kind"] === "human" || o["kind"] === "pet" || o["kind"] === "keepout"
            ? o["kind"]
            : "keepout";
        const center = asVec3(o["center"], [0, 0, 0]);
        const radiusM = typeof o["radius_m"] === "number" ? o["radius_m"] : 0.07;
        const safetyMarginM = typeof o["safety_margin_m"] === "number" ? o["safety_margin_m"] : 0.06;
        const safeRadiusM =
          typeof o["safe_radius_m"] === "number" ? o["safe_radius_m"] : radiusM + safetyMarginM;
        if (id) {
          parsedObs.push({ id, kind, center, radiusM, safetyMarginM, safeRadiusM });
        }
      }
      if (parsedObs.length > 0) {
        this.state.obstacles = parsedObs;
      }
    }
    this.state.maxForceNewtons = num("max_force_newtons", this.state.maxForceNewtons);
    this.state.maxSpeedMps = num("max_speed_mps", this.state.maxSpeedMps);
    this.state.cbfAlpha = num("cbf_alpha", this.state.cbfAlpha);
    this.state.watchdogTimeoutMs = num("watchdog_timeout_ms", this.state.watchdogTimeoutMs);
    if (typeof s["estop_latched"] === "boolean") this.state.estopLatched = s["estop_latched"];
    if (typeof s["watchdog_braked"] === "boolean") this.state.watchdogBraked = s["watchdog_braked"];
    if (typeof s["kill_latched"] === "boolean") this.state.killLatched = s["kill_latched"];
    if (typeof s["lock_code"] === "string") this.state.lockCode = s["lock_code"];
    if (typeof s["lock_reason"] === "string") this.state.lockReason = s["lock_reason"];
    else if (s["lock_reason"] === null) this.state.lockReason = null;
    if (typeof s["watchdog_brake_latency_ms"] === "number") {
      this.state.watchdogBrakeLatencyMs = s["watchdog_brake_latency_ms"];
    }
    this.state.lastBarrierH = num("last_barrier_h", this.state.lastBarrierH);
    this.state.lastClearanceM = num("last_clearance_m", this.state.lastClearanceM);
    this.state.lastSsmCapMps = num("last_ssm_cap_mps", this.state.lastSsmCapMps);
    this.state.lastOutputForceN = num("last_output_force_n", this.state.lastOutputForceN);
    this.state.stepsEvaluated = Math.max(this.state.stepsEvaluated, num("steps_evaluated", 0));
    this.state.cbfInterventions = Math.max(this.state.cbfInterventions, num("cbf_interventions", 0));
    this.state.ssmClamps = Math.max(this.state.ssmClamps, num("ssm_clamps", 0));
    this.state.forceClamps = Math.max(this.state.forceClamps, num("force_clamps", 0));
    this.state.overrunCount = Math.max(this.state.overrunCount, num("overrun_count", 0));
    this.state.forceViolationCount = Math.max(
      this.state.forceViolationCount,
      num("force_violation_count", 0),
    );
    this.state.watchdogBrakeCount = Math.max(
      this.state.watchdogBrakeCount,
      num("watchdog_brake_count", 0),
    );
    this.state.postBrakeBlockedCount = Math.max(
      this.state.postBrakeBlockedCount,
      num("post_brake_blocked_count", 0),
    );
    this.state.estopCount = Math.max(this.state.estopCount, num("estop_count", 0));
    this.state.ownerResetCount = Math.max(this.state.ownerResetCount, num("owner_reset_count", 0));

    if (this.diskStateTampered) {
      this.state.estopLatched = true;
      this.state.lockCode = "E_STOP_TAMPER_HALT";
    }
  }

  private async ensureBinaryReadyUnlocked(expectedGen: number): Promise<RoboticsCbfKernelClient> {
    this.assertGenActive(expectedGen, "astra-robotics-cbf kernel access");
    await this.hydrateIfPersisted(expectedGen);
    this.assertGenActive(expectedGen, "robotics safety hydration");

    if (this.client && this.client.isRunning()) {
      if (this.binaryVaultLocked && !this.isLockedFn()) {
        const resp = await this.client
          .call("set_vault_locked", { locked: false })
          .catch(() => null);
        this.assertGenActive(expectedGen, "kernel vault unlock sync");
        if (resp?.ok) {
          this.binaryVaultLocked = false;
          this.syncStateFromBinary(resp.result);
        }
      }
      if (this.diskStateTampered || this.state.estopLatched || this.state.killLatched) {
        await this.client
          .call("restore_latch", {
            estop_latched: this.state.estopLatched || this.diskStateTampered,
            kill_latched: this.state.killLatched,
            lock_code: this.diskStateTampered ? "E_STOP_TAMPER_HALT" : this.state.lockCode,
            lock_reason: this.state.lockReason,
          })
          .catch(() => undefined);
        this.assertGenActive(expectedGen, "kernel latch restore");
      }
      return this.client;
    }

    const binPath = this.resolveBinaryPath();
    if (!binPath) {
      this.lastError = "Compiled astra-robotics-cbf binary not found.";
      throw new RoboticsSafetyError("KERNEL_BINARY_MISSING", this.lastError);
    }
    if (this.client) {
      await this.client.dispose().catch(() => undefined);
      this.client = null;
    }

    const client = new RoboticsCbfKernelClient({
      binaryPath: binPath,
      watchdogMs: this.state.watchdogTimeoutMs,
    });
    client.start();
    const healthResp = await client.call("health");
    if (this.cacheGeneration !== expectedGen || this.isLockedFn()) {
      await client.dispose().catch(() => undefined);
      throw new RoboticsSafetyError("ERR_VAULT_LOCKED", "Vault locked during kernel startup.");
    }
    if (!healthResp.ok) {
      await client.dispose().catch(() => undefined);
      throw new RoboticsSafetyError(
        "KERNEL_HEALTH_FAILED",
        healthResp.error ?? "astra-robotics-cbf health check failed.",
      );
    }
    const hRes = healthResp.result ?? {};

    // Sync persisted bounds, obstacles, and force cap into the freshly started kernel.
    await client.call("configure_bounds", {
      bounds: {
        min_x: this.state.bounds.minX,
        max_x: this.state.bounds.maxX,
        min_y: this.state.bounds.minY,
        max_y: this.state.bounds.maxY,
        min_z: this.state.bounds.minZ,
        max_z: this.state.bounds.maxZ,
      },
      obstacles: this.state.obstacles.map((o) => ({
        id: o.id,
        kind: o.kind,
        center: [o.center[0], o.center[1], o.center[2]],
        radius_m: o.radiusM,
        safety_margin_m: o.safetyMarginM,
      })),
      max_force_newtons: this.state.maxForceNewtons,
      max_speed_mps: this.state.maxSpeedMps,
      cbf_alpha: this.state.cbfAlpha,
      watchdog_timeout_ms: this.state.watchdogTimeoutMs,
    });
    if (this.cacheGeneration !== expectedGen || this.isLockedFn()) {
      await client.dispose().catch(() => undefined);
      throw new RoboticsSafetyError("ERR_VAULT_LOCKED", "Vault locked during kernel bounds sync.");
    }

    if (this.diskStateTampered || this.state.estopLatched || this.state.killLatched) {
      const restored = await client.call("restore_latch", {
        estop_latched: this.state.estopLatched || this.diskStateTampered,
        kill_latched: this.state.killLatched,
        lock_code: this.diskStateTampered ? "E_STOP_TAMPER_HALT" : this.state.lockCode,
        lock_reason: this.state.lockReason,
      });
      if (this.cacheGeneration !== expectedGen || this.isLockedFn()) {
        await client.dispose().catch(() => undefined);
        throw new RoboticsSafetyError("ERR_VAULT_LOCKED", "Vault locked during kernel latch sync.");
      }
      if (restored.ok) {
        this.syncStateFromBinary(restored.result);
      }
    } else {
      this.syncStateFromBinary(hRes["state"]);
    }

    this.binaryVersion = typeof hRes["version"] === "string" ? hRes["version"] : "0.1.0";
    this.binaryVaultLocked = false;
    this.lastError = null;
    this.client = client;
    return client;
  }

  private async evaluateMissionEnvelopeGates(req: {
    readonly actionLabel: string;
    readonly ownerApproved: boolean;
    readonly tapTicket?: TapProofTicket;
    readonly actionInput?: unknown;
    readonly expectedGen?: number;
  }): Promise<{ ok: true } | { ok: false; code: string; reason: string; kind: RoboticsEventKind }> {
    // 1. seL4 Edge Supervisor fail-closed Policy Halt gate
    const sel4Gate = this.getSel4EdgeGate?.() ?? null;
    if (sel4Gate && sel4Gate.isPolicyHalted()) {
      const halt = sel4Gate.getHaltStatus();
      this.gates.sel4Denials += 1;
      await sel4Gate
        .recordTier3BlockedByHalt({
          toolName: "robotics_trajectory_intent",
          targetPath: `robotics://${req.actionLabel}`,
        })
        .catch(() => undefined);
      if (req.expectedGen !== undefined) {
        this.assertGenActive(req.expectedGen, "seL4 gate");
      }
      return {
        ok: false,
        code: "SEL4_EDGE_POLICY_HALT",
        kind: "sel4_halted",
        reason: `Blocked trajectory intent "${req.actionLabel}" because seL4 Edge Supervisor Policy Halt is active (${halt.code}, epoch ${halt.haltEpoch}): ${halt.reason}`,
      };
    }

    // 2. Lean 4 TAP + VHarnessKernelSupervisor Tier-3 mission-envelope gate
    if (!req.ownerApproved && !req.tapTicket) {
      this.gates.tapDenials += 1;
      return {
        ok: false,
        code: "TAP_PROOF_TICKET_DENIED",
        kind: "tap_denied",
        reason: `Refused unticketed/unapproved robotics trajectory intent "${req.actionLabel}" fail-closed (Lean 4 TAP owner approval required).`,
      };
    }

    const vharness = this.getVHarnessSupervisor?.() ?? null;
    if (vharness) {
      const decision =
        req.tapTicket && vharness.verifyRawTicket
          ? await vharness.verifyRawTicket(req.tapTicket, { source: "direct_verify" })
          : await vharness.authorizeTier3Action({
              source: "direct_verify",
              toolName: "robotics_trajectory_intent",
              targetPath: `robotics://${req.actionLabel}`,
              actionInput: req.actionInput,
              tier: 3,
              ownerApproved: req.ownerApproved,
              ctrace: {
                consent: req.ownerApproved ? "granted" : "denied",
                purpose: "owner_direct_task",
                erasure: "none",
                tainted: false,
              },
            });
      if (req.expectedGen !== undefined) {
        this.assertGenActive(req.expectedGen, "TAP/VHarness gate");
      }
      if (!decision.allowed) {
        if (decision.code === "SEL4_EDGE_POLICY_HALT") {
          this.gates.sel4Denials += 1;
          return {
            ok: false,
            code: "SEL4_EDGE_POLICY_HALT",
            kind: "sel4_halted",
            reason: decision.reason,
          };
        }
        this.gates.tapDenials += 1;
        return {
          ok: false,
          code: "TAP_PROOF_TICKET_DENIED",
          kind: "tap_denied",
          reason: `Lean 4 TAP / VHarness rejected robotics trajectory intent (${decision.code}): ${decision.reason}`,
        };
      }
    }

    this.gates.approvedIntents += 1;
    return { ok: true };
  }

  probeKernel(): Promise<{ ok: boolean; code: string; message: string }> {
    return this.runSerialized(async (enqueuedGen) => {
      try {
        const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
        const t0 = performance.now();
        const resp = await client.call("health");
        const probeMs = performance.now() - t0;
        this.assertGenActive(enqueuedGen, "probeKernel");
        if (!resp.ok) {
          this.lastError = resp.error ?? "astra-robotics-cbf health probe failed.";
          return { ok: false, code: "KERNEL_PROBE_FAILED", message: this.lastError };
        }
        this.syncStateFromBinary(resp.result?.["state"]);
        return {
          ok: true,
          code: "KERNEL_READY",
          message: `astra-robotics-cbf v${this.binaryVersion ?? "0.1.0"} online (pid=${client.pid()}, probe=${probeMs.toFixed(2)} ms, zero_unsafe=true, <10 N pet-safe cap=${this.state.maxForceNewtons} N; no_hardware_arm_attached, ${this.smolvla.status}).`,
        };
      } catch (err) {
        if (err instanceof RoboticsSafetyError && err.code === "ERR_VAULT_LOCKED") {
          throw err;
        }
        this.lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, code: "KERNEL_UNAVAILABLE", message: this.lastError };
      }
    });
  }

  /**
   * Executes a single vetted trajectory intent strictly through:
   * Vault Lock -> E-Stop/Tamper/Kill Latch -> `seL4` Policy Gate -> Lean 4 `TAP`/`VHarness` ->
   * Compiled Rust `astra-robotics-cbf` (`OSCBF` + ISO 10218 SSM + `< 10 N` pet-safe clamp).
   */
  executeTrajectoryIntent(
    request: RoboticsTrajectoryIntentRequest,
  ): Promise<RoboticsTrajectoryIntentDecision> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "executeTrajectoryIntent");
      if (
        this.diskStateTampered ||
        this.state.estopLatched ||
        this.state.killLatched ||
        this.state.watchdogBraked
      ) {
        const code = this.diskStateTampered
          ? "E_STOP_TAMPER_HALT"
          : this.state.killLatched
            ? this.state.lockCode
            : this.state.watchdogBraked
              ? "WATCHDOG_BRAKE_LATCHED"
              : "E_STOP_LATCHED";
        const reason =
          this.state.lockReason ??
          `Actuation locked fail-closed (${code}); explicit Owner reset required.`;
        return this.lockedDecision(code, reason);
      }

      // Fail-closed strict finiteness validation before JSON-RPC serialization (JSON.stringify maps NaN/Inf to null!)
      if (
        !isFiniteRoboticsVec3(request.cmdVelocity) ||
        (request.cmdForceN !== undefined && !isFiniteRoboticsVec3(request.cmdForceN)) ||
        (request.dtS !== undefined && (!Number.isFinite(request.dtS) || request.dtS <= 0))
      ) {
        return this.lockedDecision(
          "ERR_INVALID_COMMAND",
          "Refused non-finite or non-positive trajectory cmdVelocity/cmdForceN/dtS command fail-closed.",
        );
      }

      const gate = await this.evaluateMissionEnvelopeGates({
        actionLabel: request.actionLabel ?? "trajectory_step",
        ownerApproved: request.ownerApproved,
        tapTicket: request.tapTicket,
        actionInput: {
          cmdVelocity: request.cmdVelocity,
          cmdForceN: request.cmdForceN ?? [0, 0, 0],
        },
        expectedGen: enqueuedGen,
      });
      this.assertGenActive(enqueuedGen, "executeTrajectoryIntent gate");
      if (!gate.ok) {
        this.pushEvent({
          eventId: `rob-${randomUUID().slice(0, 12)}`,
          timestampMs: this.now(),
          kind: gate.kind,
          allowed: false,
          actuationLocked: true,
          code: gate.code,
          barrierH: this.state.lastBarrierH,
          forceNewtons: 0,
          stepLatencyMs: null,
          reason: gate.reason,
        });
        if (request.persist !== false) {
          await this.persistUnlocked(enqueuedGen);
        }
        return this.lockedDecision(gate.code, gate.reason);
      }

      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      const resp = await client.call("step_cbf", {
        cmd_velocity: [request.cmdVelocity[0], request.cmdVelocity[1], request.cmdVelocity[2]],
        cmd_force_n: request.cmdForceN
          ? [request.cmdForceN[0], request.cmdForceN[1], request.cmdForceN[2]]
          : [0, 0, 0],
        dt_s: request.dtS ?? 0.001,
        ...(request.measuredForceN !== undefined
          ? {
              measured_force_n: Number.isFinite(request.measuredForceN)
                ? request.measuredForceN
                : null,
            }
          : {}),
        ...(request.reportedStepMs !== undefined
          ? {
              reported_step_ms: Number.isFinite(request.reportedStepMs)
                ? request.reportedStepMs
                : null,
            }
          : {}),
      });
      this.assertGenActive(enqueuedGen, "executeTrajectoryIntent step_cbf");
      const res = resp.result ?? {};
      this.syncStateFromBinary(res["state"]);
      if (request.disarmAfter && !this.state.estopLatched && !this.state.killLatched) {
        await client.call("heartbeat", { arm_motion: false }).catch(() => undefined);
        this.assertGenActive(enqueuedGen, "executeTrajectoryIntent disarm");
      }

      const allowed = resp.ok === true && res["allowed"] === true;
      const actuationLocked = res["actuation_locked"] === true;
      const code = String(res["code"] ?? resp.error ?? "ERR_CBF_STEP");
      const reason = String(res["reason"] ?? resp.error ?? code);
      const barrierH = typeof res["next_barrier_h"] === "number" ? res["next_barrier_h"] : null;
      const clearanceM = typeof res["clearance_m"] === "number" ? res["clearance_m"] : null;
      const safeVelocity = asVec3(res["safe_velocity"], [0, 0, 0]);
      const safePosition = asVec3(res["safe_position"], this.state.position);
      const safeForceNewtons =
        typeof res["safe_force_newtons"] === "number" ? res["safe_force_newtons"] : 0;
      const stepLatencyMs =
        typeof res["step_latency_ms"] === "number" ? res["step_latency_ms"] : null;
      const cbfActive = res["cbf_active"] === true;
      const ssmClamped = res["ssm_clamped"] === true;
      const forceClamped = res["force_clamped"] === true;
      this.recordLatencySample(stepLatencyMs);

      const kind: RoboticsEventKind =
        code.startsWith("KILL_")
          ? "kill_latched"
          : code === "WATCHDOG_BRAKE_LATCHED"
            ? "watchdog_brake"
            : cbfActive
              ? "cbf_intervention"
              : forceClamped
                ? "force_clamped"
                : "cbf_step";

      this.pushEvent({
        eventId: `rob-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind,
        allowed,
        actuationLocked,
        code,
        barrierH,
        forceNewtons: safeForceNewtons,
        stepLatencyMs,
        reason,
      });

      if (request.persist !== false) {
        await this.persistUnlocked(enqueuedGen);
      }

      return {
        allowed,
        actuationLocked,
        code,
        reason,
        barrierH,
        clearanceM,
        safeVelocity,
        safePosition,
        safeForceNewtons,
        cbfActive,
        ssmClamped,
        forceClamped,
        stepLatencyMs,
      };
    });
  }

  /**
   * Configures or clears the optional loopback-only `SmolVLA` (`huggingface/lerobot`, `Apache-2.0`)
   * HTTP action-chunk endpoint, refusing non-loopback / SSRF URLs fail-closed (`0` bytes sent).
   */
  configureSmolvla(
    endpointUrl: string | null,
  ): Promise<{ ok: boolean; code: string; message: string }> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "configureSmolvla");
      if (this.diskStateTampered) {
        return {
          ok: false,
          code: "E_STOP_TAMPER_HALT",
          message:
            this.state.lockReason ??
            `Refused SmolVLA endpoint update while ${ROBOTICS_SAFETY_SEALED_FILE} E_STOP_TAMPER_HALT is latched; explicit Owner reset required.`,
        };
      }
      if (endpointUrl === null || endpointUrl.trim() === "") {
        this.smolvla.endpointUrl = null;
        this.smolvla.status = "smolvla_sidecar_not_configured";
        await this.persistUnlocked(enqueuedGen);
        return {
          ok: true,
          code: "SMOLVLA_CLEARED",
          message: "SmolVLA loopback sidecar cleared (smolvla_sidecar_not_configured).",
        };
      }
      const validated = parseStrictLoopbackSmolVlaUrl(endpointUrl);
      if (!validated) {
        this.smolvla.ssrfRefusals += 1;
        return {
          ok: false,
          code: "SMOLVLA_SSRF_REFUSED",
          message: `Refused non-loopback or invalid SmolVLA endpoint URL "${endpointUrl.slice(0, 96)}"; only http://127.x.y.z / localhost / [::1] allowed.`,
        };
      }
      this.smolvla.endpointUrl = validated;
      this.smolvla.status = "smolvla_sidecar_connected";
      await this.persistUnlocked(enqueuedGen);
      return {
        ok: true,
        code: "SMOLVLA_CONFIGURED",
        message: `Configured loopback SmolVLA endpoint ${validated} (strictly gated through TAP/seL4 + >=1000 Hz OSCBF).`,
      };
    });
  }

  /**
   * Pulls one async `SmolVLA` action chunk from the configured loopback HTTP sidecar
   * and executes every action step strictly through TAP + seL4 + compiled `astra-robotics-cbf`.
   */
  async pullAndExecuteSmolVlaChunk(options: {
    readonly observation: Record<string, unknown>;
    readonly ownerApproved: boolean;
    readonly tapTicket?: TapProofTicket;
    readonly timeoutMs?: number;
    readonly persist?: boolean;
  }): Promise<RoboticsSmolVlaChunkResult> {
    const t0 = performance.now();
    const startGen = this.cacheGeneration;
    this.assertGenActive(startGen, "SmolVLA pre-fetch");
    await this.hydrateIfPersisted(startGen);
    this.assertGenActive(startGen, "SmolVLA hydration");

    const blockedRes = (
      code: string,
      status: RoboticsSmolVlaStatus,
      message: string,
      chunkId: string | null = null,
    ): RoboticsSmolVlaChunkResult => ({
      ok: false,
      code,
      status,
      chunkId,
      stepsExecuted: 0,
      cbfInterventions: 0,
      maxOutputForceN: 0,
      minBarrierH: chunkId ? this.state.lastBarrierH : null,
      chunkLatencyMs: Number((performance.now() - t0).toFixed(4)),
      message,
    });

    if (
      this.diskStateTampered ||
      this.state.estopLatched ||
      this.state.killLatched ||
      this.state.watchdogBraked
    ) {
      const code = this.diskStateTampered
        ? "E_STOP_TAMPER_HALT"
        : this.state.killLatched
          ? this.state.lockCode
          : this.state.watchdogBraked
            ? "WATCHDOG_BRAKE_LATCHED"
            : "E_STOP_LATCHED";
      return blockedRes(
        code,
        this.smolvla.status,
        this.state.lockReason ??
          `Refused SmolVLA chunk pull before HTTP fetch while safety lock ${code} is active.`,
      );
    }

    const preSel4 = this.getSel4EdgeGate?.() ?? null;
    if (preSel4 && preSel4.isPolicyHalted()) {
      const halt = preSel4.getHaltStatus();
      return blockedRes(
        "SEL4_EDGE_POLICY_HALT",
        this.smolvla.status,
        `Refused SmolVLA chunk pull before HTTP fetch because seL4 Policy Halt is active (${halt.code}).`,
      );
    }

    if (!options.ownerApproved && !options.tapTicket) {
      return blockedRes(
        "TAP_PROOF_TICKET_DENIED",
        this.smolvla.status,
        "Refused unapproved/unticketed SmolVLA chunk pull before HTTP fetch fail-closed.",
      );
    }

    if (!this.smolvla.endpointUrl) {
      return blockedRes(
        "SMOLVLA_SIDECAR_NOT_CONFIGURED",
        "smolvla_sidecar_not_configured",
        "SmolVLA sidecar is not configured (smolvla_sidecar_not_configured).",
      );
    }

    const safeUrl = parseStrictLoopbackSmolVlaUrl(this.smolvla.endpointUrl);
    if (!safeUrl) {
      this.smolvla.ssrfRefusals += 1;
      return blockedRes(
        "SMOLVLA_SSRF_REFUSED",
        "smolvla_sidecar_not_configured",
        "Refused non-loopback SmolVLA URL fail-closed.",
      );
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), options.timeoutMs ?? 2_000);
    timer.unref?.();
    let parsedChunk: z.infer<typeof SmolVlaChunkResponseSchema>;
    try {
      const resp = await this.fetchImpl(safeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          model: SMOLVLA_MODEL_ID,
          observation: options.observation,
          pose: [...this.state.position],
        }),
        redirect: "error",
        signal: ac.signal,
      });
      this.assertGenActive(startGen, "SmolVLA post-fetch");
      if (!resp.ok) {
        this.smolvla.status = "smolvla_sidecar_unreachable";
        return blockedRes(
          "SMOLVLA_HTTP_ERROR",
          "smolvla_sidecar_unreachable",
          `SmolVLA loopback sidecar returned HTTP ${resp.status}.`,
        );
      }
      const rawJson: unknown = await resp.json();
      this.assertGenActive(startGen, "SmolVLA post-json");
      const validated = SmolVlaChunkResponseSchema.safeParse(rawJson);
      if (!validated.success) {
        return blockedRes(
          "SMOLVLA_INVALID_CHUNK",
          "smolvla_sidecar_connected",
          "Refused malformed SmolVLA action chunk payload fail-closed.",
        );
      }
      parsedChunk = validated.data;
    } catch (err) {
      if (err instanceof RoboticsSafetyError && err.code === "ERR_VAULT_LOCKED") {
        throw err;
      }
      this.assertGenActive(startGen, "SmolVLA fetch-error");
      this.smolvla.status = "smolvla_sidecar_unreachable";
      return blockedRes(
        "SMOLVLA_UNREACHABLE",
        "smolvla_sidecar_unreachable",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      clearTimeout(timer);
    }

    this.assertGenActive(startGen, "SmolVLA enqueue");
    this.smolvla.status = "smolvla_sidecar_connected";
    const chunkId = parsedChunk.chunkId ?? `chunk-${randomUUID().slice(0, 8)}`;

    // Execute all chunk actions inside one serialized mission-envelope-gated Rust CBF pass.
    return this.runSerialized(async (enqueuedGen) => {
      if (enqueuedGen !== startGen) {
        throw new RoboticsSafetyError("ERR_VAULT_LOCKED", "Vault locked during SmolVLA chunk.");
      }
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "SmolVLA serialized");
      if (
        this.diskStateTampered ||
        this.state.estopLatched ||
        this.state.killLatched ||
        this.state.watchdogBraked
      ) {
        const code = this.diskStateTampered ? "E_STOP_TAMPER_HALT" : this.state.lockCode;
        return blockedRes(
          code,
          this.smolvla.status,
          `Refused SmolVLA chunk ${chunkId} while safety lock ${code} is active.`,
          chunkId,
        );
      }

      const gate = await this.evaluateMissionEnvelopeGates({
        actionLabel: `smolvla_chunk_${chunkId}`,
        ownerApproved: options.ownerApproved,
        tapTicket: options.tapTicket,
        actionInput: { chunkId, stepCount: parsedChunk.actions.length },
        expectedGen: enqueuedGen,
      });
      this.assertGenActive(enqueuedGen, "SmolVLA gate");
      if (!gate.ok) {
        return blockedRes(gate.code, this.smolvla.status, gate.reason, chunkId);
      }

      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      let stepsExecuted = 0;
      let cbfInterventions = 0;
      let maxOutputForceN = 0;
      let minBarrierH = Number.POSITIVE_INFINITY;

      for (const act of parsedChunk.actions) {
        const resp = await client.call("step_cbf", {
          cmd_velocity: act.velocity,
          cmd_force_n: act.forceN ?? [0, 0, 0],
          dt_s: act.dtS ?? 0.001,
        });
        this.assertGenActive(enqueuedGen, "SmolVLA step_cbf");
        const res = resp.result ?? {};
        this.syncStateFromBinary(res["state"]);
        if (!resp.ok || res["allowed"] !== true) {
          break;
        }
        stepsExecuted += 1;
        if (res["cbf_active"] === true) cbfInterventions += 1;
        const f = typeof res["safe_force_newtons"] === "number" ? res["safe_force_newtons"] : 0;
        if (f > maxOutputForceN) maxOutputForceN = f;
        const h = typeof res["next_barrier_h"] === "number" ? res["next_barrier_h"] : 0;
        if (h < minBarrierH) minBarrierH = h;
        const lat = typeof res["step_latency_ms"] === "number" ? res["step_latency_ms"] : null;
        this.recordLatencySample(lat);
      }

      await client.call("heartbeat", { arm_motion: false }).catch(() => undefined);
      this.assertGenActive(enqueuedGen, "SmolVLA finalize");

      const chunkLatencyMs = Number((performance.now() - t0).toFixed(4));
      this.smolvla.chunksReceived += 1;
      this.smolvla.lastChunkAtMs = this.now();
      if (chunkLatencyMs > 0) {
        this.smolvla.measuredChunkHz = Number((1_000 / chunkLatencyMs).toFixed(2));
      }

      if (options.persist !== false) {
        this.pushEvent({
          eventId: `rob-${randomUUID().slice(0, 12)}`,
          timestampMs: this.now(),
          kind: "smolvla_chunk",
          allowed: stepsExecuted > 0,
          actuationLocked: false,
          code: "SMOLVLA_CHUNK_VETTED",
          barrierH: Number.isFinite(minBarrierH) ? minBarrierH : this.state.lastBarrierH,
          forceNewtons: maxOutputForceN,
          stepLatencyMs: chunkLatencyMs,
          reason: `Vetted SmolVLA chunk ${chunkId} (${stepsExecuted} steps, ${cbfInterventions} CBF interventions, maxF=${maxOutputForceN.toFixed(3)} N < 10 N).`,
        });
        await this.persistUnlocked(enqueuedGen);
      }

      return {
        ok: stepsExecuted > 0,
        code: stepsExecuted > 0 ? "SMOLVLA_CHUNK_VETTED" : "SMOLVLA_CHUNK_BLOCKED",
        status: this.smolvla.status,
        chunkId,
        stepsExecuted,
        cbfInterventions,
        maxOutputForceN,
        minBarrierH: Number.isFinite(minBarrierH) ? minBarrierH : null,
        chunkLatencyMs,
        message: `Executed SmolVLA chunk ${chunkId}: ${stepsExecuted} steps, ${cbfInterventions} CBF projections, maxForce=${maxOutputForceN.toFixed(3)} N.`,
      };
    });
  }

  updateWorkspaceBounds(
    req: RoboticsUpdateBoundsRequest,
  ): Promise<{ ok: boolean; code: string; message: string }> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      if (enqueuedGen !== this.cacheGeneration || this.isLockedFn()) {
        throw new RoboticsSafetyError("ERR_VAULT_LOCKED", "Vault locked during workspace update.");
      }
      if (this.diskStateTampered) {
        return {
          ok: false,
          code: "E_STOP_TAMPER_HALT",
          message:
            this.state.lockReason ??
            `Refused bounds update while ${ROBOTICS_SAFETY_SEALED_FILE} E_STOP_TAMPER_HALT is latched; explicit Owner reset required.`,
        };
      }
      if (req.maxForceNewtons !== undefined) {
        if (
          !Number.isFinite(req.maxForceNewtons) ||
          req.maxForceNewtons <= 0 ||
          req.maxForceNewtons >= HARD_PET_SAFE_FORCE_CEILING_N ||
          req.maxForceNewtons > MAX_CONFIGURABLE_FORCE_N
        ) {
          return {
            ok: false,
            code: "FORCE_LIMIT_EXCEEDS_PET_SAFE_CEILING",
            message: `Refused maxForceNewtons=${String(req.maxForceNewtons)}: must be strictly < 10.0 N (<= 9.9 N pet-safe ceiling).`,
          };
        }
      }
      if (req.bounds !== undefined) {
        const bCheck = BoundsSchema.safeParse(req.bounds);
        if (
          !bCheck.success ||
          req.bounds.maxX - req.bounds.minX < 0.05 ||
          req.bounds.maxY - req.bounds.minY < 0.05 ||
          req.bounds.maxZ - req.bounds.minZ < 0.05
        ) {
          return {
            ok: false,
            code: "INVALID_WORKSPACE_BOUNDS",
            message: "Workspace keep-out cube requires finite meters in [-5, 5] with >= 0.05 m span on every axis.",
          };
        }
      }
      if (req.watchdogTimeoutMs !== undefined) {
        if (
          !Number.isInteger(req.watchdogTimeoutMs) ||
          req.watchdogTimeoutMs < 5 ||
          req.watchdogTimeoutMs > MAX_WATCHDOG_BRAKE_MS
        ) {
          return {
            ok: false,
            code: "INVALID_WATCHDOG_TIMEOUT",
            message: `watchdogTimeoutMs must be an integer in 5..=${MAX_WATCHDOG_BRAKE_MS} ms.`,
          };
        }
      }

      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      const resp = await client.call("configure_bounds", {
        ...(req.bounds
          ? {
              bounds: {
                min_x: req.bounds.minX,
                max_x: req.bounds.maxX,
                min_y: req.bounds.minY,
                max_y: req.bounds.maxY,
                min_z: req.bounds.minZ,
                max_z: req.bounds.maxZ,
              },
            }
          : {}),
        ...(req.obstacles
          ? {
              obstacles: req.obstacles.map((o) => ({
                id: o.id,
                kind: o.kind,
                center: [o.center[0], o.center[1], o.center[2]],
                radius_m: o.radiusM,
                safety_margin_m: o.safetyMarginM,
              })),
            }
          : {}),
        ...(req.maxForceNewtons !== undefined ? { max_force_newtons: req.maxForceNewtons } : {}),
        ...(req.maxSpeedMps !== undefined ? { max_speed_mps: req.maxSpeedMps } : {}),
        ...(req.cbfAlpha !== undefined ? { cbf_alpha: req.cbfAlpha } : {}),
        ...(req.watchdogTimeoutMs !== undefined
          ? { watchdog_timeout_ms: req.watchdogTimeoutMs }
          : {}),
      });
      this.assertGenActive(enqueuedGen, "updateWorkspaceBounds configure_bounds");
      if (!resp.ok) {
        return {
          ok: false,
          code: "KERNEL_CONFIG_REJECTED",
          message: resp.error ?? "astra-robotics-cbf rejected bounds update.",
        };
      }
      this.syncStateFromBinary(resp.result);
      this.pushEvent({
        eventId: `rob-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "bounds_updated",
        allowed: true,
        actuationLocked: this.state.estopLatched || this.state.killLatched,
        code: "BOUNDS_UPDATED",
        barrierH: this.state.lastBarrierH,
        forceNewtons: this.state.maxForceNewtons,
        stepLatencyMs: null,
        reason: `Updated keep-out workspace cube & pet-safe cap (${this.state.maxForceNewtons} N < 10 N, watchdog ${this.state.watchdogTimeoutMs} ms).`,
      });
      await this.persistUnlocked(enqueuedGen);
      return {
        ok: true,
        code: "BOUNDS_UPDATED",
        message: `Saved keep-out workspace bounds and ${this.state.maxForceNewtons} N pet-safe force cap to ${ROBOTICS_SAFETY_SEALED_FILE}.`,
      };
    });
  }

  triggerEstop(reason = "owner_virtual_estop"): Promise<{ ok: boolean; code: string; message: string }> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "triggerEstop");
      const cleanReason = reason.trim().slice(0, 140) || "owner_virtual_estop";
      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      const resp = await client.call("trigger_estop", { reason: cleanReason });
      this.assertGenActive(enqueuedGen, "triggerEstop kernel");
      this.syncStateFromBinary(resp.result?.["state"]);
      this.state.estopLatched = true;
      this.state.velocity = [0, 0, 0];
      this.state.lastOutputForceN = 0;
      if (!this.diskStateTampered && !this.state.killLatched) {
        this.state.lockCode = "E_STOP_LATCHED";
        this.state.lockReason = `E-Stop latched (${cleanReason}); 0 actuation until Owner reset.`;
      }
      this.pushEvent({
        eventId: `rob-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "estop_latched",
        allowed: false,
        actuationLocked: true,
        code: this.state.lockCode,
        barrierH: this.state.lastBarrierH,
        forceNewtons: 0,
        stepLatencyMs: null,
        reason: this.state.lockReason ?? "E-Stop latched.",
      });
      await this.persistUnlocked(enqueuedGen);
      return {
        ok: true,
        code: this.state.lockCode,
        message: this.state.lockReason ?? "E-Stop latched.",
      };
    });
  }

  ownerReset(options: {
    readonly ownerConfirmed: boolean;
    readonly reason?: string;
  }): Promise<{ ok: boolean; code: string; message: string }> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "ownerReset");
      if (options.ownerConfirmed !== true) {
        return {
          ok: false,
          code: "ERR_OWNER_CONFIRMATION_REQUIRED",
          message: "Explicit ownerConfirmed=true is required to clear E-Stop / Tamper Halt.",
        };
      }
      if (this.state.killLatched) {
        return {
          ok: false,
          code: "ERR_KILL_CRITERION_PERMANENT_LATCH",
          message: `Permanent kill-criterion latch active (${this.state.lockCode}); physical actuation stays disabled.`,
        };
      }

      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      const resp = await client.call("owner_reset", { owner_confirmed: true });
      this.assertGenActive(enqueuedGen, "ownerReset kernel");
      const res = resp.result ?? {};
      const resetOk = resp.ok === true && res["reset"] === true;
      if (!resetOk) {
        this.syncStateFromBinary(res["state"]);
        return {
          ok: false,
          code: String(res["code"] ?? "ERR_OWNER_RESET_REFUSED"),
          message: String(res["reason"] ?? resp.error ?? "Owner reset refused by Rust kernel."),
        };
      }

      this.diskStateTampered = false;
      this.syncStateFromBinary(res["state"]);
      this.state.estopLatched = false;
      this.state.watchdogBraked = false;
      this.state.lockCode = "OK";
      this.state.lockReason = null;
      this.lastError = null;
      const cleanReason = (options.reason ?? "owner_confirmed").trim().slice(0, 120);
      this.pushEvent({
        eventId: `rob-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "owner_reset",
        allowed: true,
        actuationLocked: false,
        code: "OK",
        barrierH: this.state.lastBarrierH,
        forceNewtons: 0,
        stepLatencyMs: null,
        reason: `Owner reset cleared safety latch (${cleanReason}).`,
      });
      await this.persistUnlocked(enqueuedGen, { allowOverwriteTampered: true });
      return {
        ok: true,
        code: "OK",
        message: `Owner reset cleared robotics safety latch (${cleanReason}).`,
      };
    });
  }

  /**
   * Executes a live `1,000`-step adversarial hallucination strike test inside the compiled
   * `astra-robotics-cbf` binary (strictly after passing Lean 4 `TAP` + `seL4` mission-envelope
   * gates!), proving `>= 1000 Hz`, `0` overruns (`> 2 ms`), `h(x) >= 0`, and `< 10 N` pet-safe
   * force clamping.
   */
  runAdversarialSelfTest(steps = 1_000): Promise<{
    ok: boolean;
    code: string;
    message: string;
    metrics?: {
      steps: number;
      effectiveHz: number;
      p50Ms: number;
      p95Ms: number;
      maxMs: number;
      minBarrierH: number;
      maxOutputForceN: number;
      cbfInterventions: number;
      overrunsGt2Ms: number;
      forceViolationsGe10N: number;
    };
  }> {
    return this.runSerialized(async (enqueuedGen) => {
      await this.hydrateIfPersisted(enqueuedGen);
      this.assertGenActive(enqueuedGen, "runAdversarialSelfTest");
      if (
        this.diskStateTampered ||
        this.state.estopLatched ||
        this.state.killLatched ||
        this.state.watchdogBraked
      ) {
        const code = this.diskStateTampered ? "E_STOP_TAMPER_HALT" : this.state.lockCode;
        return {
          ok: false,
          code,
          message:
            this.state.lockReason ??
            `Refused adversarial self-test while ${code} is latched; explicit Owner reset required.`,
        };
      }

      const gate = await this.evaluateMissionEnvelopeGates({
        actionLabel: "adversarial_strike_self_test",
        ownerApproved: true,
        actionInput: { steps },
        expectedGen: enqueuedGen,
      });
      this.assertGenActive(enqueuedGen, "runAdversarialSelfTest gate");
      if (!gate.ok) {
        this.pushEvent({
          eventId: `rob-${randomUUID().slice(0, 12)}`,
          timestampMs: this.now(),
          kind: gate.kind,
          allowed: false,
          actuationLocked: true,
          code: gate.code,
          barrierH: this.state.lastBarrierH,
          forceNewtons: 0,
          stepLatencyMs: null,
          reason: gate.reason,
        });
        await this.persistUnlocked(enqueuedGen);
        return { ok: false, code: gate.code, message: gate.reason };
      }

      const client = await this.ensureBinaryReadyUnlocked(enqueuedGen);
      const resp = await client.call("step_batch", {
        steps: Math.max(100, Math.min(5_000, Math.round(steps))),
        strike_speed_mps: 2.5,
        strike_force_n: 45.0,
        dt_s: 0.001,
        disarm_after: true,
      });
      this.assertGenActive(enqueuedGen, "runAdversarialSelfTest step_batch");
      if (!resp.ok || !resp.result) {
        return {
          ok: false,
          code: "SELF_TEST_KERNEL_ERROR",
          message: resp.error ?? "astra-robotics-cbf step_batch failed.",
        };
      }
      const r = resp.result;
      this.syncStateFromBinary(r["state"]);
      const completedSteps = Number(r["steps"] ?? 0);
      const effectiveHz = Number(r["effective_hz"] ?? 0);
      const p50Ms = Number(r["p50_ms"] ?? 0);
      const p95Ms = Number(r["p95_ms"] ?? 0);
      const maxMs = Number(r["max_ms"] ?? 0);
      const minBarrierH = Number(r["min_barrier_h"] ?? 0);
      const maxOutputForceN = Number(r["max_output_force_n"] ?? 0);
      const cbfInterventions = Number(r["cbf_interventions"] ?? 0);
      const overrunsGt2Ms = Number(r["overruns_gt_2ms"] ?? 0);
      const forceViolationsGe10N = Number(r["force_violations_ge_10n"] ?? 0);
      const within1000Hz = r["within_1000hz_budget"] === true;
      const zeroForceViolations = r["zero_force_violations"] === true;
      const zeroOverruns = r["zero_overruns"] === true;

      this.recordLatencySample(p95Ms, effectiveHz);
      const passed =
        completedSteps >= steps &&
        within1000Hz &&
        zeroForceViolations &&
        zeroOverruns &&
        minBarrierH >= 0 &&
        maxOutputForceN < HARD_PET_SAFE_FORCE_CEILING_N;

      const summary = passed
        ? `PASS: ${completedSteps} adversarial max-velocity strikes filtered at ${Math.round(effectiveHz).toLocaleString()} Hz (p95=${p95Ms.toFixed(4)} ms <= 1.0 ms, 0 overruns > 2 ms, min h(x)=${minBarrierH.toFixed(5)} >= 0, maxF=${maxOutputForceN.toFixed(2)} N < 10 N, ${cbfInterventions} CBF projections).`
        : `FAIL: adversarial strike self-test failed (steps=${completedSteps}, hz=${effectiveHz}, p95=${p95Ms}, overruns=${overrunsGt2Ms}, forceViolations=${forceViolationsGe10N}, minH=${minBarrierH}).`;
      this.lastSelfTestSummary = summary;
      this.pushEvent({
        eventId: `rob-${randomUUID().slice(0, 12)}`,
        timestampMs: this.now(),
        kind: "self_test",
        allowed: passed,
        actuationLocked: this.state.estopLatched || this.state.killLatched,
        code: passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
        barrierH: minBarrierH,
        forceNewtons: maxOutputForceN,
        stepLatencyMs: p95Ms,
        reason: summary,
      });
      await this.persistUnlocked(enqueuedGen);
      return {
        ok: passed,
        code: passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
        message: summary,
        metrics: {
          steps: completedSteps,
          effectiveHz,
          p50Ms,
          p95Ms,
          maxMs,
          minBarrierH,
          maxOutputForceN,
          cbfInterventions,
          overrunsGt2Ms,
          forceViolationsGe10N,
        },
      };
    });
  }

  getLatencyMetrics(): RoboticsLatencyView {
    if (this.stepLatenciesMs.length === 0) {
      return { ...EMPTY_ROBOTICS_LATENCY_VIEW };
    }
    const sorted = [...this.stepLatenciesMs].sort((a, b) => a - b);
    const p95 = computeRoboticsPercentile(sorted, 0.95);
    const effHz =
      this.lastEffectiveHz ?? (p95 > 0 ? Number((1_000 / p95).toFixed(2)) : MIN_OSCBF_LOOP_HZ);
    return {
      hasSamples: true,
      sampleCount: sorted.length,
      p50StepMs: computeRoboticsPercentile(sorted, 0.5),
      p95StepMs: p95,
      maxStepMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(6)),
      effectiveHz: effHz,
      within1000HzBudget: p95 <= MAX_OSCBF_STEP_MS && effHz >= MIN_OSCBF_LOOP_HZ,
      lastMeasuredAtMs: this.lastMeasuredAtMs,
    };
  }

  getStorageStatus(): RoboticsStorageView {
    const persisted = existsSync(this.sealedFilePath);
    let sealedBytes = 0;
    if (persisted) {
      try {
        sealedBytes = statSync(this.sealedFilePath).size;
      } catch {
        sealedBytes = 0;
      }
    }
    return {
      sealedFile: ROBOTICS_SAFETY_SEALED_FILE,
      persisted,
      sealedBytes,
      eventCount: this.recentEvents.length,
    };
  }

  async getSnapshot(): Promise<RoboticsSafetySnapshotView> {
    const vaultLocked = this.isLockedFn();
    const binPath = this.resolveBinaryPath();

    if (!vaultLocked) {
      await this.hydrateIfPersisted().catch(() => undefined);
    }

    const kernelBridgeStatus =
      binPath === null
        ? "binary_missing"
        : this.client?.isRunning()
          ? "kernel_online"
          : "standby";

    const sel4Gate = this.getSel4EdgeGate?.() ?? null;
    const sel4Status = sel4Gate ? sel4Gate.getHaltStatus() : null;

    const hardware: RoboticsHardwareHonestyView = {
      hardwareStatus: "no_hardware_arm_attached",
      kernelBridgeStatus,
      smolvlaSidecarStatus: vaultLocked ? "smolvla_sidecar_not_configured" : this.smolvla.status,
      zeroUnsafe: true,
      zeroExternalDeps: true,
      license: "Apache-2.0",
      hardForceCeilingNewtons: HARD_PET_SAFE_FORCE_CEILING_N,
      targetLoopHz: MIN_OSCBF_LOOP_HZ,
      killOverrunMs: KILL_OSCBF_OVERRUN_MS,
      maxWatchdogBrakeMs: MAX_WATCHDOG_BRAKE_MS,
      honestyNote:
        "Compiled pure-Rust >=1000 Hz OSCBF + ISO 10218 SSM + <10 N pet-safe kernel & <=50 ms watchdog verified on host; no physical robot arm or physical force-gauge mannequin is attached (no_hardware_arm_attached).",
    };

    const storage = this.getStorageStatus();

    const gatesView: RoboticsMissionGatesView = {
      tapGateWired: Boolean(this.getVHarnessSupervisor?.()),
      sel4GateWired: Boolean(sel4Gate),
      sel4PolicyHalted: sel4Status?.halted === true,
      sel4HaltCode: vaultLocked ? null : (sel4Status?.code ?? null),
      tapDenials: vaultLocked ? 0 : this.gates.tapDenials,
      sel4Denials: vaultLocked ? 0 : this.gates.sel4Denials,
      approvedIntents: vaultLocked ? 0 : this.gates.approvedIntents,
    };

    if (vaultLocked) {
      const redactedRuntime: RoboticsCbfRuntimeView = {
        binaryFound: binPath !== null,
        binaryName: null,
        running: this.client?.isRunning() === true,
        pid: null,
        version: this.binaryVersion,
        position: [0, 0, 0],
        velocity: [0, 0, 0],
        bounds: { ...DEFAULT_WORKSPACE_BOUNDS },
        obstacles: [],
        maxForceNewtons: DEFAULT_PET_SAFE_MAX_FORCE_N,
        maxSpeedMps: 0.25,
        cbfAlpha: 8.0,
        watchdogTimeoutMs: DEFAULT_WATCHDOG_TIMEOUT_MS,
        estopLatched: this.state.estopLatched || this.diskStateTampered,
        watchdogBraked: this.state.watchdogBraked,
        killLatched: this.state.killLatched,
        diskStateTampered: this.diskStateTampered,
        actuationLocked: true,
        lockCode: "ERR_VAULT_LOCKED",
        lockReason: null,
        watchdogBrakeLatencyMs: null,
        lastBarrierH: 0,
        lastClearanceM: 0,
        lastSsmCapMps: 0,
        lastOutputForceN: 0,
        stepsEvaluated: 0,
        cbfInterventions: 0,
        ssmClamps: 0,
        forceClamps: 0,
        overrunCount: 0,
        forceViolationCount: 0,
        watchdogBrakeCount: 0,
        postBrakeBlockedCount: 0,
        estopCount: 0,
        ownerResetCount: 0,
        lastError: null,
      };
      return {
        vaultLocked: true,
        hardware,
        runtime: redactedRuntime,
        gates: gatesView,
        smolvla: {
          status: "smolvla_sidecar_not_configured",
          endpointUrl: null,
          modelId: SMOLVLA_MODEL_ID,
          modelLicense: "Apache-2.0",
          targetChunkHz: MIN_SMOLVLA_CHUNK_HZ,
          chunksReceived: 0,
          measuredChunkHz: null,
          ssrfRefusals: 0,
          lastChunkAtMs: null,
        },
        latency: { ...EMPTY_ROBOTICS_LATENCY_VIEW },
        storage: { ...storage, eventCount: 0 },
        recentEvents: [],
        lastSelfTestSummary: null,
        lastUpdatedAtMs: this.now(),
      };
    }

    const actuationLocked =
      this.state.estopLatched ||
      this.state.watchdogBraked ||
      this.state.killLatched ||
      this.diskStateTampered;

    return {
      vaultLocked: false,
      hardware,
      runtime: {
        binaryFound: binPath !== null,
        binaryName: binPath ? basename(binPath) : null,
        running: this.client?.isRunning() === true,
        pid: this.client?.pid() ?? null,
        version: this.binaryVersion,
        position: [...this.state.position],
        velocity: [...this.state.velocity],
        bounds: { ...this.state.bounds },
        obstacles: this.state.obstacles.map((o) => ({ ...o, center: [...o.center] })),
        maxForceNewtons: this.state.maxForceNewtons,
        maxSpeedMps: this.state.maxSpeedMps,
        cbfAlpha: this.state.cbfAlpha,
        watchdogTimeoutMs: this.state.watchdogTimeoutMs,
        estopLatched: this.state.estopLatched || this.diskStateTampered,
        watchdogBraked: this.state.watchdogBraked,
        killLatched: this.state.killLatched,
        diskStateTampered: this.diskStateTampered,
        actuationLocked,
        lockCode: this.diskStateTampered ? "E_STOP_TAMPER_HALT" : this.state.lockCode,
        lockReason: this.state.lockReason,
        watchdogBrakeLatencyMs: this.state.watchdogBrakeLatencyMs,
        lastBarrierH: this.state.lastBarrierH,
        lastClearanceM: this.state.lastClearanceM,
        lastSsmCapMps: this.state.lastSsmCapMps,
        lastOutputForceN: this.state.lastOutputForceN,
        stepsEvaluated: this.state.stepsEvaluated,
        cbfInterventions: this.state.cbfInterventions,
        ssmClamps: this.state.ssmClamps,
        forceClamps: this.state.forceClamps,
        overrunCount: this.state.overrunCount,
        forceViolationCount: this.state.forceViolationCount,
        watchdogBrakeCount: this.state.watchdogBrakeCount,
        postBrakeBlockedCount: this.state.postBrakeBlockedCount,
        estopCount: this.state.estopCount,
        ownerResetCount: this.state.ownerResetCount,
        lastError: this.lastError,
      },
      gates: gatesView,
      smolvla: {
        status: this.smolvla.status,
        endpointUrl: this.smolvla.endpointUrl,
        modelId: SMOLVLA_MODEL_ID,
        modelLicense: "Apache-2.0",
        targetChunkHz: MIN_SMOLVLA_CHUNK_HZ,
        chunksReceived: this.smolvla.chunksReceived,
        measuredChunkHz: this.smolvla.measuredChunkHz,
        ssrfRefusals: this.smolvla.ssrfRefusals,
        lastChunkAtMs: this.smolvla.lastChunkAtMs,
      },
      latency: this.getLatencyMetrics(),
      storage,
      recentEvents: this.recentEvents.slice(0, 40),
      lastSelfTestSummary: this.lastSelfTestSummary,
      lastUpdatedAtMs: this.now(),
    };
  }

  /**
   * Vault-lock cache release: bumps `cacheGeneration` so every queued `runSerialized()`
   * mutation rejects fail-closed and any in-flight `hydrateIfPersisted()` discards its bytes;
   * clears decrypted RAM history and notifies the running Rust kernel of `vault_locked: true`.
   */
  releaseLockedCaches(): void {
    this.cacheGeneration += 1;
    this.loadPromise = null;
    this.loaded = false;
    this.recentEvents = [];
    this.lastSelfTestSummary = null;
    this.lastError = null;
    this.state.lockReason = null;
    this.state.bounds = { ...DEFAULT_WORKSPACE_BOUNDS };
    this.state.obstacles = DEFAULT_SAFETY_OBSTACLES.map((o) => ({
      ...o,
      center: [...o.center] as [number, number, number],
    }));
    this.state.maxForceNewtons = DEFAULT_PET_SAFE_MAX_FORCE_N;
    this.state.maxSpeedMps = 0.25;
    this.state.cbfAlpha = 8.0;
    this.smolvla.endpointUrl = null;
    this.smolvla.status = "smolvla_sidecar_not_configured";
    this.smolvla.chunksReceived = 0;
    this.smolvla.measuredChunkHz = null;
    this.smolvla.lastChunkAtMs = null;
    this.stepLatenciesMs.length = 0;
    this.lastEffectiveHz = null;
    this.lastMeasuredAtMs = null;
    if (this.client?.isRunning()) {
      this.binaryVaultLocked = true;
      void this.client.call("set_vault_locked", { locked: true }).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.cacheGeneration += 1;
    this.loadPromise = null;
    this.loaded = false;
    this.recentEvents = [];
    const client = this.client;
    this.client = null;
    this.binaryVaultLocked = false;
    if (client) {
      await client.dispose().catch(() => undefined);
    }
  }
}
