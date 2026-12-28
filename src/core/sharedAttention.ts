import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  formatAttentionSummary,
  type AttentionTarget,
  type AttentionTargetKind,
  type DeicticResolution,
  type ProjectAmbiguity,
  type ProjectChoice,
  type ProjectResolution,
  type ProjectResolutionVia,
  type SharedAttentionState,
} from "../shared/sharedAttention.ts";
import { computeActiveWindowDirection, type ScreenRect } from "../shared/hologramCamera.ts";
import { isBankPage } from "./bankingSites.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import type { DesktopLayout, WindowDetail } from "./desktop.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  isPathInsideWorkspace,
  resolveCanonicalPathSync,
  type IdeBridgeServer,
  type IdeCursorContext,
} from "./ideBridge.ts";
import { plainText } from "./notices.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  UnifiedTargetBindingRegistry,
  type BindUnifiedTargetInput,
  type UnifiedControlIdentity,
  type UnifiedTargetBinding,
  type UnifiedTargetGazeSignal,
  type UnifiedTargetStateSnapshot,
} from "./unifiedTargetBinding.ts";
import { isPrivate } from "./watch.ts";
import { allWords, listOfWords, type WordsKept } from "./wordsKept.ts";

/**
 * Shared View of What Astra Is Looking At (`"this"` Grounding + Pin/Correct Before Acting).
 *
 * Security & privacy invariants:
 * - Zero broad screen capture or screenshot pixels: aggregates ONLY structured metadata from
 *   active window metadata, live `IdeBridgeServer` cursor context, `browser-bridge` tab
 *   metadata, and bounded `.uproject` discovery inside approved workspace roots.
 * - Filters out Astra's own windows and every private/excluded app, window title, URL, or
 *   file path using the canonical predicates in `privacyDefaults.ts`, `watch.ts`, and
 *   optional `ExclusionPolicy`.
 * - Optional durable preference persistence (pinned target & recent non-sensitive project
 *   associations) uses `writeFileDurably` exclusively (mode `0600`, no plain renames).
 * - A project's identity is its canonical `.uproject` path, never its name: two worktrees that
 *   both hold `Orbit.uproject` stay two projects. A name that fits several is settled only by a
 *   user pin, a verified IDE association, or a unique workspace match; otherwise the result is a
 *   `ProjectAmbiguity` to ask about, never the first match.
 */

const DEFAULT_OWN_APPS = ["astra-navi", "astra-navi-desktop", "ai-chan", "ai-chan-desktop"];
const MAX_CANDIDATES = 12;
/** Beyond this many, the spoken question gives a count and leaves the list to the screen. */
const MAX_SPOKEN_CHOICES = 3;
/**
 * How long a "which one?" question stays open. After this a bare reply such as "main" is no
 * longer taken as its answer (it could be about anything by then); asking again renews it.
 */
export const PROJECT_QUESTION_LIFETIME_MS = 5 * 60_000;
const MAX_LABEL_CHARS = 180;
const MAX_PREVIEW_CHARS = 160;
const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_ENTRIES = 400;
const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "Binaries",
  "Intermediate",
  "DerivedDataCache",
  "Saved",
  ".vs",
  "out",
  "dist",
  "build",
]);

const UNREAL_APP_RE = /\b(?:unreal\s*editor|unrealeditor|ue4editor|ue5editor)\b/i;
const UNREAL_TITLE_SUFFIX_RE = /^(.+?)\s*(?:\([^)]*\)\s*)?-\s*Unreal\s+Editor(?:\s*\([^)]*\))?$/i;
const UNREAL_TITLE_PREFIX_RE = /^Unreal\s+Editor\s*[-—:]\s*(.+)$/i;

const IDE_APP_RE =
  /\b(?:code|vscode|visual studio code|vscodium|codium|cursor|zed|rider|clion|jetbrains|idea|pycharm|webstorm|goland)\b/i;
const BROWSER_APP_RE =
  /\b(?:firefox|chrome|chromium|brave|edge|msedge|vivaldi|opera|safari|arc|librewolf|zen)\b/i;

const DEICTIC_PHRASE_RE =
  /\b(?:this|here|that\s+(?:error|bug|issue|crash|warning|file|project|window|tab|page|build|line|function|class|symbol|selection|code)|this\s+(?:error|bug|issue|file|project|window|tab|page|build|line|function|class|symbol|selection|code)|what\s+failed|why\s+did\s+(?:this|it|the\s+build)\s+fail|fix\s+(?:this|it)|explain\s+(?:this|it)|look\s+at\s+this)\b/i;

const PIN_CMD_RE =
  /^(?:please\s+)?(?:pin\s+(?:this|focus|target|here|it)|lock\s+(?:this|focus|target|on\s+this)|stick\s+(?:to|with)\s+this|stay\s+on\s+(?:this(?:\s+(?:project|file|window|tab))?))[\s.!?]*$/i;

const UNPIN_CMD_RE =
  /^(?:please\s+)?(?:unpin(?:\s+(?:this|focus|target|it))?|unlock\s+(?:this|focus|target)|release\s+focus|follow\s+(?:my\s+)?(?:window|focus)\s+again|stop\s+pinning)[\s.!?]*$/i;

const CORRECTION_PATTERNS: readonly RegExp[] = [
  /^(?:no[,\s]+)?(?:please\s+)?(?:look\s+at|focus\s+on|switch\s+(?:focus\s+)?to|use|target|i\s+meant)\s+(.+?)[\s.!?]*$/i,
  /^(?:not\s+that[,\s]+)(?:look\s+at|focus\s+on|switch\s+to|use|i\s+meant)?\s*(.+?)[\s.!?]*$/i,
  /^(?:actually[,\s]+)(?:look\s+at|focus\s+on|switch\s+to|use|it(?:'s|\s+is))\s+(.+?)[\s.!?]*$/i,
];

const PersistedTargetSchema = z.object({
  id: z.string().min(1).max(300),
  kind: z.enum(["unreal_project", "ide_selection", "ide_file", "browser_tab", "window"]),
  label: z.string().min(1).max(240),
  app: z.string().max(120),
  projectPath: z.string().max(1024).optional(),
  projectName: z.string().max(160).optional(),
  file: z.string().max(1024).optional(),
  relativeFile: z.string().max(1024).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  symbol: z.string().max(240).optional(),
  selectionPreview: z.string().max(240).optional(),
  url: z.string().max(1024).optional(),
  source: z.enum([
    "active_window",
    "ide_bridge",
    "browser_bridge",
    "unreal_discovery",
    "user_correction",
  ]),
  capturedAt: z.string(),
  pinned: z.boolean(),
});

const PersistedStateSchema = z.object({
  version: z.literal(1),
  pinnedTarget: PersistedTargetSchema.nullable().default(null),
  preferredProjects: z.array(z.string().max(1024)).max(24).default([]),
  updatedAt: z.string(),
});

export interface ActiveWindowSignal {
  app: string;
  title: string;
  windowId?: string;
  pid?: number;
}

export interface BrowserTabSignal {
  title: string;
  url: string;
  app?: string;
  incognito?: boolean;
}

export interface UnrealBuildFocusInput {
  projectPath: string;
  file?: string;
  line?: number;
  column?: number;
  symbol?: string;
  app?: string;
}

/** Extra signals a caller has about the request when a project name fits several projects. */
export interface ProjectLookupHints {
  /** Only projects inside one of these folders may be chosen (e.g. the approved workspaces). */
  withinRoots?: readonly string[];
  /** Folders the connected IDE has open (from `IdeBridgeServer.listWorkspaces()`). */
  ideWorkspaces?: readonly string[];
  /** The workspace(s) this request is bound to; one project inside them decides. */
  workspaces?: readonly string[];
}

export interface ActiveProjectHints extends ProjectLookupHints {
  /** More `.uproject` paths that are plausible (e.g. a fresh scan of the IDE's folders). */
  extraProjects?: readonly string[];
}

/** The signals `resolveAmongProjects` may choose by, strongest first. */
export interface ProjectResolutionSignals {
  /** The project of the user's pinned target. */
  pinnedProjectPath?: string | null;
  /** The project enclosing the live IDE cursor (found on disk from the cursor's file). */
  ideProjectPath?: string | null;
  /** Folders the connected IDE has open. */
  ideWorkspaces?: readonly string[];
  /** The workspace(s) the request is bound to. */
  workspaces?: readonly string[];
}

export interface SharedAttentionOptions {
  /** Optional approved workspace roots used for `.uproject` discovery and relative paths. */
  allowedWorkspaces?: readonly string[] | (() => readonly string[]);
  /** Optional durable preferences file (written strictly via `writeFileDurably`). */
  stateFilePath?: string | null;
  /** Astra's own process ID so her own windows are never focused as work windows. */
  ownPid?: number;
  /** Additional app names belonging to Astra herself. */
  ownApps?: readonly string[];
  /** Extra skip list of private apps. */
  skipApps?: () => readonly string[];
  /** Unified ExclusionPolicy for private apps, titles, URLs, and secret paths. */
  exclusionPolicy?: () => ExclusionPolicy | null;
  now?: () => Date;
  onChange?: (state: SharedAttentionState) => void;
}

function cleanText(text: string, maxChars: number): string {
  return plainText(withoutSecrets(text), maxChars);
}

function normalizeForId(value: string): string {
  return value.replace(/\\/g, "/").trim().toLowerCase();
}

function cloneTarget(target: AttentionTarget): AttentionTarget {
  return { ...target };
}

function cloneAmbiguity(ambiguity: ProjectAmbiguity): ProjectAmbiguity {
  return { ...ambiguity, choices: ambiguity.choices.map((c) => ({ ...c })) };
}

function projectNameOf(uprojectPath: string): string {
  return basename(uprojectPath).replace(/\.uproject$/i, "");
}

function insideAnyRoot(path: string, roots: readonly string[] | undefined): boolean {
  return !roots || roots.length === 0 || roots.some((root) => isPathInsideWorkspace(path, root));
}

/** The project lies inside the folder, or the folder lies inside the project's own folder. */
function projectOverlapsFolder(uprojectPath: string, folder: string): boolean {
  return (
    isPathInsideWorkspace(uprojectPath, folder) ||
    isPathInsideWorkspace(folder, dirname(uprojectPath))
  );
}

function sameAmbiguity(a: ProjectAmbiguity | null, b: ProjectAmbiguity | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.question === b.question &&
    a.choices.length === b.choices.length &&
    a.choices.every((c, i) => c.projectPath === b.choices[i]?.projectPath)
  );
}

function folderSegments(uprojectPath: string): string[] {
  return dirname(uprojectPath).replace(/\\/g, "/").split("/").filter(Boolean);
}

/**
 * Short labels that tell projects apart. A project whose name is unique is labelled by its name;
 * projects sharing a name are labelled by the nearest parent folder that differs (`main` vs
 * `experimental`), prefixed with the name when other names are in the list too.
 */
function distinguishingLabels(paths: readonly string[]): string[] {
  const names = paths.map(projectNameOf);
  const segments = paths.map(folderSegments);
  const labels = paths.map((path, i) => {
    const name = names[i] ?? projectNameOf(path);
    const group = names
      .map((n, j) => ({ n, j }))
      .filter(({ n }) => n.toLowerCase() === name.toLowerCase())
      .map(({ j }) => j);
    if (group.length === 1) return cleanText(name, 120);
    const mine = segments[i] ?? [];
    let folder: string | null = null;
    for (let depth = 1; depth <= mine.length && folder === null; depth += 1) {
      const seg = mine[mine.length - depth];
      if (!seg) break;
      const clash = group.some(
        (j) => j !== i && segments[j]?.at(-depth)?.toLowerCase() === seg.toLowerCase(),
      );
      if (!clash) folder = seg;
    }
    const where = folder ?? dirname(path);
    return cleanText(group.length === paths.length ? where : `${name} (${where})`, 120);
  });
  const distinct = new Set(labels.map((l) => l.toLowerCase())).size === labels.length;
  return distinct ? labels : paths.map((p) => cleanText(dirname(p), 240));
}

function joinChoices(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} or ${labels.at(-1) ?? ""}`;
}

/**
 * Builds the "which one?" question for several plausible projects: every candidate with its
 * canonical path and a short distinguishing label, sorted by path so the order is stable.
 */
export function buildProjectAmbiguity(
  paths: readonly string[],
  displayName?: string,
): ProjectAmbiguity {
  const sorted = [...new Set(paths)].sort((a, b) => a.localeCompare(b));
  const names = sorted.map(projectNameOf);
  const first = (names[0] ?? "").toLowerCase();
  const shared = names.every((n) => n.toLowerCase() === first);
  const wanted = displayName?.replace(/\.uproject$/i, "").trim() ?? "";
  const projectName = shared
    ? cleanText(wanted.toLowerCase() === first ? wanted : (names[0] ?? "project"), 120)
    : "project";
  const labels = distinguishingLabels(sorted);
  const choices: ProjectChoice[] = sorted.map((projectPath, i) => ({
    projectPath,
    projectName: names[i] ?? projectNameOf(projectPath),
    label: labels[i] ?? projectPath,
  }));
  const question =
    choices.length <= MAX_SPOKEN_CHOICES
      ? `Which ${projectName}: ${joinChoices(labels)}?`
      : `Which ${projectName}? I found ${choices.length}; the list is on screen.`;
  return { projectName, question, choices };
}

/**
 * Chooses one project among several plausible ones, or reports the ambiguity. Order: the user's
 * pin; a verified IDE association (the IDE cursor's project, or the only candidate in a folder
 * the IDE has open); the only candidate in the request's workspace. Never the first match.
 */
export function resolveAmongProjects(
  paths: readonly string[],
  signals: ProjectResolutionSignals = {},
  displayName?: string,
): ProjectResolution {
  const unique = [...new Set(paths.filter((p) => typeof p === "string" && p.length > 0))];
  if (unique.length === 0) return { status: "none" };
  const only = unique[0];
  if (unique.length === 1 && only) {
    return { status: "resolved", projectPath: only, via: "only_match" };
  }

  const pinned = signals.pinnedProjectPath;
  if (pinned && unique.includes(pinned)) {
    return { status: "resolved", projectPath: pinned, via: "pin" };
  }
  const ideProject = signals.ideProjectPath;
  if (ideProject && unique.includes(ideProject)) {
    return { status: "resolved", projectPath: ideProject, via: "ide" };
  }
  const inFolders = (folders: readonly string[] | undefined): string[] =>
    folders && folders.length > 0
      ? unique.filter((p) => folders.some((folder) => projectOverlapsFolder(p, folder)))
      : [];
  const [inIde, ...moreInIde] = inFolders(signals.ideWorkspaces);
  if (inIde && moreInIde.length === 0) {
    return { status: "resolved", projectPath: inIde, via: "ide" };
  }
  const [inWorkspace, ...moreInWorkspace] = inFolders(signals.workspaces);
  if (inWorkspace && moreInWorkspace.length === 0) {
    return { status: "resolved", projectPath: inWorkspace, via: "workspace" };
  }
  return { status: "ambiguous", ambiguity: buildProjectAmbiguity(unique, displayName) };
}

/** Matches a reply such as `main`, `the experimental one`, or a full path to one pending choice. */
export function matchProjectChoice(
  ambiguity: ProjectAmbiguity,
  reply: string,
): ProjectChoice | null {
  // Each trailing run is matched only where it starts (`(?<!x)x+$`), so a long run that stops
  // short of the end costs linear time, not a retry from every character of it.
  const text = reply
    .trim()
    .replace(/^["'`]+|(?<!["'`])["'`]+$/g, "")
    .replace(/(?<![\s.!?])[\s.!?]+$/, "")
    .trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  const core = lower
    .replace(/^the\s+/, "")
    .replace(/(?<!\s)\s+(?:one|project|folder|worktree|copy|version)$/, "")
    .trim();
  const hits = ambiguity.choices.filter((choice) => {
    if (choice.projectPath === text || choice.projectPath.toLowerCase() === lower) return true;
    const label = choice.label.toLowerCase();
    const name = choice.projectName.toLowerCase();
    const forms = [label, `${label} ${name}`, `${name} ${label}`, `${name} in ${label}`];
    return forms.includes(core);
  });
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

function ambiguityReason(ambiguity: ProjectAmbiguity): string {
  const what =
    ambiguity.projectName === "project"
      ? `${ambiguity.choices.length} projects match`
      : `${ambiguity.choices.length} projects are named ${ambiguity.projectName}`;
  return `${what}; no pin, open IDE folder, or workspace tells them apart.`;
}

type CandidateMatch = { target: AttentionTarget } | { ambiguity: ProjectAmbiguity } | null;

/**
 * Extracts the Unreal project name from an Unreal Editor window title, or `null` if the
 * window is not an Unreal Editor project window.
 */
export function parseUnrealEditorWindowTitle(app: string, title: string): string | null {
  const cleanTitle = title.trim();
  const isUnrealApp = UNREAL_APP_RE.test(app);
  const suffixMatch = UNREAL_TITLE_SUFFIX_RE.exec(cleanTitle);
  if (suffixMatch?.[1]) {
    let raw = suffixMatch[1].trim();
    // Handle "<Level> - <Project> - Unreal Editor" -> prefer the rightmost segment before Unreal Editor
    if (raw.includes(" - ")) {
      const parts = raw
        .split(/\s+-\s+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const candidate = parts.at(-1);
      if (candidate) raw = candidate;
    }
    raw = raw.replace(/\.uproject$/i, "").trim();
    if (raw && !/^unreal\s+project\s+browser$/i.test(raw)) {
      return cleanText(raw, 120);
    }
  }
  const prefixMatch = UNREAL_TITLE_PREFIX_RE.exec(cleanTitle);
  if (prefixMatch?.[1]) {
    const raw = prefixMatch[1].replace(/\.uproject$/i, "").trim();
    if (raw && !/^unreal\s+project\s+browser$/i.test(raw)) {
      return cleanText(raw, 120);
    }
  }
  if (isUnrealApp && cleanTitle) {
    const firstSeg = cleanTitle
      .split(/\s+[-—]\s+/)[0]
      ?.replace(/\.uproject$/i, "")
      .trim();
    if (firstSeg && !/^unreal/i.test(firstSeg)) {
      return cleanText(firstSeg, 120);
    }
  }
  return null;
}

/**
 * Discovers `.uproject` files within the given approved workspace roots (bounded depth,
 * skipping build/VCS directories and symlinks escaping roots).
 */
export function discoverUnrealProjectsInRoots(roots: readonly string[]): string[] {
  const found = new Set<string>();
  let visited = 0;

  for (const rawRoot of roots) {
    if (!rawRoot || !isAbsolute(rawRoot)) continue;
    const canonRoot = resolveCanonicalPathSync(resolve(rawRoot));
    if (canonRoot.loop || !existsSync(canonRoot.path)) continue;
    let rootStat;
    try {
      rootStat = statSync(canonRoot.path);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    const stack: Array<{ dir: string; depth: number }> = [{ dir: canonRoot.path, depth: 0 }];
    while (stack.length > 0 && visited < MAX_SCAN_ENTRIES) {
      const next = stack.pop();
      if (!next) break;
      let entries;
      try {
        entries = readdirSync(next.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > MAX_SCAN_ENTRIES) break;
        const full = join(next.dir, entry.name);
        if (entry.isFile() && entry.name.toLowerCase().endsWith(".uproject")) {
          if (isPathInsideWorkspace(full, canonRoot.path)) {
            const canonFile = resolveCanonicalPathSync(full);
            if (!canonFile.loop && isPathInsideWorkspace(canonFile.path, canonRoot.path)) {
              found.add(canonFile.path);
            }
          }
          continue;
        }
        if (
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          next.depth < MAX_SCAN_DEPTH &&
          !SKIP_SCAN_DIRS.has(entry.name)
        ) {
          stack.push({ dir: full, depth: next.depth + 1 });
        }
      }
    }
  }

  return [...found].sort((a, b) => a.localeCompare(b));
}

/**
 * Walks upward from a source file path (bounded inside `allowedRoots`) to find an enclosing
 * Unreal `.uproject` file, if any.
 */
export function findEnclosingUnrealProject(
  filePath: string,
  allowedRoots: readonly string[],
): string | null {
  const canonFile = resolveCanonicalPathSync(resolve(filePath));
  if (canonFile.loop) return null;
  let dir = dirname(canonFile.path);
  for (let step = 0; step < 8; step += 1) {
    if (allowedRoots.length > 0 && !allowedRoots.some((root) => isPathInsideWorkspace(dir, root))) {
      break;
    }
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      const uproj = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith(".uproject"));
      if (uproj) {
        const full = join(dir, uproj.name);
        const canonProj = resolveCanonicalPathSync(full);
        if (!canonProj.loop) return canonProj.path;
      }
    } catch {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export class SharedAttention {
  private readonly options: SharedAttentionOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly listeners = new Set<(state: SharedAttentionState) => void>();
  /** lower projectName -> every canon `.uproject` path with that name (never collapsed to one). */
  private readonly projectsByName = new Map<string, string[]>();
  /** Candidate IDs found only by scanning disk, never focused, so they carry no "active" signal. */
  private readonly discoveryOnlyIds = new Set<string>();
  /** Folders the connected IDE reported open at the last `syncFromIdeBridge`. */
  private ideWorkspaces: string[] = [];
  /**
   * The project enclosing the IDE's live cursor, set only from a real cursor (never from
   * Astra's own build context) and cleared when the bridge reports no cursor.
   */
  private ideCursorProject: string | null = null;
  /** The pending "which one?" question, if a name fitted several projects. */
  private ambiguity: ProjectAmbiguity | null = null;
  /** True when the most recently focused desktop window was excluded/private (suppresses gaze). */
  private lastActiveWindowExcluded = false;
  /** When the pending question was last asked (ms, from the injectable clock). */
  private ambiguityAskedAtMs = 0;

  private liveTarget: AttentionTarget | null = null;
  private pinnedTarget: AttentionTarget | null = null;
  private latestIdeTarget: AttentionTarget | null = null;
  private candidates: AttentionTarget[] = [];
  private updatedAt: string;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly unifiedBindings: UnifiedTargetBindingRegistry;
  private taskRevision = 0;

  /** What the windows, files and pages he looked at are called. */
  readonly words: WordsKept = allWords(
    listOfWords<AttentionTarget>({
      all: () =>
        [this.pinnedTarget, this.liveTarget, this.latestIdeTarget, ...this.candidates].filter(
          (target) => target !== null,
        ),
      words: (at) => [
        ...[at.label, at.windowTitle, at.windowId, at.url, at.selectionPreview, at.symbol],
        ...[at.file, at.relativeFile, at.projectPath, at.projectName],
      ],
      at: (target) => target.capturedAt,
      remove: (gone) => {
        const left = (target: AttentionTarget | null): AttentionTarget | null =>
          target !== null && gone.has(target) ? null : target;
        this.pinnedTarget = left(this.pinnedTarget);
        this.liveTarget = left(this.liveTarget);
        this.latestIdeTarget = left(this.latestIdeTarget);
        this.candidates = this.candidates.filter((target) => !gone.has(target));
        this.ambiguity = null;
        this.emitChange();
      },
      save: () => this.save(),
    }),
    {
      find: (erased) => this.unifiedBindings.words.find(erased),
      drop: (erased) => this.unifiedBindings.words.drop(erased),
    },
  );

  constructor(options: SharedAttentionOptions = {}) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    this.updatedAt = this.now().toISOString();
    this.unifiedBindings = new UnifiedTargetBindingRegistry({
      exclusionPolicy: options.exclusionPolicy,
      nowMs: () => this.now().getTime(),
    });
    this.refreshDiscoveredProjects();
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private getAllowedWorkspaces(): string[] {
    const src = this.options.allowedWorkspaces;
    const raw = typeof src === "function" ? src() : (src ?? []);
    const out: string[] = [];
    for (const dir of raw) {
      if (typeof dir !== "string" || !dir.trim()) continue;
      const canon = resolveCanonicalPathSync(resolve(dir));
      if (!canon.loop && existsSync(canon.path)) {
        out.push(canon.path);
      }
    }
    return [...new Set(out)];
  }

  private isOwnWindow(app: string, pid?: number): boolean {
    if (typeof pid === "number" && pid > 0 && pid === this.ownPid) return true;
    const lower = app.trim().toLowerCase();
    return this.ownApps.some((own) => lower === own || lower.endsWith(`.${own}`));
  }

  private isExcluded(input: {
    app?: string;
    title?: string;
    url?: string;
    path?: string;
  }): boolean {
    const skip = this.options.skipApps?.() ?? [];
    const policy = this.options.exclusionPolicy?.() ?? null;
    if (policy?.isExcluded(input) === true) return true;
    if (input.app && isPrivateAppName(input.app)) return true;
    if (
      input.app &&
      skip.some(
        (s) => s.trim().length > 0 && input.app?.toLowerCase().includes(s.trim().toLowerCase()),
      )
    ) {
      return true;
    }
    if (
      input.title &&
      (CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(input.title) ||
        isPrivateWindowTitle(input.title) ||
        isBankingWindowTitle(input.title))
    ) {
      return true;
    }
    if (input.app || input.title) {
      if (isPrivate({ app: input.app ?? "", title: input.title ?? "" }, skip)) return true;
    }
    if (input.url && isBankPage(input.url)) return true;
    return false;
  }

  subscribe(listener: (state: SharedAttentionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    this.settleAmbiguity();
    this.updatedAt = this.now().toISOString();
    const snap = this.getState();
    this.options.onChange?.(snap);
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /** Returns the current live `SharedAttentionState` snapshot. */
  getState(): SharedAttentionState {
    const current = this.pinnedTarget
      ? cloneTarget({ ...this.pinnedTarget, pinned: true })
      : this.liveTarget
        ? cloneTarget({ ...this.liveTarget, pinned: false })
        : null;
    const pinned = this.pinnedTarget ? cloneTarget({ ...this.pinnedTarget, pinned: true }) : null;
    const question = this.pendingAmbiguity();
    const candidates = this.candidates.map((c) =>
      cloneTarget({
        ...c,
        pinned: Boolean(this.pinnedTarget && this.pinnedTarget.id === c.id),
      }),
    );
    return {
      current,
      candidates,
      pinnedTarget: pinned,
      ambiguity: question ? cloneAmbiguity(question) : null,
      updatedAt: this.updatedAt,
    };
  }

  private upsertCandidate(target: AttentionTarget): void {
    this.discoveryOnlyIds.delete(target.id);
    const idx = this.candidates.findIndex((c) => c.id === target.id);
    if (idx >= 0) {
      this.candidates.splice(idx, 1);
    }
    this.candidates.unshift(cloneTarget(target));
    if (this.candidates.length > MAX_CANDIDATES) {
      // Never evict the currently pinned target
      const pinnedId = this.pinnedTarget?.id;
      while (this.candidates.length > MAX_CANDIDATES) {
        const last = this.candidates[this.candidates.length - 1];
        if (last && last.id === pinnedId) {
          this.candidates.splice(this.candidates.length - 2, 1);
        } else {
          this.candidates.pop();
        }
      }
    }
  }

  private applyLiveObservation(target: AttentionTarget): AttentionTarget {
    this.upsertCandidate(target);
    this.liveTarget = cloneTarget(target);
    // When pinned, external window/tab/cursor switches NEVER displace `pinnedTarget`.
    this.emitChange();
    return this.getState().current ?? cloneTarget(target);
  }

  /** Discovers `.uproject` files under allowed workspaces and registers them as switchable candidates. */
  refreshDiscoveredProjects(extraRoots: readonly string[] = []): string[] {
    const roots = [...new Set([...this.getAllowedWorkspaces(), ...extraRoots])];
    const projects = discoverUnrealProjectsInRoots(roots);
    for (const projPath of projects) {
      this.registerUnrealProject(projPath, false);
    }
    return projects;
  }

  /** Registers an Unreal `.uproject` path so window titles and user corrections resolve to it cleanly. */
  registerUnrealProject(uprojectPath: string, makeCurrent = false): AttentionTarget | null {
    if (!uprojectPath || !uprojectPath.toLowerCase().endsWith(".uproject")) return null;
    const canon = resolveCanonicalPathSync(resolve(uprojectPath));
    if (canon.loop) return null;
    if (this.isExcluded({ path: canon.path })) return null;
    const allowed = this.getAllowedWorkspaces();
    if (allowed.length > 0 && !allowed.some((root) => isPathInsideWorkspace(canon.path, root))) {
      return null;
    }

    const fileName = basename(canon.path);
    const projectName = fileName.replace(/\.uproject$/i, "");
    this.rememberProject(canon.path);

    const target: AttentionTarget = {
      id: `unreal:${normalizeForId(canon.path)}`,
      kind: "unreal_project",
      label: fileName,
      app: "Unreal Editor",
      projectPath: canon.path,
      projectName,
      source: "unreal_discovery",
      capturedAt: this.now().toISOString(),
      pinned: false,
    };

    const existing = this.candidates.find((c) => c.id === target.id);
    if (!existing) {
      this.candidates.push(target);
      this.discoveryOnlyIds.add(target.id);
      if (this.candidates.length > MAX_CANDIDATES) {
        this.candidates.length = MAX_CANDIDATES;
      }
    }
    if (makeCurrent) {
      return this.applyLiveObservation(target);
    }
    return existing ? cloneTarget(existing) : target;
  }

  private rememberProject(canonPath: string): void {
    const key = projectNameOf(canonPath).toLowerCase();
    const paths = this.projectsByName.get(key);
    if (!paths) {
      this.projectsByName.set(key, [canonPath]);
    } else if (!paths.includes(canonPath)) {
      paths.push(canonPath);
    }
  }

  private knownProjects(): string[] {
    return [...new Set([...this.projectsByName.values()].flat())];
  }

  /**
   * Resolves a project name (case-insensitive) to one `.uproject` path, or reports that several
   * fit. A loose match ("Orbit" for "OrbitGame") is only tried when no exact name exists, and
   * counts every loosely matching project.
   */
  resolveProjectByName(projectName: string, hints: ProjectLookupHints = {}): ProjectResolution {
    const wanted = projectName.replace(/\.uproject$/i, "").trim();
    const key = wanted.toLowerCase();
    if (!key) return { status: "none" };
    // Rescan first so a same-name worktree created since the last scan is not missed.
    this.refreshDiscoveredProjects();
    const usable = (p: string): boolean => existsSync(p) && insideAnyRoot(p, hints.withinRoots);
    let paths = (this.projectsByName.get(key) ?? []).filter(usable);
    if (paths.length === 0) {
      paths = [...this.projectsByName]
        .filter(([name]) => name.includes(key) || key.includes(name))
        .flatMap(([, list]) => list)
        .filter(usable);
    }
    return this.resolveProjectAmong(paths, hints, wanted);
  }

  /** Chooses among `.uproject` paths by this instance's pin and IDE signals plus `hints`. */
  resolveProjectAmong(
    paths: readonly string[],
    hints: ProjectLookupHints = {},
    displayName?: string,
  ): ProjectResolution {
    return resolveAmongProjects(
      paths.filter((p) => insideAnyRoot(p, hints.withinRoots)),
      {
        pinnedProjectPath: this.pinnedTarget?.projectPath ?? null,
        ideProjectPath: this.ideCursorProject,
        ideWorkspaces: [...this.ideWorkspaces, ...(hints.ideWorkspaces ?? [])],
        workspaces: hints.workspaces ?? [],
      },
      displayName,
    );
  }

  /**
   * Resolves a discovered `.uproject` path by project name (case-insensitive). Returns `null`
   * when no project fits or when several do and nothing decides between them.
   */
  findProjectByName(projectName: string): string | null {
    const res = this.resolveProjectByName(projectName);
    return res.status === "resolved" ? res.projectPath : null;
  }

  /** Lists all known `.uproject` paths (from allowed roots and registered targets). */
  listKnownUnrealProjects(): string[] {
    this.refreshDiscoveredProjects();
    return this.knownProjects();
  }

  /**
   * Resolves which Unreal project a request is about, strongest signal first: the pinned target,
   * the current target, then the most recently focused target that carries a project. With none
   * of those, every known project (plus `hints.extraProjects`) is a candidate, and only a pin, a
   * verified IDE association, or a unique workspace match may choose; otherwise it is ambiguous.
   */
  resolveActiveProject(hints: ActiveProjectHints = {}): ProjectResolution {
    const inRoots = (p: string): boolean => insideAnyRoot(p, hints.withinRoots);
    const enclosingRoots = [...(hints.withinRoots ?? []), ...(hints.ideWorkspaces ?? [])];
    const focused: Array<{ target: AttentionTarget | null; via: ProjectResolutionVia }> = [
      { target: this.pinnedTarget, via: "pin" },
      { target: this.liveTarget, via: "focus" },
      ...this.candidates
        .filter((c) => !this.discoveryOnlyIds.has(c.id))
        .map((c) => ({ target: c, via: "focus" as const })),
    ];
    for (const { target, via } of focused) {
      if (!target) continue;
      if (target.projectPath) {
        if (inRoots(target.projectPath) && existsSync(target.projectPath)) {
          return { status: "resolved", projectPath: target.projectPath, via };
        }
        continue;
      }
      if (target.projectName) {
        const byName = this.resolveProjectByName(target.projectName, hints);
        if (byName.status !== "none") return byName;
      }
      if (target.file) {
        const enclosing = findEnclosingUnrealProject(target.file, enclosingRoots);
        if (enclosing && inRoots(enclosing)) {
          return { status: "resolved", projectPath: enclosing, via };
        }
      }
    }
    const pool = [...new Set([...this.knownProjects(), ...(hints.extraProjects ?? [])])].filter(
      (p) => existsSync(p) && inRoots(p),
    );
    return this.resolveProjectAmong(pool, hints);
  }

  /** Records a "which one?" question asked by a resolver outside this class (the build watcher). */
  recordProjectAmbiguity(ambiguity: ProjectAmbiguity): void {
    this.askAmbiguity(ambiguity);
    this.emitChange();
  }

  /** Opens (or re-asks, renewing its lifetime) a "which one?" question. */
  private askAmbiguity(ambiguity: ProjectAmbiguity): void {
    this.ambiguity = cloneAmbiguity(ambiguity);
    this.ambiguityAskedAtMs = this.now().getTime();
  }

  /** The pending question, or `null` once it has outlived `PROJECT_QUESTION_LIFETIME_MS`. */
  private pendingAmbiguity(): ProjectAmbiguity | null {
    if (!this.ambiguity) return null;
    const age = this.now().getTime() - this.ambiguityAskedAtMs;
    return age > PROJECT_QUESTION_LIFETIME_MS ? null : this.ambiguity;
  }

  /**
   * Drops the pending question once something now decides it (a pin, the IDE, or all but one
   * candidate gone). Returns whether it changed.
   */
  private settleAmbiguity(): boolean {
    const pending = this.pendingAmbiguity();
    if (!pending) {
      // Nothing pending, or the question expired: drop it.
      const had = this.ambiguity !== null;
      this.ambiguity = null;
      return had;
    }
    const paths = pending.choices.map((c) => c.projectPath).filter((p) => existsSync(p));
    const res = this.resolveProjectAmong(paths, {}, pending.projectName);
    const next = res.status === "ambiguous" ? res.ambiguity : null;
    if (sameAmbiguity(pending, next)) return false;
    this.ambiguity = next;
    return true;
  }

  /** Binds a name-only Unreal target (from a window title) to its project, if exactly one fits. */
  private bindNameOnlyTarget(
    target: AttentionTarget,
  ): { target: AttentionTarget } | { ambiguity: ProjectAmbiguity } {
    if (target.kind !== "unreal_project" || target.projectPath || !target.projectName) {
      return { target };
    }
    const res = this.resolveProjectByName(target.projectName);
    if (res.status === "ambiguous") return { ambiguity: res.ambiguity };
    if (res.status === "none") return { target };
    return {
      target: {
        ...target,
        id: `unreal:${normalizeForId(res.projectPath)}`,
        label: basename(res.projectPath),
        projectPath: res.projectPath,
      },
    };
  }

  /**
   * The Unreal candidate "this project" means when focus is elsewhere: the most recently focused
   * one; failing that, the only known project, or the one a pin or the IDE picks out.
   */
  private pickUnrealCandidate(): CandidateMatch {
    const focused = this.candidates.find(
      (c) => c.kind === "unreal_project" && !this.discoveryOnlyIds.has(c.id),
    );
    if (focused) return { target: focused };
    const res = this.resolveProjectAmong(this.knownProjects().filter((p) => existsSync(p)));
    if (res.status === "ambiguous") return { ambiguity: res.ambiguity };
    if (res.status === "none") return null;
    const target = this.registerUnrealProject(res.projectPath, false);
    return target ? { target } : null;
  }

  private ambiguousResolution(ambiguity: ProjectAmbiguity, deictic: boolean): DeicticResolution {
    const changed = !sameAmbiguity(this.pendingAmbiguity(), ambiguity);
    this.askAmbiguity(ambiguity);
    if (changed) this.emitChange();
    return {
      resolved: false,
      deictic,
      intent: "resolve",
      target: null,
      summary: ambiguity.question,
      pinned: false,
      candidates: this.getState().candidates,
      reason: ambiguityReason(ambiguity),
      ambiguity: cloneAmbiguity(ambiguity),
    };
  }

  /**
   * Ingests an active desktop window signal (strictly structured metadata: app, title, windowId).
   * Rejects private/excluded windows and Astra's own windows.
   */
  observeActiveWindow(signal: ActiveWindowSignal): AttentionTarget | null {
    if (!signal.app && !signal.title) return null;
    if (this.isOwnWindow(signal.app, signal.pid)) return null;
    if (this.isExcluded({ app: signal.app, title: signal.title })) {
      this.lastActiveWindowExcluded = true;
      return null;
    }
    this.lastActiveWindowExcluded = false;

    const appClean = cleanText(signal.app || "Window", 80);
    const titleClean = cleanText(signal.title || appClean, MAX_LABEL_CHARS);
    const nowIso = this.now().toISOString();

    // 1. Unreal Editor window recognition
    const unrealProjName = parseUnrealEditorWindowTitle(signal.app, signal.title);
    if (unrealProjName) {
      // The title carries only a name; several same-name projects leave the target unbound.
      const byName = this.resolveProjectByName(unrealProjName);
      const projectPath = byName.status === "resolved" ? byName.projectPath : undefined;
      // Focus on an ambiguous project asks; focus on one that resolves ends any pending question.
      if (byName.status === "ambiguous") this.askAmbiguity(byName.ambiguity);
      else if (projectPath) this.ambiguity = null;
      const targetId = projectPath
        ? `unreal:${normalizeForId(projectPath)}`
        : `unreal:name:${unrealProjName.toLowerCase()}`;
      const existing = this.candidates.find((c) => c.id === targetId);
      const target: AttentionTarget = {
        id: targetId,
        kind: "unreal_project",
        label: projectPath ? basename(projectPath) : `${unrealProjName}.uproject`,
        app: "Unreal Editor",
        projectName: unrealProjName,
        ...(projectPath ? { projectPath } : {}),
        ...(existing?.file ? { file: existing.file } : {}),
        ...(existing?.relativeFile ? { relativeFile: existing.relativeFile } : {}),
        ...(existing?.line ? { line: existing.line } : {}),
        ...(existing?.column ? { column: existing.column } : {}),
        ...(existing?.symbol ? { symbol: existing.symbol } : {}),
        ...(signal.windowId ? { windowId: signal.windowId } : {}),
        windowTitle: titleClean,
        source: "active_window",
        capturedAt: nowIso,
        pinned: false,
      };
      return this.applyLiveObservation(target);
    }

    // 2. VS Code / IDE window recognition — enrich with live IDE cursor if available
    if (IDE_APP_RE.test(signal.app) || /Visual Studio Code|VSCodium|Cursor/i.test(signal.title)) {
      if (this.latestIdeTarget) {
        const enriched: AttentionTarget = {
          ...this.latestIdeTarget,
          app: appClean || this.latestIdeTarget.app,
          ...(signal.windowId ? { windowId: signal.windowId } : {}),
          windowTitle: titleClean,
          capturedAt: nowIso,
          pinned: false,
        };
        return this.applyLiveObservation(enriched);
      }
      const target: AttentionTarget = {
        id: `window:${normalizeForId(appClean)}:${normalizeForId(signal.windowId || titleClean)}`,
        kind: "window",
        label: titleClean,
        app: appClean,
        ...(signal.windowId ? { windowId: signal.windowId } : {}),
        windowTitle: titleClean,
        source: "active_window",
        capturedAt: nowIso,
        pinned: false,
      };
      return this.applyLiveObservation(target);
    }

    // 3. Browser window (fallback if browser-bridge hasn't sent URL yet)
    if (BROWSER_APP_RE.test(signal.app)) {
      const existingTab = this.candidates.find(
        (c) =>
          c.kind === "browser_tab" &&
          titleClean.toLowerCase().includes(c.label.toLowerCase().slice(0, 24)),
      );
      const target: AttentionTarget = {
        id: existingTab?.id ?? `browser:${normalizeForId(signal.windowId || titleClean)}`,
        kind: "browser_tab",
        label: existingTab?.label ?? titleClean,
        app: appClean,
        ...(existingTab?.url ? { url: existingTab.url } : {}),
        ...(signal.windowId ? { windowId: signal.windowId } : {}),
        windowTitle: titleClean,
        source: existingTab ? existingTab.source : "active_window",
        capturedAt: nowIso,
        pinned: false,
      };
      return this.applyLiveObservation(target);
    }

    // 4. Generic desktop window
    const target: AttentionTarget = {
      id: `window:${normalizeForId(appClean)}:${normalizeForId(signal.windowId || titleClean)}`,
      kind: "window",
      label: titleClean,
      app: appClean,
      ...(signal.windowId ? { windowId: signal.windowId } : {}),
      windowTitle: titleClean,
      source: "active_window",
      capturedAt: nowIso,
      pinned: false,
    };
    return this.applyLiveObservation(target);
  }

  /** Extracts the active non-minimized window from a `DesktopLayout` and observes it. */
  observeDesktopLayout(layout: DesktopLayout): AttentionTarget | null {
    const activeWin: WindowDetail | undefined = layout.windows.find(
      (w) => w.active && !w.minimized && w.width > 0 && w.height > 0,
    );
    if (!activeWin) return null;
    return this.observeActiveWindow({
      app: activeWin.app,
      title: activeWin.title,
      windowId: activeWin.id,
      pid: activeWin.pid,
    });
  }

  /** Ingests structured browser tab metadata from `browser-bridge` (excluding private/banking tabs). */
  observeBrowserTab(tab: BrowserTabSignal): AttentionTarget | null {
    if (tab.incognito) return null;
    if (!tab.url && !tab.title) return null;
    if (this.isExcluded({ app: tab.app ?? "Browser", title: tab.title, url: tab.url })) {
      return null;
    }
    const safeUrl = withoutSecrets(tab.url.trim()).slice(0, 1024);
    const label = cleanText(tab.title || safeUrl, MAX_LABEL_CHARS);
    const app = cleanText(tab.app || "Browser", 60);
    const target: AttentionTarget = {
      id: `browser:${normalizeForId(safeUrl || label)}`,
      kind: "browser_tab",
      label,
      app,
      ...(safeUrl ? { url: safeUrl } : {}),
      source: "browser_bridge",
      capturedAt: this.now().toISOString(),
      pinned: false,
    };
    return this.applyLiveObservation(target);
  }

  /** Ingests live cursor / selection context from `IdeBridgeServer`. */
  observeIdeCursor(
    cursor: IdeCursorContext,
    options?: { workspace?: string; app?: string },
  ): AttentionTarget | null {
    if (!cursor.file) return null;
    const canonFile = resolveCanonicalPathSync(resolve(cursor.file));
    if (canonFile.loop) return null;
    if (this.isExcluded({ app: options?.app ?? "VS Code", path: canonFile.path })) return null;

    const allowed = this.getAllowedWorkspaces();
    const projectPath = findEnclosingUnrealProject(canonFile.path, allowed) ?? undefined;
    const projectName = projectPath ? basename(projectPath).replace(/\.uproject$/i, "") : undefined;
    if (projectPath) {
      this.registerUnrealProject(projectPath, false);
    }

    const baseRoot = projectPath
      ? dirname(projectPath)
      : options?.workspace
        ? resolveCanonicalPathSync(resolve(options.workspace)).path
        : allowed.find((root) => isPathInsideWorkspace(canonFile.path, root));
    const relFile =
      baseRoot && isPathInsideWorkspace(canonFile.path, baseRoot)
        ? relative(baseRoot, canonFile.path).replace(/\\/g, "/")
        : basename(canonFile.path);

    const trimmedSelection = cursor.selection ? cleanText(cursor.selection, MAX_PREVIEW_CHARS) : "";
    const kind: AttentionTargetKind = trimmedSelection.length > 0 ? "ide_selection" : "ide_file";
    const symbolName = cursor.symbol?.name
      ? cleanText(cursor.symbol.name, 160)
      : cursor.enclosingSymbol?.name
        ? cleanText(cursor.enclosingSymbol.name, 160)
        : undefined;

    const target: AttentionTarget = {
      id: `ide:${normalizeForId(canonFile.path)}`,
      kind,
      label: relFile,
      app: cleanText(options?.app || "VS Code", 60),
      ...(projectPath ? { projectPath } : {}),
      ...(projectName ? { projectName } : {}),
      file: canonFile.path,
      relativeFile: relFile,
      line: Math.max(1, Math.round(cursor.line)),
      column: Math.max(1, Math.round(cursor.column)),
      ...(symbolName ? { symbol: symbolName } : {}),
      ...(trimmedSelection ? { selectionPreview: trimmedSelection } : {}),
      source: "ide_bridge",
      capturedAt: this.now().toISOString(),
      pinned: false,
    };

    this.latestIdeTarget = cloneTarget(target);
    this.ideCursorProject = projectPath ?? null;
    // The cursor is in one known project: focus has moved there, so any pending question ends.
    if (projectPath) this.ambiguity = null;
    return this.applyLiveObservation(target);
  }

  /** Pulls live workspaces & cursor context from an `IdeBridgeServer` without broad screen capture. */
  async syncFromIdeBridge(
    bridge: Pick<IdeBridgeServer, "listWorkspaces" | "getCursorContext">,
    workspace?: string,
  ): Promise<AttentionTarget | null> {
    const workspaces = bridge.listWorkspaces();
    this.ideWorkspaces = [
      ...new Set(
        workspaces
          .map((ws) => resolveCanonicalPathSync(resolve(ws)))
          .filter((c) => !c.loop)
          .map((c) => c.path),
      ),
    ];
    if (workspaces.length > 0) {
      this.refreshDiscoveredProjects(workspaces);
    }
    if (this.settleAmbiguity()) this.emitChange();
    const res = await bridge
      .getCursorContext({
        ...(workspace ? { workspace } : {}),
        includeHover: false,
        includeDefinitions: false,
      })
      .catch(() => null);
    if (!res?.ok || !res.cursor) {
      // No live cursor: an earlier cursor no longer verifies which project is open.
      if (this.ideCursorProject) {
        this.ideCursorProject = null;
        this.emitChange();
      }
      return this.getState().current;
    }
    return this.observeIdeCursor(res.cursor, { ...(workspace ? { workspace } : {}) });
  }

  /**
   * Updates the Unreal project + failing source file:line context (for example when diagnosing
   * a red Unreal build). Honors any unrelated pinned target unless `forceUpdatePin` is true.
   * A `background` update (the build watcher) never answers a pending "which one?" question:
   * while one is pending it refreshes the candidates but leaves the question and focus alone.
   */
  setUnrealBuildContext(
    input: UnrealBuildFocusInput,
    options?: { forceUpdatePin?: boolean; background?: boolean },
  ): AttentionTarget | null {
    const canonProj = resolveCanonicalPathSync(resolve(input.projectPath));
    if (canonProj.loop) return null;
    if (this.isExcluded({ path: canonProj.path })) return null;
    const projectDir = dirname(canonProj.path);
    const fileName = basename(canonProj.path);
    const projectName = fileName.replace(/\.uproject$/i, "");
    this.rememberProject(canonProj.path);
    const holdFocus = options?.background === true && this.pendingAmbiguity() !== null;
    // Otherwise focus moves to this (already resolved) project, which ends any pending question.
    if (!holdFocus) this.ambiguity = null;

    let fileCanon: string | undefined;
    let relFile: string | undefined;
    if (input.file) {
      const absFile = isAbsolute(input.file) ? input.file : join(projectDir, input.file);
      const canon = resolveCanonicalPathSync(resolve(absFile));
      if (!canon.loop && !this.isExcluded({ path: canon.path })) {
        fileCanon = canon.path;
        relFile = isPathInsideWorkspace(canon.path, projectDir)
          ? relative(projectDir, canon.path).replace(/\\/g, "/")
          : basename(canon.path);
      }
    }

    const nowIso = this.now().toISOString();
    const projectTarget: AttentionTarget = {
      id: `unreal:${normalizeForId(canonProj.path)}`,
      kind: "unreal_project",
      label: fileName,
      app: cleanText(input.app || "Unreal Editor", 60),
      projectPath: canonProj.path,
      projectName,
      ...(fileCanon ? { file: fileCanon } : {}),
      ...(relFile ? { relativeFile: relFile } : {}),
      ...(typeof input.line === "number" && input.line > 0 ? { line: Math.round(input.line) } : {}),
      ...(typeof input.column === "number" && input.column > 0
        ? { column: Math.round(input.column) }
        : {}),
      ...(input.symbol ? { symbol: cleanText(input.symbol, 160) } : {}),
      source: "unreal_discovery",
      capturedAt: nowIso,
      pinned: false,
    };

    this.upsertCandidate(projectTarget);

    if (fileCanon) {
      const ideCandidate: AttentionTarget = {
        id: `ide:${normalizeForId(fileCanon)}`,
        kind: "ide_file",
        label: relFile ?? basename(fileCanon),
        app: "VS Code",
        projectPath: canonProj.path,
        projectName,
        file: fileCanon,
        ...(relFile ? { relativeFile: relFile } : {}),
        ...(typeof input.line === "number" && input.line > 0
          ? { line: Math.round(input.line) }
          : {}),
        ...(typeof input.column === "number" && input.column > 0
          ? { column: Math.round(input.column) }
          : {}),
        ...(input.symbol ? { symbol: cleanText(input.symbol, 160) } : {}),
        source: "ide_bridge",
        capturedAt: nowIso,
        pinned: false,
      };
      this.upsertCandidate(ideCandidate);
      if (!holdFocus) this.latestIdeTarget = cloneTarget(ideCandidate);
    }

    if (
      this.pinnedTarget &&
      (options?.forceUpdatePin || this.pinnedTarget.id === projectTarget.id)
    ) {
      this.pinnedTarget = cloneTarget({ ...projectTarget, pinned: true });
      void this.save();
    }
    if (!holdFocus) this.liveTarget = cloneTarget(projectTarget);
    this.emitChange();
    return this.getState().current;
  }

  /**
   * Pins a target by ID, explicit `AttentionTarget`, or the current target (when omitted).
   * Once pinned, `"this"` stays locked even across alt-tabs until `unpinTarget()` is called.
   */
  pinTarget(idOrTarget?: string | AttentionTarget): AttentionTarget | null {
    let matched: CandidateMatch;
    if (typeof idOrTarget === "string") {
      const byId = this.candidates.find((c) => c.id === idOrTarget);
      matched = byId ? { target: byId } : this.matchCandidateByQuery(idOrTarget);
    } else if (idOrTarget && typeof idOrTarget === "object") {
      matched = { target: cloneTarget(idOrTarget) };
    } else {
      const focused =
        this.pinnedTarget ??
        this.liveTarget ??
        this.candidates.find((c) => !this.discoveryOnlyIds.has(c.id));
      // Nothing focused: a project merely found on disk is pinned only if nothing else fits.
      matched = focused
        ? { target: focused }
        : this.projectMatch(
            this.resolveProjectAmong(
              this.candidates.flatMap((c) =>
                this.discoveryOnlyIds.has(c.id) && c.projectPath ? [c.projectPath] : [],
              ),
            ),
          );
    }
    if (matched && "ambiguity" in matched) {
      // Several projects fit: pin nothing and leave the question pending.
      this.askAmbiguity(matched.ambiguity);
      this.emitChange();
      return null;
    }
    const target = matched?.target ?? null;
    if (!target) return null;
    // A window title's name-only target that several projects share cannot be pinned as is.
    const bound = this.bindNameOnlyTarget(target);
    if ("ambiguity" in bound) {
      this.askAmbiguity(bound.ambiguity);
      this.emitChange();
      return null;
    }
    const pinned: AttentionTarget = cloneTarget({ ...bound.target, pinned: true });
    this.pinnedTarget = pinned;
    // An explicit pin is the user's decision: a pending "which one?" question is over.
    this.ambiguity = null;
    this.upsertCandidate(pinned);
    this.emitChange();
    void this.save();
    return cloneTarget(pinned);
  }

  /** Unpins the locked target and resumes live tracking of the latest focused target. */
  unpinTarget(): SharedAttentionState {
    if (!this.pinnedTarget) return this.getState();
    const prevId = this.pinnedTarget.id;
    this.pinnedTarget = null;
    this.candidates = this.candidates.map((c) => (c.id === prevId ? { ...c, pinned: false } : c));
    if (this.liveTarget && this.liveTarget.id === prevId) {
      this.liveTarget = { ...this.liveTarget, pinned: false };
    }
    this.emitChange();
    void this.save();
    return this.getState();
  }

  /** Resolves a project path to its candidate, registering it when it is not listed yet. */
  private projectMatch(res: ProjectResolution): CandidateMatch {
    if (res.status === "ambiguous") return { ambiguity: res.ambiguity };
    if (res.status === "none") return null;
    const target = this.registerUnrealProject(res.projectPath, false);
    return target ? { target } : null;
  }

  private matchCandidateByQuery(query: string): CandidateMatch {
    const clean = query.trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!clean) return null;
    const lower = clean.toLowerCase();

    // 0. An answer to the pending "which one?" question ("main", "the experimental one")
    const pending = this.pendingAmbiguity();
    if (pending) {
      const choice = matchProjectChoice(pending, clean);
      if (choice) {
        const target = this.registerUnrealProject(choice.projectPath, false);
        if (target) return { target };
      }
    }

    // 1. Exact ID match
    const byId = this.candidates.find((c) => c.id.toLowerCase() === lower);
    if (byId) return { target: byId };

    // 2. Exact label / basename / projectName match (respecting kind when query names a .uproject or source file)
    const wantsUnrealProject = lower.endsWith(".uproject");
    const exactMatch = this.candidates.find((c) => {
      const label = c.label.toLowerCase();
      const projName = c.projectName?.toLowerCase();
      const fileBase = c.file ? basename(c.file).toLowerCase() : "";
      const projBase = c.projectPath ? basename(c.projectPath).toLowerCase() : "";
      if (wantsUnrealProject) {
        return (
          c.kind === "unreal_project" &&
          (label === lower ||
            projBase === lower ||
            (projName ? `${projName}.uproject` === lower : false))
        );
      }
      if (c.kind === "unreal_project") {
        return label === lower || projName === lower || projBase === lower;
      }
      return label === lower || fileBase === lower;
    });
    if (exactMatch?.kind === "unreal_project") {
      // A project name may be shared by several projects: resolve the name, not the first hit.
      const byName = this.projectMatch(
        this.resolveProjectByName(exactMatch.projectName ?? projectNameOf(exactMatch.label)),
      );
      return byName ?? { target: exactMatch };
    }
    if (exactMatch) return { target: exactMatch };

    // 3. Substring / path suffix / symbol / URL match (prefer most specific match)
    let best: AttentionTarget[] = [];
    let bestScore = 0;
    for (const c of this.candidates) {
      let score = 0;
      const fields = [
        c.label,
        c.projectName ?? "",
        c.projectPath ?? "",
        c.relativeFile ?? "",
        c.file ?? "",
        c.symbol ?? "",
        c.url ?? "",
        c.app,
      ].map((f) => f.toLowerCase());

      if (fields.some((f) => f && f.endsWith(lower))) score += 10;
      else if (fields.some((f) => f && f.includes(lower))) score += 5;

      // Boost if user explicitly asked for `.uproject` or `.cpp`/`.h`/`.ts`
      if (lower.endsWith(".uproject") && c.kind === "unreal_project") score += 4;
      if (
        /\.(?:cpp|cc|cxx|h|hpp|ts|tsx|js|mjs|py|rs|cs)$/i.test(lower) &&
        (c.kind === "ide_file" || c.kind === "ide_selection")
      ) {
        score += 4;
      }

      if (score > bestScore) {
        bestScore = score;
        best = [c];
      } else if (score > 0 && score === bestScore) {
        best.push(c);
      }
    }
    const [top] = best;
    if (top) {
      // Equally good matches on different projects (two `Orbit`s) are a choice to ask about.
      const tiedProjects = [
        ...new Set(
          best.flatMap((c) =>
            c.kind === "unreal_project" && c.projectPath ? [c.projectPath] : [],
          ),
        ),
      ];
      if (tiedProjects.length > 1) {
        return this.projectMatch(this.resolveProjectAmong(tiedProjects));
      }
      return { target: top };
    }

    // 4. Fallback: check discovered Unreal projects on disk
    return this.projectMatch(this.resolveProjectByName(clean));
  }

  /**
   * Explicitly corrects what Astra thinks `"this"` means (by candidate ID or natural query like
   * `"MyGame.uproject"` or `"PlayerHealth.cpp"`). Pins the corrected target by default so Astra
   * acts on what the user chose even if windows shift.
   */
  correctTarget(
    queryOrId: string,
    options: { pin?: boolean } = {},
  ): {
    ok: boolean;
    target: AttentionTarget | null;
    summary: string;
    reason: string;
    ambiguity?: ProjectAmbiguity;
  } {
    const match = this.matchCandidateByQuery(queryOrId);
    if (match && "ambiguity" in match) {
      // Several projects fit: switch nothing and ask which one.
      const changed = !sameAmbiguity(this.pendingAmbiguity(), match.ambiguity);
      this.askAmbiguity(match.ambiguity);
      if (changed) this.emitChange();
      return {
        ok: false,
        target: null,
        summary: match.ambiguity.question,
        reason: ambiguityReason(match.ambiguity),
        ambiguity: cloneAmbiguity(match.ambiguity),
      };
    }
    const matched = match?.target ?? null;
    if (!matched) {
      return {
        ok: false,
        target: this.getState().current,
        summary: formatAttentionSummary(this.getState().current, this.latestIdeTarget),
        reason: `Could not find a focus candidate matching "${cleanText(queryOrId, 80)}".`,
      };
    }

    const pin = options.pin ?? true;
    const corrected: AttentionTarget = cloneTarget({
      ...matched,
      source: "user_correction",
      capturedAt: this.now().toISOString(),
      pinned: pin,
    });

    this.upsertCandidate(corrected);
    this.liveTarget = cloneTarget(corrected);
    if (pin) {
      this.pinnedTarget = cloneTarget(corrected);
    } else if (this.pinnedTarget) {
      this.pinnedTarget = null;
    }
    // The user named what they meant: a pending "which one?" question is over.
    this.ambiguity = null;
    this.emitChange();
    void this.save();

    const paired = corrected.kind === "unreal_project" ? this.latestIdeTarget : null;
    return {
      ok: true,
      target: cloneTarget(corrected),
      summary: formatAttentionSummary(corrected, paired),
      reason: pin
        ? `Switched focus to ${corrected.label} and pinned it.`
        : `Switched focus to ${corrected.label}.`,
    };
  }

  private correctionResolution(query: string): DeicticResolution {
    const res = this.correctTarget(query, { pin: true });
    const state = this.getState();
    return {
      resolved: res.ok,
      deictic: true,
      intent: "correct",
      target: res.target,
      summary: res.summary,
      pinned: Boolean(state.pinnedTarget),
      candidates: state.candidates,
      reason: res.reason,
      ...(res.ambiguity ? { ambiguity: res.ambiguity } : {}),
    };
  }

  /**
   * Resolves `"this"`, `"here"`, `"that error"`, `"this file"`, `"this project"`, and explicit
   * pin/unpin/correction commands before Astra acts.
   */
  resolveDeicticThis(utterance: string): DeicticResolution {
    const trimmed = utterance.trim();

    // 1. Explicit pin command
    if (PIN_CMD_RE.test(trimmed)) {
      const pinned = this.pinTarget();
      const state = this.getState();
      if (!pinned && state.ambiguity) {
        return { ...this.ambiguousResolution(state.ambiguity, true), intent: "pin" };
      }
      if (!pinned) {
        return {
          resolved: false,
          deictic: true,
          intent: "pin",
          target: null,
          summary: formatAttentionSummary(null),
          pinned: false,
          candidates: state.candidates,
          reason: "Nothing is currently focused to pin.",
        };
      }
      const paired = pinned.kind === "unreal_project" ? this.latestIdeTarget : null;
      return {
        resolved: true,
        deictic: true,
        intent: "pin",
        target: pinned,
        summary: formatAttentionSummary(pinned, paired),
        pinned: true,
        candidates: state.candidates,
        reason: `Pinned focus to ${pinned.label}.`,
      };
    }

    // 2. Explicit unpin command
    if (UNPIN_CMD_RE.test(trimmed)) {
      const state = this.unpinTarget();
      const paired = state.current?.kind === "unreal_project" ? this.latestIdeTarget : null;
      return {
        resolved: true,
        deictic: true,
        intent: "unpin",
        target: state.current,
        summary: formatAttentionSummary(state.current, paired),
        pinned: false,
        candidates: state.candidates,
        reason: "Unpinned focus; following active window and editor again.",
      };
    }

    // 3. A bare answer to a pending "Which Orbit: main or experimental?" question (only while
    // it is still open); it pins the chosen project so the next turn keeps that choice.
    const pendingQuestion = this.pendingAmbiguity();
    if (pendingQuestion && matchProjectChoice(pendingQuestion, trimmed)) {
      return this.correctionResolution(trimmed);
    }

    // 4. Conversational correction command ("no, look at MyGame.uproject" / "switch to PlayerHealth.cpp")
    for (const pattern of CORRECTION_PATTERNS) {
      const match = pattern.exec(trimmed);
      if (match?.[1]) {
        return this.correctionResolution(match[1].trim());
      }
    }

    // 5. Deictic reference grounding
    const isDeictic = DEICTIC_PHRASE_RE.test(trimmed);
    const state = this.getState();

    // If pinned, always honor the user's pinned target! (A pin restored from a name-only
    // target that several projects now share still has to be settled first.)
    const boundPin = state.pinnedTarget ? this.bindNameOnlyTarget(state.pinnedTarget) : null;
    if (boundPin && "ambiguity" in boundPin) {
      return this.ambiguousResolution(boundPin.ambiguity, isDeictic);
    }
    if (boundPin) {
      const pinnedTarget = cloneTarget({ ...boundPin.target, pinned: true });
      const paired = pinnedTarget.kind === "unreal_project" ? this.latestIdeTarget : null;
      return {
        resolved: true,
        deictic: isDeictic,
        intent: "resolve",
        target: pinnedTarget,
        summary: formatAttentionSummary(pinnedTarget, paired),
        pinned: true,
        candidates: state.candidates,
        reason: `Using pinned focus target (${pinnedTarget.label}).`,
      };
    }

    let chosen = state.current;
    // Kind-aware disambiguation when unpinned
    if (/\b(?:this|the)\s+project\b|\bwhat\s+failed\b|\bunreal\b/i.test(trimmed)) {
      if (chosen?.kind !== "unreal_project") {
        const ue = this.pickUnrealCandidate();
        if (ue && "ambiguity" in ue) return this.ambiguousResolution(ue.ambiguity, isDeictic);
        if (ue) chosen = ue.target;
      }
    } else if (
      /\b(?:this|that)\s+(?:file|line|function|symbol|selection|code|error|bug)\b/i.test(trimmed)
    ) {
      if (chosen?.kind !== "ide_selection" && chosen?.kind !== "ide_file") {
        const ide =
          state.candidates.find((c) => c.kind === "ide_selection") ??
          state.candidates.find((c) => c.kind === "ide_file") ??
          (chosen?.kind === "unreal_project" && chosen.file ? chosen : null);
        if (ide) chosen = ide;
      }
    } else if (/\b(?:this|that)\s+(?:tab|page|site|url)\b/i.test(trimmed)) {
      if (chosen?.kind !== "browser_tab") {
        const tab = state.candidates.find((c) => c.kind === "browser_tab");
        if (tab) chosen = tab;
      }
    }

    if (!chosen) {
      return {
        resolved: false,
        deictic: isDeictic,
        intent: "resolve",
        target: null,
        summary: formatAttentionSummary(null),
        pinned: false,
        candidates: state.candidates,
        reason:
          "No active window, IDE cursor, browser tab, or Unreal project is currently tracked.",
      };
    }

    // A window title names a project only by name; if several share it, ask before acting.
    const bound = this.bindNameOnlyTarget(chosen);
    if ("ambiguity" in bound) return this.ambiguousResolution(bound.ambiguity, isDeictic);
    chosen = bound.target;

    const paired =
      chosen.kind === "unreal_project" &&
      this.latestIdeTarget &&
      (!chosen.projectPath ||
        !this.latestIdeTarget.projectPath ||
        normalizeForId(chosen.projectPath) === normalizeForId(this.latestIdeTarget.projectPath))
        ? this.latestIdeTarget
        : null;

    return {
      resolved: true,
      deictic: isDeictic,
      intent: "resolve",
      target: cloneTarget(chosen),
      summary: formatAttentionSummary(chosen, paired),
      pinned: false,
      candidates: state.candidates,
      reason: `Resolved from ${chosen.source} (${chosen.kind}).`,
    };
  }

  /** Loads persisted pin & project preferences from `stateFilePath` if configured. */
  async load(): Promise<void> {
    const file = this.options.stateFilePath;
    if (!file) return;
    try {
      const raw = await readFile(file, "utf8");
      const parsed = PersistedStateSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const projPath of parsed.data.preferredProjects) {
        if (existsSync(projPath)) {
          this.registerUnrealProject(projPath, false);
        }
      }
      if (parsed.data.pinnedTarget) {
        const p = parsed.data.pinnedTarget;
        if (
          !this.isExcluded({
            app: p.app,
            title: p.label,
            url: p.url,
            path: p.file ?? p.projectPath,
          })
        ) {
          const restored: AttentionTarget = { ...p, pinned: true };
          this.pinnedTarget = restored;
          this.upsertCandidate(restored);
        }
      }
      this.updatedAt = parsed.data.updatedAt || this.now().toISOString();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[shared-attention] could not load persisted focus preferences:", error);
      }
    }
  }

  /** Persists non-sensitive pin preferences & discovered `.uproject` paths via `writeFileDurably`. */
  async save(): Promise<void> {
    const file = this.options.stateFilePath;
    if (!file) return;
    const pinnedSafe =
      this.pinnedTarget &&
      !this.isExcluded({
        app: this.pinnedTarget.app,
        title: this.pinnedTarget.label,
        url: this.pinnedTarget.url,
        path: this.pinnedTarget.file ?? this.pinnedTarget.projectPath,
      })
        ? cloneTarget(this.pinnedTarget)
        : null;
    const payload = JSON.stringify(
      {
        version: 1,
        pinnedTarget: pinnedSafe,
        preferredProjects: this.knownProjects().slice(0, 24),
        updatedAt: this.updatedAt,
      },
      null,
      2,
    );
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        assertDataDirWritable(file);
        await mkdir(dirname(file), { recursive: true });
        await writeFileDurably(file, Buffer.from(`${payload}\n`, "utf8"));
      })
      .catch((error: unknown) => {
        console.warn("[shared-attention] could not save focus preferences:", error);
      });
    return this.writeChain;
  }

  /** Settles once every save started so far is done (a pin, correction or unpin starts one). */
  whenSaved(): Promise<void> {
    return this.writeChain;
  }

  /**
   * Projects the current non-excluded shared-attention target into a strictly geometry-and-enum-only
   * gaze signal (`{ targetKind, dx, dy, confidence }`) for the 60 FPS Oculesics controller.
   * Contains ZERO window titles, file paths, app names, or URLs; returns `"none"` for excluded/private targets.
   */
  toGeometryOnlyGazeSignal(
    stageRect: ScreenRect,
    targetRect: ScreenRect | null,
    options: { buildFailing?: boolean } = {},
  ): {
    targetKind: "none" | "active_window" | "text_caret" | "failing_terminal";
    dx: number;
    dy: number;
    confidence: number;
  } {
    if (this.lastActiveWindowExcluded) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    const active = this.getState().current;
    if (!active || !targetRect) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    if (
      this.isExcluded({
        app: active.app,
        title: active.label,
        url: active.url,
        path: active.file ?? active.projectPath,
      })
    ) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    const dir = computeActiveWindowDirection({
      stageBounds: stageRect,
      activeWindowBounds: targetRect,
    });
    if (!dir) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    const isTerminal = /\b(?:terminal|konsole|alacritty|kitty|wezterm|iterm|powershell|cmd|wt)\b/i.test(
      active.app,
    );
    const targetKind =
      options.buildFailing === true || (options.buildFailing !== false && isTerminal && /\b(?:error|fail)/i.test(active.label))
        ? "failing_terminal"
        : active.kind === "ide_selection" || active.kind === "ide_file"
          ? "text_caret"
          : "active_window";
    return {
      targetKind,
      dx: dir.dx,
      dy: dir.dy,
      confidence: targetKind === "failing_terminal" ? 0.95 : 0.85,
    };
  }

  /** Returns the shared `UnifiedTargetBindingRegistry` carrying targets from Show -> Gaze -> Action. */
  getUnifiedBindingRegistry(): UnifiedTargetBindingRegistry {
    return this.unifiedBindings;
  }

  /** Returns the currently active `UnifiedTargetBinding`, if any. */
  getActiveUnifiedBinding(): UnifiedTargetBinding | null {
    return this.unifiedBindings.getActive();
  }

  /**
   * Creates and registers a canonical `UnifiedTargetBinding` for the current non-excluded target
   * (or explicit input), preserving app, window, control identity, revisions, project/branch/target,
   * and last observed bounds/state across `"show me"` -> gaze -> `"do that one"`.
   */
  bindUnifiedTarget(
    input:
      | BindUnifiedTargetInput
      | {
          controlIdentity: UnifiedControlIdentity;
          bounds: { x: number; y: number; width: number; height: number };
          windowBounds?: { x: number; y: number; width: number; height: number };
          requestRevision: number;
          taskRevision?: number;
          branch?: string;
          targetName?: string;
          buildStatus?: UnifiedTargetStateSnapshot["buildStatus"];
          errorSummary?: string;
          status?: "bound" | "highlighted";
        },
  ): UnifiedTargetBinding | null {
    if (this.lastActiveWindowExcluded) return null;
    if ("app" in input && "windowId" in input && "windowTitle" in input && "state" in input) {
      if (
        this.isExcluded({
          app: input.app,
          title: input.windowTitle,
          path: input.controlIdentity.file ?? input.projectKey,
        })
      ) {
        return null;
      }
      this.taskRevision = Math.max(this.taskRevision + 1, input.taskRevision);
      return this.unifiedBindings.bindTarget(input);
    }

    const active = this.getState().current;
    if (!active) return null;
    if (
      this.isExcluded({
        app: active.app,
        title: active.label,
        url: active.url,
        path: active.file ?? active.projectPath,
      })
    ) {
      return null;
    }
    this.taskRevision += 1;
    return this.unifiedBindings.bindFromAttentionTarget({
      attention: active,
      controlIdentity: input.controlIdentity,
      bounds: input.bounds,
      windowBounds: input.windowBounds,
      taskRevision: input.taskRevision ?? this.taskRevision,
      requestRevision: input.requestRevision,
      branch: input.branch,
      targetName: input.targetName,
      buildStatus: input.buildStatus,
      errorSummary: input.errorSummary,
      status: input.status,
    });
  }

  /** Projects the active `UnifiedTargetBinding` into a strictly geometry-and-enum-only gaze signal. */
  toUnifiedGazeSignal(
    stageRect: ScreenRect | null,
    options: { bindingId?: string; handsOff?: boolean; holdSec?: number } = {},
  ): UnifiedTargetGazeSignal {
    if (this.lastActiveWindowExcluded) {
      return { bindingId: null, targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    return this.unifiedBindings.toGeometryOnlyGazeSignal(stageRect, options);
  }
}
