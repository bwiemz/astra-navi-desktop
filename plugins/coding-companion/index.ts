/**
 * Optional Coding Companion Creator Plugin Pack (defaultEnabled: false).
 *
 * Provides read-only git diff summarization, live IDE diagnostics and cursor symbol
 * inspection via Astra's authenticated loopback IDE Bridge, plus an approval-gated
 * workspace-contained test runner.
 */

import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      decodedPath = fileURLToPath(candidate);
    } catch {
      try {
        const parsed = new URL(candidate);
        const host = safePercentDecode(parsed.hostname || "");
        if (host === "~") {
          const p = parsed.pathname === "/" && !/\/$/.test(candidate) ? "" : parsed.pathname;
          decodedPath = `~${p}`;
        } else {
          decodedPath =
            parsed.pathname || candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
        }
      } catch {
        decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
      }
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

function resolveCanonicalSync(inputPath: string): { path: string; loop: boolean } {
  const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
  if (!isAbsolute(clean)) return { path: clean, loop: false };
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 64) {
        return { path: candidate, loop: true };
      }
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: candidate, loop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return { path: buildPath(resolvedSegs), loop: false };
}

function canonicalSync(path: string): string {
  return resolveCanonicalSync(path).path;
}

function normalizeComparePath(path: string): string {
  const canon = canonicalSync(path).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? canon.toLowerCase() : canon;
}

function isInside(path: string, folder: string): boolean {
  const p = normalizeComparePath(path);
  const f = normalizeComparePath(folder);
  return p === f || p.startsWith(f.endsWith("/") ? f : `${f}/`);
}

export interface DiagnosticSummaryItem {
  severity: "error" | "warning" | "info" | "hint";
  file: string;
  message: string;
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  source?: string;
  code?: string | number;
}

export interface CursorSymbolInfo {
  name: string;
  kind: string;
  detail?: string;
  containerName?: string;
  range: {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  };
  selectionRange?: {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  };
}

export interface CursorContextInfo {
  file: string;
  languageId: string;
  line: number;
  column: number;
  lineText: string;
  selection: string;
  word?: string;
  symbol: CursorSymbolInfo | null;
  enclosingSymbol?: CursorSymbolInfo | null;
  hover?: string[];
  definitions?: Array<{
    file: string;
    line: number;
    column: number;
    endLine?: number;
    endColumn?: number;
  }>;
}

export interface RunTestsOptions {
  target?: string;
  filter?: string;
  timeoutMs?: number;
}

export interface RunTestsResult {
  ok?: boolean;
  exitCode: number;
  summary: string;
  runner?: string;
  passed?: number;
  failed?: number;
  skipped?: number;
  durationMs?: number;
  failures?: Array<{ name: string; file?: string; line?: number; message: string }>;
  output?: string;
  via?: "ide" | "direct";
  timedOut?: boolean;
}

export interface CodingCompanionDeps {
  workspace: string;
  readGitDiff(): Promise<string>;
  /** Null when no diagnostics source is connected (nothing is reported as clean). */
  readDiagnostics(options?: {
    file?: string;
    severity?: string;
  }): Promise<readonly DiagnosticSummaryItem[] | null>;
  /** Null when no IDE bridge is connected for cursor context. */
  readCursorContext?: () => Promise<
    { ok: true; cursor: CursorContextInfo | null; reason?: string } | { ok: false; reason: string } | null
  >;
  /** Null when tests cannot be run from here (nothing is reported as passed). */
  runTests(command: string, options?: RunTestsOptions): Promise<RunTestsResult | null>;
}

/** Why tests cannot run without a configured/connected IDE Bridge. */
export const RUN_TESTS_UNAVAILABLE =
  "IDE Bridge is not configured for this plugin (set ideBridgeUrl and ideBridgeToken in its settings and allow its loopback address), so it cannot execute workspace tests.";
/** Why diagnostics cannot be read without a connected IDE Bridge. */
export const DIAGNOSTICS_UNAVAILABLE =
  "IDE Bridge is not configured or no editor is connected, so this plugin has no live diagnostics to report.";
/** Why cursor context cannot be read without a connected IDE Bridge. */
export const CURSOR_CONTEXT_UNAVAILABLE =
  "IDE Bridge is not configured or no editor is connected, so this plugin has no active cursor symbol to report.";

const ALLOWED_TEST_COMMAND_PREFIXES = [
  "npm test",
  "npm run test",
  "pnpm test",
  "yarn test",
  "vitest",
  "npx vitest",
  "jest",
  "npx jest",
  "node --test",
  "pytest",
  "cargo test",
  "go test",
  "dotnet test",
] as const;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenCommandChars(cmd: string): boolean {
  if (hasControlChars(cmd)) return true;
  return /[;&|`$<>(){}\\]/.test(cmd);
}

function hasLeadingDashSegment(rel: string): boolean {
  if (rel.startsWith("-")) return true;
  return rel.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"));
}

function isAllowedTestCommand(cmd: string): boolean {
  if (!cmd || cmd.length > 200 || hasForbiddenCommandChars(cmd) || /['"]/.test(cmd)) return false;
  return ALLOWED_TEST_COMMAND_PREFIXES.some(
    (prefix) => cmd === prefix || cmd.startsWith(`${prefix} `),
  );
}

function isInsideRealWorkspace(targetPath: string, workspaceDir: string): boolean {
  const cleanTarget = decodeFileUriInput(targetPath);
  const wsResolved = resolve(workspaceDir);
  const targetResolved = resolve(wsResolved, cleanTarget);
  if (!isInside(targetResolved, wsResolved)) return false;
  const wsRealRes = resolveCanonicalSync(wsResolved);
  if (wsRealRes.loop) return false;
  const rawJoined = isAbsolute(cleanTarget) ? cleanTarget : join(wsResolved, cleanTarget);
  const targetRealRes = resolveCanonicalSync(rawJoined);
  if (targetRealRes.loop) return false;
  return isInside(targetRealRes.path, wsRealRes.path);
}

/**
 * Validates and canonicalizes a workspace-relative test target, always returning a `./`-prefixed
 * relative path (or `./...` / `./<dir>/...` for Go when `allowGoEllipsis` is enabled).
 * Rejects empty, `.`, `..`, workspace escapes, control/forbidden chars, percent-encoded dashes,
 * and any target whose raw, lexical-relative, or canonical-relative path starts with `-`.
 */
export function sanitizeWorkspaceTestTarget(
  rawTarget: string,
  workspaceDir: string,
  options: { allowGoEllipsis?: boolean; forbidWhitespace?: boolean } = {},
): string {
  if (rawTarget.includes("\0") || hasControlChars(rawTarget)) {
    throw new Error("Refused test target with control characters.");
  }
  const trimmed = rawTarget.trim();
  if (
    !trimmed ||
    trimmed.length > 260 ||
    hasForbiddenCommandChars(trimmed) ||
    /['"]/.test(trimmed)
  ) {
    throw new Error("Refused test target outside the workspace or with unsafe characters.");
  }

  const pctDecoded = safePercentDecode(trimmed);
  if (pctDecoded !== trimmed) {
    const pctSlash = pctDecoded.replace(/\\/g, "/");
    if (
      pctDecoded.includes("\0") ||
      hasControlChars(pctDecoded) ||
      hasForbiddenCommandChars(pctDecoded) ||
      /['"]/.test(pctDecoded) ||
      pctSlash.startsWith("-") ||
      pctSlash.replace(/^(?:\.\/)+/, "").startsWith("-") ||
      /(?:^|\/)(?:\.\.|-)/.test(pctSlash)
    ) {
      throw new Error("Refused unsafe percent-encoded test target.");
    }
  }

  const decoded = decodeFileUriInput(trimmed).trim();
  if (
    !decoded ||
    decoded.includes("\0") ||
    hasControlChars(decoded) ||
    hasForbiddenCommandChars(decoded) ||
    /['"]/.test(decoded)
  ) {
    throw new Error("Refused test target outside the workspace or with unsafe characters.");
  }

  let goEllipsis = false;
  let candidate = decoded;
  if (options.allowGoEllipsis && (decoded === "./..." || decoded.endsWith("/..."))) {
    if (decoded === "./...") {
      return "./...";
    }
    goEllipsis = true;
    candidate = decoded.slice(0, -4);
    if (!candidate || candidate === ".") {
      return "./...";
    }
  }

  const slashCandidate = candidate.replace(/\\/g, "/");
  if (
    slashCandidate === "." ||
    slashCandidate === ".." ||
    slashCandidate.startsWith("-") ||
    slashCandidate.replace(/^(?:\.\/)+/, "").startsWith("-")
  ) {
    throw new Error("Refused unsafe or leading-dash test target.");
  }

  if (!isInsideRealWorkspace(candidate, workspaceDir)) {
    throw new Error("Refused test target outside the workspace or with unsafe characters.");
  }

  const wsResolved = resolve(decodeFileUriInput(workspaceDir));
  const wsCanon = resolveCanonicalSync(wsResolved);
  if (wsCanon.loop) {
    throw new Error("Refused workspace path with a symbolic link loop.");
  }
  const targetResolved = resolve(wsResolved, candidate);
  const rawJoined = isAbsolute(candidate) ? candidate : join(wsResolved, candidate);
  const targetCanon = resolveCanonicalSync(rawJoined);
  if (targetCanon.loop) {
    throw new Error("Refused test target with a symbolic link loop.");
  }

  const lexRel = relative(wsResolved, targetResolved)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/(?<!\/)\/+$/, "");
  const canonRel = relative(wsCanon.path, targetCanon.path)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/(?<!\/)\/+$/, "");

  for (const rel of [lexRel, canonRel]) {
    if (
      !rel ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("../") ||
      isAbsolute(rel) ||
      rel.includes("\0") ||
      hasControlChars(rel) ||
      hasForbiddenCommandChars(rel) ||
      /['"]/.test(rel) ||
      (options.forbidWhitespace && /\s/.test(rel)) ||
      hasLeadingDashSegment(rel)
    ) {
      throw new Error("Refused unsafe or leading-dash test target.");
    }
  }

  return goEllipsis ? `./${canonRel}/...` : `./${canonRel}`;
}

interface RunnerArgPolicy {
  readonly exactFlags: ReadonlySet<string>;
  readonly filterValueFlags: ReadonlySet<string>;
  readonly subcommands?: ReadonlySet<string>;
  readonly positionalKind: "path" | "filter";
  readonly allowGoEllipsis?: boolean;
}

const RUNNER_ARG_POLICIES: Readonly<Record<string, RunnerArgPolicy>> = {
  npm: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  pnpm: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  yarn: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  vitest: {
    exactFlags: new Set(["--bail", "--silent", "--verbose", "--no-color", "--passWithNoTests", "--run"]),
    filterValueFlags: new Set(["-t", "--testNamePattern"]),
    subcommands: new Set(["run"]),
    positionalKind: "path",
  },
  jest: {
    exactFlags: new Set(["--bail", "--silent", "--verbose", "--no-color", "--passWithNoTests", "--runInBand", "--ci"]),
    filterValueFlags: new Set(["-t", "--testNamePattern"]),
    positionalKind: "path",
  },
  "node-test": {
    exactFlags: new Set(["--test-only", "--test-force-exit"]),
    filterValueFlags: new Set(["--test-name-pattern"]),
    positionalKind: "path",
  },
  pytest: {
    exactFlags: new Set([
      "-v",
      "--verbose",
      "-q",
      "--quiet",
      "-x",
      "--exitfirst",
      "-s",
      "--no-header",
      "--tb=short",
      "--tb=line",
      "--tb=no",
    ]),
    filterValueFlags: new Set(["-k"]),
    positionalKind: "path",
  },
  cargo: {
    exactFlags: new Set([
      "--",
      "--nocapture",
      "--no-fail-fast",
      "--quiet",
      "-q",
      "--verbose",
      "-v",
      "--lib",
      "--bins",
      "--tests",
      "--doc",
      "--all-targets",
      "--workspace",
    ]),
    filterValueFlags: new Set(["-p", "--package"]),
    positionalKind: "filter",
  },
  go: {
    exactFlags: new Set(["-v", "-race", "-count=1", "-failfast", "-short"]),
    filterValueFlags: new Set(["-run"]),
    positionalKind: "path",
    allowGoEllipsis: true,
  },
  dotnet: {
    exactFlags: new Set(["--no-build", "--no-restore", "--nologo", "--blame"]),
    filterValueFlags: new Set(["--filter"]),
    positionalKind: "path",
  },
};

function assertSafeFilterToken(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    trimmed.startsWith("-") ||
    hasForbiddenCommandChars(trimmed) ||
    /['"]/.test(trimmed) ||
    isAbsolute(trimmed) ||
    /(?:^|[/\\])\.\.(?:$|[/\\])/.test(trimmed)
  ) {
    throw new Error("Refused unsafe test filter.");
  }
  return trimmed;
}

function sanitizeAllowedTestCommand(cmd: string, workspaceDir: string): string {
  if (!isAllowedTestCommand(cmd)) {
    throw new Error("Refused disallowed test runner command or shell metacharacters.");
  }
  const tokens = cmd.split(/\s+/).filter(Boolean);
  const head = tokens[0] ?? "";
  const second = tokens[1] ?? "";
  let runner: string;
  let baseLen: number;

  if (head === "npm" && second === "run" && tokens[2] === "test") {
    runner = "npm";
    baseLen = 3;
  } else if (head === "npm" && second === "test") {
    runner = "npm";
    baseLen = 2;
  } else if ((head === "pnpm" || head === "yarn") && second === "test") {
    runner = head;
    baseLen = 2;
  } else if (head === "vitest") {
    runner = "vitest";
    baseLen = 1;
  } else if (head === "npx" && second === "vitest") {
    runner = "vitest";
    baseLen = 2;
  } else if (head === "jest") {
    runner = "jest";
    baseLen = 1;
  } else if (head === "npx" && second === "jest") {
    runner = "jest";
    baseLen = 2;
  } else if (head === "node" && second === "--test") {
    runner = "node-test";
    baseLen = 2;
  } else if (head === "pytest") {
    runner = "pytest";
    baseLen = 1;
  } else if (head === "cargo" && second === "test") {
    runner = "cargo";
    baseLen = 2;
  } else if (head === "go" && second === "test") {
    runner = "go";
    baseLen = 2;
  } else if (head === "dotnet" && second === "test") {
    runner = "dotnet";
    baseLen = 2;
  } else {
    throw new Error("Refused disallowed test runner command or shell metacharacters.");
  }

  const policy = RUNNER_ARG_POLICIES[runner];
  if (!policy) {
    throw new Error("Refused disallowed test runner command.");
  }

  const baseTokens = tokens.slice(0, baseLen);
  const extra = tokens.slice(baseLen);
  const outExtra: string[] = [];

  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i] ?? "";
    if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) {
      throw new Error("Refused unsafe test runner argument.");
    }
    if (i === 0 && policy.subcommands?.has(arg)) {
      outExtra.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      if (policy.exactFlags.has(arg)) {
        outExtra.push(arg);
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!policy.filterValueFlags.has(flag)) {
          throw new Error(`Refused disallowed test runner flag "${flag}".`);
        }
        outExtra.push(`${flag}=${assertSafeFilterToken(val)}`);
        continue;
      }
      if (policy.filterValueFlags.has(arg)) {
        const next = extra[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for test runner flag "${arg}".`);
        }
        outExtra.push(arg, assertSafeFilterToken(next));
        i += 1;
        continue;
      }
      throw new Error(`Refused disallowed test runner flag "${arg}".`);
    }
    if (policy.positionalKind === "filter") {
      if (arg.includes("/") || arg.includes("\\")) {
        throw new Error("Refused path-like filter argument.");
      }
      outExtra.push(assertSafeFilterToken(arg));
    } else {
      const sanitizedTarget = sanitizeWorkspaceTestTarget(arg, workspaceDir, {
        forbidWhitespace: true,
        ...(policy.allowGoEllipsis ? { allowGoEllipsis: true } : {}),
      });
      if (/\s/.test(sanitizedTarget)) {
        throw new Error("Refused test target with whitespace in command argument.");
      }
      outExtra.push(sanitizedTarget);
    }
  }

  const finalTokens = [...baseTokens, ...outExtra];
  if (finalTokens.some((tok) => /\s/.test(tok))) {
    throw new Error("Refused serialized test runner token containing whitespace.");
  }
  return finalTokens.join(" ");
}

export function summarizeGitDiffStat(diffText: string): {
  filesChanged: number;
  insertions: number;
  deletions: number;
} {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) filesChanged += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) insertions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { filesChanged, insertions, deletions };
}

export interface IdeBridgeConnectionSettings {
  baseUrl: string;
  token: string;
}

export function isStrictIdeBridgeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:") return false;
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.hostname !== "127.0.0.1") return false;
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    return url.pathname === "" || url.pathname === "/";
  } catch {
    return false;
  }
}

/**
 * Reads ideBridgeUrl / ideBridgeToken strictly from plugin settings (never from tool args).
 * Only permits `http://127.0.0.1:<port>` (rejects `localhost`, `::1`, `0.0.0.0`, non-http).
 * Falls back to `ASTRA_IDE_BRIDGE_STATE` only when explicitly set in host environment.
 */
export function ideBridgeSettingsFrom(
  settings: Record<string, unknown> | undefined,
): IdeBridgeConnectionSettings | null {
  const baseUrl =
    typeof settings?.["ideBridgeUrl"] === "string" ? settings["ideBridgeUrl"].trim() : "";
  const token =
    typeof settings?.["ideBridgeToken"] === "string" ? settings["ideBridgeToken"].trim() : "";
  if (baseUrl && token) {
    if (!isStrictIdeBridgeUrl(baseUrl)) return null;
    return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
  }
  const statePath = process.env["ASTRA_IDE_BRIDGE_STATE"]?.trim();
  if (!baseUrl && !token && statePath) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
      const port = parsed["port"];
      const fileToken = parsed["token"];
      if (
        typeof port === "number" &&
        Number.isInteger(port) &&
        port >= 1 &&
        port <= 65535 &&
        typeof fileToken === "string" &&
        fileToken.trim().length >= 16
      ) {
        return { baseUrl: `http://127.0.0.1:${port}`, token: fileToken.trim() };
      }
    } catch {
      return null;
    }
  }
  return null;
}

const BRIDGE_QUERY_TIMEOUT_MS = 10_000;
const MIN_TEST_TIMEOUT_MS = 1_000;
const DEFAULT_TEST_TIMEOUT_MS = 20_000;
const MAX_TEST_TIMEOUT_MS = 25_000;
const MAX_BRIDGE_TEST_FETCH_TIMEOUT_MS = 28_000;

async function bridgePost(
  conn: IdeBridgeConnectionSettings,
  path: string,
  body: Record<string, unknown>,
  timeoutMs = BRIDGE_QUERY_TIMEOUT_MS,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${conn.baseUrl}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${conn.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

export function createCodingCompanionPlugin(deps: CodingCompanionDeps) {
  return {
    id: "coding-companion",
    async handleTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const bareName = toolName.replace(/^plugin:/, "");
      switch (bareName) {
        case "code.git_diff_summary": {
          const diff = await deps.readGitDiff();
          if (!diff.trim()) {
            return {
              ok: false,
              reason:
                "No diff was given. This plugin cannot run git; pass the diff text as `diff`.",
            };
          }
          return { ok: true, ...summarizeGitDiffStat(diff), outsideText: true };
        }
        case "code.diagnostics": {
          const rawTarget = typeof args["path"] === "string" ? args["path"] : deps.workspace;
          if (!isInsideRealWorkspace(rawTarget, deps.workspace)) {
            throw new Error("Refused diagnostic inspection outside the workspace.");
          }
          const severity = typeof args["severity"] === "string" ? args["severity"].trim() : undefined;
          const fileArg = typeof args["path"] === "string" && args["path"].trim() ? args["path"].trim() : undefined;
          const rawItems = await deps.readDiagnostics({
            ...(fileArg ? { file: fileArg } : {}),
            ...(severity ? { severity } : {}),
          });
          if (rawItems === null) return { ok: false, reason: DIAGNOSTICS_UNAVAILABLE };
          const items = rawItems.filter((d) => isInsideRealWorkspace(d.file, deps.workspace));
          const errors = items.filter((d) => d.severity === "error").length;
          const warnings = items.filter((d) => d.severity === "warning").length;
          const info = items.filter((d) => d.severity === "info").length;
          const hints = items.filter((d) => d.severity === "hint").length;
          return {
            ok: true,
            total: items.length,
            errors,
            warnings,
            info,
            hints,
            items: items.slice(0, 50),
            outsideText: true,
          };
        }
        case "code.cursor_symbol": {
          if (!deps.readCursorContext) {
            return { ok: false, reason: CURSOR_CONTEXT_UNAVAILABLE };
          }
          const res = await deps.readCursorContext();
          if (res === null) return { ok: false, reason: CURSOR_CONTEXT_UNAVAILABLE };
          if (!res.ok) return { ok: false, reason: res.reason };
          if (!res.cursor) {
            return {
              ok: true,
              cursor: null,
              symbol: null,
              reason: res.reason ?? "No active text editor is open in the connected IDE.",
              outsideText: true,
            };
          }
          if (!isInsideRealWorkspace(res.cursor.file, deps.workspace)) {
            throw new Error("Refused cursor inspection outside the workspace.");
          }
          const safeDefs = res.cursor.definitions?.filter((d) =>
            isInsideRealWorkspace(d.file, deps.workspace),
          );
          const cursor: CursorContextInfo = {
            ...res.cursor,
            ...(safeDefs ? { definitions: safeDefs } : {}),
          };
          return {
            ok: true,
            cursor,
            file: cursor.file,
            languageId: cursor.languageId,
            line: cursor.line,
            column: cursor.column,
            lineText: cursor.lineText,
            selection: cursor.selection,
            ...(cursor.word ? { word: cursor.word } : {}),
            symbol: cursor.symbol,
            ...(cursor.enclosingSymbol !== undefined
              ? { enclosingSymbol: cursor.enclosingSymbol }
              : {}),
            ...(cursor.hover ? { hover: cursor.hover } : {}),
            ...(cursor.definitions ? { definitions: cursor.definitions } : {}),
            outsideText: true,
          };
        }
        case "code.run_tests": {
          if (typeof args["command"] === "string" && hasControlChars(args["command"])) {
            throw new Error("Refused disallowed test runner command or shell metacharacters.");
          }
          const rawExplicitCmd =
            typeof args["command"] === "string" && args["command"].trim()
              ? args["command"].trim()
              : "";
          const sanitizedCmd = sanitizeAllowedTestCommand(
            rawExplicitCmd || "npm test",
            deps.workspace,
          );
          const isGoCmd = sanitizedCmd === "go test" || sanitizedCmd.startsWith("go test ");
          let target: string | undefined;
          if (
            typeof args["target"] === "string" &&
            (args["target"].trim() || hasControlChars(args["target"]))
          ) {
            target = sanitizeWorkspaceTestTarget(args["target"], deps.workspace, {
              ...(isGoCmd ? { allowGoEllipsis: true } : {}),
            });
          }
          let filter: string | undefined;
          if (
            typeof args["filter"] === "string" &&
            (args["filter"].trim() || hasControlChars(args["filter"]))
          ) {
            if (hasControlChars(args["filter"])) {
              throw new Error("Refused unsafe test filter.");
            }
            filter = assertSafeFilterToken(args["filter"]);
          }
          const timeoutMs =
            typeof args["timeoutMs"] === "number" && Number.isFinite(args["timeoutMs"])
              ? Math.max(MIN_TEST_TIMEOUT_MS, Math.min(MAX_TEST_TIMEOUT_MS, Math.round(args["timeoutMs"])))
              : undefined;

          const result = await deps.runTests(sanitizedCmd, {
            ...(target ? { target } : {}),
            ...(filter ? { filter } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
          if (result === null) {
            return { ok: false, command: sanitizedCmd, reason: RUN_TESTS_UNAVAILABLE };
          }
          const ok =
            result.ok !== undefined
              ? result.ok && result.exitCode === 0 && (result.failed ?? 0) === 0
              : result.exitCode === 0;
          return {
            ok,
            exitCode: result.exitCode,
            summary: result.summary,
            ...(result.runner !== undefined ? { runner: result.runner } : {}),
            ...(result.passed !== undefined ? { passed: result.passed } : {}),
            ...(result.failed !== undefined ? { failed: result.failed } : {}),
            ...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
            ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
            ...(result.failures !== undefined ? { failures: result.failures } : {}),
            ...(result.output !== undefined ? { output: result.output } : {}),
            ...(result.via !== undefined ? { via: result.via } : {}),
            ...(result.timedOut ? { timedOut: true } : {}),
            outsideText: true,
          };
        }
        default:
          throw new Error(`Unsupported coding companion tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
  workspaceDir?: string;
  settings?: Record<string, unknown>;
}

export async function execute(
  input: Record<string, unknown> = {},
  context: PluginExecuteContext = {},
): Promise<Record<string, unknown>> {
  const hasArgsProp =
    Object.prototype.hasOwnProperty.call(input, "args") && input["args"] !== undefined;
  const nestedArgs =
    typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"])
      ? (input["args"] as Record<string, unknown>)
      : null;
  if (hasArgsProp && !nestedArgs) {
    throw new Error("Refused malformed input: nested args must be a plain object.");
  }
  const conflictingTopKeys = Object.keys(input).filter(
    (k) => k !== "tool" && k !== "args" && input[k] !== undefined,
  );
  if (nestedArgs && conflictingTopKeys.length > 0) {
    throw new Error(
      "Refused ambiguous arguments: cannot combine top-level tool fields with a nested args object.",
    );
  }
  const args = nestedArgs ?? input;
  const rawAction = typeof context.action === "string" ? context.action.trim() : "";
  if (!rawAction || rawAction === "run") {
    throw new Error("Refused coding-companion invocation: host context.action is required.");
  }
  const workspace =
    typeof context.workspaceDir === "string" && context.workspaceDir.trim()
      ? context.workspaceDir.trim()
      : process.cwd();

  const configuredBridgeUrl =
    typeof context.settings?.["ideBridgeUrl"] === "string"
      ? context.settings["ideBridgeUrl"].trim()
      : "";
  const invalidBridgeUrl = Boolean(configuredBridgeUrl && !isStrictIdeBridgeUrl(configuredBridgeUrl));
  const bridge = ideBridgeSettingsFrom(context.settings);
  let bridgeError: string | null = invalidBridgeUrl
    ? "Refused IDE Bridge URL: only http://127.0.0.1:<port> is allowed (localhost, ::1, and other hosts are rejected)."
    : null;

  const plugin = createCodingCompanionPlugin({
    workspace,
    readGitDiff: async () => (typeof args["diff"] === "string" ? args["diff"] : ""),
    readDiagnostics: async (opts) => {
      if (!bridge) return null;
      try {
        const res = await bridgePost(bridge, "/v1/diagnostics", {
          workspace,
          ...(opts?.file ? { file: opts.file } : {}),
          ...(opts?.severity ? { severity: opts.severity } : {}),
        });
        if (res.status === 401 || res.status === 403) {
          bridgeError =
            res.status === 401
              ? "IDE Bridge refused the token."
              : String(res.json?.["error"] ?? "IDE Bridge refused the request.");
          return null;
        }
        if (res.status !== 200 || !res.json || res.json["ok"] !== true) {
          bridgeError = String(
            res.json?.["reason"] ?? res.json?.["error"] ?? `IDE Bridge answered HTTP ${res.status}.`,
          );
          return null;
        }
        const list = Array.isArray(res.json["diagnostics"]) ? res.json["diagnostics"] : [];
        return list.filter(
          (item): item is DiagnosticSummaryItem =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as Record<string, unknown>)["file"] === "string" &&
            typeof (item as Record<string, unknown>)["message"] === "string",
        );
      } catch (err) {
        bridgeError = `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`;
        return null;
      }
    },
    readCursorContext: async () => {
      if (!bridge) return null;
      try {
        const res = await bridgePost(bridge, "/v1/cursor", {
          workspace,
          includeHover: true,
          includeDefinitions: true,
        });
        if (res.status === 401) return { ok: false, reason: "IDE Bridge refused the token." };
        if (res.status === 403) {
          return {
            ok: false,
            reason: String(res.json?.["error"] ?? "IDE Bridge refused cursor inspection."),
          };
        }
        if (res.status !== 200 || !res.json) {
          return { ok: false, reason: `IDE Bridge answered HTTP ${res.status}.` };
        }
        if (res.json["ok"] !== true) {
          return {
            ok: false,
            reason: String(res.json["reason"] ?? res.json["error"] ?? CURSOR_CONTEXT_UNAVAILABLE),
          };
        }
        const cursor = (res.json["cursor"] as CursorContextInfo | null | undefined) ?? null;
        return {
          ok: true,
          cursor,
          ...(typeof res.json["reason"] === "string" ? { reason: res.json["reason"] } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          reason: `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    runTests: async (cmd, opts) => {
      if (!bridge) return null;
      const explicitCommand =
        typeof args["command"] === "string" && args["command"].trim() ? cmd : undefined;
      try {
        const effectiveTimeoutMs = opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
        const fetchTimeoutMs = Math.min(
          MAX_BRIDGE_TEST_FETCH_TIMEOUT_MS,
          effectiveTimeoutMs + 2_500,
        );
        const res = await bridgePost(
          bridge,
          "/v1/run-tests",
          {
            workspace,
            ...(explicitCommand ? { command: explicitCommand } : {}),
            ...(opts?.target ? { target: opts.target } : {}),
            ...(opts?.filter ? { filter: opts.filter } : {}),
            ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          },
          fetchTimeoutMs,
        );
        if (res.status === 401 || res.status === 403) {
          bridgeError =
            res.status === 401
              ? "IDE Bridge refused the token."
              : String(res.json?.["error"] ?? "IDE Bridge refused test execution.");
          return null;
        }
        if (res.status !== 200 || !res.json) {
          bridgeError = String(
            res.json?.["error"] ?? res.json?.["reason"] ?? `IDE Bridge answered HTTP ${res.status}.`,
          );
          return null;
        }
        const j = res.json;
        const exitCode = typeof j["exitCode"] === "number" ? j["exitCode"] : -1;
        return {
          ok: j["ok"] === true,
          exitCode,
          summary: typeof j["summary"] === "string" ? j["summary"] : `exit ${exitCode}`,
          ...(typeof j["runner"] === "string" ? { runner: j["runner"] } : {}),
          ...(typeof j["passed"] === "number" ? { passed: j["passed"] } : {}),
          ...(typeof j["failed"] === "number" ? { failed: j["failed"] } : {}),
          ...(typeof j["skipped"] === "number" ? { skipped: j["skipped"] } : {}),
          ...(typeof j["durationMs"] === "number" ? { durationMs: j["durationMs"] } : {}),
          ...(Array.isArray(j["failures"])
            ? {
                failures: j["failures"] as Array<{
                  name: string;
                  file?: string;
                  line?: number;
                  message: string;
                }>,
              }
            : {}),
          ...(typeof j["output"] === "string" ? { output: j["output"] } : {}),
          ...(j["via"] === "ide" || j["via"] === "direct" ? { via: j["via"] } : {}),
          ...(j["timedOut"] === true ? { timedOut: true } : {}),
        };
      } catch (err) {
        bridgeError = `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`;
        return null;
      }
    },
  });

  const out = await plugin.handleTool(rawAction, args);
  if (out["ok"] === false && bridgeError) {
    return { ...out, reason: bridgeError };
  }
  return out;
}

export default execute;
