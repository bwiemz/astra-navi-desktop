import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isPathInsideWorkspace, resolveCanonicalPathSync } from "../ideBridge.ts";
import { withoutSecrets } from "../secrets.ts";
import { discoverUnrealProjectsInRoots, resolveAmongProjects } from "../sharedAttention.ts";
import type {
  DetectUnrealProjectContext,
  UnrealBuildError,
  UnrealBuildParseResult,
  UnrealBuildPhase,
  UnrealBuildStatus,
  UnrealProjectInfo,
  UnrealProjectResolution,
} from "./types.ts";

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

// ---------- Log Cleaning & Build Segment Extraction ----------

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** Strips optional UE timestamp/frame/category prefixes (`[2026.12.07-13.50.01:123][  0]LogCompile: `). */
export function stripUeLogPrefix(line: string): string {
  return line
    .replace(/^\s*\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]/, "")
    .replace(/^\s*Log[A-Za-z0-9_]+:\s*(?:(?:Display|Warning|Error|Verbose):\s*)?/, "")
    .trim();
}

const BUILD_START_MARKER_RE =
  /^(?:Running\s+UnrealBuildTool\b|Building\s+[A-Za-z0-9_.-]+(?:\s+Editor)?(?:\.\.\.|\s|$)|Using\s+bundled\s+DotNet\b|Starting\s+Live\s+Coding\b|---\s*Build\s+started\b|===\s*Build\s+started\b|Compile\s+started\b)/i;

export const SUMMARY_NOISE_RE =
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
export const MSVC_ERROR_RE =
  /^(.+?\.(?:cpp|cc|cxx|c|h|hpp|inl|ixx|cs))\((\d+)(?:,(\d+))?\)\s*:\s*(?:fatal\s+)?error(?:\s+([A-Z]+\d+))?\s*:\s*(.+)$/i;

// UHT: `Source/MyGame/PlayerHealth.h(18): Error: Unrecognized type ...` or `Error: path.h(18) : ...`
export const UHT_PREFIX_ERROR_RE = /^Error:\s+(.+?\.(?:h|hpp|inl))\((\d+)(?:,(\d+))?\)\s*:\s*(.+)$/i;

// Clang / GCC: `/abs/or/rel/PlayerHealth.cpp:14:9: error: use of undeclared identifier 'MaxShield'`
export const CLANG_ERROR_RE =
  /^(.+?\.(?:cpp|cc|cxx|c|h|hpp|inl|ixx|cs)):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?error:\s*(.+)$/i;

// MSVC Linker: `PlayerHealth.cpp.obj : error LNK2019: unresolved external symbol ...`
export const MSVC_LINK_ERROR_RE =
  /^(.+?\.(?:obj|o|lib|a))\s*:\s*(?:fatal\s+)?error\s+(LNK\d+)\s*:\s*(.+)$/i;

// LLD Linker: `ld.lld: error: undefined symbol: ...`
export const LLD_LINK_ERROR_RE = /^(?:ld\.lld|lld-link|ld):\s*error:\s*(.+)$/i;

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
export function extractUnrealBuildTargetImpl(logText: string, logFileName?: string): string | undefined {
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

export function extractLatestBuildSegmentInfo(logText: string): {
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

export function classifyErrorPath(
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
export function parseUnrealBuildLogImpl(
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

  const targetName = extractUnrealBuildTargetImpl(segment, options?.logFileName);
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

export function makeProjectInfo(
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
      if (parseUnrealBuildLogImpl(text, { projectDir: canonProjectDir }).status !== "unknown") {
        return cand.path;
      }
    } catch {
      // try next
    }
  }

  return candidates[0]?.path ?? null;
}
