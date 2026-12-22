import type { AttentionState } from "./types.ts";

/** The most items the digest holds by default; past it the oldest is let go. */
export const MAX_DIGEST_ITEMS = 40;
/** Build lineages whose newest result is remembered across flushes (oldest forgotten first). */
export const MAX_TRACKED_LINEAGES = 256;
export const MAX_LINEAGE_NAME_CHARS = 80;
export const AWAY_IDLE_SECONDS = 300;
export const DEFAULT_MAX_INTERRUPTIONS_PER_HOUR = 3;
export const DEFAULT_BUDGET_WINDOW_MS = 60 * 60_000;
export const DEFAULT_FOCUS_FLUSH_DELAY_MS = 15_000;
/** Number of dismissals on a category before exponential backoff engages (`SA-3`). */
export const DEFAULT_DISMISSAL_BACKOFF_THRESHOLD = 2;
/** Base backoff duration (ms) applied once `dismissalCount === threshold` (30 min). */
export const DEFAULT_DISMISSAL_BACKOFF_BASE_MS = 30 * 60_000;
/** Maximum exponential backoff duration per category (24 h). */
export const DEFAULT_DISMISSAL_BACKOFF_MAX_MS = 24 * 60 * 60_000;
export const DEFAULT_FOCUS_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|blender|kdenlive|krita|gimp|inkscape|obsidian|emacs|nvim|vim|latex|texstudio|kicad|freecad)/i;
export const FULLSCREEN_EDITOR_APPS =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|emacs|nvim|vim|nano|helix|alacritty|kitty|wezterm|konsole|gnome-terminal|foot|xterm)/i;
export const MEETING_APP_PATTERN =
  /(?:zoom|teams|microsoft teams|google meet|meet\.google|discord|vesktop|slack|webex|jitsi|element|skype)/i;

/** What the digest is introduced with when the user comes back to the desk from each state. */
export const RETURN_FLUSH_LEADS: Partial<Record<AttentionState, string>> = {
  deep_focus: "While you were focused:",
  away_from_desk: "While you were away:",
  gaming: "While you were playing:",
};

export function normalizeCategoryKey(category: string): string {
  return category.trim().toLowerCase() || "general";
}

/** Producer words for a summary line, kept to one short line. A path keeps its end. */
export function oneLine(text: string | undefined, keep: "start" | "end" = "start"): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_LINEAGE_NAME_CHARS) return flat;
  return keep === "end"
    ? `…${flat.slice(-(MAX_LINEAGE_NAME_CHARS - 1))}`
    : flat.slice(0, MAX_LINEAGE_NAME_CHARS);
}
