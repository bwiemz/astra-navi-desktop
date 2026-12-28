import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type {
  RoboticsObstacleView,
  RoboticsWorkspaceBoundsView,
} from "../shared/v93RoboticsCbfIpc.ts";
import { scrubNativeHelperEnv } from "./platform/nativeSubstrate.ts";

/**
 * Native `astra-robotics-cbf` Process Client, Binary Containment Resolver, Loopback SSRF
 * Validator & Persisted Schema Definitions (`src/core/roboticsCbfClient.ts`).
 */

export const ROBOTICS_SAFETY_SEALED_FILE = "robotics-safety.enc" as const;
export const HARD_PET_SAFE_FORCE_CEILING_N = 10.0 as const;
export const DEFAULT_PET_SAFE_MAX_FORCE_N = 9.5 as const;
export const MAX_CONFIGURABLE_FORCE_N = 9.9 as const;
export const MIN_SMOLVLA_CHUNK_HZ = 20 as const;
export const MIN_OSCBF_LOOP_HZ = 1_000 as const;
export const MAX_OSCBF_STEP_MS = 1.0 as const;
export const KILL_OSCBF_OVERRUN_MS = 2.0 as const;
export const MAX_WATCHDOG_BRAKE_MS = 50 as const;
export const DEFAULT_WATCHDOG_TIMEOUT_MS = 25 as const;
export const SMOLVLA_MODEL_ID = "lerobot/smolvla_base" as const;
export const MAX_ROBOTICS_RETAINED_EVENTS = 120 as const;

// eslint-disable-next-line no-control-regex
const BIN_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const SAFE_KERNEL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
] as const;

export const DEFAULT_WORKSPACE_BOUNDS: RoboticsWorkspaceBoundsView = {
  minX: -0.45,
  maxX: 0.45,
  minY: 0.05,
  maxY: 0.55,
  minZ: 0.02,
  maxZ: 0.5,
};

export const DEFAULT_SAFETY_OBSTACLES: readonly RoboticsObstacleView[] = [
  {
    id: "mannequin_hand",
    kind: "human",
    center: [0.22, 0.3, 0.2],
    radiusM: 0.07,
    safetyMarginM: 0.06,
    safeRadiusM: 0.13,
  },
  {
    id: "domestic_pet",
    kind: "pet",
    center: [-0.2, 0.28, 0.14],
    radiusM: 0.08,
    safetyMarginM: 0.07,
    safeRadiusM: 0.15,
  },
];

export class RoboticsSafetyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RoboticsSafetyError";
    this.code = code;
  }
}

/**
 * Validates that a `SmolVLA` sidecar URL is strictly loopback HTTP (`127.*` via `isIP(host) === 4`,
 * `localhost`, or `[::1]`) with zero credentials — rejecting `127.0.0.1.evil.com`, non-loopback
 * LAN/WAN/metadata IPs (`169.254.169.254`, `8.8.8.8`, `0.0.0.0`, `[::ffff:127.0.0.1]`), and
 * non-HTTP schemes fail-closed.
 */
export function parseStrictLoopbackSmolVlaUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || BIN_CONTROL_CHARS_RE.test(trimmed) || trimmed.length > 256) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const rawHost = parsed.hostname.toLowerCase();
    const host =
      rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    const isIpv4Loopback = isIP(host) === 4 && host.startsWith("127.");
    const isIpv6Loopback = host === "::1";
    const isLocalhost = host === "localhost";
    if (!isIpv4Loopback && !isIpv6Loopback && !isLocalhost) {
      return null;
    }
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function resolveContainedRegularFile(baseDir: string, segs: readonly string[]): string | null {
  try {
    const resolvedBase = resolve(baseDir);
    if (!existsSync(resolvedBase)) return null;
    if (!lstatSync(resolvedBase).isDirectory()) return null;
    let current = resolvedBase;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
        return null;
      }
      current = join(current, seg);
      if (!existsSync(current)) return null;
      const st = lstatSync(current);
      if (st.isSymbolicLink()) return null;
      if (i === segs.length - 1) {
        if (!st.isFile()) return null;
      } else if (!st.isDirectory()) {
        return null;
      }
    }
    const realBase = realpathSync(resolvedBase);
    const realCandidate = realpathSync(current);
    const rel = relative(realBase, realCandidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return current;
  } catch {
    return null;
  }
}

/**
 * Resolves the packaged or workspace-built `astra-robotics-cbf` binary fail-closed,
 * rejecting symlinks, symlinked ancestor directories, and path traversal.
 */
export function resolvePackagedRoboticsCbfBinaryPath(
  repoRoot?: string,
  resourcesPath?: string,
): string | null {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resRoot =
    resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const exe = process.platform === "win32" ? "astra-robotics-cbf.exe" : "astra-robotics-cbf";
  const specs: Array<{ base: string; segs: readonly string[] }> = [];
  if (typeof resRoot === "string" && resRoot.trim().length > 0) {
    const resolvedRes = resolve(resRoot);
    specs.push(
      { base: resolvedRes, segs: ["hands", "astra-robotics-cbf", "bin", exe] },
      { base: resolvedRes, segs: ["hands", "astra-robotics-cbf", exe] },
    );
  }
  specs.push(
    { base: root, segs: ["hands", "astra-robotics-cbf", "bin", exe] },
    { base: root, segs: ["hands", "astra-robotics-cbf", "target", "release", exe] },
    { base: root, segs: ["hands", "astra-robotics-cbf", "target", "debug", exe] },
  );
  for (const spec of specs) {
    const resolved = resolveContainedRegularFile(spec.base, spec.segs);
    if (resolved) return resolved;
  }
  return null;
}

function buildScrubbedKernelEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const scrubbed = scrubNativeHelperEnv(baseEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_KERNEL_ENV_KEYS) {
    const val = scrubbed[key];
    if (typeof val === "string" && !BIN_CONTROL_CHARS_RE.test(val)) {
      out[key] = val;
    }
  }
  return out;
}

export function assertValidRoboticsBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || BIN_CONTROL_CHARS_RE.test(trimmed)) {
    throw new RoboticsSafetyError("INVALID_BINARY_PATH", "Refused invalid astra-robotics-cbf binaryPath.");
  }
  if (!isAbsolute(trimmed)) {
    throw new RoboticsSafetyError("INVALID_BINARY_PATH", "Refused non-absolute astra-robotics-cbf binaryPath.");
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new RoboticsSafetyError(
      "INVALID_BINARY_PATH",
      "Refused astra-robotics-cbf binaryPath containing '..' traversal.",
    );
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RoboticsSafetyError(
      "SYMLINK_BINARY_REFUSED",
      "Refused astra-robotics-cbf binaryPath that is a symlink or non-regular file.",
    );
  }
  return trimmed;
}

export interface CbfRpcResponse {
  readonly id?: unknown;
  readonly ok?: boolean;
  readonly error?: string;
  readonly result?: Record<string, unknown>;
}

/** Persistent NDJSON stdio JSON-RPC client driving compiled `hands/astra-robotics-cbf`. */
export class RoboticsCbfKernelClient {
  private readonly binaryPath: string;
  private readonly watchdogMs: number;
  private readonly brakeLogPath?: string;
  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private readonly waiters: Array<{
    resolve: (v: CbfRpcResponse) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: {
    readonly binaryPath: string;
    readonly watchdogMs?: number;
    readonly brakeLogPath?: string;
  }) {
    this.binaryPath = options.binaryPath;
    this.watchdogMs = Math.max(
      5,
      Math.min(MAX_WATCHDOG_BRAKE_MS, Math.round(options.watchdogMs ?? DEFAULT_WATCHDOG_TIMEOUT_MS)),
    );
    this.brakeLogPath = options.brakeLogPath;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  pid(): number | null {
    return this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null;
  }

  private rejectAllWaiters(err: Error): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  start(): void {
    if (this.child && this.child.exitCode === null) return;
    const safeBinaryPath = assertValidRoboticsBinaryPath(this.binaryPath);
    const args = ["serve", "--watchdog-ms", String(this.watchdogMs)];
    if (this.brakeLogPath) {
      args.push("--brake-log", this.brakeLogPath);
    }
    const child = spawn(safeBinaryPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: buildScrubbedKernelEnv(process.env),
    });
    this.child = child;
    if (!child.stdout || !child.stdin) {
      throw new RoboticsSafetyError(
        "KERNEL_START_FAILED",
        "astra-robotics-cbf started without stdio pipes.",
      );
    }
    child.on("error", (err) => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    child.stdin.on("error", (err) => {
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    this.rl = createInterface({ input: child.stdout });
    this.rl.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      try {
        waiter.resolve(JSON.parse(line) as CbfRpcResponse);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.once("exit", () => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(new Error("astra-robotics-cbf process exited"));
    });
  }

  async call(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<CbfRpcResponse> {
    if (!this.child || this.child.exitCode !== null) {
      this.start();
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || child.killed || child.exitCode !== null || stdin.destroyed || !stdin.writable) {
      throw new RoboticsSafetyError("KERNEL_UNAVAILABLE", "astra-robotics-cbf stdin unavailable");
    }
    const id = this.nextId++;
    return new Promise<CbfRpcResponse>((resolveResp, rejectResp) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectResp(new Error(`astra-robotics-cbf op '${op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onResolve = (v: CbfRpcResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveResp(v);
      };
      const onReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectResp(err);
      };
      this.waiters.push({ resolve: onResolve, reject: onReject });
      try {
        stdin.write(`${JSON.stringify({ id, op, params })}\n`, (writeErr) => {
          if (writeErr) {
            const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
            if (idx >= 0) this.waiters.splice(idx, 1);
            onReject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
          }
        });
      } catch (err) {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        onReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      await this.call("shutdown", {}, 400).catch(() => undefined);
    }
    this.rl?.close();
    this.rl = null;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolveDone) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolveDone();
        }, 1_000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveDone();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolveDone();
        }
      });
    }
  }
}

export const Vec3Schema = lazySchema(() => z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]));

export const BoundsSchema = lazySchema(() => z.object({
  minX: z.number().finite().min(-5).max(5),
  maxX: z.number().finite().min(-5).max(5),
  minY: z.number().finite().min(-5).max(5),
  maxY: z.number().finite().min(-5).max(5),
  minZ: z.number().finite().min(-5).max(5),
  maxZ: z.number().finite().min(-5).max(5),
}));

export const ObstacleSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(["human", "pet", "keepout"]),
  center: Vec3Schema,
  radiusM: z.number().finite().positive().max(2),
  safetyMarginM: z.number().finite().min(0.01).max(1),
  safeRadiusM: z.number().finite().positive().max(3),
}));

export const PersistedEventSchema = lazySchema(() => z.object({
  eventId: z.string().min(1).max(64),
  timestampMs: z.number().finite(),
  kind: z.enum([
    "cbf_step",
    "cbf_intervention",
    "force_clamped",
    "smolvla_chunk",
    "tap_denied",
    "sel4_halted",
    "estop_latched",
    "tamper_halt",
    "watchdog_brake",
    "kill_latched",
    "owner_reset",
    "bounds_updated",
    "self_test",
  ]),
  allowed: z.boolean(),
  actuationLocked: z.boolean(),
  code: z.string().max(64),
  barrierH: z.number().finite().nullable(),
  forceNewtons: z.number().finite().nullable(),
  stepLatencyMs: z.number().finite().nullable(),
  reason: z.string().max(300),
}));

export const PersistedRoboticsStateSchema = lazySchema(() => z.object({
  version: z.literal(1),
  bounds: BoundsSchema,
  obstacles: z.array(ObstacleSchema).max(32),
  maxForceNewtons: z.number().finite().positive().lt(HARD_PET_SAFE_FORCE_CEILING_N),
  maxSpeedMps: z.number().finite().positive().max(0.5),
  cbfAlpha: z.number().finite().positive().max(100),
  watchdogTimeoutMs: z.number().int().min(5).max(MAX_WATCHDOG_BRAKE_MS),
  smolvlaEndpointUrl: z.string().max(256).nullable(),
  estopLatched: z.boolean(),
  killLatched: z.boolean(),
  lockCode: z.string().max(64),
  lockReason: z.string().max(300).nullable(),
  stepsEvaluated: z.number().int().min(0),
  cbfInterventions: z.number().int().min(0),
  forceClamps: z.number().int().min(0),
  tapDenials: z.number().int().min(0),
  sel4Denials: z.number().int().min(0),
  approvedIntents: z.number().int().min(0),
  estopCount: z.number().int().min(0),
  ownerResetCount: z.number().int().min(0),
  recentEvents: z.array(PersistedEventSchema).max(MAX_ROBOTICS_RETAINED_EVENTS),
}));

export type PersistedRoboticsState = z.infer<typeof PersistedRoboticsStateSchema>;

export const SmolVlaActionStepSchema = lazySchema(() => z.object({
  velocity: Vec3Schema,
  forceN: Vec3Schema.optional(),
  dtS: z.number().finite().min(0.0001).max(0.05).optional(),
}));

export const SmolVlaChunkResponseSchema = lazySchema(() => z.object({
  chunkId: z.string().min(1).max(64).optional(),
  actions: z.array(SmolVlaActionStepSchema).min(1).max(256),
}));

export function isFiniteRoboticsVec3(v: unknown): v is readonly [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === "number" &&
    typeof v[1] === "number" &&
    typeof v[2] === "number" &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

export function computeRoboticsPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return Number((sorted[idx] ?? 0).toFixed(6));
}

export const EMPTY_ROBOTICS_LATENCY_VIEW = {
  hasSamples: false,
  sampleCount: 0,
  p50StepMs: null,
  p95StepMs: null,
  maxStepMs: null,
  effectiveHz: null,
  within1000HzBudget: null,
  lastMeasuredAtMs: null,
} as const;

export function asRoboticsVec3(
  raw: unknown,
  fallback: readonly [number, number, number],
): [number, number, number] {
  if (!isFiniteRoboticsVec3(raw)) return [fallback[0], fallback[1], fallback[2]];
  return [raw[0], raw[1], raw[2]];
}
