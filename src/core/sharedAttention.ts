import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  formatAttentionSummary,
  type AttentionTarget,
  type AttentionTargetKind,
  type DeicticResolution,
  type SharedAttentionState,
} from "../shared/sharedAttention.ts";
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
  isBankingUrl,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";
import { isPrivate } from "./watch.ts";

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
 */

const DEFAULT_OWN_APPS = ["astra-navi", "astra-navi-desktop", "ai-chan", "ai-chan-desktop"];
const MAX_CANDIDATES = 12;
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
  private readonly discoveredProjects = new Map<string, string>(); // lower projectName -> canon .uproject path

  private liveTarget: AttentionTarget | null = null;
  private pinnedTarget: AttentionTarget | null = null;
  private latestIdeTarget: AttentionTarget | null = null;
  private candidates: AttentionTarget[] = [];
  private updatedAt: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: SharedAttentionOptions = {}) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    this.updatedAt = this.now().toISOString();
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
    if (input.url && isBankingUrl(input.url)) return true;
    return false;
  }

  subscribe(listener: (state: SharedAttentionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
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
      updatedAt: this.updatedAt,
    };
  }

  private upsertCandidate(target: AttentionTarget): void {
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
    this.discoveredProjects.set(projectName.toLowerCase(), canon.path);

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
      if (this.candidates.length > MAX_CANDIDATES) {
        this.candidates.length = MAX_CANDIDATES;
      }
    }
    if (makeCurrent) {
      return this.applyLiveObservation(target);
    }
    return existing ? cloneTarget(existing) : target;
  }

  /** Resolves a discovered `.uproject` path by project name (case-insensitive). */
  findProjectByName(projectName: string): string | null {
    const key = projectName
      .replace(/\.uproject$/i, "")
      .trim()
      .toLowerCase();
    if (!key) return null;
    const direct = this.discoveredProjects.get(key);
    if (direct && existsSync(direct)) return direct;
    this.refreshDiscoveredProjects();
    const afterRefresh = this.discoveredProjects.get(key);
    if (afterRefresh && existsSync(afterRefresh)) return afterRefresh;
    for (const [name, path] of this.discoveredProjects) {
      if (name.includes(key) || key.includes(name)) {
        if (existsSync(path)) return path;
      }
    }
    return null;
  }

  /** Lists all known `.uproject` paths (from allowed roots and registered targets). */
  listKnownUnrealProjects(): string[] {
    this.refreshDiscoveredProjects();
    return [...new Set(this.discoveredProjects.values())];
  }

  /**
   * Ingests an active desktop window signal (strictly structured metadata: app, title, windowId).
   * Rejects private/excluded windows and Astra's own windows.
   */
  observeActiveWindow(signal: ActiveWindowSignal): AttentionTarget | null {
    if (!signal.app && !signal.title) return null;
    if (this.isOwnWindow(signal.app, signal.pid)) return null;
    if (this.isExcluded({ app: signal.app, title: signal.title })) return null;

    const appClean = cleanText(signal.app || "Window", 80);
    const titleClean = cleanText(signal.title || appClean, MAX_LABEL_CHARS);
    const nowIso = this.now().toISOString();

    // 1. Unreal Editor window recognition
    const unrealProjName = parseUnrealEditorWindowTitle(signal.app, signal.title);
    if (unrealProjName) {
      const projectPath = this.findProjectByName(unrealProjName) ?? undefined;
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
    return this.applyLiveObservation(target);
  }

  /** Pulls live workspaces & cursor context from an `IdeBridgeServer` without broad screen capture. */
  async syncFromIdeBridge(
    bridge: Pick<IdeBridgeServer, "listWorkspaces" | "getCursorContext">,
    workspace?: string,
  ): Promise<AttentionTarget | null> {
    const workspaces = bridge.listWorkspaces();
    if (workspaces.length > 0) {
      this.refreshDiscoveredProjects(workspaces);
    }
    const res = await bridge
      .getCursorContext({
        ...(workspace ? { workspace } : {}),
        includeHover: false,
        includeDefinitions: false,
      })
      .catch(() => null);
    if (!res?.ok || !res.cursor) return this.getState().current;
    return this.observeIdeCursor(res.cursor, { ...(workspace ? { workspace } : {}) });
  }

  /**
   * Updates the Unreal project + failing source file:line context (for example when diagnosing
   * a red Unreal build). Honors any unrelated pinned target unless `forceUpdatePin` is true.
   */
  setUnrealBuildContext(
    input: UnrealBuildFocusInput,
    options?: { forceUpdatePin?: boolean },
  ): AttentionTarget | null {
    const canonProj = resolveCanonicalPathSync(resolve(input.projectPath));
    if (canonProj.loop) return null;
    if (this.isExcluded({ path: canonProj.path })) return null;
    const projectDir = dirname(canonProj.path);
    const fileName = basename(canonProj.path);
    const projectName = fileName.replace(/\.uproject$/i, "");
    this.discoveredProjects.set(projectName.toLowerCase(), canonProj.path);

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
      this.latestIdeTarget = cloneTarget(ideCandidate);
    }

    if (
      this.pinnedTarget &&
      (options?.forceUpdatePin || this.pinnedTarget.id === projectTarget.id)
    ) {
      this.pinnedTarget = cloneTarget({ ...projectTarget, pinned: true });
      void this.save();
    }
    this.liveTarget = cloneTarget(projectTarget);
    this.emitChange();
    return this.getState().current;
  }

  /**
   * Pins a target by ID, explicit `AttentionTarget`, or the current target (when omitted).
   * Once pinned, `"this"` stays locked even across alt-tabs until `unpinTarget()` is called.
   */
  pinTarget(idOrTarget?: string | AttentionTarget): AttentionTarget | null {
    let target: AttentionTarget | null;
    if (typeof idOrTarget === "string") {
      target =
        this.candidates.find((c) => c.id === idOrTarget) ??
        this.matchCandidateByQuery(idOrTarget) ??
        null;
    } else if (idOrTarget && typeof idOrTarget === "object") {
      target = cloneTarget(idOrTarget);
    } else {
      target = this.pinnedTarget ?? this.liveTarget ?? this.candidates[0] ?? null;
    }

    if (!target) return null;
    const pinned: AttentionTarget = cloneTarget({ ...target, pinned: true });
    this.pinnedTarget = pinned;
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

  private matchCandidateByQuery(query: string): AttentionTarget | null {
    const clean = query.trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!clean) return null;
    const lower = clean.toLowerCase();

    // 1. Exact ID match
    const byId = this.candidates.find((c) => c.id.toLowerCase() === lower);
    if (byId) return byId;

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
    if (exactMatch) return exactMatch;

    // 3. Substring / path suffix / symbol / URL match (prefer most specific match)
    let best: AttentionTarget | null = null;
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
        best = c;
      }
    }
    if (best) return best;

    // 4. Fallback: check discovered Unreal projects on disk
    const projPath = this.findProjectByName(clean);
    if (projPath) {
      return this.registerUnrealProject(projPath, false);
    }
    return null;
  }

  /**
   * Explicitly corrects what Astra thinks `"this"` means (by candidate ID or natural query like
   * `"MyGame.uproject"` or `"PlayerHealth.cpp"`). Pins the corrected target by default so Astra
   * acts on what the user chose even if windows shift.
   */
  correctTarget(
    queryOrId: string,
    options: { pin?: boolean } = {},
  ): { ok: boolean; target: AttentionTarget | null; summary: string; reason: string } {
    const matched = this.matchCandidateByQuery(queryOrId);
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

    // 3. Conversational correction command ("no, look at MyGame.uproject" / "switch to PlayerHealth.cpp")
    for (const pattern of CORRECTION_PATTERNS) {
      const match = pattern.exec(trimmed);
      if (match?.[1]) {
        const query = match[1].trim();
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
        };
      }
    }

    // 4. Deictic reference grounding
    const isDeictic = DEICTIC_PHRASE_RE.test(trimmed);
    const state = this.getState();

    // If pinned, always honor the user's pinned target!
    if (state.pinnedTarget) {
      const paired = state.pinnedTarget.kind === "unreal_project" ? this.latestIdeTarget : null;
      return {
        resolved: true,
        deictic: isDeictic,
        intent: "resolve",
        target: state.pinnedTarget,
        summary: formatAttentionSummary(state.pinnedTarget, paired),
        pinned: true,
        candidates: state.candidates,
        reason: `Using pinned focus target (${state.pinnedTarget.label}).`,
      };
    }

    let chosen = state.current;
    // Kind-aware disambiguation when unpinned
    if (/\b(?:this|the)\s+project\b|\bwhat\s+failed\b|\bunreal\b/i.test(trimmed)) {
      if (chosen?.kind !== "unreal_project") {
        const ue = state.candidates.find((c) => c.kind === "unreal_project");
        if (ue) chosen = ue;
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
        preferredProjects: [...this.discoveredProjects.values()].slice(0, 24),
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
}
