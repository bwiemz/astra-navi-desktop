import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  decodeFileUriInput,
  hasControlChars,
  isPathInsideWorkspace,
  resolveCanonicalPathSync,
  safePercentDecode,
} from "./pathContainment.ts";
import type { NodeTestRuntimeLookup, ResolvedTestInvocation } from "./types.ts";

// ---------- Strict Allowlisted Test Runner Command Parsing & Execution ----------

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

export function hasForbiddenCommandChars(cmd: string): boolean {
  if (hasControlChars(cmd)) return true;
  return /[;&|`$<>(){}\\]/.test(cmd);
}

export function isAllowedIdeTestCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 200 || hasForbiddenCommandChars(trimmed)) return false;
  return ALLOWED_TEST_COMMAND_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
}

/** Splits simple whitespace-separated tokens without allowing quotes/shell syntax. */
function tokenizeSafeCommand(cmd: string): string[] {
  const trimmed = cmd.trim();
  if (!trimmed || /['"]/.test(trimmed)) {
    throw new Error("Refused quoted or empty test command; pass structured target/filter instead.");
  }
  return trimmed.split(/\s+/).filter(Boolean);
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

function hasLeadingDashSegment(rel: string): boolean {
  if (rel.startsWith("-")) return true;
  return rel.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"));
}

/**
 * Validates and canonicalizes a workspace-relative test target, always returning a `./`-prefixed
 * relative path (or `./...` / `./<dir>/...` for Go packages when `allowGoEllipsis` is enabled).
 * Rejects any target whose raw, percent-decoded, lexical-relative, or canonical-relative form
 * is empty, `.`, `..`, escapes the workspace, contains control/forbidden chars, or starts with `-`.
 */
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

  // Reject percent-encoded leading dashes / traversal tricks (e.g. %2d, ./%2d, %2e%2e).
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

  if (!isPathInsideWorkspace(candidate, workspaceDir)) {
    throw new Error("Refused test target outside the workspace.");
  }

  const wsResolved = resolve(decodeFileUriInput(workspaceDir));
  const wsCanon = resolveCanonicalPathSync(wsResolved);
  if (wsCanon.loop) {
    throw new Error("Refused workspace path with a symbolic link loop.");
  }
  const targetResolved = resolve(wsResolved, candidate);
  const rawJoined = isAbsolute(candidate) ? candidate : join(wsResolved, candidate);
  const targetCanon = resolveCanonicalPathSync(rawJoined);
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
      throw new Error(`Refused unsafe or leading-dash test target "${trimmed.slice(0, 60)}".`);
    }
  }

  return goEllipsis ? `./${canonRel}/...` : `./${canonRel}`;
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

/**
 * Resolves an executable program name on `PATH` (checking file type and execute permission on POSIX).
 * Returns the absolute executable path when found, or `null` if unavailable on `PATH`.
/**
 * Resolves an executable program name on `PATH` (checking file type and execute permission on POSIX).
 * Returns the absolute executable path when found, or `null` if unavailable on `PATH`.
 */
export function resolveProgramOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathKey = Object.keys(env).find((k) =>
    platform === "win32" ? k.toLowerCase() === "path" : k === "PATH",
  );
  const rawPath = (pathKey ? env[pathKey] : undefined) ?? "";
  if (!rawPath.trim()) return null;

  const sep = platform === "win32" ? ";" : ":";
  const dirs = rawPath
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  const candidates =
    platform === "win32"
      ? (() => {
          const extKey = Object.keys(env).find((k) => k.toLowerCase() === "pathext");
          const rawExts = (extKey ? env[extKey] : undefined)?.trim() || ".EXE;.CMD;.BAT";
          const exts = rawExts
            .split(";")
            .map((e) => e.trim())
            .filter(Boolean);
          const list: string[] = [];
          for (const ext of exts) {
            list.push(`${name}${ext.toLowerCase()}`);
          }
          if (!list.includes(`${name}.exe`)) list.unshift(`${name}.exe`);
          return [...new Set(list)];
        })()
      : [name];

  for (const dir of dirs) {
    for (const bin of candidates) {
      const full = join(dir, bin);
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (platform !== "win32") {
          accessSync(full, fsConstants.X_OK);
        }
        return full;
      } catch {
        // not executable / not present
      }
    }
  }
  return null;
}

/**
 * Resolves the `node` binary for `node --test` without ever launching the Electron GUI binary.
 * Prefers a real `node` executable resolved on `PATH`. Only if `node` is absent from `PATH`
 * does it fall back to `process.execPath`, and when running under Electron it attaches
 * `ELECTRON_RUN_AS_NODE=1` exclusively to that single child process's environment.
 */
export function resolveNodeTestProgram(
  runtime: NodeTestRuntimeLookup = {},
): { program: string; envOverrides?: Readonly<Record<string, string>> } {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const onPath = resolveProgramOnPath("node", env, platform);
  if (onPath) {
    return { program: onPath };
  }
  const execPath = runtime.execPath ?? process.execPath;
  const isElectron =
    runtime.isElectron ?? Boolean((process.versions as Record<string, string | undefined>)["electron"]);
  if (isElectron) {
    return {
      program: execPath,
      envOverrides: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return { program: execPath };
}

function localBinPath(workspaceDir: string, name: string): string | null {
  const binName = process.platform === "win32" ? `${name}.cmd` : name;
  const candidate = join(workspaceDir, "node_modules", ".bin", binName);
  return existsSync(candidate) ? candidate : null;
}

function detectWorkspaceTestRunner(
  workspaceDir: string,
  target?: string,
  filter?: string,
  runtime?: NodeTestRuntimeLookup,
): ResolvedTestInvocation | null {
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
        const local = localBinPath(workspaceDir, "vitest");
        const program = local ?? "npx";
        const args = local ? ["run"] : ["--no-install", "vitest", "run"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "vitest",
          program,
          args,
          displayCommand: `vitest run${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if ("jest" in deps || /\bjest\b/.test(testScript)) {
        const local = localBinPath(workspaceDir, "jest");
        const program = local ?? "npx";
        const args = local ? [] : ["--no-install", "jest"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "jest",
          program,
          args,
          displayCommand: `jest${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if (/\bnode\s+--test\b/.test(testScript)) {
        const args = ["--test"];
        if (filter) args.push(`--test-name-pattern=${filter}`);
        if (target) args.push("--", target);
        const nodeRuntime = resolveNodeTestProgram(runtime);
        return {
          runner: "node-test",
          program: nodeRuntime.program,
          args,
          displayCommand: `node ${args.join(" ")}`,
          ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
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
      // fall through to other detectors
    }
  }

  if (existsSync(join(workspaceDir, "Cargo.toml"))) {
    const args = ["test"];
    if (filter) args.push("--", filter);
    return {
      runner: "cargo",
      program: "cargo",
      args,
      displayCommand: `cargo ${args.join(" ")}`,
    };
  }
  if (existsSync(join(workspaceDir, "go.mod"))) {
    const args = ["test", "-v"];
    if (filter) args.push("-run", filter);
    args.push(target ?? "./...");
    return {
      runner: "go",
      program: "go",
      args,
      displayCommand: `go ${args.join(" ")}`,
    };
  }
  if (
    existsSync(join(workspaceDir, "pytest.ini")) ||
    existsSync(join(workspaceDir, "pyproject.toml"))
  ) {
    const args: string[] = [];
    if (filter) args.push("-k", filter);
    if (target) args.push("--", target);
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }
  if (target && /\.(?:[cm]?js|ts)$/.test(target)) {
    const args = ["--test"];
    if (filter) args.push(`--test-name-pattern=${filter}`);
    args.push("--", target);
    const nodeRuntime = resolveNodeTestProgram(runtime);
    return {
      runner: "node-test",
      program: nodeRuntime.program,
      args,
      displayCommand: `node ${args.join(" ")}`,
      ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
    };
  }
  return null;
}

export function resolveSafeTestInvocation(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string; runtime?: NodeTestRuntimeLookup },
): ResolvedTestInvocation | null {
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

  if (!rawCommand) {
    return detectWorkspaceTestRunner(workspaceDir, cleanTarget, cleanFilter, options.runtime);
  }
  if (!isAllowedIdeTestCommand(rawCommand)) {
    throw new Error("Refused disallowed test runner command or shell metacharacters.");
  }

  const tokens = tokenizeSafeCommand(rawCommand);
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
    const args = ["test", ...validated.flags, ...allTargets];
    if (cleanFilter) args.push(cleanFilter);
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
    const local = localBinPath(workspaceDir, "vitest");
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
    const local = localBinPath(workspaceDir, "jest");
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
    const nodeRuntime = resolveNodeTestProgram(options.runtime);
    return {
      runner: "node-test",
      program: nodeRuntime.program,
      args,
      displayCommand: `node ${args.join(" ")}`,
      ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
    };
  }

  if (head === "pytest") {
    const extra = tokens.slice(1);
    const validated = validateRunnerArgs("pytest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = [...validated.flags];
    if (cleanFilter) args.push("-k", cleanFilter);
    if (allTargets.length > 0) args.push("--", ...allTargets);
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }

  if (head === "cargo" && second === "test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("cargo", extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanFilter) {
      if (!args.includes("--")) args.push("--");
      args.push(cleanFilter);
    }
    return {
      runner: "cargo",
      program: "cargo",
      args,
      displayCommand: `cargo ${args.join(" ")}`,
    };
  }

  if (head === "go" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("go", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags];
    if (cleanFilter) args.push("-run", cleanFilter);
    args.push(...allTargets);
    return {
      runner: "go",
      program: "go",
      args,
      displayCommand: `go ${args.join(" ")}`,
    };
  }

  if (head === "dotnet" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("dotnet", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags];
    if (cleanFilter) args.push("--filter", cleanFilter);
    args.push(...allTargets);
    return {
      runner: "dotnet",
      program: "dotnet",
      args,
      displayCommand: `dotnet ${args.join(" ")}`,
    };
  }

  throw new Error("Refused disallowed test runner command.");
}
