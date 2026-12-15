/**
 * One try at fixing her own code. In a fresh worktree of the job's base, the brain writes a test
 * that must fail the way the crash did, then exact edits; the fences check the edits before
 * anything is written, every check runs in the sandbox, and a pass gives the patch.
 */
import { createHash, randomInt } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
import { addDetachedWorktree, removeWorktree, runGit, type GitResult } from "./git.ts";
import { readSandboxFile, SANDBOX_SCRATCH_DIRS, type SandboxRunner } from "./sandbox.ts";
import { newSwallowingCatches, type TsApi } from "./tsParser.ts";
import { ERROR_NAMES } from "../signature.ts";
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
/**
 * What a sandbox run may leave in the worktree besides her test: the folders it may write (R24)
 * and the `node_modules` mountpoint. Each must be a plain folder. The sandbox already keeps every
 * other path read-only; this audit is the second line.
 */
const SCRATCH_DIRS: readonly string[] = [...SANDBOX_SCRATCH_DIRS, "node_modules"];
const BRAIN_TIMEOUT = `The brain did not answer within ${BRAIN_MS / 60_000} minutes.`;
const TEMPERATURE_STEP = 0.2;
const TEMPERATURE_MAX = 0.6;

/** Where her test for a job lives, relative to the repo. */
export function codeFixTestPath(jobId: string): string {
  return `tests/selfRepairCodeFix/${jobId}.test.ts`;
}

/**
 * The brain's temperature for a job's try `n`, counted from 1 among its counted tries: 0 for the
 * first, then 0.2 warmer each try, up to 0.6. At 0 the same prompt gives the same answer, so later
 * tries ask warmer to get a different one (R58).
 */
export function tryTemperature(n: number): number {
  const steps = Math.max(0, Math.floor(n) - 1);
  return Math.min(TEMPERATURE_MAX, Math.round(steps * TEMPERATURE_STEP * 10) / 10);
}

type TryInput = {
  jobId: string;
  fault: CodeFault;
  /** The job's own base, never the daemon's. */
  base: BaseStamp;
  n: number;
  limit: number;
  /**
   * The job's tries counted against its limit so far, since the last Try again. This try is
   * number `counted + 1` for the brain's temperature (R58).
   */
  counted: number;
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
  /** Measures the brain's time: only time spent inside `ask` counts against its 15 minutes. */
  now: () => number;
};
type Try = {
  input: TryInput;
  deps: TryDeps;
  repo: string;
  worktree: string;
  /** The worktree's real gitdir, read before any sandbox run; see `gitIn`. */
  gitdir: string;
  testPath: string;
  stage: TryStage;
  made: boolean;
  /** Milliseconds the brain has spent inside `ask` so far. */
  brainSpent: number;
  /**
   * This try's sampling seed, new for every try so each one asks a little differently (R61). Kept
   * in memory only: never journaled, logged or shown.
   */
  seed: number;
  /** Her test and edits from this try, once the brain gave them; the next try's feedback shows them. */
  test: string | null;
  edits: readonly Edit[] | null;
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

/**
 * Ends the try as failed; only runTry catches it, and adds her own test and edits to the
 * feedback. `output` must be sandbox output or my own sentence.
 */
class Failed extends Error {
  readonly stage: TryStage;
  readonly summary: string;
  readonly output: string;
  constructor(stage: TryStage, summary: string, output: string) {
    super(summary);
    this.stage = stage;
    this.summary = summary;
    this.output = output;
  }
}

function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `summary` goes to the log; `output` goes to the next try and must be sandbox output or my own sentence. */
function fail(stage: TryStage, summary: string, output: string): Failed {
  return new Failed(stage, oneLine(summary).slice(0, SUMMARY_MAX), output);
}

/** The failed outcome, its feedback carrying her own test and edits from this try (R58). */
function failedOutcome(t: Try, failure: Failed): TryOutcome {
  return {
    kind: "failed",
    stage: failure.stage,
    summary: failure.summary,
    feedback: feedbackForNextTry(failure.stage, failure.output, { test: t.test, edits: t.edits }),
  };
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Host git on her worktree. The sandbox can write its scratch folders, and git must never find
 * its gitdir or attributes in the worktree: the gitdir is the one read before any sandbox run,
 * and `.gitattributes` come from the base commit only. Otherwise a planted gitfile or attributes
 * file could make host git run a filter command outside the sandbox, or hide a change. (The
 * sandbox keeps the rest of /work read-only, R24; this holds even if that ever fails.)
 */
function gitIn(
  t: Try,
  args: readonly string[],
  opts: { input?: string; worktreeAttributes?: boolean } = {},
): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { GIT_DIR: t.gitdir, GIT_WORK_TREE: t.worktree };
  if (opts.worktreeAttributes !== true) env.GIT_ATTR_SOURCE = t.input.base.commit;
  return runGit(args, { cwd: t.worktree, input: opts.input, env });
}

/** `gitIn`'s stdout; throws when git fails. */
async function mustGitIn(t: Try, args: readonly string[]): Promise<string> {
  const r = await gitIn(t, args);
  if (r.code !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${r.stderr.trim()}`);
  return r.stdout;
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
    gitdir: "",
    testPath: codeFixTestPath(input.jobId),
    stage: "isolate",
    made: false,
    brainSpent: 0,
    seed: randomInt(0, 2 ** 32),
    test: null,
    edits: null,
  };
  let outcome: TryOutcome;
  try {
    outcome = await attempt(t);
  } catch (error) {
    if (error instanceof Stop) outcome = error.outcome;
    else {
      const failure =
        error instanceof Failed
          ? error
          : fail(
              t.stage,
              `Something went wrong at the ${t.stage} stage: ${messageOf(error)}`,
              "The try stopped on an error on my side, not because of the last answer.",
            );
      outcome = failedOutcome(t, failure);
    }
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
  // Read once, now, while the gitfile is still the one git wrote: no sandbox run has happened.
  const gitdir = await runGit(["rev-parse", "--absolute-git-dir"], { cwd: t.worktree });
  t.gitdir = gitdir.stdout.trim();
  if (gitdir.code !== 0 || !isAbsolute(t.gitdir)) {
    throw new Error(`the worktree's gitdir could not be read: ${gitdir.stderr.trim()}`);
  }

  if (input.replay !== undefined) return replayTry(t, input.replay);
  if (brain === null) throw new Error("unreachable: no brain");
  return freshTry(t, brain);
}

async function freshTry(t: Try, brain: FixBrain): Promise<TryOutcome> {
  const { input, deps } = t;
  const brief = buildBrief(input.fault, t.worktree, deps.ts);
  const lastTry =
    input.feedback === null ? "" : `## Why the last try failed\n${input.feedback}\n\n`;

  t.stage = "brain";
  const { test } = await askBrain(
    t,
    brain,
    "test",
    { system: TEST_SYSTEM, user: `${brief}${lastTry}`, schema: TEST_ANSWER_SCHEMA },
    TestAnswer,
  );
  t.test = test;
  t.stage = "isolate";
  const failure = await isolate(t, test, false);

  t.stage = "brain";
  const user =
    `${brief}${lastTry}## The new test (${t.testPath})\n${test}\n\n` +
    `## How it fails now\n${failure.slice(0, FAILURE_MAX)}\n`;
  const answer = await askBrain(
    t,
    brain,
    "edits",
    { system: EDITS_SYSTEM, user, schema: EDITS_ANSWER_SCHEMA },
    EditsAnswer,
  );
  t.edits = answer.edits;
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
  // git 2.56 `apply` crashes (SIGSEGV) with any attribute source set, so this one command reads
  // .gitattributes from the worktree. isolate's check just proved those equal the base's: no
  // attributes file was planted or changed outside the scratch folders, and apply touches src/.
  const applied = await gitIn(
    t,
    ["apply", "--whitespace=nowarn", "--exclude=tests/selfRepairCodeFix/*", "--include=src/*"],
    { input: replay.patch, worktreeAttributes: true },
  );
  if (applied.code !== 0) {
    throw fail(
      "patch",
      `The fix no longer applies to your folder: ${applied.stderr}`,
      "The earlier fix no longer applies to the code.",
    );
  }
  // git apply gets past every fence, so each changed file is checked as one whole-file edit (R20).
  // The worktree held only her test and scratch before the apply (see isolate).
  const befores = new Map<string, string | null>();
  for (const { path } of await worktreeStatus(t, ["src"])) {
    const blob = await gitIn(t, ["cat-file", "blob", `${t.input.base.commit}:${path}`]);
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

/**
 * One brain answer, parsed and shaped. The brain has 15 minutes for both answers together,
 * counted only while it is asked (R23), so the reproduce run between the asks costs it nothing.
 */
async function askBrain<T>(
  t: Try,
  brain: FixBrain,
  what: "test" | "edits",
  req: { system: string; user: string; schema: Record<string, unknown> },
  shape: z.ZodType<T>,
): Promise<T> {
  const remaining = BRAIN_MS - t.brainSpent;
  if (remaining <= 0) throw fail("brain", BRAIN_TIMEOUT, "The brain did not answer in time.");
  const signal = AbortSignal.any([AbortSignal.timeout(remaining), t.deps.signal]);
  const started = t.deps.now();
  const temperature = tryTemperature(t.input.counted + 1);
  let text: string;
  try {
    text = await untilAborted(
      brain.ask({ ...req, maxTokens: MAX_TOKENS, signal, temperature, seed: t.seed }),
      signal,
    );
  } catch (error) {
    // An abort of the try itself is sorted out in runTry; what is left here is the time limit.
    if (signal.aborted) throw fail("brain", BRAIN_TIMEOUT, "The brain did not answer in time.");
    throw fail(
      "brain",
      `The brain could not answer: ${messageOf(error)}`,
      "The brain could not answer.",
    );
  } finally {
    t.brainSpent += t.deps.now() - started;
  }
  if (text.trim() === "") {
    // Told apart from bad JSON: an empty answer means the brain said nothing at all (R57).
    const sentence = `Her brain gave an empty ${what} answer.`;
    throw fail("brain", sentence, sentence);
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

/** Status entries of the worktree, ignored files included, through the pinned gitdir. */
async function worktreeStatus(
  t: Try,
  paths: readonly string[] = [],
): Promise<{ xy: string; path: string }[]> {
  const out = await mustGitIn(t, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
    "--no-renames",
    "--",
    ...paths,
  ]);
  return out
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => ({ xy: entry.slice(0, 2), path: entry.slice(3) }));
}

/**
 * The first path a sandbox run changed that it may not have, or null. Every tracked file must
 * equal the index, and only `staged` may differ from the base there. Every untracked or ignored
 * path must be her test or inside a scratch folder, and each scratch folder must be a plain
 * folder. Ignored files are listed too, so a planted .gitignore hides nothing.
 */
async function strayChange(t: Try, staged: readonly string[]): Promise<string | null> {
  for (const dir of SCRATCH_DIRS) {
    let stat;
    try {
      stat = lstatSync(join(t.worktree, dir));
    } catch {
      continue; // not made by this run
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return dir;
  }
  for (const { xy, path } of await worktreeStatus(t)) {
    if (xy === "??" || xy === "!!") {
      const inScratch = SCRATCH_DIRS.some((dir) => path.startsWith(`${dir}/`));
      if (path !== t.testPath && !inScratch) return path;
    } else if (xy[1] !== " " || (xy[0] !== " " && !staged.includes(path))) {
      return path;
    }
  }
  return null;
}

/**
 * Writes her test, runs it before any change, and returns how it failed. A replay whose test
 * passes is gone: the bug no longer happens. A replay's crash may sit at another line of the same
 * file, since his folder moved (R22).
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
  // What the fences read next must still be the base. The sandbox kept /work read-only outside
  // the scratch folders (R24); this audit is the second line.
  const stray = (await strayChange(t, [])) ?? (readSandboxFile(file) === test ? null : t.testPath);
  if (stray !== null) {
    const sentence = "The test changed files in the worktree when it ran.";
    throw fail("isolate", `${sentence} (${stray})`, `${sentence} A test may only read them.`);
  }
  if (isReplay && testRunProblem(json, result) === null) {
    throw new Stop({ kind: "gone", reason: GONE_NO_BUG });
  }
  const verdict = reproduces(json, input.fault, { anyLine: isReplay });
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

/** The note's first line starts so; `whyOf` tells a note with this subject from one without. */
const NOTE_SUBJECT_HEAD = "fix(self-repair): ";
const KNOWN_ERRORS: ReadonlySet<string> = new Set(ERROR_NAMES);

/**
 * The note's subject, the fix commit's first line (T13-315): her tool, the error and the frame,
 * each only when it has a plain shape, so no outside text reaches his history.
 */
export function noteSubject(fault: Pick<CodeFault, "tool" | "errorName" | "topFrame">): string {
  const tool = /^[A-Za-z0-9_.-]{1,64}$/.test(fault.tool) ? fault.tool : "a tool";
  const error = KNOWN_ERRORS.has(fault.errorName) ? fault.errorName : "Error";
  const frame =
    /^src\/[A-Za-z0-9_./-]{1,200}:\d{1,7}$/.test(fault.topFrame) &&
    !fault.topFrame.split("/").includes("..")
      ? fault.topFrame
      : "her code";
  return `${NOTE_SUBJECT_HEAD}${tool}: ${error} at ${frame}`;
}

function makeNote(input: TryInput, checks: readonly CheckName[], why: string): string {
  return [
    noteSubject(input.fault),
    "",
    `Error: ${oneLine(input.fault.errorName)}`,
    `Frame: ${oneLine(input.fault.topFrame)}`,
    `Try ${input.n} of ${input.limit}`,
    `Checks passed: ${checks.join(", ")}`,
    "",
    why,
  ].join("\n");
}

/**
 * The brain's `why` in a note `makeNote` made: everything after the blank line that ends the fixed
 * lines. A note from before the subject line (T13-315) has no subject and one blank line less.
 */
function whyOf(note: string): string {
  const fixedFrom = note.startsWith(NOTE_SUBJECT_HEAD) ? note.indexOf("\n\n") + 2 : 0;
  if (fixedFrom === 1) return "";
  const at = note.indexOf("\n\n", fixedFrom);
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
  await mustGitIn(t, ["add", "-A", "--", testPath, ...files]);
  const status = (
    await mustGitIn(t, [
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
  const numstat = await mustGitIn(t, [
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
  // Prettier judges the lines the patch touched, the new test's included (R21).
  const changedLines = new Map<string, number[]>();
  for (const file of [...files, testPath]) {
    const diff = await mustGitIn(t, ["diff", "--cached", "-U0", ...DIFF_FLAGS, base, "--", file]);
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
  // The checks must have checked the fix as staged: nothing a test wrote while they ran may
  // differ from the index, and nothing new may sit outside the scratch folders. The read-only
  // /work (R24) already stops a write that a later check undoes; this audit is the second line.
  const stray = await strayChange(t, [testPath, ...files]);
  if (stray !== null) {
    const sentence = "The checks changed files in the worktree.";
    throw fail("verify", `${sentence} (${stray})`, `${sentence} A test may only read them.`);
  }
  const patch = await mustGitIn(t, [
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
