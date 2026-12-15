/**
 * Apply and Undo: her verified fix goes into the folder she runs from, on his one OK at the PC.
 *
 * This is the only code of part 3 that writes to his checkout, so everything is checked before
 * git is pointed at it: the PC and the digest he was shown (`applyRefusal`), the stored fix itself
 * (R33), the base commit and his folder. The commit is made in a temp worktree under her own
 * identity, kept as the branch `astra/fix-<id>`, and his checkout is fast-forwarded to it. A path
 * that does not apply leaves HEAD, the index, the working tree and his branches as they were.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MissionSafetyState } from "../../missions.ts";
import {
  addDetachedWorktree,
  dirtyTracked,
  headBranch,
  headCommit,
  identityEnv,
  isBranchName,
  isCommitId,
  removeWorktree,
  runGit,
  SELF_REPAIR_IDENTITY,
  type GitResult,
} from "./git.ts";
import type { BaseStamp, CodeFixEnv, ReadyFix } from "./types.ts";

export type ApplyRequest = { digest: string; channel: string };
export type UndoRequest = { channel: string };
export type PcState = { away: boolean; safety: MissionSafetyState | null };
export type ApplyResult =
  | { kind: "applied"; commit: string; branch: string; detachedHead: boolean }
  | { kind: "remake"; reason: string }
  | { kind: "refused"; reason: string };
export type UndoResult = { kind: "undone"; commit: string } | { kind: "refused"; reason: string };
/**
 * Test seams: `beforeMerge` runs once her commit is made and kept, right before HEAD is checked
 * again; `afterMerge` sees the fast-forward's result and may stand in another (a merge cut off).
 */
export type ApplySeams = {
  beforeMerge?: () => Promise<void>;
  afterMerge?: (merged: GitResult) => Promise<GitResult>;
};

/** Why his click is refused, one fixed sentence per reason (Apply and Undo alike). */
export const PC_REFUSALS = {
  channel: "This works only at the PC itself, not from your phone or another machine.",
  away: "You seem to be away from the PC, so she won't change your folder now.",
  noSafety:
    "She can't tell right now whether the PC is safe to act on, so she won't change your folder.",
  handsOff: "Hands-off is on, so she won't change your folder.",
  locked: "The PC is locked, so she won't change your folder.",
  remote: "The PC is being used remotely, so she won't change your folder.",
  tainted:
    "Something she took in from outside (text, sound, the screen or her notes) could be steering her, so she won't change your folder right now.",
  digest: "This is not the fix you were shown, so look at it again before you apply it.",
} as const;

const REMAKE =
  "Your folder has moved on since she made this fix, so she will make it again on what is there now and ask you again.";
const BAD_RECORD = "The record of this fix is not one she can use, so she won't apply it.";
const BAD_DIGEST = "The stored fix does not match its fingerprint, so she won't apply it.";
const BAD_PATHS =
  "The stored fix touches files other than her code and her new test, so she won't apply it.";
const BAD_KIND =
  "The stored fix renames, deletes or links a file, changes a file's mode, or holds a binary change, so she won't apply it.";
const BAD_TEST = "The stored fix does not add its test as a new file, so she won't apply it.";
const UNREADABLE = "Git cannot read the stored fix as a patch, so she won't apply it.";
const BAD_SCRATCH =
  "Her scratch folder is not a safe place to make the commit, so she won't apply it.";
const GIT_BUSY =
  "Git is in the middle of something in your folder (a merge, a rebase, a revert or a cherry-pick), so she won't change it now.";
const NO_LONGER_APPLIES =
  "The stored fix no longer applies to your folder's code, so she didn't change anything.";
const COMMIT_FAILED = "Git would not make her commit, so she didn't change anything: ";
const MERGE_REFUSED = "Git would not move your folder forward: ";
const OWN_ERROR = "Something went wrong on her side, so she didn't change your folder: ";
const UNDO_BAD_RECORD =
  "The record of this fix is not one she can undo, so she didn't change anything.";
const UNDO_NOT_HERS = "That commit is not one of hers, so she won't undo it.";
const UNDO_NOW_ON_BRANCH =
  "The fix went in while your folder wasn't on a branch, and now it is on one, so she won't undo it there.";
const UNDO_NOW_DETACHED =
  "The fix went in on a branch, and your folder isn't on a branch now, so she won't undo it there.";
const UNDO_NOT_IN_HISTORY =
  "Her fix is not in your folder's history any more, so there is nothing here to undo.";
const UNDO_FAILED = "Git could not undo her fix cleanly, so she left your folder as it was: ";

const testTaken = (path: string): string =>
  `Something is already at the path of her new test (${path}), so she won't overwrite it.`;
const uncommitted = (paths: readonly string[]): string =>
  `You have changes you haven't committed in a file the fix changes (${paths.slice(0, 3).join(", ")}), so she won't overwrite them.`;
const branchTaken = (branch: string): string =>
  `A branch named ${branch} is already in your folder, so she won't overwrite it.`;
const branchFailed = (branch: string): string =>
  `Git would not make the branch ${branch}, so she didn't change anything.`;
const leftoverStuck = (branch: string): string =>
  `Git would not remove ${branch}, left over from an earlier try at this fix, so she didn't change anything.`;
const branchLeftBehind = (branch: string): string =>
  `Git would not remove the branch ${branch} she made for it, so it is still in your folder.`;

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TEST_PATH = /^tests\/selfRepairCodeFix\/[A-Za-z0-9_-]{1,64}\.test\.ts$/;
const SRC_FILE = /^src\/[A-Za-z0-9._/-]+\.ts$/;
const TAINTS = [
  "tainted",
  "readOutsideText",
  "audioTaint",
  "visualTaint",
  "contextPulseTaint",
  "vaultRagTaint",
] as const satisfies readonly (keyof MissionSafetyState)[];
/** Patch header lines for what a fix may never do: a mode change, a deletion, a rename, a binary. */
const FORBIDDEN_HEADER =
  /^(?:old mode |new mode |deleted file mode |rename (?:from|to) |copy (?:from|to) |similarity index |dissimilarity index |GIT binary patch$|Binary files )/;
/** A mode git writes for a new or changed file; anything but a plain file (100644) is refused. */
const MODE_HEADER = /^(?:new file mode (\d+)|index [0-9a-f]+\.\.[0-9a-f]+ (\d+))$/;
/** A git section's header; both names must be the same file (a rename needs no rename line). */
const GIT_HEADER = /^diff --git a\/(\S+) b\/(\S+)$/;
/** What git marks as under way in a folder; she neither adds to nor aborts any of it. */
const IN_PROGRESS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
] as const;
/** Her identity on top of `identityEnv()`, and never his signing key. */
const IDENTITY_FLAGS: readonly string[] = [
  "-c",
  `user.name=${SELF_REPAIR_IDENTITY.name}`,
  "-c",
  `user.email=${SELF_REPAIR_IDENTITY.email}`,
  "-c",
  "commit.gpgsign=false",
];
const EXCERPT_MAX = 200;

const refused = (reason: string): { kind: "refused"; reason: string } => ({
  kind: "refused",
  reason,
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Fails closed: anything but `undefined` or `false` counts as set. */
function flagged(value: unknown): boolean {
  return value !== undefined && value !== false;
}

function pcRefusal(channel: string, pc: PcState): string | null {
  if (channel !== "pc_local_console") return PC_REFUSALS.channel;
  if (pc.away !== false) return PC_REFUSALS.away;
  const { safety } = pc;
  if (safety === null || typeof safety !== "object") return PC_REFUSALS.noSafety;
  if (flagged(safety.away)) return PC_REFUSALS.away;
  if (flagged(safety.handsOff)) return PC_REFUSALS.handsOff;
  if (flagged(safety.locked)) return PC_REFUSALS.locked;
  if (flagged(safety.remote)) return PC_REFUSALS.remote;
  if (TAINTS.some((key) => flagged(safety[key]))) return PC_REFUSALS.tainted;
  return null;
}

/** Why his Apply is refused before git runs, or null. */
export function applyRefusal(req: ApplyRequest, pc: PcState, ready: ReadyFix): string | null {
  return pcRefusal(req.channel, pc) ?? (req.digest === ready.digest ? null : PC_REFUSALS.digest);
}

/** Why his Undo is refused before git runs, or null: Apply's PC checks, without the digest. */
export function undoRefusal(req: UndoRequest, pc: PcState): string | null {
  return pcRefusal(req.channel, pc);
}

/** A `src/` TypeScript file with no `.`, `..` or empty segment. */
function isSrcFile(path: string): boolean {
  return SRC_FILE.test(path) && !path.split("/").some((s) => s === "" || s === "." || s === "..");
}

/** The record's own fields, before git sees any of it (R33). */
function recordProblem(jobId: string, ready: ReadyFix): string | null {
  if (!JOB_ID.test(jobId) || !isCommitId(ready.base.commit)) return BAD_RECORD;
  if (createHash("sha256").update(ready.patch).digest("hex") !== ready.digest) return BAD_DIGEST;
  if (!TEST_PATH.test(ready.testPath)) return BAD_PATHS;
  if (ready.files.length === 0 || !ready.files.every(isSrcFile)) return BAD_PATHS;
  const lines = ready.patch.split("\n");
  for (const [i, line] of lines.entries()) {
    if (FORBIDDEN_HEADER.test(line)) return BAD_KIND;
    const mode = MODE_HEADER.exec(line);
    if (mode !== null && (mode[1] ?? mode[2]) !== "100644") return BAD_KIND;
    if (line.startsWith("diff --git ")) {
      const names = GIT_HEADER.exec(line);
      if (names === null || names[1] !== names[2]) return BAD_KIND;
    }
    const next = lines[i + 1];
    if (line.startsWith("--- ") && next?.startsWith("+++ ") === true) {
      const from = diffName(line);
      const to = diffName(next);
      if (from !== null && to !== null && from !== to) return BAD_KIND;
    }
  }
  return null;
}

/** The file a `---` or `+++` line names, as `git apply -p1` reads it; null for /dev/null. */
function diffName(line: string): string | null {
  const name = line.slice(4).split("\t")[0] ?? "";
  return name === "/dev/null" ? null : name.replace(/^[^/]*\//, "");
}

/**
 * Git's own record of a change from the base (`--raw -z --no-renames`): exactly each of `files`
 * modified as a plain file, the test added as one, and nothing else. This is what the patch did,
 * however its text was written.
 */
function changeProblem(raw: string, ready: ReadyFix): string | null {
  const want = new Map<string, string>(ready.files.map((f) => [f, "100644 100644 M"]));
  want.set(ready.testPath, "000000 100644 A");
  const seen = new Map<string, string>();
  const fields = raw.split("\0");
  for (let i = 0; i + 1 < fields.length && fields[i] !== ""; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(fields[i] ?? "");
    const path = fields[i + 1] ?? "";
    if (meta === null || seen.has(path)) return BAD_KIND;
    seen.set(path, `${meta[1]} ${meta[2]} ${meta[3]}`);
  }
  if (seen.size !== want.size || [...want.keys()].some((p) => !seen.has(p))) return BAD_PATHS;
  return [...want].every(([p, shape]) => seen.get(p) === shape) ? null : BAD_KIND;
}

/**
 * The paths the patch touches, as git itself reads it (so a plain diff hidden after a git one is
 * seen too): exactly the record's files and its test, with the test created and nothing else
 * created, deleted, renamed or binary. Read-only: `--numstat` and `--summary` apply nothing.
 */
async function patchProblem(root: string, ready: ReadyFix): Promise<string | null> {
  const read = ["apply", "--whitespace=nowarn"];
  const numstat = await runGit([...read, "--numstat", "-z"], { cwd: root, input: ready.patch });
  if (numstat.code !== 0) return UNREADABLE;
  const touched = new Set<string>();
  for (const entry of numstat.stdout.split("\0")) {
    if (entry === "") continue;
    const m = /^(\d+|-)\t(\d+|-)\t([^\t]+)$/.exec(entry);
    if (m === null || m[1] === "-" || m[2] === "-") return BAD_KIND;
    touched.add(m[3] ?? "");
  }
  const want = new Set([...ready.files, ready.testPath]);
  if (touched.size !== want.size || [...want].some((p) => !touched.has(p))) return BAD_PATHS;
  const summary = await runGit([...read, "--summary"], { cwd: root, input: ready.patch });
  if (summary.code !== 0) return UNREADABLE;
  const lines = summary.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (!lines.includes(`create mode 100644 ${ready.testPath}`)) return BAD_TEST;
  return lines.length === 1 ? null : BAD_KIND;
}

/** The temp worktree must be an absolute folder outside his checkout. */
function scratchProblem(root: string, dir: string): string | null {
  if (!isAbsolute(dir)) return BAD_SCRATCH;
  const rel = relative(resolve(root), resolve(dir));
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return outside ? null : BAD_SCRATCH;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    // Only "not there" is not there; any other error fails closed.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

async function gitBusy(root: string): Promise<boolean> {
  const r = await runGit(["rev-parse", ...IN_PROGRESS.flatMap((p) => ["--git-path", p])], {
    cwd: root,
  });
  const paths = r.stdout.split("\n").filter((l) => l !== "");
  if (r.code !== 0 || paths.length !== IN_PROGRESS.length) return true;
  for (const path of paths) if (await exists(resolve(root, path))) return true;
  return false;
}

async function baseMoved(root: string, base: BaseStamp): Promise<boolean> {
  return (await headCommit(root)) !== base.commit || (await headBranch(root)) !== base.branch;
}

/**
 * His folder may take the fix: git is busy with nothing of his, no fixed file has changes he hasn't
 * committed, and nothing at all (tracked, untracked or ignored) is at the new test's path.
 */
async function folderProblem(root: string, ready: ReadyFix): Promise<string | null> {
  if (await gitBusy(root)) return GIT_BUSY;
  const dirty = await dirtyTracked(root, [...ready.files, ready.testPath]);
  if (dirty.includes(ready.testPath) || (await exists(join(root, ready.testPath)))) {
    return testTaken(ready.testPath);
  }
  return dirty.length > 0 ? uncommitted(dirty) : null;
}

/** Git's message as one short line, with no path outside his checkout and no hints. */
function excerpt(text: string, root: string): string {
  const own = resolve(root);
  const kept = text
    .split(/\r?\n/)
    .filter((l) => !/^\s*hint:/i.test(l))
    .map((l) => l.replace(/^\s*(?:fatal|error|warning):\s*/i, ""))
    .join(" ");
  const line = kept
    .split(`${own}/`)
    .join("")
    .split(own)
    .join("your folder")
    .replace(/(^|[\s'"`(=:])\/[^\s'"`)]*/g, "$1…")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
  if (line === "") return "it gave no reason.";
  return line.length <= EXCERPT_MAX ? line : `${line.slice(0, EXCERPT_MAX - 1)}…`;
}

/** Whether `commit`'s author and committer are both her, and, with `parent`, it has only that one. */
async function isHers(root: string, commit: string, parent?: string): Promise<boolean> {
  const r = await runGit(["cat-file", "commit", commit], { cwd: root });
  if (r.code !== 0) return false;
  const end = r.stdout.indexOf("\n\n");
  const header = (end < 0 ? r.stdout : r.stdout.slice(0, end)).split("\n");
  const who = `${SELF_REPAIR_IDENTITY.name} <${SELF_REPAIR_IDENTITY.email}> `;
  const author = header.find((l) => l.startsWith("author ")) ?? "";
  const committer = header.find((l) => l.startsWith("committer ")) ?? "";
  if (!author.startsWith(`author ${who}`) || !committer.startsWith(`committer ${who}`)) {
    return false;
  }
  if (parent === undefined) return true;
  const parents = header.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
  return parents.length === 1 && parents[0] === parent;
}

/**
 * What is at `astra/fix-<id>` before she makes it (R45). Hers and on the base, it is either a
 * crash's leftover (not in HEAD's history) or this very fix already in his folder (a crash or a
 * failed journal write after the fast-forward). Anything else is someone else's.
 */
type KeptState =
  | { kind: "none" }
  | { kind: "leftover"; commit: string }
  | { kind: "inHead"; commit: string }
  | { kind: "foreign" };

async function keptState(root: string, branch: string, ready: ReadyFix): Promise<KeptState> {
  const ref = `refs/heads/${branch}`;
  // A symbolic ref at her branch's name points at another ref, which a delete would take with it:
  // never hers (T10-241). `symbolic-ref -q` gives 1 for a plain ref or none; anything else is unknown.
  const sym = await runGit(["symbolic-ref", "-q", ref], { cwd: root });
  if (sym.code !== 1) return { kind: "foreign" };
  // Exactly that ref: `rev-parse` would guess its way to `refs/tags/refs/heads/…` (T10-242).
  const at = await runGit(["show-ref", "--verify", "-s", ref], { cwd: root });
  if (at.code !== 0) return { kind: "none" };
  const commit = at.stdout.trim();
  if (!isCommitId(commit) || !(await isHers(root, commit, ready.base.commit))) {
    return { kind: "foreign" };
  }
  const inHead = await runGit(["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root });
  if (inHead.code === 1) return { kind: "leftover", commit };
  if (inHead.code !== 0) return { kind: "foreign" };
  // Already in his folder: only if it is this fix's change.
  const change = await runGit(
    ["diff-tree", "-r", "--raw", "-z", "--no-renames", ready.base.commit, commit, "--"],
    { cwd: root },
  );
  return change.code === 0 && changeProblem(change.stdout, ready) === null
    ? { kind: "inHead", commit }
    : { kind: "foreign" };
}

/** Her commit, already in HEAD's history, reported applied so the journal catches up. */
async function alreadyApplied(root: string, commit: string, branch: string): Promise<ApplyResult> {
  return { kind: "applied", commit, branch, detachedHead: (await headBranch(root)) === null };
}

/**
 * Settles the kept branch's name (R45): her commit already in HEAD gives `applied`; a leftover is
 * removed (null, or `refused` when git won't); "foreign" is refused by the caller (rule 4).
 */
async function settleBranch(
  root: string,
  branch: string,
  ready: ReadyFix,
): Promise<ApplyResult | "foreign" | null> {
  const state = await keptState(root, branch, ready);
  if (state.kind === "inHead") return alreadyApplied(root, state.commit, branch);
  if (state.kind === "foreign") return "foreign";
  if (state.kind === "leftover" && !(await dropLeftover(root, branch, state.commit))) {
    return refused(leftoverStuck(branch));
  }
  return null;
}

/** Deletes her leftover branch, only while it still names `commit`; true when it went. */
async function dropLeftover(root: string, branch: string, commit: string): Promise<boolean> {
  const gone = await runGit(["update-ref", "--no-deref", "-d", `refs/heads/${branch}`, commit], {
    cwd: root,
  });
  return gone.code === 0;
}

/**
 * Her fix already in his folder, as an Apply that crashed after the fast-forward and before
 * `cf-applied` leaves it (R45's catch-up), or null. Discard asks first, so a fix in HEAD is
 * recorded applied, with Undo the way back, and never declined (close round).
 */
export async function appliedInHead(
  jobId: string,
  ready: ReadyFix,
  env: Pick<CodeFixEnv, "checkoutRoot">,
): Promise<Extract<ApplyResult, { kind: "applied" }> | null> {
  if (!JOB_ID.test(jobId) || !isCommitId(ready.base.commit)) return null;
  const root = env.checkoutRoot;
  const branch = `astra/fix-${jobId}`;
  const state = await keptState(root, branch, ready);
  if (state.kind !== "inHead") return null;
  const applied = await alreadyApplied(root, state.commit, branch);
  return applied.kind === "applied" ? applied : null;
}

/**
 * On Discard, her leftover `astra/fix-<id>` from a crash goes, so a declined fix leaves nothing in
 * his folder (§5.1, M3). The same tests as R45: hers, on the fix's base, and not in HEAD's history.
 * Anything else at that name stays. Null when nothing of hers was left or it went; otherwise why
 * it is still there.
 */
export async function removeLeftoverBranch(
  jobId: string,
  ready: ReadyFix,
  env: Pick<CodeFixEnv, "checkoutRoot">,
): Promise<string | null> {
  if (!JOB_ID.test(jobId) || !isCommitId(ready.base.commit)) return null;
  const root = env.checkoutRoot;
  const branch = `astra/fix-${jobId}`;
  try {
    const state = await keptState(root, branch, ready);
    if (state.kind !== "leftover") return null;
    return (await dropLeftover(root, branch, state.commit))
      ? null
      : `Git would not remove ${branch}, left over from an earlier try at this fix.`;
  } catch (error) {
    return `Something went wrong on her side: ${excerpt(messageOf(error), root)}`;
  }
}

type Kept = { kind: "kept"; commit: string; branch: string };

/** Her commit, made in a temp worktree at the base and kept as `astra/fix-<id>`. */
async function keepCommit(
  jobId: string,
  branch: string,
  ready: ReadyFix,
  root: string,
  scratchDir: string,
): Promise<Kept | { kind: "refused"; reason: string }> {
  const dir = join(scratchDir, "code-fix", `apply-${jobId}`);
  await removeWorktree(root, dir); // a stale one from an earlier crash
  await mkdir(dirname(dir), { recursive: true });
  try {
    await addDetachedWorktree(root, dir, ready.base.commit);
    const applied = await runGit(["apply", "--index", "--whitespace=nowarn"], {
      cwd: dir,
      input: ready.patch,
    });
    if (applied.code !== 0) return refused(NO_LONGER_APPLIES);
    // What git staged, whatever the patch text said: the files changed, the test added, no more.
    const staged = await runGit(
      ["diff-index", "--cached", "--raw", "-z", "--no-renames", ready.base.commit, "--"],
      { cwd: dir },
    );
    if (staged.code !== 0) return refused(UNREADABLE);
    const shape = changeProblem(staged.stdout, ready);
    if (shape !== null) return refused(shape);
    // `--cleanup=whitespace` keeps the note's lines that start with "#", whatever his config says.
    const committed = await runGit(
      [...IDENTITY_FLAGS, "commit", "--no-verify", "--quiet", "--cleanup=whitespace", "-F", "-"],
      { cwd: dir, env: identityEnv(), input: ready.note },
    );
    if (committed.code !== 0) return refused(`${COMMIT_FAILED}${excerpt(committed.stderr, root)}`);
    const commit = await headCommit(dir);
    const made = await runGit(["branch", "--no-track", "--", branch, commit], { cwd: root });
    if (made.code !== 0) return refused(branchFailed(branch));
    return { kind: "kept", commit, branch };
  } finally {
    await removeWorktree(root, dir);
  }
}

/** Whether `commit` is in HEAD's history; null when git can't tell. */
async function inHead(root: string, commit: string): Promise<boolean | null> {
  const r = await runGit(["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root });
  return r.code === 0 ? true : r.code === 1 ? false : null;
}

/** The fast-forward itself: HEAD checked again, then `merge --ff-only` to her commit. */
async function mergeKept(
  root: string,
  ready: ReadyFix,
  kept: Kept,
  seams: ApplySeams,
): Promise<ApplyResult> {
  await seams.beforeMerge?.();
  // HEAD may have moved, or his folder changed, while she made her commit.
  if (await baseMoved(root, ready.base)) {
    if ((await inHead(root, kept.commit)) !== true) return { kind: "remake", reason: REMAKE };
    return await alreadyApplied(root, kept.commit, kept.branch);
  }
  const folder = await folderProblem(root, ready);
  if (folder !== null) return refused(folder);
  const ran = await runGit(
    ["merge", "--ff-only", "--no-edit", "--no-autostash", "--quiet", kept.commit],
    { cwd: root },
  );
  const merged = (await seams.afterMerge?.(ran)) ?? ran;
  // A merge cut off after it moved HEAD (its time limit) still put her commit in his folder.
  if (merged.code !== 0 && (await headCommit(root)) !== kept.commit) {
    return refused(`${MERGE_REFUSED}${excerpt(merged.stderr || merged.stdout, root)}`);
  }
  return {
    kind: "applied",
    commit: kept.commit,
    branch: kept.branch,
    detachedHead: ready.base.branch === null,
  };
}

/** His checkout moves to her commit, or nothing of his changes and the kept branch goes again. */
async function fastForward(
  root: string,
  ready: ReadyFix,
  kept: Kept,
  seams: ApplySeams,
): Promise<ApplyResult> {
  let result: ApplyResult;
  try {
    result = await mergeKept(root, ready, kept, seams);
  } catch (error) {
    result = refused(`${OWN_ERROR}${excerpt(messageOf(error), root)}`);
  }
  if (result.kind === "applied") return result;
  // Not applied: the branch goes, only while it still holds her commit and only when her commit
  // is not in HEAD's history (on a detached HEAD it may be her commit's only other name). A branch
  // git will not remove is said, never left silently (T10-234).
  if ((await inHead(root, kept.commit)) === false) {
    const gone = await runGit(
      ["update-ref", "--no-deref", "-d", `refs/heads/${kept.branch}`, kept.commit],
      { cwd: root },
    );
    if (gone.code !== 0)
      return { ...result, reason: `${result.reason} ${branchLeftBehind(kept.branch)}` };
  }
  return result;
}

/**
 * Applies her ready fix to his checkout: checks the stored fix (R33), then the base (a moved HEAD
 * or branch gives `remake`) and the folder, makes and keeps her commit, and fast-forwards to it.
 */
export async function applyFix(
  jobId: string,
  ready: ReadyFix,
  env: Pick<CodeFixEnv, "checkoutRoot">,
  scratchDir: string,
  seams: ApplySeams = {},
): Promise<ApplyResult> {
  const root = env.checkoutRoot;
  try {
    const bad =
      recordProblem(jobId, ready) ??
      scratchProblem(root, join(scratchDir, "code-fix")) ??
      (await patchProblem(root, ready));
    if (bad !== null) return refused(bad);
    const branch = `astra/fix-${jobId}`;
    if (!(await isBranchName(root, branch))) return refused(BAD_RECORD);
    if (await baseMoved(root, ready.base)) {
      // Her commit may already be in his folder, with the journal behind; a leftover goes.
      const settled = await settleBranch(root, branch, ready);
      return settled !== null && settled !== "foreign"
        ? settled
        : { kind: "remake", reason: REMAKE };
    }
    const folder = await folderProblem(root, ready);
    if (folder !== null) return refused(folder);
    const settled = await settleBranch(root, branch, ready);
    if (settled === "foreign") return refused(branchTaken(branch));
    if (settled !== null) return settled;
    const kept = await keepCommit(jobId, branch, ready, root, scratchDir);
    if (kept.kind === "refused") return kept;
    return await fastForward(root, ready, kept, seams);
  } catch (error) {
    return refused(`${OWN_ERROR}${excerpt(messageOf(error), root)}`);
  }
}

/**
 * Her own revert of `commit` in HEAD's history that still stands, or null (M2): a commit of hers
 * after it whose message says it reverts `commit`, with `files` in HEAD as that revert left them.
 * A revert of his, or one whose files have changed since, is not hers to report.
 */
async function ownRevert(
  root: string,
  commit: string,
  files: readonly string[],
): Promise<string | null> {
  const log = await runGit(
    [
      "log",
      "--format=%H",
      "--fixed-strings",
      `--grep=This reverts commit ${commit}.`,
      `${commit}..HEAD`,
    ],
    { cwd: root },
  );
  if (log.code !== 0) return null;
  for (const id of log.stdout.split("\n").filter(isCommitId)) {
    if (!(await isHers(root, id))) continue;
    const since = await runGit(["diff", "--quiet", id, "HEAD", "--", ...files], { cwd: root });
    if (since.code === 0) return id;
  }
  return null;
}

/**
 * Reverts her commit in his checkout under her identity. `files` are the fix's files and its
 * test; `detachedHead` is how HEAD was when it went in, so the revert lands where the card says.
 */
export async function undoFix(
  commit: string,
  files: readonly string[],
  env: Pick<CodeFixEnv, "checkoutRoot">,
  detachedHead: boolean,
): Promise<UndoResult> {
  const root = env.checkoutRoot;
  const herPath = (p: string): boolean => isSrcFile(p) || TEST_PATH.test(p);
  if (!isCommitId(commit) || files.length === 0 || !files.every(herPath)) {
    return refused(UNDO_BAD_RECORD);
  }
  try {
    if (((await headBranch(root)) === null) !== detachedHead) {
      return refused(detachedHead ? UNDO_NOW_ON_BRANCH : UNDO_NOW_DETACHED);
    }
    if (await gitBusy(root)) return refused(GIT_BUSY);
    const dirty = await dirtyTracked(root, files);
    if (dirty.length > 0) return refused(uncommitted(dirty));
    const ancestor = await runGit(["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root });
    if (ancestor.code !== 0) return refused(UNDO_NOT_IN_HISTORY);
    if (!(await isHers(root, commit))) return refused(UNDO_NOT_HERS);
    // An Undo whose cf-undone write was lost already reverted it; a second revert would be empty.
    const earlier = await ownRevert(root, commit, files);
    if (earlier !== null) return { kind: "undone", commit: earlier };
    const reverted = await runGit([...IDENTITY_FLAGS, "revert", "--no-edit", commit], {
      cwd: root,
      env: identityEnv(),
    });
    if (reverted.code !== 0) {
      // Git was busy with nothing before, so a revert under way now is this one.
      const begun = await runGit(["rev-parse", "-q", "--verify", "REVERT_HEAD"], { cwd: root });
      if (begun.code === 0) await runGit(["revert", "--abort"], { cwd: root });
      return refused(`${UNDO_FAILED}${excerpt(reverted.stderr || reverted.stdout, root)}`);
    }
    return { kind: "undone", commit: await headCommit(root) };
  } catch (error) {
    return refused(`${OWN_ERROR}${excerpt(messageOf(error), root)}`);
  }
}
