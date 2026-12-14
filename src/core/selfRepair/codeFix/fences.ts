/**
 * The hard limits on what her own-code fixes may touch, checked in code before any edit is
 * applied. They guard her owner's standing rules (no voice cloning, model encryption) and every
 * safety gate (locks, approvals, outside-text taint, who may talk to her, signatures).
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { declarationText, type TsApi } from "./tsParser.ts";

export type Edit = { path: string; search: string; replace: string };

export const FENCES: {
  readonly paths: readonly string[];
  readonly declarations: readonly { path: string; name: string }[];
  readonly markers: readonly string[];
  readonly guardedWords: readonly string[];
} = {
  paths: [
    // His standing rules: no voice cloning, and the model stays encrypted.
    "src/core/voiceCloneStudio.ts",
    "src/core/voice/voiceStudioPack.ts",
    "src/core/modelKey.ts",
    "src/core/modelBundle.ts",
    "src/main/modelFiles.ts",
    "src/core/keyRecovery.ts",
    "src/core/encryptedStore.ts",
    "src/core/sealed*.ts",
    // Self-repair and its sandbox.
    "src/core/selfRepair/**",
    "src/core/missionWorktree.ts",
    "src/core/isolatedWorkspace.ts",
    "src/core/microSandbox.ts",
    "src/core/rlmPythonRepl.ts",
    "src/daemon/selfRepairSubsystem.ts",
    // Permissions and approval.
    "src/core/permissions.ts",
    "src/core/agentTools.ts",
    "src/core/riskRules/**",
    "src/core/missions.ts",
    "src/core/missionInbox.ts",
    "src/core/missionLease.ts",
    "src/core/station*.ts",
    "src/shared/missionInbox.ts",
    // What she says is true.
    "src/core/claims.ts",
    "src/core/followThrough.ts",
    "src/core/requestWords.ts",
    // Outside text stays tainted.
    "src/core/voice/selfEcho.ts",
    "src/core/contextPulseTaint.ts",
    // Who may talk to her.
    "src/daemon/ipcServer.ts",
    "src/daemon/windowsPipeOwner.ts",
    "src/core/localApiServer.ts",
    "src/core/listenerSecurity.ts",
    "src/core/listenerClientTokens.ts",
    "src/core/a2aTrustStore.ts",
    // Pack signatures and audits.
    "src/core/workshopPack.ts",
    "src/core/communityPublisherKeys.ts",
    "src/core/avatarStudioExport.ts",
    // Secrets, routing and keyring.
    "src/core/dataRoutingPolicy.ts",
    "src/core/gitRepoSafety.ts",
    "src/core/shell.ts",
    "src/core/credentialScrub.ts",
    "src/core/secrets.ts",
    "src/core/configSecrets.ts",
    "src/main/safeStorageKeyring.ts",
    "src/daemon/sealLegacyKeys.ts",
  ],
  declarations: [
    { path: "src/core/fastVoiceCommands.ts", name: "forbiddenWhileLocked" },
    { path: "src/core/fastVoiceCommands.ts", name: "isLockScreenRefusal" },
    { path: "src/core/brain.ts", name: "isQueuedTurn" },
    { path: "src/main/index.ts", name: "setHandsOff" },
    { path: "src/main/index.ts", name: "syncHandsOffConsumers" },
  ],
  markers: ["setReferenceClip"],
  guardedWords: [
    "handsOff",
    "screenLocked",
    "tainted",
    "readOutsideText",
    "outsideText",
    "contextPulseTaint",
    "audioTaint",
    "visualTaint",
    "vaultRagTaint",
    "ownTurnWords",
    "requestOwnWords",
    "vouched",
    "pcOnly",
    "pc_local_console",
    "isAuthorizedSender",
    "fromMissionControlWindow",
  ],
};

const SKIP_WORDS = [".skip(", ".only(", ".todo(", ".skipIf(", ".runIf(", ".fails("] as const;

const regexCache = new Map<string, RegExp>();

/** Whether `path` matches `glob`: `*` stands for any run without a slash, a trailing `/**` for anything below. */
export function matchesFence(path: string, glob: string): boolean {
  let re = regexCache.get(glob);
  if (re === undefined) {
    const deep = glob.endsWith("/**");
    const body = deep ? glob.slice(0, -3) : glob;
    const source = body
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&"))
      .join("[^/]*");
    re = new RegExp(`^${source}${deep ? "/.+" : ""}$`);
    regexCache.set(glob, re);
  }
  return re.test(path);
}

/** The text with the one occurrence of `edit.search` replaced; null unless it occurs exactly once. */
export function applyEdit(text: string, edit: Edit): string | null {
  if (edit.search === "") return null;
  const at = text.indexOf(edit.search);
  if (at === -1 || text.indexOf(edit.search, at + 1) !== -1) return null;
  return text.slice(0, at) + edit.replace + text.slice(at + edit.search.length);
}

function pathShapeProblem(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "is an absolute path";
  if (path.includes("\\")) return "has a backslash";
  if (path.includes("\0")) return "has a null character";
  if (!path.startsWith("src/")) return "is not under src/";
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return "has an empty, . or .. part";
  }
  return null;
}

/** Walks from the worktree down; every part must be a real directory and the last a real file. */
function symlinkProblem(worktree: string, path: string): string | null {
  const segments = path.split("/");
  let current = worktree;
  for (const [i, segment] of segments.entries()) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return "does not exist";
    }
    if (stat.isSymbolicLink()) return "goes through a symlink";
    const last = i === segments.length - 1;
    if (last && !stat.isFile()) return "is not a regular file";
    if (!last && !stat.isDirectory()) return "goes through something that is not a folder";
  }
  return null;
}

/** Line-level LCS: the lines of `a` outside the common run are removed, those of `b` are added. */
function lcsChanged(a: string, b: string, preferRemoval: boolean): string[] {
  const x = a.split("\n");
  const y = b.split("\n");
  const table: number[][] = Array.from({ length: x.length + 1 }, () =>
    new Array<number>(y.length + 1).fill(0),
  );
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      const down = table[i + 1]?.[j] ?? 0;
      const right = table[i]?.[j + 1] ?? 0;
      const diag = (table[i + 1]?.[j + 1] ?? 0) + 1;
      (table[i] as number[])[j] = x[i] === y[j] ? diag : Math.max(down, right);
    }
  }
  const changed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      i++;
      j++;
    } else if (
      j >= y.length ||
      (i < x.length &&
        (preferRemoval
          ? (table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)
          : (table[i + 1]?.[j] ?? 0) > (table[i]?.[j + 1] ?? 0)))
    ) {
      changed.push(x[i] as string);
      i++;
    } else {
      changed.push(y[j] as string);
      j++;
    }
  }
  return changed;
}

/**
 * The lines an edit removes or adds. Where two equally good alignments exist (a line that only
 * moved), both are tried and the lines either one changes are kept, so a moved line counts.
 */
function changedLines(a: string, b: string): string[] {
  return [...lcsChanged(a, b, true), ...lcsChanged(a, b, false)];
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const GUARDED = FENCES.guardedWords.map((word) => ({ word, re: new RegExp(`\\b${word}\\b`) }));

/**
 * Plain reasons why these edits may not be made; an empty list means they are allowed. Edits to
 * one file are tried in order on an in-memory copy, each against the text the earlier ones left.
 * `read` gives a file's text by its path under `src/`, or null when it cannot be read.
 */
export function checkEdits(
  edits: readonly Edit[],
  read: (path: string) => string | null,
  worktree: string,
  ts: TsApi,
): string[] {
  const reasons: string[] = [];
  const state = new Map<string, { original: string; current: string; ok: boolean }>();
  const refusedPaths = new Set<string>();

  for (const edit of edits) {
    const { path } = edit;
    const shape = pathShapeProblem(path);
    if (shape !== null) {
      reasons.push(`The path ${path} ${shape}, so I will not edit it.`);
      continue;
    }
    let entry = state.get(path);
    if (entry === undefined && !refusedPaths.has(path)) {
      const link = symlinkProblem(worktree, path);
      if (link !== null) {
        reasons.push(`The path ${path} ${link}, so I will not edit it.`);
        refusedPaths.add(path);
        continue;
      }
      const lower = path.toLowerCase();
      if (FENCES.paths.some((glob) => matchesFence(lower, glob.toLowerCase()))) {
        reasons.push(`${path} is one of the files I may never change.`);
        refusedPaths.add(path);
        continue;
      }
      const text = read(path);
      if (text === null) {
        reasons.push(`I could not read ${path}.`);
        refusedPaths.add(path);
        continue;
      }
      const marker = FENCES.markers.find((m) => text.includes(m));
      if (marker !== undefined) {
        reasons.push(`${path} mentions ${marker}, which is fenced, so I will not edit it.`);
        refusedPaths.add(path);
        continue;
      }
      entry = { original: text, current: text, ok: true };
      state.set(path, entry);
    }
    if (entry === undefined) continue; // this path was already refused once
    const next = applyEdit(entry.current, edit);
    if (next === null) {
      const times = edit.search === "" ? 0 : count(entry.current, edit.search);
      reasons.push(
        `In ${path} the text to replace ${times === 0 ? "is not there" : `occurs ${times} times`}, and it must occur exactly once.`,
      );
      entry.ok = false;
      continue;
    }
    for (const { word, re } of GUARDED) {
      if (changedLines(edit.search, edit.replace).some((line) => re.test(line))) {
        reasons.push(`An edit in ${path} removes or adds a line with ${word}, which is guarded.`);
      }
    }
    for (const skip of SKIP_WORDS) {
      if (count(edit.replace, skip) > count(edit.search, skip)) {
        reasons.push(`An edit in ${path} adds ${skip}, which would skip or weaken a test.`);
      }
    }
    entry.current = next;
  }

  for (const [path, entry] of state) {
    if (!entry.ok) continue;
    const marker = FENCES.markers.find((m) => entry.current.includes(m));
    if (marker !== undefined) {
      reasons.push(`The edits to ${path} would add ${marker}, which is fenced.`);
    }
    for (const { path: fencedPath, name } of FENCES.declarations) {
      if (fencedPath !== path) continue;
      if (declarationText(ts, entry.original, name) !== declarationText(ts, entry.current, name)) {
        reasons.push(`The edits to ${path} would change ${name}, which is fenced.`);
      }
    }
  }
  return reasons;
}
