/**
 * One try at fixing her own code. In a fresh worktree of the job's base, the brain writes a test
 * that must fail the way the crash did, then exact edits; the fences check the edits before
 * anything is written, every check runs in the sandbox, and a pass gives the patch.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { z } from "zod";
import {
  EDITS_ANSWER_SCHEMA,
  EditsAnswer,
  TEST_ANSWER_SCHEMA,
  TestAnswer,
  checkTestText,
} from "./answers.ts";
import { EDITS_SYSTEM, TEST_SYSTEM, buildBrief, feedbackForNextTry } from "./brief.ts";
import {
  firstFailure,
  reproduces,
  runChecks,
  runVitestJson,
  testRunProblem,
  type CheckName,
} from "./checks.ts";
import { applyEdit, checkEdits, type Edit } from "./fences.ts";
import { addDetachedWorktree, dirtyTracked, mustGit, removeWorktree, runGit } from "./git.ts";
import type { SandboxRunner } from "./sandbox.ts";
import { newSwallowingCatches, type TsApi } from "./tsParser.ts";
import type { BaseStamp, CodeFault, CodeFixEnv, FixBrain, ReadyFix, TryStage } from "./types.ts";

export type { FixBrain } from "./types.ts";

export type TryOutcome =
  | { kind: "passed"; ready: ReadyFix }
  | { kind: "failed"; stage: TryStage; summary: string; feedback: string }
  | { kind: "interrupted" }
  | { kind: "gone"; reason: string };

const GONE_NO_CODE = "Its code is no longer in your folder.";
const GONE_NO_BUG = "The bug no longer happens in your folder.";

const BRAIN_MS = 15 * 60_000;
const CHECKS_MS = 10 * 60_000;
const MAX_TOKENS = 4096;
const MAX_FILES = 3;
const MAX_LINES = 80;
const SUMMARY_MAX = 200;
const FAILURE_MAX = 4000;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const FRAME = /^(src\/[^:]+):(\d+)$/;
/** The same patch format whatever his git config says. */
const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** Where her test for a job lives, relative to the repo. */
export function codeFixTestPath(jobId: string): string {
  return `tests/selfRepairCodeFix/${jobId}.test.ts`;
}

type TryInput = {
  jobId: string;
  fault: CodeFault;
  /** The job's own base, never the daemon's. */
  base: BaseStamp;
  n: number;
  limit: number;
  feedback: string | null;
  /** A ready fix to re-make on a moved base; the brain is skipped. */
  replay?: ReadyFix;
  env: CodeFixEnv;
  scratchDir: string;
};
type TryDeps = {
  /** Null only when `replay` is given. */
  brain: FixBrain | null;
  run: SandboxRunner;
  ts: TsApi;
  signal: AbortSignal;
  now: () => number;
};
type Try = {
  input: TryInput;
  deps: TryDeps;
  repo: string;
  worktree: string;
  testPath: string;
  stage: TryStage;
  made: boolean;
};
type Change = { before: string; after: string };

/** Ends the try early with its outcome; only runTry catches it. */
class Stop extends Error {
  readonly outcome: TryOutcome;
  constructor(outcome: TryOutcome) {
    super(outcome.kind);
    this.outcome = outcome;
  }
}

function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `summary` goes to the log; `output` goes to the next try and must be sandbox output or my own sentence. */
function fail(stage: TryStage, summary: string, output: string): Stop {
  return new Stop({
    kind: "failed",
    stage,
    summary: oneLine(summary).slice(0, SUMMARY_MAX),
    feedback: feedbackForNextTry(stage, output),
  });
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * One try, which never throws, with one exception: a `jobId` that is not `[A-Za-z0-9_-]{1,64}` is
 * the caller's bug (Task 9 makes the ids) and throws before any work starts.
 */
export async function runTry(input: TryInput, deps: TryDeps): Promise<TryOutcome> {
  if (!JOB_ID.test(input.jobId)) {
    throw new Error(`runTry: job id ${JSON.stringify(input.jobId)} is not a plain name`);
  }
  const t: Try = {
    input,
    deps,
    repo: input.env.checkoutRoot,
    worktree: join(input.scratchDir, "code-fix", `${input.jobId}-${input.n}`),
    testPath: codeFixTestPath(input.jobId),
    stage: "isolate",
    made: false,
  };
  let outcome: TryOutcome;
  try {
    outcome = await attempt(t);
  } catch (error) {
    outcome =
      error instanceof Stop
        ? error.outcome
        : fail(
            t.stage,
            `Something went wrong at the ${t.stage} stage: ${messageOf(error)}`,
            "The try stopped on an error on my side, not because of the last answer.",
          ).outcome;
  } finally {
    if (t.made) await removeWorktree(t.repo, t.worktree);
  }
  return deps.signal.aborted ? { kind: "interrupted" } : outcome;
}

async function attempt(t: Try): Promise<TryOutcome> {
  const { input, deps } = t;
  if (deps.signal.aborted) return { kind: "interrupted" };
  const brain = deps.brain;
  if (input.replay === undefined && brain === null) {
    throw fail("brain", "No brain was given for this try.", "No brain was given.");
  }
  if (!COMMIT.test(input.base.commit)) return { kind: "gone", reason: GONE_NO_CODE };
  const exists = await runGit(["cat-file", "-e", `${input.base.commit}^{commit}`], {
    cwd: t.repo,
  });
  if (exists.code !== 0) return { kind: "gone", reason: GONE_NO_CODE };

  await removeWorktree(t.repo, t.worktree); // a stale one from an earlier run
  await mkdir(dirname(t.worktree), { recursive: true });
  t.made = true;
  await addDetachedWorktree(t.repo, t.worktree, input.base.commit);

  if (input.replay !== undefined) return replayTry(t, input.replay);
  if (brain === null) throw new Error("unreachable: no brain");
  return freshTry(t, brain);
}

async function freshTry(t: Try, brain: FixBrain): Promise<TryOutcome> {
  const { input, deps } = t;
  // One limit for both answers together.
  const brainSignal = AbortSignal.any([AbortSignal.timeout(BRAIN_MS), deps.signal]);
  const brief = buildBrief(input.fault, t.worktree, deps.ts);
  const lastTry =
    input.feedback === null ? "" : `## Why the last try failed\n${input.feedback}\n\n`;

  t.stage = "brain";
  const { test } = await askBrain(
    brain,
    brainSignal,
    "test",
    { system: TEST_SYSTEM, user: `${brief}${lastTry}`, schema: TEST_ANSWER_SCHEMA },
    TestAnswer,
  );
  t.stage = "isolate";
  const failure = await isolate(t, test, false);

  t.stage = "brain";
  const user =
    `${brief}${lastTry}## The new test (${t.testPath})\n${test}\n\n` +
    `## How it fails now\n${failure.slice(0, FAILURE_MAX)}\n`;
  const answer = await askBrain(
    brain,
    brainSignal,
    "edits",
    { system: EDITS_SYSTEM, user, schema: EDITS_ANSWER_SCHEMA },
    EditsAnswer,
  );
  t.stage = "patch";
  const changes = fencedChanges(t, answer.edits, (p) => readText(join(t.worktree, p)));
  // Written only now, once every edit was checked and applied in memory.
  for (const [path, { before, after }] of changes) {
    if (after !== before) await writeFile(join(t.worktree, path), after, "utf8");
  }
  return finish(t, test, changes, brain.label, answer.why);
}

async function replayTry(t: Try, replay: ReadyFix): Promise<TryOutcome> {
  await isolate(t, replay.test, true);
  t.stage = "patch";
  const applied = await runGit(
    ["apply", "--whitespace=nowarn", "--exclude=tests/selfRepairCodeFix/*", "--include=src/*"],
    { cwd: t.worktree, input: replay.patch },
  );
  if (applied.code !== 0) {
    throw fail(
      "patch",
      `The fix no longer applies to your folder: ${applied.stderr}`,
      "The earlier fix no longer applies to the code.",
    );
  }
  // git apply gets past every fence, so each changed file is checked as one whole-file edit (R20).
  const befores = new Map<string, string | null>();
  for (const path of await dirtyTracked(t.worktree, ["src"])) {
    const blob = await runGit(["cat-file", "blob", `${t.input.base.commit}:${path}`], {
      cwd: t.worktree,
    });
    befores.set(path, blob.code === 0 ? blob.stdout : null);
  }
  const edits: Edit[] = [...befores].map(([path, before]) => ({
    path,
    search: before ?? "",
    replace: readText(join(t.worktree, path)) ?? "",
  }));
  const changes = fencedChanges(t, edits, (p) => befores.get(p) ?? null);
  return finish(t, replay.test, changes, replay.brain, whyOf(replay.note));
}

/** Rejects with the signal's abort even when `work` never settles. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
    if (signal.aborted) onAbort();
  });
}

async function askBrain<T>(
  brain: FixBrain,
  signal: AbortSignal,
  what: "test" | "edits",
  req: { system: string; user: string; schema: Record<string, unknown> },
  shape: z.ZodType<T>,
): Promise<T> {
  let text: string;
  try {
    text = await untilAborted(brain.ask({ ...req, maxTokens: MAX_TOKENS, signal }), signal);
  } catch (error) {
    // An abort of the try itself is sorted out in runTry; what is left here is the time limit.
    if (signal.aborted) {
      throw fail(
        "brain",
        `The brain did not answer within ${BRAIN_MS / 60_000} minutes.`,
        "The brain did not answer in time.",
      );
    }
    throw fail(
      "brain",
      `The brain could not answer: ${messageOf(error)}`,
      "The brain could not answer.",
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    const sentence = `The brain's ${what} answer was not valid JSON.`;
    throw fail("brain", sentence, sentence);
  }
  const parsed = shape.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined ? "" : ` (${issue.path.join(".") || "top"}: ${issue.code})`;
    const sentence = `The brain's ${what} answer did not have the asked shape${where}.`;
    throw fail("brain", sentence, sentence);
  }
  return parsed.data;
}

/**
 * Writes her test, runs it before any change, and returns how it failed. A replay whose test
 * passes is gone: the bug no longer happens.
 */
async function isolate(t: Try, test: string, isReplay: boolean): Promise<string> {
  const { input, deps } = t;
  const reasons = checkTestText(test, deps.ts);
  if (reasons.length > 0)
    throw fail("isolate", `The test was refused: ${reasons[0]}`, reasons.join("\n"));
  const file = join(t.worktree, t.testPath);
  await mkdir(dirname(file), { recursive: true });
  // "wx": never over an existing file, which would change an existing test.
  await writeFile(file, test, { encoding: "utf8", flag: "wx" });
  const { result, json } = await runVitestJson(deps.run, "reproduce", [t.testPath], {
    worktree: t.worktree,
    wallMs: CHECKS_MS,
    signal: deps.signal,
  });
  if (deps.signal.aborted) throw new Stop({ kind: "interrupted" });
  // Her test ran with the worktree writable: what the fences read next must still be the base.
  if ((await dirtyTracked(t.worktree)).length > 0 || readText(file) !== test) {
    const sentence = "The test changed files in the worktree when it ran.";
    throw fail("isolate", sentence, `${sentence} A test may only read them.`);
  }
  if (isReplay && testRunProblem(json, result) === null) {
    throw new Stop({ kind: "gone", reason: GONE_NO_BUG });
  }
  const verdict = reproduces(json, input.fault);
  if (!verdict.ok) {
    throw fail(
      "isolate",
      `The test did not reproduce the crash: ${verdict.reason}`,
      verdict.reason,
    );
  }
  return firstFailure(json);
}

/**
 * The fences, then the edits applied in memory in the same order and spelling the fences saw.
 * Any throw from the fences is a refusal. `read` gives a file's text before the edits.
 */
function fencedChanges(
  t: Try,
  edits: readonly Edit[],
  read: (path: string) => string | null,
): Map<string, Change> {
  let reasons: string[];
  try {
    reasons = checkEdits(edits, read, t.worktree, t.deps.ts);
  } catch (error) {
    throw fail(
      "patch",
      `The fences could not check the edits: ${messageOf(error)}`,
      "The edits could not be checked, so they were refused.",
    );
  }
  if (reasons.length > 0)
    throw fail("patch", `The edits were refused: ${reasons[0]}`, reasons.join("\n"));
  const changes = new Map<string, Change>();
  for (const edit of edits) {
    const was = changes.get(edit.path);
    const current = was?.after ?? read(edit.path);
    const next = current === null ? null : applyEdit(current, edit);
    if (current === null || next === null) {
      const sentence = "An edit did not apply to the text the fences checked.";
      throw fail("patch", sentence, sentence);
    }
    changes.set(edit.path, { before: was?.before ?? current, after: next });
  }
  return changes;
}

/** The 1-based lines of the crash's frames that name `file`, in the code before the fix. */
function crashLines(fault: CodeFault, file: string): number[] {
  return [fault.topFrame, ...fault.callers].flatMap((frame) => {
    const m = FRAME.exec(frame);
    return m?.[1] === file ? [Number(m[2])] : [];
  });
}

/** The lines of the patched file a `-U0` diff touched; a removal touches the lines either side. */
function touchedLines(diff: string): number[] {
  const lines: number[] = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) lines.push(start, start + 1);
    for (let i = 0; i < count; i++) lines.push(start + i);
  }
  return lines;
}

function makeNote(input: TryInput, checks: readonly CheckName[], why: string): string {
  return [
    `Error: ${oneLine(input.fault.errorName)}`,
    `Frame: ${oneLine(input.fault.topFrame)}`,
    `Try ${input.n} of ${input.limit}`,
    `Checks passed: ${checks.join(", ")}`,
    "",
    why,
  ].join("\n");
}

/** The brain's `why` in a note `makeNote` made: everything after the first blank line. */
function whyOf(note: string): string {
  const at = note.indexOf("\n\n");
  return at === -1 ? "" : note.slice(at + 2);
}

/**
 * The size limits, then every check, then the patch. Only the test and the changed `src/` files
 * are staged, before the checks run, so neither the sandbox's scratch nor anything a check wrote
 * can enter the patch.
 */
async function finish(
  t: Try,
  test: string,
  changes: ReadonlyMap<string, Change>,
  brainLabel: string,
  why: string,
): Promise<TryOutcome> {
  const { input, deps, worktree, testPath } = t;
  const base = input.base.commit;
  t.stage = "patch";
  const files = [...changes]
    .filter(([, c]) => c.after !== c.before)
    .map(([path]) => path)
    .sort();
  if (files.length === 0)
    throw fail("patch", "The fix changes no code.", "The edits change no code.");
  if (files.length > MAX_FILES) {
    const sentence = `The fix changes ${files.length} files; at most ${MAX_FILES} may change.`;
    throw fail("patch", sentence, sentence);
  }
  await mustGit(worktree, ["add", "-A", "--", testPath, ...files]);
  const status = (
    await mustGit(worktree, [
      "diff",
      "--cached",
      "--name-status",
      "-z",
      "--no-renames",
      base,
      "--",
      ...files,
    ])
  ).split("\0");
  for (let i = 0; i + 1 < status.length; i += 2) {
    if (status[i] !== "M") {
      const sentence = "The fix may only change files that already exist, never add or remove one.";
      throw fail("patch", sentence, sentence);
    }
  }
  let lines = 0;
  const numstat = await mustGit(worktree, [
    "diff",
    "--cached",
    "--numstat",
    "--no-renames",
    base,
    "--",
    ...files,
  ]);
  for (const row of numstat.split("\n").filter((r) => r !== "")) {
    const [added, removed] = row.split("\t");
    lines += added === "-" || removed === "-" ? Infinity : Number(added) + Number(removed);
  }
  if (lines > MAX_LINES) {
    const sentence = `The fix changes ${lines} lines; at most ${MAX_LINES} may change, added plus removed, the new test not counted.`;
    throw fail("patch", sentence, sentence);
  }
  const changedLines = new Map<string, number[]>();
  for (const file of files) {
    const diff = await mustGit(worktree, [
      "diff",
      "--cached",
      "-U0",
      ...DIFF_FLAGS,
      base,
      "--",
      file,
    ]);
    changedLines.set(file, touchedLines(diff));
  }
  // A catch that drops the error on the crash path is not refused, only marked for his review.
  const swallowsError = files.some((file) => {
    const crash = crashLines(input.fault, file);
    const change = changes.get(file);
    return (
      change !== undefined &&
      crash.length > 0 &&
      newSwallowingCatches(deps.ts, change.before, change.after, crash) > 0
    );
  });

  t.stage = "verify";
  const results = await runChecks({
    run: deps.run,
    worktree,
    testPath,
    changed: files,
    changedLines,
    wallMs: CHECKS_MS,
    signal: deps.signal,
  });
  if (deps.signal.aborted) throw new Stop({ kind: "interrupted" });
  const bad = results.find((r) => !r.ok);
  if (bad !== undefined) {
    throw fail(
      "verify",
      `The ${bad.name} check failed: ${bad.output}`,
      `The ${bad.name} check failed:\n${bad.output}`,
    );
  }
  // The checks must have checked the fix as staged, not something a test rewrote while they ran.
  const unchanged = await runGit(["diff", "--quiet", "--", testPath, ...files], { cwd: worktree });
  if (unchanged.code !== 0) {
    const sentence = "The checks changed the patched files in the worktree.";
    throw fail("verify", sentence, `${sentence} A test may only read them.`);
  }
  const patch = await mustGit(worktree, [
    "diff",
    "--cached",
    ...DIFF_FLAGS,
    base,
    "--",
    testPath,
    ...files,
  ]);
  const checks = results.map((r) => r.name);
  return {
    kind: "passed",
    ready: {
      base: input.base,
      patch,
      digest: createHash("sha256").update(patch).digest("hex"),
      testPath,
      test,
      note: makeNote(input, checks, why),
      checks,
      brain: brainLabel,
      swallowsError,
      files,
    },
  };
}
