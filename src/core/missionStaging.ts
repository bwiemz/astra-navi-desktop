import { execFile } from "node:child_process";
import { relative } from "node:path";
import { withGitSafetySettings } from "./gitRepoSafety.ts";
import { sha256Text } from "./missionDiff.ts";
import type { MissionFiles, PlannedChange } from "./missionEditPlan.ts";
import type { BuildFixCowProposal, ConfinedBuildFixWorkerResult, MissionSubWorkerPool } from "./missionSubWorkers.ts";
import { noHooksFolder } from "./worktreeGit.ts";

/**
 * Mission edits in a git project (`src/core/missionStaging.ts`).
 *
 * They are staged as a diff that the person applies. Git makes that diff from the last commit, so
 * it only fits a file that still is as committed. For other files, and where no sandbox exists to
 * stage in, an edit whose exact diff was already approved is written directly.
 */

/** Files git acts on by itself. A mission never edits them inside a git project. */
const GIT_CONTROL_SEGMENT_RE = /(?:^|\/)(?:\.git|\.gitmodules|\.gitattributes|\.githooks|\.husky)(?:\/|$)/i;

/** The committed bytes of a file, or null when the last commit has no such file. */
function committedText(root: string, relativePath: string): Promise<string | null> {
  return new Promise((done) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${noHooksFolder(process.platform, process.execPath)}`, "cat-file", "blob", `HEAD:./${relativePath}`],
      { cwd: root, env: withGitSafetySettings(process.env), timeout: 15_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout) => done(err ? null : stdout),
    );
  });
}

export type StagingCheck = { readonly kind: "stage" } | { readonly kind: "write_directly" | "refuse"; readonly reason: string };

/** Whether a diff made from the last commit would fit the files as they are now. */
export async function checkStaging(root: string, realRoot: string, changes: readonly PlannedChange[], files: MissionFiles): Promise<StagingCheck> {
  const names = changes.map((c) => ({ change: c, inside: relative(realRoot, files.identify(c.relativePath)).replaceAll("\\", "/") }));
  for (const { change, inside } of names) {
    if (GIT_CONTROL_SEGMENT_RE.test(change.relativePath) || GIT_CONTROL_SEGMENT_RE.test(inside)) {
      return { kind: "refuse", reason: `"${change.relativePath}" tells git what to run or how to treat files, so a mission does not change it.` };
    }
    if (inside.toLowerCase() !== change.relativePath.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase()) {
      return { kind: "refuse", reason: `"${change.relativePath}" is a link to "${inside}". Name the file itself.` };
    }
  }
  for (const { change, inside } of names) {
    if ((await committedText(root, inside)) !== change.beforeText) {
      return { kind: "write_directly", reason: `"${change.relativePath}" has changes that are not committed yet` };
    }
  }
  return { kind: "stage" };
}

/** True when staging failed only because this computer has no sandbox for it. */
export function isSandboxMissing(error: string | undefined): boolean {
  return /\bsandbox(?:ing)?\b.*\bunavailable\b|\bbwrap binary is required\b/i.test(error ?? "");
}

/**
 * True when an edit-only proposal is not what should be applied: the sandbox did not work here, or
 * git left files out because they are ignored.
 */
export function isUnusableProposal(result: ConfinedBuildFixWorkerResult, changes: readonly PlannedChange[]): boolean {
  const proposal = result.proposal;
  if (!proposal) return isSandboxMissing(result.error);
  if (proposal.status !== "pending_review") return false;
  const staged = new Set(proposal.changedFiles.map((f) => f.toLowerCase()));
  return !proposal.testReceipt.passed || proposal.truncated || changes.some((c) => !staged.has(c.relativePath.replace(/^\.\//, "").toLowerCase()));
}

/** Kept with the expected result of a staged edit, to find out later what became of it. */
export function stagedRecord(proposal: BuildFixCowProposal, change: PlannedChange): Record<string, unknown> {
  return { stagedProposalId: proposal.proposalId, afterSha256WithoutCr: withoutCrSha(change.afterText) };
}

/** Git may write its own line endings when it applies a diff (core.autocrlf). */
const withoutCrSha = (text: string): string => sha256Text(text.replaceAll("\r\n", "\n"));

/** "edited_since": applied, and the file was changed again after that. */
export type StagedChangeState = "applied" | "edited_since" | "waiting" | "discarded" | "lost" | "different";

/** What became of a staged change, judged by the file first and the proposal second. */
export function stagedChangeState(
  pool: MissionSubWorkerPool | null,
  record: Readonly<Record<string, unknown>>,
  expected: { readonly beforeSha256: string | null; readonly afterSha256: string },
  now: string | null,
): StagedChangeState {
  if (now !== null && sha256Text(now) === expected.afterSha256) return "applied";
  const id = typeof record["stagedProposalId"] === "string" ? record["stagedProposalId"] : "";
  const proposal = pool?.getCowRegistry().getProposal(id) ?? null;
  if (proposal?.status === "applied") {
    return now !== null && withoutCrSha(now) === record["afterSha256WithoutCr"] ? "applied" : "edited_since";
  }
  if (proposal?.status === "pending_review") return "waiting";
  if (proposal) return "discarded";
  // Staged changes do not outlive the daemon. An untouched file means it was never applied.
  return (now === null ? null : sha256Text(now)) === expected.beforeSha256 ? "lost" : "different";
}
