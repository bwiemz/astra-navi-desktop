import { isAbsolute, join } from "node:path";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { LessonOutcome } from "./lessonTypes.ts";
import { isInsideDataDir } from "./transientDirs.ts";

/**
 * The outcome check of a practice lesson: a stat-only look in one folder of his for a new,
 * finished file whose name matches a glob. Contents are never opened or read, so the fs it
 * is given has only `realpath`, `readdir` and `lstat`.
 */

export interface OutcomeFs {
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<string[]>;
  lstat(p: string): Promise<{
    isFile(): boolean;
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    size: number;
    mtimeMs: number;
  }>;
}

export interface OutcomeDeps {
  fs: OutcomeFs;
  dataDir: string;
  exclusionPolicy: () => ExclusionPolicy | null;
  wait: (ms: number) => Promise<void>;
  platform: NodeJS.Platform;
  /** Test seam for the data-folder check, which touches the real filesystem. */
  insideDataDir?: (path: string, dataDir: string) => Promise<boolean>;
}

export type OutcomeVerdict =
  | { kind: "passed"; fileName: string }
  | { kind: "failed" }
  | {
      kind: "none";
      reason:
        | "folder-gone"
        | "folder-changed"
        | "folder-excluded"
        | "folder-own"
        | "folder-too-big"
        | "still-writing";
      fileName?: string;
    };

/** A refusal whose message is the exact line the settings page shows. */
export class LessonRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LessonRefusedError";
  }
}

const MAX_NAMES = 2000;
const LOOK_GAP_MS = 1500;
const MTIME_SLACK_MS = 2000; // FAT/exFAT and network shares keep coarse times
const MAX_PATTERN = 64;
const PATTERN_CHARS = /^[\p{L}\p{N} .\-_*?]+$/u;

const REFUSE_FOLDER = "Pick a folder that exists.";
const REFUSE_EXCLUDED = "She keeps out of that folder, so she can't check it.";
const REFUSE_OWN = "That's one of her own folders. Pick a folder of yours.";
const REFUSE_PATTERN = "Use a file name pattern such as *.fbx.";

function patternIsValid(pattern: string): boolean {
  return (
    pattern.length > 0 &&
    pattern.length <= MAX_PATTERN &&
    PATTERN_CHARS.test(pattern) &&
    !pattern.includes("..") &&
    /[^*?]/.test(pattern)
  );
}

export async function validateOutcomeAtSave(
  raw: { folder: string; pattern: string },
  deps: OutcomeDeps,
): Promise<LessonOutcome> {
  if (!isAbsolute(raw.folder)) throw new LessonRefusedError(REFUSE_FOLDER);
  let real: string;
  try {
    real = await deps.fs.realpath(raw.folder);
    if (!(await deps.fs.lstat(real)).isDirectory()) throw new Error("not a folder");
  } catch {
    // Missing, unreadable and not-a-folder all read the same to him.
    throw new LessonRefusedError(REFUSE_FOLDER);
  }
  if (deps.exclusionPolicy()?.isExcluded({ path: real })) {
    throw new LessonRefusedError(REFUSE_EXCLUDED);
  }
  const inside = deps.insideDataDir ?? isInsideDataDir;
  if (await inside(real, deps.dataDir)) throw new LessonRefusedError(REFUSE_OWN);
  const pattern = raw.pattern.trim();
  if (!patternIsValid(pattern)) throw new LessonRefusedError(REFUSE_PATTERN);
  return { kind: "file", folder: real, pattern };
}

/** Whole-name glob: `*` any run, `?` one character, every other character literal. */
export function matchesPattern(name: string, pattern: string, platform: NodeJS.Platform): boolean {
  const source = [...pattern]
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  const insensitive = platform === "win32" || platform === "darwin";
  return new RegExp(`^${source}$`, insensitive ? "isu" : "su").test(name);
}

interface Look {
  name: string;
  size: number;
  mtimeMs: number;
}

async function lookAt(deps: OutcomeDeps, folder: string, names: string[]): Promise<Look[]> {
  const looks: Look[] = [];
  for (const name of names) {
    try {
      const info = await deps.fs.lstat(join(folder, name));
      if (info.isFile() && !info.isSymbolicLink()) {
        looks.push({ name, size: info.size, mtimeMs: info.mtimeMs });
      }
    } catch {
      // Gone since the listing: it is not a finished file.
    }
  }
  return looks;
}

function newest(looks: Look[]): Look {
  return looks.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
}

function settled(before: Look[], after: Look[]): Look[] {
  const prior = new Map(before.map((l) => [l.name, l]));
  return after.filter((l) => {
    const p = prior.get(l.name);
    return p !== undefined && l.size > 0 && p.size === l.size && p.mtimeMs === l.mtimeMs;
  });
}

export async function checkOutcome(
  outcome: LessonOutcome,
  startedAt: number,
  deps: OutcomeDeps,
): Promise<OutcomeVerdict> {
  let real: string;
  try {
    real = await deps.fs.realpath(outcome.folder);
  } catch {
    return { kind: "none", reason: "folder-gone" };
  }
  // The stored folder is a real path: one that now resolves elsewhere was swapped for a link (it,
  // or a folder above it), and a link out of his folder is never followed.
  if (real !== outcome.folder) return { kind: "none", reason: "folder-changed" };
  if (deps.exclusionPolicy()?.isExcluded({ path: real })) {
    return { kind: "none", reason: "folder-excluded" };
  }
  const inside = deps.insideDataDir ?? isInsideDataDir;
  if (await inside(real, deps.dataDir)) return { kind: "none", reason: "folder-own" };
  let names: string[];
  try {
    names = await deps.fs.readdir(real);
  } catch {
    return { kind: "none", reason: "folder-gone" };
  }
  if (names.length > MAX_NAMES) return { kind: "none", reason: "folder-too-big" };

  const candidates = names.filter((n) => matchesPattern(n, outcome.pattern, deps.platform));
  const first = (await lookAt(deps, real, candidates)).filter(
    (l) => l.size > 0 && l.mtimeMs >= startedAt - MTIME_SLACK_MS,
  );
  if (first.length === 0) return { kind: "failed" };

  await deps.wait(LOOK_GAP_MS);
  const second = await lookAt(
    deps,
    real,
    first.map((l) => l.name),
  );
  const stable = settled(first, second);
  if (stable.length > 0) return { kind: "passed", fileName: newest(stable).name };

  await deps.wait(LOOK_GAP_MS);
  const third = await lookAt(
    deps,
    real,
    second.map((l) => l.name),
  );
  const done = settled(second, third);
  if (done.length > 0) return { kind: "passed", fileName: newest(done).name };
  const pending = third.length > 0 ? third : second.length > 0 ? second : first;
  return { kind: "none", reason: "still-writing", fileName: newest(pending).name };
}
