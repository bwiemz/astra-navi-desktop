import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT_CHARS = 32 * 1024;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 25_000;
const DEFAULT_TIMEOUT_MS = 20_000;

export interface ExtensionTestFailure {
  name: string;
  file?: string;
  line?: number;
  message: string;
}

export interface ActiveTestRunIdentity {
  runId?: string;
  requestId?: string;
}

/**
 * Determines whether a cancellation request (`filter`) matches `active`.
 * When `filter` specifies a non-empty `runId` or `requestId`, requires an exact match against a
 * defined corresponding field on `active` (never matching `undefined === undefined`).
 */
export function matchesCancelTestRunFilter(
  active: ActiveTestRunIdentity | null,
  filter?: ActiveTestRunIdentity,
): boolean {
  if (!active) return false;
  const reqRunId = filter?.runId?.trim();
  const reqRequestId = filter?.requestId?.trim();
  if (reqRunId || reqRequestId) {
    const matchesRunId = Boolean(reqRunId && active.runId && reqRunId === active.runId);
    const matchesRequestId = Boolean(
      reqRequestId && active.requestId && reqRequestId === active.requestId,
    );
    return matchesRunId || matchesRequestId;
  }
  return true;
}

export interface ExtensionTestRunResult {
  ok: boolean;
  runner: string;
  exitCode: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: ExtensionTestFailure[];
  output: string;
  summary: string;
  via: "ide";
  timedOut?: boolean;
  cancelled?: boolean;
  command?: string;
}

const ALLOWED_COMMAND_PREFIXES = [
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

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenCommandChars(cmd: string): boolean {
  return hasControlChars(cmd) || /[;&|`$<>(){}\\]/.test(cmd);
}

function assertSafeFilterValue(value: string, label = "test filter"): string {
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
    throw new Error(`Refused unsafe ${label}.`);
  }
  return trimmed;
}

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
      decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
    }
  }
  return safePercentDecode(decodedPath);
}

function hasLeadingDashSegment(rel: string): boolean {
  if (rel.startsWith("-")) return true;
  return rel.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"));
}

/**
 * A canonical path names a real file the way the system does: `C:\Users\…` on Windows, as
 * `join`, `dirname` and `Uri.fsPath` give it, not `C:/Users/…`. The walk itself works on `/`.
 */
function withSystemSeparators(path: string): string {
  return sep === "\\" ? path.replace(/\//g, "\\") : path;
}

export function resolveCanonicalSync(inputPath: string): { path: string; loop: boolean } {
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
      if (hops > 64) return { path: withSystemSeparators(candidate), loop: true };
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: withSystemSeparators(candidate), loop: true };
      }
      const targetNorm = rawTarget.replace(/\\/g, "/");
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

  return { path: withSystemSeparators(buildPath(resolvedSegs)), loop: false };
}

function normCompare(p: string): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export function isInsideWorkspace(targetPath: string, workspaceDir: string): boolean {
  if (!targetPath || !workspaceDir || targetPath.includes("\0") || workspaceDir.includes("\0")) {
    return false;
  }
  const cleanTarget = decodeFileUriInput(targetPath);
  const cleanWorkspace = decodeFileUriInput(workspaceDir);
  const wsResolved = resolve(cleanWorkspace);
  const targetResolved = resolve(wsResolved, cleanTarget);
  const wsNorm = normCompare(wsResolved);
  const tNorm = normCompare(targetResolved);
  if (tNorm !== wsNorm && !tNorm.startsWith(wsNorm.endsWith("/") ? wsNorm : `${wsNorm}/`)) {
    return false;
  }
  const wsCanon = resolveCanonicalSync(wsResolved);
  if (wsCanon.loop) return false;
  const rawJoined = isAbsolute(cleanTarget) ? cleanTarget : join(wsResolved, cleanTarget);
  const targetCanon = resolveCanonicalSync(rawJoined);
  if (targetCanon.loop) return false;
  const cWs = normCompare(wsCanon.path);
  const cT = normCompare(targetCanon.path);
  return cT === cWs || cT.startsWith(cWs.endsWith("/") ? cWs : `${cWs}/`);
}

export function sanitizeWorkspaceTestTarget(
  rawTarget: string,
  workspaceDir: string,
  options: { allowGoEllipsis?: boolean; forbidWhitespace?: boolean } = {},
): string {
  if (typeof rawTarget !== "string") {
    throw new Error("Refused invalid test target.");
  }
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
    throw new Error("Refused test target with unsafe characters.");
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
    throw new Error("Refused test target with unsafe characters.");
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
    throw new Error(`Refused unsafe test target "${trimmed.slice(0, 60)}".`);
  }

  if (!isInsideWorkspace(candidate, workspaceDir)) {
    throw new Error("Refused test target outside workspace.");
  }

  const wsResolved = resolve(decodeFileUriInput(workspaceDir));
  const wsCanon = resolveCanonicalSync(wsResolved);
  if (wsCanon.loop) {
    throw new Error("Refused workspace path with symbolic link loop.");
  }
  const targetResolved = resolve(wsResolved, candidate);
  const rawJoined = isAbsolute(candidate) ? candidate : join(wsResolved, candidate);
  const targetCanon = resolveCanonicalSync(rawJoined);
  if (targetCanon.loop) {
    throw new Error("Refused test target with symbolic link loop.");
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
      throw new Error(`Refused unsafe or leading-dash test target "${trimmed.slice(0, 60)}".`);
    }
  }

  return goEllipsis ? `./${canonRel}/...` : `./${canonRel}`;
}

function localBin(workspaceDir: string, name: string): string | null {
  const binName = process.platform === "win32" ? `${name}.cmd` : name;
  const candidate = join(workspaceDir, "node_modules", ".bin", binName);
  return existsSync(candidate) ? candidate : null;
}

interface ValidatedRunnerArgs {
  flags: string[];
  targets: string[];
  filters: string[];
  hasSubcommand: boolean;
}

function validateRunnerArgs(
  runner: string,
  extra: readonly string[],
  workspaceDir: string,
): ValidatedRunnerArgs {
  const policy = RUNNER_ARG_POLICIES[runner];
  if (!policy) {
    throw new Error(`Refused unknown test runner "${runner}".`);
  }
  const flags: string[] = [];
  const targets: string[] = [];
  const filters: string[] = [];
  let hasSubcommand = false;

  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i] ?? "";
    if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) {
      throw new Error(`Refused unsafe test argument "${arg.slice(0, 40)}".`);
    }
    if (i === 0 && policy.subcommands?.has(arg)) {
      hasSubcommand = true;
      flags.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      if (policy.exactFlags.has(arg)) {
        flags.push(arg);
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!policy.filterValueFlags.has(flag)) {
          throw new Error(`Refused disallowed test runner flag "${flag}".`);
        }
        const safeVal = assertSafeFilterValue(val, `value for flag "${flag}"`);
        flags.push(`${flag}=${safeVal}`);
        continue;
      }
      if (policy.filterValueFlags.has(arg)) {
        const next = extra[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for test runner flag "${arg}".`);
        }
        const safeVal = assertSafeFilterValue(next, `value for flag "${arg}"`);
        flags.push(arg, safeVal);
        i += 1;
        continue;
      }
      throw new Error(`Refused disallowed test runner flag "${arg}".`);
    }

    if (policy.positionalKind === "filter") {
      if (arg.includes("/") || arg.includes("\\")) {
        throw new Error(`Refused path-like filter argument "${arg}".`);
      }
      filters.push(assertSafeFilterValue(arg, "test filter"));
    } else {
      const sanitizedTarget = sanitizeWorkspaceTestTarget(arg, workspaceDir, {
        forbidWhitespace: true,
        ...(policy.allowGoEllipsis ? { allowGoEllipsis: true } : {}),
      });
      if (/\s/.test(sanitizedTarget)) {
        throw new Error(`Refused test target with whitespace in command argument: "${arg.slice(0, 40)}".`);
      }
      targets.push(sanitizedTarget);
    }
  }
  return { flags, targets, filters, hasSubcommand };
}

interface Invocation {
  runner: string;
  program: string;
  args: string[];
  displayCommand: string;
}

function detectRunner(workspaceDir: string, target?: string, filter?: string): Invocation | null {
  const pkgPath = join(workspaceDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      const deps = {
        ...((pkg["dependencies"] as Record<string, unknown> | undefined) ?? {}),
        ...((pkg["devDependencies"] as Record<string, unknown> | undefined) ?? {}),
      };
      const scripts = (pkg["scripts"] as Record<string, unknown> | undefined) ?? {};
      const testScript = typeof scripts["test"] === "string" ? scripts["test"].trim() : "";

      if ("vitest" in deps || /\bvitest\b/.test(testScript)) {
        const local = localBin(workspaceDir, "vitest");
        const args = local ? ["run"] : ["--no-install", "vitest", "run"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "vitest",
          program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
          args,
          displayCommand: `vitest run${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if ("jest" in deps || /\bjest\b/.test(testScript)) {
        const local = localBin(workspaceDir, "jest");
        const args = local ? [] : ["--no-install", "jest"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "jest",
          program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
          args,
          displayCommand: `jest${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if (/\bnode\s+--test\b/.test(testScript)) {
        const args = ["--test"];
        if (filter) args.push(`--test-name-pattern=${filter}`);
        if (target) args.push("--", target);
        return {
          runner: "node-test",
          program: "node",
          args,
          displayCommand: `node ${args.join(" ")}`,
        };
      }
      if (testScript && !/Error:\s*no test specified/i.test(testScript)) {
        const args = ["test"];
        if (target || filter) {
          args.push("--");
          if (target) args.push(target);
          if (filter) args.push(filter);
        }
        return {
          runner: "npm",
          program: process.platform === "win32" ? "npm.cmd" : "npm",
          args,
          displayCommand: `npm ${args.join(" ")}`,
        };
      }
    } catch {
      // fall through
    }
  }
  if (existsSync(join(workspaceDir, "Cargo.toml"))) {
    const args = ["test", ...(filter ? ["--", filter] : [])];
    return { runner: "cargo", program: "cargo", args, displayCommand: `cargo ${args.join(" ")}` };
  }
  if (existsSync(join(workspaceDir, "go.mod"))) {
    const args = ["test", "-v", ...(filter ? ["-run", filter] : []), target ?? "./..."];
    return { runner: "go", program: "go", args, displayCommand: `go ${args.join(" ")}` };
  }
  if (
    existsSync(join(workspaceDir, "pytest.ini")) ||
    existsSync(join(workspaceDir, "pyproject.toml"))
  ) {
    const args = [...(filter ? ["-k", filter] : []), ...(target ? ["--", target] : [])];
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }
  if (target && /\.(?:[cm]?js|ts)$/.test(target)) {
    const args = ["--test", ...(filter ? [`--test-name-pattern=${filter}`] : []), "--", target];
    return { runner: "node-test", program: "node", args, displayCommand: `node ${args.join(" ")}` };
  }
  return null;
}

export function resolveInvocation(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string },
): Invocation | null {
  if (typeof options.command === "string" && hasControlChars(options.command)) {
    throw new Error("Refused disallowed test runner command with control characters.");
  }
  const rawCommand = typeof options.command === "string" ? options.command.trim() : "";
  const isGoCommand = rawCommand === "go test" || rawCommand.startsWith("go test ");

  let cleanTarget: string | undefined;
  if (typeof options.target === "string" && (options.target.trim() || hasControlChars(options.target))) {
    cleanTarget = sanitizeWorkspaceTestTarget(options.target, workspaceDir, {
      ...(isGoCommand || (!rawCommand && existsSync(join(workspaceDir, "go.mod")))
        ? { allowGoEllipsis: true }
        : {}),
    });
  }

  let cleanFilter: string | undefined;
  if (typeof options.filter === "string" && (options.filter.trim() || hasControlChars(options.filter))) {
    if (hasControlChars(options.filter)) {
      throw new Error("Refused unsafe test filter.");
    }
    cleanFilter = assertSafeFilterValue(options.filter, "test filter");
  }

  if (!rawCommand) return detectRunner(workspaceDir, cleanTarget, cleanFilter);
  if (
    rawCommand.length > 200 ||
    hasForbiddenCommandChars(rawCommand) ||
    /['"]/.test(rawCommand) ||
    !ALLOWED_COMMAND_PREFIXES.some((p) => rawCommand === p || rawCommand.startsWith(`${p} `))
  ) {
    throw new Error("Refused disallowed test runner command or shell metacharacters.");
  }

  const tokens = rawCommand.split(/\s+/).filter(Boolean);
  const head = tokens[0] ?? "";
  const second = tokens[1] ?? "";

  if (head === "npm" && (second === "test" || (second === "run" && tokens[2] === "test"))) {
    const baseLen = second === "run" ? 3 : 2;
    const extra = tokens.slice(baseLen);
    const validated = validateRunnerArgs("npm", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = [...tokens.slice(1, baseLen), ...validated.flags];
    if (allTargets.length > 0 || cleanFilter) {
      args.push("--", ...allTargets);
      if (cleanFilter) args.push(cleanFilter);
    }
    return {
      runner: "npm",
      program: process.platform === "win32" ? "npm.cmd" : "npm",
      args,
      displayCommand: `npm ${args.join(" ")}`,
    };
  }
  if ((head === "pnpm" || head === "yarn") && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs(head, extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags, ...allTargets, ...(cleanFilter ? [cleanFilter] : [])];
    return {
      runner: head,
      program: process.platform === "win32" ? `${head}.cmd` : head,
      args,
      displayCommand: `${head} ${args.join(" ")}`,
    };
  }
  if (head === "vitest" || (head === "npx" && second === "vitest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    const validated = validateRunnerArgs("vitest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const local = localBin(workspaceDir, "vitest");
    const vitestArgs = [...(validated.hasSubcommand ? [] : ["run"]), ...validated.flags];
    if (cleanFilter) vitestArgs.push("-t", cleanFilter);
    vitestArgs.push(...allTargets);
    return {
      runner: "vitest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? vitestArgs : ["--no-install", "vitest", ...vitestArgs],
      displayCommand: `vitest ${vitestArgs.join(" ")}`,
    };
  }
  if (head === "jest" || (head === "npx" && second === "jest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    const validated = validateRunnerArgs("jest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const local = localBin(workspaceDir, "jest");
    const jestArgs = [...validated.flags];
    if (cleanFilter) jestArgs.push("-t", cleanFilter);
    jestArgs.push(...allTargets);
    return {
      runner: "jest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? jestArgs : ["--no-install", "jest", ...jestArgs],
      displayCommand: `jest ${jestArgs.join(" ")}`,
    };
  }
  if (head === "node" && second === "--test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("node-test", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["--test", ...validated.flags];
    if (cleanFilter) args.push(`--test-name-pattern=${cleanFilter}`);
    if (allTargets.length > 0) args.push("--", ...allTargets);
    return { runner: "node-test", program: "node", args, displayCommand: `node ${args.join(" ")}` };
  }
  if (head === "pytest") {
    const extra = tokens.slice(1);
    const validated = validateRunnerArgs("pytest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = [...validated.flags, ...(cleanFilter ? ["-k", cleanFilter] : []), ...(allTargets.length > 0 ? ["--", ...allTargets] : [])];
    return { runner: "pytest", program: "pytest", args, displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}` };
  }
  if (head === "cargo" && second === "test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("cargo", extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanFilter) {
      if (!args.includes("--")) args.push("--");
      args.push(cleanFilter);
    }
    return { runner: "cargo", program: "cargo", args, displayCommand: `cargo ${args.join(" ")}` };
  }
  if (head === "go" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("go", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags, ...(cleanFilter ? ["-run", cleanFilter] : []), ...allTargets];
    return { runner: "go", program: "go", args, displayCommand: `go ${args.join(" ")}` };
  }
  if (head === "dotnet" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("dotnet", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags, ...(cleanFilter ? ["--filter", cleanFilter] : []), ...allTargets];
    return { runner: "dotnet", program: "dotnet", args, displayCommand: `dotnet ${args.join(" ")}` };
  }

  throw new Error("Refused disallowed test runner command.");
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

function parseOutput(
  runner: string,
  stdout: string,
  stderr: string,
  exitCode: number,
): { passed: number; failed: number; skipped: number; failures: ExtensionTestFailure[]; summary: string } {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const failures: ExtensionTestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  const trimmedOut = stdout.trim();
  if (trimmedOut.startsWith("{") && trimmedOut.endsWith("}")) {
    try {
      const json = JSON.parse(trimmedOut) as Record<string, unknown>;
      if (typeof json["numPassedTests"] === "number" || typeof json["numFailedTests"] === "number") {
        passed = Number(json["numPassedTests"] ?? 0);
        failed = Number(json["numFailedTests"] ?? 0);
        skipped = Number(json["numPendingTests"] ?? json["numTodoTests"] ?? 0);
        const testResults = Array.isArray(json["testResults"]) ? json["testResults"] : [];
        for (const suite of testResults) {
          if (!suite || typeof suite !== "object") continue;
          const s = suite as Record<string, unknown>;
          const file = typeof s["name"] === "string" ? s["name"] : undefined;
          const assertions = Array.isArray(s["assertionResults"]) ? s["assertionResults"] : [];
          for (const a of assertions) {
            if (!a || typeof a !== "object") continue;
            const rec = a as Record<string, unknown>;
            if (rec["status"] === "failed") {
              const msgs = Array.isArray(rec["failureMessages"])
                ? rec["failureMessages"].map(String).join("\n")
                : "Test failed";
              failures.push({
                name: String(rec["fullName"] ?? rec["title"] ?? "unnamed test"),
                ...(file ? { file } : {}),
                message: msgs.slice(0, 800),
              });
            }
          }
        }
        return {
          passed,
          failed,
          skipped,
          failures: failures.slice(0, 50),
          summary: `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`,
        };
      }
    } catch {
      // fall through
    }
  }

  const vitestTestsLine = /^\s*Tests\s+(.+)$/im.exec(combined);
  if (vitestTestsLine?.[1]) {
    const line = vitestTestsLine[1];
    const f = /(\d+)\s+failed/i.exec(line);
    const p = /(\d+)\s+passed/i.exec(line);
    const s = /(\d+)\s+(?:skipped|todo)/i.exec(line);
    if (f?.[1]) failed = Number.parseInt(f[1], 10);
    if (p?.[1]) passed = Number.parseInt(p[1], 10);
    if (s?.[1]) skipped = Number.parseInt(s[1], 10);
  }

  if (passed === 0 && failed === 0 && skipped === 0) {
    const nodePass = /^[ℹ#]\s*pass\s+(\d+)\s*$/im.exec(combined);
    const nodeFail = /^[ℹ#]\s*fail\s+(\d+)\s*$/im.exec(combined);
    const nodeSkip = /^[ℹ#]\s*skipped\s+(\d+)\s*$/im.exec(combined);
    if (nodePass?.[1] || nodeFail?.[1] || nodeSkip?.[1]) {
      passed = nodePass?.[1] ? Number.parseInt(nodePass[1], 10) : 0;
      failed = nodeFail?.[1] ? Number.parseInt(nodeFail[1], 10) : 0;
      skipped = nodeSkip?.[1] ? Number.parseInt(nodeSkip[1], 10) : 0;
    }
  }

  if (passed === 0 && failed === 0 && skipped === 0) {
    const pytestSummary = /={2,}\s*(.+?)\s+in\s+[0-9.]+s\s*={2,}/i.exec(combined);
    if (pytestSummary?.[1]) {
      const seg = pytestSummary[1];
      const f = /(\d+)\s+failed/i.exec(seg);
      const p = /(\d+)\s+passed/i.exec(seg);
      const s = /(\d+)\s+skipped/i.exec(seg);
      if (f?.[1]) failed = Number.parseInt(f[1], 10);
      if (p?.[1]) passed = Number.parseInt(p[1], 10);
      if (s?.[1]) skipped = Number.parseInt(s[1], 10);
    }
  }

  if (passed === 0 && failed === 0 && skipped === 0) {
    for (const m of combined.matchAll(
      /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/gi,
    )) {
      passed += Number.parseInt(m[1] ?? "0", 10);
      failed += Number.parseInt(m[2] ?? "0", 10);
      skipped += Number.parseInt(m[3] ?? "0", 10);
    }
  }

  if (passed === 0 && failed === 0 && skipped === 0) {
    const goPasses = combined.match(/^---\s+PASS:/gm)?.length ?? 0;
    const goFails = combined.match(/^---\s+FAIL:/gm)?.length ?? 0;
    const goSkips = combined.match(/^---\s+SKIP:/gm)?.length ?? 0;
    if (goPasses + goFails + goSkips > 0) {
      passed = goPasses;
      failed = goFails;
      skipped = goSkips;
    }
  }

  const lines = combined.split(/\r?\n/);
  const nodeFailingSectionIdx = lines.findIndex((l) => /^\s*✖\s+failing tests:\s*$/i.test(l));
  if (nodeFailingSectionIdx !== -1) {
    let pendingFile: string | undefined;
    let pendingLine: number | undefined;
    for (let i = nodeFailingSectionIdx + 1; i < lines.length && failures.length < 50; i += 1) {
      const line = lines[i] ?? "";
      const locMatch = /^test at\s+(.+):(\d+):(\d+)\s*$/i.exec(line.trim());
      if (locMatch?.[1] && locMatch[2]) {
        pendingFile = locMatch[1].trim();
        pendingLine = Number.parseInt(locMatch[2], 10);
        continue;
      }
      const failHeader = /^\s*✖\s+(.+)$/.exec(line);
      if (failHeader?.[1]) {
        const name = failHeader[1].replace(/\s*\([0-9.]+m?s\)\s*$/, "").trim();
        const detailLines: string[] = [];
        for (let j = i + 1; j < Math.min(lines.length, i + 10); j += 1) {
          const d = (lines[j] ?? "").trim();
          if (/^(?:test at\s+|✖\s+)/.test(d)) break;
          if (!d || d.startsWith("at ")) continue;
          detailLines.push(d);
          if (detailLines.length >= 3) break;
        }
        failures.push({
          name,
          ...(pendingFile ? { file: pendingFile } : {}),
          ...(pendingLine !== undefined ? { line: pendingLine } : {}),
          message: detailLines.join(" | ").slice(0, 600) || name,
        });
        pendingFile = undefined;
        pendingLine = undefined;
      }
    }
  }

  for (let i = 0; i < lines.length && failures.length < 50 && nodeFailingSectionIdx === -1; i += 1) {
    const line = lines[i] ?? "";
    const vitestFail = /^\s*(?:FAIL|×|✕|✖)\s+(.+)$/.exec(line);
    if (
      vitestFail?.[1] &&
      !/^\d+\s+failed/i.test(vitestFail[1]) &&
      !/^failing tests:?$/i.test(vitestFail[1].trim())
    ) {
      const name = vitestFail[1].trim();
      const detail = [lines[i + 1]?.trim(), lines[i + 2]?.trim()].filter(Boolean).join(" | ").slice(0, 600);
      failures.push({ name, message: detail || name });
      continue;
    }
    const pytestFail = /^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/.exec(line);
    if (pytestFail?.[1]) {
      failures.push({ name: pytestFail[1], message: (pytestFail[2] ?? "Test failed").slice(0, 600) });
      continue;
    }
    const tapFail = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (tapFail?.[1]) {
      const next = (lines[i + 1] ?? "").trim();
      failures.push({ name: tapFail[1].trim(), message: next ? next.slice(0, 600) : tapFail[1].trim() });
      continue;
    }
    const goFail = /^---\s+FAIL:\s+(\S+)/.exec(line);
    if (goFail?.[1]) {
      failures.push({ name: goFail[1], message: line.trim() });
    }
  }

  if (exitCode !== 0 && failures.length === 0 && combined) {
    failures.push({ name: runner, message: lines.slice(-6).join("\n").slice(0, 600) });
  }

  const summary =
    passed + failed + skipped > 0
      ? `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`
      : `${runner}: exited with status ${exitCode}`;

  return { passed, failed, skipped, failures, summary };
}

const ALLOWED_TEST_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "GOCACHE",
  "VIRTUAL_ENV",
  "DOTNET_ROOT",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);
const SAFE_LOCALE_ENV_RE = /^LC_[A-Z0-9_]+$/;

export function buildSanitizedTestEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_TEST_ENV_KEYS.has(upper) || SAFE_LOCALE_ENV_RE.test(key)) {
      out[key] = value;
    }
  }
  out["CI"] = "true";
  out["NO_COLOR"] = "1";
  out["FORCE_COLOR"] = "0";
  return out;
}

const TASKKILL_WAIT_MS = 5_000;
const POSIX_KILL_GRACE_MS = 400;
const POST_SIGKILL_SETTLE_MS = 300;

function resolveWindowsTaskkill(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "systemroot");
  const root = (key ? env[key] : undefined)?.trim() ?? "";
  if (
    !/^[A-Za-z]:[\\/]/.test(root) ||
    root.includes("\0") ||
    root.split(/[\\/]/).includes("..") ||
    /^(?:\\\\|\/\/)/.test(root)
  ) {
    return null;
  }
  return win32.join(win32.normalize(root), "System32", "taskkill.exe");
}

function stopWindowsTree(child: ChildProcess): Promise<void> {
  const stopChildOnly = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  if (child.pid === undefined) {
    stopChildOnly();
    return Promise.resolve();
  }
  const taskkillPath = resolveWindowsTaskkill(process.env);
  if (!taskkillPath) {
    stopChildOnly();
    return Promise.resolve();
  }
  return new Promise<void>((resolveStop) => {
    const bound = setTimeout(() => {
      stopChildOnly();
      resolveStop();
    }, TASKKILL_WAIT_MS);
    bound.unref();
    const done = (): void => {
      clearTimeout(bound);
      resolveStop();
    };
    let killer: ChildProcess;
    try {
      killer = spawn(taskkillPath, ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      stopChildOnly();
      done();
      return;
    }
    killer.once("error", () => {
      stopChildOnly();
      done();
    });
    killer.once("close", done);
    killer.unref();
  });
}

export async function executeWorkspaceTests(options: {
  workspace: string;
  allowedWorkspaces: readonly string[];
  target?: string;
  filter?: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
}): Promise<ExtensionTestRunResult> {
  const canon = resolveCanonicalSync(resolve(options.workspace));
  if (canon.loop) throw new Error("Refused workspace path with symbolic link loop.");

  if (!Array.isArray(options.allowedWorkspaces) || options.allowedWorkspaces.length === 0) {
    throw new Error("Refused test execution: no allowed VS Code workspace folders configured.");
  }
  const allowed = options.allowedWorkspaces.some((ws) => isInsideWorkspace(canon.path, ws));
  if (!allowed) {
    throw new Error("Refused test execution outside allowed VS Code workspace folders.");
  }

  const invocation = resolveInvocation(canon.path, {
    ...(options.command ? { command: options.command } : {}),
    ...(options.target ? { target: options.target } : {}),
    ...(options.filter ? { filter: options.filter } : {}),
  });
  if (!invocation) {
    return {
      ok: false,
      runner: "none",
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: "No supported test runner was detected in the workspace.",
      via: "ide",
    };
  }

  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Math.round(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  );
  if (options.signal?.aborted) {
    return {
      ok: false,
      runner: invocation.runner,
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: `${invocation.runner}: cancelled`,
      via: "ide",
      cancelled: true,
      command: invocation.displayCommand,
    };
  }
  const started = Date.now();
  const useProcessGroup = process.platform !== "win32";

  return new Promise<ExtensionTestRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardSettleTimer: NodeJS.Timeout | undefined;

    const child = spawn(invocation.program, invocation.args, {
      cwd: canon.path,
      shell: false,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedTestEnv(),
    });

    const append = (cur: string, chunk: Buffer): string => {
      const text = chunk.toString("utf8");
      options.onOutput?.(text);
      if (cur.length >= MAX_OUTPUT_CHARS * 2) return cur;
      return cur + text;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const destroyStreams = (): void => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    };

    const killPosixGroup = (sig: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fall back to direct child signal
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    };

    const terminateTree = (): void => {
      if (terminating || settled) return;
      terminating = true;

      if (process.platform === "win32") {
        void stopWindowsTree(child).finally(() => {
          destroyStreams();
          if (!settled) {
            hardSettleTimer = setTimeout(() => {
              destroyStreams();
              finish(-1);
            }, POST_SIGKILL_SETTLE_MS);
            hardSettleTimer.unref();
          }
        });
        return;
      }

      killPosixGroup("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        killPosixGroup("SIGKILL");
        hardSettleTimer = setTimeout(() => {
          destroyStreams();
          finish(-1);
        }, POST_SIGKILL_SETTLE_MS);
        hardSettleTimer.unref();
      }, POSIX_KILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = (): void => {
      cancelled = true;
      terminateTree();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, timeoutMs);
    timer.unref();

    const isPosixGroupAlive = (): boolean => {
      if (!useProcessGroup || child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };

    const ensurePosixGroupDead = (): Promise<void> => {
      if (!useProcessGroup || child.pid === undefined || !isPosixGroupAlive()) {
        return Promise.resolve();
      }
      killPosixGroup("SIGKILL");
      return new Promise<void>((resolveDead) => {
        const deadline = Date.now() + POST_SIGKILL_SETTLE_MS;
        const poll = (): void => {
          if (!isPosixGroupAlive() || Date.now() >= deadline) {
            resolveDead();
            return;
          }
          const t = setTimeout(poll, 20);
          t.unref();
        };
        const t = setTimeout(poll, 15);
        t.unref();
      });
    };

    const finish = (exitCode: number, spawnErr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      options.signal?.removeEventListener("abort", onAbort);
      destroyStreams();

      const finalize = (): void => {
        const durationMs = Math.max(0, Date.now() - started);
        const parsed = parseOutput(invocation.runner, stdout, stderr, exitCode);
        const output = stripAnsi([stdout, stderr, spawnErr].filter(Boolean).join("\n"))
          .trim()
          .slice(0, MAX_OUTPUT_CHARS);
        const summary = cancelled
          ? `${invocation.runner}: cancelled`
          : timedOut
            ? `${invocation.runner}: timed out after ${timeoutMs}ms`
            : spawnErr
              ? `${invocation.runner}: failed to launch (${spawnErr})`
              : parsed.summary;
        resolvePromise({
          ok: !cancelled && !timedOut && !spawnErr && exitCode === 0 && parsed.failed === 0,
          runner: invocation.runner,
          exitCode,
          passed: parsed.passed,
          failed: parsed.failed,
          skipped: parsed.skipped,
          durationMs,
          failures: parsed.failures,
          output,
          summary,
          via: "ide",
          ...(timedOut ? { timedOut: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          command: invocation.displayCommand,
        });
      };

      if (terminating && useProcessGroup) {
        void ensurePosixGroupDead().finally(finalize);
      } else {
        finalize();
      }
    };

    child.on("error", (err) => finish(-1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : -1));
  });
}
