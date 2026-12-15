/** The checks her patched worktree must pass, run in the sandbox, in order, stopping at the first failure. */
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { findImportingTests } from "./importScan.ts";
import { readSandboxFile, type SandboxResult, type SandboxRunner } from "./sandbox.ts";
import type { CodeFault } from "./types.ts";

/** Every check a fix passes, in order; the code-fix journal's schema is built from this list. */
export const CHECK_NAMES = [
  "new test",
  "importing tests",
  "typecheck",
  "eslint",
  "prettier",
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
export type CheckResult = { name: CheckName; ok: boolean; output: string };

const OUTPUT_TAIL_CHARS = 4000;
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? text.slice(text.length - OUTPUT_TAIL_CHARS) : text;
}

function describeRun(r: SandboxResult): string {
  const prefix = r.timedOut ? "[timed out]\n" : r.exitCode === null ? "[no exit code]\n" : "";
  return tail(`${prefix}${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`);
}

type Assertion = { status: string; failureMessages: string[] };
type VitestReport = {
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  files: { status: string; assertions: Assertion[] }[];
};

function readReport(json: unknown): VitestReport | null {
  if (typeof json !== "object" || json === null) return null;
  const o = json as Record<string, unknown>;
  const num = (k: string): number => (typeof o[k] === "number" ? o[k] : 0);
  if (!Array.isArray(o.testResults)) return null;
  const files = (o.testResults as unknown[]).map((f) => {
    const fo = typeof f === "object" && f !== null ? (f as Record<string, unknown>) : {};
    const raw = Array.isArray(fo.assertionResults) ? (fo.assertionResults as unknown[]) : [];
    const assertions = raw.map((a): Assertion => {
      const ao = typeof a === "object" && a !== null ? (a as Record<string, unknown>) : {};
      const messages = Array.isArray(ao.failureMessages) ? ao.failureMessages : [];
      return {
        status: typeof ao.status === "string" ? ao.status : "unknown",
        failureMessages: messages.filter((m): m is string => typeof m === "string"),
      };
    });
    return { status: typeof fo.status === "string" ? fo.status : "unknown", assertions };
  });
  return {
    numFailedTests: num("numFailedTests"),
    numPendingTests: num("numPendingTests"),
    numTodoTests: num("numTodoTests"),
    files,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Did her new test fail the way the crash did? Only when a test failed with the recorded error
 * name and its stack names the recorded file and line (any column), not just a path ending alike.
 * With `anyLine` (a replay on a moved base, R22), the recorded file at any line will do.
 */
export function reproduces(
  vitestJson: unknown,
  fault: Pick<CodeFault, "errorName" | "topFrame">,
  opts: { anyLine?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  const report = readReport(vitestJson);
  if (report === null) return { ok: false, reason: "the test run left no readable report" };
  const assertions = report.files.flatMap((f) => f.assertions);
  const firstFailed = assertions.find((a) => a.status === "failed");
  if (firstFailed === undefined) {
    const loadFailed = report.files.some((f) => f.status === "failed" && f.assertions.length === 0);
    return {
      ok: false,
      reason: loadFailed
        ? "the test file failed to load, so no test ran"
        : "no test failed, so the crash was not reproduced",
    };
  }
  const message = firstFailed.failureMessages[0] ?? "";
  if (!message.startsWith(`${fault.errorName}:`)) {
    return {
      ok: false,
      reason: `the first failure is not a ${fault.errorName}: ${message.split("\n")[0] ?? ""}`,
    };
  }
  const where = opts.anyLine === true ? fault.topFrame.replace(/:\d+$/, "") : fault.topFrame;
  const frame = new RegExp(`(^|[\\s(/])${escapeRegExp(where)}:\\d+`);
  if (!frame.test(message)) {
    return { ok: false, reason: `the failure does not come from ${where}` };
  }
  return { ok: true };
}

/** The first failed test's first failure message, or "" when no test failed. */
export function firstFailure(vitestJson: unknown): string {
  const assertions = readReport(vitestJson)?.files.flatMap((f) => f.assertions) ?? [];
  return assertions.find((a) => a.status === "failed")?.failureMessages[0] ?? "";
}

/** Every test in the file ran and passed: at least one passed, none failed, skipped, pending or todo. */
function judgeNewTest(report: VitestReport): string | null {
  const assertions = report.files.flatMap((f) => f.assertions);
  if (assertions.length === 0)
    return "the test file did not run any test (it may have failed to load)";
  const count = (s: string): number => assertions.filter((a) => a.status === s).length;
  const failed = Math.max(report.numFailedTests, count("failed"));
  if (failed > 0) return `${failed} test(s) failed`;
  const notRun = Math.max(
    report.numPendingTests + report.numTodoTests,
    assertions.filter((a) => a.status !== "passed").length,
  );
  if (notRun > 0)
    return `${notRun} test(s) were skipped or did not run; every test must run and pass`;
  return null;
}

/** `node -e` script run in the sandbox: prettier's output for argv[1] is written whole to argv[2]. */
const PRETTIER_TO_FILE = [
  'const { execFileSync } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const [file, out] = process.argv.slice(1);",
  "fs.mkdirSync(path.dirname(out), { recursive: true });",
  'const text = execFileSync(process.execPath, ["node_modules/prettier/bin/prettier.cjs", file], {',
  '  maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "inherit"],',
  "});",
  "fs.writeFileSync(out, text);",
].join("\n");

function vitestArgs(name: string, files: readonly string[]): string[] {
  return [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--configLoader=runner",
    "--reporter=json",
    `--outputFile=/work/.codefix/${name}.json`,
    ...files,
  ];
}

type RunOpts = { worktree: string; wallMs: number; signal?: AbortSignal };

/**
 * Runs vitest on `files` in the sandbox, its JSON report at /work/.codefix/<name>.json. A stale
 * report is removed first, so `json` is this run's report, or undefined when none was written, or
 * what is there is not a plain file the host may safely read (`readSandboxFile`, I4).
 */
export async function runVitestJson(
  run: SandboxRunner,
  name: string,
  files: readonly string[],
  opts: RunOpts,
): Promise<{ result: SandboxResult; json: unknown }> {
  const reportPath = path.join(opts.worktree, ".codefix", `${name}.json`);
  rmSync(reportPath, { force: true });
  const result = await run(vitestArgs(name, files), opts);
  const text = readSandboxFile(reportPath);
  if (text === null) return { result, json: undefined };
  try {
    return { result, json: JSON.parse(text) as unknown };
  } catch {
    return { result, json: undefined };
  }
}

/** Why the run does not show every test in it running and passing, or null when it does. */
export function testRunProblem(vitestJson: unknown, result: SandboxResult): string | null {
  const report = readReport(vitestJson);
  if (report === null) return "no test report was written";
  return judgeNewTest(report) ?? (result.exitCode === 0 ? null : "vitest exited non-zero");
}

type Edit = "eq" | "del" | "ins";
const MAX_EDIT_DISTANCE = 3000;

/** Myers' shortest edit script between two line lists; null when they differ by more than the cap. */
function editScript(a: readonly string[], b: readonly string[]): Edit[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  let v = new Array<number>(2 * max + 3).fill(0);
  const trace: number[][] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      const down =
        k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number));
      let x = down ? (v[offset + k + 1] as number) : (v[offset + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
  }
  if (found < 0) return null;
  const edits: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const pv = trace[d] as number[];
    const k = x - y;
    const down =
      k === -d || (k !== d && (pv[offset + k - 1] as number) < (pv[offset + k + 1] as number));
    const prevK = down ? k + 1 : k - 1;
    const prevX = pv[offset + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      edits.push("eq");
      x--;
      y--;
    }
    edits.push(down ? "ins" : "del");
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    edits.push("eq");
    x--;
    y--;
  }
  return edits.reverse();
}

/** Lines of `before` that `after` changed or lost, plus the gaps where `after` added lines. */
function differingLines(before: readonly string[], after: readonly string[]): Set<number> {
  const differing = new Set<number>();
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endB = before.length;
  let endA = after.length;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
    endB--;
    endA--;
  }
  const edits = editScript(before.slice(start, endB), after.slice(start, endA));
  if (edits === null) {
    // Too different to line up: every line of the middle counts as differing, the safe side.
    for (let i = start; i <= endB + 1; i++) differing.add(i);
    return differing;
  }
  let i = start;
  // A run of changes either removes patched lines (those are the differing lines) or only adds
  // formatter lines, which sit between two patched lines and count against both neighbours.
  let hunkStart = -1;
  let hunkDeleted = false;
  const closeHunk = (): void => {
    if (hunkStart >= 0 && !hunkDeleted) {
      differing.add(hunkStart);
      differing.add(hunkStart + 1);
    }
    hunkStart = -1;
    hunkDeleted = false;
  };
  for (const edit of edits) {
    if (edit === "eq") {
      closeHunk();
      i++;
      continue;
    }
    if (hunkStart < 0) hunkStart = i;
    if (edit === "del") {
      hunkDeleted = true;
      differing.add(i + 1);
      i++;
    }
  }
  closeHunk();
  return differing;
}

type RunContext = {
  run: SandboxRunner;
  worktree: string;
  testPath: string;
  changed: readonly string[];
  changedLines: ReadonlyMap<string, readonly number[]>;
  /** The time limit for all the checks together, not for each run in them (M1). */
  wallMs: number;
  signal?: AbortSignal;
  /** The clock, for tests. */
  now?: () => number;
};

/** What a run the checks had no time left for gives back: a timed-out run that never started. */
const OUT_OF_TIME: SandboxResult = {
  exitCode: null,
  timedOut: true,
  stdout: "",
  stderr: "The checks' time limit ran out before this run.",
};

/**
 * The new test passes (every test in it ran), the tests that import changed files pass, both
 * typechecks pass, eslint passes on the changed files and the new test, and prettier would not
 * reformat any of their lines in `changedLines`. `changed` holds the changed files only, never the
 * new test, so the importing-tests scan leaves the test out.
 * Stops at the first failure; each output is its last 4,000 characters. One deadline holds for
 * them all: each run gets what is left of `wallMs`, and a run with nothing left fails as timed out.
 */
export async function runChecks(ctx: RunContext): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const now = ctx.now ?? Date.now;
  const deadline = now() + ctx.wallMs;
  const run: SandboxRunner = (argv, runOpts) => {
    const left = deadline - now();
    return left > 0 ? ctx.run(argv, { ...runOpts, wallMs: left }) : Promise.resolve(OUT_OF_TIME);
  };
  const opts = { worktree: ctx.worktree, wallMs: ctx.wallMs, signal: ctx.signal };
  const push = (name: CheckName, ok: boolean, output: string): boolean => {
    results.push({ name, ok, output: tail(output) });
    return ok;
  };

  // 1. The new test.
  const { result: newRun, json } = await runVitestJson(run, "new-test", [ctx.testPath], opts);
  const problem = testRunProblem(json, newRun);
  if (problem !== null) {
    push("new test", false, `${problem}\n${describeRun(newRun)}`);
    return results;
  }
  push("new test", true, "");

  // 2. The tests that import a changed file.
  const importing = findImportingTests(ctx.worktree, ctx.changed).filter((t) => t !== ctx.testPath);
  if (importing.length > 0) {
    const r = await run(vitestArgs("importing", importing), opts);
    if (!push("importing tests", r.exitCode === 0 && !r.timedOut, describeRun(r))) return results;
  }

  // 3. Typecheck, both projects.
  for (const project of ["tsconfig.node.json", "tsconfig.web.json"]) {
    const r = await run(
      [
        "--max-old-space-size=4096",
        "node_modules/typescript/lib/tsc.js",
        "--noEmit",
        "-p",
        project,
      ],
      opts,
    );
    const ok = r.exitCode === 0 && !r.timedOut;
    if (!ok) {
      push("typecheck", false, `${project}\n${describeRun(r)}`);
      return results;
    }
  }
  push("typecheck", true, "");

  // 4. eslint and 5. prettier, on the changed files and the new test (R21), those that exist.
  const files = [...ctx.changed, ctx.testPath].filter(
    (f) => CODE_FILE.test(f) && existsSync(path.join(ctx.worktree, f)),
  );
  if (files.length === 0) {
    push("eslint", true, "");
    push("prettier", true, "");
    return results;
  }
  const lint = await run(["node_modules/eslint/bin/eslint.js", "--no-cache", ...files], opts);
  if (!push("eslint", lint.exitCode === 0 && !lint.timedOut, describeRun(lint))) return results;

  const complaints: string[] = [];
  for (const [index, file] of files.entries()) {
    // The formatted text goes to a file, not stdout: the sandbox keeps only the first ~64,000
    // characters of stdout, and a cut-off text would make every later line look reformatted.
    const outName = `prettier-${index}.txt`;
    const outHost = path.join(ctx.worktree, ".codefix", outName);
    rmSync(outHost, { force: true });
    const r = await run(["-e", PRETTIER_TO_FILE, file, `/work/.codefix/${outName}`], opts);
    if (r.exitCode !== 0 || r.timedOut) {
      push("prettier", false, `${file}\n${describeRun(r)}`);
      return results;
    }
    const formatted = readSandboxFile(outHost);
    // Her patched file sits in the read-only part of /work; read the same safe way all the same.
    const patchedText = readSandboxFile(path.join(ctx.worktree, file));
    if (formatted === null || patchedText === null) {
      push("prettier", false, `${file}\nthe formatted text could not be read in full`);
      return results;
    }
    const patched = patchedText.split("\n");
    const touched = new Set(ctx.changedLines.get(file) ?? []);
    const bad = [...differingLines(patched, formatted.split("\n"))]
      .filter((line) => touched.has(line))
      .sort((a, b) => a - b);
    if (bad.length > 0)
      complaints.push(`${file}: prettier would reformat line(s) ${bad.join(", ")}`);
  }
  push("prettier", complaints.length === 0, complaints.join("\n"));
  return results;
}
