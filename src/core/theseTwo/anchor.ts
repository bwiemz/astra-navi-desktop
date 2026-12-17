/**
 * Anchors a mark to where it really lives (a file and lines in a git repo, or a line in the Unreal
 * project's Saved/Logs) and re-checks that before a turn (these-two spec §3 and §4). Read-only:
 * nothing is written and nothing is logged, since the text and paths are his.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readGitBranch } from "../gitBranch.ts";
import type {
  gitFileUncommitted,
  gitGrepFixed,
  gitHead,
  gitRepoRoot,
  gitShowHead,
} from "../gitReadOnly.ts";
import type { FileAnchor, LogAnchor, Mark, StaleReason } from "./types.ts";
import {
  describeLogLine,
  findHashedLogLine,
  findLogLine,
  parseUnrealLogLine,
  type readLogLine,
} from "./unrealLogLine.ts";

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
    showHead: typeof gitShowHead;
  };
  /**
   * A file or folder he excluded: never listed, read or taken as a mark's place (M3). The wiring
   * passes its exclusion check; left out, nothing is excluded.
   */
  excluded?(file: string): boolean;
}

function off(deps: AnchorDeps, file: string): boolean {
  return deps.excluded?.(file) === true;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MIN_NEEDLE_CHARS = 12;
const MAX_REPOS = 3;
const MOVE_WINDOW = 200;
/** A grep that returns this many hits may have been cut short, so it is ambiguous. */
const GREP_CAP = 200;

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
  return line.replace(/\r/g, "").replace(/(?<! ) +$/, "");
}

/** sha256 of the lines with \r and trailing spaces removed, joined by "\n". */
export function linesHash(lines: readonly string[]): string {
  return createHash("sha256").update(lines.map(normaliseLine).join("\n")).digest("hex");
}

/**
 * A line as a selection is compared with a window: every run of whitespace counts as one space and
 * the ends are trimmed. A terminal shows a tab as spaces and drops a trailing tab (R52).
 */
function spaced(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

/** How a line is read for a comparison: `spaced`, or as written (`normaliseLine`). */
type LineForm = (line: string) => string;

/** The window holds the selection line for line, whitespace aside unless `form` says otherwise. */
function sameLines(
  win: readonly string[],
  sel: readonly string[],
  form: LineForm = spaced,
): boolean {
  return win.length === sel.length && win.every((l, i) => form(l) === form(sel[i] ?? ""));
}

/**
 * The one window that matched; among several whitespace twins (one block at two indent depths),
 * the one that also matches as written, when exactly one does. Otherwise none.
 */
function pickOne<T extends { asWritten: boolean }>(confirmed: readonly T[]): T | undefined {
  if (confirmed.length === 1) return confirmed[0];
  const asWritten = confirmed.filter((c) => c.asWritten);
  return asWritten.length === 1 ? asWritten[0] : undefined;
}

function splitLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface ParsedDiff {
  isDiff: boolean;
  /** True when the text carries `@@` or `+++` headers. */
  headed: boolean;
  file: string | null;
  newStart: number | null;
  added: string[];
  removed: string[];
  context: string[];
  /** Context and added lines in the order they appear, markers stripped. */
  newSide: string[];
}

const PREAMBLE =
  /^(diff --git |index |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/;
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseDiff(text: string): ParsedDiff {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const out: ParsedDiff = {
    isDiff: false,
    headed: false,
    file: null,
    newStart: null,
    added: [],
    removed: [],
    context: [],
    newSide: [],
  };
  const headed = lines.some((l) => HUNK.test(l) || l.startsWith("+++ "));
  const marked =
    lines.length > 0 &&
    lines.every((l) => l === "" || l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) &&
    lines.some((l) => l.startsWith("+") || l.startsWith("-"));
  if (!headed && !marked) {
    out.context = lines;
    out.newSide = lines;
    return out;
  }
  out.isDiff = true;
  out.headed = headed;
  let inHunk = false;
  for (const line of lines) {
    if (!inHunk) {
      if (line.startsWith("+++ ")) {
        if (out.file === null) {
          const name = line.slice(4).trim().split("\t")[0] ?? "";
          out.file = name === "/dev/null" || name === "" ? null : name.replace(/^[ab]\//, "");
        }
        continue;
      }
      if (line.startsWith("--- ") && headed) continue;
      if (PREAMBLE.test(line)) continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      if (inHunk) break; // only the first hunk of the first file is anchored
      inHunk = true;
      out.newStart = Number.parseInt(hunk[1] ?? "", 10);
      continue;
    }
    if (inHunk && (line.startsWith("diff --git ") || line.startsWith("+++ "))) break;
    if (line.startsWith("\\ ")) continue;
    if (line.startsWith("+")) {
      out.added.push(line.slice(1));
      out.newSide.push(line.slice(1));
    } else if (line.startsWith("-")) {
      out.removed.push(line.slice(1));
    } else {
      const c = line.startsWith(" ") ? line.slice(1) : line;
      out.context.push(c);
      out.newSide.push(c);
    }
  }
  return out;
}

export function parseUnifiedDiffSelection(text: string): {
  file: string | null;
  newStart: number | null;
  added: string[];
  removed: string[];
  context: string[];
} {
  const { file, newStart, added, removed, context } = parseDiff(text);
  return { file, newStart, added, removed, context };
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function outside(rel: string): boolean {
  return rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * `abs` resolved through symlinks, as long as it stays inside `root` (also resolved). The relative
 * name is what the page may be shown. With `lexical`, `abs` must already sit under `root` as written.
 */
async function resolveInside(
  root: string,
  abs: string,
  lexical: boolean,
): Promise<{ abs: string; rel: string } | null> {
  if (lexical && outside(path.relative(root, abs))) return null;
  try {
    const realRoot = await realpath(root);
    const realAbs = await realpath(abs);
    const rel = path.relative(realRoot, realAbs);
    if (outside(rel)) return null;
    return { abs: realAbs, rel: toPosix(rel) };
  } catch {
    return null;
  }
}

async function tryRead(deps: AnchorDeps, file: string): Promise<string[] | null> {
  if (off(deps, file)) return null;
  try {
    return splitLines(await deps.readFile(file));
  } catch {
    return null;
  }
}

/** A tracked-or-not file inside a repo, read through the dep; null if it is outside or unreadable. */
async function readInside(
  deps: AnchorDeps,
  root: string,
  relFile: string,
  lexical = true,
): Promise<{ abs: string; rel: string; lines: string[] } | null> {
  const asNamed = path.join(root, relFile);
  if (off(deps, asNamed)) return null;
  const hit = await resolveInside(root, asNamed, lexical);
  if (hit === null) return null;
  const lines = await tryRead(deps, hit.abs);
  return lines === null ? null : { ...hit, lines };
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

async function newFileAnchor(
  deps: AnchorDeps,
  root: string,
  found: { abs: string; rel: string; lines: string[] },
  startLine: number,
  count: number,
): Promise<FileAnchor | null> {
  const win = windowAt(found.lines, startLine, count);
  if (win === null) return null;
  const rev = await revision(deps, root, found.rel, path.dirname(found.abs));
  return {
    kind: "file",
    path: found.abs,
    shownPath: found.rel,
    startLine,
    endLine: startLine + count - 1,
    linesHash: linesHash(win),
    ...rev,
    unsaved: null,
    documentVersion: null,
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

type CodeHint = {
  file: string;
  startLine: number;
  endLine: number;
  documentVersion: number | null;
  unsaved: boolean | null;
};

/** Never throws: any failure gives null. */
export async function anchorCode(
  text: string,
  deps: AnchorDeps,
  hint?: CodeHint,
): Promise<FileAnchor | null> {
  try {
    return hint ? await anchorFromHint(text, deps, hint) : await anchorSelection(text, deps);
  } catch {
    return null;
  }
}

async function anchorSelection(text: string, deps: AnchorDeps): Promise<FileAnchor | null> {
  const d = parseDiff(text);
  const roots = await repoRoots(deps);
  if (roots.length === 0) return null;
  const rawLines = text.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (!d.headed) return anchorHeaderless(deps, roots, rawLines);
  if (d.newSide.length > 0) {
    if (d.file !== null && d.newStart !== null) {
      for (const r of roots) {
        const found = await readInside(deps, r, d.file);
        const win = found && windowAt(found.lines, d.newStart, d.newSide.length);
        if (found && win && sameLines(win, d.newSide)) {
          return newFileAnchor(deps, r, found, d.newStart, d.newSide.length);
        }
      }
    }
    return anchorByGrep(deps, roots, d.newSide, "partial");
  }
  if (d.removed.length === 0) return null;
  return anchorRemoved(deps, roots, d.file, d.removed);
}

/**
 * A selection without a diff header, first success wins: (1) as plain text, tolerating a cut-off
 * first and last line; (2) when every line carries a diff marker, its new side must match a
 * working-tree window line for line; (3) with removed lines, its old side must match a HEAD window
 * line for line. Otherwise it stays unanchored. Every comparison sets whitespace aside (`spaced`);
 * the stored hash is always the file's own window.
 */
async function anchorHeaderless(
  deps: AnchorDeps,
  roots: readonly string[],
  rawLines: readonly string[],
): Promise<FileAnchor | null> {
  const plain = await anchorByGrep(deps, roots, rawLines, "partial");
  if (plain) return plain;
  if (!rawLines.every((l) => l.trim() === "" || /^[+\- ]/.test(l))) return null;
  const newSide: string[] = [];
  const oldSide: string[] = [];
  let removed = false;
  for (const l of rawLines) {
    const body = l.slice(1);
    if (l.startsWith("+")) newSide.push(body);
    else if (l.startsWith("-")) {
      oldSide.push(body);
      removed = true;
    } else {
      newSide.push(body);
      oldSide.push(body);
    }
  }
  const asNew = await anchorByGrep(deps, roots, newSide, "whole");
  if (asNew) return asNew;
  return removed ? anchorOldSideInHead(deps, roots, oldSide) : null;
}

async function anchorFromHint(
  text: string,
  deps: AnchorDeps,
  hint: CodeHint,
): Promise<FileAnchor | null> {
  if (hint.startLine < 1 || hint.endLine < hint.startLine || off(deps, hint.file)) return null;
  const dir = path.dirname(hint.file);
  const repoRoot = await deps.git.root(dir);
  let abs = hint.file;
  let rel = path.basename(hint.file);
  if (repoRoot !== null) {
    const inside = await resolveInside(repoRoot, hint.file, false);
    if (inside === null) return null;
    abs = inside.abs;
    rel = inside.rel;
  }
  const count = hint.endLine - hint.startLine + 1;
  const fileLines = await tryRead(deps, abs);
  const fromFile = fileLines === null ? null : windowAt(fileLines, hint.startLine, count);
  // An unsaved buffer differs from the file on purpose: hash what he sees, not what is on disk.
  const hashed = hint.unsaved === true || fromFile === null ? splitLines(text) : fromFile;
  if (hashed.length === 0) return null;
  const rev = await revision(deps, repoRoot, rel, path.dirname(abs));
  return {
    kind: "file",
    path: abs,
    shownPath: rel,
    startLine: hint.startLine,
    endLine: hint.endLine,
    linesHash: linesHash(hashed),
    ...rev,
    unsaved: hint.unsaved,
    documentVersion: hint.documentVersion,
    side: "new",
  };
}

/**
 * The selection against a file window, whitespace aside unless `form` says otherwise: whole lines
 * in the middle, a cut-off first and last line allowed.
 */
function partialMatches(
  win: readonly string[],
  sel: readonly string[],
  form: LineForm = spaced,
): boolean {
  const n = sel.length;
  return sel.every((raw, i) => {
    const f = form(win[i] ?? "");
    const x = form(raw);
    if (n === 1) return f.includes(x);
    if (i === 0) return f.endsWith(x);
    if (i === n - 1) return f.startsWith(x);
    return f === x;
  });
}

async function anchorByGrep(
  deps: AnchorDeps,
  roots: readonly string[],
  selection: readonly string[],
  /** "whole": every line of the window, whitespace aside. "partial": see partialMatches. */
  mode: "whole" | "partial",
): Promise<FileAnchor | null> {
  const idx = longestIndex(selection);
  if (idx < 0) return null;
  const needle = (selection[idx] ?? "").trim();
  const candidates: { root: string; file: string; start: number }[] = [];
  for (const r of roots) {
    const hits = await deps.git.grep(r, needle, { maxHits: GREP_CAP });
    // A list cut at the cap is incomplete, so the answer would be a guess.
    if (hits.length >= GREP_CAP) return null;
    for (const hit of hits) {
      // A hit in a place he excluded is no candidate: it is never read, and never makes another ambiguous.
      if (!off(deps, path.join(r, hit.file))) {
        candidates.push({ root: r, file: hit.file, start: hit.line - idx });
      }
    }
  }
  const confirmed: {
    c: (typeof candidates)[number];
    found: NonNullable<Awaited<ReturnType<typeof readInside>>>;
    asWritten: boolean;
  }[] = [];
  const matches = (win: readonly string[], form: LineForm): boolean =>
    mode === "whole" ? sameLines(win, selection, form) : partialMatches(win, selection, form);
  for (const c of candidates) {
    if (c.start < 1) continue;
    const found = await readInside(deps, c.root, c.file);
    const win = found && windowAt(found.lines, c.start, selection.length);
    if (!found || !win) continue;
    if (matches(win, spaced)) confirmed.push({ c, found, asWritten: matches(win, normaliseLine) });
  }
  const picked = pickOne(confirmed);
  if (!picked) return null;
  return newFileAnchor(deps, picked.c.root, picked.found, picked.c.start, selection.length);
}

/** `lines` are hashed: HEAD's own window when it was read, else the selection's removed lines. */
async function removedAnchor(
  deps: AnchorDeps,
  root: string,
  file: string,
  start: number,
  lines: readonly string[],
): Promise<FileAnchor | null> {
  const abs = path.join(root, file);
  if (outside(path.relative(root, abs))) return null;
  const rev = await revision(deps, root, file, path.dirname(abs));
  return {
    kind: "file",
    path: abs,
    shownPath: toPosix(file),
    startLine: start,
    endLine: start + lines.length - 1,
    linesHash: linesHash(lines),
    ...rev,
    unsaved: null,
    documentVersion: null,
    side: "removed",
  };
}

/**
 * The old side (context and removed lines) must be a whole window of a HEAD file, line for line
 * with whitespace aside; one match only (see pickOne). The hash is HEAD's own window.
 */
async function anchorOldSideInHead(
  deps: AnchorDeps,
  roots: readonly string[],
  oldSide: readonly string[],
): Promise<FileAnchor | null> {
  const idx = longestIndex(oldSide);
  if (idx < 0) return null;
  const needle = (oldSide[idx] ?? "").trim();
  const confirmed: {
    root: string;
    file: string;
    start: number;
    win: string[];
    asWritten: boolean;
  }[] = [];
  for (const r of roots) {
    const hits = await deps.git.grep(r, needle, { rev: "HEAD", maxHits: GREP_CAP });
    if (hits.length >= GREP_CAP) return null;
    for (const h of hits) {
      const start = h.line - idx;
      if (start < 1 || off(deps, path.join(r, h.file))) continue;
      const text = await deps.git.showHead(r, h.file);
      const win = text === null ? null : windowAt(splitLines(text), start, oldSide.length);
      if (win !== null && sameLines(win, oldSide)) {
        const asWritten = sameLines(win, oldSide, normaliseLine);
        confirmed.push({ root: r, file: h.file, start, win, asWritten });
      }
    }
  }
  const only = pickOne(confirmed);
  if (!only) return null;
  return removedAnchor(deps, only.root, only.file, only.start, only.win);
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
    const found = await deps.git.grep(r, needle, { rev: "HEAD", maxHits: GREP_CAP });
    if (found.length >= GREP_CAP) return null;
    for (const h of found) {
      if (off(deps, path.join(r, h.file))) continue;
      if (file === null || h.file === file) hits.push({ root: r, file: h.file, line: h.line });
    }
  }
  // HEAD's text cannot be read through deps.readFile, so only an unambiguous hit is taken.
  const [hit] = hits;
  if (hits.length !== 1 || !hit) return null;
  const start = hit.line - idx;
  if (start < 1) return null;
  return removedAnchor(deps, hit.root, hit.file, start, removed);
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

type LogProject = { projectName: string; projectDir: string; logsDir: string };

/** A log's derived project, and whether the log file itself is still there. */
type OwnLog = { project: LogProject; exists: boolean };

function sameName(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when the name itself is there, even as a link to nothing. */
async function isEntry(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The real folder a log lives in. A file that no longer exists (Unreal purged an old backup, or
 * he cleaned Saved/) is placed by its own folder's realpath. Null for anything but a regular file,
 * and for a dangling link, whose real folder is unknown. Throws when the folder is gone too.
 */
async function realLogFolder(file: string): Promise<{ dir: string; exists: boolean } | null> {
  let realFile: string;
  try {
    realFile = await realpath(file);
  } catch (error) {
    const missing = (error as { code?: unknown } | null)?.code === "ENOENT";
    if (!missing || (await isEntry(file))) return null;
    return { dir: await realpath(path.dirname(file)), exists: false };
  }
  // A FIFO or device named like a log would block the reader: only a regular file counts.
  if (!(await stat(realFile)).isFile()) return null;
  return { dir: path.dirname(realFile), exists: true };
}

/**
 * A log's own project, read from where it really lives: `<project>/Saved/Logs/<file>`, with exactly
 * one regular `*.uproject` in the project folder (its stem is the project name). Null when that
 * cannot be told. The active project plays no part.
 */
async function deriveLogProject(file: string): Promise<OwnLog | null> {
  try {
    const where = await realLogFolder(file);
    if (where === null) return null;
    const logsDir = where.dir;
    const savedDir = path.dirname(logsDir);
    if (!sameName(path.basename(logsDir), "Logs") || !sameName(path.basename(savedDir), "Saved"))
      return null;
    const projectDir = path.dirname(savedDir);
    const projects: string[] = [];
    for (const name of await readdir(projectDir)) {
      if (!sameName(path.extname(name), ".uproject")) continue;
      try {
        if ((await stat(path.join(projectDir, name))).isFile()) projects.push(name);
      } catch {
        // A dangling link or an unreadable entry is not a project file; the rest still count.
      }
    }
    const [only] = projects;
    if (projects.length !== 1 || !only) return null;
    const projectName = only.slice(0, -".uproject".length);
    return { project: { projectName, projectDir, logsDir }, exists: where.exists };
  } catch {
    return null;
  }
}

/** A log used for a project: its realpath must be a regular file inside that project's Logs folder. */
async function logFileOk(project: LogProject, file: string): Promise<boolean> {
  try {
    const realDir = await realpath(project.logsDir);
    const realFile = await realpath(file);
    if (outside(path.relative(realDir, realFile))) return false;
    return (await stat(realFile)).isFile();
  } catch {
    return false;
  }
}

/**
 * Never throws: any failure gives null. With a hint, only the hinted log's own project is used: its
 * line, else a search of that project's logs. A hint whose project cannot be told gives null
 * (R53), so a packaged game's log is never matched to the editor's line with the same message.
 */
export async function anchorLog(
  text: string,
  deps: AnchorDeps,
  hint?: { file: string; line: number },
): Promise<LogAnchor | null> {
  try {
    if (hint) {
      if (off(deps, hint.file)) return null;
      const own = await deriveLogProject(hint.file);
      if (own === null) return null;
      const direct = own.exists
        ? await anchorFromHit(deps, own.project, hint.file, hint.line, 1, null)
        : null;
      return direct ?? (await searchLog(deps, own.project, text));
    }
    const project = deps.unrealProject();
    return project === null ? null : await searchLog(deps, project, text);
  } catch {
    return null;
  }
}

/**
 * The text's first line found in one project's logs. A line that carries its time and frame is one
 * line of one run: only that line, as written (whitespace aside: a terminal shows tabs as spaces,
 * R52), is it, found as R33's follow finds a rotated line (R74). Matching it by category,
 * verbosity and message would take the newest run's repeat of the same warning. Only a copy from
 * the Output Log panel, which has no time, is matched that way, newest first (current, then
 * backups), with how often it appears. A Logs folder or log file he excluded is not searched (M3).
 */
async function searchLog(
  deps: AnchorDeps,
  project: LogProject,
  text: string,
): Promise<LogAnchor | null> {
  if (off(deps, project.logsDir)) return null;
  const skip = (file: string): boolean => off(deps, file);
  const first = splitLines(text).find((l) => l.trim() !== "") ?? "";
  const parsed = parseUnrealLogLine(first.trim());
  const asWritten = spaced(first);
  const hit =
    parsed?.loggedAt != null && parsed.category !== null
      ? await findHashedLogLine(
          project.logsDir,
          project.projectName,
          { category: parsed.category, verbosity: parsed.verbosity },
          (raw) => spaced(raw) === asWritten,
          { skip },
        )
      : await findLogLine(project.logsDir, project.projectName, first, { skip });
  return hit
    ? anchorFromHit(deps, project, hit.path, hit.line, hit.occurrences, hit.parsed.loggedAtMs)
    : null;
}

/** `loggedAtMs` null means: read it from the file (its own time base). */
async function anchorFromHit(
  deps: AnchorDeps,
  project: LogProject,
  file: string,
  line: number,
  occurrences: number,
  loggedAtMs: number | null,
): Promise<LogAnchor | null> {
  if (off(deps, project.logsDir) || off(deps, file)) return null;
  if (!(await logFileOk(project, file))) return null;
  const own = await deps.readLogLine(file, line);
  if (own === null) return null;
  const ms = loggedAtMs ?? (await describeLogLine(file, line))?.parsed?.loggedAtMs ?? null;
  return {
    kind: "log",
    path: file,
    shownName: path.basename(file),
    line,
    lineHash: linesHash([own]),
    occurrences,
    loggedAtMs: ms,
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

export type Rechecked = {
  stale: StaleReason | null;
  followed?: LogAnchor;
  /** The anchor to store when anything in it changed (the input mark is never touched). */
  anchor?: FileAnchor | LogAnchor;
};

async function recheckFile(anchor: FileAnchor, deps: AnchorDeps): Promise<Rechecked> {
  if (anchor.branch !== null) {
    const now = await deps.readBranch(path.dirname(anchor.path)).catch(() => null);
    if (now !== null && now !== anchor.branch) {
      return { stale: { branch: { was: anchor.branch, now } } };
    }
  }
  // A removed-side anchor lives in HEAD, which the working tree does not show.
  if (anchor.side === "removed") return { stale: null };
  const lines = await tryRead(deps, anchor.path);
  if (lines === null) return anchor.unsaved === true ? { stale: null } : { stale: { gone: true } };
  const here = windowAt(lines, anchor.startLine, anchor.endLine - anchor.startLine + 1);
  const same = here !== null && linesHash(here) === anchor.linesHash;
  if (anchor.unsaved === true) {
    // His unsaved text is not on disk yet: not stale until the saved copy matches it. From then
    // on the anchor is an ordinary one, which the caller stores from `anchor`.
    return same ? { stale: null, anchor: { ...anchor, unsaved: false } } : { stale: null };
  }
  if (same) return { stale: null };
  const to = findMoved(lines, anchor);
  return to === null
    ? { stale: { gone: true } }
    : { stale: { moved: { from: anchor.startLine, to } } };
}

async function recheckLog(anchor: LogAnchor, deps: AnchorDeps): Promise<Rechecked> {
  // The log's own folder says which project it belongs to; "cannot tell" is not "gone".
  const derived = await deriveLogProject(anchor.path);
  if (derived === null) return { stale: null };
  const { project } = derived;
  // An excluded Logs folder is not read: that is "cannot tell", not "gone".
  if (off(deps, project.logsDir)) return { stale: null };
  // A deleted log has no line of its own: the follow below finds where it went, or reports gone.
  const own =
    derived.exists && !off(deps, anchor.path)
      ? await deps.readLogLine(anchor.path, anchor.line)
      : null;
  if (own !== null && linesHash([own]) === anchor.lineHash) return { stale: null };
  // Follow by the anchored line's own hash, never by the mark's text: a panel copy or a redacted
  // text differs from the file line, and a recurring warning at another time hashes differently.
  const hit = await findHashedLogLine(
    project.logsDir,
    project.projectName,
    { category: anchor.category, verbosity: anchor.verbosity },
    (raw) => linesHash([raw]) === anchor.lineHash,
    { skip: (file) => off(deps, file) },
  );
  const followed = hit
    ? await anchorFromHit(deps, project, hit.path, hit.line, hit.occurrences, hit.parsed.loggedAtMs)
    : null;
  return followed ? { stale: null, followed, anchor: followed } : { stale: { gone: true } };
}

/**
 * Never throws: a failure counts as not stale. The mark is never modified: when the anchor itself
 * changed (an unsaved one now matching the disk, a log line followed) the new one comes back as
 * `anchor`, for the caller to store.
 */
export async function recheck(mark: Mark, deps: AnchorDeps): Promise<Rechecked> {
  try {
    const anchor = mark.anchor;
    if (anchor === null) return { stale: null };
    if (anchor.kind === "log") return await recheckLog(anchor, deps);
    return await recheckFile(anchor, deps);
  } catch {
    return { stale: null };
  }
}
