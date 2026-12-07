import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

const MAX_OUTPUT_CHARS = 32 * 1024;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 180_000;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface ExtensionTestFailure {
  name: string;
  file?: string;
  line?: number;
  message: string;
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

export function resolveCanonicalSync(inputPath: string): { path: string; loop: boolean } {
  const clean = inputPath.replace(/\\/g, "/");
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
      if (hops > 64) return { path: candidate, loop: true };
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: candidate, loop: true };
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

  return { path: buildPath(resolvedSegs), loop: false };
}

function normCompare(p: string): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export function isInsideWorkspace(targetPath: string, workspaceDir: string): boolean {
  if (!targetPath || !workspaceDir || targetPath.includes("\0") || workspaceDir.includes("\0")) {
    return false;
  }
  const wsResolved = resolve(workspaceDir);
  const targetResolved = resolve(wsResolved, targetPath);
  const wsNorm = normCompare(wsResolved);
  const tNorm = normCompare(targetResolved);
  if (tNorm !== wsNorm && !tNorm.startsWith(wsNorm.endsWith("/") ? wsNorm : `${wsNorm}/`)) {
    return false;
  }
  const wsCanon = resolveCanonicalSync(wsResolved);
  if (wsCanon.loop) return false;
  const rawJoined = isAbsolute(targetPath) ? targetPath : join(wsResolved, targetPath);
  const targetCanon = resolveCanonicalSync(rawJoined);
  if (targetCanon.loop) return false;
  const cWs = normCompare(wsCanon.path);
  const cT = normCompare(targetCanon.path);
  return cT === cWs || cT.startsWith(cWs.endsWith("/") ? cWs : `${cWs}/`);
}

function localBin(workspaceDir: string, name: string): string | null {
  const binName = process.platform === "win32" ? `${name}.cmd` : name;
  const candidate = join(workspaceDir, "node_modules", ".bin", binName);
  return existsSync(candidate) ? candidate : null;
}

function validateRunnerArgs(
  runner: string,
  extra: readonly string[],
  workspaceDir: string,
): void {
  const policy = RUNNER_ARG_POLICIES[runner];
  if (!policy) {
    throw new Error(`Refused unknown test runner "${runner}".`);
  }
  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i] ?? "";
    if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) {
      throw new Error(`Refused unsafe test argument "${arg.slice(0, 40)}".`);
    }
    if (i === 0 && policy.subcommands?.has(arg)) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (policy.exactFlags.has(arg)) {
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!policy.filterValueFlags.has(flag)) {
          throw new Error(`Refused disallowed test runner flag "${flag}".`);
        }
        assertSafeFilterValue(val, `value for flag "${flag}"`);
        continue;
      }
      if (policy.filterValueFlags.has(arg)) {
        const next = extra[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for test runner flag "${arg}".`);
        }
        assertSafeFilterValue(next, `value for flag "${arg}"`);
        i += 1;
        continue;
      }
      throw new Error(`Refused disallowed test runner flag "${arg}".`);
    }

    if (policy.positionalKind === "filter") {
      if (arg.includes("/") || arg.includes("\\")) {
        throw new Error(`Refused path-like filter argument "${arg}".`);
      }
      assertSafeFilterValue(arg, "test filter");
    } else {
      const candidate =
        policy.allowGoEllipsis && (arg === "./..." || arg.endsWith("/..."))
          ? arg === "./..."
            ? "."
            : arg.slice(0, -4)
          : arg;
      if (!isInsideWorkspace(candidate, workspaceDir)) {
        throw new Error(`Refused test target outside workspace: "${arg}".`);
      }
    }
  }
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
        if (target) args.push(target);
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
    const args = [...(target ? [target] : []), ...(filter ? ["-k", filter] : [])];
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }
  if (target && /\.(?:[cm]?js|ts)$/.test(target)) {
    const args = ["--test", ...(filter ? [`--test-name-pattern=${filter}`] : []), target];
    return { runner: "node-test", program: "node", args, displayCommand: `node ${args.join(" ")}` };
  }
  return null;
}

function resolveInvocation(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string },
): Invocation | null {
  let cleanTarget: string | undefined;
  if (typeof options.target === "string" && options.target.trim()) {
    const rawTarget = options.target.trim();
    if (
      rawTarget.startsWith("-") ||
      rawTarget.length > 260 ||
      hasForbiddenCommandChars(rawTarget) ||
      !isInsideWorkspace(rawTarget, workspaceDir)
    ) {
      throw new Error("Refused test target outside workspace or with unsafe characters.");
    }
    const absTarget = isAbsolute(rawTarget) ? rawTarget : join(workspaceDir, rawTarget);
    const rel = relative(workspaceDir, absTarget).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Refused test target outside workspace.");
    }
    cleanTarget = rel;
  }

  let cleanFilter: string | undefined;
  if (typeof options.filter === "string" && options.filter.trim()) {
    cleanFilter = assertSafeFilterValue(options.filter, "test filter");
  }

  const rawCommand = typeof options.command === "string" ? options.command.trim() : "";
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
    const extra = tokens.slice(second === "run" ? 3 : 2);
    validateRunnerArgs("npm", extra, workspaceDir);
    const args = [...tokens.slice(1)];
    if (cleanTarget || cleanFilter) {
      if (!args.includes("--")) args.push("--");
      if (cleanTarget) args.push(cleanTarget);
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
    validateRunnerArgs(head, extra, workspaceDir);
    const args = ["test", ...extra, ...(cleanTarget ? [cleanTarget] : []), ...(cleanFilter ? [cleanFilter] : [])];
    return {
      runner: head,
      program: process.platform === "win32" ? `${head}.cmd` : head,
      args,
      displayCommand: `${head} ${args.join(" ")}`,
    };
  }
  if (head === "vitest" || (head === "npx" && second === "vitest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    validateRunnerArgs("vitest", extra, workspaceDir);
    const local = localBin(workspaceDir, "vitest");
    const hasSub = extra[0] === "run";
    const vitestArgs = [...(hasSub ? [] : ["run"]), ...extra];
    if (cleanTarget) vitestArgs.push(cleanTarget);
    if (cleanFilter) vitestArgs.push("-t", cleanFilter);
    return {
      runner: "vitest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? vitestArgs : ["--no-install", "vitest", ...vitestArgs],
      displayCommand: `vitest ${vitestArgs.join(" ")}`,
    };
  }
  if (head === "jest" || (head === "npx" && second === "jest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    validateRunnerArgs("jest", extra, workspaceDir);
    const local = localBin(workspaceDir, "jest");
    const jestArgs = [...extra];
    if (cleanTarget) jestArgs.push(cleanTarget);
    if (cleanFilter) jestArgs.push("-t", cleanFilter);
    return {
      runner: "jest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? jestArgs : ["--no-install", "jest", ...jestArgs],
      displayCommand: `jest ${jestArgs.join(" ")}`,
    };
  }
  if (head === "node" && second === "--test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("node-test", extra, workspaceDir);
    const args = ["--test", ...extra];
    if (cleanFilter) args.push(`--test-name-pattern=${cleanFilter}`);
    if (cleanTarget) args.push(cleanTarget);
    return { runner: "node-test", program: "node", args, displayCommand: `node ${args.join(" ")}` };
  }
  if (head === "pytest") {
    const extra = tokens.slice(1);
    validateRunnerArgs("pytest", extra, workspaceDir);
    const args = [...extra, ...(cleanTarget ? [cleanTarget] : []), ...(cleanFilter ? ["-k", cleanFilter] : [])];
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
    validateRunnerArgs("go", extra, workspaceDir);
    const args = ["test", ...extra, ...(cleanFilter ? ["-run", cleanFilter] : []), ...(cleanTarget ? [cleanTarget] : [])];
    return { runner: "go", program: "go", args, displayCommand: `go ${args.join(" ")}` };
  }
  if (head === "dotnet" && second === "test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("dotnet", extra, workspaceDir);
    const args = ["test", ...extra, ...(cleanFilter ? ["--filter", cleanFilter] : []), ...(cleanTarget ? [cleanTarget] : [])];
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

export async function executeWorkspaceTests(options: {
  workspace: string;
  target?: string;
  filter?: string;
  command?: string;
  timeoutMs?: number;
  onOutput?: (chunk: string) => void;
}): Promise<ExtensionTestRunResult> {
  const canon = resolveCanonicalSync(resolve(options.workspace));
  if (canon.loop) throw new Error("Refused workspace path with symbolic link loop.");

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
  const started = Date.now();

  return new Promise<ExtensionTestRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(invocation.program, invocation.args, {
      cwd: canon.path,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" },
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

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 1500).unref();
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number, spawnErr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Math.max(0, Date.now() - started);
      const parsed = parseOutput(invocation.runner, stdout, stderr, exitCode);
      const output = stripAnsi([stdout, stderr, spawnErr].filter(Boolean).join("\n"))
        .trim()
        .slice(0, MAX_OUTPUT_CHARS);
      const summary = timedOut
        ? `${invocation.runner}: timed out after ${timeoutMs}ms`
        : spawnErr
          ? `${invocation.runner}: failed to launch (${spawnErr})`
          : parsed.summary;
      resolvePromise({
        ok: !timedOut && !spawnErr && exitCode === 0 && parsed.failed === 0,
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
        command: invocation.displayCommand,
      });
    };

    child.on("error", (err) => finish(-1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : -1));
  });
}
