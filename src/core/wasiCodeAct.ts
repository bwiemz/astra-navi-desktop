import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  checkMonotonicPolicyConfinement,
  type DeclarativePolicyIrInput,
} from "./formalPolicySeam.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import { canonical, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  createTrustedUserLabel,
  createUntrustedLabel,
  joinLabels,
  ShadowIfcTracker,
  type IfcConfidentiality,
  type IfcValueLabel,
} from "./shadowIfc.ts";
import {
  evaluateWasi03RuntimeCapability,
  type Wasi03RuntimeCapability,
} from "./wasi03Streams.ts";
import {
  buildScrubbedProbeEnv,
  locateWasmtime,
  type WasmtimeLocatorResult,
} from "./wasmtimeLocator.ts";
import type { WasmtimeProbeStatus } from "../shared/wasmPluginSandbox.ts";

export function locatorResultToWasmtimeProbeStatus(
  res: WasmtimeLocatorResult | null | undefined,
): WasmtimeProbeStatus | null {
  if (!res) return null;
  return {
    available: res.ok && res.found && Boolean(res.binaryPath),
    binaryPath: res.binaryPath,
    version: res.version,
    majorVersion: res.parsedVersion?.major ?? null,
    wasi02Supported: res.wasi02Supported,
    wasi03Supported: res.wasi03Supported,
    reason: res.reason,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Phase v7.2 Track 2 — Sandboxed WASI-0.3 `CodeAct` Programmatic Tool Calling Runner
 * (`src/core/wasiCodeAct.ts`).
 *
 * Security & Execution Invariants (Zero Mocks, Fail-Closed):
 * 1. **Real WASI-0.3 (`wasmtime 51+`) Component Execution:**
 *    Spawns verified local `wasmtime` (`locateWasmtime()`, requiring major >= 46 / WASI-0.3)
 *    with `-S p3=y -W component-model=y -W component-model-async=y -S inherit-env=n
 *    -S inherit-network=n -S allow-ip-name-lookup=n -S tcp=n -S udp=n -S http=n -S tls=n
 *    -S nn=n -S config=n -S keyvalue=n -W fuel=<budget> -W max-memory-size=<bytes>
 *    -W trap-on-grow-failure=y -W timeout=<ms>ms` and ZERO `--dir` preopens.
 * 2. **Strictly Host-Brokered Typed Stubs:**
 *    - `vfs.read`: workspace-confined regular file read via `openNoFollow` (`<= 64 KiB`, blocks
 *      symlinks, `.git`, `.env*`, private/sensitive paths, `ExclusionPolicy`, `..` escape).
 *    - `vfs.search`: bounded workspace substring search (`<= 64` matches, skips `.git`/`.env*`/symlinks).
 *    - `mcp.call`: host-mediated MCP read-only/policy-checked call (tainted `mcp:<serverId>`).
 *    - `a11y.query`: host-mediated staging-pinned read-only A11y/DOM query.
 *    - `http.loopbackProbe`: strictly loopback `127.0.0.1` / `[::1]` ONLY (rejects non-loopback,
 *      LAN/RFC1918, metadata IPs, credentials, redirects via `redirect: "error"`, reads `<= 64 KiB`).
 * 3. **Value-Level `IfcValueLabel` Provenance & Fail-Closed Sink Blocking:**
 *    Tracks immutable `IfcValueLabel` per stub return value + guest variable/control-flow taint
 *    propagation + host-side independent tainted-value overlap detection. Blocks FAIL-CLOSED
 *    BEFORE ANY host side-effect whenever tainted external/secret data reaches a privileged sink
 *    (`write_vfs`, `network`, `shell_command`).
 * 4. **`< 100 ms` Kill Switch (`killActiveCodeActRuns`):**
 *    Every `wasmtime` child runs in its own detached process group and is terminated synchronously
 *    with `SIGKILL` on abort, leaving `0` orphan processes.
 */

export const CODEACT_DEFAULT_FUEL_BUDGET = 150_000_000;
export const CODEACT_MIN_FUEL_BUDGET = 50_000;
export const CODEACT_MAX_FUEL_BUDGET = 2_000_000_000;
export const CODEACT_DEFAULT_MEMORY_MB = 32;
export const CODEACT_MIN_MEMORY_MB = 4;
export const CODEACT_MAX_MEMORY_MB = 256;
export const CODEACT_DEFAULT_TIMEOUT_MS = 10_000;
export const CODEACT_MAX_TIMEOUT_MS = 60_000;
export const CODEACT_MAX_SCRIPT_BYTES = 64 * 1024;
export const CODEACT_MAX_HOSTCALLS = 64;
export const CODEACT_MAX_VFS_READ_BYTES = 64 * 1024;
export const CODEACT_MAX_LOOPBACK_PROBE_BYTES = 64 * 1024;
export const CODEACT_MAX_SEARCH_MATCHES = 64;

export const CODEACT_ALLOWED_STUBS = [
  "vfs.read",
  "vfs.search",
  "mcp.call",
  "a11y.query",
  "http.loopbackProbe",
] as const;
export type CodeActAllowedStub = (typeof CODEACT_ALLOWED_STUBS)[number];

export const CODEACT_PRIVILEGED_SINKS = ["write_vfs", "network", "shell_command"] as const;
export type CodeActPrivilegedSink = (typeof CODEACT_PRIVILEGED_SINKS)[number];

const PRIVILEGED_SINK_MAP: Readonly<Record<string, CodeActPrivilegedSink>> = Object.freeze({
  "vfs.write": "write_vfs",
  write_vfs: "write_vfs",
  "http.fetch": "network",
  "network.fetch": "network",
  network: "network",
  "shell.exec": "shell_command",
  shell_command: "shell_command",
});

const SKIP_SEARCH_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "target",
  ".next",
  "__pycache__",
]);

export interface CodeActIfcAuditEntry {
  readonly callId: number;
  readonly stub: string;
  readonly sinkClass: CodeActPrivilegedSink | "read_stub";
  readonly decision: "allowed" | "blocked";
  readonly code: string;
  readonly reason: string;
  readonly effectiveLabel: IfcValueLabel;
  readonly argTaintIds: readonly string[];
  readonly controlFlowTaintIds: readonly string[];
  readonly sideEffectExecuted: boolean;
  readonly durationMs: number;
  readonly timestampMs: number;
}

export type CodeActRunStatus =
  | "completed"
  | "blocked"
  | "fuel_exhausted"
  | "memory_exceeded"
  | "timeout"
  | "aborted"
  | "unavailable"
  | "failed";

export interface WasiCodeActRunResult {
  readonly ok: boolean;
  readonly runId: string;
  readonly status: CodeActRunStatus;
  readonly reasonCode: string;
  readonly error?: string;
  readonly result: unknown;
  readonly resultLabel: IfcValueLabel;
  readonly runtime: Wasi03RuntimeCapability;
  readonly wasmGuestPath: string;
  readonly wasmGuestSha256: string;
  readonly fuelBudget: number;
  readonly memoryBytesCap: number;
  readonly opsExecuted: number;
  readonly hostcallsMade: number;
  readonly ifcBlockedCount: number;
  readonly auditLog: readonly CodeActIfcAuditEntry[];
  readonly elapsedMs: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface WasiCodeActStubHandlers {
  readonly mcpCall?: (req: {
    readonly serverId: string;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly signal: AbortSignal;
  }) => Promise<{
    readonly output: unknown;
    readonly confidentiality?: IfcConfidentiality;
    readonly compartments?: readonly string[];
  }>;
  readonly a11yQuery?: (req: {
    readonly windowPid?: number;
    readonly origin?: string;
    readonly role?: string;
    readonly nameContains?: string;
    readonly signal: AbortSignal;
  }) => Promise<unknown>;
  /**
   * Optional privileged sink callbacks (NEVER invoked when IFC blocks or `allowPrivilegedSinks !== true`!).
   * Used in tests/clean-trusted workflows to verify zero side-effects when tainted.
   */
  readonly privilegedSinks?: {
    readonly write_vfs?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    readonly network?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    readonly shell_command?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
  };
}

export interface WasiCodeActRunOptions {
  readonly runId?: string;
  readonly script: string;
  readonly params?: Record<string, unknown>;
  readonly workspaceDir: string;
  readonly policyContext?: PolicyContext;
  readonly exclusionPolicy?: ExclusionPolicy;
  readonly parentPolicy?: DeclarativePolicyIrInput;
  readonly childPolicy?: DeclarativePolicyIrInput;
  readonly allowedStubs?: readonly CodeActAllowedStub[];
  readonly allowedLoopbackOrigins?: readonly string[];
  readonly pinnedWindowPid?: number;
  readonly allowPrivilegedSinks?: boolean;
  readonly fuelBudget?: number;
  readonly memoryMb?: number;
  readonly timeoutMs?: number;
  readonly maxHostcalls?: number;
  readonly wasmtimeBinaryPath?: string;
  readonly wasmGuestPath?: string;
  readonly stubs?: WasiCodeActStubHandlers;
  readonly signal?: AbortSignal;
  readonly onProcessSpawn?: (child: ChildProcess, detached: boolean) => () => void;
}

// ─── Active WASI CodeAct Process Registry (`< 100 ms` Kill Switch) ───────────

interface ActiveCodeActProcess {
  readonly runId: string;
  readonly child: ChildProcess;
  readonly detached: boolean;
  readonly abort: (reason: string) => void;
}

const activeCodeActRuns = new Map<string, ActiveCodeActProcess>();

function killChildProcessGroupSync(child: ChildProcess, detached: boolean): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    if (detached && process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Fallback to direct kill.
      }
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

/**
 * Synchronously kills EVERY active WASI-0.3 `CodeAct` `wasmtime` child process in `< 100 ms`
 * with `SIGKILL`, leaving `0` orphan processes.
 */
export function killActiveCodeActRuns(reason = "aborted"): {
  readonly killedCount: number;
  readonly killedPids: readonly number[];
  readonly elapsedMs: number;
} {
  const start = performance.now();
  const killedPids: number[] = [];
  for (const entry of [...activeCodeActRuns.values()]) {
    const pid = entry.child.pid;
    if (typeof pid === "number" && pid > 0) {
      killedPids.push(pid);
    }
    try {
      entry.abort(reason);
    } catch {
      // ignore
    }
    killChildProcessGroupSync(entry.child, entry.detached);
    activeCodeActRuns.delete(entry.runId);
  }
  return {
    killedCount: killedPids.length,
    killedPids,
    elapsedMs: Math.max(0, Number((performance.now() - start).toFixed(2))),
  };
}

export function getActiveCodeActRunCount(): number {
  return activeCodeActRuns.size;
}

// ─── Default Compiled WASI Guest Resolution ──────────────────────────────────

const DEFAULT_CODEACT_WASM_CANDIDATES = (): string[] => {
  const here = fileURLToPath(import.meta.url);
  return [
    resolve(here, "../../../hands/astra-wasm-host/codeact-guest/codeact_runtime.wasm"),
    resolve(process.cwd(), "hands/astra-wasm-host/codeact-guest/codeact_runtime.wasm"),
  ];
};

export function resolveCodeActGuestWasmPath(explicitPath?: string): string | null {
  const candidates = explicitPath?.trim()
    ? [resolve(explicitPath.trim())]
    : DEFAULT_CODEACT_WASM_CANDIDATES();
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

// ─── Strict Loopback-Only Probe (`127.0.0.1` / `[::1]` ONLY, `redirect: "error"`) ─

export function validateStrictLoopbackProbeUrl(
  rawUrl: string,
  allowedLoopbackOrigins?: readonly string[],
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "Loopback probe URL is empty." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Malformed URL "${trimmed}".` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Refused non-HTTP(S) scheme "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Refused embedded URL credentials in loopbackProbe." };
  }
  const host = parsed.hostname.toLowerCase();
  // Strictly literal IPv4 127.0.0.1 or IPv6 [::1] only — zero DNS resolution or LAN/metadata SSRF!
  if (host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
    return {
      ok: false,
      reason: `Refused non-loopback host "${host}" in http.loopbackProbe: strictly 127.0.0.1 or [::1] only.`,
    };
  }
  if (allowedLoopbackOrigins && allowedLoopbackOrigins.length > 0) {
    const allowedSet = new Set(
      allowedLoopbackOrigins.map((o) => {
        try {
          return new URL(o).origin;
        } catch {
          return o.trim();
        }
      }),
    );
    if (!allowedSet.has(parsed.origin)) {
      return {
        ok: false,
        reason: `Refused loopback origin "${parsed.origin}": outside allowedLoopbackOrigins.`,
      };
    }
  }
  return { ok: true, url: parsed };
}

async function runStrictLoopbackProbe(
  args: Record<string, unknown>,
  allowedLoopbackOrigins: readonly string[] | undefined,
  signal: AbortSignal,
): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly origin: string;
  readonly body: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}> {
  const rawUrl = typeof args["url"] === "string" ? args["url"] : "";
  const check = validateStrictLoopbackProbeUrl(rawUrl, allowedLoopbackOrigins);
  if (!check.ok) {
    throw new Error(check.reason);
  }
  const method = args["method"] === "HEAD" ? "HEAD" : "GET";
  const maxBytes = Math.max(
    128,
    Math.min(
      CODEACT_MAX_LOOPBACK_PROBE_BYTES,
      typeof args["maxBytes"] === "number" && Number.isFinite(args["maxBytes"])
        ? Math.trunc(args["maxBytes"])
        : CODEACT_MAX_LOOPBACK_PROBE_BYTES,
    ),
  );

  const res = await fetch(check.url.toString(), {
    method,
    redirect: "error",
    signal,
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  if (res.body && method !== "HEAD") {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          total = maxBytes;
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    origin: check.url.origin,
    body: withoutSecrets(Buffer.concat(chunks).toString("utf8")),
    byteLength: total,
    truncated,
  };
}

// ─── Safe Workspace-Confined VFS Read & Search Helpers ───────────────────────

function isVfsPathBlocked(
  targetPath: string,
  policy: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): string | null {
  if (!targetPath || targetPath.includes("\0")) return "Empty or NUL path.";
  if (isNetworkPath(targetPath) || isNetworkPath(targetPath, "win32")) {
    return "Network/UNC paths are forbidden in CodeAct VFS.";
  }
  if (exclusionPolicy?.isExcluded({ path: targetPath })) {
    return "Path excluded by ExclusionPolicy.";
  }
  if (isSensitivePath(targetPath) || isPrivatePath(targetPath, policy)) {
    return "Private or sensitive path refused in CodeAct VFS.";
  }
  if (/(?:^|[\\/])\.env(?:\.|$)/i.test(targetPath)) {
    return "Environment secret files (.env*) are refused in CodeAct VFS.";
  }
  if (/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(targetPath)) {
    return "Git internal paths (.git) are refused in CodeAct VFS.";
  }
  return null;
}

async function resolveSafeCodeActVfsPath(
  rawPath: string,
  workspaceDir: string,
  policy: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): Promise<string> {
  const cleanRoot = await canonical(resolve(workspaceDir));
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("vfs.read requires a non-empty relative workspace path.");
  }
  if (isNetworkPath(trimmed) || isNetworkPath(trimmed, "win32")) {
    throw new Error("Network/UNC paths are forbidden in CodeAct vfs.read.");
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cleanRoot, trimmed);
  const preBlock = isVfsPathBlocked(candidate, policy, exclusionPolicy);
  if (preBlock) throw new Error(preBlock);

  const info = await lstat(candidate).catch(() => null);
  if (!info) throw new Error(`File not found: ${trimmed}`);
  if (info.isSymbolicLink()) throw new Error("Symlinks are refused in CodeAct vfs.read.");
  if (!info.isFile()) throw new Error(`Target "${trimmed}" is not a regular file.`);

  const real = await realpath(candidate);
  const postBlock = isVfsPathBlocked(real, policy, exclusionPolicy);
  if (postBlock) throw new Error(postBlock);

  const rel = relative(cleanRoot, real);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path "${trimmed}" escapes CodeAct workspace root.`);
  }
  return real;
}

async function runCodeActVfsRead(
  args: Record<string, unknown>,
  workspaceDir: string,
  policy: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): Promise<{ readonly path: string; readonly content: string; readonly bytes: number; readonly truncated: boolean }> {
  const rawPath = typeof args["path"] === "string" ? args["path"] : "";
  const abs = await resolveSafeCodeActVfsPath(rawPath, workspaceDir, policy, exclusionPolicy);
  const maxBytes = Math.max(
    128,
    Math.min(
      CODEACT_MAX_VFS_READ_BYTES,
      typeof args["maxBytes"] === "number" && Number.isFinite(args["maxBytes"])
        ? Math.trunc(args["maxBytes"])
        : CODEACT_MAX_VFS_READ_BYTES,
    ),
  );
  const handle = await openNoFollow(abs, fsConstants.O_RDONLY);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("Target is not a regular file.");
    const toRead = Math.min(maxBytes, Math.max(0, st.size));
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    const text = withoutSecrets(buf.subarray(0, bytesRead).toString("utf8"));
    return {
      path: relative(await canonical(resolve(workspaceDir)), abs).replaceAll("\\", "/"),
      content: text,
      bytes: bytesRead,
      truncated: st.size > toRead,
    };
  } finally {
    await handle.close();
  }
}

async function runCodeActVfsSearch(
  args: Record<string, unknown>,
  workspaceDir: string,
  policy: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
  signal: AbortSignal,
): Promise<{ readonly query: string; readonly matches: readonly { readonly path: string; readonly line: number; readonly text: string }[] }> {
  const query = typeof args["query"] === "string" ? args["query"].trim() : "";
  if (!query) throw new Error("vfs.search requires a non-empty query string.");
  const maxMatches = Math.max(
    1,
    Math.min(
      CODEACT_MAX_SEARCH_MATCHES,
      typeof args["maxMatches"] === "number" && Number.isFinite(args["maxMatches"])
        ? Math.trunc(args["maxMatches"])
        : 24,
    ),
  );
  const pathPrefix = typeof args["prefix"] === "string" ? args["prefix"].trim().replaceAll("\\", "/") : "";
  const needleLower = query.toLowerCase();
  const rootReal = await canonical(resolve(workspaceDir));
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];

  while (stack.length > 0 && matches.length < maxMatches) {
    if (signal.aborted) break;
    const cur = stack.pop();
    if (!cur) break;
    const entries = await readdir(cur.dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (matches.length >= maxMatches || signal.aborted) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && SKIP_SEARCH_DIRS.has(entry.name)) continue;
      const full = join(cur.dir, entry.name);
      if (isVfsPathBlocked(full, policy, exclusionPolicy)) continue;
      if (entry.isDirectory()) {
        if (cur.depth < 6) stack.push({ dir: full, depth: cur.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(rootReal, full).replaceAll("\\", "/");
      if (pathPrefix && !rel.startsWith(pathPrefix)) continue;

      try {
        const handle = await openNoFollow(full, fsConstants.O_RDONLY);
        try {
          const st = await handle.stat();
          if (!st.isFile() || st.size > 128 * 1024) continue;
          const buf = Buffer.alloc(st.size);
          const { bytesRead } = await handle.read(buf, 0, st.size, 0);
          const text = buf.subarray(0, bytesRead).toString("utf8");
          const lines = text.split("\n");
          for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
            const line = lines[i] ?? "";
            if (line.toLowerCase().includes(needleLower)) {
              matches.push({
                path: rel,
                line: i + 1,
                text: withoutSecrets(line.trim()).slice(0, 220),
              });
            }
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Skip unreadable files cleanly.
      }
    }
  }
  return { query, matches };
}

// ─── Value-Level IFC Provenance Helpers ──────────────────────────────────────

function extractStringSnippets(val: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || out.size >= 128) return;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.length >= 6) {
      out.add(trimmed.slice(0, 128));
      // Also capture significant tokens (e.g. secret canaries) inside multiline outputs.
      for (const tok of trimmed.split(/[\s,;"'()[\]{}]+/)) {
        if (tok.length >= 10 && out.size < 128) {
          out.add(tok.slice(0, 96));
        }
      }
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val.slice(0, 32)) extractStringSnippets(item, out, depth + 1);
    return;
  }
  if (val && typeof val === "object") {
    for (const v of Object.values(val as Record<string, unknown>).slice(0, 32)) {
      extractStringSnippets(v, out, depth + 1);
    }
  }
}

function collectArgStrings(val: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length >= 128) return;
  if (typeof val === "string") {
    if (val.length > 0) out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val.slice(0, 32)) collectArgStrings(item, out, depth + 1);
    return;
  }
  if (val && typeof val === "object") {
    for (const v of Object.values(val as Record<string, unknown>).slice(0, 32)) {
      collectArgStrings(v, out, depth + 1);
    }
  }
}

function isTaintedForSink(label: IfcValueLabel, sink: CodeActPrivilegedSink): boolean {
  if (label.integrity === "untrusted_external") return true;
  if (label.confidentiality === "secret_credential" || label.confidentiality === "compartment") {
    return true;
  }
  if (sink === "network" && label.confidentiality === "private_local") {
    return true;
  }
  return false;
}

// ─── Main WASI-0.3 CodeAct Execution Engine ──────────────────────────────────

/**
 * Stateful runner wrapping `executeWasiCodeAct` with a bounded live history buffer for the
 * Workbench *Sub-Worker & CoW Diff* WASI `CodeAct` fuel & IFC audit log.
 */
export class WasiCodeActRunner {
  private readonly history: WasiCodeActRunResult[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 32) {
    this.maxHistory = Math.max(4, Math.min(128, maxHistory));
  }

  async run(options: WasiCodeActRunOptions): Promise<WasiCodeActRunResult> {
    const res = await executeWasiCodeAct(options);
    this.history.unshift(res);
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
    return res;
  }

  listRuns(limit = 16): readonly WasiCodeActRunResult[] {
    return this.history.slice(0, Math.max(1, limit));
  }

  killAll(reason = "aborted"): ReturnType<typeof killActiveCodeActRuns> {
    return killActiveCodeActRuns(reason);
  }
}

/**
 * Executes a deterministic, zero-network, fuel-and-memory-metered WASI-0.3 `CodeAct` script
 * using real `wasmtime 51+` and compiled `codeact_runtime.wasm` (`wasm32-wasip2`), enforcing
 * monotonic policy confinement and fail-closed value-level `IfcValueLabel` tracking.
 */
export async function executeWasiCodeAct(
  options: WasiCodeActRunOptions,
): Promise<WasiCodeActRunResult> {
  const startedMs = performance.now();
  const startedAt = new Date().toISOString();
  const runId = options.runId?.trim() || `ca-${randomBytes(5).toString("hex")}`;
  const cleanLabel = createTrustedUserLabel(`codeact:${runId}`);

  const fuelBudget = Math.max(
    CODEACT_MIN_FUEL_BUDGET,
    Math.min(
      CODEACT_MAX_FUEL_BUDGET,
      Math.trunc(options.fuelBudget ?? CODEACT_DEFAULT_FUEL_BUDGET),
    ),
  );
  const memoryMb = Math.max(
    CODEACT_MIN_MEMORY_MB,
    Math.min(CODEACT_MAX_MEMORY_MB, Math.trunc(options.memoryMb ?? CODEACT_DEFAULT_MEMORY_MB)),
  );
  const memoryBytesCap = memoryMb * 1024 * 1024;
  const timeoutMs = Math.max(
    100,
    Math.min(CODEACT_MAX_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? CODEACT_DEFAULT_TIMEOUT_MS)),
  );
  const maxHostcalls = Math.max(
    1,
    Math.min(CODEACT_MAX_HOSTCALLS, Math.trunc(options.maxHostcalls ?? CODEACT_MAX_HOSTCALLS)),
  );

  // 1. Validate script bounds.
  if (
    typeof options.script !== "string" ||
    !options.script.trim() ||
    Buffer.byteLength(options.script, "utf8") > CODEACT_MAX_SCRIPT_BYTES
  ) {
    return {
      ok: false,
      runId,
      status: "failed",
      reasonCode: "INVALID_SCRIPT",
      error: `CodeAct script must be non-empty and <= ${CODEACT_MAX_SCRIPT_BYTES} bytes.`,
      result: null,
      resultLabel: cleanLabel,
      runtime: evaluateWasi03RuntimeCapability(null),
      wasmGuestPath: "",
      wasmGuestSha256: "",
      fuelBudget,
      memoryBytesCap,
      opsExecuted: 0,
      hostcallsMade: 0,
      ifcBlockedCount: 0,
      auditLog: [],
      elapsedMs: Math.max(0, Number((performance.now() - startedMs).toFixed(2))),
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  // 2. Enforce `< 1 ms` monotonic policy confinement if parentPolicy/childPolicy supplied.
  if (options.parentPolicy && options.childPolicy) {
    const mono = checkMonotonicPolicyConfinement(options.parentPolicy, options.childPolicy);
    if (!mono.confined) {
      return {
        ok: false,
        runId,
        status: "blocked",
        reasonCode: "MONOTONIC_CONFINEMENT_VIOLATION",
        error: mono.violations.join(" | "),
        result: null,
        resultLabel: cleanLabel,
        runtime: evaluateWasi03RuntimeCapability(null),
        wasmGuestPath: "",
        wasmGuestSha256: "",
        fuelBudget,
        memoryBytesCap,
        opsExecuted: 0,
        hostcallsMade: 0,
        ifcBlockedCount: 0,
        auditLog: [],
        elapsedMs: Math.max(0, Number((performance.now() - startedMs).toFixed(2))),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }
  }

  // 3. Locate real `wasmtime >= 46` (WASI-0.3) and compiled `codeact_runtime.wasm` guest.
  const probe = await locateWasmtime({
    ...(options.wasmtimeBinaryPath ? { explicitPath: options.wasmtimeBinaryPath } : {}),
  });
  const runtime = evaluateWasi03RuntimeCapability(locatorResultToWasmtimeProbeStatus(probe));
  const wasmGuestPath = resolveCodeActGuestWasmPath(options.wasmGuestPath);
  if (!runtime.supported || !runtime.binaryPath || !wasmGuestPath) {
    return {
      ok: false,
      runId,
      status: "unavailable",
      reasonCode: "WASI03_RUNTIME_UNAVAILABLE",
      error:
        !wasmGuestPath
          ? "Compiled WASI CodeAct guest binary (codeact_runtime.wasm) not found."
          : (runtime.reason ?? "Wasmtime 46+ (WASI-0.3) runtime unavailable."),
      result: null,
      resultLabel: cleanLabel,
      runtime,
      wasmGuestPath: wasmGuestPath ?? "",
      wasmGuestSha256: "",
      fuelBudget,
      memoryBytesCap,
      opsExecuted: 0,
      hostcallsMade: 0,
      ifcBlockedCount: 0,
      auditLog: [],
      elapsedMs: Math.max(0, Number((performance.now() - startedMs).toFixed(2))),
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  const realGuestPath = realpathSync(wasmGuestPath);
  const guestHandle = await openNoFollow(realGuestPath, fsConstants.O_RDONLY);
  let wasmGuestSha256: string;
  try {
    const guestBuf = await guestHandle.readFile();
    wasmGuestSha256 = createHash("sha256").update(guestBuf).digest("hex");
  } finally {
    await guestHandle.close();
  }

  const allowedStubSet = new Set<string>(options.allowedStubs ?? CODEACT_ALLOWED_STUBS);
  const policy: PolicyContext = options.policyContext ?? {
    workspace: resolve(options.workspaceDir),
  };

  // Authoritative host-side value-level IFC ledger & ShadowIfcTracker (enforced mode).
  const shadowIfc = new ShadowIfcTracker({ mode: "enforced" });
  const hostLabelByTaintId = new Map<string, IfcValueLabel>();
  const taintedSnippets: Array<{ readonly text: string; readonly label: IfcValueLabel }> = [];
  const auditLog: CodeActIfcAuditEntry[] = [];
  let ifcBlockedCount = 0;
  let hostcallsMade = 0;
  let sessionTaintedLabel: IfcValueLabel | null = null;

  const recordHostLabel = (taintId: string, label: IfcValueLabel, returnedVal: unknown): void => {
    hostLabelByTaintId.set(taintId, label);
    sessionTaintedLabel = sessionTaintedLabel ? joinLabels(sessionTaintedLabel, label) : label;
    const snippets = new Set<string>();
    extractStringSnippets(returnedVal, snippets);
    for (const s of snippets) {
      taintedSnippets.push({ text: s, label });
    }
  };

  const resolveEffectiveLabelForIds = (
    ids: readonly string[],
    argsObj?: Record<string, unknown>,
  ): IfcValueLabel => {
    let eff: IfcValueLabel = cleanLabel;
    for (const id of ids) {
      const found = hostLabelByTaintId.get(id);
      if (found) {
        eff = joinLabels(eff, found);
      } else if (id.trim().length > 0) {
        // Unknown taint id -> fail closed as untrusted_external!
        eff = joinLabels(
          eff,
          createUntrustedLabel(`unknown-taint:${id}`, "public"),
        );
      }
    }
    // Defense-in-depth: independent host scan for tainted value overlap even if guest omitted taintIds!
    if (argsObj && taintedSnippets.length > 0) {
      const argStrings: string[] = [];
      collectArgStrings(argsObj, argStrings);
      for (const argStr of argStrings) {
        for (const snippet of taintedSnippets) {
          if (argStr.includes(snippet.text)) {
            eff = joinLabels(eff, snippet.label);
          }
        }
      }
    }
    return eff;
  };

  const wasmtimeArgs = [
    "run",
    "-C",
    "cache=n",
    "-S",
    "cli=y",
    "-S",
    "p3=y",
    "-S",
    "inherit-env=n",
    "-S",
    "inherit-network=n",
    "-S",
    "allow-ip-name-lookup=n",
    "-S",
    "tcp=n",
    "-S",
    "udp=n",
    "-S",
    "http=n",
    "-S",
    "tls=n",
    "-S",
    "nn=n",
    "-S",
    "config=n",
    "-S",
    "keyvalue=n",
    "-S",
    "max-resources=256",
    "-S",
    "max-io-size=2097152",
    "-W",
    "component-model=y",
    "-W",
    "component-model-async=y",
    "-W",
    `fuel=${fuelBudget}`,
    "-W",
    `max-memory-size=${memoryBytesCap}`,
    "-W",
    "trap-on-grow-failure=y",
    "-W",
    `timeout=${timeoutMs}ms`,
    "--",
    realGuestPath,
  ];

  const internalAbort = new AbortController();
  let abortedReason: string | null = null;
  let timedOut = false;

  if (options.signal?.aborted) {
    return {
      ok: false,
      runId,
      status: "aborted",
      reasonCode: "ABORTED_BEFORE_START",
      error: "CodeAct execution aborted before start.",
      result: null,
      resultLabel: cleanLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: 0,
      hostcallsMade: 0,
      ifcBlockedCount: 0,
      auditLog: [],
      elapsedMs: Math.max(0, Number((performance.now() - startedMs).toFixed(2))),
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  const detached = process.platform !== "win32";
  const child = spawn(runtime.binaryPath, wasmtimeArgs, {
    cwd: resolve(options.workspaceDir),
    env: buildScrubbedProbeEnv(),
    detached,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const abortNow = (reason: string): void => {
    if (!abortedReason) abortedReason = reason;
    if (!internalAbort.signal.aborted) {
      internalAbort.abort(reason);
    }
    killChildProcessGroupSync(child, detached);
  };

  activeCodeActRuns.set(runId, { runId, child, detached, abort: abortNow });
  const unregisterExternalProc = options.onProcessSpawn?.(child, detached);

  const onParentSignal = (): void => {
    abortNow(
      typeof options.signal?.reason === "string" ? options.signal.reason : "caller-aborted",
    );
  };
  if (options.signal) {
    options.signal.addEventListener("abort", onParentSignal, { once: true });
  }

  const hardTimer = setTimeout(() => {
    timedOut = true;
    abortNow("codeact-timeout");
  }, timeoutMs + 500);

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes < 256 * 1024) {
      const slice = chunk.subarray(0, 256 * 1024 - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    }
  });

  interface GuestCodeActPayload {
    ok: boolean;
    result?: unknown;
    resultTaintIds?: string[];
    opsExecuted?: number;
    hostcallsMade?: number;
    error?: string;
  }
  const guestState: { payload: GuestCodeActPayload | null } = { payload: null };
  let lastBlockedReason: string | null = null;

  if (!child.stdout) {
    abortNow("missing-stdout");
    throw new Error("Wasmtime CodeAct child missing stdout pipe.");
  }
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

  const handleHostcall = async (msg: Record<string, unknown>): Promise<void> => {
    const callId = typeof msg["id"] === "number" ? msg["id"] : hostcallsMade + 1;
    const stub = typeof msg["stub"] === "string" ? msg["stub"].trim() : "";
    const argsObj =
      msg["args"] && typeof msg["args"] === "object" && !Array.isArray(msg["args"])
        ? (msg["args"] as Record<string, unknown>)
        : {};
    const argTaintIds = Array.isArray(msg["argTaintIds"])
      ? msg["argTaintIds"].filter((x): x is string => typeof x === "string")
      : [];
    const controlFlowTaintIds = Array.isArray(msg["controlFlowTaintIds"])
      ? msg["controlFlowTaintIds"].filter((x): x is string => typeof x === "string")
      : [];

    const callStart = performance.now();
    const reply = (payload: Record<string, unknown>): void => {
      if (!child.stdin || child.stdin.destroyed || child.killed) return;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Ignore broken pipe on fast abort.
      }
    };

    hostcallsMade += 1;
    if (hostcallsMade > maxHostcalls) {
      const reason = `CodeAct hostcall cap (${maxHostcalls}) exceeded on "${stub}".`;
      lastBlockedReason = reason;
      reply({ kind: "host_reply", id: callId, ok: false, code: "HOSTCALL_CAP_EXCEEDED", error: reason });
      return;
    }

    const combinedTaintIds = [...new Set([...argTaintIds, ...controlFlowTaintIds])];
    const effectiveLabel = resolveEffectiveLabelForIds(combinedTaintIds, argsObj);

    // 1. Privileged Sink Gate (`write_vfs`, `network`, `shell_command`) — FAIL-CLOSED BEFORE ANY SIDE-EFFECT!
    const privilegedSink = PRIVILEGED_SINK_MAP[stub];
    if (privilegedSink) {
      // Combine value-level label + session taint check via ShadowIfcTracker.
      const shadowEval = shadowIfc.observeToolVerdict(
        privilegedSink === "write_vfs"
          ? "write_file"
          : privilegedSink === "shell_command"
            ? "run_command"
            : "web_search",
        argsObj,
        sessionTaintedLabel ? "ask" : "allow",
        sessionTaintedLabel ? "tainted CodeAct session" : undefined,
        {
          workspace: resolve(options.workspaceDir),
          readOutsideText:
            effectiveLabel.integrity === "untrusted_external" ||
            sessionTaintedLabel?.integrity === "untrusted_external",
        },
        [effectiveLabel],
        {
          controlFlowLabel: resolveEffectiveLabelForIds(controlFlowTaintIds),
          modeOverride: "enforced",
        },
      );

      const taintedHit =
        isTaintedForSink(effectiveLabel, privilegedSink) ||
        (sessionTaintedLabel !== null && isTaintedForSink(sessionTaintedLabel, privilegedSink)) ||
        shadowEval.effectiveVerdict !== "allow";

      if (taintedHit || options.allowPrivilegedSinks !== true) {
        ifcBlockedCount += 1;
        const reason = taintedHit
          ? `Fail-closed IFC block: tainted value (${effectiveLabel.integrity}/${effectiveLabel.confidentiality}) reached privileged sink "${privilegedSink}" (${stub}); 0 host side-effects executed.`
          : `Privileged sink "${privilegedSink}" (${stub}) is disabled in zero-ambient WASI CodeAct sandbox.`;
        lastBlockedReason = reason;
        auditLog.push({
          callId,
          stub,
          sinkClass: privilegedSink,
          decision: "blocked",
          code: taintedHit ? "IFC_TAINTED_SINK_BLOCKED" : "PRIVILEGED_SINK_DISABLED",
          reason,
          effectiveLabel,
          argTaintIds,
          controlFlowTaintIds,
          sideEffectExecuted: false,
          durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
          timestampMs: Date.now(),
        });
        reply({
          kind: "host_reply",
          id: callId,
          ok: false,
          blocked: true,
          code: taintedHit ? "IFC_TAINTED_SINK_BLOCKED" : "PRIVILEGED_SINK_DISABLED",
          error: reason,
        });
        return;
      }

      const sinkHandler = options.stubs?.privilegedSinks?.[privilegedSink];
      if (!sinkHandler) {
        ifcBlockedCount += 1;
        const reason = `No host handler registered for privileged sink "${privilegedSink}".`;
        lastBlockedReason = reason;
        auditLog.push({
          callId,
          stub,
          sinkClass: privilegedSink,
          decision: "blocked",
          code: "SINK_UNREGISTERED",
          reason,
          effectiveLabel,
          argTaintIds,
          controlFlowTaintIds,
          sideEffectExecuted: false,
          durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
          timestampMs: Date.now(),
        });
        reply({ kind: "host_reply", id: callId, ok: false, blocked: true, code: "SINK_UNREGISTERED", error: reason });
        return;
      }

      try {
        const sinkRes = await sinkHandler(argsObj);
        auditLog.push({
          callId,
          stub,
          sinkClass: privilegedSink,
          decision: "allowed",
          code: "OK",
          reason: `Clean trusted value allowed at "${privilegedSink}".`,
          effectiveLabel,
          argTaintIds,
          controlFlowTaintIds,
          sideEffectExecuted: true,
          durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
          timestampMs: Date.now(),
        });
        reply({ kind: "host_reply", id: callId, ok: true, result: sinkRes ?? null });
      } catch (err) {
        const msgText = withoutSecrets(err instanceof Error ? err.message : String(err));
        reply({ kind: "host_reply", id: callId, ok: false, code: "SINK_ERROR", error: msgText });
      }
      return;
    }

    // 2. Closed allowlist check for read/brokered typed stubs.
    if (!allowedStubSet.has(stub)) {
      ifcBlockedCount += 1;
      const reason = `Refused non-allowlisted CodeAct stub "${stub}".`;
      lastBlockedReason = reason;
      auditLog.push({
        callId,
        stub,
        sinkClass: "read_stub",
        decision: "blocked",
        code: "STUB_NOT_ALLOWED",
        reason,
        effectiveLabel,
        argTaintIds,
        controlFlowTaintIds,
        sideEffectExecuted: false,
        durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
        timestampMs: Date.now(),
      });
      reply({ kind: "host_reply", id: callId, ok: false, blocked: true, code: "STUB_NOT_ALLOWED", error: reason });
      return;
    }

    // 3. Execute allowed typed host stub and attach authoritative `IfcValueLabel` provenance!
    try {
      let stubResult: unknown;
      let returnedLabel: IfcValueLabel;
      const taintId = `hc:${callId}:${stub}`;

      if (stub === "vfs.read") {
        stubResult = await runCodeActVfsRead(
          argsObj,
          options.workspaceDir,
          policy,
          options.exclusionPolicy,
        );
        returnedLabel = createUntrustedLabel(
          `codeact:vfs.read:${String(argsObj["path"] ?? "")}`,
          "public",
          ["wasi_codeact", "vfs_read"],
        );
      } else if (stub === "vfs.search") {
        stubResult = await runCodeActVfsSearch(
          argsObj,
          options.workspaceDir,
          policy,
          options.exclusionPolicy,
          internalAbort.signal,
        );
        returnedLabel = createUntrustedLabel(
          `codeact:vfs.search:${String(argsObj["query"] ?? "")}`,
          "public",
          ["wasi_codeact", "vfs_search"],
        );
      } else if (stub === "mcp.call") {
        const serverId = typeof argsObj["serverId"] === "string" ? argsObj["serverId"].trim() : "";
        const toolName = typeof argsObj["toolName"] === "string" ? argsObj["toolName"].trim() : "";
        const toolArgs =
          argsObj["args"] && typeof argsObj["args"] === "object" && !Array.isArray(argsObj["args"])
            ? (argsObj["args"] as Record<string, unknown>)
            : {};
        if (!serverId || !toolName) {
          throw new Error("mcp.call requires non-empty serverId and toolName.");
        }
        if (!options.stubs?.mcpCall) {
          throw new Error("mcp.call host broker is not configured for this CodeAct run.");
        }
        const mcpOut = await options.stubs.mcpCall({
          serverId,
          toolName,
          args: toolArgs,
          signal: internalAbort.signal,
        });
        stubResult = mcpOut.output;
        returnedLabel = createUntrustedLabel(
          `codeact:mcp:${serverId}.${toolName}`,
          mcpOut.confidentiality ?? "public",
          ["wasi_codeact", `mcp:${serverId}`, ...(mcpOut.compartments ?? [])],
        );
      } else if (stub === "a11y.query") {
        if (!options.stubs?.a11yQuery) {
          throw new Error("a11y.query host broker is not configured for this CodeAct run.");
        }
        const reqPid = typeof argsObj["windowPid"] === "number" ? argsObj["windowPid"] : undefined;
        const reqOrigin = typeof argsObj["origin"] === "string" ? argsObj["origin"] : undefined;
        if (options.pinnedWindowPid !== undefined && reqPid !== undefined && reqPid !== options.pinnedWindowPid) {
          throw new Error(
            `a11y.query refused mismatched windowPid ${reqPid} (pinned to ${options.pinnedWindowPid}).`,
          );
        }
        if (reqOrigin !== undefined) {
          const originCheck = validateStrictLoopbackProbeUrl(reqOrigin, options.allowedLoopbackOrigins);
          if (!originCheck.ok) throw new Error(originCheck.reason);
        }
        stubResult = await options.stubs.a11yQuery({
          ...(reqPid !== undefined ? { windowPid: reqPid } : {}),
          ...(reqOrigin !== undefined ? { origin: reqOrigin } : {}),
          ...(typeof argsObj["role"] === "string" ? { role: argsObj["role"] } : {}),
          ...(typeof argsObj["nameContains"] === "string"
            ? { nameContains: argsObj["nameContains"] }
            : {}),
          signal: internalAbort.signal,
        });
        returnedLabel = createUntrustedLabel(
          "codeact:a11y.query",
          "public",
          ["wasi_codeact", "a11y_staging"],
        );
      } else if (stub === "http.loopbackProbe") {
        stubResult = await runStrictLoopbackProbe(
          argsObj,
          options.allowedLoopbackOrigins,
          internalAbort.signal,
        );
        returnedLabel = createUntrustedLabel(
          `codeact:http.loopbackProbe:${String(argsObj["url"] ?? "")}`,
          "public",
          ["wasi_codeact", "loopback_probe"],
        );
      } else {
        throw new Error(`Unsupported CodeAct stub "${stub}".`);
      }

      const finalOutLabel = joinLabels(effectiveLabel, returnedLabel);
      recordHostLabel(taintId, finalOutLabel, stubResult);
      auditLog.push({
        callId,
        stub,
        sinkClass: "read_stub",
        decision: "allowed",
        code: "OK",
        reason: `Brokered "${stub}" succeeded (labeled ${finalOutLabel.integrity}/${finalOutLabel.confidentiality}).`,
        effectiveLabel: finalOutLabel,
        argTaintIds,
        controlFlowTaintIds,
        sideEffectExecuted: false,
        durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
        timestampMs: Date.now(),
      });
      reply({
        kind: "host_reply",
        id: callId,
        ok: true,
        result: stubResult,
        taintId,
      });
    } catch (err) {
      const errMsg = withoutSecrets(err instanceof Error ? err.message : String(err));
      auditLog.push({
        callId,
        stub,
        sinkClass: "read_stub",
        decision: "blocked",
        code: "STUB_REJECTED",
        reason: errMsg,
        effectiveLabel,
        argTaintIds,
        controlFlowTaintIds,
        sideEffectExecuted: false,
        durationMs: Math.max(0, Number((performance.now() - callStart).toFixed(2))),
        timestampMs: Date.now(),
      });
      reply({
        kind: "host_reply",
        id: callId,
        ok: false,
        blocked: true,
        code: "STUB_REJECTED",
        error: errMsg,
      });
    }
  };

  // Process NDJSON lines sequentially so stdin replies match guest hostcalls deterministically.
  let lineChain = Promise.resolve();
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    lineChain = lineChain.then(async () => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg["kind"] === "hostcall") {
        await handleHostcall(msg);
      } else if (msg["kind"] === "codeact_result") {
        guestState.payload = {
          ok: msg["ok"] === true,
          result: msg["result"],
          resultTaintIds: Array.isArray(msg["resultTaintIds"])
            ? msg["resultTaintIds"].filter((x): x is string => typeof x === "string")
            : [],
          opsExecuted: typeof msg["opsExecuted"] === "number" ? msg["opsExecuted"] : 0,
          hostcallsMade: typeof msg["hostcallsMade"] === "number" ? msg["hostcallsMade"] : hostcallsMade,
          ...(typeof msg["error"] === "string" ? { error: msg["error"] } : {}),
        };
      }
    });
  });

  // Send the CodeAct script + params request on stdin!
  const initLine = `${JSON.stringify({
    kind: "codeact_run",
    runId,
    script: options.script,
    params: options.params ?? {},
  })}\n`;
  child.stdin?.write(initLine);

  const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("close", (code, sig) => resolveExit({ code, signal: sig }));
      child.once("error", () => resolveExit({ code: -1, signal: null }));
    },
  );

  await lineChain;
  rl.close();
  clearTimeout(hardTimer);
  activeCodeActRuns.delete(runId);
  unregisterExternalProc?.();
  if (options.signal) {
    options.signal.removeEventListener("abort", onParentSignal);
  }

  const guestResult = guestState.payload;
  const stderrText = withoutSecrets(Buffer.concat(stderrChunks).toString("utf8")).trim();
  const elapsedMs = Math.max(0, Number((performance.now() - startedMs).toFixed(2)));
  const finishedAt = new Date().toISOString();

  // Classify outcome accurately (real Wasmtime fuel trap, memory trap, timeout, abort, IFC block, or success).
  if (timedOut || /epoch deadline|timed out/i.test(stderrText)) {
    return {
      ok: false,
      runId,
      status: "timeout",
      reasonCode: "WASI_CODEACT_TIMEOUT",
      error: `WASI CodeAct timed out after ${timeoutMs} ms.`,
      result: null,
      resultLabel: sessionTaintedLabel ?? cleanLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: guestResult?.opsExecuted ?? 0,
      hostcallsMade,
      ifcBlockedCount,
      auditLog,
      elapsedMs,
      startedAt,
      finishedAt,
    };
  }

  if (abortedReason || (!guestResult && (exitInfo.signal === "SIGKILL" || exitInfo.signal === "SIGTERM"))) {
    const why = abortedReason ?? `signal:${exitInfo.signal ?? "SIGKILL"}`;
    return {
      ok: false,
      runId,
      status: "aborted",
      reasonCode: "WASI_CODEACT_ABORTED",
      error: `WASI CodeAct aborted: ${why}`,
      result: null,
      resultLabel: sessionTaintedLabel ?? cleanLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: guestResult?.opsExecuted ?? 0,
      hostcallsMade,
      ifcBlockedCount,
      auditLog,
      elapsedMs,
      startedAt,
      finishedAt,
    };
  }

  if (/all fuel consumed/i.test(stderrText)) {
    return {
      ok: false,
      runId,
      status: "fuel_exhausted",
      reasonCode: "WASI_FUEL_EXHAUSTED",
      error: `Wasmtime trapped on fuel exhaustion (cap: ${fuelBudget}).`,
      result: null,
      resultLabel: sessionTaintedLabel ?? cleanLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: guestResult?.opsExecuted ?? 0,
      hostcallsMade,
      ifcBlockedCount,
      auditLog,
      elapsedMs,
      startedAt,
      finishedAt,
    };
  }

  if (/forcing trap when growing memory|memory allocation|failed to grow memory/i.test(stderrText)) {
    return {
      ok: false,
      runId,
      status: "memory_exceeded",
      reasonCode: "WASI_MEMORY_EXCEEDED",
      error: `Wasmtime trapped on linear memory cap (${memoryMb} MiB / ${memoryBytesCap} bytes).`,
      result: null,
      resultLabel: sessionTaintedLabel ?? cleanLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: guestResult?.opsExecuted ?? 0,
      hostcallsMade,
      ifcBlockedCount,
      auditLog,
      elapsedMs,
      startedAt,
      finishedAt,
    };
  }

  if (guestResult && guestResult.ok) {
    const resLabel = resolveEffectiveLabelForIds(
      guestResult.resultTaintIds ?? [],
      guestResult.result && typeof guestResult.result === "object"
        ? (guestResult.result as Record<string, unknown>)
        : undefined,
    );
    const finalLabel = sessionTaintedLabel ? joinLabels(resLabel, sessionTaintedLabel) : resLabel;
    return {
      ok: true,
      runId,
      status: "completed",
      reasonCode: "OK",
      result: guestResult.result ?? null,
      resultLabel: finalLabel,
      runtime,
      wasmGuestPath: realGuestPath,
      wasmGuestSha256,
      fuelBudget,
      memoryBytesCap,
      opsExecuted: guestResult.opsExecuted ?? 0,
      hostcallsMade,
      ifcBlockedCount,
      auditLog,
      elapsedMs,
      startedAt,
      finishedAt,
    };
  }

  const isIfcBlocked = ifcBlockedCount > 0 || Boolean(lastBlockedReason);
  return {
    ok: false,
    runId,
    status: isIfcBlocked ? "blocked" : "failed",
    reasonCode: isIfcBlocked ? "IFC_TAINTED_SINK_BLOCKED" : "WASI_CODEACT_ERROR",
    error: withoutSecrets(
      lastBlockedReason ??
        guestResult?.error ??
        stderrText ??
        `WASI CodeAct exited with status ${String(exitInfo.code)}`,
    ),
    result: null,
    resultLabel: sessionTaintedLabel ?? cleanLabel,
    runtime,
    wasmGuestPath: realGuestPath,
    wasmGuestSha256,
    fuelBudget,
    memoryBytesCap,
    opsExecuted: guestResult?.opsExecuted ?? 0,
    hostcallsMade,
    ifcBlockedCount,
    auditLog,
    elapsedMs,
    startedAt,
    finishedAt,
  };
}
