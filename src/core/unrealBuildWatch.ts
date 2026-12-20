import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ProjectAmbiguity } from "../shared/sharedAttention.ts";
import {
  isPathInsideWorkspace,
  resolveCanonicalPathSync,
  type IdeBridgeServer,
  type IdeOpenLocationResponse,
} from "./ideBridge.ts";
import type { ProactiveEvaluationResult, ProactiveTuningEngine } from "./proactiveTuning.ts";
import {
  formatPartialTargetSuccessSummary,
  normalizeBuildNotificationOutcome,
  readGitHeadContextSync,
  resolveBuildLogBranchProvenance,
  type BuildBranchAttribution,
  type BuildNotificationDeliveryRecord,
  type BuildNotificationDeliveryStatus,
  type BuildNotificationDispatcher,
  type ProjectWatchLedger,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchUnresolvedFailure,
} from "./projectWatchLedger.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  discoverUnrealProjectsInRoots,
  resolveAmongProjects,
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
export async function readLogTail(
  filePath: string,
  maxBytes = MAX_UNREAL_LOG_TAIL_BYTES,
): Promise<string> {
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
  /** Detected Unreal target name (e.g. `"Server"`, `"Editor"`, `"Client"`, `"Game"`) when present in log output. */
  targetName?: string;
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

/** One project, none, or several that nothing tells apart (ask the user; act on none). */
export type UnrealProjectResolution =
  | { status: "resolved"; project: UnrealProjectInfo }
  | { status: "ambiguous"; ambiguity: ProjectAmbiguity }
  | { status: "none" };

export interface UnrealWatchedBuildEvent {
  project: UnrealProjectInfo;
  logFile: string;
  parseResult: UnrealBuildParseResult;
  targetName?: string;
  branch?: string | null;
  branchAttribution?: BuildBranchAttribution;
  allClearSuppressed?: boolean;
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  summary?: string;
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
  ledgerResult?: ProjectWatchRecordBuildResult;
  evaluation?: ProactiveEvaluationResult;
}

export interface WatchNextBuildOptions {
  projectPath: string;
  proactiveEngine?: ProactiveTuningEngine;
  sharedAttention?: SharedAttention;
  projectWatchLedger?: ProjectWatchLedger;
  /** Default build target name when a log file does not declare one explicitly (e.g. `"Server"` or `"Editor"`). */
  targetName?: string;
  /** Optional explicit branch override (otherwise resolved honestly via log metadata / `.git/logs/HEAD` reflog). */
  branch?: string;
  /** Optional explicit commit SHA override. */
  commitSha?: string;
  pollIntervalMs?: number;
  /** Optional explicit log filename filter (defaults to all `*.log` inside `Saved/Logs/`). */
  logFileName?: string;
  /** Optional notification dispatcher whose accept/reject result is recorded honestly (`delivered` vs `rejected`/`suppressed`). */
  notify?: BuildNotificationDispatcher;
  handsOff?: () => boolean;
  doNotDisturb?: () => boolean;
  isGameMode?: () => boolean;
  onBuildDetected?: (event: UnrealWatchedBuildEvent) => void;
}

export interface DiagnoseRedBuildContext {
  utterance?: string;
  projectPath?: string;
  logPath?: string;
  sharedAttention?: SharedAttention;
  ideBridge?: Pick<IdeBridgeServer, "listWorkspaces" | "openLocation">;
  proactiveEngine?: ProactiveTuningEngine;
  projectWatchLedger?: ProjectWatchLedger;
  targetName?: string;
  branch?: string;
  commitSha?: string;
  buildRevision?: number;
  allowedWorkspaces?: readonly string[];
  /** Start watching `Saved/Logs/` for the next build run automatically (default: true when `proactiveEngine` is given). */
  watchNext?: boolean;
  pollIntervalMs?: number;
  /** Optional notification dispatcher whose accept/reject result is recorded honestly (`delivered` vs `rejected`/`suppressed`). */
  notify?: BuildNotificationDispatcher;
  handsOff?: () => boolean;
  doNotDisturb?: () => boolean;
  isGameMode?: () => boolean;
  onNextBuild?: (event: UnrealWatchedBuildEvent) => void;
}

export interface UnrealRedBuildDiagnosis {
  ok: boolean;
  status: UnrealBuildStatus;
  project: UnrealProjectInfo | null;
  targetName?: string;
  branch?: string | null;
  currentHeadBranch?: string | null;
  branchAttribution?: BuildBranchAttribution;
  branchMismatched?: boolean;
  staleRejected?: boolean;
  allClearSuppressed?: boolean;
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
  logFile?: string;
  parseResult?: UnrealBuildParseResult;
  firstError: UnrealBuildError | null;
  navigation?: IdeOpenLocationResponse;
  ledgerResult?: ProjectWatchRecordBuildResult;
  attentionSummary: string;
  summary: string;
  watcher?: UnrealBuildWatcher;
  reason?: string;
  /** With `reason: "ambiguous_project"`: the projects to choose between; nothing was acted on. */
  ambiguity?: ProjectAmbiguity;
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
const UHT_PREFIX_ERROR_RE = /^Error:\s+(.+?\.(?:h|hpp|inl))\((\d+)(?:,(\d+))?\)\s*:\s*(.+)$/i;

// Clang / GCC: `/abs/or/rel/PlayerHealth.cpp:14:9: error: use of undeclared identifier 'MaxShield'`
const CLANG_ERROR_RE =
  /^(.+?\.(?:cpp|cc|cxx|c|h|hpp|inl|ixx|cs)):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?error:\s*(.+)$/i;

// MSVC Linker: `PlayerHealth.cpp.obj : error LNK2019: unresolved external symbol ...`
const MSVC_LINK_ERROR_RE =
  /^(.+?\.(?:obj|o|lib|a))\s*:\s*(?:fatal\s+)?error\s+(LNK\d+)\s*:\s*(.+)$/i;

// LLD Linker: `ld.lld: error: undefined symbol: ...`
const LLD_LINK_ERROR_RE = /^(?:ld\.lld|lld-link|ld):\s*error:\s*(.+)$/i;

const CANONICAL_UNREAL_TARGETS = new Set(["Editor", "Server", "Client", "Game"]);
const NON_TARGET_BUILDING_WORDS = new Set([
  "actions",
  "action",
  "all",
  "for",
  "from",
  "in",
  "into",
  "on",
  "target",
  "targets",
  "the",
  "to",
  "using",
  "with",
]);

function extractTargetFromLogFileName(logFileName?: string): string | undefined {
  if (!logFileName) return undefined;
  const stem = basename(logFileName).replace(/\.log$/i, "");
  const explicit = /(?:^|[-_.\s])(Editor|Server|Client|Game)(?:$|[-_.\s])/i.exec(stem);
  if (explicit?.[1]) return capitalizeTarget(explicit[1]);
  const suffix = /[A-Za-z0-9]+(Editor|Server|Client|Game)(?:$|[-_.\s])/i.exec(stem);
  if (suffix?.[1]) return capitalizeTarget(suffix[1]);
  return undefined;
}

/**
 * Extracts a normalized Unreal build target name (`Editor`, `Server`, `Client`, `Game`, etc.)
 * from UBT/UHT build segment headers, explicit `Target:` lines, or optional log filename fallback.
 */
export function extractUnrealBuildTarget(logText: string, logFileName?: string): string | undefined {
  const clean = stripAnsi(logText);
  const lines = clean.split(/\r?\n/);
  let detected: string | undefined;
  for (const raw of lines) {
    const trimmed = stripUeLogPrefix(raw);
    if (!trimmed) continue;
    const explicit = /^(?:Target|BuildTarget)\s*[:=]\s*([A-Za-z0-9_.-]{2,48})\b/i.exec(trimmed);
    if (explicit?.[1]) {
      detected = normalizeUnrealTargetSuffix(explicit[1]);
      continue;
    }
    const targetFlag = /\B-Target\s*=\s*"?([A-Za-z0-9_-]{2,64})\b/i.exec(trimmed);
    if (targetFlag?.[1]) {
      detected = normalizeUnrealTargetSuffix(targetFlag[1]);
      continue;
    }
    const building =
      /^Building\s+([A-Za-z0-9_-]+)(?:\s+(Editor|Server|Client|Game))?(?:\.\.\.|\s|$)/i.exec(
        trimmed,
      );
    if (building?.[1]) {
      const token = building[1];
      if (!/^\d+$/.test(token) && !NON_TARGET_BUILDING_WORDS.has(token.toLowerCase())) {
        const candidate = building[2]
          ? capitalizeTarget(building[2])
          : normalizeUnrealTargetSuffix(token);
        if (CANONICAL_UNREAL_TARGETS.has(candidate) || !detected || !CANONICAL_UNREAL_TARGETS.has(detected)) {
          detected = candidate;
        }
        continue;
      }
    }
    const ubt =
      /\bUnrealBuildTool\b.*?\b([A-Za-z0-9_-]+(?:Editor|Server|Client|Game))\b(?:\s+(?:Win64|Linux|Mac|Android|IOS))?/i.exec(
        trimmed,
      );
    if (ubt?.[1]) {
      detected = normalizeUnrealTargetSuffix(ubt[1]);
    }
  }
  return detected ?? extractTargetFromLogFileName(logFileName);
}

function capitalizeTarget(word: string): string {
  const lower = word.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function normalizeUnrealTargetSuffix(raw: string): string {
  const s = raw.trim();
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") end -= 1;
  const trimmed = s.slice(0, end);
  const suffix = /(Editor|Server|Client|Game)$/i.exec(trimmed);
  if (suffix?.[1]) return capitalizeTarget(suffix[1]);
  return trimmed;
}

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
  options?: { projectDir?: string; logFileName?: string },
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
      if (
        !summaryLine ||
        /Failed\s+to\s+produce\s+item|BUILD\s+FAILED|Result:\s*Failed/i.test(trimmed)
      ) {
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

  const targetName = extractUnrealBuildTarget(segment, options?.logFileName);
  return {
    status,
    ...(targetName ? { targetName } : {}),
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
 * Identifies the active Unreal `.uproject` from Shared Attention (pinned target, active Unreal
 * Editor window title, or a recently focused target), open `IdeBridgeServer` workspaces, or
 * allowed workspace roots. When several projects fit and no pin, verified IDE association, or
 * unique workspace match decides, the result is `ambiguous` with every candidate; it never falls
 * back to the first match.
 */
export function resolveActiveUnrealProject(
  ctx: DetectUnrealProjectContext,
): UnrealProjectResolution {
  const none: UnrealProjectResolution = { status: "none" };
  const allowed = (ctx.allowedWorkspaces ?? []).map(
    (w) => resolveCanonicalPathSync(resolve(w)).path,
  );
  const isAllowed = (p: string): boolean =>
    allowed.length === 0 || allowed.some((root) => isPathInsideWorkspace(p, root));

  if (ctx.explicitProjectPath) {
    const info = makeProjectInfo(ctx.explicitProjectPath, "explicit");
    return info && isAllowed(info.projectPath) ? { status: "resolved", project: info } : none;
  }

  const ideWorkspaces = ctx.ideBridge?.listWorkspaces() ?? [];
  const scanRoots = [...new Set([...allowed, ...ideWorkspaces])];
  const fromIde =
    ideWorkspaces.length > 0 ? discoverUnrealProjectsInRoots(ideWorkspaces).filter(isAllowed) : [];
  const fromRoots = allowed.length > 0 ? discoverUnrealProjectsInRoots(allowed) : [];

  // 1. Shared Attention: pin, current focus, recent focus; then every known project, chosen
  //    only by a pin, a verified IDE association, or a unique workspace match.
  if (ctx.sharedAttention) {
    if (scanRoots.length > 0) {
      ctx.sharedAttention.refreshDiscoveredProjects(scanRoots);
    }
    const res = ctx.sharedAttention.resolveActiveProject({
      withinRoots: allowed,
      ideWorkspaces,
      extraProjects: [...fromIde, ...fromRoots],
    });
    if (res.status === "ambiguous") {
      // Keep the question pending so the user's answer next turn can be matched and pinned.
      ctx.sharedAttention.recordProjectAmbiguity(res.ambiguity);
      return { status: "ambiguous", ambiguity: res.ambiguity };
    }
    if (res.status === "resolved") {
      const info = makeProjectInfo(res.projectPath, "shared_attention");
      if (info) return { status: "resolved", project: info };
    }
    return none;
  }

  // 2. Connected IDE open workspaces and 3. allowed workspace roots, as one candidate set.
  const res = resolveAmongProjects([...new Set([...fromIde, ...fromRoots])], { ideWorkspaces });
  if (res.status === "ambiguous") return { status: "ambiguous", ambiguity: res.ambiguity };
  if (res.status === "none") return none;
  const info = makeProjectInfo(
    res.projectPath,
    fromIde.includes(res.projectPath) ? "ide_bridge" : "workspace_scan",
  );
  return info ? { status: "resolved", project: info } : none;
}

/**
 * Like `resolveActiveUnrealProject`, but returns only a settled project: `null` when none is
 * found and when several fit (callers that can ask the user should use the resolver directly).
 */
export function detectActiveUnrealProject(
  ctx: DetectUnrealProjectContext,
): UnrealProjectInfo | null {
  const res = resolveActiveUnrealProject(ctx);
  return res.status === "resolved" ? res.project : null;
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
  segmentChars: number;
  segmentFullHash: string;
  status: UnrealBuildStatus;
}

export class UnrealBuildWatcher {
  private readonly project: UnrealProjectInfo;
  private readonly options: WatchNextBuildOptions;
  private readonly baselines = new Map<string, LogBaseline>();
  private readonly targetMonotonicState = new Map<
    string,
    { status: UnrealBuildStatus; logTimestampMs: number }
  >();
  private readonly pollIntervalMs: number;
  private fsWatcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private activeCheck: Promise<UnrealWatchedBuildEvent[]> | null = null;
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
        const segInfo = extractLatestBuildSegmentInfo(text);
        const parsed = parseUnrealBuildLog(text, {
          projectDir: this.project.projectDir,
          logFileName: basename(file),
        });
        this.baselines.set(file, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          buildSegmentHash: parsed.buildSegmentHash,
          segmentStartLine: parsed.segmentStartLine,
          segmentHeaderLine: parsed.segmentHeaderLine,
          segmentChars: segInfo.segment.length,
          segmentFullHash: createHash("sha256").update(segInfo.segment, "utf8").digest("hex"),
          status: parsed.status,
        });
        if (parsed.status === "green" || parsed.status === "red") {
          const targetKey = (parsed.targetName ?? this.options.targetName ?? "Editor").toLowerCase();
          const ts = Math.trunc(st.mtimeMs);
          const prev = this.targetMonotonicState.get(targetKey);
          if (!prev || ts > prev.logTimestampMs) {
            this.targetMonotonicState.set(targetKey, { status: parsed.status, logTimestampMs: ts });
          }
        }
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
          // Close dead FSWatcher handle cleanly; polling fallback continues reliably.
          try {
            this.fsWatcher?.close();
          } catch {
            // ignore close error
          }
          this.fsWatcher = null;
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

  /**
   * Inspects `Saved/Logs/` immediately for any newly completed red/green build runs. Asked while
   * a check is under way, it has that check look again and waits for it: the builds are delivered
   * once through `onBuildDetected`, both calls return what that check found, and when it
   * settles every build written before it was asked has been delivered.
   */
  async checkNow(): Promise<UnrealWatchedBuildEvent[]> {
    if (!this.running) return [];
    if (this.checking && this.activeCheck) {
      this.recheckRequested = true;
      return await this.activeCheck;
    }
    this.checking = true;
    const run = this.runCheckLoop();
    this.activeCheck = run;
    try {
      return await run;
    } finally {
      if (this.activeCheck === run) {
        this.activeCheck = null;
      }
      this.checking = false;
    }
  }

  private async runCheckLoop(): Promise<UnrealWatchedBuildEvent[]> {
    const detected: UnrealWatchedBuildEvent[] = [];

    do {
      this.recheckRequested = false;
      for (const file of this.listMatchingLogs()) {
        if (!this.running) break;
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
        if (!this.running) break;

        const segInfo = extractLatestBuildSegmentInfo(text);
        const parsed = parseUnrealBuildLog(text, {
          projectDir: this.project.projectDir,
          logFileName: basename(file),
        });
        const nextBaseline: LogBaseline = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          buildSegmentHash: parsed.buildSegmentHash,
          segmentStartLine: parsed.segmentStartLine,
          segmentHeaderLine: parsed.segmentHeaderLine,
          segmentChars: segInfo.segment.length,
          segmentFullHash: createHash("sha256").update(segInfo.segment, "utf8").digest("hex"),
          status: parsed.status,
        };

        const sameSegment =
          prev !== undefined &&
          prev.buildSegmentHash === parsed.buildSegmentHash &&
          (prev.segmentStartLine === parsed.segmentStartLine ||
            st.size > MAX_UNREAL_LOG_TAIL_BYTES);
        if (sameSegment) {
          this.baselines.set(file, nextBaseline);
          continue;
        }

        if (parsed.status === "unknown") {
          this.baselines.set(file, nextBaseline);
          continue;
        }

        // Suppress duplicate emissions ONLY when trailing lines were genuinely appended to the
        // SAME build run (verified by exact prefix hash match), NEVER when a log file was
        // overwritten with a fresh build at line 0 of equal or larger size!
        const prefixMatchesPrev =
          prev !== undefined &&
          prev.segmentChars > 0 &&
          segInfo.segment.length >= prev.segmentChars &&
          createHash("sha256")
            .update(segInfo.segment.slice(0, prev.segmentChars), "utf8")
            .digest("hex") === prev.segmentFullHash;
        const sameStreamedBuildRun =
          prev !== undefined &&
          prev.status === parsed.status &&
          prev.segmentStartLine === parsed.segmentStartLine &&
          prev.segmentHeaderLine === parsed.segmentHeaderLine &&
          st.size >= prev.size &&
          prefixMatchesPrev;
        if (sameStreamedBuildRun) {
          this.baselines.set(file, nextBaseline);
          continue;
        }

        this.baselines.set(file, nextBaseline);
        if (!this.running) break;

        const targetName = parsed.targetName ?? this.options.targetName ?? "Editor";
        const logTimestampMs = Math.trunc(st.mtimeMs);
        const ledgerCheckoutTs = this.options.projectWatchLedger?.getBranchCheckoutTimestampMs({
          canonicalPath: this.project.projectDir,
        });
        const branchProvenance = resolveBuildLogBranchProvenance({
          projectDir: this.project.projectDir,
          logText: text,
          logTimestampMs,
          explicitBranch: this.options.branch,
          explicitCommitSha: this.options.commitSha,
          ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
        });
        // Never attribute an offline/pre-switch historical log to the newly checked-out branch!
        if (branchProvenance.mismatchedWithHead) {
          continue;
        }
        // Standalone monotonic guard: an older/same-timestamp failure NEVER reopens a newer green build!
        const targetKeyLower = targetName.toLowerCase();
        const prevMonotonic = this.targetMonotonicState.get(targetKeyLower);
        if (
          prevMonotonic &&
          prevMonotonic.status === "green" &&
          parsed.status === "red" &&
          logTimestampMs <= prevMonotonic.logTimestampMs
        ) {
          continue;
        }
        if (prevMonotonic && logTimestampMs < prevMonotonic.logTimestampMs) {
          continue;
        }

        let ledgerResult: ProjectWatchRecordBuildResult | undefined;
        if (this.options.projectWatchLedger && !this.options.projectWatchLedger.isLocked()) {
          const err = parsed.firstError;
          ledgerResult = await this.options.projectWatchLedger.recordBuild({
            canonicalPath: this.project.projectDir,
            displayName: this.project.projectName,
            targetName,
            status: parsed.status === "red" ? "failed" : "succeeded",
            logTimestampMs,
            ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
            ...(branchProvenance.commitSha ? { commitSha: branchProvenance.commitSha } : {}),
            branchAttribution: branchProvenance.branchAttribution,
            historicalBranchMismatch: branchProvenance.mismatchedWithHead,
            firstError: err
              ? {
                  file: err.relativeFile ?? err.file,
                  line: err.line,
                  column: err.column,
                  ...(err.code ? { code: err.code } : {}),
                  message: err.message,
                }
              : null,
          });
          // Reject stale/out-of-branch/duplicate build logs cleanly so they NEVER trigger false alerts.
          if (!ledgerResult.accepted) {
            continue;
          }
        }
        this.targetMonotonicState.set(targetKeyLower, {
          status: parsed.status,
          logTimestampMs,
        });

        if (parsed.status === "red" && parsed.firstError?.file && this.options.sharedAttention) {
          this.options.sharedAttention.setUnrealBuildContext(
            {
              projectPath: this.project.projectPath,
              file: parsed.firstError.file,
              line: parsed.firstError.line,
              column: parsed.firstError.column,
            },
            { background: true },
          );
        }

        // Check sibling targets before emitting any all-clear green summary!
        const unresolvedSiblingFailures =
          parsed.status === "green" &&
          this.options.projectWatchLedger &&
          !this.options.projectWatchLedger.isLocked()
            ? this.options.projectWatchLedger.getUnresolvedSiblingFailures({
                canonicalPath: this.project.projectDir,
                excludeTargetName: targetName,
                ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
              })
            : [];
        const allClearSuppressed =
          parsed.status === "green" && unresolvedSiblingFailures.length > 0;

        const err = parsed.firstError;
        const loc = err
          ? `${err.relativeFile ?? basename(err.file)}:${err.line}:${err.column}`
          : "";
        const eventSummary =
          parsed.status === "red"
            ? err
              ? `${this.project.projectName} (${err.phase}) failed at ${loc}: ${err.message}`
              : `${this.project.projectName} build failed.`
            : allClearSuppressed
              ? formatPartialTargetSuccessSummary(
                  this.project.projectName,
                  targetName,
                  unresolvedSiblingFailures,
                )
              : `${this.project.projectName} build succeeded (green).`;
        const eventTitle =
          parsed.status === "red"
            ? `${this.project.projectName} build failed`
            : allClearSuppressed
              ? `${this.project.projectName} ${targetName} succeeded (${unresolvedSiblingFailures.map((s) => s.targetName).join(", ")} still failed)`
              : `${this.project.projectName} build succeeded`;

        const handsOffActive = this.options.handsOff?.() === true;
        const dndActive = this.options.doNotDisturb?.() === true;
        const holdQuiet =
          ledgerResult?.announcementAction === "held_quiet_in_game" ||
          this.options.isGameMode?.() === true ||
          this.options.projectWatchLedger?.isGameModeActive() === true;

        let evaluation: ProactiveEvaluationResult | undefined;
        if (this.options.proactiveEngine && !holdQuiet && !handsOffActive) {
          evaluation = this.options.proactiveEngine.evaluateEvent({
            category: "build_result",
            title: eventTitle,
            summary: eventSummary,
            streakKey: this.options.projectWatchLedger
              ? `${this.project.projectName}:${targetName}`
              : this.project.projectName,
            outcome: allClearSuppressed ? "info" : parsed.status,
            metadata: {
              projectName: this.project.projectName,
              projectPath: this.project.projectPath,
              targetName,
              logFile: file,
              ...(allClearSuppressed
                ? {
                    allClearSuppressed: true,
                    unresolvedSiblingFailures: unresolvedSiblingFailures.map((f) => ({
                      targetName: f.targetName,
                      fileLine: f.fileLine,
                    })),
                  }
                : {}),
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

        // Honest notification delivery tracking: rejected/suppressed NEVER recorded as delivered.
        let deliveryRecord: BuildNotificationDeliveryRecord;
        if (handsOffActive) {
          deliveryRecord = normalizeBuildNotificationOutcome(null, {
            suppressedReason: "Hands-Off is active.",
          });
        } else if (holdQuiet) {
          deliveryRecord = normalizeBuildNotificationOutcome(null, {
            suppressedReason: "Held quietly during protected Game Mode.",
          });
        } else if (dndActive) {
          deliveryRecord = normalizeBuildNotificationOutcome(null, {
            suppressedReason: "Do Not Disturb is active.",
          });
        } else if (evaluation && evaluation.action !== "emit") {
          deliveryRecord = normalizeBuildNotificationOutcome(null, {
            suppressedReason: evaluation.reason,
          });
        } else if (this.options.notify) {
          try {
            const rawOutcome = await this.options.notify({
              projectId: ledgerResult?.project?.projectId,
              projectName: this.project.projectName,
              targetName,
              status: parsed.status,
              title: eventTitle,
              summary: eventSummary,
              alertId: ledgerResult?.alertId ?? null,
              branch: branchProvenance.branch,
            });
            deliveryRecord = normalizeBuildNotificationOutcome(rawOutcome);
          } catch (notifyErr) {
            deliveryRecord = normalizeBuildNotificationOutcome(
              notifyErr instanceof Error ? notifyErr : new Error(String(notifyErr)),
            );
          }
        } else {
          deliveryRecord = {
            notificationDeliveryStatus: "not_attempted",
            delivered: false,
            recordedAtMs: Date.now(),
          };
        }

        if (
          this.options.projectWatchLedger &&
          !this.options.projectWatchLedger.isLocked() &&
          (this.options.notify ||
            deliveryRecord.notificationDeliveryStatus === "suppressed")
        ) {
          await this.options.projectWatchLedger
            .recordNotificationDelivery({
              canonicalPath: this.project.projectDir,
              targetName,
              status: deliveryRecord.notificationDeliveryStatus,
              delivered: deliveryRecord.delivered,
              ...(deliveryRecord.reason ? { reason: deliveryRecord.reason } : {}),
            })
            .catch(() => undefined);
        }

        const event: UnrealWatchedBuildEvent = {
          project: { ...this.project },
          logFile: file,
          parseResult: parsed,
          targetName,
          branch: branchProvenance.branch,
          branchAttribution: branchProvenance.branchAttribution,
          summary: eventSummary,
          ...(allClearSuppressed
            ? { allClearSuppressed: true, unresolvedSiblingFailures }
            : {}),
          notificationDeliveryStatus: deliveryRecord.notificationDeliveryStatus,
          delivered: deliveryRecord.delivered,
          ...(deliveryRecord.reason
            ? { notificationDeliveryReason: deliveryRecord.reason }
            : {}),
          ...(ledgerResult ? { ledgerResult } : {}),
          ...(evaluation ? { evaluation } : {}),
        };
        detected.push(event);
        try {
          this.options.onBuildDetected?.(event);
        } catch {
          // Isolate observer errors so watcher state never wedges.
        }
      }
    } while (this.running && this.recheckRequested);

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
  // Resolve deictic utterance ("what failed?") against Shared Attention first; a reply that
  // answers a pending "which one?" question pins the chosen project here.
  const deictic = ctx.sharedAttention?.resolveDeicticThis(ctx.utterance ?? "what failed?");
  const resolution = resolveActiveUnrealProject({
    ...(ctx.projectPath ? { explicitProjectPath: ctx.projectPath } : {}),
    ...(ctx.sharedAttention ? { sharedAttention: ctx.sharedAttention } : {}),
    ...(ctx.ideBridge ? { ideBridge: ctx.ideBridge } : {}),
    ...(ctx.allowedWorkspaces ? { allowedWorkspaces: ctx.allowedWorkspaces } : {}),
  });

  if (resolution.status === "ambiguous") {
    // Several projects fit: read no log, open no file, watch no build until the user picks one.
    const { ambiguity } = resolution;
    return {
      ok: false,
      status: "unknown",
      project: null,
      firstError: null,
      attentionSummary: ambiguity.question,
      summary: ambiguity.question,
      reason: "ambiguous_project",
      ambiguity,
    };
  }

  const project = resolution.status === "resolved" ? resolution.project : null;
  if (!project) {
    return {
      ok: false,
      status: "unknown",
      project: null,
      firstError: null,
      attentionSummary: deictic?.summary ?? "No Unreal project focused.",
      summary:
        "Could not identify an active Unreal `.uproject` in Shared Attention or open workspaces.",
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
  const parseResult = parseUnrealBuildLog(rawLog, {
    projectDir: project.projectDir,
    logFileName: basename(logFile),
  });
  const firstError = parseResult.firstError;
  const targetName = ctx.targetName ?? parseResult.targetName ?? "Editor";
  const logMtimeMs = (() => {
    try {
      return Math.trunc(statSync(logFile).mtimeMs);
    } catch {
      return Date.now();
    }
  })();

  const ledgerCheckoutTs = ctx.projectWatchLedger?.getBranchCheckoutTimestampMs({
    canonicalPath: project.projectDir,
  });
  const branchProvenance = resolveBuildLogBranchProvenance({
    projectDir: project.projectDir,
    logText: rawLog,
    logTimestampMs: logMtimeMs,
    explicitBranch: ctx.branch,
    explicitCommitSha: ctx.commitSha,
    ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
  });

  let ledgerResult: ProjectWatchRecordBuildResult | undefined;
  if (
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked() &&
    (parseResult.status === "red" || parseResult.status === "green")
  ) {
    ledgerResult = await ctx.projectWatchLedger.recordBuild({
      canonicalPath: project.projectDir,
      displayName: project.projectName,
      targetName,
      status: parseResult.status === "red" ? "failed" : "succeeded",
      ...(ctx.buildRevision !== undefined ? { buildRevision: ctx.buildRevision } : {}),
      logTimestampMs: logMtimeMs,
      ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
      ...(branchProvenance.commitSha ? { commitSha: branchProvenance.commitSha } : {}),
      branchAttribution: branchProvenance.branchAttribution,
      historicalBranchMismatch: branchProvenance.mismatchedWithHead,
      firstError: firstError
        ? {
            file: firstError.relativeFile ?? firstError.file,
            line: firstError.line,
            column: firstError.column,
            ...(firstError.code ? { code: firstError.code } : {}),
            message: firstError.message,
          }
        : null,
      selectTarget: true,
    });
  }

  const attentionSummaryBase =
    ctx.sharedAttention?.resolveDeicticThis("this").summary ??
    `Looking at ${project.projectName}.uproject`;

  // 1. Offline historical branch mismatch: NEVER attribute an old pre-switch log to current HEAD!
  if (branchProvenance.mismatchedWithHead || ledgerResult?.reason === "branch_mismatch") {
    const loc = firstError
      ? firstError.relativeFile
        ? `${firstError.relativeFile}:${firstError.line}:${firstError.column}`
        : firstError.file
          ? `${basename(firstError.file)}:${firstError.line}:${firstError.column}`
          : firstError.phase
      : "";
    const originDesc = branchProvenance.branch
      ? `branch "${branchProvenance.branch}"`
      : "an earlier unknown branch";
    const headDesc = branchProvenance.currentHeadBranch
      ? ` (not attributed to current branch "${branchProvenance.currentHeadBranch}")`
      : "";
    const detailPart = loc && firstError ? ` at ${loc}: ${firstError.message}` : "";
    const summary = `Historical ${project.projectName} ${targetName} log belongs to ${originDesc}${headDesc}${detailPart}.`;
    const suppressReason =
      branchProvenance.reason ??
      `Historical build log belongs to ${originDesc}, not active branch "${branchProvenance.currentHeadBranch ?? "HEAD"}".`;
    return {
      ok: false,
      status: "unknown",
      project,
      targetName,
      branch: branchProvenance.branch,
      currentHeadBranch: branchProvenance.currentHeadBranch,
      branchAttribution: branchProvenance.branchAttribution,
      branchMismatched: true,
      logFile,
      parseResult,
      firstError,
      ...(ledgerResult ? { ledgerResult } : {}),
      attentionSummary: attentionSummaryBase,
      summary,
      reason: "historical_branch_mismatch",
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      notificationDeliveryReason: suppressReason,
    };
  }

  // 2. Stale older failure / retired alert: NEVER reopen a newer successful build!
  if (
    ledgerResult &&
    !ledgerResult.accepted &&
    (ledgerResult.reason === "stale_build_revision" ||
      ledgerResult.reason === "stale_log_timestamp" ||
      ledgerResult.reason === "retired_alert_resurrection_blocked")
  ) {
    const preservedStatus = ledgerResult.target?.status ?? "succeeded";
    const suppressReason = `Suppressed older ${targetName} build log (${ledgerResult.reason}); newer ${preservedStatus} build preserved.`;
    return {
      ok: false,
      status: "unknown",
      project,
      targetName,
      branch: branchProvenance.branch,
      currentHeadBranch: branchProvenance.currentHeadBranch,
      branchAttribution: branchProvenance.branchAttribution,
      branchMismatched: false,
      staleRejected: true,
      logFile,
      parseResult,
      firstError: null,
      ledgerResult,
      attentionSummary: attentionSummaryBase,
      summary: `Ignored older ${project.projectName} ${targetName} build log (${ledgerResult.reason}): newer ${targetName} status (${preservedStatus}) remains intact.`,
      reason: ledgerResult.reason,
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      notificationDeliveryReason: suppressReason,
    };
  }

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
      ...(ctx.projectWatchLedger ? { projectWatchLedger: ctx.projectWatchLedger } : {}),
      ...(ctx.targetName ? { targetName: ctx.targetName } : {}),
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      ...(ctx.commitSha ? { commitSha: ctx.commitSha } : {}),
      ...(ctx.pollIntervalMs !== undefined ? { pollIntervalMs: ctx.pollIntervalMs } : {}),
      ...(ctx.notify ? { notify: ctx.notify } : {}),
      ...(ctx.handsOff ? { handsOff: ctx.handsOff } : {}),
      ...(ctx.doNotDisturb ? { doNotDisturb: ctx.doNotDisturb } : {}),
      ...(ctx.isGameMode ? { isGameMode: ctx.isGameMode } : {}),
      ...(ctx.onNextBuild ? { onBuildDetected: ctx.onNextBuild } : {}),
    });
  }

  const attentionSummary =
    ctx.sharedAttention?.resolveDeicticThis("this").summary ??
    `Looking at ${project.projectName}.uproject`;

  // 3. Check unresolved sibling failures BEFORE emitting any all-clear green summary!
  const unresolvedSiblingFailures =
    parseResult.status === "green" &&
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked()
      ? ctx.projectWatchLedger.getUnresolvedSiblingFailures({
          canonicalPath: project.projectDir,
          excludeTargetName: targetName,
          ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
        })
      : [];
  const allClearSuppressed =
    parseResult.status === "green" && unresolvedSiblingFailures.length > 0;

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
    summary = allClearSuppressed
      ? formatPartialTargetSuccessSummary(
          project.projectName,
          targetName,
          unresolvedSiblingFailures,
        )
      : `${project.projectName}'s latest build succeeded cleanly.`;
  } else {
    summary = `No conclusive build failure was found in ${basename(logFile)} for ${project.projectName}.`;
  }

  // 4. Honest notification delivery tracking (rejected / suppressed NEVER recorded as delivered).
  const handsOffActive = ctx.handsOff?.() === true;
  const gameModeActive =
    ctx.isGameMode?.() === true ||
    ledgerResult?.heldDuringGame === true ||
    ctx.projectWatchLedger?.isGameModeActive() === true;
  const dndActive = ctx.doNotDisturb?.() === true;

  let deliveryRecord: BuildNotificationDeliveryRecord;
  if (handsOffActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Hands-Off is active.",
    });
  } else if (gameModeActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Held quietly during protected Game Mode.",
    });
  } else if (dndActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Do Not Disturb is active.",
    });
  } else if (ctx.notify && (parseResult.status === "red" || parseResult.status === "green")) {
    const title =
      parseResult.status === "red"
        ? `${project.projectName} ${targetName} build failed`
        : allClearSuppressed
          ? `${project.projectName} ${targetName} succeeded (${unresolvedSiblingFailures.map((s) => s.targetName).join(", ")} still failed)`
          : `${project.projectName} ${targetName} build succeeded`;
    try {
      const rawOutcome = await ctx.notify({
        projectId: ledgerResult?.project?.projectId,
        projectName: project.projectName,
        targetName,
        status: parseResult.status,
        title,
        summary,
        alertId: ledgerResult?.alertId ?? null,
        branch: branchProvenance.branch,
      });
      deliveryRecord = normalizeBuildNotificationOutcome(rawOutcome);
    } catch (notifyErr) {
      deliveryRecord = normalizeBuildNotificationOutcome(
        notifyErr instanceof Error ? notifyErr : new Error(String(notifyErr)),
      );
    }
  } else {
    deliveryRecord = {
      notificationDeliveryStatus: "not_attempted",
      delivered: false,
      recordedAtMs: Date.now(),
    };
  }

  if (
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked() &&
    (parseResult.status === "red" || parseResult.status === "green") &&
    (ctx.notify || deliveryRecord.notificationDeliveryStatus === "suppressed")
  ) {
    await ctx.projectWatchLedger
      .recordNotificationDelivery({
        canonicalPath: project.projectDir,
        targetName,
        status: deliveryRecord.notificationDeliveryStatus,
        delivered: deliveryRecord.delivered,
        ...(deliveryRecord.reason ? { reason: deliveryRecord.reason } : {}),
      })
      .catch(() => undefined);
  }

  return {
    ok: parseResult.status === "red" ? Boolean(firstError) : parseResult.status === "green",
    status: parseResult.status,
    project,
    targetName,
    branch: branchProvenance.branch,
    currentHeadBranch: branchProvenance.currentHeadBranch,
    branchAttribution: branchProvenance.branchAttribution,
    branchMismatched: false,
    ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
    notificationDeliveryStatus: deliveryRecord.notificationDeliveryStatus,
    delivered: deliveryRecord.delivered,
    ...(deliveryRecord.reason ? { notificationDeliveryReason: deliveryRecord.reason } : {}),
    logFile,
    parseResult,
    firstError,
    ...(navigation ? { navigation } : {}),
    ...(ledgerResult ? { ledgerResult } : {}),
    attentionSummary,
    summary,
    ...(watcher ? { watcher } : {}),
  };
}

// ---------- Async Long-Build Streaming Tracker (Unreal / CMake / CTest / Gradle / Maven) ----------

export const MAX_TRACKED_LONG_BUILDS = 8;
export const MAX_DIAGNOSTICS_PER_LONG_BUILD = 100;
export const MAX_LONG_BUILD_RAW_LINE_CHARS = 8_192;
const MAX_LONG_BUILD_MESSAGE_CHARS = 300;
const MAX_LONG_BUILD_FILE_CHARS = 512;
const MAX_LONG_BUILD_CODE_CHARS = 64;
const MAX_LONG_BUILD_STEP_CHARS = 120;
const MAX_LONG_BUILD_PROJECT_CHARS = 100;

export type LongBuildTool =
  | "unreal"
  | "cmake"
  | "ctest"
  | "gradle"
  | "maven"
  | "cargo"
  | "npm"
  | "pytest";
export type LongBuildStatus = "queued" | "building" | "failed" | "succeeded" | "cancelled";

export interface LongBuildErrorDiagnostic {
  file: string;
  relativeFile?: string;
  line: number;
  column?: number;
  code?: string;
  message: string;
}

export interface LongBuildJumpTarget {
  workspace?: string;
  file: string;
  line: number;
  column: number;
}

export interface LongBuildSnapshot {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  status: LongBuildStatus;
  progressPct: number;
  elapsedMs: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  diagnostics: readonly LongBuildErrorDiagnostic[];
  currentStep?: string;
  cancelReason?: string;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

export interface LongBuildCompanionUpdate {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  status: LongBuildStatus;
  progressPct: number;
  elapsedMs: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  /** Concise Phone/Watch card headline, e.g. `"Unreal Build: 42% (2 errors — Player.cpp:118)"`. */
  cardTitle: string;
  cardSummary: string;
  watchLine: string;
  /** True when this target succeeded while a sibling target on the same project remains failed. */
  allClearSuppressed?: boolean;
  /** Unresolved failing sibling targets preventing an all-clear green announcement. */
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  /** Populated automatically on red build when `firstError` identifies a source file and line. */
  jumpToError?: LongBuildJumpTarget;
  /** Ready-to-upsert Mission Inbox payload for Phone/Watch continuity. */
  inboxTask: {
    taskId: string;
    title: string;
    summary: string;
    status: "running" | "failed" | "completed" | "stopped";
    progress: string;
  };
}

export interface StartLongBuildInput {
  buildId?: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  /** Optional build target name recorded in `ProjectWatchLedger` (e.g. `"Server"`, `"Editor"`). */
  targetName?: string;
  /** Optional git branch for branch-switch validation in `ProjectWatchLedger`. */
  branch?: string;
  /** Optional git commit SHA for inspectable build continuity. */
  commitSha?: string;
  /** Optional monotonic build revision for late-log rejection in `ProjectWatchLedger`. */
  buildRevision?: number;
  /** Optional expected task/step count for Gradle/Maven/CTest percentage estimation. */
  expectedSteps?: number;
  /** Initial status (defaults to `"building"`). */
  initialStatus?: "queued" | "building";
  /** Optional cancellation callback invoked when `cancelBuild` or `cancelAll` (`handsOff`) fires. */
  onCancel?: (reason: string) => void;
}

export interface AsyncLongBuildTrackerOptions {
  /** Maximum tracked builds in memory (hard-clamped to `<= 8`, default `8`). */
  maxTrackedBuilds?: number;
  /** Maximum diagnostics stored per build (hard-clamped to `<= 100`, default `100`). */
  maxDiagnosticsPerBuild?: number;
  /** Clock override in epoch milliseconds (for deterministic long-build tests > 25 s). */
  now?: () => number;
  /** Streamed update callback for Phone/Watch Mission Inbox continuity. */
  onCompanionProgress?: (snapshot: LongBuildCompanionUpdate) => void;
  /** Optional IDE Bridge for automatic workspace-contained jump-to-first-error on red build. */
  ideBridge?: Pick<IdeBridgeServer, "openLocation">;
  /** Optional `ProjectWatchLedger` synced on build terminal transitions. */
  projectWatchLedger?: ProjectWatchLedger;
  /** Whether to auto-invoke `ideBridge.openLocation` on red build (default: true when `ideBridge` given). */
  autoJumpOnRedBuild?: boolean;
}

interface InternalTrackedBuild {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  targetName?: string;
  branch?: string;
  commitSha?: string;
  buildRevision?: number;
  status: LongBuildStatus;
  progressPct: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  firstErrorInProject: boolean;
  diagnostics: LongBuildErrorDiagnostic[];
  currentStep?: string;
  cancelReason?: string;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  completedSteps: number;
  expectedSteps?: number;
  onCancel?: (reason: string) => void;
  jumpedToError: boolean;
  terminalEmitted: boolean;
}

const LONG_BUILD_TOOL_LABELS: Readonly<Record<LongBuildTool, string>> = {
  unreal: "Unreal Build",
  cmake: "CMake Build",
  ctest: "CTest",
  gradle: "Gradle Build",
  maven: "Maven Build",
  cargo: "Cargo Build",
  npm: "TypeScript/Vitest Build",
  pytest: "Pytest Suite",
};

const FRACTION_PROGRESS_RE = /^\s*\[\s*(\d+)\s*\/\s*(\d+)\s*\]\s*(.*)$/;
const PERCENT_PROGRESS_RE = /^\s*\[\s*(\d{1,3})%\s*\]\s*(.*)$/;
const CTEST_PROGRESS_RE = /^\s*(\d+)\s*\/\s*(\d+)\s+Test\s+#\d+:\s*(.+)$/;
const GRADLE_TASK_RE = /^>\s*Task\s+(:[^\s]+)(?:\s+([A-Z-]+))?$/;
const MAVEN_MODULE_PROGRESS_RE = /^\[INFO\]\s+Building\s+(.+?)\s+\[(\d+)\/(\d+)\]\s*$/;
const MAVEN_GOAL_RE = /^\[INFO\]\s+---\s+([^\s]+)\s+/;

// Kotlin / Gradle errors:
// `e: file:///proj/App.kt:42:12 Unresolved reference: foo`
// `e: /proj/App.kt: (42, 12): Unresolved reference: foo`
const KOTLIN_FILE_URI_ERROR_RE = /^e:\s*file:\/\/((?:\/?[A-Za-z]:)?[^:]+):(\d+):(\d+)\s+(.+)$/;
const KOTLIN_PATH_ERROR_RE =
  /^e:\s*(.+?\.(?:kt|kts|java)):(?:\s*\((\d+),\s*(\d+)\)|(\d+):(\d+))[:\s]+(.+)$/;

// Maven / javac errors:
// `[ERROR] /proj/src/Main.java:[42,12] cannot find symbol`
// `/proj/src/Main.java:42: error: cannot find symbol`
const MAVEN_JAVAC_ERROR_RE =
  /^(?:\[ERROR\]\s+)?(.+?\.(?:java|kt|scala|groovy)):(?:\[(\d+),(\d+)\]|(\d+)(?::(\d+))?)(?::\s*(?:error:\s*)?|\s+)(.+)$/;

// CMake error: `CMake Error at CMakeLists.txt:42 (target_link_libraries): ...`
const CMAKE_ERROR_RE = /^CMake Error at\s+(.+?):(\d+)\s*\(([^)]+)\)\s*:\s*(.*)$/;

// CTest failure: `3/12 Test #3: PhysicsBounds ....***Failed 0.14 sec`
const CTEST_FAIL_RE = /^\s*\d+\/\d+\s+Test\s+#\d+:\s*([^\s.]+).*?\*{3}Failed\b(.*)$/i;

const LONG_BUILD_WARNING_RE =
  /(?:\bwarning(?:\s+[A-Z]+\d+)?\s*:|^w:\s|^\[WARNING\]|^CMake Warning\b)/i;

const LONG_BUILD_RED_TERMINAL_RE =
  /(?:\bBUILD\s+FAILED\b|\bResult:\s*Failed\b|\bUnrealBuildTool\s+failed\b|\bOtherCompilationError\b|\bLive\s+coding\s+failed\b|\bCompilation\s+failed\b|\[INFO\]\s+BUILD\s+FAILURE\b|^FAILURE:\s+Build\s+failed\b|\bErrors\s+while\s+running\s+CTest\b|--\s*Configuring\s+incomplete,\s+errors\s+occurred)/i;

const LONG_BUILD_GREEN_TERMINAL_RE =
  /(?:\bBUILD\s+SUCCESSFUL\b|\bResult:\s*Succeeded\b|\bLive\s+coding\s+succeeded\b|\[INFO\]\s+BUILD\s+SUCCESS\b|\b100%\s+tests\s+passed,\s+0\s+tests\s+failed\b)/i;

function scrubBounded(raw: string, maxChars: number): string {
  return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function formatDurationShort(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.round(elapsedMs / 1_000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${secs.toString().padStart(2, "0")}s`;
}

function parseSingleLineDiagnostic(
  trimmed: string,
  workspace?: string,
): { diagnostic: LongBuildErrorDiagnostic; inProject: boolean } | null {
  if (SUMMARY_NOISE_RE.test(trimmed)) return null;

  const makeDiag = (
    rawFile: string,
    line: number,
    column: number | undefined,
    message: string,
    code?: string,
  ): { diagnostic: LongBuildErrorDiagnostic; inProject: boolean } => {
    const cleanFile = rawFile.trim();
    const pathInfo = cleanFile
      ? classifyErrorPath(cleanFile, workspace)
      : { file: "", inProject: false };
    const safeFile = scrubBounded(pathInfo.file, MAX_LONG_BUILD_FILE_CHARS);
    const safeRel = pathInfo.relativeFile
      ? scrubBounded(pathInfo.relativeFile, MAX_LONG_BUILD_FILE_CHARS)
      : undefined;
    const safeMsg = scrubBounded(message, MAX_LONG_BUILD_MESSAGE_CHARS) || "Build error";
    const safeCode = code ? scrubBounded(code, MAX_LONG_BUILD_CODE_CHARS) : undefined;
    return {
      diagnostic: {
        file: safeFile,
        ...(safeRel ? { relativeFile: safeRel } : {}),
        line: Math.max(1, Math.trunc(line)),
        ...(column !== undefined ? { column: Math.max(1, Math.trunc(column)) } : {}),
        ...(safeCode ? { code: safeCode } : {}),
        message: safeMsg,
      },
      inProject: pathInfo.inProject,
    };
  };

  // 1. UHT prefix style
  const uht = UHT_PREFIX_ERROR_RE.exec(trimmed);
  if (uht?.[1] && uht[2] && uht[4]) {
    return makeDiag(
      uht[1],
      Number.parseInt(uht[2], 10),
      uht[3] ? Number.parseInt(uht[3], 10) : 1,
      uht[4],
      "UHT",
    );
  }

  // 2. MSVC / UHT suffix style
  const msvc = MSVC_ERROR_RE.exec(trimmed);
  if (msvc?.[1] && msvc[2] && msvc[5]) {
    return makeDiag(
      msvc[1],
      Number.parseInt(msvc[2], 10),
      msvc[3] ? Number.parseInt(msvc[3], 10) : 1,
      msvc[5],
      msvc[4]?.trim(),
    );
  }

  // 3. Clang / GCC style
  const clang = CLANG_ERROR_RE.exec(trimmed);
  if (clang?.[1] && clang[2] && clang[4]) {
    const flagCode = /\[(-[A-Za-z0-9_=-]+)\]\s*$/.exec(clang[4])?.[1];
    return makeDiag(
      clang[1],
      Number.parseInt(clang[2], 10),
      clang[3] ? Number.parseInt(clang[3], 10) : 1,
      clang[4],
      flagCode,
    );
  }

  // 4. Kotlin / Gradle `e: file:///path.kt:line:col msg`
  const ktUri = KOTLIN_FILE_URI_ERROR_RE.exec(trimmed);
  if (ktUri?.[1] && ktUri[2] && ktUri[3] && ktUri[4]) {
    return makeDiag(
      ktUri[1],
      Number.parseInt(ktUri[2], 10),
      Number.parseInt(ktUri[3], 10),
      ktUri[4],
      "KOTLIN",
    );
  }

  const ktPath = KOTLIN_PATH_ERROR_RE.exec(trimmed);
  if (ktPath?.[1] && ktPath[6]) {
    const ln = ktPath[2] ?? ktPath[4] ?? "1";
    const col = ktPath[3] ?? ktPath[5] ?? "1";
    return makeDiag(
      ktPath[1],
      Number.parseInt(ln, 10),
      Number.parseInt(col, 10),
      ktPath[6],
      "KOTLIN",
    );
  }

  // 5. Maven / javac `[ERROR] /path/File.java:[42,12] msg`
  const mvn = MAVEN_JAVAC_ERROR_RE.exec(trimmed);
  if (mvn?.[1] && mvn[6]) {
    const ln = mvn[2] ?? mvn[4] ?? "1";
    const col = mvn[3] ?? mvn[5];
    if (trimmed.startsWith("[ERROR]") || /\berror:/i.test(trimmed)) {
      return makeDiag(
        mvn[1],
        Number.parseInt(ln, 10),
        col ? Number.parseInt(col, 10) : 1,
        mvn[6],
        "JAVAC",
      );
    }
  }

  // 6. CMake `CMake Error at CMakeLists.txt:42 (target_link_libraries): ...`
  const cmake = CMAKE_ERROR_RE.exec(trimmed);
  if (cmake?.[1] && cmake[2] && cmake[3]) {
    const msg = cmake[4]?.trim() || `CMake error in ${cmake[3]}`;
    return makeDiag(cmake[1], Number.parseInt(cmake[2], 10), 1, msg, "CMAKE");
  }

  // 7. CTest failure
  const ctest = CTEST_FAIL_RE.exec(trimmed);
  if (ctest?.[1]) {
    const detail = ctest[2]?.trim() ? ` (${ctest[2].trim()})` : "";
    return {
      diagnostic: {
        file: "",
        line: 1,
        code: "CTEST",
        message: scrubBounded(`Test ${ctest[1]} failed${detail}`, MAX_LONG_BUILD_MESSAGE_CHARS),
      },
      inProject: true,
    };
  }

  // 8. TypeScript / Vitest / Cargo / Python diagnostics
  const tsErr =
    /^(.+?\.[a-z]{1,5})(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*[-:]\s*error\s+(TS\d+):\s*(.+)$/i.exec(
      trimmed,
    );
  if (tsErr?.[1] && tsErr[7]) {
    const ln = Number.parseInt(tsErr[2] ?? tsErr[4] ?? "1", 10);
    const col = Number.parseInt(tsErr[3] ?? tsErr[5] ?? "1", 10);
    return makeDiag(tsErr[1], ln, col, tsErr[7], tsErr[6]);
  }
  const vitestLoc = /^❯\s+(.+?\.[a-z]{1,5}):(\d+):(\d+)(?:\s+(.+))?$/i.exec(trimmed);
  if (vitestLoc?.[1] && vitestLoc[2]) {
    return makeDiag(
      vitestLoc[1],
      Number.parseInt(vitestLoc[2], 10),
      Number.parseInt(vitestLoc[3] ?? "1", 10),
      vitestLoc[4] || "Vitest test failure",
      "VITEST",
    );
  }
  const pyShort = /^([^\s:]+\.py):(\d+):\s*([A-Za-z_]*Error(?::\s*.+)?|AssertionError.*)$/.exec(trimmed);
  if (pyShort?.[1] && pyShort[2] && pyShort[3]) {
    return makeDiag(pyShort[1], Number.parseInt(pyShort[2], 10), 1, pyShort[3], "PYTEST");
  }
  const cargoLoc = /^-->\s*(.+?\.rs):(\d+):(\d+)/.exec(trimmed);
  if (cargoLoc?.[1] && cargoLoc[2]) {
    return makeDiag(
      cargoLoc[1],
      Number.parseInt(cargoLoc[2], 10),
      Number.parseInt(cargoLoc[3] ?? "1", 10),
      "Rust compiler error",
      "CARGO",
    );
  }

  // 9. Linker errors
  const msvcLink = MSVC_LINK_ERROR_RE.exec(trimmed);
  if (msvcLink?.[1] && msvcLink[2] && msvcLink[3]) {
    return makeDiag(msvcLink[1], 1, 1, msvcLink[3], msvcLink[2]);
  }
  const lldLink = LLD_LINK_ERROR_RE.exec(trimmed);
  if (lldLink?.[1]) {
    return makeDiag("", 1, 1, lldLink[1], "LINK");
  }

  return null;
}

/**
 * In-memory streaming tracker for long-running (`> 25 s`) Unreal (`UnrealBuildTool`),
 * `cmake`, `ctest`, `gradle`, and `maven` builds that outlive `PluginSandbox`'s 30 s sync cap.
 *
 * Security & resource invariants:
 * - Strictly in-memory (`0` disk plaintext writes).
 * - Hard-bounded to `<= 8` tracked builds and `<= 100` diagnostics per build.
 * - All error messages, codes, steps, and cancel reasons scrubbed via `withoutSecrets`.
 * - Enforces immediate `handsOff` cancellation via `cancelAll(reason)`.
 */
export class AsyncLongBuildTracker {
  private readonly maxTrackedBuilds: number;
  private readonly maxDiagnosticsPerBuild: number;
  private readonly nowFn: () => number;
  private readonly onCompanionProgress: ((snapshot: LongBuildCompanionUpdate) => void) | undefined;
  private readonly ideBridge: Pick<IdeBridgeServer, "openLocation"> | undefined;
  private projectWatchLedger: ProjectWatchLedger | undefined;
  private readonly autoJumpOnRedBuild: boolean;
  private readonly builds = new Map<string, InternalTrackedBuild>();

  constructor(options: AsyncLongBuildTrackerOptions = {}) {
    this.maxTrackedBuilds = Math.max(
      1,
      Math.min(
        MAX_TRACKED_LONG_BUILDS,
        Math.trunc(options.maxTrackedBuilds ?? MAX_TRACKED_LONG_BUILDS),
      ),
    );
    this.maxDiagnosticsPerBuild = Math.max(
      1,
      Math.min(
        MAX_DIAGNOSTICS_PER_LONG_BUILD,
        Math.trunc(options.maxDiagnosticsPerBuild ?? MAX_DIAGNOSTICS_PER_LONG_BUILD),
      ),
    );
    this.nowFn = options.now ?? (() => Date.now());
    this.onCompanionProgress = options.onCompanionProgress;
    this.ideBridge = options.ideBridge;
    this.projectWatchLedger = options.projectWatchLedger;
    this.autoJumpOnRedBuild = options.autoJumpOnRedBuild ?? Boolean(options.ideBridge);
  }

  attachProjectWatchLedger(ledger: ProjectWatchLedger | undefined): void {
    this.projectWatchLedger = ledger;
  }

  private evictIfNeeded(): void {
    while (this.builds.size >= this.maxTrackedBuilds) {
      // Prefer evicting the oldest completed/cancelled build before an active build.
      let evictKey: string | undefined;
      for (const [id, b] of this.builds) {
        if (b.status === "succeeded" || b.status === "failed" || b.status === "cancelled") {
          evictKey = id;
          break;
        }
      }
      if (!evictKey) {
        evictKey = this.builds.keys().next().value;
      }
      if (!evictKey) break;
      this.builds.delete(evictKey);
    }
  }

  private toSnapshot(b: InternalTrackedBuild): LongBuildSnapshot {
    const endMs = b.completedAtMs ?? this.nowFn();
    return {
      buildId: b.buildId,
      tool: b.tool,
      projectName: b.projectName,
      ...(b.workspace ? { workspace: b.workspace } : {}),
      status: b.status,
      progressPct: b.progressPct,
      elapsedMs: Math.max(0, endMs - b.startedAtMs),
      errorCount: b.errorCount,
      warningCount: b.warningCount,
      firstError: b.firstError ? { ...b.firstError } : null,
      diagnostics: b.diagnostics.map((d) => ({ ...d })),
      ...(b.currentStep ? { currentStep: b.currentStep } : {}),
      ...(b.cancelReason ? { cancelReason: b.cancelReason } : {}),
      startedAtMs: b.startedAtMs,
      updatedAtMs: b.updatedAtMs,
      ...(b.completedAtMs !== undefined ? { completedAtMs: b.completedAtMs } : {}),
    };
  }

  private formatCompanionUpdate(b: InternalTrackedBuild): LongBuildCompanionUpdate {
    const snap = this.toSnapshot(b);
    const label = LONG_BUILD_TOOL_LABELS[b.tool];
    const errLoc = b.firstError?.file
      ? `${basename(b.firstError.file)}:${b.firstError.line}`
      : (b.firstError?.code ?? "");
    const errCountWord = b.errorCount === 1 ? "1 error" : `${b.errorCount} errors`;
    const durationStr = formatDurationShort(snap.elapsedMs);

    let cardTitle: string;
    let cardSummary: string;
    let watchLine: string;
    let inboxStatus: "running" | "failed" | "completed" | "stopped";
    let inboxProgress: string;

    let allClearSuppressed = false;
    let unresolvedSiblingFailures: ProjectWatchUnresolvedFailure[] = [];

    if (b.status === "cancelled") {
      const reasonPart = b.cancelReason ? ` (${b.cancelReason})` : "";
      cardTitle = `${label} cancelled${reasonPart}`;
      cardSummary = `${b.projectName}: build cancelled after ${durationStr}${reasonPart}.`;
      watchLine = `${label}: Cancelled`;
      inboxStatus = "stopped";
      inboxProgress = `Cancelled at ${b.progressPct}%`;
    } else if (b.status === "failed") {
      cardTitle =
        b.errorCount > 0 && errLoc
          ? `${label} failed: ${errCountWord} — ${errLoc}`
          : b.errorCount > 0
            ? `${label} failed: ${errCountWord}`
            : `${label} failed (${b.projectName})`;
      cardSummary = b.firstError
        ? `${b.projectName} (${durationStr}): ${errLoc ? `${errLoc} — ` : ""}${b.firstError.message}`
        : `${b.projectName} failed after ${durationStr}.`;
      watchLine = errLoc ? `${label} RED: ${errLoc}` : `${label} RED (${b.errorCount} err)`;
      inboxStatus = "failed";
      inboxProgress = `${b.progressPct}% (${errCountWord})`;
    } else if (b.status === "succeeded") {
      const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
      if (this.projectWatchLedger && !this.projectWatchLedger.isLocked() && b.workspace) {
        unresolvedSiblingFailures = this.projectWatchLedger.getUnresolvedSiblingFailures({
          canonicalPath: b.workspace,
          excludeTargetName: targetName,
          ...(b.branch ? { branch: b.branch } : {}),
        });
      }
      if (unresolvedSiblingFailures.length > 0) {
        allClearSuppressed = true;
        const failingNames = unresolvedSiblingFailures.map((f) => f.targetName).join(", ");
        cardTitle = `${label} partial: ${targetName} succeeded (${failingNames} still failing)`;
        cardSummary = formatPartialTargetSuccessSummary(
          b.projectName,
          targetName,
          unresolvedSiblingFailures,
        );
        watchLine = `${label}: Partial (${failingNames} RED)`;
        inboxStatus = "completed";
        inboxProgress = `Partial (${failingNames} still failing)`;
      } else {
        cardTitle = `${label} succeeded: 100% (${b.projectName})`;
        cardSummary = `${b.projectName} built cleanly in ${durationStr} (${b.warningCount} warning${b.warningCount === 1 ? "" : "s"}).`;
        watchLine = `${label}: Green (${durationStr})`;
        inboxStatus = "completed";
        inboxProgress = "100%";
      }
    } else {
      if (b.errorCount > 0) {
        cardTitle = errLoc
          ? `${label}: ${b.progressPct}% (${errCountWord} — ${errLoc})`
          : `${label}: ${b.progressPct}% (${errCountWord})`;
        cardSummary = b.firstError
          ? `${b.projectName} (${durationStr}): ${b.firstError.message}`
          : `${b.projectName}: ${errCountWord} so far (${durationStr}).`;
        watchLine = errLoc
          ? `${label} ${b.progressPct}% (${b.errorCount} err: ${errLoc})`
          : `${label} ${b.progressPct}% (${b.errorCount} err)`;
      } else {
        cardTitle = `${label}: ${b.progressPct}% (${b.projectName})`;
        cardSummary = b.currentStep
          ? `${b.projectName} (${durationStr}): ${b.currentStep}`
          : `${b.projectName}: ${b.status === "queued" ? "queued" : "building"} (${durationStr}).`;
        watchLine = `${label}: ${b.progressPct}%`;
      }
      inboxStatus = "running";
      inboxProgress = `${b.progressPct}%`;
    }

    const jumpToError: LongBuildJumpTarget | undefined =
      (b.status === "failed" || b.errorCount > 0) && b.firstError && b.firstError.file
        ? {
            ...(b.workspace ? { workspace: b.workspace } : {}),
            file: b.firstError.file,
            line: b.firstError.line,
            column: b.firstError.column ?? 1,
          }
        : undefined;

    return {
      buildId: b.buildId,
      tool: b.tool,
      projectName: b.projectName,
      status: b.status,
      progressPct: b.progressPct,
      elapsedMs: snap.elapsedMs,
      errorCount: b.errorCount,
      warningCount: b.warningCount,
      firstError: snap.firstError,
      cardTitle: scrubBounded(cardTitle, 140),
      cardSummary: scrubBounded(cardSummary, 400),
      watchLine: scrubBounded(watchLine, 80),
      ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
      ...(jumpToError ? { jumpToError } : {}),
      inboxTask: {
        taskId: `build:${b.buildId}`,
        title: scrubBounded(cardTitle, 140),
        summary: scrubBounded(cardSummary, 400),
        status: inboxStatus,
        progress: inboxProgress,
      },
    };
  }

  private emitUpdate(b: InternalTrackedBuild): LongBuildCompanionUpdate {
    if (
      b.status === "failed" &&
      this.projectWatchLedger &&
      !this.projectWatchLedger.isLocked() &&
      b.workspace
    ) {
      const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
      const ledgerCheckoutTs = this.projectWatchLedger.getBranchCheckoutTimestampMs({
        canonicalPath: b.workspace,
      });
      const gitHead = readGitHeadContextSync(b.workspace);
      const knownCheckoutMs = Math.max(gitHead.checkoutTimestampMs ?? 0, ledgerCheckoutTs ?? 0);
      const provenance = resolveBuildLogBranchProvenance({
        projectDir: b.workspace,
        logTimestampMs: b.updatedAtMs,
        explicitBranch: b.branch,
        explicitCommitSha: b.commitSha,
        ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
        ...(knownCheckoutMs > 0 && b.startedAtMs > knownCheckoutMs
          ? { provenPostCheckout: true }
          : {}),
      });
      if (!b.branch && provenance.mismatchedWithHead) {
        b.terminalEmitted = true;
        return this.formatCompanionUpdate(b);
      }
      const branch = b.branch ?? provenance.branch ?? undefined;
      const check = this.projectWatchLedger.checkBuildAcceptanceSync({
        canonicalPath: b.workspace,
        displayName: b.projectName,
        targetName,
        status: "failed",
        ...(b.buildRevision !== undefined ? { buildRevision: b.buildRevision } : {}),
        logTimestampMs: b.updatedAtMs,
        ...(branch !== undefined ? { branch } : {}),
        branchAttribution: provenance.branchAttribution,
        historicalBranchMismatch: !b.branch && provenance.mismatchedWithHead,
      });
      if (!check.accepted) {
        // Stale older failure or out-of-branch build: NEVER reopen newer succeeded target or jump IDE!
        b.terminalEmitted = true;
        return this.formatCompanionUpdate(b);
      }
    }
    const update = this.formatCompanionUpdate(b);
    if (
      b.status === "failed" &&
      !b.jumpedToError &&
      this.autoJumpOnRedBuild &&
      this.ideBridge &&
      update.jumpToError?.file &&
      (!b.workspace || isPathInsideWorkspace(update.jumpToError.file, b.workspace))
    ) {
      b.jumpedToError = true;
      void this.ideBridge
        .openLocation({
          ...(b.workspace ? { workspace: b.workspace } : {}),
          file: update.jumpToError.file,
          line: update.jumpToError.line,
          column: update.jumpToError.column,
        })
        .catch(() => undefined);
    }
    if (b.status === "succeeded" || b.status === "failed" || b.status === "cancelled") {
      b.terminalEmitted = true;
      if (this.projectWatchLedger && !this.projectWatchLedger.isLocked() && b.workspace) {
        const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
        const ledgerCheckoutTs = this.projectWatchLedger.getBranchCheckoutTimestampMs({
          canonicalPath: b.workspace,
        });
        const gitHead = readGitHeadContextSync(b.workspace);
        const knownCheckoutMs = Math.max(gitHead.checkoutTimestampMs ?? 0, ledgerCheckoutTs ?? 0);
        const provenance = resolveBuildLogBranchProvenance({
          projectDir: b.workspace,
          logTimestampMs: b.updatedAtMs,
          explicitBranch: b.branch,
          explicitCommitSha: b.commitSha,
          ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
          ...(knownCheckoutMs > 0 && b.startedAtMs > knownCheckoutMs
            ? { provenPostCheckout: true }
            : {}),
        });
        const branch = b.branch ?? provenance.branch ?? undefined;
        const commitSha = b.commitSha ?? provenance.commitSha ?? undefined;
        void this.projectWatchLedger
          .recordBuild({
            canonicalPath: b.workspace,
            displayName: b.projectName,
            targetName,
            status: b.status,
            ...(b.buildRevision !== undefined ? { buildRevision: b.buildRevision } : {}),
            logTimestampMs: b.updatedAtMs,
            ...(branch !== undefined ? { branch } : {}),
            ...(commitSha !== undefined ? { commitSha } : {}),
            branchAttribution: provenance.branchAttribution,
            historicalBranchMismatch: !b.branch && provenance.mismatchedWithHead,
            firstError: b.firstError
              ? {
                  file: b.firstError.relativeFile ?? b.firstError.file,
                  line: b.firstError.line,
                  ...(b.firstError.column !== undefined ? { column: b.firstError.column } : {}),
                  ...(b.firstError.code ? { code: b.firstError.code } : {}),
                  message: b.firstError.message,
                }
              : null,
            outcome: update.cardSummary,
          })
          .catch(() => undefined);
      }
    }
    try {
      this.onCompanionProgress?.(update);
    } catch {
      // Isolate companion callback failures so build tracking is never disrupted.
    }
    return update;
  }

  startBuild(input: StartLongBuildInput): LongBuildSnapshot {
    const buildId = input.buildId?.trim() || `build-${randomUUID().slice(0, 12)}`;
    if (!this.builds.has(buildId)) {
      this.evictIfNeeded();
    }
    const now = this.nowFn();
    const workspace = input.workspace?.trim()
      ? resolveCanonicalPathSync(resolve(input.workspace.trim())).path
      : undefined;

    const record: InternalTrackedBuild = {
      buildId,
      tool: input.tool,
      projectName: scrubBounded(input.projectName || input.tool, MAX_LONG_BUILD_PROJECT_CHARS),
      ...(workspace ? { workspace } : {}),
      ...(input.targetName?.trim() ? { targetName: input.targetName.trim().slice(0, 64) } : {}),
      ...(input.branch?.trim() ? { branch: input.branch.trim().slice(0, 120) } : {}),
      ...(input.commitSha?.trim() ? { commitSha: input.commitSha.trim().slice(0, 64) } : {}),
      ...(input.buildRevision !== undefined && Number.isFinite(input.buildRevision)
        ? { buildRevision: Math.trunc(input.buildRevision) }
        : {}),
      status: input.initialStatus ?? "building",
      progressPct: 0,
      errorCount: 0,
      warningCount: 0,
      firstError: null,
      firstErrorInProject: false,
      diagnostics: [],
      startedAtMs: now,
      updatedAtMs: now,
      completedSteps: 0,
      ...(input.expectedSteps && input.expectedSteps > 0
        ? { expectedSteps: Math.trunc(input.expectedSteps) }
        : {}),
      ...(input.onCancel ? { onCancel: input.onCancel } : {}),
      jumpedToError: false,
      terminalEmitted: false,
    };
    this.builds.set(buildId, record);
    this.emitUpdate(record);
    return this.toSnapshot(record);
  }

  ingestOutputLine(buildId: string, rawLine: string): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b) return null;
    if (b.status === "cancelled") return null;

    const boundedRaw =
      rawLine.length > MAX_LONG_BUILD_RAW_LINE_CHARS
        ? rawLine.slice(0, MAX_LONG_BUILD_RAW_LINE_CHARS)
        : rawLine;
    const clean = stripUeLogPrefix(stripAnsi(boundedRaw));
    if (!clean) return null;

    // Once a terminal completion has already been emitted, suppress redundant trailing summary
    // lines (e.g. `BUILD FAILED` after `Result: Failed`, or `Total execution time: ...`) so
    // desktop + phone receive exactly ONE terminal build completion.
    if (b.terminalEmitted) {
      if (b.status === "failed") {
        // Still record any late concrete diagnostic if we lacked a firstError, without re-emitting.
        const lateDiag = parseSingleLineDiagnostic(clean, b.workspace);
        if (lateDiag && !b.firstError) {
          b.errorCount += 1;
          if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
            b.diagnostics.push(lateDiag.diagnostic);
          }
          b.firstError = lateDiag.diagnostic;
          b.firstErrorInProject = lateDiag.inProject;
        }
        return null;
      }
      if (b.status === "succeeded") {
        // Allow fail-closed upgrade from succeeded -> failed only if a real error/red marker arrives.
        const lateDiag = parseSingleLineDiagnostic(clean, b.workspace);
        const lateRed = LONG_BUILD_RED_TERMINAL_RE.test(clean);
        if (!lateDiag && !lateRed) {
          return null;
        }
      }
    }

    const now = this.nowFn();
    b.updatedAtMs = now;
    if (b.status === "queued") {
      b.status = "building";
    }

    let changed = false;

    if (b.tool === "unreal" && !b.targetName) {
      const detectedTarget = extractUnrealBuildTarget(clean);
      if (detectedTarget) {
        b.targetName = detectedTarget.slice(0, 64);
      }
    }

    // 1. Progress extraction across UBT/Ninja, CMake, CTest, Gradle, Maven
    const frac = FRACTION_PROGRESS_RE.exec(clean);
    if (frac?.[1] && frac[2]) {
      const done = Number.parseInt(frac[1], 10);
      const total = Number.parseInt(frac[2], 10);
      if (total > 0) {
        const pct = Math.max(0, Math.min(99, Math.round((done / total) * 100)));
        if (pct >= b.progressPct) {
          b.progressPct = pct;
          changed = true;
        }
        const step = frac[3]?.trim();
        if (step) {
          b.currentStep = scrubBounded(step, MAX_LONG_BUILD_STEP_CHARS);
          changed = true;
        }
      }
    } else {
      const pctMatch = PERCENT_PROGRESS_RE.exec(clean);
      if (pctMatch?.[1]) {
        const pct = Math.max(0, Math.min(99, Number.parseInt(pctMatch[1], 10)));
        if (pct >= b.progressPct) {
          b.progressPct = pct;
          changed = true;
        }
        const step = pctMatch[2]?.trim();
        if (step) {
          b.currentStep = scrubBounded(step, MAX_LONG_BUILD_STEP_CHARS);
          changed = true;
        }
      } else {
        const ctestProg = CTEST_PROGRESS_RE.exec(clean);
        if (ctestProg?.[1] && ctestProg[2]) {
          const done = Number.parseInt(ctestProg[1], 10);
          const total = Number.parseInt(ctestProg[2], 10);
          if (total > 0) {
            b.progressPct = Math.max(b.progressPct, Math.min(99, Math.round((done / total) * 100)));
            b.currentStep = scrubBounded(ctestProg[3] ?? "", MAX_LONG_BUILD_STEP_CHARS);
            changed = true;
          }
        } else {
          const gradleTask = GRADLE_TASK_RE.exec(clean);
          if (gradleTask?.[1]) {
            b.completedSteps += 1;
            const pct = b.expectedSteps
              ? Math.min(99, Math.round((b.completedSteps / b.expectedSteps) * 100))
              : Math.min(95, Math.round((1 - Math.exp(-b.completedSteps / 6)) * 100));
            b.progressPct = Math.max(b.progressPct, pct);
            b.currentStep = scrubBounded(`Task ${gradleTask[1]}`, MAX_LONG_BUILD_STEP_CHARS);
            if (gradleTask[2] === "FAILED") {
              b.status = "failed";
              b.completedAtMs = now;
            }
            changed = true;
          } else {
            const mvnMod = MAVEN_MODULE_PROGRESS_RE.exec(clean);
            if (mvnMod?.[2] && mvnMod[3]) {
              const done = Number.parseInt(mvnMod[2], 10);
              const total = Number.parseInt(mvnMod[3], 10);
              if (total > 0) {
                b.progressPct = Math.max(
                  b.progressPct,
                  Math.min(99, Math.round((done / total) * 100)),
                );
                b.currentStep = scrubBounded(mvnMod[1] ?? "", MAX_LONG_BUILD_STEP_CHARS);
                changed = true;
              }
            } else {
              const mvnGoal = MAVEN_GOAL_RE.exec(clean);
              if (mvnGoal?.[1]) {
                b.completedSteps += 1;
                const pct = b.expectedSteps
                  ? Math.min(99, Math.round((b.completedSteps / b.expectedSteps) * 100))
                  : Math.min(95, Math.round((1 - Math.exp(-b.completedSteps / 5)) * 100));
                b.progressPct = Math.max(b.progressPct, pct);
                b.currentStep = scrubBounded(mvnGoal[1], MAX_LONG_BUILD_STEP_CHARS);
                changed = true;
              }
            }
          }
        }
      }
    }

    // 2. Warning detection
    if (LONG_BUILD_WARNING_RE.test(clean)) {
      b.warningCount += 1;
      changed = true;
    }

    // 3. Error diagnostic extraction (bounded to <= maxDiagnosticsPerBuild)
    const parsedDiag = parseSingleLineDiagnostic(clean, b.workspace);
    if (parsedDiag) {
      b.errorCount += 1;
      if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
        b.diagnostics.push(parsedDiag.diagnostic);
      }
      if (
        !b.firstError ||
        (!b.firstErrorInProject && parsedDiag.inProject && parsedDiag.diagnostic.file.length > 0)
      ) {
        b.firstError = parsedDiag.diagnostic;
        b.firstErrorInProject = parsedDiag.inProject;
      }
      changed = true;
    }

    // 4. Terminal build status markers (never flip failed -> succeeded)
    if (LONG_BUILD_RED_TERMINAL_RE.test(clean)) {
      b.status = "failed";
      b.completedAtMs = b.completedAtMs ?? now;
      changed = true;
    } else if (
      b.status !== "failed" &&
      b.errorCount === 0 &&
      LONG_BUILD_GREEN_TERMINAL_RE.test(clean)
    ) {
      b.status = "succeeded";
      b.progressPct = 100;
      b.completedAtMs = b.completedAtMs ?? now;
      changed = true;
    }

    if (!changed) return null;
    return this.emitUpdate(b);
  }

  ingestOutputChunk(buildId: string, chunk: string): LongBuildCompanionUpdate | null {
    let latest: LongBuildCompanionUpdate | null = null;
    for (const line of chunk.split(/\r?\n/)) {
      const update = this.ingestOutputLine(buildId, line);
      if (update) latest = update;
    }
    return latest;
  }

  finishBuild(
    buildId: string,
    outcome: { ok: boolean; exitCode?: number; summary?: string },
  ): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b || b.status === "cancelled") return null;
    const succeeded = outcome.ok && b.errorCount === 0 && b.status !== "failed";
    const nextStatus: LongBuildStatus = succeeded ? "succeeded" : "failed";
    // Strictly deduplicate: if streaming output already emitted this exact terminal status
    // (or finishBuild was invoked twice on process exit + close), emit ZERO duplicates!
    if (b.terminalEmitted && b.status === nextStatus) {
      return null;
    }
    const now = this.nowFn();
    b.updatedAtMs = now;
    b.completedAtMs = b.completedAtMs ?? now;
    b.status = nextStatus;
    if (succeeded) {
      b.progressPct = 100;
    }
    if (!succeeded && !b.firstError && outcome.summary) {
      const fallback: LongBuildErrorDiagnostic = {
        file: "",
        line: 1,
        code: b.tool.toUpperCase(),
        message: scrubBounded(outcome.summary, MAX_LONG_BUILD_MESSAGE_CHARS),
      };
      b.firstError = fallback;
      if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
        b.diagnostics.push(fallback);
      }
      if (b.errorCount === 0) b.errorCount = 1;
    }
    return this.emitUpdate(b);
  }

  cancelBuild(buildId: string, reason = "handsOff"): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b) return null;
    if (b.status !== "queued" && b.status !== "building") return null;
    const now = this.nowFn();
    const safeReason = scrubBounded(reason || "handsOff", 80);
    b.status = "cancelled";
    b.cancelReason = safeReason;
    b.updatedAtMs = now;
    b.completedAtMs = now;
    try {
      b.onCancel?.(safeReason);
    } catch {
      // Isolate cancel hook errors
    }
    return this.emitUpdate(b);
  }

  /**
   * Immediately cancels all active (`queued` / `building`) builds — e.g., when Astra enters
   * `handsOff` mode — invoking each build's `onCancel` callback and streaming updates.
   */
  cancelAll(reason = "handsOff"): LongBuildCompanionUpdate[] {
    const updates: LongBuildCompanionUpdate[] = [];
    for (const [buildId, b] of this.builds) {
      if (b.status === "queued" || b.status === "building") {
        const u = this.cancelBuild(buildId, reason);
        if (u) updates.push(u);
      }
    }
    return updates;
  }

  getBuild(buildId: string): LongBuildSnapshot | null {
    const b = this.builds.get(buildId);
    return b ? this.toSnapshot(b) : null;
  }

  listBuilds(): LongBuildSnapshot[] {
    return [...this.builds.values()].map((b) => this.toSnapshot(b));
  }
}
