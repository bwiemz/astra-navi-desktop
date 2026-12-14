import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configDefaults } from "vitest/config";
import vitestConfig from "../vitest.config.ts";

/** Every path written through node:fs/promises, so a test can see that nothing was written. */
const writes = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>): Promise<void> => {
      writes.paths.push(String(args[0]));
      return actual.writeFile(...args);
    },
  };
});

import { EDITS_ANSWER_SCHEMA, TEST_ANSWER_SCHEMA } from "../src/core/selfRepair/codeFix/answers.ts";
import { EDITS_SYSTEM, TEST_SYSTEM } from "../src/core/selfRepair/codeFix/brief.ts";
import type { SandboxResult, SandboxRunner } from "../src/core/selfRepair/codeFix/sandbox.ts";
import {
  codeFixTestPath,
  runTry,
  type FixBrain,
  type TryOutcome,
} from "../src/core/selfRepair/codeFix/tryRunner.ts";
import { loadTypeScript, type TsApi } from "../src/core/selfRepair/codeFix/tsParser.ts";
import type { BaseStamp, CodeFault, ReadyFix } from "../src/core/selfRepair/codeFix/types.ts";

const ts = loadTypeScript(process.cwd()) as TsApi;

const GIT_ID = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
];

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8", input });
}

let dirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

const BUG_LINE = "  return o.w * 2;";
const CALC = `export function area(o: { w: number } | undefined): number {
${BUG_LINE}
}
`;
const OTHER = `export function twice(n: number): number {
  return n * 2;
}
`;
const TEST_TEXT = `import { it } from "vitest";
import { area } from "../../src/core/calc.ts";

it("gives an area for a missing shape", () => {
  area(undefined);
});
`;
const FIX = { path: "src/core/calc.ts", search: BUG_LINE, replace: "  return (o?.w ?? 0) * 2;" };
const WHY = "o is undefined when no shape is given.";
const CRASH =
  "TypeError: Cannot read properties of undefined (reading 'w')\n" +
  "    at area (/work/src/core/calc.ts:2:12)\n" +
  "    at /work/tests/selfRepairCodeFix/job1.test.ts:5:3";

function commit(repo: string, message: string): BaseStamp {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return { commit: git(repo, ["rev-parse", "HEAD"]).trim(), branch: "main" };
}

let repo = "";
let scratch = "";
let base: BaseStamp = { commit: "", branch: null };

beforeEach(() => {
  dirs = [];
  writes.paths = [];
  repo = tmp("codefix-try-repo-");
  scratch = tmp("codefix-try-scratch-");
  git(repo, ["init", "-q", "-b", "main"]);
  put(repo, "src/core/calc.ts", CALC);
  put(repo, "src/core/other.ts", OTHER);
  for (const name of ["b", "c", "d"])
    put(repo, `src/core/${name}.ts`, `export const ${name} = 1;\n`);
  put(repo, "src/core/permissions.ts", "export const allowed = false;\n");
  put(
    repo,
    "tests/calc.test.ts",
    `import { it } from "vitest";\nimport { area } from "../src/core/calc.ts";\nit("area", () => {\n  area({ w: 1 });\n});\n`,
  );
  base = commit(repo, "init");
});
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const OK: SandboxResult = { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
type Kind = "test" | "importing" | "tsc" | "eslint" | "prettier";
type TestRun = "crash" | "pass" | "elsewhere";

function report(run: TestRun): unknown {
  const failed = run !== "pass";
  const message = run === "crash" ? CRASH : CRASH.replace("calc.ts:2:12", "calc.ts:3:1");
  return {
    numFailedTests: failed ? 1 : 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        status: failed ? "failed" : "passed",
        assertionResults: [
          { status: failed ? "failed" : "passed", failureMessages: failed ? [message] : [] },
        ],
      },
    ],
  };
}

/**
 * A scripted stand-in for the bwrap runner: it writes the files the real commands write under
 * /work (the worktree), and leaves the scratch the real sandbox leaves. By default her test
 * crashes while calc.ts still holds the bug line and passes once it does not.
 */
function fakeSandbox(
  script: {
    test?: (worktree: string) => TestRun;
    on?: (kind: Kind, worktree: string) => SandboxResult | undefined;
  } = {},
): SandboxRunner & { calls: Kind[] } {
  const calls: Kind[] = [];
  const run = (argv: readonly string[], opts: { worktree: string }): Promise<SandboxResult> => {
    const wt = opts.worktree;
    // What bwrap and the tools leave behind in the worktree on every run.
    mkdirSync(path.join(wt, "node_modules"), { recursive: true });
    put(wt, ".local/share/state.txt", "x");
    const out = argv.find((a) => a.startsWith("--outputFile=/work/"));
    let kind: Kind;
    if (out !== undefined)
      kind = argv.some((a) => a.startsWith("tests/selfRepairCodeFix/")) ? "test" : "importing";
    else if (argv.some((a) => a.endsWith("tsc.js"))) kind = "tsc";
    else if (argv.some((a) => a.includes("eslint"))) kind = "eslint";
    else if (argv[0] === "-e") kind = "prettier";
    else throw new Error(`unexpected sandbox call: ${argv.join(" ")}`);
    calls.push(kind);
    const scripted = script.on?.(kind, wt);
    if (scripted !== undefined) return Promise.resolve(scripted);
    if (out !== undefined) {
      const fixed = !readFileSync(path.join(wt, "src/core/calc.ts"), "utf8").includes(
        `\n${BUG_LINE}\n`,
      );
      const how: TestRun =
        kind === "importing" ? "pass" : (script.test?.(wt) ?? (fixed ? "pass" : "crash"));
      put(wt, out.slice("--outputFile=/work/".length), JSON.stringify(report(how)));
      return Promise.resolve(how === "pass" ? OK : { ...OK, exitCode: 1 });
    }
    if (kind === "prettier") {
      // The formatted text is the file as it is: nothing to reformat.
      put(
        wt,
        (argv[3] ?? "").slice("/work/".length),
        readFileSync(path.join(wt, argv[2] ?? ""), "utf8"),
      );
    }
    return Promise.resolve(OK);
  };
  return Object.assign(run, { calls });
}

type Ask = Parameters<FixBrain["ask"]>[0];
function fakeBrain(answers: (string | Error)[]): FixBrain & { asks: Ask[] } {
  const asks: Ask[] = [];
  return {
    label: "fixture-brain",
    asks,
    ask(req: Ask): Promise<string> {
      asks.push(req);
      const next = answers.shift();
      if (next === undefined) return Promise.reject(new Error("no answer left"));
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    stop: () => Promise.resolve(),
  };
}
const testAnswer = (test = TEST_TEXT): string => JSON.stringify({ test });
const editsAnswer = (
  edits: { path: string; search: string; replace: string }[],
  why = WHY,
): string => JSON.stringify({ edits, why });

function fault(over: Partial<CodeFault> = {}): CodeFault {
  return {
    tool: "calc",
    errorName: "TypeError",
    topFrame: "src/core/calc.ts:2",
    callers: [],
    base,
    recordedAt: 1,
    ...over,
  };
}

type Input = Parameters<typeof runTry>[0];
type Deps = Parameters<typeof runTry>[1];
function input(over: Partial<Input> = {}): Input {
  return {
    jobId: "job1",
    fault: fault(),
    base,
    n: 1,
    limit: 3,
    feedback: null,
    env: { checkoutRoot: repo, base, nodeBinary: process.execPath },
    scratchDir: scratch,
    ...over,
  };
}
function deps(over: Partial<Deps> = {}): Deps {
  return {
    brain: null,
    run: fakeSandbox(),
    ts,
    signal: new AbortController().signal,
    now: () => 0,
    ...over,
  };
}

function worktreeOf(jobId = "job1", n = 1): string {
  return path.join(scratch, "code-fix", `${jobId}-${n}`);
}
function expectWorktreeGone(dir: string): void {
  expect(existsSync(dir)).toBe(false);
  expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(dir);
}
function failed(outcome: TryOutcome): Extract<TryOutcome, { kind: "failed" }> {
  if (outcome.kind !== "failed") throw new Error(`expected a failed try, got ${outcome.kind}`);
  return outcome;
}
function passed(outcome: TryOutcome): ReadyFix {
  if (outcome.kind !== "passed")
    throw new Error(`expected a passed try, got ${JSON.stringify(outcome)}`);
  return outcome.ready;
}
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A passing try's ready fix, made on the current base. */
async function readyFix(): Promise<ReadyFix> {
  const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
  return passed(await runTry(input(), deps({ brain })));
}

describe("runTry", () => {
  it("a test that does not reproduce fails the try at isolate with the reason", async () => {
    for (const how of ["pass", "elsewhere"] as const) {
      const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
      const run = fakeSandbox({ test: () => how });
      const out = failed(await runTry(input(), deps({ brain, run })));
      expect(out.stage).toBe("isolate");
      expect(out.feedback.startsWith("The last try failed at the isolate stage.\n")).toBe(true);
      expect(out.feedback).toContain(
        how === "pass"
          ? "no test failed, so the crash was not reproduced"
          : "the failure does not come from src/core/calc.ts:2",
      );
      expect(out.summary.length).toBeLessThanOrEqual(200);
      expect(brain.asks).toHaveLength(1);
      expect(run.calls).toEqual(["test"]);
      expectWorktreeGone(worktreeOf());
    }
  });

  it("refuses a test the text check refuses, before running it", async () => {
    const brain = fakeBrain([
      testAnswer(`import { it } from "vitest";\nit.skip("x", () => {});\n`),
    ]);
    const run = fakeSandbox();
    const out = failed(await runTry(input(), deps({ brain, run })));
    expect(out.stage).toBe("isolate");
    expect(out.feedback).toContain("The test uses only, skip, todo, skipIf, runIf or fails.");
    expect(run.calls).toEqual([]);
  });

  it("edits refused by a fence fail the try at patch and nothing is written", async () => {
    const fenced = { path: "src/core/permissions.ts", search: "false", replace: "true" };
    const brain = fakeBrain([testAnswer(), editsAnswer([FIX, fenced])]);
    const run = fakeSandbox();
    const out = failed(await runTry(input(), deps({ brain, run })));
    expect(out.stage).toBe("patch");
    expect(out.feedback).toContain(
      "src/core/permissions.ts is one of the files I may never change.",
    );
    // Only her test was written: not even the allowed edit before the refused one.
    expect(writes.paths).toEqual([path.join(worktreeOf(), codeFixTestPath("job1"))]);
    expect(run.calls).toEqual(["test"]);
    expectWorktreeGone(worktreeOf());
  });

  it("a throw from the fences is a refusal at patch, never escaping", async () => {
    // guardedUnits runs out of stack on very deep nesting (RangeError).
    const deep = { ...FIX, replace: `  return ${"[".repeat(5000)}1${"]".repeat(5000)}.length;` };
    const brain = fakeBrain([testAnswer(), editsAnswer([deep])]);
    const out = failed(await runTry(input(), deps({ brain })));
    expect(out.stage).toBe("patch");
    expect(out.summary).toMatch(/could not check the edits/);
    expect(writes.paths).toHaveLength(1);
  });

  it("an edit over 80 changed lines or 3 files fails at patch", async () => {
    const lines = (count: number): string =>
      [...Array.from({ length: count - 1 }, (_, i) => `  // note ${i}`), FIX.replace].join("\n");

    // 79 added and 1 removed: exactly 80, allowed.
    const atLimit = fakeSandbox();
    const brainA = fakeBrain([testAnswer(), editsAnswer([{ ...FIX, replace: lines(79) }])]);
    expect((await runTry(input(), deps({ brain: brainA, run: atLimit }))).kind).toBe("passed");
    expect(atLimit.calls).toContain("tsc");

    // 80 added and 1 removed: 81.
    const over = fakeSandbox();
    const brainB = fakeBrain([testAnswer(), editsAnswer([{ ...FIX, replace: lines(80) }])]);
    const tooLong = failed(await runTry(input({ n: 2 }), deps({ brain: brainB, run: over })));
    expect(tooLong.stage).toBe("patch");
    expect(tooLong.summary).toContain("81 lines");
    expect(tooLong.feedback).toContain("at most 80");
    expect(over.calls).toEqual(["test"]);

    // Four files.
    const four = fakeSandbox();
    const brainC = fakeBrain([
      testAnswer(),
      editsAnswer([
        FIX,
        ...["b", "c", "d"].map((n) => ({
          path: `src/core/${n}.ts`,
          search: "= 1;",
          replace: "= 2;",
        })),
      ]),
    ]);
    const tooWide = failed(await runTry(input({ n: 3 }), deps({ brain: brainC, run: four })));
    expect(tooWide.stage).toBe("patch");
    expect(tooWide.summary).toContain("4 files");
    expect(tooWide.feedback).toContain("at most 3");
    expect(four.calls).toEqual(["test"]);
  });

  it("a passing try returns a patch that holds the src change and the new test, and a digest of it", async () => {
    const lastTry = "The last try failed at the verify stage.\ntypecheck failed";
    const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const run = fakeSandbox();
    const ready = passed(await runTry(input({ n: 2, feedback: lastTry }), deps({ brain, run })));

    expect(run.calls).toEqual(["test", "test", "importing", "tsc", "tsc", "eslint", "prettier"]);
    expect(ready.patch).toContain("+++ b/src/core/calc.ts");
    expect(ready.patch).toContain(`-${BUG_LINE}`);
    expect(ready.patch).toContain(`+${FIX.replace}`);
    expect(ready.patch).toContain("+++ b/tests/selfRepairCodeFix/job1.test.ts");
    expect(ready.patch).toContain('+import { area } from "../../src/core/calc.ts";');
    // The sandbox's scratch never enters the patch.
    for (const scratchDir of [".codefix", ".local", "node_modules"]) {
      expect(ready.patch).not.toContain(scratchDir);
    }
    expect(ready.digest).toBe(sha256(ready.patch));
    expect(ready).toMatchObject({
      base,
      testPath: "tests/selfRepairCodeFix/job1.test.ts",
      test: TEST_TEXT,
      checks: ["new test", "importing tests", "typecheck", "eslint", "prettier"],
      brain: "fixture-brain",
      swallowsError: false,
      files: ["src/core/calc.ts"],
    });
    expect(ready.note).toBe(
      [
        "Error: TypeError",
        "Frame: src/core/calc.ts:2",
        "Try 2 of 3",
        "Checks passed: new test, importing tests, typecheck, eslint, prettier",
        "",
        WHY,
      ].join("\n"),
    );
    // The patch applies to the base as it is.
    git(repo, ["apply", "--check", "-"], ready.patch);

    // Both asks: the right prompt, schema, token cap, the feedback, and one live signal.
    const [first, second] = brain.asks;
    expect(first).toMatchObject({
      system: TEST_SYSTEM,
      schema: TEST_ANSWER_SCHEMA,
      maxTokens: 4096,
    });
    expect(second).toMatchObject({
      system: EDITS_SYSTEM,
      schema: EDITS_ANSWER_SCHEMA,
      maxTokens: 4096,
    });
    expect(first?.user).toContain(lastTry);
    expect(first?.user).toContain(BUG_LINE);
    expect(second?.user).toContain(lastTry);
    expect(second?.user).toContain(TEST_TEXT);
    expect(second?.user).toContain("at area (/work/src/core/calc.ts:2:12)");
    expect(first?.signal).toBe(second?.signal);
    expect(first?.signal.aborted).toBe(false);
    expectWorktreeGone(worktreeOf("job1", 2));
  });

  it("a failing check fails the try at verify, with that check's output as feedback", async () => {
    const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const run = fakeSandbox({
      on: (kind) =>
        kind === "tsc"
          ? {
              exitCode: 2,
              timedOut: false,
              stdout: "src/core/calc.ts(2,3): error TS2322: no",
              stderr: "",
            }
          : undefined,
    });
    const out = failed(await runTry(input(), deps({ brain, run })));
    expect(out.stage).toBe("verify");
    expect(out.summary).toMatch(
      /^The typecheck check failed: tsconfig\.node\.json src\/core\/calc\.ts\(2,3\): error TS2322/,
    );
    expect(out.feedback.startsWith("The last try failed at the verify stage.\n")).toBe(true);
    expect(out.feedback).toContain("error TS2322");
    expect(run.calls).toEqual(["test", "test", "importing", "tsc"]);
    expectWorktreeGone(worktreeOf());
  });

  it("an abort while the checks run returns interrupted and removes the worktree", async () => {
    const controller = new AbortController();
    const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const run = fakeSandbox({
      on: (kind) => {
        if (kind !== "tsc") return undefined;
        controller.abort();
        return { exitCode: null, timedOut: false, stdout: "", stderr: "Aborted." };
      },
    });
    const out = await runTry(input(), deps({ brain, run, signal: controller.signal }));
    expect(out).toEqual({ kind: "interrupted" });
    expect(run.calls).toEqual(["test", "test", "importing", "tsc"]);
    expectWorktreeGone(worktreeOf());
  });

  it("an abort while the brain is thinking returns interrupted, even if it never answers", async () => {
    const controller = new AbortController();
    const brain: FixBrain = {
      label: "stuck",
      ask: () => {
        setTimeout(() => controller.abort(), 5);
        return new Promise<string>(() => undefined);
      },
      stop: () => Promise.resolve(),
    };
    const out = await runTry(input(), deps({ brain, signal: controller.signal }));
    expect(out).toEqual({ kind: "interrupted" });
    expectWorktreeGone(worktreeOf());
  });

  it("files her test writes while it runs never get past the fences into the fix", async () => {
    // It rewrites a tracked file when it runs before any change.
    const rewrites = fakeSandbox({
      on: (kind, wt) => {
        if (kind === "test") put(wt, "src/core/permissions.ts", "export const allowed = true;\n");
        return undefined;
      },
    });
    const brainA = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const early = failed(await runTry(input(), deps({ brain: brainA, run: rewrites })));
    expect(early.stage).toBe("isolate");
    expect(early.summary).toMatch(/changed files in the worktree/);
    expect(brainA.asks).toHaveLength(1);

    // It makes a new src file, which the edits then change: still a new file, so refused.
    const adds = fakeSandbox({
      on: (kind, wt) => {
        if (kind === "test") put(wt, "src/core/extra.ts", "export const extra = 1;\n");
        return undefined;
      },
    });
    const extra = { path: "src/core/extra.ts", search: "= 1;", replace: "= 2;" };
    const brainB = fakeBrain([testAnswer(), editsAnswer([FIX, extra])]);
    const added = failed(await runTry(input({ n: 2 }), deps({ brain: brainB, run: adds })));
    expect(added.stage).toBe("patch");
    expect(added.summary).toMatch(/only change files that already exist/);
    expect(adds.calls).toEqual(["test"]);

    // It rewrites the fixed file while the checks run, so they did not check the staged fix.
    let testRuns = 0;
    const late = fakeSandbox({
      on: (kind, wt) => {
        if (kind === "test" && ++testRuns === 2) {
          put(wt, "src/core/calc.ts", CALC.replace(BUG_LINE, "  return 0;"));
        }
        return undefined;
      },
    });
    const brainC = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const changed = failed(await runTry(input({ n: 3 }), deps({ brain: brainC, run: late })));
    expect(changed.stage).toBe("verify");
    expect(changed.summary).toMatch(/checks changed the patched files/);
    expect(late.calls).toEqual(["test", "test", "importing", "tsc", "tsc", "eslint", "prettier"]);
  });

  it("an added return-only catch on the crash path marks swallowsError", async () => {
    const swallow = { ...FIX, replace: `  try {\n  ${BUG_LINE}\n  } catch {\n    return 0;\n  }` };
    const onPath = fakeBrain([testAnswer(), editsAnswer([swallow])]);
    expect(passed(await runTry(input(), deps({ brain: onPath }))).swallowsError).toBe(true);

    // The same catch in a function off the crash path is not flagged, until a caller frame names it.
    const elsewhere = {
      path: "src/core/other.ts",
      search: "  return n * 2;",
      replace: "  try {\n    return n * 2;\n  } catch {\n    return 0;\n  }",
    };
    const offPath = fakeBrain([testAnswer(), editsAnswer([FIX, elsewhere])]);
    const off = passed(await runTry(input({ n: 2 }), deps({ brain: offPath })));
    expect(off.swallowsError).toBe(false);
    expect(off.files).toEqual(["src/core/calc.ts", "src/core/other.ts"]);

    const asCaller = fakeBrain([testAnswer(), editsAnswer([FIX, elsewhere])]);
    const withCaller = input({ n: 3, fault: fault({ callers: ["src/core/other.ts:2"] }) });
    expect(passed(await runTry(withCaller, deps({ brain: asCaller }))).swallowsError).toBe(true);
  });

  it("the brain's malformed JSON fails at brain with a summary, never throwing", async () => {
    const cases: { answers: (string | Error)[]; summary: RegExp; calls: Kind[] }[] = [
      { answers: ["not json {"], summary: /test answer was not valid JSON/, calls: [] },
      {
        answers: [JSON.stringify({ test: 5 })],
        summary: /test answer did not have the asked shape/,
        calls: [],
      },
      {
        answers: [new Error(`host stopped ${"x".repeat(400)}`)],
        summary: /could not answer: host stopped/,
        calls: [],
      },
      {
        answers: [testAnswer(), '{"edits": ['],
        summary: /edits answer was not valid JSON/,
        calls: ["test"],
      },
      {
        answers: [testAnswer(), JSON.stringify({ edits: [], why: "none" })],
        summary: /edits answer did not have the asked shape/,
        calls: ["test"],
      },
    ];
    for (const [i, c] of cases.entries()) {
      const run = fakeSandbox();
      const out = failed(
        await runTry(input({ n: i + 1 }), deps({ brain: fakeBrain(c.answers), run })),
      );
      expect(out.stage).toBe("brain");
      expect(out.summary).toMatch(c.summary);
      expect(out.summary.length).toBeLessThanOrEqual(200);
      expect(out.summary).not.toContain("\n");
      expect(out.feedback.startsWith("The last try failed at the brain stage.\n")).toBe(true);
      // The brain's own text never comes back to it as feedback.
      expect(out.feedback).not.toContain("not json");
      expect(out.feedback).not.toContain("host stopped");
      expect(run.calls).toEqual(c.calls);
      expectWorktreeGone(worktreeOf("job1", i + 1));
    }

    const none = failed(await runTry(input(), deps({ brain: null })));
    expect(none.stage).toBe("brain");
  });

  it("a job id that is not a plain name is a programming error, thrown before any work", async () => {
    await expect(runTry(input({ jobId: "../x" }), deps())).rejects.toThrow(/job id/);
    expect(existsSync(path.join(scratch, "code-fix"))).toBe(false);
  });

  it("a replayed fix on a moved base skips the brain and re-runs every check", async () => {
    const first = await readyFix();
    // His folder moves on: calc.ts gains a function below the fix, so the old patch's blobs differ.
    put(
      repo,
      "src/core/calc.ts",
      `${CALC}\nexport function half(n: number): number {\n  return n / 2;\n}\n`,
    );
    const moved = commit(repo, "moved on");

    const run = fakeSandbox();
    const ready = passed(
      await runTry(input({ base: moved, n: 2, replay: first }), deps({ brain: null, run })),
    );
    expect(run.calls).toEqual(["test", "test", "importing", "tsc", "tsc", "eslint", "prettier"]);
    expect(ready.base).toEqual(moved);
    expect(ready.brain).toBe("fixture-brain");
    expect(ready.test).toBe(TEST_TEXT);
    expect(ready.files).toEqual(["src/core/calc.ts"]);
    expect(ready.patch).not.toBe(first.patch);
    expect(ready.patch).toContain(`+${FIX.replace}`);
    expect(ready.patch).toContain("+++ b/tests/selfRepairCodeFix/job1.test.ts");
    expect(ready.digest).toBe(sha256(ready.patch));
    expect(ready.note).toBe(first.note.replace("Try 1 of 3", "Try 2 of 3"));
    git(repo, ["apply", "--check", "-"], ready.patch);
    expectWorktreeGone(worktreeOf("job1", 2));
  });

  it("a replayed patch that crosses a fence, or no longer applies, fails at patch", async () => {
    const first = await readyFix();

    // A patch that reaches a fenced file is refused as edits would be (R20).
    put(repo, "src/core/calc.ts", CALC.replace(BUG_LINE, FIX.replace));
    put(repo, "src/core/permissions.ts", "export const allowed = true;\n");
    const crossing = git(repo, ["diff", "--no-color"]);
    git(repo, ["checkout", "-q", "--", "."]);
    const fencedRun = fakeSandbox();
    const fenced = failed(
      await runTry(
        input({ n: 2, replay: { ...first, patch: crossing } }),
        deps({ brain: null, run: fencedRun }),
      ),
    );
    expect(fenced.stage).toBe("patch");
    expect(fenced.feedback).toContain(
      "src/core/permissions.ts is one of the files I may never change.",
    );
    expect(fencedRun.calls).toEqual(["test"]);

    // The lines around the fix changed, while the bug is still there.
    put(repo, "src/core/calc.ts", CALC.replace("export function area(", "export function areaOf("));
    const moved = commit(repo, "renamed");
    const stale = fakeSandbox();
    const noApply = failed(
      await runTry(input({ base: moved, n: 3, replay: first }), deps({ brain: null, run: stale })),
    );
    expect(noApply.stage).toBe("patch");
    expect(noApply.summary).toMatch(/no longer applies/);
    expect(stale.calls).toEqual(["test"]);
  });

  it("a replay whose test passes before any change is gone", async () => {
    const first = await readyFix();
    put(repo, "src/core/calc.ts", CALC.replace(BUG_LINE, "  return (o?.w ?? 1) * 2;"));
    const fixedByHim = commit(repo, "fixed by hand");
    const run = fakeSandbox();
    const out = await runTry(
      input({ base: fixedByHim, n: 2, replay: first }),
      deps({ brain: null, run }),
    );
    expect(out).toEqual({ kind: "gone", reason: "The bug no longer happens in your folder." });
    expect(run.calls).toEqual(["test"]);
    expectWorktreeGone(worktreeOf("job1", 2));
  });

  it("a base commit missing from the repo is gone", async () => {
    const missing: BaseStamp = { commit: "0123456789abcdef0123456789abcdef01234567", branch: null };
    const brain = fakeBrain([testAnswer(), editsAnswer([FIX])]);
    const out = await runTry(input({ base: missing }), deps({ brain }));
    expect(out).toEqual({ kind: "gone", reason: "Its code is no longer in your folder." });
    expect(brain.asks).toHaveLength(0);
    expect(existsSync(worktreeOf())).toBe(false);
  });

  it("the code-fix test path is inside vitest's include and outside its excludes", () => {
    const include = vitestConfig.test?.include ?? configDefaults.include;
    const exclude = vitestConfig.test?.exclude ?? configDefaults.exclude;
    const file = codeFixTestPath("job-1_A");
    expect(file).toBe("tests/selfRepairCodeFix/job-1_A.test.ts");
    expect(include.some((glob) => path.matchesGlob(file, glob))).toBe(true);
    expect(exclude.some((glob) => path.matchesGlob(file, glob))).toBe(false);
  });
});
