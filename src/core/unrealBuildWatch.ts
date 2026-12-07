import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  isPathInsideWorkspace,
  resolveCanonicalPathSync,
  type IdeBridgeServer,
  type IdeOpenLocationResponse,
} from "./ideBridge.ts";
import type {
  ProactiveEvaluationResult,
  ProactiveTuningEngine,
} from "./proactiveTuning.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  discoverUnrealProjectsInRoots,
  findEnclosingUnrealProject,
  type SharedAttention,
} from "./sharedAttention.ts";

/**
 * Unreal Engine Red-Build Diagnosis, Log Parser & Next-Build Watcher.
 *
 * Parses real Unreal Build Tool (UBT), Unreal Header Tool (UHT), MSVC, and Clang/GCC
 * build logs to isolate the first root-cause project source error (skipping trailing
 * UBT summary noise), navigates VS Code directly to `file:line:column` via the
 * workspace-contained `IdeBridgeServer.openLocation(...)`, updates `SharedAttention`,
 * and watches `Saved/Logs/` for the next build run routed through `ProactiveTuningEngine`.
 */

export const MAX_UNREAL_LOG_TAIL_BYTES = 2 * 1024 * 1024;

/**
 * Reads at most the trailing `maxBytes` (default 2 MiB) of a UE5 build log so multi-hundred-MB
 * `Saved/Logs/*.log` files never spike memory. When seeking mid-file, skips any partial first line.
 */
async function readLogTail(filePath: string, maxBytes = MAX_UNREAL_LOG_TAIL_BYTES): Promise<string> {
  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const size = info.size;
    if (size <= 0) return "";
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } finally {
    await fh.close();
  }
}

export type UnrealBuildPhase = "UHT" | "UBT" | "Compile" | "Link";
export type UnrealBuildStatus = "red" | "green" | "unknown";

export interface UnrealBuildError {
  file: string;
  relativeFile?: string;
  line: number;
  column: number;
  code?: string;
  message: string;
  phase: UnrealBuildPhase;
  inProject: boolean;
  rawLine: string;
}

export interface UnrealBuildParseResult {
  status: UnrealBuildStatus;
  firstError: UnrealBuildError | null;
  errors: UnrealBuildError[];
  warningsCount: number;
  summaryLine?: string;
  buildSegmentHash: string;
  segmentStartLine: number;
  segmentHeaderLine: string;
  segmentLineCount: number;
}

export interface UnrealProjectInfo {
  projectName: string;
  projectPath: string;
  projectDir: string;
  logsDir: string;
  source: "shared_attention" | "ide_bridge" | "workspace_scan" | "explicit";
}

export interface DetectUnrealProjectContext {
  explicitProjectPath?: string;
  sharedAttention?: SharedAttention;
  ideBridge?: Pick<IdeBridgeServer, "listWorkspaces">;
  allowedWorkspaces?: readonly string[];
}

export interface UnrealWatchedBuildEvent {
  project: UnrealProjectInfo;
  logFile: string;
  parseResult: UnrealBuildParseResult;
  evaluation?: ProactiveEvaluationResult;
}

export interface WatchNextBuildOptions {
  projectPath: string;
  proactiveEngine?: ProactiveTuningEngine;
  sharedAttention?: SharedAttention;
  pollIntervalMs?: number;
  /** Optional explicit log filename filter (defaults to all `*.log` inside `Saved/Logs/`). */
  logFileName?: string;
  onBuildDetected?: (event: UnrealWatchedBuildEvent) => void;
}

export interface DiagnoseRedBuildContext {
  utterance?: string;
  projectPath?: string;
  logPath?: string;
  sharedAttention?: SharedAttention;
  ideBridge?: Pick<IdeBridgeServer, "listWorkspaces" | "openLocation">;
  proactiveEngine?: ProactiveTuningEngine;
  allowedWorkspaces?: readonly string[];
  /** Start watching `Saved/Logs/` for the next build run automatically (default: true when `proactiveEngine` is given). */
  watchNext?: boolean;
  pollIntervalMs?: number;
  onNextBuild?: (event: UnrealWatchedBuildEvent) => void;
}

export interface UnrealRedBuildDiagnosis {
  ok: boolean;
  status: UnrealBuildStatus;
  project: UnrealProjectInfo | null;
  logFile?: string;
  parseResult?: UnrealBuildParseResult;
  firstError: UnrealBuildError | null;
  navigation?: IdeOpenLocationResponse;
  attentionSummary: string;
  summary: string;
  watcher?: UnrealBuildWatcher;
  reason?: string;
}

// ---------- Log Cleaning & Build Segment Extraction ----------

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** Strips optional UE timestamp/frame/category prefixes (`[2026.12.07-13.50.01:123][  0]LogCompile: `). */
function stripUeLogPrefix(line: string): string {
  return line
    .replace(/^\s*\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]/, "")
    .replace(/^\s*Log[A-Za-z0-9_]+:\s*(?:(?:Display|Warning|Error|Verbose):\s*)?/, "")
    .trim();
}

const BUILD_START_MARKER_RE =
  /^(?:Running\s+UnrealBuildTool\b|Building\s+[A-Za-z0-9_.-]+(?:\s+Editor)?(?:\.\.\.|\s|$)|Using\s+bundled\s+DotNet\b|Starting\s+Live\s+Coding\b|---\s*Build\s+started\b|===\s*Build\s+started\b|Compile\s+started\b)/i;

const SUMMARY_NOISE_RE =
  /^(?:ERROR:\s*(?:Failed\s+to\s+produce\s+item|Build\s+failed|UnrealBuildTool\s+failed|Compilation\s+failed|Unhandled\s+exception)|BUILD\s+FAILED\b|Result:\s*Failed\b|UnrealBuildTool\s+failed\b|Compilation\s+failed\b|Total\s+execution\s+time:|Error:\s*Failed\s+to\s+generate\s+code\b|\d+\s+errors?\s+generated\.|fatal\s+error:\s+too\s+many\s+errors\s+emitted)/i;

const RED_STATUS_RE =
  /\b(?:BUILD\s+FAILED|Result:\s*Failed|ERROR:\s*Failed\s+to\s+produce\s+item|UnrealBuildTool\s+failed|OtherCompilationError|Live\s+coding\s+failed|Compilation\s+failed)\b/i;

const GREEN_STATUS_RE =
  /\b(?:BUILD\s+SUCCESSFUL|Result:\s*Succeeded|Live\s+coding\s+succeeded|0\s+error\(s\)|Deploy\s+time:|Total\s+execution\s+time:)\b/i;

const UHT_CONTEXT_RE =
  /\b(?:UnrealHeaderTool|Parsing\s+headers\s+for|Reflection\s+code\s+generated|UCLASS|UPROPERTY|UFUNCTION|USTRUCT|UENUM|UINTERFACE|GENERATED_BODY)\b/i;

const LINK_CONTEXT_RE = /\b(?:Linking\s+|ld\.lld|lld-link|link\.exe|LNK\d{4})\b/i;

const ENGINE_PATH_RE =
  /(?:^|[/\\])(?:Engine[/\\]Source|UnrealEngine[/\\]Engine|UE_\d+\.\d+[/\\]Engine|Program\s+Files[/\\]Epic\s+Games|usr[/\\]include|usr[/\\]lib)[/\\]/i;

// MSVC: `C:\Proj\Source\MyGame\PlayerHealth.cpp(42): error C2065: ...` or `(42,15)`
const MSVC_ERROR_RE =
  /^(.+?\.(?:cpp|cc|cxx|c|h|hpp|inl|ixx|cs))\((\d+)(?:,(\d+))?\)\s*:\s*(?:fatal\s+)?error(?:\s+([A-Z]+\d+))?\s*:\s*(.+)$/i;

// UHT: `Source/MyGame/PlayerHealth.h(18): Error: Unrecognized type ...` or `Error: path.h(18) : ...`
const UHT_PREFIX_ERROR_RE =
  /^Error:\s+(.+?\.(?:h|hpp|inl))\((\d+)(?:,(\d+))?\)\s*:\s*(.+)$/i;

// Clang / GCC: `/abs/or/rel/PlayerHealth.cpp:14:9: error: use of undeclared identifier 'MaxShield'`
const CLANG_ERROR_RE =
  /^(.+?\.(?:cpp|cc|cxx|c|h|hpp|inl|ixx|cs)):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?error:\s*(.+)$/i;

// MSVC Linker: `PlayerHealth.cpp.obj : error LNK2019: unresolved external symbol ...`
const MSVC_LINK_ERROR_RE =
  /^(.+?\.(?:obj|o|lib|a))\s*:\s*(?:fatal\s+)?error\s+(LNK\d+)\s*:\s*(.+)$/i;

// LLD Linker: `ld.lld: error: undefined symbol: ...`
const LLD_LINK_ERROR_RE = /^(?:ld\.lld|lld-link|ld):\s*error:\s*(.+)$/i;

function extractLatestBuildSegmentInfo(logText: string): {
  segment: string;
  startLine: number;
  headerLine: string;
} {
  const clean = stripAnsi(logText);
  const lines = clean.split(/\r?\n/);
  let lastStart = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripUeLogPrefix(lines[i] ?? "");
    if (BUILD_START_MARKER_RE.test(stripped)) {
      lastStart = i;
    }
  }
  const slice = lines.slice(lastStart);
  return {
    segment: slice.join("\n"),
    startLine: lastStart,
    headerLine: (slice[0] ?? "").trim(),
  };
}

/**
 * Extracts the latest build run segment from a log file that may contain multiple
 * appended Unreal builds.
 */
export function extractLatestBuildSegment(logText: string): string {
  return extractLatestBuildSegmentInfo(logText).segment;
}

function classifyErrorPath(
  rawFile: string,
  projectDir?: string,
): { file: string; relativeFile?: string; inProject: boolean } {
  const trimmed = rawFile.trim().replace(/^["']|["']$/g, "");
  const isEnginePath = ENGINE_PATH_RE.test(trimmed);

  if (projectDir) {
    const canonProjDir = resolveCanonicalPathSync(resolve(projectDir)).path;
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
    let candidatePath: string;
    if (isAbsolute(trimmed)) {
      candidatePath = trimmed;
    } else if (isWinAbs) {
      // Cross-platform log parsing (e.g. parsing Windows MSVC logs on Linux unit tests)
      const norm = trimmed.replace(/\\/g, "/");
      const projNorm = canonProjDir.replace(/\\/g, "/");
      const inProj =
        !isEnginePath &&
        (norm.toLowerCase().startsWith(`${projNorm.toLowerCase()}/`) ||
          /(?:^|\/)(?:Source|Plugins)\//i.test(norm));
      const relIdx = norm.search(/(?:^|\/)(?:Source|Plugins)\//i);
      const rel = relIdx >= 0 ? norm.slice(relIdx).replace(/^\//, "") : basename(norm);
      return {
        file: trimmed,
        ...(inProj ? { relativeFile: rel } : {}),
        inProject: inProj,
      };
    } else {
      candidatePath = join(canonProjDir, trimmed);
    }

    const canon = resolveCanonicalPathSync(resolve(candidatePath));
    if (!canon.loop && isPathInsideWorkspace(canon.path, canonProjDir) && !isEnginePath) {
      return {
        file: canon.path,
        relativeFile: relative(canonProjDir, canon.path).replace(/\\/g, "/"),
        inProject: true,
      };
    }
    return {
      file: canon.loop ? trimmed : canon.path,
      inProject: false,
    };
  }

  const norm = trimmed.replace(/\\/g, "/");
  const relIdx = norm.search(/(?:^|\/)(?:Source|Plugins)\//i);
  const inProj = !isEnginePath && (relIdx >= 0 || !isAbsolute(trimmed));
  return {
    file: trimmed,
    ...(relIdx >= 0 ? { relativeFile: norm.slice(relIdx).replace(/^\//, "") } : {}),
    inProject: inProj,
  };
}

/**
 * Parses real Unreal Engine UBT / UHT / MSVC / Clang / Linker build output and isolates
 * the **first relevant root-cause error**, skipping trailing summary lines like
 * `ERROR: Failed to produce item` or `BUILD FAILED` and preferring project source files
 * over cascading engine headers.
 */
export function parseUnrealBuildLog(
  logText: string,
  options?: { projectDir?: string },
): UnrealBuildParseResult {
  const { segment, startLine, headerLine } = extractLatestBuildSegmentInfo(logText);
  const segmentHash = createHash("sha256").update(segment, "utf8").digest("hex").slice(0, 16);
  const lines = segment.split(/\r?\n/);

  const concreteErrors: UnrealBuildError[] = [];
  let warningsCount = 0;
  let summaryLine: string | undefined;
  let sawUhtContext = false;
  let sawLinkContext = false;
  let sawRedStatus = false;
  let sawGreenStatus = false;

  for (const raw of lines) {
    const trimmed = stripUeLogPrefix(raw);
    if (!trimmed) continue;

    if (UHT_CONTEXT_RE.test(trimmed)) sawUhtContext = true;
    if (LINK_CONTEXT_RE.test(trimmed)) sawLinkContext = true;
    if (/\bwarning(?:\s+[A-Z]+\d+)?\s*:/i.test(trimmed)) {
      warningsCount += 1;
    }

    if (SUMMARY_NOISE_RE.test(trimmed)) {
      if (!summaryLine || /Failed\s+to\s+produce\s+item|BUILD\s+FAILED|Result:\s*Failed/i.test(trimmed)) {
        summaryLine = withoutSecrets(trimmed).slice(0, 300);
      }
      if (RED_STATUS_RE.test(trimmed)) sawRedStatus = true;
      if (GREEN_STATUS_RE.test(trimmed) && !RED_STATUS_RE.test(trimmed)) sawGreenStatus = true;
      continue;
    }

    if (RED_STATUS_RE.test(trimmed)) sawRedStatus = true;
    if (GREEN_STATUS_RE.test(trimmed) && !RED_STATUS_RE.test(trimmed)) sawGreenStatus = true;

    // 1. UHT prefix style: `Error: path/Header.h(18): ...`
    const uhtPrefix = UHT_PREFIX_ERROR_RE.exec(trimmed);
    if (uhtPrefix?.[1] && uhtPrefix[2] && uhtPrefix[4]) {
      const pathInfo = classifyErrorPath(uhtPrefix[1], options?.projectDir);
      concreteErrors.push({
        ...pathInfo,
        line: Math.max(1, Number.parseInt(uhtPrefix[2], 10)),
        column: uhtPrefix[3] ? Math.max(1, Number.parseInt(uhtPrefix[3], 10)) : 1,
        code: "UHT",
        message: withoutSecrets(uhtPrefix[4].trim()).slice(0, 500),
        phase: "UHT",
        rawLine: withoutSecrets(trimmed).slice(0, 500),
      });
      continue;
    }

    // 2. MSVC or UHT suffix style: `file.cpp(42): error C2065: ...` or `file.h(18): Error: ...`
    const msvcMatch = MSVC_ERROR_RE.exec(trimmed);
    if (msvcMatch?.[1] && msvcMatch[2] && msvcMatch[5]) {
      const rawFile = msvcMatch[1];
      const lineNum = Math.max(1, Number.parseInt(msvcMatch[2], 10));
      const colNum = msvcMatch[3] ? Math.max(1, Number.parseInt(msvcMatch[3], 10)) : 1;
      const code = msvcMatch[4]?.trim();
      const msg = withoutSecrets(msvcMatch[5].trim()).slice(0, 500);
      const isUht =
        !code &&
        /\.(?:h|hpp|inl)$/i.test(rawFile) &&
        (sawUhtContext || UHT_CONTEXT_RE.test(msg) || /\bError:\s*/.test(trimmed));
      const phase: UnrealBuildPhase = isUht ? "UHT" : "Compile";
      const pathInfo = classifyErrorPath(rawFile, options?.projectDir);
      concreteErrors.push({
        ...pathInfo,
        line: lineNum,
        column: colNum,
        ...(code ? { code } : isUht ? { code: "UHT" } : {}),
        message: msg,
        phase,
        rawLine: withoutSecrets(trimmed).slice(0, 500),
      });
      continue;
    }

    // 3. Clang / GCC compiler or UHT colon style: `file.cpp:14:9: error: ...`
    const clangMatch = CLANG_ERROR_RE.exec(trimmed);
    if (clangMatch?.[1] && clangMatch[2] && clangMatch[4]) {
      const rawFile = clangMatch[1];
      const lineNum = Math.max(1, Number.parseInt(clangMatch[2], 10));
      const colNum = clangMatch[3] ? Math.max(1, Number.parseInt(clangMatch[3], 10)) : 1;
      const rawMsg = withoutSecrets(clangMatch[4].trim()).slice(0, 500);
      const flagCode = /\[(-[A-Za-z0-9_=-]+)\]\s*$/.exec(rawMsg)?.[1];
      const isUht =
        !flagCode &&
        /\.(?:h|hpp|inl)$/i.test(rawFile) &&
        (sawUhtContext || UHT_CONTEXT_RE.test(rawMsg));
      const phase: UnrealBuildPhase = isUht ? "UHT" : "Compile";
      const pathInfo = classifyErrorPath(rawFile, options?.projectDir);
      concreteErrors.push({
        ...pathInfo,
        line: lineNum,
        column: colNum,
        ...(flagCode ? { code: flagCode } : isUht ? { code: "UHT" } : {}),
        message: rawMsg,
        phase,
        rawLine: withoutSecrets(trimmed).slice(0, 500),
      });
      continue;
    }

    // 4. Linker errors (`LNK2019`, `ld.lld`)
    const msvcLink = MSVC_LINK_ERROR_RE.exec(trimmed);
    if (msvcLink?.[1] && msvcLink[2] && msvcLink[3]) {
      concreteErrors.push({
        file: msvcLink[1].trim(),
        line: 1,
        column: 1,
        code: msvcLink[2].trim(),
        message: withoutSecrets(msvcLink[3].trim()).slice(0, 500),
        phase: "Link",
        inProject: true,
        rawLine: withoutSecrets(trimmed).slice(0, 500),
      });
      continue;
    }

    const lldLink = LLD_LINK_ERROR_RE.exec(trimmed);
    if (lldLink?.[1]) {
      concreteErrors.push({
        file: "",
        line: 1,
        column: 1,
        code: "LINK",
        message: withoutSecrets(lldLink[1].trim()).slice(0, 500),
        phase: "Link",
        inProject: true,
        rawLine: withoutSecrets(trimmed).slice(0, 500),
      });
      continue;
    }
  }

  // Prefer the FIRST concrete project source error over engine headers or summary noise.
  const projectErrors = concreteErrors.filter((e) => e.inProject && e.file.length > 0);
  const fileErrors = concreteErrors.filter((e) => e.file.length > 0);
  const firstError = projectErrors[0] ?? fileErrors[0] ?? concreteErrors[0] ?? null;

  let status: UnrealBuildStatus = "unknown";
  if (concreteErrors.length > 0 || sawRedStatus) {
    status = "red";
  } else if (sawGreenStatus) {
    status = "green";
  }

  // If build failed with only a summary line and zero concrete file errors, surface a UBT error.
  let effectiveFirstError = firstError;
  if (!effectiveFirstError && status === "red" && summaryLine) {
    effectiveFirstError = {
      file: "",
      line: 1,
      column: 1,
      code: sawLinkContext ? "LINK" : sawUhtContext ? "UHT" : "UBT",
      message: summaryLine,
      phase: sawLinkContext ? "Link" : sawUhtContext ? "UHT" : "UBT",
      inProject: false,
      rawLine: summaryLine,
    };
  }

  return {
    status,
    firstError: effectiveFirstError,
    errors: concreteErrors,
    warningsCount,
    ...(summaryLine ? { summaryLine } : {}),
    buildSegmentHash: segmentHash,
    segmentStartLine: startLine,
    segmentHeaderLine: headerLine,
    segmentLineCount: lines.length,
  };
}

// ---------- Project & Log Discovery ----------

function makeProjectInfo(
  uprojectPath: string,
  source: UnrealProjectInfo["source"],
): UnrealProjectInfo | null {
  if (!uprojectPath || !uprojectPath.toLowerCase().endsWith(".uproject")) return null;
  const canon = resolveCanonicalPathSync(resolve(uprojectPath));
  if (canon.loop || !existsSync(canon.path)) return null;
  const projectDir = dirname(canon.path);
  return {
    projectName: basename(canon.path).replace(/\.uproject$/i, ""),
    projectPath: canon.path,
    projectDir,
    logsDir: join(projectDir, "Saved", "Logs"),
    source,
  };
}

/**
 * Identifies the active Unreal `.uproject` from Shared Attention (active Unreal Editor
 * window title or pinned target), open `IdeBridgeServer` workspaces, or allowed workspace roots.
 */
export function detectActiveUnrealProject(
  ctx: DetectUnrealProjectContext,
): UnrealProjectInfo | null {
  const allowed = (ctx.allowedWorkspaces ?? []).map((w) => resolveCanonicalPathSync(resolve(w)).path);
  const isAllowed = (p: string): boolean =>
    allowed.length === 0 || allowed.some((root) => isPathInsideWorkspace(p, root));

  if (ctx.explicitProjectPath) {
    const info = makeProjectInfo(ctx.explicitProjectPath, "explicit");
    if (info && isAllowed(info.projectPath)) return info;
    return null;
  }

  const ideWorkspaces = ctx.ideBridge?.listWorkspaces() ?? [];
  const scanRoots = [...new Set([...allowed, ...ideWorkspaces])];

  // 1. Shared Attention (pinned target or current active Unreal Editor / paired IDE target)
  if (ctx.sharedAttention) {
    if (scanRoots.length > 0) {
      ctx.sharedAttention.refreshDiscoveredProjects(scanRoots);
    }
    const state = ctx.sharedAttention.getState();
    const ordered = [
      ...(state.pinnedTarget ? [state.pinnedTarget] : []),
      ...(state.current ? [state.current] : []),
      ...state.candidates,
    ];
    for (const target of ordered) {
      if (target.projectPath && isAllowed(target.projectPath)) {
        const info = makeProjectInfo(target.projectPath, "shared_attention");
        if (info) return info;
      }
      if (target.projectName) {
        const resolved = ctx.sharedAttention.findProjectByName(target.projectName);
        if (resolved && isAllowed(resolved)) {
          const info = makeProjectInfo(resolved, "shared_attention");
          if (info) return info;
        }
      }
      if (target.file) {
        const enclosing = findEnclosingUnrealProject(target.file, scanRoots);
        if (enclosing && isAllowed(enclosing)) {
          const info = makeProjectInfo(enclosing, "shared_attention");
          if (info) return info;
        }
      }
    }
  }

  // 2. Connected IDE open workspaces
  if (ideWorkspaces.length > 0) {
    const fromIde = discoverUnrealProjectsInRoots(ideWorkspaces);
    for (const p of fromIde) {
      if (isAllowed(p)) {
        const info = makeProjectInfo(p, "ide_bridge");
        if (info) return info;
      }
    }
  }

  // 3. Allowed workspace roots scan
  if (allowed.length > 0) {
    const fromRoots = discoverUnrealProjectsInRoots(allowed);
    for (const p of fromRoots) {
      const info = makeProjectInfo(p, "workspace_scan");
      if (info) return info;
    }
  }

  return null;
}

/** Finds the latest `.log` file inside `<projectDir>/Saved/Logs/` (strictly contained). */
export async function findLatestUnrealBuildLog(
  projectDir: string,
  explicitLogPath?: string,
): Promise<string | null> {
  const canonProjectDir = resolveCanonicalPathSync(resolve(projectDir)).path;

  if (explicitLogPath) {
    const abs = isAbsolute(explicitLogPath)
      ? explicitLogPath
      : join(canonProjectDir, explicitLogPath);
    if (!isPathInsideWorkspace(abs, canonProjectDir)) {
      throw new Error("Refused reading Unreal build log outside the project directory.");
    }
    const canon = resolveCanonicalPathSync(resolve(abs));
    if (canon.loop || !isPathInsideWorkspace(canon.path, canonProjectDir)) {
      throw new Error("Refused reading Unreal build log outside the project directory.");
    }
    return existsSync(canon.path) ? canon.path : null;
  }

  const logsDir = join(canonProjectDir, "Saved", "Logs");
  if (!existsSync(logsDir)) return null;

  let entries;
  try {
    entries = readdirSync(logsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".log")) continue;
    const full = join(logsDir, entry.name);
    if (!isPathInsideWorkspace(full, canonProjectDir)) continue;
    try {
      const st = statSync(full);
      candidates.push({ path: full, mtimeMs: st.mtimeMs });
    } catch {
      // skip disappeared file
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  for (const cand of candidates) {
    try {
      const text = await readLogTail(cand.path);
      if (parseUnrealBuildLog(text, { projectDir: canonProjectDir }).status !== "unknown") {
        return cand.path;
      }
    } catch {
      // try next
    }
  }

  return candidates[0]?.path ?? null;
}

// ---------- Next-Build Watcher (`Saved/Logs/` via `fs.watch` + polling fallback) ----------

interface LogBaseline {
  size: number;
  mtimeMs: number;
  buildSegmentHash: string;
  segmentStartLine: number;
  segmentHeaderLine: string;
  status: UnrealBuildStatus;
}

export class UnrealBuildWatcher {
  private readonly project: UnrealProjectInfo;
  private readonly options: WatchNextBuildOptions;
  private readonly baselines = new Map<string, LogBaseline>();
  private readonly pollIntervalMs: number;
  private fsWatcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private recheckRequested = false;
  private running = false;

  constructor(project: UnrealProjectInfo, options: WatchNextBuildOptions) {
    this.project = project;
    this.options = options;
    this.pollIntervalMs = Math.max(50, Math.round(options.pollIntervalMs ?? 250));
  }

  get active(): boolean {
    return this.running;
  }

  get projectInfo(): UnrealProjectInfo {
    return { ...this.project };
  }

  private listMatchingLogs(): string[] {
    if (!existsSync(this.project.logsDir)) return [];
    let entries;
    try {
      entries = readdirSync(this.project.logsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".log")) continue;
      if (this.options.logFileName && entry.name !== this.options.logFileName) continue;
      const full = join(this.project.logsDir, entry.name);
      if (!isPathInsideWorkspace(full, this.project.projectDir)) continue;
      out.push(full);
    }
    return out;
  }

  private async snapshotBaseline(): Promise<void> {
    for (const file of this.listMatchingLogs()) {
      try {
        const st = statSync(file);
        const text = await readLogTail(file);
        const parsed = parseUnrealBuildLog(text, { projectDir: this.project.projectDir });
        this.baselines.set(file, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          buildSegmentHash: parsed.buildSegmentHash,
          segmentStartLine: parsed.segmentStartLine,
          segmentHeaderLine: parsed.segmentHeaderLine,
          status: parsed.status,
        });
      } catch {
        // ignore transient read error
      }
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.snapshotBaseline();

    if (existsSync(this.project.logsDir)) {
      try {
        this.fsWatcher = watch(this.project.logsDir, () => {
          void this.checkNow();
        });
        this.fsWatcher.unref();
        this.fsWatcher.on("error", () => {
          // Polling fallback keeps watching reliably.
        });
      } catch {
        // Polling fallback handles environments without inotify/FSEvents watches.
      }
    }

    this.pollTimer = setInterval(() => {
      void this.checkNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  /** Inspects `Saved/Logs/` immediately for any newly completed red/green build runs. */
  async checkNow(): Promise<UnrealWatchedBuildEvent[]> {
    if (!this.running) return [];
    if (this.checking) {
      this.recheckRequested = true;
      return [];
    }
    this.checking = true;
    const detected: UnrealWatchedBuildEvent[] = [];

    try {
      do {
        this.recheckRequested = false;
        for (const file of this.listMatchingLogs()) {
          let st;
          try {
            st = statSync(file);
          } catch {
            continue;
          }
          const prev = this.baselines.get(file);
          if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
            continue;
          }

          let text: string;
          try {
            text = await readLogTail(file);
          } catch {
            continue;
          }

          const parsed = parseUnrealBuildLog(text, { projectDir: this.project.projectDir });
          const nextBaseline: LogBaseline = {
            size: st.size,
            mtimeMs: st.mtimeMs,
            buildSegmentHash: parsed.buildSegmentHash,
            segmentStartLine: parsed.segmentStartLine,
            segmentHeaderLine: parsed.segmentHeaderLine,
            status: parsed.status,
          };

          const sameSegment =
            prev !== undefined &&
            prev.buildSegmentHash === parsed.buildSegmentHash &&
            (prev.segmentStartLine === parsed.segmentStartLine || st.size > MAX_UNREAL_LOG_TAIL_BYTES);
          if (sameSegment) {
            this.baselines.set(file, nextBaseline);
            continue;
          }

          if (parsed.status === "unknown") {
            this.baselines.set(file, nextBaseline);
            continue;
          }

          // Suppress duplicate emissions when trailing summary lines arrive for an already-emitted build run.
          const sameStreamedBuildRun =
            prev !== undefined &&
            prev.status === parsed.status &&
            prev.segmentStartLine === parsed.segmentStartLine &&
            prev.segmentHeaderLine === parsed.segmentHeaderLine &&
            st.size >= prev.size;
          if (sameStreamedBuildRun) {
            this.baselines.set(file, nextBaseline);
            continue;
          }

          this.baselines.set(file, nextBaseline);

          if (parsed.status === "red" && parsed.firstError?.file && this.options.sharedAttention) {
            this.options.sharedAttention.setUnrealBuildContext({
              projectPath: this.project.projectPath,
              file: parsed.firstError.file,
              line: parsed.firstError.line,
              column: parsed.firstError.column,
            });
          }

          let evaluation: ProactiveEvaluationResult | undefined;
          if (this.options.proactiveEngine) {
            const err = parsed.firstError;
            const loc = err
              ? `${err.relativeFile ?? basename(err.file)}:${err.line}:${err.column}`
              : "";
            const summary =
              parsed.status === "red"
                ? err
                  ? `${this.project.projectName} (${err.phase}) failed at ${loc}: ${err.message}`
                  : `${this.project.projectName} build failed.`
                : `${this.project.projectName} build succeeded (green).`;
            evaluation = this.options.proactiveEngine.evaluateEvent({
              category: "build_result",
              title:
                parsed.status === "red"
                  ? `${this.project.projectName} build failed`
                  : `${this.project.projectName} build succeeded`,
              summary,
              streakKey: this.project.projectName,
              outcome: parsed.status,
              metadata: {
                projectName: this.project.projectName,
                projectPath: this.project.projectPath,
                logFile: file,
                ...(err
                  ? {
                      file: err.file,
                      relativeFile: err.relativeFile,
                      line: err.line,
                      column: err.column,
                      phase: err.phase,
                      code: err.code,
                    }
                  : {}),
              },
            });
          }

          const event: UnrealWatchedBuildEvent = {
            project: { ...this.project },
            logFile: file,
            parseResult: parsed,
            ...(evaluation ? { evaluation } : {}),
          };
          detected.push(event);
          this.options.onBuildDetected?.(event);
        }
      } while (this.running && this.recheckRequested);
    } finally {
      this.checking = false;
    }

    return detected;
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      try {
        this.fsWatcher.close();
      } catch {
        // ignore close error
      }
      this.fsWatcher = null;
    }
  }

  dispose(): void {
    this.stop();
  }
}

/**
 * Starts watching an Unreal project's `Saved/Logs/` directory for the next build run
 * and routes completed green/red results through `ProactiveTuningEngine`.
 */
export async function watchNextBuild(options: WatchNextBuildOptions): Promise<UnrealBuildWatcher> {
  const project = makeProjectInfo(options.projectPath, "explicit");
  if (!project) {
    throw new Error(`Unreal project not found: "${options.projectPath}".`);
  }
  const watcher = new UnrealBuildWatcher(project, options);
  await watcher.start();
  return watcher;
}

// ---------- Flagship Red-Build Diagnosis ("what failed?" while Unreal Editor is open) ----------

/**
 * Executes Astra's flagship Unreal red-build workflow:
 * 1. Identifies the active `.uproject` from Shared Attention / IDE Bridge / workspace roots.
 * 2. Parses the latest build log in `Saved/Logs/` to find the first root-cause source error.
 * 3. Updates Shared Attention so the user sees the project + failing file:line (and can pin/correct).
 * 4. Navigates VS Code directly to `file:line:col` via workspace-contained `IdeBridgeServer.openLocation`.
 * 5. Starts `watchNextBuild(...)` so the next build run is evaluated through `ProactiveTuningEngine`.
 */
export async function diagnoseRedBuild(
  ctx: DiagnoseRedBuildContext,
): Promise<UnrealRedBuildDiagnosis> {
  // Resolve deictic utterance ("what failed?") against Shared Attention first
  const deictic = ctx.sharedAttention?.resolveDeicticThis(ctx.utterance ?? "what failed?");
  const project = detectActiveUnrealProject({
    ...(ctx.projectPath ? { explicitProjectPath: ctx.projectPath } : {}),
    ...(ctx.sharedAttention ? { sharedAttention: ctx.sharedAttention } : {}),
    ...(ctx.ideBridge ? { ideBridge: ctx.ideBridge } : {}),
    ...(ctx.allowedWorkspaces ? { allowedWorkspaces: ctx.allowedWorkspaces } : {}),
  });

  if (!project) {
    return {
      ok: false,
      status: "unknown",
      project: null,
      firstError: null,
      attentionSummary: deictic?.summary ?? "No Unreal project focused.",
      summary: "Could not identify an active Unreal `.uproject` in Shared Attention or open workspaces.",
      reason: "no_unreal_project",
    };
  }

  const logFile = await findLatestUnrealBuildLog(project.projectDir, ctx.logPath);
  if (!logFile) {
    return {
      ok: false,
      status: "unknown",
      project,
      firstError: null,
      attentionSummary:
        ctx.sharedAttention?.resolveDeicticThis("this project").summary ??
        `Looking at ${project.projectName}.uproject`,
      summary: `Found ${project.projectName}.uproject, but no build logs exist under Saved/Logs/.`,
      reason: "no_build_logs",
    };
  }

  const rawLog = await readLogTail(logFile);
  const parseResult = parseUnrealBuildLog(rawLog, { projectDir: project.projectDir });
  const firstError = parseResult.firstError;

  // Update Shared Attention with the active project + failing source file:line
  if (ctx.sharedAttention) {
    ctx.sharedAttention.setUnrealBuildContext({
      projectPath: project.projectPath,
      ...(firstError?.file ? { file: firstError.file } : {}),
      ...(firstError ? { line: firstError.line, column: firstError.column } : {}),
    });
  }

  // Navigate editor straight to the first root-cause error inside the project workspace
  let navigation: IdeOpenLocationResponse | undefined;
  if (
    ctx.ideBridge &&
    firstError &&
    firstError.file &&
    isPathInsideWorkspace(firstError.file, project.projectDir)
  ) {
    navigation = await ctx.ideBridge.openLocation({
      workspace: project.projectDir,
      file: firstError.file,
      line: firstError.line,
      column: firstError.column,
    });
  }

  // Optionally arm the next-build watcher
  const shouldWatch = ctx.watchNext ?? Boolean(ctx.proactiveEngine || ctx.onNextBuild);
  let watcher: UnrealBuildWatcher | undefined;
  if (shouldWatch) {
    watcher = await watchNextBuild({
      projectPath: project.projectPath,
      ...(ctx.proactiveEngine ? { proactiveEngine: ctx.proactiveEngine } : {}),
      ...(ctx.sharedAttention ? { sharedAttention: ctx.sharedAttention } : {}),
      ...(ctx.pollIntervalMs !== undefined ? { pollIntervalMs: ctx.pollIntervalMs } : {}),
      ...(ctx.onNextBuild ? { onBuildDetected: ctx.onNextBuild } : {}),
    });
  }

  const attentionSummary =
    ctx.sharedAttention?.resolveDeicticThis("this").summary ??
    `Looking at ${project.projectName}.uproject`;

  let summary: string;
  if (parseResult.status === "red" && firstError) {
    const loc = firstError.relativeFile
      ? `${firstError.relativeFile}:${firstError.line}:${firstError.column}`
      : firstError.file
        ? `${basename(firstError.file)}:${firstError.line}:${firstError.column}`
        : firstError.phase;
    const codePart = firstError.code ? ` [${firstError.code}]` : "";
    const navPart = navigation?.ok ? ` Opened in VS Code at line ${navigation.line}.` : "";
    const watchPart = watcher ? " Watching Saved/Logs for the next build." : "";
    summary = `${project.projectName} build failed (${firstError.phase}) at ${loc}${codePart}: ${firstError.message}.${navPart}${watchPart}`;
  } else if (parseResult.status === "green") {
    summary = `${project.projectName}'s latest build succeeded cleanly.`;
  } else {
    summary = `No conclusive build failure was found in ${basename(logFile)} for ${project.projectName}.`;
  }

  return {
    ok: parseResult.status === "red" ? Boolean(firstError) : parseResult.status === "green",
    status: parseResult.status,
    project,
    logFile,
    parseResult,
    firstError,
    ...(navigation ? { navigation } : {}),
    attentionSummary,
    summary,
    ...(watcher ? { watcher } : {}),
  };
}
