/**
 * Anchors a mark to where it really lives (a file and lines in a git repo, or a line in the Unreal
 * project's Saved/Logs) and re-checks that before a turn (these-two spec §3 and §4). Read-only:
 * nothing is written and nothing is logged, since the text and paths are his.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readGitBranch } from "../gitBranch";
import type { gitFileUncommitted, gitGrepFixed, gitHead, gitRepoRoot } from "../gitReadOnly";
import type { FileAnchor, LogAnchor, Mark, StaleReason } from "./types";
import { findLogLine, parseUnrealLogLine, type readLogLine } from "./unrealLogLine";

export interface AnchorDeps {
  /** IDE folders, the active Unreal project dir and approved build-watch roots; deduped, first 3. */
  repos(): Promise<string[]>;
  unrealProject(): { projectName: string; projectDir: string; logsDir: string } | null;
  /** "main" or "detached:<sha>". */
  readBranch(dir: string): Promise<string | null>;
  readFile(path: string): Promise<string>;
  /** One line of a log, streamed with no size cap. */
  readLogLine: typeof readLogLine;
  git: {
    root: typeof gitRepoRoot;
    head: typeof gitHead;
    grep: typeof gitGrepFixed;
    uncommitted: typeof gitFileUncommitted;
  };
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MIN_NEEDLE_CHARS = 12;
const MAX_REPOS = 3;
const MOVE_WINDOW = 200;

/** A file read that refuses anything over 5 MB (stat first, so a huge file is never loaded). */
export async function readFileCapped(file: string): Promise<string> {
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("not anchorable");
  return readFile(file, "utf8");
}

/** "main" or "detached:<sha>" for the repository holding `dir`, or null. */
export async function readBranchString(dir: string): Promise<string | null> {
  const info = await readGitBranch(dir);
  if (info === null) return null;
  return "branch" in info ? info.branch : `detached:${info.detached}`;
}

function normaliseLine(line: string): string {
  return line.replace(/\r/g, "").replace(/ +$/, "");
}

/** sha256 of the lines with \r and trailing spaces removed, joined by "\n". */
export function linesHash(lines: readonly string[]): string {
  return createHash("sha256").update(lines.map(normaliseLine).join("\n")).digest("hex");
}

function splitLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function parseUnifiedDiffSelection(text: string): {
  file: string | null;
  newStart: number | null;
  added: string[];
  removed: string[];
  context: string[];
} {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const headed = lines.some((l) => l.startsWith("@@") || l.startsWith("+++ "));
  const marked =
    lines.length > 0 &&
    lines.every((l) => l.trim() === "" || l.startsWith("+") || l.startsWith("-"));
  if (!headed && !marked)
    return { file: null, newStart: null, added: [], removed: [], context: lines };
  let file: string | null = null;
  let newStart: number | null = null;
  let inHunk = false;
  const added: string[] = [];
  const removed: string[] = [];
  const context: string[] = [];
  for (const line of lines) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).trim().split("\t")[0] ?? "";
      file = name === "/dev/null" || name === "" ? null : name.replace(/^[ab]\//, "");
      continue;
    }
    if (line.startsWith("--- ") && !inHunk) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHunk = true;
      if (newStart === null) newStart = Number.parseInt(hunk[1] ?? "", 10);
      continue;
    }
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
    else if (line.startsWith(" ")) context.push(line.slice(1));
    else if (line.trim() !== "") context.push(line);
  }
  return { file, newStart, added, removed, context };
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

async function tryRead(deps: AnchorDeps, file: string): Promise<string[] | null> {
  try {
    return splitLines(await deps.readFile(file));
  } catch {
    return null;
  }
}

function windowAt(lines: readonly string[], start: number, count: number): string[] | null {
  if (start < 1 || count < 1 || start - 1 + count > lines.length) return null;
  return lines.slice(start - 1, start - 1 + count);
}

async function revision(
  deps: AnchorDeps,
  repoRoot: string | null,
  relFile: string,
  dir: string,
): Promise<Pick<FileAnchor, "branch" | "commit" | "uncommitted">> {
  const branch = await deps.readBranch(dir).catch(() => null);
  if (repoRoot === null) return { branch, commit: null, uncommitted: false };
  const commit = await deps.git.head(repoRoot);
  const uncommitted = await deps.git.uncommitted(repoRoot, relFile);
  return { branch, commit, uncommitted };
}

async function repoRoots(deps: AnchorDeps): Promise<string[]> {
  const roots: string[] = [];
  for (const dir of (await deps.repos()).slice(0, MAX_REPOS)) {
    const r = await deps.git.root(dir);
    if (r !== null && !roots.includes(r)) roots.push(r);
  }
  return roots;
}

async function fileAnchorAt(
  deps: AnchorDeps,
  repoRoot: string | null,
  relFile: string,
  absFile: string,
  startLine: number,
  selection: readonly string[],
  extra: { unsaved: boolean | null; documentVersion: number | null },
): Promise<FileAnchor | null> {
  const fileLines = await tryRead(deps, absFile);
  if (fileLines === null) return null;
  const hashed = windowAt(fileLines, startLine, selection.length);
  if (hashed === null) return null;
  const rev = await revision(deps, repoRoot, relFile, path.dirname(absFile));
  return {
    kind: "file",
    path: absFile,
    shownPath: toPosix(repoRoot === null ? path.basename(absFile) : relFile),
    startLine,
    endLine: startLine + selection.length - 1,
    linesHash: linesHash(hashed),
    ...rev,
    unsaved: extra.unsaved,
    documentVersion: extra.documentVersion,
    side: "new",
  };
}

function longestIndex(lines: readonly string[]): number {
  let best = -1;
  let bestLen = MIN_NEEDLE_CHARS - 1;
  lines.forEach((l, i) => {
    const len = l.trim().length;
    if (len > bestLen) {
      best = i;
      bestLen = len;
    }
  });
  return best;
}

export async function anchorCode(
  text: string,
  deps: AnchorDeps,
  hint?: {
    file: string;
    startLine: number;
    endLine: number;
    documentVersion: number | null;
    unsaved: boolean | null;
  },
): Promise<FileAnchor | null> {
  if (hint) return anchorFromHint(text, deps, hint);
  const diff = parseUnifiedDiffSelection(text);
  const newSide = diff.added.length + diff.context.length > 0;
  const roots = await repoRoots(deps);
  if (roots.length === 0) return null;

  if (newSide) {
    const selection = mergeNewSide(text, diff);
    if (diff.file !== null && diff.newStart !== null) {
      for (const r of roots) {
        const abs = path.join(r, diff.file);
        const a = await fileAnchorAt(deps, r, diff.file, abs, diff.newStart, selection, {
          unsaved: null,
          documentVersion: null,
        });
        if (a) return a;
      }
      return null;
    }
    return anchorByGrep(deps, roots, selection);
  }
  if (diff.removed.length > 0) return anchorRemoved(deps, roots, diff.file, diff.removed);
  return null;
}

/** The new-side lines in their original order: context and added, without the removed ones. */
function mergeNewSide(text: string, diff: ReturnType<typeof parseUnifiedDiffSelection>): string[] {
  if (diff.file === null && diff.newStart === null && diff.removed.length === 0) {
    return diff.context;
  }
  const out: string[] = [];
  let inHunk = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("+++ ") || (line.startsWith("--- ") && !inHunk)) continue;
    if (line.startsWith("-")) continue;
    if (line.startsWith("+") || line.startsWith(" ")) out.push(line.slice(1));
    else if (line.trim() !== "") out.push(line);
  }
  return out;
}

async function anchorFromHint(
  text: string,
  deps: AnchorDeps,
  hint: {
    file: string;
    startLine: number;
    endLine: number;
    documentVersion: number | null;
    unsaved: boolean | null;
  },
): Promise<FileAnchor | null> {
  if (hint.startLine < 1 || hint.endLine < hint.startLine) return null;
  const dir = path.dirname(hint.file);
  const repoRoot = await deps.git.root(dir);
  const rel = repoRoot === null ? path.basename(hint.file) : path.relative(repoRoot, hint.file);
  const count = hint.endLine - hint.startLine + 1;
  const fileLines = await tryRead(deps, hint.file);
  const fromFile = fileLines === null ? null : windowAt(fileLines, hint.startLine, count);
  // An unsaved buffer differs from the file on purpose: hash what he sees, not what is on disk.
  const textLines = splitLines(text);
  const hashed = hint.unsaved === true || fromFile === null ? textLines : fromFile;
  if (hashed.length === 0) return null;
  const rev = await revision(deps, repoRoot, rel, dir);
  return {
    kind: "file",
    path: hint.file,
    shownPath: toPosix(rel),
    startLine: hint.startLine,
    endLine: hint.endLine,
    linesHash: linesHash(hashed),
    ...rev,
    unsaved: hint.unsaved,
    documentVersion: hint.documentVersion,
    side: "new",
  };
}

async function anchorByGrep(
  deps: AnchorDeps,
  roots: readonly string[],
  selection: readonly string[],
): Promise<FileAnchor | null> {
  const idx = longestIndex(selection);
  if (idx < 0) return null;
  const needle = (selection[idx] ?? "").trim();
  const candidates: { root: string; file: string; start: number }[] = [];
  for (const r of roots) {
    for (const hit of await deps.git.grep(r, needle)) {
      candidates.push({ root: r, file: hit.file, start: hit.line - idx });
    }
  }
  if (candidates.length === 0) return null;
  const wanted = linesHash(selection);
  const confirmed: typeof candidates = [];
  for (const c of candidates) {
    const lines = await tryRead(deps, path.join(c.root, c.file));
    const win = lines === null ? null : windowAt(lines, c.start, selection.length);
    if (win !== null && linesHash(win) === wanted) confirmed.push(c);
  }
  // One hit is taken as it stands; several must be settled by the whole selection.
  const [only] = candidates;
  const picked =
    candidates.length === 1 && only ? only : confirmed.length === 1 ? confirmed[0] : null;
  if (!picked) return null;
  const start = Math.max(1, picked.start);
  return fileAnchorAt(
    deps,
    picked.root,
    picked.file,
    path.join(picked.root, picked.file),
    start,
    selection,
    {
      unsaved: null,
      documentVersion: null,
    },
  );
}

async function anchorRemoved(
  deps: AnchorDeps,
  roots: readonly string[],
  file: string | null,
  removed: readonly string[],
): Promise<FileAnchor | null> {
  const idx = longestIndex(removed);
  if (idx < 0) return null;
  const needle = (removed[idx] ?? "").trim();
  const hits: { root: string; file: string; line: number }[] = [];
  for (const r of roots) {
    for (const h of await deps.git.grep(r, needle, { rev: "HEAD" })) {
      if (file === null || h.file === file) hits.push({ root: r, file: h.file, line: h.line });
    }
  }
  // HEAD's text cannot be read through deps.readFile, so only an unambiguous hit is taken.
  const [hit] = hits;
  if (hits.length !== 1 || !hit) return null;
  const start = Math.max(1, hit.line - idx);
  const abs = path.join(hit.root, hit.file);
  const rev = await revision(deps, hit.root, hit.file, path.dirname(abs));
  return {
    kind: "file",
    path: abs,
    shownPath: toPosix(hit.file),
    startLine: start,
    endLine: start + removed.length - 1,
    linesHash: linesHash(removed),
    ...rev,
    unsaved: null,
    documentVersion: null,
    side: "removed",
  };
}

function logFields(line: string): Pick<LogAnchor, "loggedAt" | "frame" | "category" | "verbosity"> {
  const p = parseUnrealLogLine(line.trim());
  const v = p?.verbosity ?? null;
  return {
    loggedAt: p?.loggedAt ?? null,
    frame: p?.frame ?? null,
    category: p?.category ?? null,
    verbosity: v === "Verbose" ? null : v,
  };
}

export async function anchorLog(
  text: string,
  deps: AnchorDeps,
  hint?: { file: string; line: number },
): Promise<LogAnchor | null> {
  const first = splitLines(text).find((l) => l.trim() !== "") ?? "";
  if (hint) {
    if (hint.line < 1) return null;
    const own = await deps.readLogLine(hint.file, hint.line);
    if (own === null) return null;
    return {
      kind: "log",
      path: hint.file,
      shownName: path.basename(hint.file),
      line: hint.line,
      lineHash: linesHash([own]),
      ...logFields(own),
    };
  }
  const project = deps.unrealProject();
  if (project === null) return null;
  const hit = await findLogLine(project.logsDir, project.projectName, first);
  return hit ? anchorFromHit(deps, hit.path, hit.line) : null;
}

async function anchorFromHit(
  deps: AnchorDeps,
  file: string,
  line: number,
): Promise<LogAnchor | null> {
  const own = await deps.readLogLine(file, line);
  if (own === null) return null;
  return {
    kind: "log",
    path: file,
    shownName: path.basename(file),
    line,
    lineHash: linesHash([own]),
    ...logFields(own),
  };
}

function findMoved(lines: readonly string[], anchor: FileAnchor): number | null {
  const count = anchor.endLine - anchor.startLine + 1;
  for (let d = 1; d <= MOVE_WINDOW; d++) {
    for (const start of [anchor.startLine - d, anchor.startLine + d]) {
      const win = windowAt(lines, start, count);
      if (win !== null && linesHash(win) === anchor.linesHash) return start;
    }
  }
  return null;
}

async function recheckFile(anchor: FileAnchor, deps: AnchorDeps): Promise<StaleReason | null> {
  if (anchor.branch !== null) {
    const now = await deps.readBranch(path.dirname(anchor.path)).catch(() => null);
    if (now !== null && now !== anchor.branch) return { branch: { was: anchor.branch, now } };
  }
  // A removed-side anchor lives in HEAD, which the working tree does not show.
  if (anchor.side === "removed") return null;
  const lines = await tryRead(deps, anchor.path);
  if (lines === null) return { gone: true };
  const here = windowAt(lines, anchor.startLine, anchor.endLine - anchor.startLine + 1);
  if (here !== null && linesHash(here) === anchor.linesHash) return null;
  const to = findMoved(lines, anchor);
  return to === null ? { gone: true } : { moved: { from: anchor.startLine, to } };
}

async function recheckLog(
  mark: Mark,
  anchor: LogAnchor,
  deps: AnchorDeps,
): Promise<{ stale: StaleReason | null; followed?: LogAnchor }> {
  const own = await deps.readLogLine(anchor.path, anchor.line);
  if (own !== null && linesHash([own]) === anchor.lineHash) return { stale: null };
  const project = deps.unrealProject();
  if (project === null) return { stale: { gone: true } };
  const first = splitLines(mark.text).find((l) => l.trim() !== "") ?? "";
  const hit = await findLogLine(project.logsDir, project.projectName, first);
  const followed = hit ? await anchorFromHit(deps, hit.path, hit.line) : null;
  return followed ? { stale: null, followed } : { stale: { gone: true } };
}

export async function recheck(
  mark: Mark,
  deps: AnchorDeps,
): Promise<{ stale: StaleReason | null; followed?: LogAnchor }> {
  const anchor = mark.anchor;
  if (anchor === null) return { stale: null };
  if (anchor.kind === "log") return recheckLog(mark, anchor, deps);
  return { stale: await recheckFile(anchor, deps) };
}
