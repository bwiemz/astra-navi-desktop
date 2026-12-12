import { readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, win32 } from "node:path";
import type { ProjectChoice, ProjectResolution } from "../shared/sharedAttention.ts";
import type { CommitmentSubject } from "./commitments.ts";
import { isPathInsideWorkspace } from "./ideBridge.ts";
import {
  buildProjectAmbiguity,
  matchProjectChoice,
  resolveAmongProjects,
} from "./sharedAttention.ts";
import { projectPathsInUbtLogs } from "./ubtLog.ts";

/**
 * Which Unreal project "watch the Orbit build" means, and whether the user has to approve its
 * folder at the PC first. Projects are found in her workspace, in the folders already approved
 * for watching, in the folders the IDE has open, and in the projects UnrealBuildTool's own log
 * names (Rider and Visual Studio builds of projects she could not otherwise see).
 */

/** What a `watch_build` call would watch, and which approvals it still needs. */
export type BuildWatchPreview =
  | {
      kind: "ready";
      projectPath: string;
      projectName: string;
      projectDir: string;
      /** The project's folder is inside neither her workspace nor a folder approved for watching. */
      needsApproval: boolean;
      /** UnrealBuildTool's shared log has not been approved for reading yet. */
      needsUbtApproval: boolean;
    }
  | { kind: "ambiguous"; question: string }
  | { kind: "none"; name: string };

export type ReadyBuildWatch = Extract<BuildWatchPreview, { kind: "ready" }>;

/** How many folders down from a root a `.uproject` is looked for. */
const MAX_DEPTH = 2;
/** Entries looked at under one root, at most: an IDE may have a whole home folder open. */
const MAX_ENTRIES_PER_ROOT = 2_000;
/** Folders that never hold a project of their own, and can be large. */
const SKIP_DIRS = new Set([
  "node_modules",
  "Binaries",
  "DerivedDataCache",
  "Intermediate",
  "Saved",
]);
const UPROJECT = /\.uproject$/i;

function projectNameOf(projectPath: string): string {
  return win32.basename(projectPath).replace(UPROJECT, "");
}

/** One spelling per project, compared the way the file system compares names. */
function pathKey(path: string): string {
  if (process.platform === "win32") return win32.normalize(path).toLowerCase();
  const normal = posix.normalize(path);
  return process.platform === "darwin" ? normal.toLowerCase() : normal;
}

/** The `.uproject` files at most `MAX_DEPTH` folders below `root`; never follows a link. */
async function uprojectsUnder(root: string): Promise<string[]> {
  if (!root || !isAbsolute(root)) return [];
  const found: string[] = [];
  let seen = 0;
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    let entries;
    try {
      entries = await readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_ENTRIES_PER_ROOT) return found;
      const full = join(next.dir, entry.name);
      if (entry.isFile() && UPROJECT.test(entry.name)) {
        found.push(full);
      } else if (
        entry.isDirectory() &&
        next.depth < MAX_DEPTH &&
        !entry.name.startsWith(".") &&
        !SKIP_DIRS.has(entry.name)
      ) {
        queue.push({ dir: full, depth: next.depth + 1 });
      }
    }
  }
  return found;
}

/**
 * A path that names one place whatever the current folder or drive: on Windows a drive and a
 * separator (`C:\`, `C:/`) or a share (`\\server\share\`, `//server/share/`), never a
 * root-relative `\Games` or a drive-relative `C:Games`; elsewhere any absolute path.
 */
export function isFullyQualifiedPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return posix.isAbsolute(path);
  return /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(path);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Every `.uproject` she could mean: at most two folders down in her workspace, the approved
 * folders and the IDE's folders, plus each project UnrealBuildTool's logs name. Only files that
 * are there, each once. A path in a log that is not fully qualified is dropped: it would be found
 * against the daemon's folder or drive but judged for approval against her workspace.
 */
export async function findWatchCandidates(input: {
  workspace: string;
  approvedRoots: readonly string[];
  ideWorkspaces: readonly string[];
  ubtLogDirs: readonly string[];
}): Promise<string[]> {
  const roots = [input.workspace, ...input.approvedRoots, ...input.ideWorkspaces];
  const scanned = await Promise.all(roots.map((root) => uprojectsUnder(root)));
  const named = await Promise.all(input.ubtLogDirs.map((dir) => projectPathsInUbtLogs(dir)));
  const out = new Map<string, string>();
  for (const path of [
    ...scanned.flat(),
    ...named.flat().filter((path) => isFullyQualifiedPath(path)),
  ]) {
    const key = pathKey(path);
    if (!out.has(key) && UPROJECT.test(path) && (await isFile(path))) out.set(key, path);
  }
  return [...out.values()];
}

/**
 * The project an answer to "Which Orbit: experimental or main?" names ("main", "the experimental
 * one", "Orbit in main"). Each set of projects sharing a name is labelled as the question labelled
 * it; the answer counts only when it fits exactly one project of exactly one such set.
 */
function answerToWhichOne(reply: string, candidates: readonly string[]): string | null {
  const byName = new Map<string, string[]>();
  for (const path of candidates) {
    const key = projectNameOf(path).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), path]);
  }
  const picked = [...byName.values()]
    .filter((group) => new Set(group).size >= 2)
    .map((group) => matchProjectChoice(buildProjectAmbiguity(group), reply))
    .filter((choice): choice is ProjectChoice => choice !== null);
  const [only] = picked;
  return picked.length === 1 && only ? only.projectPath : null;
}

/**
 * Narrows the candidates by name (an exact name first, case aside; else the names that start
 * with it), then chooses among them as everywhere else: a verified IDE folder, never the first
 * match. With no name every candidate is in the running. A name that fits no project may be the
 * answer to the question she asked, which is the user's own choice, like a pin.
 */
export function resolveWatchTarget(
  name: string | undefined,
  candidates: readonly string[],
  signals: { ideWorkspaces: readonly string[] },
): ProjectResolution {
  const wanted = (name ?? "").trim().replace(UPROJECT, "").toLowerCase();
  let narrowed = [...candidates];
  if (wanted !== "") {
    const exact = candidates.filter((p) => projectNameOf(p).toLowerCase() === wanted);
    narrowed =
      exact.length > 0
        ? exact
        : candidates.filter((p) => projectNameOf(p).toLowerCase().startsWith(wanted));
    const answer = narrowed.length === 0 ? answerToWhichOne(name ?? "", candidates) : null;
    if (answer !== null) return { status: "resolved", projectPath: answer, via: "pin" };
  }
  return resolveAmongProjects(
    narrowed,
    { ideWorkspaces: signals.ideWorkspaces },
    wanted === "" ? undefined : name,
  );
}

/**
 * The project a `watch_build` call names and what it still needs approved. Approved folders are
 * their own list: an empty one approves nothing, unlike the project resolver's allowed roots.
 */
export async function previewBuildWatch(input: {
  project?: string | null;
  workspace: string;
  approvedRoots: readonly string[];
  ideWorkspaces: readonly string[];
  ubtLogDirs: readonly string[];
  ubtLogApproved: boolean;
}): Promise<BuildWatchPreview> {
  const name = (input.project ?? "").trim();
  const candidates = await findWatchCandidates(input);
  const resolution = resolveWatchTarget(name === "" ? undefined : name, candidates, {
    ideWorkspaces: input.ideWorkspaces,
  });
  switch (resolution.status) {
    case "none":
      return { kind: "none", name };
    case "ambiguous":
      return { kind: "ambiguous", question: resolution.ambiguity.question };
    case "resolved": {
      const { projectPath } = resolution;
      // Approval is judged on a full path only; a relative one would be judged in the wrong place.
      if (!isFullyQualifiedPath(projectPath)) return { kind: "none", name };
      const projectDir = dirname(projectPath);
      const approved = [input.workspace, ...input.approvedRoots].some(
        (root) => root !== "" && isPathInsideWorkspace(projectDir, root),
      );
      return {
        kind: "ready",
        projectPath,
        projectName: projectNameOf(projectPath),
        projectDir,
        needsApproval: !approved,
        needsUbtApproval: !input.ubtLogApproved,
      };
    }
  }
}

/** What the supervisor watches for a project: its editor logs live in `Saved/Logs`. */
export function watchSubject(watch: ReadyBuildWatch): CommitmentSubject {
  return {
    projectName: watch.projectName,
    projectPath: watch.projectPath,
    projectDir: watch.projectDir,
    logsDir: join(watch.projectDir, "Saved", "Logs"),
  };
}
