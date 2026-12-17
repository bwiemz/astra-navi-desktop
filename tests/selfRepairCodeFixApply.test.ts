import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import {
  applyFix,
  applyRefusal,
  PC_REFUSALS,
  undoFix,
  type ApplyRequest,
  type PcState,
} from "../src/core/selfRepair/codeFix/apply.ts";
import { identityEnv, SELF_REPAIR_IDENTITY } from "../src/core/selfRepair/codeFix/git.ts";
import { CodeFixJournal } from "../src/core/selfRepair/codeFix/journal.ts";
import {
  CHECK_MS,
  CodeFixService,
  type CodeFixDeps,
} from "../src/core/selfRepair/codeFix/service.ts";
import type { runTry, TryOutcome } from "../src/core/selfRepair/codeFix/tryRunner.ts";
import type { TsApi } from "../src/core/selfRepair/codeFix/tsParser.ts";
import type { BaseStamp, CodeFault, ReadyFix } from "../src/core/selfRepair/codeFix/types.ts";
import { testLimit } from "./helpers/testLimit.ts";

// Code fixes run on Linux only (D11): these drive real git worktrees, the sandbox or a FIFO.
const onLinux = process.platform === "linux";

/** The fixture's own git: its identity, never signing, never a hook. */
const FIXTURE_GIT = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
];
/** The flags a passed try makes its patch with (tryRunner.ts). */
const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
const HEX40 = /^[0-9a-f]{40}$/;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...FIXTURE_GIT, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}
function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

let dirs: string[] = [];
const services: CodeFixService[] = [];
beforeEach(() => {
  dirs = [];
});
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function head(repo: string): string {
  return git(repo, "rev-parse", "HEAD").trim();
}
function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return head(repo);
}

const CALC = `export function area(o: { w: number } | undefined): number {
  return o.w * 2;
}
`;
const FIXED = `export function area(o: { w: number } | undefined): number {
  return (o?.w ?? 0) * 2;
}
`;
const OTHER = "export const other = 1;\n";
const TEST_TEXT =
  'import { it } from "vitest";\n\nit("gives an area for a missing shape", () => {});\n';
/** Several paragraphs and a line starting with "#", which a "strip" cleanup would drop. */
const NOTE = `fix(self-repair): area no longer reads w of a missing shape

TypeError at src/core/calc.ts:2 (area), try 1 of 3.
# Checks: new test, importing tests, typecheck, eslint, prettier.

The shape can be undefined when none is given, so the change guards the read.
`;

type Repo = { root: string; checkout: string; scratch: string };

function makeRepo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "codefix-apply-"));
  dirs.push(root);
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  put(checkout, "src/core/calc.ts", CALC);
  put(checkout, "src/core/other.ts", OTHER);
  put(checkout, "tests/calc.test.ts", 'import { it } from "vitest";\nit("area", () => {});\n');
  commitAll(checkout, "init");
  return { root, checkout, scratch: join(root, "scratch") };
}

/**
 * A ready fix for `jobId` made on the checkout's HEAD the way a passed try makes one: `change`
 * edits the checkout, the patch is `git diff --cached` of the test and `files`, and the checkout
 * is put back as it was.
 */
function makeReady(
  checkout: string,
  opts: {
    jobId?: string;
    change?: (checkout: string) => void;
    files?: string[];
    diffFlags?: string[];
  } = {},
): ReadyFix {
  const jobId = opts.jobId ?? "job1";
  const files = opts.files ?? ["src/core/calc.ts"];
  const commit = head(checkout);
  const branch = gitOk(checkout, "symbolic-ref", "-q", "HEAD")
    ? git(checkout, "symbolic-ref", "--short", "HEAD").trim()
    : null;
  const testPath = `tests/selfRepairCodeFix/${jobId}.test.ts`;
  (opts.change ?? ((c: string) => put(c, "src/core/calc.ts", FIXED)))(checkout);
  put(checkout, testPath, TEST_TEXT);
  git(checkout, "add", "-A", "-f", "--", testPath, ...files);
  const patch = git(
    checkout,
    "diff",
    "--cached",
    ...(opts.diffFlags ?? DIFF_FLAGS),
    commit,
    "--",
    testPath,
    ...files,
  );
  git(checkout, "reset", "-q", "--hard");
  rmSync(join(checkout, testPath), { force: true });
  return {
    base: { commit, branch },
    patch,
    digest: sha256(patch),
    testPath,
    test: TEST_TEXT,
    note: NOTE,
    checks: ["new test", "importing tests", "typecheck", "eslint", "prettier"],
    brain: "big",
    swallowsError: false,
    files,
  };
}

/** Every file under `dir` but `.git`, with its bytes (or a link's target). */
function treeOf(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    if (rel === "" && name === ".git") continue;
    const path = rel === "" ? name : `${rel}/${name}`;
    const stat = lstatSync(join(dir, path));
    if (stat.isSymbolicLink()) out.push(`${path} -> ${readlinkSync(join(dir, path))}`);
    else if (stat.isDirectory()) out.push(...treeOf(dir, path));
    else
      out.push(
        `${path} ${stat.mode.toString(8)} ${sha256(readFileSync(join(dir, path), "latin1"))}`,
      );
  }
  return out;
}

/**
 * HEAD, the index, the working tree, every ref and every worktree of his checkout. The index is
 * its bytes, so a refusal is seen to write nothing; `logical` compares its entries instead, for a
 * revert git aborted (which rewrites the same entries with new file times).
 */
function snapshot(checkout: string, logical = false): string {
  return JSON.stringify({
    head: head(checkout),
    on: gitOk(checkout, "symbolic-ref", "-q", "HEAD")
      ? git(checkout, "symbolic-ref", "HEAD").trim()
      : "detached",
    refs: git(checkout, "for-each-ref", "--format=%(refname) %(objectname)"),
    index: logical
      ? git(checkout, "ls-files", "--stage")
      : sha256(readFileSync(join(checkout, ".git", "index"), "latin1")),
    tree: treeOf(checkout),
    worktrees: git(checkout, "worktree", "list", "--porcelain"),
  });
}

function astraBranches(checkout: string): string {
  return git(checkout, "for-each-ref", "--format=%(refname)", "refs/heads/astra/").trim();
}
function applyDirs(scratch: string): string[] {
  const dir = join(scratch, "code-fix");
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("apply-")) : [];
}
/** Author and committer of `rev`, as `name <email>` each. */
function people(repo: string, rev: string): string[] {
  return git(repo, "log", "-1", "--format=%an <%ae>%n%cn <%ce>", rev).trim().split("\n");
}
const SELF = `${SELF_REPAIR_IDENTITY.name} <${SELF_REPAIR_IDENTITY.email}>`;
/** A commit of hers on `parent` with `parent`'s tree, as a crash after `git branch` leaves one. */
function herCommit(repo: string, parent: string): string {
  return execFileSync(
    "git",
    [...FIXTURE_GIT, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", "her leftover"],
    { cwd: repo, encoding: "utf8", env: { ...process.env, ...identityEnv() } },
  ).trim();
}
function selfCommits(repo: string): number {
  return git(repo, "log", "--format=%ae", "--all")
    .split("\n")
    .filter((e) => e === SELF_REPAIR_IDENTITY.email).length;
}

const CLEAN: PcState = { away: false, safety: {} };
const req = (ready: ReadyFix): ApplyRequest => ({
  digest: ready.digest,
  channel: "pc_local_console",
});

describe("applyRefusal", () => {
  it("applyRefusal refuses another channel, away, a locked PC, hands-off, any taint, a missing safety state and a different digest", () => {
    const ready = makeReady(makeRepo().checkout);
    const ok = req(ready);
    expect(applyRefusal(ok, CLEAN, ready)).toBeNull();
    const refused: [ApplyRequest, PcState][] = [
      [{ ...ok, channel: "remote" }, CLEAN],
      [{ ...ok, channel: "mobile" }, CLEAN],
      [ok, { away: true, safety: {} }],
      [ok, { away: false, safety: { locked: true } }],
      [ok, { away: false, safety: { handsOff: true } }],
      [ok, { away: false, safety: { tainted: true } }],
      [ok, { away: false, safety: { readOutsideText: true } }],
      [ok, { away: false, safety: { audioTaint: true } }],
      [ok, { away: false, safety: { visualTaint: true } }],
      [ok, { away: false, safety: { contextPulseTaint: true } }],
      [ok, { away: false, safety: { vaultRagTaint: true } }],
      [ok, { away: false, safety: null }],
      [{ ...ok, digest: "0".repeat(64) }, CLEAN],
    ];
    for (const [r, pc] of refused) expect(applyRefusal(r, pc, ready)).toEqual(expect.any(String));
  });
});

describe("applyFix", () => {
  it.skipIf(!onLinux)(
    "apply on a branch fast-forwards it by one commit authored by the self-repair identity, and keeps astra/fix-<id>",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const result = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch);
      expect(result).toEqual({
        kind: "applied",
        commit: expect.stringMatching(HEX40),
        branch: "astra/fix-job1",
        detachedHead: false,
      });
      if (result.kind !== "applied") return;
      expect(git(r.checkout, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
      expect(git(r.checkout, "rev-parse", "main").trim()).toBe(result.commit);
      expect(git(r.checkout, "rev-parse", "astra/fix-job1").trim()).toBe(result.commit);
      expect(git(r.checkout, "rev-list", "--parents", "-n", "1", result.commit).trim()).toBe(
        `${result.commit} ${ready.base.commit}`,
      );
      expect(people(r.checkout, result.commit)).toEqual([SELF, SELF]);
      const raw = git(r.checkout, "cat-file", "commit", result.commit);
      expect(raw).not.toContain("gpgsig");
      expect(raw.slice(raw.indexOf("\n\n") + 2)).toBe(NOTE);
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(FIXED);
      expect(readFileSync(join(r.checkout, ready.testPath), "utf8")).toBe(TEST_TEXT);
      expect(git(r.checkout, "status", "--porcelain")).toBe("");
      expect(applyDirs(r.scratch)).toEqual([]);
      expect(git(r.checkout, "worktree", "list", "--porcelain")).not.toContain(r.scratch);
    },
    testLimit(30_000),
  );

  it(
    "apply on a detached HEAD moves HEAD to the kept branch's own commit and reports detachedHead",
    async () => {
      const r = makeRepo();
      git(r.checkout, "checkout", "-q", "--detach");
      const ready = makeReady(r.checkout);
      expect(ready.base.branch).toBeNull();
      const result = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch);
      expect(result).toMatchObject({ kind: "applied", detachedHead: true });
      if (result.kind !== "applied") return;
      expect(gitOk(r.checkout, "symbolic-ref", "-q", "HEAD")).toBe(false);
      expect(head(r.checkout)).toBe(result.commit);
      expect(git(r.checkout, "rev-parse", result.branch).trim()).toBe(result.commit);
      // No branch of his moved.
      expect(git(r.checkout, "rev-parse", "main").trim()).toBe(ready.base.commit);
      expect(people(r.checkout, result.commit)).toEqual([SELF, SELF]);
    },
    testLimit(30_000),
  );

  it(
    "a new commit since the base, or another branch at the same commit, gives remake and changes nothing",
    async () => {
      const env = (r: Repo) => ({ checkoutRoot: r.checkout });
      // A new commit since the base.
      const a = makeRepo();
      const readyA = makeReady(a.checkout);
      put(a.checkout, "src/core/other.ts", "export const other = 2;\n");
      commitAll(a.checkout, "his own work");
      let before = snapshot(a.checkout);
      expect(await applyFix("job1", readyA, env(a), a.scratch)).toEqual({
        kind: "remake",
        reason: expect.any(String),
      });
      expect(snapshot(a.checkout)).toBe(before);
      expect(astraBranches(a.checkout)).toBe("");

      // Another branch at the same commit.
      const b = makeRepo();
      const readyB = makeReady(b.checkout);
      git(b.checkout, "checkout", "-q", "-b", "other");
      before = snapshot(b.checkout);
      expect((await applyFix("job1", readyB, env(b), b.scratch)).kind).toBe("remake");
      expect(snapshot(b.checkout)).toBe(before);
      expect(git(b.checkout, "rev-parse", "other").trim()).toBe(readyB.base.commit);

      // The same commit, but detached where the fix was made on a branch.
      git(b.checkout, "checkout", "-q", "--detach", "main");
      before = snapshot(b.checkout);
      expect((await applyFix("job1", readyB, env(b), b.scratch)).kind).toBe("remake");
      expect(snapshot(b.checkout)).toBe(before);
      expect(astraBranches(b.checkout)).toBe("");
    },
    testLimit(30_000),
  );

  it(
    "an uncommitted change in a fixed file, or an untracked file at the test path, refuses and changes nothing",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      const refusedNow = async (): Promise<void> => {
        const before = snapshot(r.checkout);
        expect(await applyFix("job1", ready, env, r.scratch)).toEqual({
          kind: "refused",
          reason: expect.any(String),
        });
        expect(snapshot(r.checkout)).toBe(before);
        expect(astraBranches(r.checkout)).toBe("");
        expect(applyDirs(r.scratch)).toEqual([]);
      };

      put(r.checkout, "src/core/calc.ts", `${CALC}// his edit\n`);
      await refusedNow();
      git(r.checkout, "add", "src/core/calc.ts");
      await refusedNow();
      git(r.checkout, "reset", "-q", "--hard");

      put(r.checkout, ready.testPath, "his own file\n");
      await refusedNow();
      rmSync(join(r.checkout, ready.testPath));

      // An ignored file at the test path: git would overwrite it without a word.
      put(r.checkout, ".gitignore", "tests/selfRepairCodeFix/\n");
      commitAll(r.checkout, "ignore");
      const ignoredReady = makeReady(r.checkout);
      put(r.checkout, ignoredReady.testPath, "his ignored file\n");
      expect(git(r.checkout, "status", "--porcelain")).toBe("");
      const before = snapshot(r.checkout);
      expect((await applyFix("job1", ignoredReady, env, r.scratch)).kind).toBe("refused");
      expect(snapshot(r.checkout)).toBe(before);
      rmSync(join(r.checkout, ignoredReady.testPath));

      // Changes elsewhere don't count, and they are still there afterwards.
      put(r.checkout, "src/core/other.ts", "export const other = 3;\n");
      put(r.checkout, "notes.txt", "untracked\n");
      const result = await applyFix("job1", ignoredReady, env, r.scratch);
      expect(result.kind).toBe("applied");
      expect(readFileSync(join(r.checkout, "src/core/other.ts"), "utf8")).toBe(
        "export const other = 3;\n",
      );
      expect(readFileSync(join(r.checkout, "notes.txt"), "utf8")).toBe("untracked\n");
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "undo reverts with the same identity",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      const applied = await applyFix("job1", ready, env, r.scratch);
      if (applied.kind !== "applied") throw new Error(`not applied: ${JSON.stringify(applied)}`);
      const undone = await undoFix(
        applied.commit,
        [...ready.files, ready.testPath],
        env,
        applied.detachedHead,
      );
      expect(undone).toEqual({ kind: "undone", commit: expect.stringMatching(HEX40) });
      if (undone.kind !== "undone") return;
      expect(head(r.checkout)).toBe(undone.commit);
      expect(git(r.checkout, "rev-parse", `${undone.commit}~1`).trim()).toBe(applied.commit);
      expect(people(r.checkout, undone.commit)).toEqual([SELF, SELF]);
      expect(git(r.checkout, "cat-file", "commit", undone.commit)).not.toContain("gpgsig");
      expect(git(r.checkout, "log", "-1", "--format=%s", undone.commit)).toMatch(/^Revert "/);
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(CALC);
      expect(existsSync(join(r.checkout, ready.testPath))).toBe(false);
      // The kept branch stays, for the record.
      expect(git(r.checkout, "rev-parse", "astra/fix-job1").trim()).toBe(applied.commit);
      expect(git(r.checkout, "status", "--porcelain")).toBe("");
    },
    testLimit(30_000),
  );

  it(
    "a second Undo after a lost cf-undone finds her own revert in HEAD and gives it back (M2)",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      const files = [...ready.files, ready.testPath];
      const applied = await applyFix("job1", ready, env, r.scratch);
      if (applied.kind !== "applied") throw new Error(`not applied: ${JSON.stringify(applied)}`);
      const first = await undoFix(applied.commit, files, env, applied.detachedHead);
      if (first.kind !== "undone") throw new Error(`not undone: ${JSON.stringify(first)}`);
      // A commit of his elsewhere after the revert changes nothing.
      put(r.checkout, "notes.md", "his notes\n");
      const his = commitAll(r.checkout, "his notes");

      const before = snapshot(r.checkout, true);
      expect(await undoFix(applied.commit, files, env, applied.detachedHead)).toEqual({
        kind: "undone",
        commit: first.commit,
      });
      expect(head(r.checkout)).toBe(his);
      expect(snapshot(r.checkout, true)).toBe(before);
    },
    testLimit(30_000),
  );

  it(
    "a revert he made himself, or one of hers he has changed since, is not taken for her undo (M2)",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      const files = [...ready.files, ready.testPath];
      const applied = await applyFix("job1", ready, env, r.scratch);
      if (applied.kind !== "applied") throw new Error(`not applied: ${JSON.stringify(applied)}`);

      // His own revert: her undo has nothing to revert, so it is refused and nothing moves.
      git(r.checkout, "revert", "--no-edit", applied.commit);
      const hisRevert = head(r.checkout);
      expect((await undoFix(applied.commit, files, env, false)).kind).toBe("refused");
      expect(head(r.checkout)).toBe(hisRevert);

      // Her revert, then a later change of his to a file the fix changed: not hers as it stands.
      git(r.checkout, "reset", "-q", "--hard", applied.commit);
      const first = await undoFix(applied.commit, files, env, false);
      if (first.kind !== "undone") throw new Error(`not undone: ${JSON.stringify(first)}`);
      put(r.checkout, "src/core/calc.ts", `${CALC}// his line\n`);
      const his = commitAll(r.checkout, "his change");
      expect((await undoFix(applied.commit, files, env, false)).kind).toBe("refused");
      expect(head(r.checkout)).toBe(his);
    },
    testLimit(30_000),
  );
});

// ---------------------------------------------------------------------------------------------
// The service

const AWAY_WINDOW: DreamingWindowState = {
  enabled: true,
  localOnly: true,
  inferenceLocalityLeavesMachine: false,
  userAway: true,
  gameActive: false,
  conversationActive: false,
  onAcPower: true,
  gpuTempC: 40,
  idleMinutes: 30,
  minIdleMinutes: 15,
};

function faultOn(base: BaseStamp): CodeFault {
  return {
    tool: "calc",
    errorName: "TypeError",
    topFrame: "src/core/calc.ts:2",
    callers: [],
    base,
    recordedAt: 1,
  };
}

/** Writes a ready job to the journal file, as an earlier process left it. */
async function seed(file: string, jobId: string, ready: ReadyFix): Promise<void> {
  const journal = new CodeFixJournal(file);
  await journal.append({ t: "cf-queued", jobId, at: 1, fault: faultOn(ready.base) });
  await journal.append({ t: "cf-ready", jobId, at: 2, ready });
}

/** Real-time wait for work that crosses file I/O, which the fake clock does not step. */
async function until(cond: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type TryCall = { input: Parameters<typeof runTry>[0]; deps: Parameters<typeof runTry>[1] };

function harness(r: Repo, extra: Partial<CodeFixDeps> = {}) {
  const dataDir = join(r.root, "data");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "codeFixes.jsonl");
  const journal = new CodeFixJournal(file);
  const clock = new FakeRepairClock(1_000_000_000);
  const events: string[] = [];
  const runs: TryCall[] = [];
  const script: TryOutcome[] = [];
  /** Record kinds whose write fails, as a full disk would make it. */
  const failOn = new Set<string>();
  /** Record kinds after whose write the service's next journal read waits for `release()`. */
  const holdAfter = new Set<string>();
  let hold: Promise<void> | null = null;
  let release = (): void => undefined;
  let holding = false;
  const deps: CodeFixDeps = {
    journal: {
      append: async (record) => {
        if (failOn.has(record.t)) throw new Error("disk full");
        await journal.append(record);
        events.push(record.t);
        if (holdAfter.has(record.t)) {
          hold = new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      },
      jobs: async () => {
        const gate = hold;
        if (gate !== null) {
          hold = null;
          holding = true;
          await gate;
          holding = false;
        }
        return journal.jobs();
      },
    },
    env: {
      checkoutRoot: r.checkout,
      base: { commit: head(r.checkout), branch: "main" },
      nodeBinary: process.execPath,
    },
    scratchDir: r.scratch,
    dataDir,
    clock,
    maxAttempts: () => 3,
    probe: async () => AWAY_WINDOW,
    dreaming: () => ({ enabled: false, running: false, lastCheckedAt: null }),
    freeVramBytes: async () => null,
    candidates: () => [],
    managedServer: () => null,
    loadTs: () => ({}) as TsApi,
    runTry: async (input, d) => {
      runs.push({ input, deps: d });
      return script.shift() ?? { kind: "interrupted" };
    },
    startBrain: () => Promise.reject(new Error("no brain in these tests")),
    onChanged: () => undefined,
    onReady: () => undefined,
    onGaveUp: () => undefined,
    ...extra,
  };
  const service = new CodeFixService(deps);
  services.push(service);
  return {
    service,
    file,
    clock,
    events,
    runs,
    script,
    failOn,
    holdAfter,
    /** True while a held read is waiting. */
    holding: () => holding,
    release: () => {
      release();
    },
    /** The journal as a fresh process reads it. */
    onDisk: () => new CodeFixJournal(file).jobs(),
  };
}

type Harness = ReturnType<typeof harness>;

/**
 * Seeds a ready fix and moves his HEAD so his first OK re-makes it, then runs the replay with its
 * `cf-ready` held: the fix is ready on disk while the try has not yet let go of the job. Returns
 * the remade fix. The caller releases the hold.
 */
async function replayHeldAtReady(r: Repo, h: Harness): Promise<ReadyFix> {
  const ready = makeReady(r.checkout);
  await seed(h.file, "job1", ready);
  await h.service.start();
  put(r.checkout, "src/core/calc.ts", `${CALC}export const unit = 1;\n`);
  commitAll(r.checkout, "his own work");
  expect(await h.service.apply("job1", req(ready), CLEAN)).toMatchObject({ kind: "remake" });
  const remade = makeReady(r.checkout, {
    change: (c) => put(c, "src/core/calc.ts", `${FIXED}export const unit = 1;\n`),
  });
  h.holdAfter.add("cf-ready");
  h.script.push({ kind: "passed", ready: remade });
  await h.clock.advance(CHECK_MS);
  await until(async () => h.holding(), "the replay held after its ready write");
  expect((await h.onDisk())[0]?.state).toBe("ready");
  return remade;
}

describe("the service's apply and undo", () => {
  it.skipIf(!onLinux)(
    "Discard of a fix already in his folder records it applied, never declined, and Undo then works (close round)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      // A crash after the fast-forward, before cf-applied: her commit is in HEAD, the log says ready.
      h.failOn.add("cf-applied");
      await expect(h.service.apply("job1", req(ready), CLEAN)).rejects.toThrow("disk full");
      h.failOn.clear();
      const hers = head(r.checkout);
      expect((await h.onDisk())[0]?.state).toBe("ready");

      const before = snapshot(r.checkout);
      expect(await h.service.discard("job1")).toBe("applied");
      expect(h.events).toEqual(["cf-applied"]);
      expect((await h.onDisk())[0]).toMatchObject({
        state: "applied",
        applied: { commit: hers, branch: "astra/fix-job1", detachedHead: false },
      });
      expect(snapshot(r.checkout)).toBe(before);
      expect(git(r.checkout, "rev-parse", "astra/fix-job1").trim()).toBe(hers);
      // Undo is the way back.
      const undone = await h.service.undo("job1", { channel: "pc_local_console" }, CLEAN);
      expect(undone.kind).toBe("undone");
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(CALC);
    },
    testLimit(30_000),
  );

  it(
    "Discard clears her leftover astra/fix-<id> from a crash, and nothing else at that name (M3)",
    async () => {
      const r = makeRepo();
      const h = harness(r);
      const readyA = makeReady(r.checkout, { jobId: "jobA" });
      const readyB = makeReady(r.checkout, { jobId: "jobB" });
      const readyC = makeReady(r.checkout, { jobId: "jobC" });
      for (const [id, ready] of [
        ["jobA", readyA],
        ["jobB", readyB],
        ["jobC", readyC],
      ] as const) {
        await seed(h.file, id, ready);
      }
      // jobA: a commit of hers on the base, not in HEAD, as a crash after `git branch` leaves it.
      git(r.checkout, "branch", "astra/fix-jobA", herCommit(r.checkout, readyA.base.commit));
      // jobB: his own commit at her name. jobC: a commit of hers on some other parent.
      git(r.checkout, "branch", "astra/fix-jobB", readyB.base.commit);
      put(r.checkout, "notes.md", "his notes\n");
      const his = commitAll(r.checkout, "his notes");
      const elsewhere = herCommit(r.checkout, his);
      git(r.checkout, "reset", "-q", "--hard", readyC.base.commit);
      git(r.checkout, "branch", "astra/fix-jobC", elsewhere);
      const headBefore = head(r.checkout);

      expect(await h.service.discard("jobA")).toBe("discarded");
      expect(await h.service.discard("jobB")).toBe("discarded");
      expect(await h.service.discard("jobC")).toBe("discarded");
      expect(gitOk(r.checkout, "rev-parse", "-q", "--verify", "refs/heads/astra/fix-jobA")).toBe(
        false,
      );
      expect(git(r.checkout, "rev-parse", "astra/fix-jobB").trim()).toBe(readyB.base.commit);
      expect(git(r.checkout, "rev-parse", "astra/fix-jobC").trim()).toBe(elsewhere);
      expect(head(r.checkout)).toBe(headBefore);
      expect((await h.onDisk()).map((j) => j.state)).toEqual(["declined", "declined", "declined"]);
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "a cf-applied write that fails after the fast-forward is caught up by the next Apply, and Undo then works",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      h.failOn.add("cf-applied");
      await expect(h.service.apply("job1", req(ready), CLEAN)).rejects.toThrow("disk full");
      // His folder holds her commit, but the journal still says ready.
      const hers = git(r.checkout, "rev-parse", "astra/fix-job1").trim();
      expect(head(r.checkout)).toBe(hers);
      expect((await h.onDisk())[0]?.state).toBe("ready");

      h.failOn.clear();
      const before = snapshot(r.checkout);
      expect(await h.service.apply("job1", req(ready), CLEAN)).toEqual({
        kind: "applied",
        commit: hers,
        branch: "astra/fix-job1",
        detachedHead: false,
      });
      expect(snapshot(r.checkout)).toBe(before);
      expect(selfCommits(r.checkout)).toBe(1);
      expect((await h.onDisk())[0]).toMatchObject({ state: "applied", applied: { commit: hers } });
      const undone = await h.service.undo("job1", { channel: "pc_local_console" }, CLEAN);
      expect(undone.kind).toBe("undone");
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(CALC);
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "apply after a reload works from the journaled patch",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      // A fresh service and journal, as after a restart: the fix comes only from the file.
      const result = await h.service.apply("job1", req(ready), CLEAN);
      expect(result).toMatchObject({ kind: "applied", branch: "astra/fix-job1" });
      if (result.kind !== "applied") return;
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(FIXED);
      expect((await h.onDisk())[0]).toMatchObject({
        state: "applied",
        applied: { commit: result.commit, branch: "astra/fix-job1", detachedHead: false },
        undone: null,
      });
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "a remake queues the job with a replay of the stored fix on the new base",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      await h.service.start();
      // His own commit moves HEAD, and changes the file the fix changes (the fix still applies).
      put(r.checkout, "src/core/calc.ts", `${CALC}export const unit = 1;\n`);
      const moved: BaseStamp = { commit: commitAll(r.checkout, "his own work"), branch: "main" };
      const before = snapshot(r.checkout);

      const result = await h.service.apply("job1", req(ready), CLEAN);
      expect(result).toEqual({ kind: "remake", reason: expect.any(String) });
      expect(snapshot(r.checkout)).toBe(before);
      expect((await h.onDisk())[0]).toMatchObject({
        state: "queued",
        base: moved,
        ready: null,
        remake: ready,
      });
      expect(h.events).toEqual(["cf-remake"]);
      // The queue's check is scheduled again.
      expect(h.clock.pendingSleeps()).toBe(1);

      // The next away window replays the stored fix on the new base, with no brain.
      const remade = makeReady(r.checkout, {
        change: (c) => put(c, "src/core/calc.ts", `${FIXED}export const unit = 1;\n`),
      });
      expect(remade.digest).not.toBe(ready.digest);
      h.script.push({ kind: "passed", ready: remade });
      await h.clock.advance(CHECK_MS);
      await until(async () => (await h.onDisk())[0]?.state === "ready", "the replay's ready");
      expect(h.runs).toHaveLength(1);
      expect(h.runs[0]?.input.replay).toEqual(ready);
      expect(h.runs[0]?.input.base).toEqual(moved);
      expect(h.runs[0]?.deps.brain).toBeNull();

      // His earlier OK was for the old diff: it does not carry over.
      const beforeOldOk = snapshot(r.checkout);
      expect(await h.service.apply("job1", req(ready), CLEAN)).toEqual({
        kind: "refused",
        reason: PC_REFUSALS.digest,
      });
      expect(snapshot(r.checkout)).toBe(beforeOldOk);
      const applied = await h.service.apply("job1", req(remade), CLEAN);
      expect(applied).toMatchObject({ kind: "applied", branch: "astra/fix-job1" });
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(
        `${FIXED}export const unit = 1;\n`,
      );
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "his OK on a fix whose try has not yet let go of it waits for the try, then applies",
    async () => {
      const r = makeRepo();
      const h = harness(r);
      const remade = await replayHeldAtReady(r, h);
      try {
        const answer = h.service.apply("job1", req(remade), CLEAN);
        // While the try holds the job, his OK waits: it is not refused "working on it".
        const early = await Promise.race([
          answer,
          new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 100)),
        ]);
        expect(early).toBe("waiting");
        h.release();
        expect(await answer).toMatchObject({ kind: "applied", branch: "astra/fix-job1" });
      } finally {
        h.release();
      }
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(
        `${FIXED}export const unit = 1;\n`,
      );
      expect((await h.onDisk())[0]?.state).toBe("applied");
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "his OK is still refused as 'working on it' when the try does not let go of the fix in time",
    async () => {
      const r = makeRepo();
      let announced = 0;
      const h = harness(r, {
        letGoMs: 200,
        onReady: () => {
          announced += 1;
        },
      });
      const remade = await replayHeldAtReady(r, h);
      const before = snapshot(r.checkout);
      try {
        expect(await h.service.apply("job1", req(remade), CLEAN)).toEqual({
          kind: "refused",
          reason: "She is working on this fix right now.",
        });
        expect(snapshot(r.checkout)).toBe(before);
      } finally {
        h.release();
      }
      // The try lets go in the same turn as it tells of the fix; after that, the same OK applies.
      await until(async () => announced === 1, "the replay's fix told");
      expect(await h.service.apply("job1", req(remade), CLEAN)).toMatchObject({ kind: "applied" });
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "her stopping ends his OK's wait for the try at once, and he is told her fixes have stopped",
    async () => {
      const r = makeRepo();
      // A bound far past this test's own limit: only the stop can end the wait in time.
      const h = harness(r, { letGoMs: 120_000 });
      const remade = await replayHeldAtReady(r, h);
      const before = snapshot(r.checkout);
      try {
        const answer = h.service.apply("job1", req(remade), CLEAN);
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The try still holds the job, so stop() itself waits for it; his OK must not.
        const stopping = h.service.stop();
        const told = await Promise.race([
          answer,
          new Promise<"still waiting">((resolve) =>
            setTimeout(() => resolve("still waiting"), 5_000),
          ),
        ]);
        expect(told).toEqual({
          kind: "refused",
          reason: "Her code fixes have stopped, so she won't change your folder now.",
        });
        expect(snapshot(r.checkout)).toBe(before);
        h.release();
        await stopping;
      } finally {
        h.release();
      }
      expect((await h.onDisk())[0]?.state).toBe("ready");
    },
    testLimit(30_000),
  );

  it(
    "a replay is stamped with HEAD as it starts, not as he clicked (M4)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      await h.service.start();
      put(r.checkout, "src/core/other.ts", "export const other = 3;\n");
      const atClick: BaseStamp = { commit: commitAll(r.checkout, "his first"), branch: "main" };
      expect((await h.service.apply("job1", req(ready), CLEAN)).kind).toBe("remake");
      expect((await h.onDisk())[0]?.base).toEqual(atClick);

      // He goes on working, on another branch, before the next away window.
      git(r.checkout, "checkout", "-q", "-b", "later");
      put(r.checkout, "src/core/other.ts", "export const other = 4;\n");
      const atStart: BaseStamp = { commit: commitAll(r.checkout, "his second"), branch: "later" };
      h.script.push({ kind: "failed", stage: "patch", summary: "x", feedback: "x" });
      await h.clock.advance(CHECK_MS);
      await until(async () => h.events.includes("cf-try-end"), "the replay's end");
      expect(h.runs[0]?.input.base).toEqual(atStart);
      expect(h.runs[0]?.input.replay).toEqual(ready);
      expect((await h.onDisk())[0]?.base).toEqual(atStart);
    },
    testLimit(30_000),
  );

  it(
    "a second apply of the same job is refused",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      expect((await h.service.apply("job1", req(ready), CLEAN)).kind).toBe("applied");
      const before = snapshot(r.checkout);
      const again = await h.service.apply("job1", req(ready), CLEAN);
      expect(again).toEqual({ kind: "refused", reason: expect.any(String) });
      expect(snapshot(r.checkout)).toBe(before);
      expect(h.events).toEqual(["cf-applied"]);
      const selfCommits = git(r.checkout, "log", "--format=%ae", "--all")
        .split("\n")
        .filter((e) => e === SELF_REPAIR_IDENTITY.email);
      expect(selfCommits).toHaveLength(1);
    },
    testLimit(30_000),
  );
});

// ---------------------------------------------------------------------------------------------
// The controller's binding rules (task 10 dispatch notes; rule 1 is in selfRepairCodeFixGit)

describe("the binding rules", () => {
  it(
    "rule 2 (R33): a stored fix whose digest, paths, modes, binary hunks, renames or test path are off is refused before his folder changes",
    async () => {
      const r = makeRepo();
      symlinkSync("calc.ts", join(r.checkout, "src/core/link.ts"));
      put(r.checkout, "tests/selfRepairCodeFix/old.test.ts", "old\n");
      put(r.checkout, "package.json", '{ "name": "x" }\n');
      commitAll(r.checkout, "a link, an old test and a package file");
      const env = { checkoutRoot: r.checkout };
      const good = makeReady(r.checkout);
      const forged = (patch: string, extra: Partial<ReadyFix> = {}): ReadyFix => ({
        ...good,
        ...extra,
        patch,
        digest: sha256(patch),
      });
      const twoFiles = makeReady(r.checkout, {
        change: (c) => {
          put(c, "src/core/calc.ts", FIXED);
          put(c, "src/core/other.ts", "export const other = 2;\n");
        },
        files: ["src/core/calc.ts", "src/core/other.ts"],
      });
      const linkFix = makeReady(r.checkout, {
        change: (c) => {
          unlinkSync(join(c, "src/core/link.ts"));
          symlinkSync("other.ts", join(c, "src/core/link.ts"));
        },
        files: ["src/core/link.ts"],
      });
      expect(linkFix.patch).toMatch(/^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/m);
      const testSection = good.patch.slice(good.patch.indexOf("diff --git a/tests/"));
      const toNewFile = '@@ -1 +1 @@\n-{ "name": "x" }\n+export const n = 1;\n';
      // Each case is refused by its own check: the reason says which.
      const DIGEST = /fingerprint/;
      const PATHS = /touches files other than/;
      const KIND = /renames, deletes or links/;
      const cases: [string, ReadyFix, RegExp, string?][] = [
        ["a digest that does not match", { ...good, digest: "0".repeat(64) }, DIGEST],
        ["a patch changed after its digest", { ...good, patch: `${good.patch}\n` }, DIGEST],
        ["a file the record does not name", { ...twoFiles, files: ["src/core/calc.ts"] }, PATHS],
        [
          "a named file the patch does not touch",
          { ...good, files: ["src/core/calc.ts", "src/core/other.ts"] },
          PATHS,
        ],
        // A plain unified diff after the git one: only git's own reading of the patch sees it.
        [
          "a hidden plain diff",
          forged(
            `${good.patch}--- a/src/core/other.ts\n+++ b/src/core/other.ts\n@@ -1 +1 @@\n-export const other = 1;\n+export const other = 2;\n`,
          ),
          PATHS,
        ],
        [
          "a mode change",
          forged(
            `${good.patch}diff --git a/src/core/other.ts b/src/core/other.ts\nold mode 100644\nnew mode 100755\n`,
            { files: ["src/core/calc.ts", "src/core/other.ts"] },
          ),
          KIND,
        ],
        [
          "a symlink",
          makeReady(r.checkout, {
            change: (c) => {
              unlinkSync(join(c, "src/core/link.ts"));
              symlinkSync("other.ts", join(c, "src/core/link.ts"));
            },
            files: ["src/core/link.ts"],
          }),
          KIND,
        ],
        [
          "a binary change",
          makeReady(r.checkout, {
            change: (c) => writeFileSync(join(c, "src/core/calc.ts"), Buffer.from([0, 1, 2, 3])),
          }),
          KIND,
        ],
        [
          "a rename",
          makeReady(r.checkout, {
            change: (c) => renameSync(join(c, "src/core/other.ts"), join(c, "src/core/moved.ts")),
            files: ["src/core/other.ts", "src/core/moved.ts"],
            diffFlags: [...DIFF_FLAGS.filter((f) => f !== "--no-renames"), "-M"],
          }),
          KIND,
        ],
        [
          "a deleted file",
          makeReady(r.checkout, {
            change: (c) => rmSync(join(c, "src/core/other.ts")),
            files: ["src/core/other.ts"],
          }),
          KIND,
        ],
        [
          "a test that is not new",
          makeReady(r.checkout, { jobId: "old" }),
          /does not add its test as a new file/,
          "old", // its job id, so its test path is the committed one
        ],
        ["a path outside src/", forged(good.patch, { files: ["lib/calc.ts"] }), PATHS],
        ["a .. segment", forged(good.patch, { files: ["src/core/../core/calc.ts"] }), PATHS],
        [
          "a test path outside its folder",
          forged(good.patch, { testPath: "tests/job1.test.ts" }),
          PATHS,
        ],
        ["no files at all", forged(good.patch, { files: [] }), PATHS],
        // A rename with no rename line: git deletes package.json and adds the new file, while
        // numstat names only the new file and the summary only the test (review, Critical 1).
        [
          "a rename hidden in a git header",
          forged(
            `diff --git a/package.json b/src/core/new.ts\n--- a/package.json\n+++ b/src/core/new.ts\n${toNewFile}${testSection}`,
            { files: ["src/core/new.ts"] },
          ),
          KIND,
        ],
        [
          "a rename hidden in a plain diff",
          forged(`--- a/package.json\n+++ b/src/core/new.ts\n${toNewFile}${testSection}`, {
            files: ["src/core/new.ts"],
          }),
          KIND,
        ],
        // A symlink edit whose text shows no mode: only what git staged says it is a link.
        [
          "a symlink edit with no mode on its index line",
          forged(linkFix.patch.replace(/^(index [0-9a-f]+\.\.[0-9a-f]+) 120000$/m, "$1"), {
            files: ["src/core/link.ts"],
          }),
          KIND,
        ],
        [
          "a symlink edit with no index line",
          forged(linkFix.patch.replace(/^index [0-9a-f]+\.\.[0-9a-f]+ 120000\n/m, ""), {
            files: ["src/core/link.ts"],
          }),
          KIND,
        ],
      ];
      const before = snapshot(r.checkout);
      for (const [what, ready, reason, jobId] of cases) {
        const result = await applyFix(jobId ?? "job1", ready, env, r.scratch);
        expect(result, what).toEqual({ kind: "refused", reason: expect.stringMatching(reason) });
        expect(snapshot(r.checkout), what).toBe(before);
        expect(astraBranches(r.checkout), what).toBe("");
        expect(applyDirs(r.scratch), what).toEqual([]);
      }
      // A job id that is not a plain name reaches neither a branch name nor a folder name.
      for (const badId of ["../x", "a/b", "a.b", "", "x".repeat(65)]) {
        expect(await applyFix(badId, good, env, r.scratch), badId).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/record of this fix/),
        });
        expect(snapshot(r.checkout), badId).toBe(before);
      }
      // The good one still applies: the refusals above were the record's, not the folder's.
      expect((await applyFix("job1", good, env, r.scratch)).kind).toBe("applied");
    },
    testLimit(60_000),
  );

  it(
    "rule 3: cf-applied and cf-undone keep only a 40 or 64 hex commit, and undoFix checks its commit before git sees it",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      const journal = new CodeFixJournal(h.file);
      for (const commit of ["HEAD", "main", "d".repeat(39), "D".repeat(40), `${"d".repeat(40)} `]) {
        await journal.append({
          t: "cf-applied",
          jobId: "job1",
          at: 3,
          commit,
          branch: "astra/fix-job1",
          detachedHead: false,
        });
      }
      expect((await h.onDisk())[0]).toMatchObject({ state: "ready", applied: null });
      await journal.append({
        t: "cf-applied",
        jobId: "job1",
        at: 4,
        commit: "d".repeat(64),
        branch: "astra/fix-job1",
        detachedHead: false,
      });
      await journal.append({ t: "cf-undone", jobId: "job1", at: 5, commit: "HEAD~1" });
      expect((await h.onDisk())[0]).toMatchObject({ state: "applied", undone: null });
      await journal.append({ t: "cf-undone", jobId: "job1", at: 6, commit: "e".repeat(40) });
      expect((await h.onDisk())[0]).toMatchObject({ undone: { commit: "e".repeat(40) } });

      // "HEAD" would revert his own last commit if git ever saw it.
      const files = [...ready.files, ready.testPath];
      const env = { checkoutRoot: r.checkout };
      const before = snapshot(r.checkout);
      for (const commit of ["HEAD", "main", "--abort", "a".repeat(39)]) {
        expect(await undoFix(commit, files, env, false), commit).toEqual({
          kind: "refused",
          reason: expect.any(String),
        });
        expect(snapshot(r.checkout), commit).toBe(before);
      }
      // So would a path that is not one of hers.
      for (const bad of [[":/"], ["src/core/*.ts"], ["../x.ts"], []]) {
        expect((await undoFix(head(r.checkout), bad, env, false)).kind).toBe("refused");
      }
      expect(snapshot(r.checkout)).toBe(before);
    },
    testLimit(30_000),
  );

  it(
    "rule 4: the commit is made in a temp worktree that is removed, with no hooks, no signing and the full note, and an existing astra/fix-<id> is refused, never forced",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      // Every hook that could run, in both places git looks, each leaving a mark and failing.
      const mark = join(r.root, "hook-ran");
      const hook = `#!/bin/sh\necho "$0" >> "${mark}"\nexit 1\n`;
      const names = [
        "pre-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-commit",
        "post-checkout",
        "post-merge",
        "pre-merge-commit",
        "reference-transaction",
      ];
      for (const dir of [join(r.checkout, ".git", "hooks"), join(r.root, "his-hooks")]) {
        mkdirSync(dir, { recursive: true });
        for (const name of names) {
          writeFileSync(join(dir, name), hook, { mode: 0o755 });
        }
      }
      git(r.checkout, "config", "core.hooksPath", join(r.root, "his-hooks"));
      // His own name and signing: a signing attempt fails, so the test sees it.
      git(r.checkout, "config", "user.name", "Brandon");
      git(r.checkout, "config", "user.email", "brandon@example.invalid");
      git(r.checkout, "config", "commit.gpgsign", "true");
      git(r.checkout, "config", "gpg.program", "false");
      git(r.checkout, "config", "commit.cleanup", "strip");
      // A stale folder from an earlier crash is cleared first.
      put(r.scratch, "code-fix/apply-job1/stale.txt", "stale\n");

      const ready = makeReady(r.checkout);
      const result = await applyFix("job1", ready, env, r.scratch);
      expect(result).toMatchObject({ kind: "applied" });
      if (result.kind !== "applied") return;
      expect(existsSync(mark)).toBe(false);
      const raw = git(r.checkout, "cat-file", "commit", result.commit);
      expect(raw).not.toContain("gpgsig");
      expect(raw.slice(raw.indexOf("\n\n") + 2)).toBe(NOTE);
      expect(people(r.checkout, result.commit)).toEqual([SELF, SELF]);
      expect(existsSync(join(r.scratch, "code-fix", "apply-job1"))).toBe(false);
      expect(git(r.checkout, "worktree", "list", "--porcelain")).not.toContain(r.scratch);

      // A branch of that name already there is refused, never forced.
      const next = makeReady(r.checkout, {
        jobId: "job2",
        change: (c) => put(c, "src/core/other.ts", "export const other = 2;\n"),
        files: ["src/core/other.ts"],
      });
      git(r.checkout, "branch", "astra/fix-job2", "main~1");
      const before = snapshot(r.checkout);
      const refused = await applyFix("job2", next, env, r.scratch);
      expect(refused).toEqual({
        kind: "refused",
        reason: expect.stringContaining("astra/fix-job2"),
      });
      expect(snapshot(r.checkout)).toBe(before);
      expect(applyDirs(r.scratch)).toEqual([]);
      expect(existsSync(mark)).toBe(false);

      // The temp worktree never goes inside his checkout, nor anywhere relative.
      for (const scratch of [join(r.checkout, "scratch"), "scratch"]) {
        expect(await applyFix("job2", next, env, scratch)).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/scratch folder/),
        });
        expect(snapshot(r.checkout)).toBe(before);
        expect(existsSync(join(r.checkout, "scratch"))).toBe(false);
      }
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "rule 5: HEAD moving during the temp commit gives remake, and a failed fast-forward is refused in one plain line with no outside path",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      let his = "";
      const moved = await applyFix("job1", ready, env, r.scratch, {
        beforeMerge: async () => {
          put(r.checkout, "src/core/other.ts", "export const other = 9;\n");
          his = commitAll(r.checkout, "his commit, made while she worked");
        },
      });
      expect(moved).toEqual({ kind: "remake", reason: expect.any(String) });
      expect(head(r.checkout)).toBe(his);
      expect(git(r.checkout, "rev-parse", "main").trim()).toBe(his);
      expect(git(r.checkout, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(r.checkout, "src/core/calc.ts"), "utf8")).toBe(CALC);
      // The branch this call made goes again, so the re-made fix can be applied under its name.
      expect(astraBranches(r.checkout)).toBe("");
      expect(applyDirs(r.scratch)).toEqual([]);

      const second = makeReady(r.checkout);
      const lock = join(r.checkout, ".git", "index.lock");
      const before = snapshot(r.checkout);
      const failed = await applyFix("job1", second, env, r.scratch, {
        beforeMerge: async () => {
          writeFileSync(lock, "");
        },
      });
      unlinkSync(lock);
      expect(failed.kind).toBe("refused");
      if (failed.kind !== "refused") return;
      const prefix = "Git would not move your folder forward: ";
      expect(failed.reason.startsWith(prefix)).toBe(true);
      expect(failed.reason.length - prefix.length).toBeLessThanOrEqual(200);
      expect(failed.reason.length).toBeGreaterThan(prefix.length);
      expect(failed.reason).not.toMatch(/[\r\n]/);
      expect(failed.reason).not.toContain(r.root);
      expect(failed.reason).not.toContain(tmpdir());
      expect(failed.reason).not.toMatch(/(^|[\s'"`(])\//);
      expect(snapshot(r.checkout)).toBe(before);
      expect(astraBranches(r.checkout)).toBe("");
      expect(applyDirs(r.scratch)).toEqual([]);
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "rule 6: undo refuses a dirty fixed file, a commit not in HEAD's history, another HEAD shape and git busy, and a revert conflict is aborted leaving his folder as it was",
    async () => {
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      const applied = await applyFix("job1", ready, env, r.scratch);
      if (applied.kind !== "applied") throw new Error(`not applied: ${JSON.stringify(applied)}`);
      const files = [...ready.files, ready.testPath];
      const refusedNow = async (detached = false): Promise<void> => {
        const before = snapshot(r.checkout);
        expect(await undoFix(applied.commit, files, env, detached)).toEqual({
          kind: "refused",
          reason: expect.any(String),
        });
        expect(snapshot(r.checkout)).toBe(before);
      };

      // A dirty fixed file, and a dirty test.
      put(r.checkout, "src/core/calc.ts", `${FIXED}// his edit\n`);
      await refusedNow();
      git(r.checkout, "checkout", "--", "src/core/calc.ts");
      put(r.checkout, ready.testPath, `${TEST_TEXT}// his edit\n`);
      await refusedNow();
      git(r.checkout, "checkout", "--", ready.testPath);

      // HEAD is on a branch, but the fix was applied on a detached HEAD.
      await refusedNow(true);

      // A branch without her commit.
      git(r.checkout, "checkout", "-q", "-b", "side", ready.base.commit);
      await refusedNow();
      git(r.checkout, "checkout", "-q", "main");

      // Git is in the middle of something of his: no revert, and no --abort of his work.
      const revertHead = join(r.checkout, ".git", "REVERT_HEAD");
      writeFileSync(revertHead, `${ready.base.commit}\n`);
      await refusedNow();
      expect(existsSync(revertHead)).toBe(true);
      unlinkSync(revertHead);

      // A later commit of his on the same line: the revert conflicts and is aborted.
      put(r.checkout, "src/core/calc.ts", FIXED.replace("?? 0", "?? 1"));
      commitAll(r.checkout, "his change to the same line");
      put(r.checkout, "src/core/other.ts", "export const other = 5;\n");
      const before = snapshot(r.checkout, true);
      const conflicted = await undoFix(applied.commit, files, env, false);
      expect(conflicted).toEqual({ kind: "refused", reason: expect.any(String) });
      expect(snapshot(r.checkout, true)).toBe(before);
      expect(existsSync(revertHead)).toBe(false);
      expect(readFileSync(join(r.checkout, "src/core/other.ts"), "utf8")).toBe(
        "export const other = 5;\n",
      );
    },
    testLimit(30_000),
  );

  it(
    "rule 7: the service applies only a ready job, writes cf-applied before it answers, runs git once for two applies at once, and undo needs an applied job not yet undone",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const h = harness(r);
      await seed(h.file, "job1", ready);
      const seen = <T>(p: Promise<T>): Promise<{ result: T; events: string[] }> =>
        p.then((result) => ({ result, events: [...h.events] }));

      // Undo before anything is applied, and apply of an unknown job.
      expect((await h.service.undo("job1", { channel: "pc_local_console" }, CLEAN)).kind).toBe(
        "refused",
      );
      expect((await h.service.apply("nope", req(ready), CLEAN)).kind).toBe("refused");

      // Two applies and a discard at once: one runs git; the others find it applied.
      const [a, b] = await Promise.all([
        seen(h.service.apply("job1", req(ready), CLEAN)),
        seen(h.service.apply("job1", req(ready), CLEAN)),
        h.service.discard("job1"),
      ]);
      expect([a.result.kind, b.result.kind]).toEqual(["applied", "refused"]);
      expect(a.events).toContain("cf-applied");
      expect(h.events).toEqual(["cf-applied"]);
      const selfCommits = git(r.checkout, "log", "--format=%ae", "--all")
        .split("\n")
        .filter((e) => e === SELF_REPAIR_IDENTITY.email);
      expect(selfCommits).toHaveLength(1);
      expect((await h.onDisk())[0]?.state).toBe("applied");

      // Undo: not from another channel, nor while he's away; then once, written before it answers.
      const before = snapshot(r.checkout);
      expect(await h.service.undo("job1", { channel: "remote" }, CLEAN)).toEqual({
        kind: "refused",
        reason: PC_REFUSALS.channel,
      });
      expect(
        await h.service.undo("job1", { channel: "pc_local_console" }, { away: true, safety: {} }),
      ).toEqual({ kind: "refused", reason: PC_REFUSALS.away });
      expect(snapshot(r.checkout)).toBe(before);
      const undone = await seen(h.service.undo("job1", { channel: "pc_local_console" }, CLEAN));
      expect(undone.result.kind).toBe("undone");
      expect(undone.events).toEqual(["cf-applied", "cf-undone"]);
      if (undone.result.kind !== "undone") return;
      expect((await h.onDisk())[0]).toMatchObject({ undone: { commit: undone.result.commit } });
      expect((await h.service.undo("job1", { channel: "pc_local_console" }, CLEAN)).kind).toBe(
        "refused",
      );
      expect(h.events).toEqual(["cf-applied", "cf-undone"]);
    },
    testLimit(30_000),
  );

  it(
    "rule 5: a fast-forward cut off after it moved HEAD is still applied, and the kept branch stays",
    async () => {
      // Detached, so the kept branch is her commit's only name besides HEAD.
      const r = makeRepo();
      git(r.checkout, "checkout", "-q", "--detach");
      const ready = makeReady(r.checkout);
      const result = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch, {
        afterMerge: async () => ({ code: 143, stdout: "", stderr: "killed: time limit" }),
      });
      expect(result).toEqual({
        kind: "applied",
        commit: expect.stringMatching(HEX40),
        branch: "astra/fix-job1",
        detachedHead: true,
      });
      if (result.kind !== "applied") return;
      expect(head(r.checkout)).toBe(result.commit);
      expect(git(r.checkout, "rev-parse", "astra/fix-job1").trim()).toBe(result.commit);
    },
    testLimit(30_000),
  );

  it(
    "R45: her own leftover branch is cleared, one already in HEAD is reported applied, and anything else at the name is refused",
    async () => {
      const ref = "refs/heads/astra/fix-job1";
      const r = makeRepo();
      const env = { checkoutRoot: r.checkout };
      const ready = makeReady(r.checkout);
      // A crash between `git branch` and the fast-forward left her branch behind.
      const leftover = herCommit(r.checkout, ready.base.commit);
      git(r.checkout, "update-ref", ref, leftover);
      // When git won't remove it, a plain refusal, and nothing changes.
      const lock = join(r.checkout, ".git", "refs", "heads", "astra", "fix-job1.lock");
      writeFileSync(lock, "");
      let before = snapshot(r.checkout);
      expect(await applyFix("job1", ready, env, r.scratch)).toEqual({
        kind: "refused",
        reason: expect.stringMatching(/^Git would not remove astra\/fix-job1, left over/),
      });
      expect(snapshot(r.checkout)).toBe(before);
      unlinkSync(lock);
      // Otherwise it goes, and the fix applies under its name.
      const applied = await applyFix("job1", ready, env, r.scratch);
      expect(applied).toMatchObject({ kind: "applied", branch: "astra/fix-job1" });
      if (applied.kind !== "applied") return;
      expect(applied.commit).not.toBe(leftover);
      expect(git(r.checkout, "rev-parse", ref).trim()).toBe(applied.commit);
      // Applied already, with the journal behind: reported applied again, and nothing changes.
      before = snapshot(r.checkout);
      expect(await applyFix("job1", ready, env, r.scratch)).toEqual({
        kind: "applied",
        commit: applied.commit,
        branch: "astra/fix-job1",
        detachedHead: false,
      });
      expect(snapshot(r.checkout)).toBe(before);

      // Anything else at the name is refused, never forced: hers on another parent, or his own.
      const s = makeRepo();
      const readyS = makeReady(s.checkout);
      put(s.checkout, "src/core/other.ts", "export const other = 4;\n");
      const elsewhere = commitAll(s.checkout, "his, then reset away");
      git(s.checkout, "reset", "-q", "--hard", "HEAD~1");
      for (const at of [herCommit(s.checkout, elsewhere), readyS.base.commit]) {
        git(s.checkout, "update-ref", ref, at);
        before = snapshot(s.checkout);
        expect(await applyFix("job1", readyS, { checkoutRoot: s.checkout }, s.scratch)).toEqual({
          kind: "refused",
          reason: expect.stringContaining("astra/fix-job1"),
        });
        expect(snapshot(s.checkout)).toBe(before);
      }
      // A leftover when HEAD has moved on: it goes, and the fix is made again.
      git(s.checkout, "update-ref", ref, herCommit(s.checkout, readyS.base.commit));
      put(s.checkout, "src/core/other.ts", "export const other = 5;\n");
      commitAll(s.checkout, "his own work");
      expect((await applyFix("job1", readyS, { checkoutRoot: s.checkout }, s.scratch)).kind).toBe(
        "remake",
      );
      expect(astraBranches(s.checkout)).toBe("");

      // Hers on the base and in HEAD, but not this fix's change: not claimed as applied.
      const u = makeRepo();
      const readyU = makeReady(u.checkout);
      const empty = herCommit(u.checkout, readyU.base.commit);
      git(u.checkout, "update-ref", ref, empty);
      git(u.checkout, "merge", "-q", "--ff-only", empty);
      expect((await applyFix("job1", readyU, { checkoutRoot: u.checkout }, u.scratch)).kind).toBe(
        "remake",
      );
      expect(git(u.checkout, "rev-parse", ref).trim()).toBe(empty);
    },
    testLimit(30_000),
  );

  it.skipIf(!onLinux)(
    "his click leaves his own worktree entries alone, even one whose folder is missing (T10-235)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const his = join(r.root, "his-worktree");
      git(r.checkout, "worktree", "add", "-q", "--detach", his);
      rmSync(his, { recursive: true, force: true });
      // A stale one of hers from an earlier crash goes; his stays.
      const stale = join(r.scratch, "code-fix", "apply-job1");
      mkdirSync(dirname(stale), { recursive: true });
      git(r.checkout, "worktree", "add", "-q", "--detach", stale);
      rmSync(stale, { recursive: true, force: true });
      const applied = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch);
      expect(applied.kind).toBe("applied");
      const listed = git(r.checkout, "worktree", "list", "--porcelain");
      expect(listed).toContain(his);
      expect(listed).not.toContain(stale);
    },
    testLimit(30_000),
  );

  it(
    "a tag whose name looks like her branch's full ref does not stand in for her branch (T10-242)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      // `rev-parse refs/heads/astra/fix-job1` would find this tag as refs/tags/refs/heads/….
      git(r.checkout, "tag", "refs/heads/astra/fix-job1", ready.base.commit);
      const applied = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch);
      expect(applied).toMatchObject({ kind: "applied", branch: "astra/fix-job1" });
      if (applied.kind !== "applied") return;
      expect(
        git(r.checkout, "show-ref", "--verify", "-s", "refs/heads/astra/fix-job1").trim(),
      ).toBe(applied.commit);
      expect(
        git(r.checkout, "show-ref", "--verify", "-s", "refs/tags/refs/heads/astra/fix-job1").trim(),
      ).toBe(ready.base.commit);
    },
    testLimit(30_000),
  );

  it(
    "a symbolic ref at her branch's name is someone else's: refused, and the branch it points at stays (T10-241)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      // His branch holds what looks like her leftover; her branch's name points at it.
      const his = herCommit(r.checkout, ready.base.commit);
      git(r.checkout, "update-ref", "refs/heads/keep", his);
      git(r.checkout, "symbolic-ref", "refs/heads/astra/fix-job1", "refs/heads/keep");
      const before = snapshot(r.checkout);
      expect(await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch)).toEqual({
        kind: "refused",
        reason:
          "A branch named astra/fix-job1 is already in your folder, so she won't overwrite it.",
      });
      expect(snapshot(r.checkout)).toBe(before);
      expect(git(r.checkout, "rev-parse", "refs/heads/keep").trim()).toBe(his);
      // With his folder moved on, the same name is left alone too (no leftover is cleared).
      put(r.checkout, "src/core/other.ts", "export const other = 7;\n");
      commitAll(r.checkout, "his own work");
      expect((await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch)).kind).toBe(
        "remake",
      );
      expect(git(r.checkout, "rev-parse", "refs/heads/keep").trim()).toBe(his);
      expect(git(r.checkout, "symbolic-ref", "refs/heads/astra/fix-job1").trim()).toBe(
        "refs/heads/keep",
      );
    },
    testLimit(30_000),
  );

  it(
    "a kept branch git will not remove after a failed fast-forward is said in the answer (T10-234)",
    async () => {
      const r = makeRepo();
      const ready = makeReady(r.checkout);
      const lock = join(r.checkout, ".git", "refs", "heads", "astra", "fix-job1.lock");
      const moved = await applyFix("job1", ready, { checkoutRoot: r.checkout }, r.scratch, {
        beforeMerge: async () => {
          put(r.checkout, "src/core/other.ts", "export const other = 9;\n");
          commitAll(r.checkout, "his commit, made while she worked");
          writeFileSync(lock, "");
        },
      });
      unlinkSync(lock);
      expect(moved).toEqual({
        kind: "remake",
        reason: expect.stringMatching(
          / Git would not remove the branch astra\/fix-job1 she made for it, so it is still in your folder\.$/,
        ),
      });
      expect(astraBranches(r.checkout)).toBe("refs/heads/astra/fix-job1");
    },
    testLimit(30_000),
  );

  it("rule 8: applyRefusal gives one fixed sentence per reason, and counts safety.away as away", () => {
    const ready = makeReady(makeRepo().checkout);
    const ok = req(ready);
    const at = (safety: PcState["safety"], away = false): PcState => ({ away, safety });
    expect(applyRefusal({ ...ok, channel: "lan" }, CLEAN, ready)).toBe(PC_REFUSALS.channel);
    expect(applyRefusal(ok, at({}, true), ready)).toBe(PC_REFUSALS.away);
    expect(applyRefusal(ok, at({ away: true }), ready)).toBe(PC_REFUSALS.away);
    expect(applyRefusal(ok, at(null), ready)).toBe(PC_REFUSALS.noSafety);
    expect(applyRefusal(ok, at({ handsOff: true }), ready)).toBe(PC_REFUSALS.handsOff);
    expect(applyRefusal(ok, at({ locked: true }), ready)).toBe(PC_REFUSALS.locked);
    expect(applyRefusal(ok, at({ remote: true }), ready)).toBe(PC_REFUSALS.remote);
    for (const taint of [
      "tainted",
      "readOutsideText",
      "audioTaint",
      "visualTaint",
      "contextPulseTaint",
      "vaultRagTaint",
    ] as const) {
      expect(applyRefusal(ok, at({ [taint]: true }), ready), taint).toBe(PC_REFUSALS.tainted);
    }
    expect(applyRefusal({ ...ok, digest: ready.digest.toUpperCase() }, CLEAN, ready)).toBe(
      PC_REFUSALS.digest,
    );
    // Flags that are not about him or what she has read do not block his OK.
    expect(
      applyRefusal(
        ok,
        at({ grantBlocked: true, cloudEgressBlocked: true, dreamingExcluded: true }),
        ready,
      ),
    ).toBeNull();
    expect(
      applyRefusal(ok, at({ handsOff: false, locked: false, tainted: false }), ready),
    ).toBeNull();
    const sentences = Object.values(PC_REFUSALS);
    expect(new Set(sentences).size).toBe(sentences.length);
    for (const s of sentences) expect(s).toMatch(/^[A-Z].*\.$/);
  });
});
