/** The checks her patched worktree must pass, run in the sandbox, in order, stopping at the first failure. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { findImportingTests } from "./importScan.ts";
import type { SandboxResult, SandboxRunner } from "./sandbox.ts";
import type { CodeFault } from "./types.ts";

export type CheckName = "new test" | "importing tests" | "typecheck" | "eslint" | "prettier";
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
 */
export function reproduces(
  vitestJson: unknown,
  fault: Pick<CodeFault, "errorName" | "topFrame">,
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
  const frame = new RegExp(`(^|[\\s(/])${escapeRegExp(fault.topFrame)}:\\d+`);
  if (!frame.test(message)) {
    return { ok: false, reason: `the failure does not come from ${fault.topFrame}` };
  }
  return { ok: true };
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
  const n = endB - start;
  const m = endA - start;
  if (n * m > 4_000_000) {
    for (let i = start; i < endB; i++) differing.add(i + 1);
    if (n === 0) {
      differing.add(start);
      differing.add(start + 1);
    }
    return differing;
  }
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = lcs[i] as number[];
      row[j] =
        before[start + i] === after[start + j]
          ? ((lcs[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((lcs[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  let i = 0;
  let j = 0;
  const at = (x: number, y: number): number => (lcs[x] as number[])[y] as number;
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
  const openHunk = (): void => {
    if (hunkStart < 0) hunkStart = start + i;
  };
  while (i < n || j < m) {
    if (i < n && j < m && before[start + i] === after[start + j]) {
      closeHunk();
      i++;
      j++;
    } else if (i < n && (j >= m || at(i + 1, j) >= at(i, j + 1))) {
      openHunk();
      hunkDeleted = true;
      differing.add(start + i + 1);
      i++;
    } else {
      openHunk();
      j++;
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
  wallMs: number;
  signal?: AbortSignal;
};

/**
 * The new test passes (every test in it ran), the tests that import changed files pass, both
 * typechecks pass, eslint passes, and prettier would not reformat any line the patch touched.
 * Stops at the first failure; each output is its last 4,000 characters.
 */
export async function runChecks(ctx: RunContext): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const opts = { worktree: ctx.worktree, wallMs: ctx.wallMs, signal: ctx.signal };
  const push = (name: CheckName, ok: boolean, output: string): boolean => {
    results.push({ name, ok, output: tail(output) });
    return ok;
  };

  // 1. The new test.
  const newRun = await ctx.run(vitestArgs("new-test", [ctx.testPath]), opts);
  let report: VitestReport | null = null;
  try {
    report = readReport(
      JSON.parse(readFileSync(path.join(ctx.worktree, ".codefix", "new-test.json"), "utf8")),
    );
  } catch {
    // No readable report: reported just below.
  }
  if (report === null) {
    push("new test", false, `no test report was written\n${describeRun(newRun)}`);
    return results;
  }
  const problem = judgeNewTest(report) ?? (newRun.exitCode === 0 ? null : "vitest exited non-zero");
  if (problem !== null) {
    push("new test", false, `${problem}\n${describeRun(newRun)}`);
    return results;
  }
  push("new test", true, "");

  // 2. The tests that import a changed file.
  const importing = findImportingTests(ctx.worktree, ctx.changed).filter((t) => t !== ctx.testPath);
  if (importing.length > 0) {
    const r = await ctx.run(vitestArgs("importing", importing), opts);
    if (!push("importing tests", r.exitCode === 0 && !r.timedOut, describeRun(r))) return results;
  }

  // 3. Typecheck, both projects.
  for (const project of ["tsconfig.node.json", "tsconfig.web.json"]) {
    const r = await ctx.run(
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

  // 4. eslint and 5. prettier, on the changed files that still exist.
  const files = ctx.changed.filter(
    (f) => CODE_FILE.test(f) && existsSync(path.join(ctx.worktree, f)),
  );
  if (files.length === 0) {
    push("eslint", true, "");
    push("prettier", true, "");
    return results;
  }
  const lint = await ctx.run(["node_modules/eslint/bin/eslint.js", "--no-cache", ...files], opts);
  if (!push("eslint", lint.exitCode === 0 && !lint.timedOut, describeRun(lint))) return results;

  const complaints: string[] = [];
  for (const file of files) {
    const r = await ctx.run(["node_modules/prettier/bin/prettier.cjs", file], opts);
    if (r.exitCode !== 0 || r.timedOut) {
      push("prettier", false, `${file}\n${describeRun(r)}`);
      return results;
    }
    const patched = readFileSync(path.join(ctx.worktree, file), "utf8").split("\n");
    const touched = new Set(ctx.changedLines.get(file) ?? []);
    const bad = [...differingLines(patched, r.stdout.split("\n"))]
      .filter((line) => touched.has(line))
      .sort((a, b) => a - b);
    if (bad.length > 0)
      complaints.push(`${file}: prettier would reformat line(s) ${bad.join(", ")}`);
  }
  push("prettier", complaints.length === 0, complaints.join("\n"));
  return results;
}
