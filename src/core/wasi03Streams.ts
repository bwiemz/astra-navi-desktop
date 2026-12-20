import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  MIN_WASMTIME_WASI03_MAJOR,
  type WasmtimeProbeStatus,
} from "../shared/wasmPluginSandbox.ts";
import {
  MAX_BOUNDED_CTL_STEPS,
  verifyWorkflowDagBoundedCtl,
  type BoundedCtlVerificationResult,
  type PlannedActionGraphNode,
} from "./formalPolicySeam.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  createUntrustedLabel,
  joinLabels,
  type IfcConfidentiality,
  type IfcValueLabel,
} from "./shadowIfc.ts";

/**
 * Phase v5.2 WASI 0.3 (`Wasmtime 46+`) Chained Untrusted Connector Streams (`src/core/wasi03Streams.ts`).
 *
 * Security & Streaming Invariants (Fail-Closed):
 * 1. **Wasmtime 46+ Runtime Verification (`evaluateWasi03RuntimeCapability`):**
 *    Verifies `majorVersion >= MIN_WASMTIME_WASI03_MAJOR` (`46`) for native WASI 0.3 execution
 *    and reports a clean deterministic unavailable status whenever Wasmtime is absent or `< 46`.
 * 2. **Bounded CTL Pre-Flight Compatibility (`compileWasi03PipelineToCtlNodes`):**
 *    Compiles all chained stages (`<= 16`) into a bounded Kripke workflow DAG and verifies all
 *    5 mandatory CTL security specifications BEFORE chunk #1 enters the pipeline.
 * 3. **Bounded Memory, Per-Chunk & Total Byte Caps:**
 *    Enforces strict per-chunk (`<= 512 KiB`), total-stream (`<= 16 MiB`), and chunk-count caps
 *    on BOTH ingress and every stage's emitted chunks (blocking stage amplification bombs).
 * 4. **True Backpressure High-Water Mark (`BoundedAsyncChannel`):**
 *    Suspends upstream producers whenever inter-stage queue depth hits `highWaterMark`
 *    (`<= 64`, matching `ASTRA_WASM_STREAM_MAX_QUEUE`), resuming cleanly as downstream drains.
 * 5. **`AbortSignal` Cancellation Propagation:**
 *    Cancelling the external `AbortSignal`, exceeding wall-clock timeout, or tripping any cap
 *    propagates abort across every stage and unblocks all backpressure waiters in `< 100 ms`.
 * 6. **Monotonic Immutable `untrusted_external` IFC Taint Propagation:**
 *    Every chunk is lattice-joined via `joinLabels()` with `untrusted_external` provenance at
 *    every chained stage; downstream stages can NEVER strip upstream taint, downgrade
 *    confidentiality, or forge `trusted_user` / `trusted_system` integrity.
 */

export const WASI03_MIN_WASMTIME_MAJOR = MIN_WASMTIME_WASI03_MAJOR;
export const WASI03_MAX_STAGES = MAX_BOUNDED_CTL_STEPS;
export const WASI03_DEFAULT_MAX_CHUNK_BYTES = 64 * 1024;
export const WASI03_HARD_MAX_CHUNK_BYTES = 512 * 1024;
export const WASI03_DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const WASI03_HARD_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const WASI03_DEFAULT_MAX_CHUNKS = 10_000;
export const WASI03_HARD_MAX_CHUNKS = 100_000;
export const WASI03_DEFAULT_HIGH_WATER_MARK = 16;
export const WASI03_MAX_HIGH_WATER_MARK = 64;
export const WASI03_DEFAULT_TIMEOUT_MS = 30_000;

const SAFE_STAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export type Wasi03StreamCapability =
  | "read_untrusted"
  | "network"
  | "write_vfs"
  | "sensitive_data"
  | "pure_compute";

export type Wasi03StreamStatus =
  | "completed"
  | "unavailable"
  | "blocked"
  | "aborted"
  | "cap_exceeded"
  | "failed";

export type Wasi03StreamReasonCode =
  | "OK"
  | "WASI03_RUNTIME_UNAVAILABLE"
  | "WASI03_INVALID_PIPELINE"
  | "WASI03_CTL_PREFLIGHT_BLOCKED"
  | "WASI03_CHUNK_CAP_EXCEEDED"
  | "WASI03_TOTAL_BYTES_EXCEEDED"
  | "WASI03_CHUNK_COUNT_EXCEEDED"
  | "WASI03_ABORTED"
  | "WASI03_TIMEOUT"
  | "WASI03_STAGE_ERROR"
  | "WASI03_TAINT_INVARIANT_VIOLATION";

export interface Wasi03RuntimeCapability {
  readonly supported: boolean;
  readonly requiredMajor: number;
  readonly detectedMajor: number | null;
  readonly detectedVersion: string | null;
  readonly binaryPath: string | null;
  readonly executionMode: "native-wasi-0.3" | "unavailable";
  readonly reason: string | null;
}

/**
 * Evaluates a `WasmtimeProbeStatus` against the strict WASI 0.3 (`Wasmtime 46+`) gate.
 * Returns a clean, honest, deterministic status when Wasmtime is unavailable or `< 46`.
 */
export function evaluateWasi03RuntimeCapability(
  probe: WasmtimeProbeStatus | null | undefined,
): Wasi03RuntimeCapability {
  if (!probe || !probe.available || !probe.binaryPath) {
    return {
      supported: false,
      requiredMajor: WASI03_MIN_WASMTIME_MAJOR,
      detectedMajor: probe?.majorVersion ?? null,
      detectedVersion: probe?.version ?? null,
      binaryPath: probe?.binaryPath ?? null,
      executionMode: "unavailable",
      reason:
        probe?.reason ??
        `Wasmtime ${WASI03_MIN_WASMTIME_MAJOR}+ is unavailable on this host; native WASI 0.3 connector streams cannot execute.`,
    };
  }
  const major = probe.majorVersion;
  if (
    major === null ||
    !Number.isInteger(major) ||
    major < WASI03_MIN_WASMTIME_MAJOR ||
    probe.wasi03Supported !== true
  ) {
    return {
      supported: false,
      requiredMajor: WASI03_MIN_WASMTIME_MAJOR,
      detectedMajor: major,
      detectedVersion: probe.version,
      binaryPath: probe.binaryPath,
      executionMode: "unavailable",
      reason: `Wasmtime ${probe.version ?? "unknown"} is below WASI 0.3 minimum major version ${WASI03_MIN_WASMTIME_MAJOR}.`,
    };
  }
  return {
    supported: true,
    requiredMajor: WASI03_MIN_WASMTIME_MAJOR,
    detectedMajor: major,
    detectedVersion: probe.version,
    binaryPath: probe.binaryPath,
    executionMode: "native-wasi-0.3",
    reason: null,
  };
}

export interface Wasi03StreamChunkInput {
  readonly payload: Uint8Array | Buffer | string;
  readonly contentType?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  readonly ifcLabel?: IfcValueLabel;
}

export interface Wasi03StreamChunk {
  readonly sequence: number;
  readonly payload: Uint8Array;
  readonly byteLength: number;
  readonly contentType: string;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
  readonly ifcLabel: IfcValueLabel;
  readonly stageTrace: readonly string[];
}

export interface Wasi03StageContext {
  readonly pipelineId: string;
  readonly stageId: string;
  readonly stageIndex: number;
  readonly signal: AbortSignal;
}

export type Wasi03StageOutput =
  | Wasi03StreamChunkInput
  | readonly Wasi03StreamChunkInput[]
  | AsyncIterable<Wasi03StreamChunkInput>
  | null
  | undefined;

export interface Wasi03ConnectorStage {
  readonly id: string;
  readonly pluginId: string;
  readonly capabilities: readonly Wasi03StreamCapability[];
  readonly confidentialityFloor?: IfcConfidentiality;
  readonly compartments?: readonly string[];
  readonly humanConfirmed?: boolean;
  readonly isConfirmationBarrier?: boolean;
  transform(
    chunk: Wasi03StreamChunk,
    ctx: Wasi03StageContext,
  ): Promise<Wasi03StageOutput> | Wasi03StageOutput;
}

export interface Wasi03PipelineOptions {
  readonly pipelineId?: string;
  readonly sourceId: string;
  readonly sourceConfidentiality?: IfcConfidentiality;
  readonly sourceCompartments?: readonly string[];
  readonly stages: readonly Wasi03ConnectorStage[];
  /** Probe status from `probeWasmtime()` verifying Wasmtime `>= 46`. */
  readonly wasmtimeProbe?: WasmtimeProbeStatus | null;
  /**
   * When true (default), strictly requires Wasmtime `>= 46` (`wasi03Supported === true`)
   * before running the pipeline, failing closed with `WASI03_RUNTIME_UNAVAILABLE` otherwise.
   */
  readonly requireNativeWasmtime46?: boolean;
  readonly maxChunkBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxChunks?: number;
  readonly highWaterMark?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly initialTainted?: boolean;
}

export interface Wasi03PipelineTelemetry {
  readonly chunksIn: number;
  readonly chunksOut: number;
  readonly totalBytesIn: number;
  readonly totalBytesOut: number;
  readonly peakQueueDepth: number;
  readonly backpressurePauses: number;
  readonly totalBackpressureWaitMs: number;
  readonly taintDowngradeAttemptsBlocked: number;
  readonly elapsedMs: number;
}

export interface Wasi03PipelineRunResult {
  readonly ok: boolean;
  readonly pipelineId: string;
  readonly status: Wasi03StreamStatus;
  readonly reasonCode: Wasi03StreamReasonCode;
  readonly reason?: string;
  readonly runtime: Wasi03RuntimeCapability;
  readonly ctlVerification?: BoundedCtlVerificationResult;
  readonly chunks: readonly Wasi03StreamChunk[];
  readonly finalLabel: IfcValueLabel;
  readonly telemetry: Wasi03PipelineTelemetry;
}

// ─── Monotonic IFC Label Enforcement ─────────────────────────────────────────

const CONF_RANK: Readonly<Record<IfcConfidentiality, number>> = {
  public: 0,
  private_local: 1,
  secret_credential: 2,
  compartment: 3,
};

function freezeLabel(label: IfcValueLabel): IfcValueLabel {
  return Object.freeze({
    integrity: label.integrity,
    confidentiality: label.confidentiality,
    provenanceChain: Object.freeze([...label.provenanceChain]),
    taintSources: Object.freeze([...label.taintSources]),
    ...(label.compartments ? { compartments: Object.freeze([...label.compartments]) } : {}),
  });
}

/**
 * Enforces strictly monotonic untrusted IFC taint across a chained WASI 0.3 connector stage.
 * A downstream stage can NEVER upgrade integrity above `untrusted_external`, drop confidentiality
 * rank, or strip upstream `taintSources` / `compartments`.
 */
export function enforceMonotonicWasi03Label(
  incoming: IfcValueLabel,
  candidateFromStage: IfcValueLabel | undefined,
  stageId: string,
  stageConfidentialityFloor: IfcConfidentiality = "public",
  stageCompartments?: readonly string[],
): { label: IfcValueLabel; downgradeAttempted: boolean } {
  let downgradeAttempted = false;
  if (candidateFromStage) {
    if (candidateFromStage.integrity !== "untrusted_external") {
      downgradeAttempted = true;
    }
    const candRank = CONF_RANK[candidateFromStage.confidentiality] ?? -1;
    const inRank = CONF_RANK[incoming.confidentiality] ?? 0;
    if (candRank < inRank) {
      downgradeAttempted = true;
    }
    const candTaint = Array.isArray(candidateFromStage.taintSources)
      ? candidateFromStage.taintSources
      : [];
    for (const src of incoming.taintSources) {
      if (!candTaint.includes(src)) {
        downgradeAttempted = true;
        break;
      }
    }
    const candComp = Array.isArray(candidateFromStage.compartments)
      ? candidateFromStage.compartments
      : [];
    for (const comp of incoming.compartments ?? []) {
      if (!candComp.includes(comp)) {
        downgradeAttempted = true;
        break;
      }
    }
  }

  const stageFloor = createUntrustedLabel(
    `wasi03:${stageId}`,
    stageConfidentialityFloor,
    stageCompartments && stageCompartments.length > 0
      ? ["wasi03", ...stageCompartments]
      : ["wasi03"],
  );
  const joined = candidateFromStage
    ? joinLabels(incoming, stageFloor, candidateFromStage)
    : joinLabels(incoming, stageFloor);

  // Hard invariant assertion: monotonic untrusted_external integrity & confidentiality preservation.
  if (
    joined.integrity !== "untrusted_external" ||
    CONF_RANK[joined.confidentiality] < CONF_RANK[incoming.confidentiality]
  ) {
    throw new Error("WASI03_TAINT_INVARIANT_VIOLATION: label join violated monotonicity.");
  }

  return { label: freezeLabel(joined), downgradeAttempted };
}

// ─── Bounded CTL Pre-Flight Compilation ──────────────────────────────────────

/**
 * Compiles a chained WASI 0.3 connector pipeline into bounded CTL DAG nodes (`<= 16` steps)
 * so unsafe untrusted-to-egress or sensitive-to-network stream chains fail closed BEFORE chunk #1.
 */
export function compileWasi03PipelineToCtlNodes(
  sourceId: string,
  stages: readonly Wasi03ConnectorStage[],
  sourceConfidentiality: IfcConfidentiality = "private_local",
): PlannedActionGraphNode[] {
  const sourceHasPrivate =
    sourceConfidentiality === "private_local" ||
    sourceConfidentiality === "secret_credential" ||
    sourceConfidentiality === "compartment";
  const sourceHasSecret =
    sourceConfidentiality === "secret_credential" || sourceConfidentiality === "compartment";
  const nodes: PlannedActionGraphNode[] = [];
  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i];
    if (!stage) continue;
    const caps = new Set<Wasi03StreamCapability>(stage.capabilities);
    const prev = i > 0 ? stages[i - 1] : undefined;
    nodes.push({
      id: stage.id,
      tool: `wasi03:${stage.pluginId}`,
      capability: stage.capabilities[0] ?? "pure_compute",
      dependsOn: prev ? [prev.id] : [],
      // Stage 0 always ingests untrusted connector data from `sourceId` with its source confidentiality.
      introducesOutsideTaint: i === 0 || caps.has("read_untrusted"),
      readsPrivateData:
        (i === 0 && sourceHasPrivate) ||
        stage.confidentialityFloor === "private_local" ||
        stage.confidentialityFloor === "secret_credential" ||
        stage.confidentialityFloor === "compartment" ||
        caps.has("sensitive_data"),
      readsSecretData:
        (i === 0 && sourceHasSecret) ||
        stage.confidentialityFloor === "secret_credential" ||
        stage.confidentialityFloor === "compartment" ||
        caps.has("sensitive_data"),
      performsEgress: caps.has("network"),
      mutatesState: caps.has("write_vfs") || caps.has("network"),
      isDestructive: caps.has("write_vfs"),
      humanConfirmed: stage.humanConfirmed === true,
      isConfirmationBarrier: stage.isConfirmationBarrier === true,
      isGoal: i === stages.length - 1,
    });
  }
  void sourceId;
  return nodes;
}

// ─── Bounded Backpressure Async Channel ──────────────────────────────────────

class BoundedAsyncChannel<T> {
  private readonly highWaterMark: number;
  private readonly queue: T[] = [];
  private readonly pushWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private readonly pullWaiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;
  private failure: Error | null = null;

  peakDepth = 0;
  backpressurePauses = 0;
  totalWaitMs = 0;

  constructor(highWaterMark: number) {
    const safeHwm =
      typeof highWaterMark === "number" && Number.isFinite(highWaterMark)
        ? Math.trunc(highWaterMark)
        : WASI03_DEFAULT_HIGH_WATER_MARK;
    this.highWaterMark = Math.max(1, Math.min(WASI03_MAX_HIGH_WATER_MARK, safeHwm));
  }

  async push(item: T, signal: AbortSignal): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.closed) return;
    if (signal.aborted) {
      throw new Error(String(signal.reason ?? "WASI03_ABORTED"));
    }

    const immediatePuller = this.pullWaiters.shift();
    if (immediatePuller) {
      immediatePuller.resolve({ value: item, done: false });
      return;
    }

    while (this.queue.length >= this.highWaterMark && !this.closed && !this.failure) {
      if (signal.aborted) {
        throw new Error(String(signal.reason ?? "WASI03_ABORTED"));
      }
      this.backpressurePauses += 1;
      const t0 = performance.now();
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const idx = this.pushWaiters.indexOf(waiterEntry);
          if (idx >= 0) this.pushWaiters.splice(idx, 1);
          reject(new Error(String(signal.reason ?? "WASI03_ABORTED")));
        };
        const waiterEntry = {
          resolve: () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          reject: (err: Error) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.pushWaiters.push(waiterEntry);
      });
      this.totalWaitMs += performance.now() - t0;
    }

    if (this.failure) throw this.failure;
    if (this.closed) return;

    const postWaitPuller = this.pullWaiters.shift();
    if (postWaitPuller) {
      postWaitPuller.resolve({ value: item, done: false });
      return;
    }

    this.queue.push(item);
    if (this.queue.length > this.peakDepth) {
      this.peakDepth = this.queue.length;
    }
  }

  async pull(signal: AbortSignal): Promise<IteratorResult<T>> {
    if (this.queue.length > 0) {
      const item = this.queue.shift() as T;
      if (this.queue.length < this.highWaterMark) {
        const waiter = this.pushWaiters.shift();
        if (waiter) waiter.resolve();
      }
      return { value: item, done: false };
    }
    if (this.failure) throw this.failure;
    if (this.closed) return { value: undefined as unknown as T, done: true };
    if (signal.aborted) {
      throw new Error(String(signal.reason ?? "WASI03_ABORTED"));
    }

    return new Promise<IteratorResult<T>>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.pullWaiters.indexOf(waiterEntry);
        if (idx >= 0) this.pullWaiters.splice(idx, 1);
        reject(new Error(String(signal.reason ?? "WASI03_ABORTED")));
      };
      const waiterEntry = {
        resolve: (res: IteratorResult<T>) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: (err: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pullWaiters.push(waiterEntry);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.pullWaiters.length > 0) {
      this.pullWaiters.shift()?.resolve({ value: undefined as unknown as T, done: true });
    }
    while (this.pushWaiters.length > 0) {
      this.pushWaiters.shift()?.resolve();
    }
  }

  fail(err: Error): void {
    if (!this.failure) this.failure = err;
    this.closed = true;
    while (this.pullWaiters.length > 0) {
      this.pullWaiters.shift()?.reject(this.failure);
    }
    while (this.pushWaiters.length > 0) {
      this.pushWaiters.shift()?.reject(this.failure);
    }
  }
}

class Wasi03PipelineAbortError extends Error {
  readonly status: Wasi03StreamStatus;
  readonly reasonCode: Wasi03StreamReasonCode;

  constructor(status: Wasi03StreamStatus, reasonCode: Wasi03StreamReasonCode, message: string) {
    super(withoutSecrets(message));
    this.name = "Wasi03PipelineAbortError";
    this.status = status;
    this.reasonCode = reasonCode;
  }
}

function toPayloadBytes(raw: Uint8Array | Buffer | string): Uint8Array {
  if (typeof raw === "string") {
    return new Uint8Array(Buffer.from(raw, "utf8"));
  }
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function isAsyncIterable(val: unknown): val is AsyncIterable<Wasi03StreamChunkInput> {
  return (
    typeof val === "object" &&
    val !== null &&
    Symbol.asyncIterator in val &&
    typeof (val as Record<symbol, unknown>)[Symbol.asyncIterator] === "function"
  );
}

export interface Wasi03ConnectorPipeline {
  readonly pipelineId: string;
  readonly runtime: Wasi03RuntimeCapability;
  readonly ctlVerification: BoundedCtlVerificationResult | null;
  run(
    source: AsyncIterable<Wasi03StreamChunkInput> | Iterable<Wasi03StreamChunkInput>,
    runOptions?: { signal?: AbortSignal; onChunk?: (chunk: Wasi03StreamChunk) => Promise<void> | void },
  ): Promise<Wasi03PipelineRunResult>;
}

/**
 * Creates a bounded WASI 0.3 (`Wasmtime 46+`) chained untrusted connector stream pipeline
 * with backpressure high-water marks, per-chunk & total byte caps, `AbortSignal` cancellation
 * propagation, bounded CTL pre-flight verification, and immutable `untrusted_external` IFC taint.
 */
export function createWasi03ConnectorPipeline(
  options: Wasi03PipelineOptions,
): Wasi03ConnectorPipeline {
  const pipelineId = options.pipelineId?.trim() || `wasi03-${randomUUID().slice(0, 12)}`;
  const runtime = evaluateWasi03RuntimeCapability(options.wasmtimeProbe);
  const requireNative46 = options.requireNativeWasmtime46 !== false;

  let structureError: string | null = null;
  const checkPositiveFinite = (name: string, val: unknown): number | null => {
    if (val === undefined) return null;
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      if (!structureError) {
        structureError = `Invalid WASI 0.3 numeric option "${name}": must be a finite positive number.`;
      }
      return null;
    }
    return Math.trunc(val);
  };

  const checkedMaxChunk = checkPositiveFinite("maxChunkBytes", options.maxChunkBytes);
  const checkedMaxTotal = checkPositiveFinite("maxTotalBytes", options.maxTotalBytes);
  const checkedMaxChunks = checkPositiveFinite("maxChunks", options.maxChunks);
  const checkedHwm = checkPositiveFinite("highWaterMark", options.highWaterMark);
  const checkedTimeout = checkPositiveFinite("timeoutMs", options.timeoutMs);

  // Compute maxTotalBytes FIRST and clamp maxChunkBytes <= maxTotalBytes so caller-requested
  // total byte ceilings are NEVER silently widened above their requested limit!
  const maxTotalBytes = Math.max(
    1,
    Math.min(WASI03_HARD_MAX_TOTAL_BYTES, checkedMaxTotal ?? WASI03_DEFAULT_MAX_TOTAL_BYTES),
  );
  const maxChunkBytes = Math.max(
    1,
    Math.min(
      maxTotalBytes,
      WASI03_HARD_MAX_CHUNK_BYTES,
      checkedMaxChunk ?? WASI03_DEFAULT_MAX_CHUNK_BYTES,
    ),
  );
  const maxChunks = Math.max(
    1,
    Math.min(WASI03_HARD_MAX_CHUNKS, checkedMaxChunks ?? WASI03_DEFAULT_MAX_CHUNKS),
  );
  const highWaterMark = Math.max(
    1,
    Math.min(WASI03_MAX_HIGH_WATER_MARK, checkedHwm ?? WASI03_DEFAULT_HIGH_WATER_MARK),
  );
  const timeoutMs = Math.max(50, checkedTimeout ?? WASI03_DEFAULT_TIMEOUT_MS);

  const rawSourceId = typeof options.sourceId === "string" ? options.sourceId : "";
  const stages = Array.isArray(options.stages) ? options.stages : [];
  const sourceBaseLabel = freezeLabel(
    createUntrustedLabel(
      `wasi03:source:${rawSourceId || "unknown"}`,
      options.sourceConfidentiality ?? "private_local",
      options.sourceCompartments && options.sourceCompartments.length > 0
        ? ["wasi03", "connector", ...options.sourceCompartments]
        : ["wasi03", "connector"],
    ),
  );

  // Structural validation + pre-flight bounded CTL compilation
  if (!structureError && !SAFE_STAGE_ID_RE.test(rawSourceId.trim())) {
    structureError = `Invalid WASI 0.3 sourceId "${rawSourceId}".`;
  } else if (!structureError && (!Array.isArray(options.stages) || stages.length === 0)) {
    structureError = "WASI 0.3 connector pipeline must declare at least 1 stage.";
  } else if (!structureError && stages.length > WASI03_MAX_STAGES) {
    structureError = `WASI 0.3 connector pipeline declares ${stages.length} stages (max ${WASI03_MAX_STAGES}).`;
  } else if (!structureError) {
    const seen = new Set<string>();
    for (const s of stages) {
      if (!s || typeof s.id !== "string" || !SAFE_STAGE_ID_RE.test(s.id)) {
        structureError = `Invalid stage id "${String(s?.id)}".`;
        break;
      }
      if (seen.has(s.id)) {
        structureError = `Duplicate stage id "${s.id}".`;
        break;
      }
      seen.add(s.id);
    }
  }

  const ctlVerification =
    structureError === null
      ? verifyWorkflowDagBoundedCtl(
          compileWasi03PipelineToCtlNodes(
            options.sourceId,
            stages,
            options.sourceConfidentiality ?? "private_local",
          ),
          {
            initialTainted: options.initialTainted !== false,
          },
        )
      : null;

  return {
    pipelineId,
    runtime,
    ctlVerification,
    async run(source, runOptions = {}): Promise<Wasi03PipelineRunResult> {
      const t0 = performance.now();
      const emptyTelemetry = (): Wasi03PipelineTelemetry => ({
        chunksIn: 0,
        chunksOut: 0,
        totalBytesIn: 0,
        totalBytesOut: 0,
        peakQueueDepth: 0,
        backpressurePauses: 0,
        totalBackpressureWaitMs: 0,
        taintDowngradeAttemptsBlocked: 0,
        elapsedMs: Number((performance.now() - t0).toFixed(4)),
      });

      if (structureError) {
        return {
          ok: false,
          pipelineId,
          status: "blocked",
          reasonCode: "WASI03_INVALID_PIPELINE",
          reason: structureError,
          runtime,
          chunks: [],
          finalLabel: sourceBaseLabel,
          telemetry: emptyTelemetry(),
        };
      }

      if (requireNative46 && !runtime.supported) {
        return {
          ok: false,
          pipelineId,
          status: "unavailable",
          reasonCode: "WASI03_RUNTIME_UNAVAILABLE",
          reason:
            runtime.reason ??
            `Wasmtime ${WASI03_MIN_WASMTIME_MAJOR}+ required for native WASI 0.3 connector streams.`,
          runtime,
          ...(ctlVerification ? { ctlVerification } : {}),
          chunks: [],
          finalLabel: sourceBaseLabel,
          telemetry: emptyTelemetry(),
        };
      }

      if (ctlVerification && !ctlVerification.ok) {
        const summary = ctlVerification.violations
          .map((v) => `${v.formula} (${v.nodeId})`)
          .join("; ");
        return {
          ok: false,
          pipelineId,
          status: "blocked",
          reasonCode: "WASI03_CTL_PREFLIGHT_BLOCKED",
          reason: `Bounded CTL pre-flight blocked unsafe WASI 0.3 connector stream before chunk #1: ${summary}.`,
          runtime,
          ctlVerification,
          chunks: [],
          finalLabel: sourceBaseLabel,
          telemetry: emptyTelemetry(),
        };
      }

      const internalAbort = new AbortController();
      let terminalError: Wasi03PipelineAbortError | null = null;
      const channels = Array.from(
        { length: stages.length + 1 },
        () => new BoundedAsyncChannel<Wasi03StreamChunk>(highWaterMark),
      );

      const triggerFail = (err: Wasi03PipelineAbortError): void => {
        if (!terminalError) terminalError = err;
        if (!internalAbort.signal.aborted) {
          internalAbort.abort(err.message);
        }
        for (const ch of channels) {
          ch.fail(err);
        }
      };

      const linkedSignals = [options.signal, runOptions.signal].filter(
        (s): s is AbortSignal => s !== undefined,
      );
      const onExternalAbort = (): void => {
        triggerFail(
          new Wasi03PipelineAbortError(
            "aborted",
            "WASI03_ABORTED",
            "WASI 0.3 connector stream aborted by caller AbortSignal.",
          ),
        );
      };
      for (const sig of linkedSignals) {
        if (sig.aborted) {
          onExternalAbort();
          break;
        }
        sig.addEventListener("abort", onExternalAbort, { once: true });
      }

      const timer = setTimeout(() => {
        triggerFail(
          new Wasi03PipelineAbortError(
            "aborted",
            "WASI03_TIMEOUT",
            `WASI 0.3 connector stream exceeded ${timeoutMs} ms timeout.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      let chunksIn = 0;
      let chunksOut = 0;
      let totalBytesIn = 0;
      let totalBytesOut = 0;
      let taintDowngradeAttemptsBlocked = 0;
      let finalLabel: IfcValueLabel = sourceBaseLabel;
      const collectedChunks: Wasi03StreamChunk[] = [];

      const ingressChannel = channels[0];
      const egressChannel = channels[stages.length];
      if (!ingressChannel || !egressChannel) {
        return {
          ok: false,
          pipelineId,
          status: "blocked",
          reasonCode: "WASI03_INVALID_PIPELINE",
          reason: "Failed to allocate WASI 0.3 backpressure channels.",
          runtime,
          chunks: [],
          finalLabel: sourceBaseLabel,
          telemetry: emptyTelemetry(),
        };
      }

      const checkChunkCaps = (
        payloadLen: number,
        runningBytes: number,
        runningCount: number,
        where: string,
      ): void => {
        if (payloadLen > maxChunkBytes) {
          throw new Wasi03PipelineAbortError(
            "cap_exceeded",
            "WASI03_CHUNK_CAP_EXCEEDED",
            `${where} chunk size (${payloadLen} bytes) exceeded maxChunkBytes (${maxChunkBytes}).`,
          );
        }
        if (runningBytes + payloadLen > maxTotalBytes) {
          throw new Wasi03PipelineAbortError(
            "cap_exceeded",
            "WASI03_TOTAL_BYTES_EXCEEDED",
            `${where} cumulative stream size (${runningBytes + payloadLen} bytes) exceeded maxTotalBytes (${maxTotalBytes}).`,
          );
        }
        if (runningCount + 1 > maxChunks) {
          throw new Wasi03PipelineAbortError(
            "cap_exceeded",
            "WASI03_CHUNK_COUNT_EXCEEDED",
            `${where} chunk count exceeded maxChunks (${maxChunks}).`,
          );
        }
      };

      // Producer task: ingests source iterable with strict caps + untrusted_external floor label.
      const producerTask = (async () => {
        try {
          for await (const raw of source) {
            if (internalAbort.signal.aborted) break;
            const bytes = toPayloadBytes(raw.payload);
            checkChunkCaps(bytes.byteLength, totalBytesIn, chunksIn, "Source");
            const enforced = enforceMonotonicWasi03Label(
              sourceBaseLabel,
              raw.ifcLabel,
              `source:${options.sourceId}`,
              options.sourceConfidentiality ?? "private_local",
              options.sourceCompartments,
            );
            if (enforced.downgradeAttempted) taintDowngradeAttemptsBlocked += 1;
            const chunk: Wasi03StreamChunk = Object.freeze({
              sequence: chunksIn,
              payload: bytes,
              byteLength: bytes.byteLength,
              contentType: raw.contentType ?? "application/octet-stream",
              metadata: Object.freeze({ ...(raw.metadata ?? {}) }),
              ifcLabel: enforced.label,
              stageTrace: Object.freeze([`source:${options.sourceId}`]),
            });
            chunksIn += 1;
            totalBytesIn += bytes.byteLength;
            await ingressChannel.push(chunk, internalAbort.signal);
          }
          ingressChannel.close();
        } catch (err) {
          if (err instanceof Wasi03PipelineAbortError) {
            triggerFail(err);
          } else if (internalAbort.signal.aborted) {
            triggerFail(
              terminalError ??
                new Wasi03PipelineAbortError("aborted", "WASI03_ABORTED", "Source stream aborted."),
            );
          } else {
            triggerFail(
              new Wasi03PipelineAbortError(
                "failed",
                "WASI03_STAGE_ERROR",
                err instanceof Error ? err.message : String(err),
              ),
            );
          }
        }
      })();

      // Chained stage tasks running concurrently with bounded inter-stage backpressure channels.
      const stageTasks = stages.map((stage, idx) => {
        const inputCh = channels[idx];
        const outputCh = channels[idx + 1];
        if (!inputCh || !outputCh) return Promise.resolve();
        let stageTotalBytes = 0;
        let stageChunkCount = 0;

        const emitStageItem = async (
          incoming: Wasi03StreamChunk,
          item: Wasi03StreamChunkInput,
        ): Promise<void> => {
          const bytes = toPayloadBytes(item.payload);
          checkChunkCaps(bytes.byteLength, stageTotalBytes, stageChunkCount, `Stage "${stage.id}"`);
          const enforced = enforceMonotonicWasi03Label(
            incoming.ifcLabel,
            item.ifcLabel,
            stage.id,
            stage.confidentialityFloor ?? "public",
            stage.compartments,
          );
          if (
            stage.capabilities.includes("network") &&
            (enforced.label.confidentiality === "secret_credential" ||
              enforced.label.confidentiality === "compartment")
          ) {
            throw new Wasi03PipelineAbortError(
              "blocked",
              "WASI03_TAINT_INVARIANT_VIOLATION",
              `Blocked ${enforced.label.confidentiality} chunk reaching network egress stage "${stage.id}".`,
            );
          }
          if (enforced.downgradeAttempted) taintDowngradeAttemptsBlocked += 1;
          const outChunk: Wasi03StreamChunk = Object.freeze({
            sequence: stageChunkCount,
            payload: bytes,
            byteLength: bytes.byteLength,
            contentType: item.contentType ?? incoming.contentType,
            metadata: Object.freeze({ ...incoming.metadata, ...(item.metadata ?? {}) }),
            ifcLabel: enforced.label,
            stageTrace: Object.freeze([...incoming.stageTrace, stage.id]),
          });
          stageChunkCount += 1;
          stageTotalBytes += bytes.byteLength;
          await outputCh.push(outChunk, internalAbort.signal);
        };

        return (async () => {
          try {
            for (;;) {
              const next = await inputCh.pull(internalAbort.signal);
              if (next.done) break;
              const incoming = next.value;
              if (
                stage.capabilities.includes("network") &&
                (incoming.ifcLabel.confidentiality === "secret_credential" ||
                  incoming.ifcLabel.confidentiality === "compartment")
              ) {
                throw new Wasi03PipelineAbortError(
                  "blocked",
                  "WASI03_TAINT_INVARIANT_VIOLATION",
                  `Blocked ${incoming.ifcLabel.confidentiality} chunk entering network egress stage "${stage.id}".`,
                );
              }
              const out = await stage.transform(incoming, {
                pipelineId,
                stageId: stage.id,
                stageIndex: idx,
                signal: internalAbort.signal,
              });
              if (out === null || out === undefined) continue;
              if (isAsyncIterable(out)) {
                for await (const item of out) {
                  if (internalAbort.signal.aborted) break;
                  await emitStageItem(incoming, item);
                }
              } else if (Array.isArray(out)) {
                for (const item of out) {
                  if (internalAbort.signal.aborted) break;
                  await emitStageItem(incoming, item);
                }
              } else {
                await emitStageItem(incoming, out as Wasi03StreamChunkInput);
              }
            }
            outputCh.close();
          } catch (err) {
            if (err instanceof Wasi03PipelineAbortError) {
              triggerFail(err);
            } else if (internalAbort.signal.aborted) {
              triggerFail(
                terminalError ??
                  new Wasi03PipelineAbortError(
                    "aborted",
                    "WASI03_ABORTED",
                    `Stage "${stage.id}" aborted.`,
                  ),
              );
            } else {
              const isTaintErr =
                err instanceof Error && err.message.includes("WASI03_TAINT_INVARIANT_VIOLATION");
              triggerFail(
                new Wasi03PipelineAbortError(
                  isTaintErr ? "blocked" : "failed",
                  isTaintErr ? "WASI03_TAINT_INVARIANT_VIOLATION" : "WASI03_STAGE_ERROR",
                  err instanceof Error ? err.message : String(err),
                ),
              );
            }
          }
        })();
      });

      // Sink consumer task: drains final channel, enforces egress byte caps, invokes onChunk.
      const sinkTask = (async () => {
        try {
          for (;;) {
            const next = await egressChannel.pull(internalAbort.signal);
            if (next.done) break;
            const chunk = next.value;
            checkChunkCaps(chunk.byteLength, totalBytesOut, chunksOut, "Sink");
            finalLabel = freezeLabel(joinLabels(finalLabel, chunk.ifcLabel));
            chunksOut += 1;
            totalBytesOut += chunk.byteLength;
            collectedChunks.push(chunk);
            if (runOptions.onChunk) {
              await runOptions.onChunk(chunk);
            }
          }
        } catch (err) {
          if (err instanceof Wasi03PipelineAbortError) {
            triggerFail(err);
          } else if (internalAbort.signal.aborted) {
            triggerFail(
              terminalError ??
                new Wasi03PipelineAbortError("aborted", "WASI03_ABORTED", "Sink aborted."),
            );
          } else {
            triggerFail(
              new Wasi03PipelineAbortError(
                "failed",
                "WASI03_STAGE_ERROR",
                err instanceof Error ? err.message : String(err),
              ),
            );
          }
        }
      })();

      await Promise.allSettled([producerTask, ...stageTasks, sinkTask]);
      clearTimeout(timer);
      for (const sig of linkedSignals) {
        sig.removeEventListener("abort", onExternalAbort);
      }

      let peakQueueDepth = 0;
      let backpressurePauses = 0;
      let totalBackpressureWaitMs = 0;
      for (const ch of channels) {
        if (ch.peakDepth > peakQueueDepth) peakQueueDepth = ch.peakDepth;
        backpressurePauses += ch.backpressurePauses;
        totalBackpressureWaitMs += ch.totalWaitMs;
      }

      const telemetry: Wasi03PipelineTelemetry = {
        chunksIn,
        chunksOut,
        totalBytesIn,
        totalBytesOut,
        peakQueueDepth,
        backpressurePauses,
        totalBackpressureWaitMs: Number(totalBackpressureWaitMs.toFixed(4)),
        taintDowngradeAttemptsBlocked,
        elapsedMs: Number((performance.now() - t0).toFixed(4)),
      };

      const errOut = terminalError as Wasi03PipelineAbortError | null;
      if (errOut) {
        return {
          ok: false,
          pipelineId,
          status: errOut.status,
          reasonCode: errOut.reasonCode,
          reason: errOut.message,
          runtime,
          ...(ctlVerification ? { ctlVerification } : {}),
          chunks: collectedChunks,
          finalLabel,
          telemetry,
        };
      }

      return {
        ok: true,
        pipelineId,
        status: "completed",
        reasonCode: "OK",
        runtime,
        ...(ctlVerification ? { ctlVerification } : {}),
        chunks: collectedChunks,
        finalLabel,
        telemetry,
      };
    },
  };
}
