/**
 * Optional Coding Companion Creator Plugin Pack (defaultEnabled: false).
 *
 * Provides read-only git diff summarization and LSP diagnostic grouping inside the
 * approved workspace plus an approval-gated test runner trigger.
 */

import { lstatSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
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
  severity: "error" | "warning" | "info";
  file: string;
  message: string;
  line: number;
}

export interface CodingCompanionDeps {
  workspace: string;
  readGitDiff(): Promise<string>;
  /** Null when no diagnostics source is connected (nothing is reported as clean). */
  readDiagnostics(): Promise<readonly DiagnosticSummaryItem[] | null>;
  /** Null when tests cannot be run from here (nothing is reported as passed). */
  runTests(command: string): Promise<{ exitCode: number; summary: string } | null>;
}

/** Why the sandboxed plugin cannot run a test command itself. */
export const RUN_TESTS_UNAVAILABLE =
  "Not implemented: plugins run with no permission to start processes, so this plugin cannot run tests. Run them with Astra's own test tool instead.";
/** Why the sandboxed plugin has no diagnostics of its own. */
export const DIAGNOSTICS_UNAVAILABLE =
  "Not implemented: no editor or language server is connected to this plugin, so it has no diagnostics to report.";

const ALLOWED_TEST_COMMAND_PREFIXES = [
  "npm test",
  "npm run test",
  "pnpm test",
  "yarn test",
  "vitest",
  "npx vitest",
  "jest",
  "pytest",
  "cargo test",
  "go test",
  "dotnet test",
] as const;

function hasForbiddenCommandChars(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i += 1) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>(){}\\]/.test(cmd);
}

function isAllowedTestCommand(cmd: string): boolean {
  if (!cmd || cmd.length > 200 || hasForbiddenCommandChars(cmd)) return false;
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
          const rawItems = await deps.readDiagnostics();
          if (rawItems === null) return { ok: false, reason: DIAGNOSTICS_UNAVAILABLE };
          const items = rawItems.filter((d) => isInsideRealWorkspace(d.file, deps.workspace));
          const errors = items.filter((d) => d.severity === "error").length;
          const warnings = items.filter((d) => d.severity === "warning").length;
          return {
            ok: true,
            total: items.length,
            errors,
            warnings,
            items: items.slice(0, 50),
            outsideText: true,
          };
        }
        case "code.run_tests": {
          const cmd = typeof args["command"] === "string" ? args["command"].trim() : "npm test";
          if (!isAllowedTestCommand(cmd)) {
            throw new Error("Refused disallowed test runner command or shell metacharacters.");
          }
          const result = await deps.runTests(cmd);
          if (result === null) return { ok: false, command: cmd, reason: RUN_TESTS_UNAVAILABLE };
          return {
            ok: result.exitCode === 0,
            exitCode: result.exitCode,
            summary: result.summary,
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
}

export async function execute(
  input: Record<string, unknown> = {},
  context: PluginExecuteContext = {},
): Promise<Record<string, unknown>> {
  const args =
    typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"])
      ? (input["args"] as Record<string, unknown>)
      : input;
  const rawAction =
    typeof context.action === "string" && context.action.trim() && context.action !== "run"
      ? context.action.trim()
      : typeof input["tool"] === "string" && input["tool"].trim()
        ? input["tool"].trim()
        : "plugin:code.git_diff_summary";
  const workspace =
    typeof context.workspaceDir === "string" && context.workspaceDir.trim()
      ? context.workspaceDir.trim()
      : process.cwd();
  const plugin = createCodingCompanionPlugin({
    workspace,
    readGitDiff: async () => (typeof args["diff"] === "string" ? args["diff"] : ""),
    readDiagnostics: async () => null,
    runTests: async () => null,
  });
  return plugin.handleTool(rawAction, args);
}

export default execute;
