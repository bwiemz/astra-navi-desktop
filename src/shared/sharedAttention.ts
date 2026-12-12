/**
 * Shared Attention contract shared between core, main IPC, preload, and renderer.
 *
 * Strictly structured metadata only — NEVER broad screenshots or pixel buffers.
 * Lets the user always see what Astra thinks `"this"` means and pin or correct
 * her focus before she acts.
 */

export type AttentionTargetKind =
  "unreal_project" | "ide_selection" | "ide_file" | "browser_tab" | "window";

export type AttentionSource =
  "active_window" | "ide_bridge" | "browser_bridge" | "unreal_discovery" | "user_correction";

export interface AttentionTarget {
  id: string;
  kind: AttentionTargetKind;
  label: string;
  app: string;
  projectPath?: string;
  projectName?: string;
  file?: string;
  relativeFile?: string;
  line?: number;
  column?: number;
  symbol?: string;
  selectionPreview?: string;
  url?: string;
  windowId?: string;
  windowTitle?: string;
  source: AttentionSource;
  capturedAt: string;
  pinned: boolean;
}

/** One project a request could mean, with the short label that tells it apart (e.g. `main`). */
export interface ProjectChoice {
  projectPath: string;
  projectName: string;
  label: string;
}

/**
 * Several projects fit and nothing tells them apart (two worktrees both named `Orbit`).
 * Nothing is acted on until the user picks one; `question` is the short spoken form.
 */
export interface ProjectAmbiguity {
  /** The shared project name, or `"project"` when the candidates' names differ. */
  projectName: string;
  question: string;
  choices: ProjectChoice[];
}

/** How a single project was settled on: identity is the `.uproject` path, never the name. */
export type ProjectResolutionVia = "only_match" | "pin" | "focus" | "ide" | "workspace";

export type ProjectResolution =
  | { status: "none" }
  | { status: "resolved"; projectPath: string; via: ProjectResolutionVia }
  | { status: "ambiguous"; ambiguity: ProjectAmbiguity };

export interface SharedAttentionState {
  current: AttentionTarget | null;
  candidates: AttentionTarget[];
  pinnedTarget: AttentionTarget | null;
  /** A pending "which one?" question; cleared once a pin, the IDE, or a new focus decides. */
  ambiguity: ProjectAmbiguity | null;
  updatedAt: string;
}

export type DeicticIntent = "resolve" | "pin" | "unpin" | "correct";

export interface DeicticResolution {
  resolved: boolean;
  deictic: boolean;
  intent: DeicticIntent;
  target: AttentionTarget | null;
  summary: string;
  pinned: boolean;
  candidates: AttentionTarget[];
  reason: string;
  /** Set (with `resolved: false`) when the reference fits several projects; ask, don't act. */
  ambiguity?: ProjectAmbiguity;
}

export const SHARED_ATTENTION_IPC = {
  getState: "shared-attention:get-state",
  pin: "shared-attention:pin",
  unpin: "shared-attention:unpin",
  correct: "shared-attention:correct",
  changed: "shared-attention:changed",
} as const;

export interface SharedAttentionBridge {
  getState(): Promise<SharedAttentionState>;
  pin(targetId?: string): Promise<SharedAttentionState>;
  unpin(): Promise<SharedAttentionState>;
  correct(queryOrId: string): Promise<SharedAttentionState>;
  onUpdate(listener: (state: SharedAttentionState) => void): () => void;
}

function basenameLoose(filePath: string): string {
  const slashed = filePath.replace(/\\/g, "/");
  let end = slashed.length;
  while (end > 0 && slashed[end - 1] === "/") end -= 1;
  const norm = end === slashed.length ? slashed : slashed.slice(0, end);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function formatFileRef(
  target: Pick<AttentionTarget, "file" | "relativeFile" | "line" | "column">,
): string {
  const display = target.relativeFile || (target.file ? basenameLoose(target.file) : "");
  if (!display) return "";
  if (typeof target.line === "number" && target.line > 0) {
    return `${display}:${target.line}`;
  }
  return display;
}

/**
 * Produces a concise human-readable confirmation summary for a focused target
 * (and optional paired code location), e.g.:
 * `"Looking at MyGame.uproject (Unreal Editor) — Source/MyGame/PlayerHealth.cpp:42"`.
 */
export function formatAttentionSummary(
  target: AttentionTarget | null,
  pairedCodeTarget?: AttentionTarget | null,
): string {
  if (!target) {
    return "Not focused on any workspace, file, or window yet.";
  }

  const pinTag = target.pinned ? " [pinned]" : "";

  if (target.kind === "unreal_project") {
    const projectLabel = target.projectPath
      ? basenameLoose(target.projectPath)
      : target.projectName
        ? `${target.projectName}.uproject`
        : target.label;
    const fileRef =
      formatFileRef(target) ||
      (pairedCodeTarget && pairedCodeTarget.id !== target.id
        ? formatFileRef(pairedCodeTarget)
        : "");
    const symbolText = target.symbol || pairedCodeTarget?.symbol;
    const suffix = fileRef ? ` — ${fileRef}${symbolText ? ` (${symbolText})` : ""}` : "";
    return `Looking at ${projectLabel} (${target.app || "Unreal Editor"})${suffix}${pinTag}`;
  }

  if (target.kind === "ide_selection" || target.kind === "ide_file") {
    const fileRef = formatFileRef(target) || target.label;
    const projectPrefix = target.projectPath
      ? `${basenameLoose(target.projectPath)} — `
      : target.projectName
        ? `${target.projectName}.uproject — `
        : "";
    const symPart = target.symbol ? ` in ${target.symbol}` : "";
    const selPart =
      target.kind === "ide_selection" && target.selectionPreview
        ? ` [selection: "${target.selectionPreview.slice(0, 60)}"]`
        : "";
    return `Looking at ${projectPrefix}${fileRef}${symPart} (${target.app || "IDE"})${selPart}${pinTag}`;
  }

  if (target.kind === "browser_tab") {
    let host = "";
    if (target.url) {
      try {
        host = new URL(target.url).hostname;
      } catch {
        host = target.url.slice(0, 60);
      }
    }
    const sitePart = host ? ` (${host})` : "";
    return `Looking at "${target.label}"${sitePart} in ${target.app || "Browser"}${pinTag}`;
  }

  return `Looking at ${target.label}${target.app && target.label !== target.app ? ` (${target.app})` : ""}${pinTag}`;
}

/** Short label badge for compact UI strips. */
export function attentionKindBadge(kind: AttentionTargetKind): string {
  switch (kind) {
    case "unreal_project":
      return "UE";
    case "ide_selection":
      return "SEL";
    case "ide_file":
      return "IDE";
    case "browser_tab":
      return "WEB";
    case "window":
      return "WIN";
  }
}
