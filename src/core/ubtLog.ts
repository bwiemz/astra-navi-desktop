import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { parseUnrealBuildLog, type UnrealBuildParseResult } from "./unrealBuildWatch.ts";

/**
 * Reads UnrealBuildTool's own `Log.txt`. Rider and Visual Studio builds go through UBT, which
 * writes one shared log for every project, so each run names the project it built (a `-Project=`
 * argument) and a "Log started at" line that identifies the run.
 */

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_BACKUP_LOGS = 20;

export interface UbtRun {
  startedAt: string | null;
  runKey: string | null;
  projectPath: string | null;
  target: string | null;
  parse: UnrealBuildParseResult;
}

export function ubtLogCandidates(env: {
  platform: NodeJS.Platform;
  home: string;
  localAppData?: string;
  engineDirs?: readonly string[];
}): string[] {
  const p = env.platform === "win32" ? win32 : posix;
  const out: string[] = [];
  if (env.platform === "win32") {
    if (env.localAppData) out.push(p.join(env.localAppData, "UnrealBuildTool", "Log.txt"));
  } else if (env.platform === "darwin") {
    out.push(
      p.join(env.home, "Library", "Application Support", "Epic", "UnrealBuildTool", "Log.txt"),
    );
  } else {
    out.push(p.join(env.home, ".config", "Epic", "UnrealBuildTool", "Log.txt"));
  }
  for (const dir of env.engineDirs ?? []) {
    out.push(p.join(dir, "Engine", "Programs", "UnrealBuildTool", "Log.txt"));
  }
  return out;
}

const LOG_STARTED_RE = /^Log started at .*\((\d{4}-\d{2}-\d{2}T[^)\s]+)\)\s*$/m;
const LOG_STARTED_LINE_RE = /^Log started at .*$/m;
// The whole argument quoted (`"-Project=/a b/X.uproject"`), the value quoted, or no spaces at all.
const PROJECT_ARG_RES = [
  /"-Project=([^"\r\n]+)"/i,
  /-Project="([^"\r\n]+)"/i,
  /-Project=([^\s"]+)/i,
];
const RESOLVED_PROJECT_RE = /^Resolved project argument .+? to (.+\.uproject)\s*$/im;
const BUILDING_RE = /^Building\s+\S+\s+-\s+(\S+)\s+-\s+\S+\s+-\s+\S+/m;
const COMMAND_TARGET_RE = /^Command line:.*?UnrealBuildTool\.(?:dll|exe)"?\s+(\S+)/im;

function projectPathOf(text: string): string | null {
  for (const re of PROJECT_ARG_RES) {
    const found = re.exec(text)?.[1]?.trim();
    if (found) return found;
  }
  return RESOLVED_PROJECT_RE.exec(text)?.[1]?.trim() ?? null;
}

export function readUbtRun(raw: string): UbtRun {
  // A byte-order mark in front of the first line would hide "Log started at" from `^`.
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const startLine = LOG_STARTED_LINE_RE.exec(text)?.[0].trimEnd();
  return {
    startedAt: LOG_STARTED_RE.exec(text)?.[1] ?? null,
    runKey: startLine
      ? createHash("sha256").update(startLine, "utf8").digest("hex").slice(0, 12)
      : null,
    projectPath: projectPathOf(text),
    target: BUILDING_RE.exec(text)?.[1] ?? COMMAND_TARGET_RE.exec(text)?.[1] ?? null,
    parse: parseUnrealBuildLog(text),
  };
}

async function readRange(
  fh: Awaited<ReturnType<typeof open>>,
  start: number,
  length: number,
): Promise<string> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset).toString("utf8");
}

/**
 * Reads at most the first 64 KiB plus the last 2 MiB (the head names the project, the tail holds
 * the result), never the whole file. A missing or unreadable file is `null`.
 */
export async function readUbtLogFile(path: string): Promise<UbtRun | null> {
  try {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      if (size <= 0) return readUbtRun("");
      if (size <= HEAD_BYTES + TAIL_BYTES) return readUbtRun(await readRange(fh, 0, size));
      const head = await readRange(fh, 0, HEAD_BYTES);
      const tailRaw = await readRange(fh, size - TAIL_BYTES, TAIL_BYTES);
      const headLines = head.slice(0, head.lastIndexOf("\n") + 1);
      const tail = tailRaw.slice(tailRaw.indexOf("\n") + 1);
      return readUbtRun(`${headLines}${tail}`);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

function normaliseProjectPath(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return win32
      .normalize(value)
      .replace(/(?<![\\])\\+$/, "")
      .toLowerCase();
  }
  const normal = posix.normalize(value).replace(/(?<!^)\/+$/, "");
  return platform === "darwin" ? normal.toLowerCase() : normal;
}

export function sameProjectPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return normaliseProjectPath(a, platform) === normaliseProjectPath(b, platform);
}

async function projectPathInHead(path: string): Promise<string | null> {
  try {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      return projectPathOf(await readRange(fh, 0, Math.min(size, HEAD_BYTES)));
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** The distinct projects named by `Log.txt` and the newest backups in `dir` (heads only). */
export async function projectPathsInUbtLogs(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const backups: { name: string; mtime: number }[] = [];
  for (const name of names) {
    if (!/^Log-backup-.*\.txt$/.test(name)) continue;
    try {
      backups.push({ name, mtime: (await stat(join(dir, name))).mtimeMs });
    } catch {
      // Removed between listing and stat: not a candidate.
    }
  }
  backups.sort((a, b) => b.mtime - a.mtime);
  const files = backups.slice(0, MAX_BACKUP_LOGS).map((b) => b.name);
  if (names.includes("Log.txt")) files.unshift("Log.txt");
  const found = new Set<string>();
  for (const name of files) {
    const projectPath = await projectPathInHead(join(dir, name));
    if (projectPath) found.add(projectPath);
  }
  return [...found];
}
