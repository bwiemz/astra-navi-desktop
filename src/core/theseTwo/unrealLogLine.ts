/**
 * Unreal log lines, and finding a captured one in a project's Saved/Logs.
 *
 * A line in a log file reads `[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: text`; the Output
 * Log panel copies it without the time and frame. Each line's bracketed time is UTC unless the
 * project switched to local time; only the file's first line (`Log file open, MM/DD/YY HH:MM:SS`)
 * is always local, so it tells the two apart.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

export interface UnrealLogLine {
  loggedAt: string | null;
  loggedAtMs: number | null;
  frame: number | null;
  category: string | null;
  verbosity: "Error" | "Warning" | "Display" | "Log" | "Verbose" | null;
  message: string;
}

type TimeBase = "utc" | "local";

/** Unreal sometimes dumps one enormous line; past this size it is skipped, never kept. */
const MAX_LINE_CHARS = 64 * 1024;
const DEFAULT_MAX_FILES = 5;
/** How far the file header may sit from the first line, in local reading, to count as local. */
const HEADER_AGREE_MS = 60_000;

const STAMPED = /^\[(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2}):(\d{3})\]\[\s*(\d+)\](.*)$/;
const CATEGORY = /^([A-Za-z_]\w*):(?!:)[ \t]?(.*)$/;
const VERBOSITY = /^(Error|Warning|Display|Log|Verbose):[ \t]?(.*)$/;
const HEADER = /^Log file open, (\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})/;
const BACKUP_NAME = /-backup-(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2})\.log$/;

function toMs(
  base: TimeBase,
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  ms: number,
): number {
  return base === "utc"
    ? Date.UTC(y, mo - 1, d, h, mi, s, ms)
    : new Date(y, mo - 1, d, h, mi, s, ms).getTime();
}

function parseWith(rawLine: string, base: TimeBase): UnrealLogLine | null {
  const line = rawLine.replace(/\r$/, "");
  const stamped = STAMPED.exec(line);
  let rest = line;
  let loggedAt: string | null = null;
  let loggedAtMs: number | null = null;
  let frame: number | null = null;
  if (stamped) {
    const [y = 0, mo = 1, d = 1, h = 0, mi = 0, sec = 0, ms = 0, fr = 0] = stamped
      .slice(1, 9)
      .map(Number);
    loggedAt = line.slice(1, line.indexOf("]"));
    loggedAtMs = toMs(base, y, mo, d, h, mi, sec, ms);
    frame = fr;
    rest = stamped[9] ?? "";
  }
  const cat = CATEGORY.exec(rest);
  if (!cat && !stamped) return null;
  if (!cat) {
    return { loggedAt, loggedAtMs, frame, category: null, verbosity: null, message: rest.trim() };
  }
  const afterCategory = cat[2] ?? "";
  const verb = VERBOSITY.exec(afterCategory);
  return {
    loggedAt,
    loggedAtMs,
    frame,
    category: cat[1] ?? null,
    verbosity: verb ? (verb[1] as UnrealLogLine["verbosity"]) : null,
    message: (verb ? (verb[2] ?? "") : afterCategory).trim(),
  };
}

/** Parses one log line (either form). Times are read as UTC; see `findLogLine` for local files. */
export function parseUnrealLogLine(line: string): UnrealLogLine | null {
  return parseWith(line, "utc");
}

/** True for one line that parses with a `Log...` category: a log mark rather than code. */
export function looksLikeUnrealLogLine(text: string): boolean {
  const t = text.replace(/(?<![\r\n])[\r\n]+$/, "");
  if (t.trim() === "" || /[\r\n]/.test(t)) return false;
  const p = parseWith(t.trim(), "utc");
  return p?.category != null && /^Log\w+$/.test(p.category);
}

function matchKey(p: UnrealLogLine): string {
  const text = p.verbosity
    ? `${p.category}: ${p.verbosity}: ${p.message}`
    : `${p.category}: ${p.message}`;
  return text.replace(/\s+/g, " ").trim();
}

/** Yields a file's lines (without the newline), skipping any longer than MAX_LINE_CHARS. */
async function* readLines(file: string): AsyncGenerator<string | null> {
  const stream = createReadStream(file, { encoding: "utf8" });
  let buf = "";
  let skipping = false;
  for await (const chunk of stream as AsyncIterable<string>) {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) break;
      if (skipping) {
        skipping = false;
        yield null;
      } else {
        const text = buf + chunk.slice(start, nl);
        buf = "";
        yield text.length > MAX_LINE_CHARS ? null : text.replace(/\r$/, "");
      }
      start = nl + 1;
    }
    if (!skipping) {
      buf += chunk.slice(start);
      if (buf.length > MAX_LINE_CHARS) {
        buf = "";
        skipping = true;
      }
    }
  }
  if (skipping) yield null;
  else if (buf !== "") yield buf.replace(/\r$/, "");
}

/**
 * The raw line at `lineNo` (1-based, numbered as findLogLine numbers them), or null when it is
 * missing, too long or unreadable. Streams and stops there, so a log of any size is fine.
 */
export async function readLogLine(file: string, lineNo: number): Promise<string | null> {
  if (!Number.isInteger(lineNo) || lineNo < 1) return null;
  try {
    let n = 0;
    for await (const line of readLines(file)) {
      n++;
      if (n < lineNo) continue;
      if (line === null) return null;
      return n === 1 ? line.replace(/^\uFEFF/, "") : line;
    }
  } catch {
    return null;
  }
  return null;
}

interface FileScan {
  count: number;
  lastLine: number;
  lastRaw: string;
  base: TimeBase;
}

type LineMatch = (line: string, parsed: UnrealLogLine | null) => boolean;

async function scanFile(file: string, matches: LineMatch): Promise<FileScan> {
  let header: number | null = null;
  let firstStamp: RegExpExecArray | null = null;
  let count = 0;
  let lastLine = 0;
  let lastRaw = "";
  let n = 0;
  for await (let line of readLines(file)) {
    n++;
    if (line === null) continue;
    if (n === 1) line = line.replace(/^\uFEFF/, "");
    if (n === 1 || header === null) {
      const h = HEADER.exec(line);
      if (h && header === null)
        header = new Date(
          2000 + Number(h[3]),
          Number(h[1]) - 1,
          Number(h[2]),
          Number(h[4]),
          Number(h[5]),
          Number(h[6]),
        ).getTime();
    }
    if (firstStamp === null) firstStamp = STAMPED.exec(line);
    const p = parseWith(line.trim(), "utc");
    if (matches(line, p)) {
      count++;
      lastLine = n;
      lastRaw = line;
    }
  }
  let base: TimeBase = "utc";
  if (header !== null && firstStamp) {
    const [y = 0, mo = 1, d = 1, h = 0, mi = 0, sec = 0] = firstStamp.slice(1, 7).map(Number);
    const asLocal = toMs("local", y, mo, d, h, mi, sec, 0);
    if (Math.abs(asLocal - header) <= HEADER_AGREE_MS) base = "local";
  }
  return { count, lastLine, lastRaw, base };
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Files `skip` names (he excluded them) are left out before anything else touches them. */
async function orderedLogs(
  logsDir: string,
  projectName: string,
  skip: (file: string) => boolean = () => false,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(logsDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  const current = path.join(logsDir, `${projectName}.log`);
  // A FIFO or device named like a log would block the stream reader: only regular files count.
  if (names.includes(`${projectName}.log`) && !skip(current) && (await isRegularFile(current))) {
    files.push(current);
  }
  const prefix = `${projectName}-backup-`;
  const backups: { file: string; when: number }[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".log")) continue;
    const file = path.join(logsDir, name);
    if (skip(file) || !(await isRegularFile(file))) continue;
    const m = BACKUP_NAME.exec(name);
    let when: number;
    if (m) {
      const [y = 0, mo = 1, d = 1, h = 0, mi = 0, sec = 0] = m.slice(1, 7).map(Number);
      when = new Date(y, mo - 1, d, h, mi, sec).getTime();
    } else {
      try {
        when = (await stat(file)).mtimeMs;
      } catch {
        continue;
      }
    }
    backups.push({ file, when });
  }
  backups.sort((a, b) => b.when - a.when);
  return [...files, ...backups.map((b) => b.file)];
}

/**
 * Finds the captured line in `<Project>.log` and then the backups, newest first (backups ordered by
 * the date in their names, by mtime when a name does not parse). `occurrences` counts matches in
 * every file searched; the returned line is the last match in the newest file that has one. A file
 * `skip` names is never opened, and does not count.
 */
export async function findLogLine(
  logsDir: string,
  projectName: string,
  captured: string,
  opts: { maxFiles?: number; skip?: (file: string) => boolean } = {},
): Promise<{ path: string; line: number; occurrences: number; parsed: UnrealLogLine } | null> {
  const first = captured.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const target = parseWith(first.trim(), "utc");
  if (!target?.category) return null;
  const key = matchKey(target);
  const files = (await orderedLogs(logsDir, projectName, opts.skip)).slice(
    0,
    Math.max(1, opts.maxFiles ?? DEFAULT_MAX_FILES),
  );
  let occurrences = 0;
  let best: { path: string; scan: FileScan } | null = null;
  for (const file of files) {
    let scan: FileScan;
    try {
      scan = await scanFile(file, (_l, p) => p?.category != null && matchKey(p) === key);
    } catch {
      continue;
    }
    occurrences += scan.count;
    if (scan.count > 0 && best === null) best = { path: file, scan };
  }
  if (!best) return null;
  const parsed = parseWith(best.scan.lastRaw.trim(), best.scan.base);
  if (!parsed) return null;
  return { path: best.path, line: best.scan.lastLine, occurrences, parsed };
}

/**
 * Finds the line that `matchesHash` accepts (the anchor's own line hash), in the backups newest
 * first and then the current log, within the same file limit as findLogLine. Only lines of the
 * anchored category and verbosity are hashed. In the first file that has a match the last one is
 * taken; `occurrences` counts matches in every file read. `parsed` is read in the file's own time base.
 * A file `skip` names is never opened, as in findLogLine.
 */
export async function findHashedLogLine(
  logsDir: string,
  projectName: string,
  want: { category: string | null; verbosity: string | null },
  matchesHash: (rawLine: string) => boolean,
  opts: { maxFiles?: number; skip?: (file: string) => boolean } = {},
): Promise<{ path: string; line: number; occurrences: number; parsed: UnrealLogLine } | null> {
  const all = (await orderedLogs(logsDir, projectName, opts.skip)).slice(
    0,
    Math.max(1, opts.maxFiles ?? DEFAULT_MAX_FILES),
  );
  const current = path.join(logsDir, `${projectName}.log`);
  const files = [...all.filter((f) => f !== current), ...all.filter((f) => f === current)];
  const test: LineMatch = (line, p) => {
    if (want.category !== null && p?.category !== want.category) return false;
    if (want.verbosity !== null && p?.verbosity !== want.verbosity) return false;
    return matchesHash(line);
  };
  let occurrences = 0;
  let best: { path: string; scan: FileScan } | null = null;
  for (const file of files) {
    let scan: FileScan;
    try {
      scan = await scanFile(file, test);
    } catch {
      continue;
    }
    occurrences += scan.count;
    if (scan.count > 0 && best === null) best = { path: file, scan };
  }
  if (!best) return null;
  const parsed = parseWith(best.scan.lastRaw.trim(), best.scan.base);
  if (!parsed) return null;
  return { path: best.path, line: best.scan.lastLine, occurrences, parsed };
}

/**
 * The line at `lineNo` of one log, parsed in that file's own time base (UTC unless its header
 * shows local time), or null when it is missing or the file cannot be read.
 */
export async function describeLogLine(
  file: string,
  lineNo: number,
): Promise<{ raw: string; parsed: UnrealLogLine | null } | null> {
  if (!Number.isInteger(lineNo) || lineNo < 1) return null;
  const upTo = Math.max(lineNo, 64); // the header and first stamp sit at the top
  let raw: string | null = null;
  let header = false;
  let firstStamp: RegExpExecArray | null = null;
  let headerMs: number | null = null;
  try {
    let n = 0;
    for await (let line of readLines(file)) {
      n++;
      if (n > upTo) break;
      if (line === null) continue;
      if (n === 1) line = line.replace(/^\uFEFF/, "");
      if (!header) {
        const h = HEADER.exec(line);
        if (h) {
          header = true;
          headerMs = new Date(
            2000 + Number(h[3]),
            Number(h[1]) - 1,
            Number(h[2]),
            Number(h[4]),
            Number(h[5]),
            Number(h[6]),
          ).getTime();
        }
      }
      if (firstStamp === null) firstStamp = STAMPED.exec(line);
      if (n === lineNo) raw = line;
      if (n >= lineNo && header && firstStamp) break;
    }
  } catch {
    return null;
  }
  if (raw === null) return null;
  let base: TimeBase = "utc";
  if (headerMs !== null && firstStamp) {
    const [y = 0, mo = 1, d = 1, h = 0, mi = 0, sec = 0] = firstStamp.slice(1, 7).map(Number);
    if (Math.abs(toMs("local", y, mo, d, h, mi, sec, 0) - headerMs) <= HEADER_AGREE_MS)
      base = "local";
  }
  return { raw, parsed: parseWith(raw.trim(), base) };
}
