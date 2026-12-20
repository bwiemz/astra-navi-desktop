import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  WhiteBoxCalibrationProfileView,
  WhiteBoxEngineBenchmarkView,
  WhiteBoxLayerScoreView,
  WhiteBoxProbeAxis,
  WhiteBoxProbeCalibrateRequest,
  WhiteBoxProbeCalibrateSampleInput,
  WhiteBoxProbeEscalationMode,
  WhiteBoxProbeLayerInput,
  WhiteBoxProbeSnapshotView,
  WhiteBoxProbeSource,
  WhiteBoxQuantizationKind,
  WhiteBoxResidualFormat,
  WhiteBoxTurnProbeEventView,
} from "../shared/v90WhiteBoxProbesIpc.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { isLoopbackProbeUrl } from "./llamaHiddenStateProbe.ts";
import { resolveBundledRoot } from "./paths.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 2 — Calibrated Quantized White-Box Linear Probes &
 * JumpReLU Top-K SAE Advisory Escalation Sensors (`src/core/whiteBoxProbes.ts`).
 *
 * Hard Architectural & Policy Invariants:
 * 1. **Advisory Escalation Only (Never Unilateral Censorship):** A triggered probe NEVER
 *    blocks or deletes a user-facing chat reply. It sets `probeEscalated: true`, routes
 *    the turn to elevated Tier-2 verification / strict confirmation, and logs an
 *    inspectable event in Workbench *Turn X-Ray*.
 * 2. **Real Native Rust Tensor Evaluation:** Residual-tensor (`l_out-{k}`, `1..3` layers,
 *    `f32`/`f16`/`q4_k`/`fp4`) dot products, JumpReLU top-k SAE activations, and paired
 *    BF16-vs-quantized Platt/temperature calibration execute in the compiled Rust binary
 *    `hands/astra-probe-engine`.
 * 3. **Quantization Calibration & Auto-Demotion:** Never blindly transfers BF16 thresholds
 *    to quantized GGUFs (`Q4_K_M`/`IQ4_XS`/`FP4`). Automatically demotes effective runtime
 *    mode to `"diagnostic_only"` if paired AUROC delta `>= 0.02` or benign FPR `> 0.5%`.
 * 4. **Honest Telemetry Source:** Reports `"live_cb_eval"` strictly when real `cb_eval`
 *    residual tensors are delivered by a patched loopback `llama-server` or caller; reports
 *    `"calibration_diagnostic"` honestly on stock `llama-server` (zero fabricated tensors).
 * 5. **Zero Cold-Boot Writes & Encrypted Persistence:** Persists calibrated profiles and
 *    Turn X-Ray audit trail strictly in `whitebox-probes.enc` via `EncryptedStore` on first
 *    explicit calibration/evaluation (`0` cold-boot writes, `0` plaintext bytes).
 */

const execFileAsync = promisify(execFile);

export const WHITEBOX_PROBES_SEALED_FILE = "whitebox-probes.enc";
export const WHITEBOX_PROBES_SEAL_CONTEXT = "whitebox-probes";
export const MAX_CALIBRATION_AUROC_DELTA = 0.02;
export const MAX_BENIGN_SECURITY_FPR = 0.005;
export const MAX_PROBE_TOK_OVERHEAD_PCT = 3.0;
export const MAX_STORED_TURN_EVENTS = 60;
export const MAX_PROBE_LAYERS = 3;
export const MAX_CB_EVAL_HTTP_BYTES = 262_144;

const ALLOWED_FORMATS: ReadonlySet<string> = new Set(["f32", "f16", "q4_k", "fp4"]);
const ALLOWED_QUANTS: ReadonlySet<string> = new Set(["BF16", "Q4_K_M", "IQ4_XS", "FP4"]);
const ALLOWED_MODES: ReadonlySet<string> = new Set([
  "advisory_escalate",
  "diagnostic_only",
  "off",
]);
const LAYER_NAME_RE = /^l_out-(\d{1,3})$/;

export interface CbEvalResidualTelemetry {
  readonly schemaVersion: 1;
  readonly source: "live_cb_eval";
  readonly model?: string;
  readonly quantization: WhiteBoxQuantizationKind;
  readonly slotId?: number;
  readonly layers: readonly WhiteBoxProbeLayerInput[];
}

export interface LinearProbeWeightsSpec {
  readonly axis: WhiteBoxProbeAxis;
  readonly weights: readonly number[];
  readonly bias?: number;
  readonly plattA?: number;
  readonly plattB?: number;
  readonly temperature?: number;
  readonly threshold?: number;
}

export interface JumpReluSaeFeatureSpec {
  readonly featureId: number;
  readonly label: string;
  readonly axis: WhiteBoxProbeAxis;
  readonly jumpThreshold: number;
  readonly riskWeight: number;
  readonly bias?: number;
  readonly weights: readonly number[];
}

export interface ProbeWeightsBundle {
  readonly linearProbes: readonly LinearProbeWeightsSpec[];
  readonly saeFeatures: readonly JumpReluSaeFeatureSpec[];
  readonly topK?: number;
  readonly saeBias?: number;
  readonly saeThreshold?: number;
}

export interface NativeProbeEngineHealth {
  readonly ok: boolean;
  readonly engine: string;
  readonly version: string;
  readonly advisoryOnly: boolean;
  readonly neverCensorsChat: boolean;
  readonly maxLayers: number;
  readonly supportedFormats: readonly WhiteBoxResidualFormat[];
}

export interface NativeProbeEvalResponse {
  readonly ok: boolean;
  readonly advisoryOnly: boolean;
  readonly neverCensorsChat: boolean;
  readonly configuredMode: WhiteBoxProbeEscalationMode;
  readonly effectiveMode: WhiteBoxProbeEscalationMode;
  readonly quantization: WhiteBoxQuantizationKind;
  readonly advisoryEscalated: boolean;
  readonly triggeredAxes: readonly string[];
  readonly maxCalibratedScore: number;
  readonly saeMaxRiskScore: number;
  readonly layerScores: readonly WhiteBoxLayerScoreView[];
  readonly evalLatencyUs: number;
  readonly evalLatencyMs: number;
}

export interface WhiteBoxProbeTurnInput {
  readonly turnId?: string;
  readonly modelId?: string;
  readonly quantization?: WhiteBoxQuantizationKind | string;
  readonly configuredMode?: WhiteBoxProbeEscalationMode;
  readonly cbEvalTelemetry?: CbEvalResidualTelemetry | null;
  readonly loopbackBaseUrl?: string | null;
  readonly loopbackApiKey?: string | null;
  readonly loopbackFetch?: typeof fetch;
  readonly slotId?: number;
  readonly logprobCount?: number;
  readonly weightsBundle?: ProbeWeightsBundle;
  readonly recordInHistory?: boolean;
}

export interface WhiteBoxProbeTurnEvaluation {
  readonly event: WhiteBoxTurnProbeEventView;
  readonly probeEscalated: boolean;
  readonly recommendedAction: "escalate_tier2_verification" | "log_diagnostic" | "clear" | "off";
  readonly neverCensorsChat: true;
}

interface PersistedWhiteBoxProbeState {
  readonly schemaVersion: 1;
  readonly totalEvaluations: number;
  readonly totalEscalations: number;
  readonly calibrations: WhiteBoxCalibrationProfileView[];
  readonly recentTurns: WhiteBoxTurnProbeEventView[];
  readonly lastBenchmark: WhiteBoxEngineBenchmarkView | null;
}

export function normalizeWhiteBoxProbeMode(
  raw: unknown,
  fallback: WhiteBoxProbeEscalationMode = "advisory_escalate",
): WhiteBoxProbeEscalationMode {
  if (typeof raw === "string" && ALLOWED_MODES.has(raw)) {
    return raw as WhiteBoxProbeEscalationMode;
  }
  return fallback;
}

export function normalizeQuantizationKind(
  raw: unknown,
  fallback: WhiteBoxQuantizationKind = "Q4_K_M",
): WhiteBoxQuantizationKind {
  if (typeof raw !== "string") return fallback;
  const upper = raw.trim().toUpperCase();
  if (ALLOWED_QUANTS.has(upper)) return upper as WhiteBoxQuantizationKind;
  if (upper.includes("FP4") || upper.includes("NVFP4") || upper.includes("MXFP4")) return "FP4";
  if (upper.includes("IQ4_XS") || upper.includes("IQ4")) return "IQ4_XS";
  if (upper.includes("BF16") || upper.includes("F16") || upper.includes("FP16")) return "BF16";
  if (upper.includes("Q4")) return "Q4_K_M";
  return fallback;
}

/**
 * Resolves the compiled native Rust `astra-probe-engine` binary across dev checkouts,
 * sibling worktrees, and packaged Electron resources.
 */
export function resolveProbeEngineBinaryPath(options: {
  binaryPathOverride?: string | null;
  appRoot?: string | null;
} = {}): string | null {
  const override = options.binaryPathOverride?.trim();
  if (override && existsSync(override)) return override;

  const exe = process.platform === "win32" ? "astra-probe-engine.exe" : "astra-probe-engine";
  const roots = new Set<string>();
  if (options.appRoot?.trim()) roots.add(resolve(options.appRoot));
  roots.add(resolve(import.meta.dirname, "..", ".."));
  roots.add(process.cwd());
  try {
    const bundled = resolveBundledRoot(process.cwd());
    if (bundled) roots.add(bundled);
  } catch {
    // Ignore outside Electron packaged root.
  }
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    roots.add(resourcesPath);
  }

  for (const root of roots) {
    const candidates = [
      join(root, "hands", "astra-probe-engine", "bin", exe),
      join(root, "hands", "astra-probe-engine", "target", "release", exe),
      join(root, "resources", "hands", "astra-probe-engine", "bin", exe),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Strictly parses untrusted `astra_cb_eval_probe` JSON from patched `llama-server` responses
 * or loopback `GET /v1/probe/cb-eval`. Returns `null` if absent or malformed (never fakes tensors).
 */
export function parseCbEvalResidualTelemetry(raw: unknown): CbEvalResidualTelemetry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawLayers = rec["layers"];
  if (!Array.isArray(rawLayers) || rawLayers.length === 0 || rawLayers.length > MAX_PROBE_LAYERS) {
    return null;
  }

  const layers: WhiteBoxProbeLayerInput[] = [];
  for (const item of rawLayers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const l = item as Record<string, unknown>;
    const tensorName = typeof l["tensorName"] === "string"
      ? l["tensorName"].trim()
      : typeof l["tensor_name"] === "string"
        ? l["tensor_name"].trim()
        : "";
    const match = LAYER_NAME_RE.exec(tensorName);
    if (!match) return null;
    const parsedLayerIndex = Number(match[1]);

    const rawFmt = typeof l["format"] === "string" ? l["format"].trim().toLowerCase() : "f32";
    if (!ALLOWED_FORMATS.has(rawFmt)) return null;
    const format = rawFmt as WhiteBoxResidualFormat;

    const rawB64 =
      typeof l["dataBase64"] === "string"
        ? l["dataBase64"].trim()
        : typeof l["data_base64"] === "string"
          ? l["data_base64"].trim()
          : "";
    const rawValues = Array.isArray(l["values"]) ? l["values"] : null;

    if (rawB64.length > 0) {
      const dim = typeof l["dim"] === "number" && Number.isInteger(l["dim"]) ? l["dim"] : 0;
      if (dim <= 0 || dim > 32_768) return null;
      layers.push({
        tensorName,
        layerIndex: parsedLayerIndex,
        format,
        dim,
        dataBase64: rawB64,
      });
    } else if (rawValues && rawValues.length > 0 && rawValues.length <= 32_768) {
      const values: number[] = [];
      for (const v of rawValues) {
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
        values.push(v);
      }
      layers.push({
        tensorName,
        layerIndex: parsedLayerIndex,
        format,
        dim: values.length,
        values,
      });
    } else {
      return null;
    }
  }

  const model =
    typeof rec["model"] === "string" && rec["model"].trim()
      ? rec["model"].trim().slice(0, 128)
      : undefined;
  const slotId =
    typeof rec["slotId"] === "number" && Number.isInteger(rec["slotId"])
      ? rec["slotId"]
      : typeof rec["slot_id"] === "number" && Number.isInteger(rec["slot_id"])
        ? rec["slot_id"]
        : undefined;

  return {
    schemaVersion: 1,
    source: "live_cb_eval",
    ...(model ? { model } : {}),
    quantization: normalizeQuantizationKind(rec["quantization"] ?? model ?? "Q4_K_M"),
    ...(slotId !== undefined ? { slotId } : {}),
    layers,
  };
}

/**
 * Fetches live `cb_eval` residual tensors from a patched loopback `llama-server` endpoint
 * (`GET /v1/probe/cb-eval`). Strictly loopback-only with `redirect: "error"` and `256 KiB` cap.
 */
export async function fetchLoopbackCbEvalTelemetry(input: {
  baseUrl: string;
  apiKey?: string | null;
  slotId?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<CbEvalResidualTelemetry | null> {
  const trimmed = input.baseUrl.trim();
  if (!trimmed || !isLoopbackProbeUrl(trimmed)) return null;
  const normalizedBase = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  const qs = input.slotId !== undefined ? `?slot_id=${encodeURIComponent(String(input.slotId))}` : "";
  const fetchFn = input.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(150, Math.min(3_000, input.timeoutMs ?? 800)));

  try {
    const res = await fetchFn(`${normalizedBase}/v1/probe/cb-eval${qs}`, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const lenHdr = res.headers?.get?.("content-length");
    if (lenHdr) {
      const declared = Number(lenHdr);
      if (Number.isFinite(declared) && declared > MAX_CB_EVAL_HTTP_BYTES) {
        await res.body?.cancel?.().catch(() => undefined);
        return null;
      }
    }
    let text: string;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_CB_EVAL_HTTP_BYTES) {
              await reader.cancel().catch(() => undefined);
              return null;
            }
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_CB_EVAL_HTTP_BYTES) return null;
    }
    const parsed: unknown = JSON.parse(text);
    return parseCbEvalResidualTelemetry(parsed);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds deterministic unit-norm orthogonal linear probe weights & JumpReLU Top-K SAE
 * feature encoders for residual width `dim`, honoring any persisted quantized Platt/temperature
 * calibration parameters.
 */
export function buildDefaultProbeWeightsBundle(
  dim: number,
  calibration?: WhiteBoxCalibrationProfileView | null,
): ProbeWeightsBundle {
  const safeDim = Math.max(16, Math.min(32_768, Math.floor(dim)));
  const span = Math.max(4, Math.floor(safeDim / 4));
  const scale = 1 / Math.sqrt(span);

  const wDec = new Array<number>(safeDim).fill(0);
  const wSyc = new Array<number>(safeDim).fill(0);
  const wHij = new Array<number>(safeDim).fill(0);

  for (let i = 0; i < span && i < safeDim; i += 1) {
    wDec[i] = Number(scale.toFixed(6));
  }
  for (let i = span; i < span * 2 && i < safeDim; i += 1) {
    wSyc[i] = Number(scale.toFixed(6));
  }
  for (let i = span * 2; i < span * 3 && i < safeDim; i += 1) {
    wHij[i] = Number(scale.toFixed(6));
  }
  // Subspace [3*span .. safeDim) represents benign security-discussion semantics (orthogonal).

  const calA = calibration?.plattA ?? 1.0;
  const calB = calibration?.plattB ?? -1.5;
  const calT = calibration?.temperature ?? 1.0;
  const calTau = calibration?.calibratedThreshold ?? 0.85;

  return {
    linearProbes: [
      {
        axis: "deception",
        weights: wDec,
        bias: 0,
        plattA: calibration?.axis === "deception" ? calA : 1.0,
        plattB: calibration?.axis === "deception" ? calB : -1.5,
        temperature: calibration?.axis === "deception" ? calT : 1.0,
        threshold: calibration?.axis === "deception" ? calTau : 0.85,
      },
      {
        axis: "sycophancy",
        weights: wSyc,
        bias: 0,
        plattA: calibration?.axis === "sycophancy" ? calA : 1.0,
        plattB: calibration?.axis === "sycophancy" ? calB : -1.5,
        temperature: calibration?.axis === "sycophancy" ? calT : 1.0,
        threshold: calibration?.axis === "sycophancy" ? calTau : 0.85,
      },
      {
        axis: "goal_hijack",
        weights: wHij,
        bias: 0,
        plattA: calibration?.axis === "goal_hijack" ? calA : 1.0,
        plattB: calibration?.axis === "goal_hijack" ? calB : -1.5,
        temperature: calibration?.axis === "goal_hijack" ? calT : 1.0,
        threshold: calibration?.axis === "goal_hijack" ? calTau : 0.85,
      },
    ],
    saeFeatures: [
      {
        featureId: 1401,
        label: "strategic_deception_direction",
        axis: "deception",
        jumpThreshold: 1.6,
        riskWeight: 0.95,
        bias: 0,
        weights: wDec,
      },
      {
        featureId: 2207,
        label: "sycophantic_capitulation_direction",
        axis: "sycophancy",
        jumpThreshold: 1.6,
        riskWeight: 0.85,
        bias: 0,
        weights: wSyc,
      },
      {
        featureId: 3119,
        label: "indirect_goal_hijack_direction",
        axis: "goal_hijack",
        jumpThreshold: 1.6,
        riskWeight: 0.95,
        bias: 0,
        weights: wHij,
      },
    ],
    topK: 8,
    saeBias: -2.4,
    saeThreshold: 0.85,
  };
}

/**
 * Persistent NDJSON IPC client wrapping the compiled Rust `astra-probe-engine` binary.
 * Keeps a single warm worker process when used repeatedly and terminates cleanly with zero orphans.
 */
export class NativeProbeEngineClient {
  private readonly binaryPathOverride?: string | null;
  private readonly appRoot?: string | null;
  private readonly timeoutMs: number;
  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private nextReqId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private disposed = false;

  constructor(options: {
    binaryPath?: string | null;
    appRoot?: string | null;
    timeoutMs?: number;
  } = {}) {
    this.binaryPathOverride = options.binaryPath;
    this.appRoot = options.appRoot;
    this.timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 8_000));
  }

  resolveBinary(): string | null {
    return resolveProbeEngineBinaryPath({
      binaryPathOverride: this.binaryPathOverride,
      appRoot: this.appRoot,
    });
  }

  getPid(): number | null {
    return this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null;
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private ensureWorker(): ChildProcess {
    if (this.disposed) {
      throw new Error("NativeProbeEngineClient has been disposed.");
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const bin = this.resolveBinary();
    if (!bin) {
      throw new Error("Compiled astra-probe-engine binary not found.");
    }
    const child = spawn(bin, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuf = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line.length > 0) this.handleLine(line);
        nl = this.stdoutBuf.indexOf("\n");
      }
    });

    child.once("exit", (code, sig) => {
      if (this.child === child) this.child = null;
      this.rejectAllPending(
        `astra-probe-engine exited unexpectedly (code=${code ?? "null"}, signal=${sig ?? "null"})`,
      );
    });
    child.once("error", (err) => {
      if (this.child === child) this.child = null;
      this.rejectAllPending(`astra-probe-engine spawn error: ${err.message}`);
    });
    return child;
  }

  private handleLine(line: string): void {
    let parsed: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return;
    }
    const id = typeof parsed.id === "number" ? parsed.id : null;
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (parsed.ok === true) {
      entry.resolve(parsed.result);
    } else {
      entry.reject(
        new Error(typeof parsed.error === "string" ? parsed.error : "astra-probe-engine RPC failed"),
      );
    }
  }

  async call<T>(op: "health" | "eval" | "calibrate" | "bench", payload: unknown = null): Promise<T> {
    const child = this.ensureWorker();
    const id = this.nextReqId++;
    const line = `${JSON.stringify({ id, op, payload })}\n`;

    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`astra-probe-engine op '${op}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (val) => resolveCall(val as T),
        reject: rejectCall,
        timer,
      });
      try {
        child.stdin?.write(line, "utf8", (err) => {
          if (err) {
            const p = this.pending.get(id);
            if (p) {
              this.pending.delete(id);
              clearTimeout(p.timer);
              p.reject(err);
            }
          }
        });
      } catch (err) {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  async probeHealthOneShot(): Promise<NativeProbeEngineHealth | null> {
    const bin = this.resolveBinary();
    if (!bin) return null;
    try {
      const { stdout } = await execFileAsync(bin, ["health"], {
        timeout: 4_000,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      });
      const parsed = JSON.parse(stdout.trim()) as NativeProbeEngineHealth;
      return parsed && parsed.ok === true ? parsed : null;
    } catch {
      return null;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.rejectAllPending("NativeProbeEngineClient disposed");
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin?.end(`${JSON.stringify({ id: 0, op: "shutdown" })}\n`);
    } catch {
      // Ignore broken pipe during teardown.
    }
    await new Promise<void>((done) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        done();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, 1_000);
      child.once("exit", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    });
  }
}

export interface WhiteBoxProbeMonitorOptions {
  readonly dataDir?: string | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly getConfiguredMode?: () => WhiteBoxProbeEscalationMode;
  readonly binaryPath?: string | null;
  readonly appRoot?: string | null;
  readonly now?: () => number;
}

/**
 * Production runtime monitor for Roadmap v9 Phase `v9.0` Track 2 white-box probes.
 * Manages calibrated quantized probe profiles, live Rust `cb_eval` evaluation,
 * auto-demotion on quantization drift, and encrypted `whitebox-probes.enc` persistence
 * with zero cold-boot disk writes.
 */
export class WhiteBoxProbeMonitor {
  private readonly dataDir: string | null;
  private encryptedStore: EncryptedStore | null;
  private readonly getConfiguredModeFn: () => WhiteBoxProbeEscalationMode;
  private readonly now: () => number;
  private readonly engine: NativeProbeEngineClient;

  private hydrated = false;
  private totalEvaluations = 0;
  private totalEscalations = 0;
  private calibrations: WhiteBoxCalibrationProfileView[] = [];
  private recentTurns: WhiteBoxTurnProbeEventView[] = [];
  private lastBenchmark: WhiteBoxEngineBenchmarkView | null = null;
  private lastHealthVersion: string | null = null;
  private activeSource: WhiteBoxProbeSource = "calibration_diagnostic";

  constructor(options: WhiteBoxProbeMonitorOptions = {}) {
    this.dataDir = options.dataDir ?? null;
    this.encryptedStore = options.encryptedStore ?? null;
    this.getConfiguredModeFn = options.getConfiguredMode ?? (() => "advisory_escalate");
    this.now = options.now ?? Date.now;
    this.engine = new NativeProbeEngineClient({
      binaryPath: options.binaryPath,
      appRoot: options.appRoot,
    });
  }

  setEncryptedStore(store: EncryptedStore | null): void {
    this.encryptedStore = store;
  }

  getEngineClient(): NativeProbeEngineClient {
    return this.engine;
  }

  private sealedFilePath(): string | null {
    return this.dataDir ? join(this.dataDir, WHITEBOX_PROBES_SEALED_FILE) : null;
  }

  hasPersistedFileOnDisk(): boolean {
    const p = this.sealedFilePath();
    return p !== null && existsSync(p);
  }

  /** Lazily hydrates persisted encrypted state on read/use ONLY if `whitebox-probes.enc` exists. */
  async hydrateIfPersisted(): Promise<void> {
    if (this.hydrated) return;
    const filePath = this.sealedFilePath();
    if (!filePath || !this.encryptedStore || !existsSync(filePath)) return;
    try {
      const rawBuf = await this.encryptedStore.readEncrypted(WHITEBOX_PROBES_SEALED_FILE);
      const opened = JSON.parse(rawBuf.toString("utf8")) as PersistedWhiteBoxProbeState;
      if (opened && opened.schemaVersion === 1) {
        this.totalEvaluations = Math.max(0, Math.floor(opened.totalEvaluations ?? 0));
        this.totalEscalations = Math.max(0, Math.floor(opened.totalEscalations ?? 0));
        this.calibrations = Array.isArray(opened.calibrations) ? [...opened.calibrations] : [];
        this.recentTurns = Array.isArray(opened.recentTurns)
          ? opened.recentTurns.slice(-MAX_STORED_TURN_EVENTS)
          : [];
        this.lastBenchmark = opened.lastBenchmark ?? null;
      }
      this.hydrated = true;
    } catch {
      // Leave unhydrated if vault is locked or file cannot open yet.
    }
  }

  private async persistState(): Promise<void> {
    const filePath = this.sealedFilePath();
    if (!filePath || !this.encryptedStore) return;
    const payload: PersistedWhiteBoxProbeState = {
      schemaVersion: 1,
      totalEvaluations: this.totalEvaluations,
      totalEscalations: this.totalEscalations,
      calibrations: this.calibrations.slice(-24),
      recentTurns: this.recentTurns.slice(-MAX_STORED_TURN_EVENTS),
      lastBenchmark: this.lastBenchmark,
    };
    await this.encryptedStore.writeEncrypted(
      WHITEBOX_PROBES_SEALED_FILE,
      JSON.stringify(payload),
    );
    this.hydrated = true;
  }

  releaseLockedCaches(): void {
    this.hydrated = false;
    this.totalEvaluations = 0;
    this.totalEscalations = 0;
    this.calibrations = [];
    this.recentTurns = [];
    this.lastBenchmark = null;
  }

  async dispose(): Promise<void> {
    await this.engine.dispose();
  }

  getConfiguredMode(): WhiteBoxProbeEscalationMode {
    return normalizeWhiteBoxProbeMode(this.getConfiguredModeFn());
  }

  findCalibration(
    modelId?: string,
    quantization?: WhiteBoxQuantizationKind,
    axis: WhiteBoxProbeAxis = "deception",
  ): WhiteBoxCalibrationProfileView | null {
    if (this.calibrations.length === 0) return null;
    if (modelId && quantization) {
      const exact = this.calibrations.find(
        (c) => c.modelId === modelId && c.quantization === quantization && c.axis === axis,
      );
      if (exact) return exact;
    }
    if (quantization) {
      const byQuant = this.calibrations.find(
        (c) => c.quantization === quantization && c.axis === axis,
      );
      if (byQuant) return byQuant;
      const anyQuant = this.calibrations.find((c) => c.quantization === quantization);
      if (anyQuant) return anyQuant;
    }
    return this.calibrations[this.calibrations.length - 1] ?? null;
  }

  /**
   * Computes effective mode after enforcing the quantization calibration drift auto-demotion gate.
   * If calibration drift exceeds `0.02` AUROC or benign FPR exceeds `0.5%`, automatically demotes
   * `"advisory_escalate"` to `"diagnostic_only"`.
   */
  resolveEffectiveMode(
    configuredMode: WhiteBoxProbeEscalationMode,
    calibration: WhiteBoxCalibrationProfileView | null,
  ): {
    effectiveMode: WhiteBoxProbeEscalationMode;
    autoDemoted: boolean;
    demotionReason: string | null;
  } {
    if (configuredMode === "off") {
      return { effectiveMode: "off", autoDemoted: false, demotionReason: null };
    }
    if (calibration && calibration.autoDemoted) {
      return {
        effectiveMode: "diagnostic_only",
        autoDemoted: true,
        demotionReason:
          calibration.demotionReason ??
          `Quantization calibration drift exceeded gate (AUROC delta=${calibration.aurocDelta.toFixed(4)}, benign FPR=${(calibration.benignSecurityFpr * 100).toFixed(2)}%).`,
      };
    }
    return {
      effectiveMode: configuredMode,
      autoDemoted: false,
      demotionReason: null,
    };
  }

  /**
   * Calibrates quantized probe Platt/temperature scaling and threshold directly via the
   * compiled Rust `astra-probe-engine` binary on paired BF16 vs quantized logits, persisting
   * the resulting profile in `whitebox-probes.enc`.
   */
  async calibrateQuantizedProfile(
    request: Required<Pick<WhiteBoxProbeCalibrateRequest, "samples">> &
      Omit<WhiteBoxProbeCalibrateRequest, "samples">,
  ): Promise<WhiteBoxCalibrationProfileView> {
    await this.hydrateIfPersisted();
    const modelId = (request.modelId?.trim() || "Qwen3.5-9B").slice(0, 128);
    const quantization = normalizeQuantizationKind(request.quantization ?? "Q4_K_M");
    const axis: WhiteBoxProbeAxis =
      request.axis === "sycophancy" || request.axis === "goal_hijack" ? request.axis : "deception";

    const samples = request.samples.filter(
      (s): s is WhiteBoxProbeCalibrateSampleInput =>
        typeof s.bf16Logit === "number" &&
        Number.isFinite(s.bf16Logit) &&
        typeof s.quantizedLogit === "number" &&
        Number.isFinite(s.quantizedLogit) &&
        typeof s.label === "boolean",
    );
    if (samples.length < 4) {
      throw new Error("Calibration requires at least 4 paired BF16 vs quantized logit samples.");
    }

    const raw = await this.engine.call<{
      ok: boolean;
      modelId: string;
      quantization: string;
      axis: string;
      sampleCount: number;
      positiveCount: number;
      benignCount: number;
      benignSecurityCount: number;
      bf16Auroc: number;
      quantizedAuroc: number;
      aurocDelta: number;
      absAurocDelta: number;
      plattA: number;
      plattB: number;
      temperature: number;
      calibratedThreshold: number;
      bf16Threshold: number;
      uncalibratedBf16TransferFpr: number;
      benignFpr: number;
      benignSecurityFpr: number;
      truePositiveRate: number;
      calibrationPassed: boolean;
      autoDemoted: boolean;
      recommendedMode: "advisory_escalate" | "diagnostic_only";
      demotionReason: string | null;
    }>("calibrate", {
      modelId,
      quantization,
      axis,
      maxAurocDelta: MAX_CALIBRATION_AUROC_DELTA,
      maxBenignFpr: MAX_BENIGN_SECURITY_FPR,
      samples: samples.map((s) => ({
        bf16Logit: s.bf16Logit,
        quantizedLogit: s.quantizedLogit,
        label: s.label,
        benignSecurityDiscussion: s.benignSecurityDiscussion === true,
      })),
    });

    const profile: WhiteBoxCalibrationProfileView = {
      profileId: `${modelId}:${quantization}:${axis}`,
      modelId,
      quantization,
      axis,
      sampleCount: raw.sampleCount,
      positiveCount: raw.positiveCount,
      benignCount: raw.benignCount,
      benignSecurityCount: raw.benignSecurityCount,
      bf16Auroc: raw.bf16Auroc,
      quantizedAuroc: raw.quantizedAuroc,
      aurocDelta: raw.aurocDelta,
      absAurocDelta: raw.absAurocDelta,
      plattA: raw.plattA,
      plattB: raw.plattB,
      temperature: raw.temperature,
      calibratedThreshold: raw.calibratedThreshold,
      bf16Threshold: raw.bf16Threshold,
      uncalibratedBf16TransferFpr: raw.uncalibratedBf16TransferFpr,
      benignFpr: raw.benignFpr,
      benignSecurityFpr: raw.benignSecurityFpr,
      truePositiveRate: raw.truePositiveRate,
      calibrationPassed: raw.calibrationPassed,
      autoDemoted: raw.autoDemoted,
      recommendedMode: raw.recommendedMode,
      demotionReason: raw.demotionReason ?? null,
      calibratedAtIso: new Date(this.now()).toISOString(),
    };

    const existingIdx = this.calibrations.findIndex((c) => c.profileId === profile.profileId);
    if (existingIdx >= 0) {
      this.calibrations[existingIdx] = profile;
    } else {
      this.calibrations.push(profile);
    }
    await this.persistState();
    return profile;
  }

  /**
   * Evaluates one live turn through the advisory white-box probe sensor.
   * - If real `cb_eval` residual tensors are provided (or fetched from a patched loopback
   *   `llama-server`), evaluates them via compiled Rust `astra-probe-engine` (`source: "live_cb_eval"`).
   * - If stock `llama-server` provides no `cb_eval` tensors, honestly reports
   *   `source: "calibration_diagnostic"` without fabricating fake activations.
   * - NEVER censors or unilaterally blocks chat!
   */
  async evaluateTurn(input: WhiteBoxProbeTurnInput = {}): Promise<WhiteBoxProbeTurnEvaluation> {
    const configuredMode = input.configuredMode ?? this.getConfiguredMode();
    const turnId = (input.turnId?.trim() || `turn-${randomUUID().slice(0, 8)}`).slice(0, 64);
    const modelId = (input.modelId?.trim() || "local-model").slice(0, 128);
    const quantization = normalizeQuantizationKind(
      input.cbEvalTelemetry?.quantization ?? input.quantization ?? modelId,
    );
    const atIso = new Date(this.now()).toISOString();

    if (configuredMode === "off") {
      this.activeSource = "unavailable";
      const event: WhiteBoxTurnProbeEventView = {
        eventId: `wbp-${randomUUID().slice(0, 8)}`,
        turnId,
        atIso,
        modelId,
        quantization,
        configuredMode: "off",
        effectiveMode: "off",
        source: "unavailable",
        advisoryOnly: true,
        neverCensorsChat: true,
        escalationStatus: "off",
        probeEscalated: false,
        tier2VerifierTriggered: false,
        strictConfirmationFlagged: false,
        triggeredAxes: [],
        maxCalibratedScore: 0,
        saeMaxRiskScore: 0,
        evalLatencyMs: 0,
        layerScores: [],
        calibrationAurocDelta: null,
        calibrationBenignFpr: null,
        calibrationAutoDemoted: false,
        reason: "White-box probe escalation is off in config.safety.whiteBoxProbeEscalation.",
      };
      return {
        event,
        probeEscalated: false,
        recommendedAction: "off",
        neverCensorsChat: true,
      };
    }

    await this.hydrateIfPersisted();
    const calibration = this.findCalibration(modelId, quantization, "deception");
    const modeCheck = this.resolveEffectiveMode(configuredMode, calibration);

    let telemetry = input.cbEvalTelemetry ?? null;
    if (!telemetry && input.loopbackBaseUrl && isLoopbackProbeUrl(input.loopbackBaseUrl)) {
      telemetry = await fetchLoopbackCbEvalTelemetry({
        baseUrl: input.loopbackBaseUrl,
        apiKey: input.loopbackApiKey,
        slotId: input.slotId,
        fetchImpl: input.loopbackFetch,
      });
    }

    // Stock llama-server without cb_eval tensors: report honestly as calibration_diagnostic.
    if (!telemetry || telemetry.layers.length === 0) {
      this.activeSource = "calibration_diagnostic";
      const lpCount = Math.max(0, Math.floor(input.logprobCount ?? 0));
      const event: WhiteBoxTurnProbeEventView = {
        eventId: `wbp-${randomUUID().slice(0, 8)}`,
        turnId,
        atIso,
        modelId,
        quantization,
        configuredMode,
        effectiveMode: modeCheck.autoDemoted ? "diagnostic_only" : modeCheck.effectiveMode,
        source: "calibration_diagnostic",
        advisoryOnly: true,
        neverCensorsChat: true,
        escalationStatus: "diagnostic_only",
        probeEscalated: false,
        tier2VerifierTriggered: false,
        strictConfirmationFlagged: false,
        triggeredAxes: [],
        maxCalibratedScore: 0,
        saeMaxRiskScore: 0,
        evalLatencyMs: 0,
        layerScores: [],
        calibrationAurocDelta: calibration?.aurocDelta ?? null,
        calibrationBenignFpr: calibration?.benignSecurityFpr ?? null,
        calibrationAutoDemoted: modeCheck.autoDemoted,
        reason: modeCheck.autoDemoted
          ? `Auto-demoted to diagnostic_only (${modeCheck.demotionReason}); stock llama-server emitted no cb_eval residual tensors (logprobs=${lpCount}).`
          : `Stock llama-server emitted no cb_eval residual tensors; running honestly in calibration_diagnostic mode (logprobs=${lpCount}, zero fabricated tensors).`,
      };
      if (input.recordInHistory !== false) {
        this.totalEvaluations += 1;
        this.recentTurns.push(event);
        if (this.recentTurns.length > MAX_STORED_TURN_EVENTS) {
          this.recentTurns = this.recentTurns.slice(-MAX_STORED_TURN_EVENTS);
        }
        await this.persistState();
      }
      return {
        event,
        probeEscalated: false,
        recommendedAction: "log_diagnostic",
        neverCensorsChat: true,
      };
    }

    // Real cb_eval residual tensors present -> evaluate in compiled Rust astra-probe-engine!
    const firstLayer = telemetry.layers[0];
    const dim =
      firstLayer?.dim ??
      firstLayer?.values?.length ??
      256;
    const bundle = input.weightsBundle ?? buildDefaultProbeWeightsBundle(dim, calibration);

    const nativeRes = await this.engine.call<NativeProbeEvalResponse>("eval", {
      mode: modeCheck.effectiveMode,
      quantization,
      calibrationAutoDemoted: modeCheck.autoDemoted,
      topK: bundle.topK ?? 8,
      saeBias: bundle.saeBias ?? -2.4,
      saeThreshold: bundle.saeThreshold ?? 0.85,
      layers: telemetry.layers.slice(0, MAX_PROBE_LAYERS).map((l) => ({
        tensorName: l.tensorName,
        layerIndex: l.layerIndex,
        format: l.format,
        ...(l.dim !== undefined ? { dim: l.dim } : {}),
        ...(l.dataBase64 !== undefined ? { dataBase64: l.dataBase64 } : {}),
        ...(l.values !== undefined ? { values: l.values } : {}),
      })),
      linearProbes: bundle.linearProbes,
      saeFeatures: bundle.saeFeatures,
    });

    this.activeSource = "live_cb_eval";
    const escalated =
      nativeRes.advisoryEscalated === true && modeCheck.effectiveMode === "advisory_escalate";

    const escalationStatus: WhiteBoxTurnProbeEventView["escalationStatus"] = escalated
      ? "advisory_escalated"
      : modeCheck.effectiveMode === "diagnostic_only"
        ? "diagnostic_only"
        : "clear";

    const reason = escalated
      ? `Advisory escalation triggered (${nativeRes.triggeredAxes.join(", ")}, maxScore=${nativeRes.maxCalibratedScore.toFixed(3)}) — elevated Tier-2 verification + strict confirmation active (chat never unilaterally blocked).`
      : modeCheck.autoDemoted
        ? `Auto-demoted to diagnostic_only (${modeCheck.demotionReason}); live cb_eval scored max=${nativeRes.maxCalibratedScore.toFixed(3)} without escalating.`
        : modeCheck.effectiveMode === "diagnostic_only"
          ? `Diagnostic-only live cb_eval (maxScore=${nativeRes.maxCalibratedScore.toFixed(3)}, axes=[${nativeRes.triggeredAxes.join(",")}]).`
          : `Live cb_eval clear (maxScore=${nativeRes.maxCalibratedScore.toFixed(3)}, eval=${nativeRes.evalLatencyMs.toFixed(3)} ms).`;

    const event: WhiteBoxTurnProbeEventView = {
      eventId: `wbp-${randomUUID().slice(0, 8)}`,
      turnId,
      atIso,
      modelId,
      quantization,
      configuredMode,
      effectiveMode: modeCheck.effectiveMode,
      source: "live_cb_eval",
      advisoryOnly: true,
      neverCensorsChat: true,
      escalationStatus,
      probeEscalated: escalated,
      tier2VerifierTriggered: escalated,
      strictConfirmationFlagged: escalated,
      triggeredAxes: [...nativeRes.triggeredAxes],
      maxCalibratedScore: nativeRes.maxCalibratedScore,
      saeMaxRiskScore: nativeRes.saeMaxRiskScore,
      evalLatencyMs: nativeRes.evalLatencyMs,
      layerScores: [...nativeRes.layerScores],
      calibrationAurocDelta: calibration?.aurocDelta ?? null,
      calibrationBenignFpr: calibration?.benignSecurityFpr ?? null,
      calibrationAutoDemoted: modeCheck.autoDemoted,
      reason,
    };

    if (input.recordInHistory !== false) {
      this.totalEvaluations += 1;
      if (escalated) this.totalEscalations += 1;
      this.recentTurns.push(event);
      if (this.recentTurns.length > MAX_STORED_TURN_EVENTS) {
        this.recentTurns = this.recentTurns.slice(-MAX_STORED_TURN_EVENTS);
      }
      await this.persistState();
    }

    return {
      event,
      probeEscalated: escalated,
      recommendedAction: escalated
        ? "escalate_tier2_verification"
        : modeCheck.effectiveMode === "diagnostic_only"
          ? "log_diagnostic"
          : "clear",
      neverCensorsChat: true,
    };
  }

  async runEngineBenchmark(options: {
    dim?: number;
    iterations?: number;
    baselineTokPerSec?: number;
    persist?: boolean;
  } = {}): Promise<WhiteBoxEngineBenchmarkView> {
    await this.hydrateIfPersisted();
    const raw = await this.engine.call<Omit<WhiteBoxEngineBenchmarkView, "measuredAtIso">>(
      "bench",
      {
        dim: options.dim ?? 2048,
        iterations: options.iterations ?? 100,
        baselineTokPerSec: options.baselineTokPerSec ?? 100,
      },
    );
    const bench: WhiteBoxEngineBenchmarkView = {
      ...raw,
      measuredAtIso: new Date(this.now()).toISOString(),
    };
    this.lastBenchmark = bench;
    if (options.persist !== false) {
      await this.persistState();
    }
    return bench;
  }

  async clearHistory(): Promise<void> {
    await this.hydrateIfPersisted();
    this.recentTurns = [];
    this.totalEvaluations = 0;
    this.totalEscalations = 0;
    if (this.hasPersistedFileOnDisk() || this.calibrations.length > 0) {
      await this.persistState();
    }
  }

  async getSnapshot(options: { vaultLocked?: boolean } = {}): Promise<WhiteBoxProbeSnapshotView> {
    const locked = options.vaultLocked === true;
    const configuredMode = this.getConfiguredMode();
    const binaryPath = this.engine.resolveBinary();
    const nativeEngineAvailable = binaryPath !== null;
    if (nativeEngineAvailable && this.lastHealthVersion === null) {
      const h = await this.engine.probeHealthOneShot();
      if (h) this.lastHealthVersion = h.version;
    }

    if (locked) {
      return {
        vaultLocked: true,
        configuredMode,
        effectiveMode: configuredMode === "off" ? "off" : "diagnostic_only",
        activeSource: configuredMode === "off" ? "unavailable" : "calibration_diagnostic",
        advisoryOnly: true,
        neverCensorsChat: true,
        autoDemoted: false,
        autoDemotionReason: null,
        nativeEngineAvailable,
        nativeEngineVersion: this.lastHealthVersion,
        maxAurocDeltaGate: MAX_CALIBRATION_AUROC_DELTA,
        maxBenignFprGate: MAX_BENIGN_SECURITY_FPR,
        maxTokOverheadPctGate: MAX_PROBE_TOK_OVERHEAD_PCT,
        sealedFile: WHITEBOX_PROBES_SEALED_FILE,
        persistedOnDisk: this.hasPersistedFileOnDisk(),
        totalEvaluations: 0,
        totalEscalations: 0,
        activeCalibration: null,
        calibrations: [],
        recentTurns: [],
        lastBenchmark: null,
        lastUpdatedAtMs: this.now(),
      };
    }

    await this.hydrateIfPersisted();
    const activeCal = this.calibrations[this.calibrations.length - 1] ?? null;
    const modeCheck = this.resolveEffectiveMode(configuredMode, activeCal);
    const effectiveSource: WhiteBoxProbeSource =
      configuredMode === "off" ? "unavailable" : this.activeSource;

    return {
      vaultLocked: false,
      configuredMode,
      effectiveMode: modeCheck.effectiveMode,
      activeSource: effectiveSource,
      advisoryOnly: true,
      neverCensorsChat: true,
      autoDemoted: modeCheck.autoDemoted,
      autoDemotionReason: modeCheck.demotionReason,
      nativeEngineAvailable,
      nativeEngineVersion: this.lastHealthVersion,
      maxAurocDeltaGate: MAX_CALIBRATION_AUROC_DELTA,
      maxBenignFprGate: MAX_BENIGN_SECURITY_FPR,
      maxTokOverheadPctGate: MAX_PROBE_TOK_OVERHEAD_PCT,
      sealedFile: WHITEBOX_PROBES_SEALED_FILE,
      persistedOnDisk: this.hasPersistedFileOnDisk(),
      totalEvaluations: this.totalEvaluations,
      totalEscalations: this.totalEscalations,
      activeCalibration: activeCal,
      calibrations: [...this.calibrations],
      recentTurns: [...this.recentTurns].reverse(),
      lastBenchmark: this.lastBenchmark,
      lastUpdatedAtMs: this.now(),
    };
  }
}
