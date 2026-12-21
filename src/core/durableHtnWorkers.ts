import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  DurableHtnError,
  type LeafWorkerContext,
  type LeafWorkerOutcome,
} from "./durableHtnEngine.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  buildParentOrchestratorPolicyIr,
  runConfinedBuildFixWorker,
  runConfinedResearchWorker,
  runConfinedUiVerifyWorker,
  SUBWORKER_BUILD_FIX_COMPARTMENT,
  SUBWORKER_RESEARCH_COMPARTMENT,
  SUBWORKER_UI_VERIFY_COMPARTMENT,
  type BuildFixCommandSpec,
  type BuildFixFileEdit,
  type MissionSubWorkerPool,
} from "./missionSubWorkers.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { isPrivatePath, isSensitivePath } from "./permissions.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";
import { withoutSecrets } from "./secrets.ts";
import { runCommand, type CommandResult } from "./shell.ts";
import {
  buildMissionVerifiedToolReceipt,
  verifySurfaceActionClaimsSync,
} from "./unifiedActionVerification.ts";
import {
  applySurgicalEditToText,
  checkCommandAgainstConstraints,
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  extractMissionConstraints,
  type SurgicalFileEdit,
} from "./goalMissionDecomposer.ts";
import { MissionEnvelopeError } from "./missionEnvelope.ts";
import type { WasiCodeActRunner } from "./wasiCodeAct.ts";
import { z } from "zod";

/**
 * Real Production Mission Workers for Durable HTN & Confined Sub-Worker Execution.
 *
 * Replaces simulated/no-op leaf lambdas with actual confined workspace execution:
 * - `read_only_research`: real confined workspace walk & query matching (honoring ExclusionPolicy,
 *   private/sensitive path guards, and canonical `realpath` symlink containment).
 * - `CodeAct` / `build_fix`: real confined WASI CodeAct, real CoW git-worktree `build_fix` worker,
 *   real scoped command execution, or real atomic envelope-checked workspace checkpoint writes.
 * - `ui_verify`: real confined loopback HTTP probe via `runConfinedUiVerifyWorker` or real workspace
 *   UI artifact/build verification.
 * - `external_submit`: gated behind `AWAITING_APPROVAL`; after explicit approval executes real
 *   configured mission step / command / signed handoff artifact write (never fabricates success).
 *
 * Every worker records real wall-clock latency, real `VerifiedToolReceipt`s, and passes its
 * summary through `verifySurfaceActionClaimsSync({ surface: "mission", ... })`.
 */

const IGNORED_RESEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  ".next",
  "target",
  "__pycache__",
  ".venv",
]);

const MAX_RESEARCH_FILE_BYTES = 128 * 1024;

export interface ConfinedResearchMatch {
  readonly relativePath: string;
  readonly lineNumber: number | null;
  readonly snippet: string;
}

export interface ConfinedWorkspaceResearchResult {
  readonly query: string;
  readonly workspaceRoot: string;
  readonly targetDir: string;
  readonly filesScanned: number;
  readonly bytesScanned: number;
  readonly matches: readonly ConfinedResearchMatch[];
  readonly highlights: readonly string[];
  readonly elapsedMs: number;
  readonly receipt: VerifiedToolReceipt;
  readonly receipts: readonly VerifiedToolReceipt[];
}

function tokenizeQuery(raw: string): string[] {
  const clean = raw.toLowerCase().trim();
  if (!clean) return [];
  const words = clean
    .split(/[^a-z0-9_./-]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
  return [...new Set(words)].slice(0, 8);
}

/**
 * Executes a real read-only confined workspace inspection & search inside `targetDir`,
 * skipping excluded, private, sensitive, or symlink-escaping paths.
 */
export async function executeConfinedWorkspaceResearch(params: {
  readonly workspaceRoot: string;
  readonly targetDir?: string;
  readonly query: string;
  readonly exclusionPolicy?: ExclusionPolicy;
  readonly maxFiles?: number;
  readonly maxMatches?: number;
  readonly signal?: AbortSignal;
}): Promise<ConfinedWorkspaceResearchResult> {
  const started = performance.now();
  const rootResolved = resolve(params.workspaceRoot);
  const rootReal = await realpath(rootResolved).catch(() => rootResolved);
  const targetResolved = params.targetDir ? resolve(params.targetDir) : rootReal;
  const targetReal = await realpath(targetResolved).catch(() => targetResolved);
  const relToRoot = relative(rootReal, targetReal);
  if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
    throw new Error(`Confined workspace research refused: target escapes workspace root.`);
  }

  const query = withoutSecrets(params.query).trim().slice(0, 200);
  const tokens = tokenizeQuery(query);
  const maxFiles = Math.max(1, Math.min(400, params.maxFiles ?? 160));
  const maxMatches = Math.max(1, Math.min(20, params.maxMatches ?? 8));
  const policyCtx = { workspace: rootReal };

  let filesScanned = 0;
  let bytesScanned = 0;
  const matches: ConfinedResearchMatch[] = [];
  const sampledPaths: string[] = [];
  const queue: string[] = [targetReal];

  while (queue.length > 0 && filesScanned < maxFiles) {
    if (params.signal?.aborted) break;
    const current = queue.shift();
    if (!current) break;

    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (filesScanned >= maxFiles || params.signal?.aborted) break;
      if (IGNORED_RESEARCH_DIRS.has(entry.name)) continue;

      const fullPath = join(current, entry.name);
      if (isNetworkPath(fullPath) || isSensitivePath(fullPath) || isPrivatePath(fullPath, policyCtx)) {
        continue;
      }
      if (params.exclusionPolicy?.isExcluded({ path: fullPath })) {
        continue;
      }

      const lst = await lstat(fullPath).catch(() => null);
      if (!lst || lst.isSymbolicLink()) continue;

      const relPath = relative(rootReal, fullPath).replaceAll("\\", "/");
      if (relPath.startsWith("..")) continue;

      if (lst.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (!lst.isFile()) continue;

      filesScanned += 1;
      if (sampledPaths.length < 6) sampledPaths.push(relPath);

      const lowerPath = relPath.toLowerCase();
      if (matches.length < maxMatches && tokens.length > 0 && tokens.some((tok) => lowerPath.includes(tok))) {
        matches.push({
          relativePath: relPath,
          lineNumber: null,
          snippet: `path match: ${relPath}`,
        });
      }

      if (matches.length < maxMatches && lst.size > 0 && lst.size <= MAX_RESEARCH_FILE_BYTES) {
        const raw = await readFile(fullPath).catch(() => null);
        if (!raw) continue;
        // Skip binary files (NUL byte check in first 1 KiB).
        if (raw.subarray(0, Math.min(1024, raw.length)).includes(0)) continue;
        bytesScanned += raw.length;
        if (tokens.length > 0) {
          const text = raw.toString("utf8");
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
            const line = lines[i] ?? "";
            const lowerLine = line.toLowerCase();
            if (tokens.some((tok) => lowerLine.includes(tok))) {
              const cleanSnippet = withoutSecrets(line.trim()).slice(0, 140);
              if (cleanSnippet) {
                matches.push({
                  relativePath: relPath,
                  lineNumber: i + 1,
                  snippet: cleanSnippet,
                });
              }
              break;
            }
          }
        }
      }
    }
  }

  const elapsedMs = Math.max(1, Math.round(performance.now() - started));
  const highlights: string[] =
    matches.length > 0
      ? matches.slice(0, 5).map((m) =>
          m.lineNumber !== null
            ? `${m.relativePath}:${m.lineNumber} — ${m.snippet}`
            : `${m.relativePath} — ${m.snippet}`,
        )
      : [
          `Inspected ${filesScanned} confined workspace file(s) (${bytesScanned} bytes)${
            sampledPaths.length > 0 ? ` including ${sampledPaths.slice(0, 3).join(", ")}` : ""
          }.`,
        ];

  const receipt = buildMissionVerifiedToolReceipt({
    tool: "find_files",
    input: JSON.stringify({ root: rootReal, query }),
    result: `Found ${filesScanned} file(s), ${matches.length} match(es) in ${elapsedMs} ms: ${highlights.join(" | ").slice(0, 260)}`,
    outcome: "done",
    ms: elapsedMs,
  });
  const receipts: VerifiedToolReceipt[] = [receipt];
  if (filesScanned > 0 && sampledPaths.length > 0) {
    receipts.push(
      buildMissionVerifiedToolReceipt({
        tool: "read_file",
        input: JSON.stringify({ path: join(rootReal, sampledPaths[0] ?? "") }),
        result: `Read ${filesScanned} workspace file(s) (${bytesScanned} bytes): ${sampledPaths.slice(0, 4).join(", ")}`,
        outcome: "done",
        ms: elapsedMs,
      }),
    );
  }

  return {
    query,
    workspaceRoot: rootReal,
    targetDir: targetReal,
    filesScanned,
    bytesScanned,
    matches,
    highlights,
    elapsedMs,
    receipt,
    receipts,
  };
}

export interface RealHtnLeafExecutorDeps {
  readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
  readonly getSubWorkerPool?: () => MissionSubWorkerPool | null;
  readonly getCodeActRunner?: () => WasiCodeActRunner | null;
  readonly executeCommand?: (
    command: string,
    opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
  readonly executeHybridStep?: (
    step: {
      readonly kind: "command" | "mcp" | "browser" | "ide" | "chat";
      readonly title: string;
      readonly command?: string;
      readonly toolCall?: { readonly tool: string; readonly args: Record<string, unknown> };
    },
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; output: string }>;
}

function asString(val: unknown, maxLen = 500): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
}

function parseSurgicalEdits(raw: unknown): SurgicalFileEdit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SurgicalFileEdit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const filePath = asString(rec["relativePath"], 240) ?? asString(rec["path"], 240);
    if (!filePath) continue;
    const op = typeof rec["op"] === "string" ? rec["op"].trim() : "write";
    if (op === "replace_text") {
      const find = typeof rec["find"] === "string" ? rec["find"] : undefined;
      const replace = typeof rec["replace"] === "string" ? rec["replace"] : undefined;
      const contextKey = asString(rec["contextKey"], 160);
      if (find !== undefined && replace !== undefined) {
        out.push({
          op: "replace_text",
          relativePath: filePath,
          find,
          replace,
          ...(contextKey ? { contextKey } : {}),
          ...(rec["all"] === true ? { all: true } : {}),
        });
      }
      continue;
    }
    if (op === "replace_line") {
      const lineNumber = rec["lineNumber"];
      const content = typeof rec["content"] === "string" ? rec["content"] : undefined;
      const expectedOld = typeof rec["expectedOld"] === "string" ? rec["expectedOld"] : undefined;
      if (typeof lineNumber === "number" && Number.isInteger(lineNumber) && lineNumber >= 1 && content !== undefined) {
        out.push({
          op: "replace_line",
          relativePath: filePath,
          lineNumber,
          content,
          ...(expectedOld !== undefined ? { expectedOld } : {}),
        });
      }
      continue;
    }
    if (op === "append") {
      const content = typeof rec["content"] === "string" ? rec["content"] : undefined;
      if (content !== undefined) {
        out.push({ op: "append", relativePath: filePath, content });
      }
      continue;
    }
    const content = typeof rec["content"] === "string" ? rec["content"] : undefined;
    if (content !== undefined) {
      out.push({ op: "write", relativePath: filePath, content });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseCommandSpec(raw: unknown): BuildFixCommandSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const cmd = asString(rec["command"], 240);
  if (!cmd) return undefined;
  const args = Array.isArray(rec["args"])
    ? rec["args"].filter((a): a is string => typeof a === "string").slice(0, 32)
    : undefined;
  const timeoutMs =
    typeof rec["timeoutMs"] === "number" && Number.isFinite(rec["timeoutMs"])
      ? Math.max(1_000, Math.min(120_000, Math.trunc(rec["timeoutMs"])))
      : undefined;
  return {
    command: cmd,
    ...(args ? { args } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

const HTN_RESEARCH_SCHEMA = z.object({
  filesScanned: z.number().int().min(0),
  matchCount: z.number().int().min(0),
  highlights: z.array(z.string().max(240)).max(8),
});

function buildVerifiedLeafOutcome(params: {
  readonly ok: boolean;
  readonly rawSummary: string;
  readonly actionSignature: string;
  readonly elapsedMs: number;
  readonly receipts: readonly VerifiedToolReceipt[];
  readonly errorMessage?: string;
  readonly writtenPaths?: readonly string[];
  readonly lanCallsUsed?: number;
}): LeafWorkerOutcome {
  const verified = verifySurfaceActionClaimsSync({
    surface: "mission",
    text: params.rawSummary,
    receipts: params.receipts,
  });
  return {
    ok: params.ok,
    summary: verified.text || params.rawSummary,
    actionSignature: params.actionSignature,
    ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    durationVirtualMs: Math.max(1, Math.round(params.elapsedMs)),
    tokensUsed: 0,
    lanCallsUsed: params.lanCallsUsed ?? 0,
    ...(params.writtenPaths && params.writtenPaths.length > 0
      ? { writtenPaths: params.writtenPaths }
      : {}),
    verifiedReceipts: [...params.receipts],
  };
}

/**
 * Creates the production real-execution `LeafWorkerExecutor` for `DurableHtnEngine`.
 * Zero simulated no-op completions and zero hardcoded fake durations or token budgets.
 */
export function createRealHtnLeafExecutor(deps: RealHtnLeafExecutorDeps = {}) {
  const execCmd =
    deps.executeCommand ??
    ((command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }) =>
      runCommand(command, opts));

  return async (ctx: LeafWorkerContext): Promise<LeafWorkerOutcome> => {
    const started = performance.now();
    const allowedRoot = ctx.allowedWriteRoots[0] ?? ".";
    const phase = asString(ctx.scopedInputs["phase"], 80) ?? ctx.capability;
    const goalText = asString(ctx.scopedInputs["goal"], 240) ?? ctx.nodeTitle;
    const trustedGoal = ctx.missionGoal ?? goalText;
    const missionConstraints = extractMissionConstraints(trustedGoal);
    const exclusionPolicy = deps.getExclusionPolicy?.();
    const pool = deps.getSubWorkerPool?.() ?? null;

    // 1. Real confined read-only workspace inspection / research (and fail-closed offline web_search)
    if (ctx.capability === "read_only_research") {
      if (phase === "web_search") {
        const webQuery = asString(ctx.scopedInputs["webSearchQuery"], 200) ?? goalText;
        const netCheck = checkNetworkAgainstConstraints(webQuery, missionConstraints);
        if (!netCheck.allowed) {
          throw new DurableHtnError(
            "CONSTRAINT_VIOLATION",
            netCheck.reason ?? `Prohibited web search "${webQuery}".`,
          );
        }
        const elapsedMs = performance.now() - started;
        const msg =
          `Web search for "${webQuery}" is unavailable in offline confined mission execution (no network egress); ` +
          `no local files were modified and no commands were run.`;
        return buildVerifiedLeafOutcome({
          ok: false,
          rawSummary: msg,
          actionSignature: `${ctx.capability}:${phase}:offline-unavailable`,
          elapsedMs,
          receipts: [
            buildMissionVerifiedToolReceipt({
              tool: "web_search",
              input: JSON.stringify({ query: webQuery }),
              result: "Refused/unavailable: offline confined mission execution (no network egress).",
              outcome: "refused",
              ms: Math.round(elapsedMs),
            }),
          ],
          errorMessage: msg,
        });
      }
      const query = asString(ctx.scopedInputs["query"], 200) ?? goalText;
      if (pool) {
        const parentPolicy = buildParentOrchestratorPolicyIr({
          policyId: `htn-${ctx.missionId}`,
          workspaceRoots: [allowedRoot],
          allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
          allowNetworkEgress: false,
          maxSteps: 8,
          maxFuel: 250_000_000,
          maxTimeoutMs: 20_000,
          maxMemoryMb: 256,
        });
        let capturedReceipts: VerifiedToolReceipt[] = [];
        const workerRes = await runConfinedResearchWorker(pool, {
          title: ctx.nodeTitle,
          parentPolicy,
          childPolicy: {
            policyId: `htn-research-${ctx.nodeId}`,
            allowedCapabilities: ["web_research"],
            allowedPathPrefixes: [allowedRoot],
            allowedHosts: [],
            allowNetworkEgress: false,
            allowDestructiveOps: false,
            maxSteps: 6,
            allowedTools: ["read_file", "list_files", "search_files", "grep"],
            maxFuel: 100_000_000,
            maxTimeoutMs: 15_000,
            maxMemoryMb: 256,
            allowedCompartments: [SUBWORKER_RESEARCH_COMPARTMENT],
          },
          outputSchema: HTN_RESEARCH_SCHEMA,
          execute: async (wCtx) => {
            const inspected = await executeConfinedWorkspaceResearch({
              workspaceRoot: allowedRoot,
              query,
              exclusionPolicy,
              signal: wCtx.signal,
            });
            capturedReceipts = [...inspected.receipts];
            return {
              filesScanned: inspected.filesScanned,
              matchCount: inspected.matches.length,
              highlights: [...inspected.highlights].slice(0, 5),
            };
          },
        });
        const elapsedMs = performance.now() - started;
        const receipts =
          capturedReceipts.length > 0
            ? capturedReceipts
            : [
                buildMissionVerifiedToolReceipt({
                  tool: "find_files",
                  input: JSON.stringify({ root: allowedRoot, query }),
                  result: workerRes.ok
                    ? `Confined research worker ${workerRes.workerId} completed.`
                    : (workerRes.error ?? "Confined research worker failed."),
                  outcome: workerRes.ok ? "done" : "failed",
                  ms: Math.round(elapsedMs),
                }),
              ];
        return buildVerifiedLeafOutcome({
          ok: workerRes.ok,
          rawSummary: workerRes.ok && workerRes.data
            ? `Inspected ${workerRes.data.filesScanned} workspace file(s) (${workerRes.data.matchCount} match(es), ws=${ctx.groundTruthWorkspaceFingerprint.slice(0, 10)}).`
            : `Confined research failed: ${workerRes.error ?? "unknown error"}`,
          actionSignature: `${ctx.capability}:${phase}`,
          elapsedMs,
          receipts,
          ...(workerRes.ok ? {} : { errorMessage: workerRes.error ?? "Confined research failed." }),
        });
      }

      const inspected = await executeConfinedWorkspaceResearch({
        workspaceRoot: allowedRoot,
        query,
        exclusionPolicy,
      });
      return buildVerifiedLeafOutcome({
        ok: true,
        rawSummary: `Inspected ${inspected.filesScanned} workspace file(s) (${inspected.matches.length} match(es), ws=${ctx.groundTruthWorkspaceFingerprint.slice(0, 10)}).`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs: performance.now() - started,
        receipts: inspected.receipts,
      });
    }

    // 2. Real staging / workspace UI verification
    if (ctx.capability === "ui_verify") {
      const stagingOrigin = asString(ctx.scopedInputs["stagingOrigin"], 200);
      const probePath = asString(ctx.scopedInputs["probePath"], 200) ?? "/";
      if (stagingOrigin) {
        const netCheck = checkNetworkAgainstConstraints(`${stagingOrigin}${probePath}`, missionConstraints);
        if (!netCheck.allowed) {
          throw new DurableHtnError(
            "CONSTRAINT_VIOLATION",
            netCheck.reason ?? `Prohibited HTTP probe "${stagingOrigin}${probePath}".`,
          );
        }
      }
      if (stagingOrigin && pool) {
        const parentPolicy = buildParentOrchestratorPolicyIr({
          policyId: `htn-${ctx.missionId}`,
          workspaceRoots: [allowedRoot],
          allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
          allowNetworkEgress: false,
          maxSteps: 6,
          maxFuel: 100_000_000,
          maxTimeoutMs: 12_000,
          maxMemoryMb: 256,
        });
        const uiRes = await runConfinedUiVerifyWorker(pool, {
          title: ctx.nodeTitle,
          parentPolicy,
          childPolicy: {
            policyId: `htn-ui-${ctx.nodeId}`,
            allowedCapabilities: ["ui_verify_staging"],
            allowedPathPrefixes: [],
            allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
            allowNetworkEgress: false,
            allowDestructiveOps: false,
            maxSteps: 6,
            allowedTools: ["a11y_query", "dom_inspect", "screenshot_inspect", "loopback_probe"],
            maxFuel: 100_000_000,
            maxTimeoutMs: 10_000,
            maxMemoryMb: 256,
            allowedCompartments: [SUBWORKER_UI_VERIFY_COMPARTMENT],
          },
          stagingTarget: { allowedOrigin: stagingOrigin, allowScopedClicks: false },
          execute: async (uCtx) => {
            const probe = await uCtx.loopbackProbe(probePath, "GET");
            if (probe.status < 200 || probe.status >= 400) {
              throw new Error(`Staging UI probe ${probePath} returned HTTP ${probe.status}.`);
            }
            return { status: probe.status, bytes: probe.byteLength };
          },
        });
        const elapsedMs = performance.now() - started;
        const receipt = buildMissionVerifiedToolReceipt({
          tool: "read_web_page",
          input: JSON.stringify({ url: `${stagingOrigin}${probePath}` }),
          result: uiRes.ok
            ? `Loopback UI probe succeeded (${JSON.stringify(uiRes.output)}).`
            : (uiRes.error ?? "Loopback UI probe failed."),
          outcome: uiRes.ok ? "done" : "failed",
          ms: Math.round(elapsedMs),
        });
        return buildVerifiedLeafOutcome({
          ok: uiRes.ok,
          rawSummary: uiRes.ok
            ? `Loopback UI probe verified ${stagingOrigin}${probePath}.`
            : `Loopback UI probe failed: ${uiRes.error ?? "unreachable"}`,
          actionSignature: `${ctx.capability}:${phase}`,
          elapsedMs,
          receipts: [receipt],
          ...(uiRes.ok ? {} : { errorMessage: uiRes.error ?? "UI verification failed." }),
        });
      }

      // Direct loopback HTTP probe when `stagingOrigin` is provided without a SubWorkerPool (strictly loopback-only).
      if (stagingOrigin && !pool) {
        let parsedOrigin: URL | null = null;
        try {
          parsedOrigin = new URL(stagingOrigin);
        } catch {
          // Invalid URL handled fail-closed below.
        }
        const host = parsedOrigin?.hostname.toLowerCase() ?? "";
        const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
        if (!parsedOrigin || !isLoopback) {
          const elapsedMs = performance.now() - started;
          const receipt = buildMissionVerifiedToolReceipt({
            tool: "read_web_page",
            input: JSON.stringify({ url: `${stagingOrigin}${probePath}` }),
            result: `Refused non-loopback UI probe origin "${stagingOrigin}".`,
            outcome: "refused",
            ms: Math.round(elapsedMs),
          });
          return buildVerifiedLeafOutcome({
            ok: false,
            rawSummary: `Refused non-loopback UI probe origin "${stagingOrigin}".`,
            actionSignature: `${ctx.capability}:${phase}`,
            elapsedMs,
            receipts: [receipt],
            errorMessage: "Only loopback stagingOrigin is allowed for ui_verify probes.",
          });
        }
        const targetUrl = `${parsedOrigin.origin}${probePath.startsWith("/") ? probePath : `/${probePath}`}`;
        let status = 0;
        let byteLength = 0;
        let probeErr: string | null = null;
        try {
          const resp = await fetch(targetUrl, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(8_000),
          });
          status = resp.status;
          byteLength = (await resp.arrayBuffer()).byteLength;
        } catch (err) {
          probeErr = err instanceof Error ? err.message : String(err);
        }
        const ok = probeErr === null && status >= 200 && status < 400;
        const elapsedMs = performance.now() - started;
        const receipt = buildMissionVerifiedToolReceipt({
          tool: "read_web_page",
          input: JSON.stringify({ url: targetUrl }),
          result: ok
            ? `Loopback UI probe succeeded (HTTP ${status}, ${byteLength} bytes).`
            : `Loopback UI probe failed (${probeErr ?? `HTTP ${status}`}).`,
          outcome: ok ? "done" : "failed",
          ms: Math.round(elapsedMs),
        });
        return buildVerifiedLeafOutcome({
          ok,
          rawSummary: ok
            ? `Loopback UI probe verified ${targetUrl} (HTTP ${status}).`
            : `Loopback UI probe failed: ${probeErr ?? `HTTP ${status}`}`,
          actionSignature: `${ctx.capability}:${phase}`,
          elapsedMs,
          receipts: [receipt],
          ...(ok ? {} : { errorMessage: probeErr ?? `HTTP ${status}` }),
        });
      }

      // Deterministic workspace UI/artifact ground-truth verification (read-only path containment!)
      const artifactRel = asString(ctx.scopedInputs["artifactPath"], 240);
      if (artifactRel) {
        const artifactPath = ctx.assertPathWithinEnvelope(
          isAbsolute(artifactRel) ? artifactRel : join(allowedRoot, artifactRel),
        );
        const st = await stat(artifactPath).catch(() => null);
        const ok = st !== null && st.isFile() && st.size > 0;
        const elapsedMs = performance.now() - started;
        const receipt = buildMissionVerifiedToolReceipt({
          tool: "read_file",
          input: JSON.stringify({ path: artifactPath }),
          result: ok
            ? `Verified UI artifact ${artifactPath} (${st.size} bytes).`
            : `Missing or empty UI artifact at ${artifactPath}.`,
          outcome: ok ? "done" : "failed",
          ms: Math.round(elapsedMs),
        });
        return buildVerifiedLeafOutcome({
          ok,
          rawSummary: ok
            ? `Read and checked UI artifact ${artifactPath} (${st.size} bytes).`
            : `UI artifact check failed: ${artifactPath} not found.`,
          actionSignature: `${ctx.capability}:${phase}`,
          elapsedMs,
          receipts: [receipt],
          ...(ok ? {} : { errorMessage: `Missing UI artifact: ${artifactPath}` }),
        });
      }

      const inspected = await executeConfinedWorkspaceResearch({
        workspaceRoot: allowedRoot,
        query: "index.html renderer ui",
        exclusionPolicy,
        maxFiles: 80,
      });
      return buildVerifiedLeafOutcome({
        ok: true,
        rawSummary: `Inspected ${inspected.filesScanned} workspace file(s) for UI reconciliation (ws=${ctx.groundTruthWorkspaceFingerprint.slice(0, 10)}).`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs: performance.now() - started,
        receipts: inspected.receipts,
      });
    }

    // 3. Real CodeAct / build_fix / external_submit execution
    const editIntentRaw = ctx.scopedInputs["editIntent"];
    if (editIntentRaw && typeof editIntentRaw === "object" && !Array.isArray(editIntentRaw)) {
      const intentRec = editIntentRaw as Record<string, unknown>;
      if (intentRec["action"] === "out_of_workspace_refused") {
        const targetRel = asString(intentRec["targetPath"], 240) ?? "(outside-workspace)";
        throw new MissionEnvelopeError(
          "ENVELOPE_WRITE_OUT_OF_BOUNDS",
          `Refused out-of-workspace path target "${targetRel}" strictly before execution (zero bytes written).`,
        );
      }
      if (intentRec["action"] === "partial_edit_requires_spec") {
        const targetRel = asString(intentRec["targetPath"], 240);
        const msg = targetRel
          ? `Refused whole-file overwrite of "${targetRel}": partial edit requested without explicit find/replace or line content.`
          : "Refused whole-file overwrite: partial edit requested without explicit target file or find/replace content.";
        const elapsedMs = performance.now() - started;
        return buildVerifiedLeafOutcome({
          ok: false,
          rawSummary: msg,
          actionSignature: `${ctx.capability}:${phase}:edit-spec-required`,
          elapsedMs,
          receipts: [
            buildMissionVerifiedToolReceipt({
              tool: "write_file",
              input: JSON.stringify({ path: targetRel ?? "(unspecified)" }),
              result: msg,
              outcome: "refused",
              ms: Math.round(elapsedMs),
            }),
          ],
          errorMessage: msg,
        });
      }
    }

    const codeActScript = asString(ctx.scopedInputs["script"], 16_000);
    const codeActRunner = deps.getCodeActRunner?.() ?? null;
    if (ctx.capability === "CodeAct" && codeActScript && codeActRunner) {
      ctx.assertCommandAllowed(codeActScript);
      const run = await codeActRunner.run({
        script: codeActScript,
        workspaceDir: allowedRoot,
        exclusionPolicy,
      });
      const elapsedMs = performance.now() - started;
      const receipt = buildMissionVerifiedToolReceipt({
        tool: "run_command",
        input: JSON.stringify({ command: `wasi-codeact:${ctx.nodeId}` }),
        result: run.ok
          ? `WASI CodeAct ${run.runId} succeeded (${run.opsExecuted} ops, ${run.elapsedMs} ms).`
          : `WASI CodeAct failed: ${run.error ?? "error"}`,
        outcome: run.ok ? "done" : "failed",
        ms: Math.round(elapsedMs),
      });
      return buildVerifiedLeafOutcome({
        ok: run.ok,
        rawSummary: run.ok
          ? `Executed WASI CodeAct ${run.runId} (${run.opsExecuted} ops).`
          : `WASI CodeAct failed: ${run.error ?? "error"}`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs,
        receipts: [receipt],
        ...(run.ok ? {} : { errorMessage: run.error ?? "WASI CodeAct execution failed." }),
      });
    }

    const surgicalEdits = parseSurgicalEdits(ctx.scopedInputs["edits"]);
    const command = asString(ctx.scopedInputs["command"], 1_000);
    const commandSpec = parseCommandSpec(ctx.scopedInputs["commandSpec"]);
    const testCommandSpec = parseCommandSpec(ctx.scopedInputs["testCommand"]);

    // Defense-in-depth execution-time check against signed mission goal constraints.
    for (const cmdCheck of [
      command,
      commandSpec ? [commandSpec.command, ...(commandSpec.args ?? [])].join(" ") : undefined,
      testCommandSpec ? [testCommandSpec.command, ...(testCommandSpec.args ?? [])].join(" ") : undefined,
    ]) {
      if (!cmdCheck) continue;
      const verdict = checkCommandAgainstConstraints(cmdCheck, missionConstraints, allowedRoot);
      if (!verdict.allowed) {
        ctx.assertCommandAllowed(cmdCheck);
        throw new DurableHtnError(
          "CONSTRAINT_VIOLATION",
          verdict.reason ?? `Prohibited command "${cmdCheck}".`,
        );
      }
    }

    // 3a. Confined CoW git-worktree build_fix worker when edits or testCommandSpec are provided with a pool AND git repo.
    const canUseCowGitPool = pool !== null && existsSync(join(allowedRoot, ".git"));
    if (canUseCowGitPool && (surgicalEdits || testCommandSpec)) {
      let resolvedCowEdits: BuildFixFileEdit[] | undefined;
      if (surgicalEdits && surgicalEdits.length > 0) {
        resolvedCowEdits = [];
        for (const edit of surgicalEdits) {
          const opKind = edit.op === "append" ? "append" : edit.op === "write" ? "write" : "edit";
          const resolvedPath = ctx.assertWriteWithinEnvelope(
            isAbsolute(edit.relativePath) ? edit.relativePath : join(allowedRoot, edit.relativePath),
            opKind,
          );
          const check = checkFileMutationAgainstConstraints(
            resolvedPath,
            opKind,
            missionConstraints,
            allowedRoot,
          );
          if (!check.allowed) {
            throw new DurableHtnError(
              "CONSTRAINT_VIOLATION",
              check.reason ?? `Prohibited ${opKind} on "${resolvedPath}".`,
            );
          }
          const existing =
            edit.op === "write"
              ? null
              : await readFile(resolvedPath, "utf8").catch((err: NodeJS.ErrnoException) => {
                  if (err.code === "ENOENT") return null;
                  throw err;
                });
          const patched = applySurgicalEditToText(existing, edit);
          if (!patched.ok) {
            const elapsedMs = performance.now() - started;
            return buildVerifiedLeafOutcome({
              ok: false,
              rawSummary: patched.error,
              actionSignature: `${ctx.capability}:${phase}:surgical-edit-failed`,
              elapsedMs,
              receipts: [
                buildMissionVerifiedToolReceipt({
                  tool: "write_file",
                  input: JSON.stringify({ path: resolvedPath, op: edit.op }),
                  result: patched.error,
                  outcome: "failed",
                  ms: Math.round(elapsedMs),
                }),
              ],
              errorMessage: patched.error,
            });
          }
          resolvedCowEdits.push({ relativePath: edit.relativePath, content: patched.nextContent });
        }
      }
      const parentPolicy = buildParentOrchestratorPolicyIr({
        policyId: `htn-${ctx.missionId}`,
        workspaceRoots: [allowedRoot],
        allowedHosts: ["127.0.0.1", "[::1]", "localhost"],
        allowNetworkEgress: false,
        maxSteps: 8,
        maxFuel: 250_000_000,
        maxTimeoutMs: 30_000,
        maxMemoryMb: 512,
      });
      const cowRes = await runConfinedBuildFixWorker(pool, {
        title: ctx.nodeTitle,
        repoDir: allowedRoot,
        allowedRootPrefix: allowedRoot,
        parentPolicy,
        childPolicy: {
          policyId: `htn-cow-${ctx.nodeId}`,
          allowedCapabilities: ["cow_build_fix"],
          allowedPathPrefixes: [allowedRoot],
          allowedHosts: [],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 8,
          allowedTools: ["cow_read_file", "cow_write_file", "cow_run_test"],
          maxFuel: 250_000_000,
          maxTimeoutMs: 25_000,
          maxMemoryMb: 512,
          allowedCompartments: [SUBWORKER_BUILD_FIX_COMPARTMENT],
        },
        ...(resolvedCowEdits ? { edits: resolvedCowEdits } : {}),
        ...(commandSpec ? { command: commandSpec } : {}),
        ...(testCommandSpec ? { testCommand: testCommandSpec } : {}),
      });
      const elapsedMs = performance.now() - started;
      const passed = cowRes.ok && (cowRes.proposal ? cowRes.proposal.testReceipt.passed : true);
      const receipt = buildMissionVerifiedToolReceipt({
        tool: "run_command",
        input: JSON.stringify({
          command: testCommandSpec?.command ?? commandSpec?.command ?? "cow_build_fix",
          cwd: allowedRoot,
        }),
        result: cowRes.proposal
          ? `CoW proposal ${cowRes.proposal.proposalId}: ${cowRes.proposal.changedFiles.length} file(s), exit=${cowRes.proposal.testReceipt.exitCode}`
          : (cowRes.error ?? "CoW build_fix failed."),
        outcome: passed ? "done" : "failed",
        ms: Math.round(elapsedMs),
      });
      return buildVerifiedLeafOutcome({
        ok: passed,
        rawSummary: passed && cowRes.proposal
          ? `Staged CoW proposal ${cowRes.proposal.proposalId} (${cowRes.proposal.changedFiles.length} file(s), test exit ${cowRes.proposal.testReceipt.exitCode}).`
          : `CoW build_fix failed: ${cowRes.error ?? "test failed"}`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs,
        receipts: [receipt],
        ...(passed ? {} : { errorMessage: cowRes.error ?? "CoW build_fix failed." }),
      });
    }

    // 3a-direct. Direct envelope-confined surgical file edits when `edits` are supplied without a git CoW SubWorkerPool.
    if (!canUseCowGitPool && surgicalEdits && surgicalEdits.length > 0) {
      const receipts: VerifiedToolReceipt[] = [];
      const writtenPaths: string[] = [];
      for (const edit of surgicalEdits) {
        const opKind = edit.op === "append" ? "append" : edit.op === "write" ? "write" : "edit";
        const resolvedPath = ctx.assertWriteWithinEnvelope(
          isAbsolute(edit.relativePath) ? edit.relativePath : join(allowedRoot, edit.relativePath),
          opKind,
        );
        const permCheck = checkFileMutationAgainstConstraints(
          resolvedPath,
          opKind,
          missionConstraints,
          allowedRoot,
        );
        if (!permCheck.allowed) {
          throw new DurableHtnError(
            "CONSTRAINT_VIOLATION",
            permCheck.reason ?? `Prohibited ${opKind} on "${resolvedPath}".`,
          );
        }
        const effectKind =
          edit.op === "append" ? "file_append" : edit.op === "write" ? "file_write" : "file_edit";
        const editHash = createHash("sha256").update(JSON.stringify(edit)).digest("hex").slice(0, 12);
        const editEffect = await ctx.executeNonIdempotentEffect({
          idempotencyKey: `${ctx.missionId}:${ctx.nodeId}:edit:${createHash("sha256").update(resolvedPath).digest("hex").slice(0, 8)}:${editHash}`,
          effectKind,
          target: resolvedPath,
          payload: { path: resolvedPath, op: edit.op },
          reversible: true,
          execute: async () => {
            const existing =
              edit.op === "write"
                ? null
                : await readFile(resolvedPath, "utf8").catch((err: NodeJS.ErrnoException) => {
                    if (err.code === "ENOENT") return null;
                    throw err;
                  });
            const patched = applySurgicalEditToText(existing, edit);
            if (!patched.ok) {
              return { ok: false as const, error: patched.error, bytes: 0 };
            }
            await mkdir(dirname(resolvedPath), { recursive: true });
            await writeFile(resolvedPath, patched.nextContent, "utf8");
            const st = await stat(resolvedPath);
            return { ok: true as const, bytes: st.size };
          },
        });
        if (!editEffect.result.ok) {
          const elapsedMs = performance.now() - started;
          const failMsg = editEffect.result.error ?? `Failed surgical ${edit.op} on ${resolvedPath}.`;
          return buildVerifiedLeafOutcome({
            ok: false,
            rawSummary: failMsg,
            actionSignature: `${ctx.capability}:${phase}:surgical-edit-failed`,
            elapsedMs,
            receipts: [
              ...receipts,
              buildMissionVerifiedToolReceipt({
                tool: "write_file",
                input: JSON.stringify({ path: resolvedPath, op: edit.op }),
                result: failMsg,
                outcome: "failed",
                ms: Math.round(elapsedMs),
              }),
            ],
            errorMessage: failMsg,
          });
        }
        writtenPaths.push(resolvedPath);
        receipts.push(
          buildMissionVerifiedToolReceipt({
            tool: "write_file",
            input: JSON.stringify({ path: resolvedPath, op: edit.op }),
            result: `Updated (${edit.op}) ${resolvedPath} (${editEffect.result.bytes} bytes, replayed=${String(editEffect.replayedFromLedger)}).`,
            outcome: "done",
            ms: Math.round(performance.now() - started),
          }),
        );
      }
      return buildVerifiedLeafOutcome({
        ok: true,
        rawSummary: `Wrote ${writtenPaths.length} file(s): ${writtenPaths.join(", ")}.`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs: performance.now() - started,
        receipts,
        writtenPaths,
      });
    }

    // 3b. Real scoped command execution inside envelope
    if (command) {
      ctx.assertCommandAllowed(command);
      const cmdRes = await ctx.executeNonIdempotentEffect({
        idempotencyKey: `${ctx.missionId}:${ctx.nodeId}:cmd:${createHash("sha256").update(command).digest("hex").slice(0, 12)}`,
        effectKind: phase === "external_submit" ? "external_submit" : "command_exec",
        target: allowedRoot,
        payload: { command, cwd: allowedRoot, phase },
        reversible: phase !== "external_submit",
        execute: async () => {
          const out = await execCmd(command, { cwd: allowedRoot, timeoutMs: 60_000 });
          return {
            exitCode: out.exitCode,
            timedOut: out.timedOut,
            output: withoutSecrets(out.output).slice(0, 1_000),
          };
        },
      });
      const elapsedMs = performance.now() - started;
      const ok = cmdRes.result.exitCode === 0 && !cmdRes.result.timedOut;
      const receipt = buildMissionVerifiedToolReceipt({
        tool: "run_command",
        input: JSON.stringify({ command, cwd: allowedRoot }),
        result: ok
          ? `Command exited with code 0: ${cmdRes.result.output.slice(0, 220)}`
          : `Command failed (exit=${cmdRes.result.exitCode}, timedOut=${String(cmdRes.result.timedOut)}): ${cmdRes.result.output.slice(0, 220)}`,
        outcome: ok ? "done" : "failed",
        ms: Math.round(elapsedMs),
      });
      return buildVerifiedLeafOutcome({
        ok,
        rawSummary: ok
          ? `Ran scoped command in ${allowedRoot} (exit 0, replayed=${String(cmdRes.replayedFromLedger)}).`
          : `Scoped command failed (exit ${cmdRes.result.exitCode}): ${cmdRes.result.output.slice(0, 180)}`,
        actionSignature: `${ctx.capability}:${phase}`,
        elapsedMs,
        receipts: [receipt],
        ...(ok ? {} : { errorMessage: `Command exited with code ${cmdRes.result.exitCode}` }),
      });
    }

    // 3c. Real hybrid mission step (e.g. approved external_submit / MCP / browser / IDE action)
    const hybridStepRaw = ctx.scopedInputs["missionStep"];
    if (
      deps.executeHybridStep &&
      hybridStepRaw &&
      typeof hybridStepRaw === "object" &&
      !Array.isArray(hybridStepRaw)
    ) {
      const rec = hybridStepRaw as Record<string, unknown>;
      const kind = asString(rec["kind"], 32);
      if (kind === "command" || kind === "mcp" || kind === "browser" || kind === "ide" || kind === "chat") {
        const stepCmd = asString(rec["command"], 1_000);
        if (stepCmd) ctx.assertCommandAllowed(stepCmd);
        const executeHybrid = deps.executeHybridStep;
        const ac = new AbortController();
        const stepEffect = await ctx.executeNonIdempotentEffect({
          idempotencyKey: `${ctx.missionId}:${ctx.nodeId}:hybrid:${kind}`,
          effectKind: phase === "external_submit" ? "external_submit" : `hybrid_${kind}`,
          target: asString(rec["title"], 120) ?? ctx.nodeTitle,
          payload: { kind, phase, ...(stepCmd ? { command: stepCmd } : {}) },
          reversible: phase !== "external_submit",
          execute: async () =>
            executeHybrid(
              {
                kind,
                title: asString(rec["title"], 160) ?? ctx.nodeTitle,
                ...(asString(rec["command"], 1_000) ? { command: asString(rec["command"], 1_000) } : {}),
                ...(rec["toolCall"] && typeof rec["toolCall"] === "object" && !Array.isArray(rec["toolCall"])
                  ? { toolCall: rec["toolCall"] as { tool: string; args: Record<string, unknown> } }
                  : {}),
              },
              ac.signal,
            ),
        });
        const elapsedMs = performance.now() - started;
        const receipt = buildMissionVerifiedToolReceipt({
          tool: kind === "command" ? "run_command" : kind,
          input: JSON.stringify({ kind, title: ctx.nodeTitle }),
          result: withoutSecrets(stepEffect.result.output).slice(0, 300),
          outcome: stepEffect.result.ok ? "done" : "failed",
          ms: Math.round(elapsedMs),
        });
        return buildVerifiedLeafOutcome({
          ok: stepEffect.result.ok,
          rawSummary: stepEffect.result.ok
            ? `Executed ${kind} step "${ctx.nodeTitle}" (replayed=${String(stepEffect.replayedFromLedger)}).`
            : `Step "${ctx.nodeTitle}" failed: ${withoutSecrets(stepEffect.result.output).slice(0, 180)}`,
          actionSignature: `${ctx.capability}:${phase}`,
          elapsedMs,
          receipts: [receipt],
          ...(stepEffect.result.ok ? {} : { errorMessage: stepEffect.result.output.slice(0, 200) }),
        });
      }
    }

    // 3d. Explicit artifact write ONLY when `artifactPath` was actually requested by the mission spec.
    const explicitArtifactRel = asString(ctx.scopedInputs["artifactPath"], 240);
    if (!explicitArtifactRel) {
      const elapsedMs = performance.now() - started;
      return {
        ok: true,
        skipped: true,
        summary: `Skipped "${ctx.nodeTitle}" (${ctx.capability}): no executable script, edits, command, missionStep, or artifactPath was supplied.`,
        actionSignature: `${ctx.capability}:${phase}:skipped`,
        durationVirtualMs: Math.max(1, Math.round(elapsedMs)),
        tokensUsed: 0,
        lanCallsUsed: 0,
        verifiedReceipts: [],
      };
    }

    const targetArtifact = ctx.assertWriteWithinEnvelope(
      isAbsolute(explicitArtifactRel) ? explicitArtifactRel : join(allowedRoot, explicitArtifactRel),
    );
    const effect = await ctx.executeNonIdempotentEffect({
      idempotencyKey: `${ctx.missionId}:${ctx.nodeId}:artifact`,
      effectKind: phase === "external_submit" ? "external_submit" : "cow_milestone",
      target: targetArtifact,
      payload: {
        missionId: ctx.missionId,
        nodeId: ctx.nodeId,
        phase,
        fingerprint: ctx.groundTruthWorkspaceFingerprint,
      },
      reversible: phase !== "external_submit",
      execute: async () => {
        await mkdir(dirname(targetArtifact), { recursive: true });
        const body = JSON.stringify(
          {
            schema: "astra.htn.checkpoint.v1",
            missionId: ctx.missionId,
            nodeId: ctx.nodeId,
            capability: ctx.capability,
            phase,
            workspaceFingerprint: ctx.groundTruthWorkspaceFingerprint,
            writtenAt: new Date().toISOString(),
          },
          null,
          2,
        );
        await writeFile(targetArtifact, `${body}\n`, { encoding: "utf8", mode: 0o600 });
        const st = await stat(targetArtifact);
        const digest = createHash("sha256").update(body).digest("hex");
        return { path: targetArtifact, bytes: st.size, sha256: digest };
      },
    });
    const elapsedMs = performance.now() - started;
    const receipt = buildMissionVerifiedToolReceipt({
      tool: "write_file",
      input: JSON.stringify({ path: targetArtifact }),
      result: `Saved ${targetArtifact} (${effect.result.bytes} bytes, sha256:${effect.result.sha256.slice(0, 16)}).`,
      outcome: "done",
      ms: Math.round(elapsedMs),
    });
    return buildVerifiedLeafOutcome({
      ok: true,
      rawSummary: `Saved ${targetArtifact} (${effect.result.bytes} bytes, replayed=${String(effect.replayedFromLedger)}, ws=${ctx.groundTruthWorkspaceFingerprint.slice(0, 10)}).`,
      actionSignature: `${ctx.capability}:${phase}`,
      elapsedMs,
      receipts: [receipt],
      writtenPaths: [targetArtifact],
      lanCallsUsed: 0,
    });
  };
}
