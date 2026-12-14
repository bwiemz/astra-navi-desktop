/**
 * The hard limits on what her own-code fixes may touch, checked in code before any edit is
 * applied. They guard her owner's standing rules (no voice cloning, model encryption) and every
 * safety gate (locks, approvals, outside-text taint, who may talk to her, signatures).
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { declarationText, enclosingCodeSpan, type TsApi } from "./tsParser.ts";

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
    "src/core/cryptoPrimitives.ts",
    "src/core/pluginSigning.ts",
    "src/core/pluginWasmMeta.ts",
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
    "isScreenLocked",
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
  if (segments.some((s) => !/^[A-Za-z0-9._-]+$/.test(s) || s.endsWith("."))) {
    return "has a part with a character or ending I do not accept";
  }
  return null;
}

/** Walks from the worktree down; every part must be a real directory and the last a real file. */
function symlinkProblem(worktree: string, path: string): string | null {
  const segments = path.split("/");
  let current = worktree;
  for (const [i, segment] of segments.entries()) {
    let listing: string[];
    try {
      listing = readdirSync(current);
    } catch {
      return "does not exist";
    }
    // Exact spelling only: a different case or an 8.3 name could reach a fenced file.
    if (!listing.includes(segment)) return "does not exist, or is not spelled exactly as on disk";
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

/** Above this many LCS cells the middle is not diffed; every line of it counts as changed. */
const MAX_LCS_CELLS = 1_000_000;

function lcsChanged(x: string[], y: string[], preferRemoval: boolean): string[] {
  const table: Uint32Array[] = Array.from(
    { length: x.length + 1 },
    () => new Uint32Array(y.length + 1),
  );
  const at = (i: number, j: number): number => table[i]?.[j] ?? 0;
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      (table[i] as Uint32Array)[j] =
        x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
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
      (i < x.length && (preferRemoval ? at(i + 1, j) >= at(i, j + 1) : at(i + 1, j) > at(i, j + 1)))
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
 * The lines `a` loses and `b` gains. Common leading and trailing lines are trimmed first. Where
 * two equally good alignments exist (a line that only moved), both are tried and the lines either
 * one changes are kept, so a moved line counts. A middle too big to diff is all changed.
 */
function changedLines(a: string, b: string): string[] {
  const x = a.split("\n");
  const y = b.split("\n");
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (
    tail < x.length - head &&
    tail < y.length - head &&
    x[x.length - 1 - tail] === y[y.length - 1 - tail]
  ) {
    tail++;
  }
  const midX = x.slice(head, x.length - tail);
  const midY = y.slice(head, y.length - tail);
  if ((midX.length + 1) * (midY.length + 1) > MAX_LCS_CELLS) return [...midX, ...midY];
  return [...lcsChanged(midX, midY, true), ...lcsChanged(midX, midY, false)];
}

/** `\\u0061` and `\\u{61}` spelled out, so an escaped identifier cannot dodge a word match. */
function decodeEscapes(text: string): string {
  return text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (whole, braced, plain) => {
    const code = Number.parseInt((braced ?? plain) as string, 16);
    return code > 0x10ffff ? whole : String.fromCodePoint(code);
  });
}

function guardedWordIn(text: string): string | null {
  const decoded = decodeEscapes(text);
  return GUARDED.find(({ re }) => re.test(decoded))?.word ?? null;
}

function lineNumberAt(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

// The fenced declarations' names are guarded in every file too, so their callers cannot be gutted.
const GUARDED = [...FENCES.guardedWords, ...FENCES.declarations.map((d) => d.name)].map((word) => ({
  word,
  re: new RegExp(`\\b${word}\\b`),
}));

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
  const skipFlagged = new Set<string>();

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
      if (FENCES.paths.some((glob) => matchesFence(path, glob))) {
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
    // Widen to whole lines of the file, so a search that starts or ends mid-line cannot hide one.
    const at = entry.current.indexOf(edit.search);
    const lineStart = at === 0 ? 0 : entry.current.lastIndexOf("\n", at - 1) + 1;
    const lineEndFound = entry.current.indexOf("\n", at + edit.search.length);
    const lineEnd = lineEndFound === -1 ? entry.current.length : lineEndFound;
    const changed = changedLines(
      entry.current.slice(lineStart, lineEnd),
      next.slice(lineStart, lineEnd + (next.length - entry.current.length)),
    );
    const reasonsBefore = reasons.length;
    for (const { word, re } of GUARDED) {
      if (changed.some((line) => re.test(decodeEscapes(line)))) {
        reasons.push(`An edit in ${path} removes or adds a line with ${word}, which is guarded.`);
      }
    }
    if (reasons.length === reasonsBefore) {
      // R10: an edit beside a guard in the same function can switch the guard off.
      const afterEnd = lineEnd + (next.length - entry.current.length);
      const spans = [
        enclosingCodeSpan(
          ts,
          entry.current,
          lineNumberAt(entry.current, lineStart),
          lineNumberAt(entry.current, Math.max(lineStart, lineEnd - 1)),
        ),
        enclosingCodeSpan(
          ts,
          next,
          lineNumberAt(next, lineStart),
          lineNumberAt(next, Math.max(lineStart, afterEnd - 1)),
        ),
      ];
      for (const span of spans) {
        const word = span === null ? null : guardedWordIn(span.text);
        if (word !== null) {
          reasons.push(
            `${path}: the change is inside code that checks ${word}, which her fixes may not touch.`,
          );
          break;
        }
      }
    }
    for (const skip of SKIP_WORDS) {
      if (count(edit.replace, skip) > count(edit.search, skip)) {
        reasons.push(`An edit in ${path} adds ${skip}, which would skip or weaken a test.`);
        skipFlagged.add(`${path}|${skip}`);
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
    for (const skip of SKIP_WORDS) {
      if (
        !skipFlagged.has(`${path}|${skip}`) &&
        count(entry.current, skip) > count(entry.original, skip)
      ) {
        reasons.push(`The edits to ${path} would add ${skip}, which would skip or weaken a test.`);
      }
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
