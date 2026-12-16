/**
 * What one press of the mark key (or "mark this") does, in route order (these-two spec §2):
 * exclusions first, then the IDE, then the accessibility bus, then copy-then-mark. No pointer,
 * key, click, scroll or focus is ever sent: this only reads. The one line logged holds no text,
 * no title and no path.
 */
import type { ExclusionTarget } from "../exclusionPolicy.ts";
import type { SelectionBox, SelectionRead } from "../platform/adapter.ts";
import {
  CANONICAL_PRIVATE_APPS,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../privacyDefaults.ts";
import { withoutSecrets } from "../secrets.ts";
import { anchorCode, anchorLog, type AnchorDeps } from "./anchor.ts";
import type { ClipboardMark, ClipboardRefusal } from "./clipboardMark.ts";
import {
  MAX_MARK_CHARS,
  spokenLabel,
  type Label,
  type MarkPlace,
  type MarkStore,
} from "./marks.ts";
import type { FileAnchor, LogAnchor, Mark, Rect } from "./types.ts";
import { looksLikeUnrealLogLine } from "./unrealLogLine.ts";

export interface ForegroundWindow {
  /** The window manager's own id for it, so the same window is found again (Part B). */
  id?: string;
  app: string;
  title: string;
  url?: string;
  path?: string;
  isPrivate?: boolean;
  pid: number | null;
  rect: Rect | null;
  clientOrigin: { x: number; y: number } | null;
}

/** A selection the IDE bridge reports; lines are 1-based and inclusive, 0 when the IDE sent no range. */
export interface IdeSelection {
  text: string;
  file: string;
  startLine: number;
  endLine: number;
  documentVersion: number | null;
  unsaved: boolean | null;
  ide: string;
}

export interface CaptureDeps {
  /** The active window, read once at the press. */
  foreground(): Promise<ForegroundWindow | null>;
  isExcluded(target: ExclusionTarget): boolean;
  /** Answers only when the focused window is that IDE's; the title only picks among its windows. */
  ideSelection(appClass: string, title?: string): Promise<IdeSelection | null>;
  readSelection(): Promise<SelectionRead>;
  /** The accessibility switch is kept on by the setting, so a capture needs no hold of its own. */
  keepSwitchOn(): boolean;
  hold(holder: string): Promise<() => void>;
  clipboard: ClipboardMark;
  anchor: AnchorDeps;
  /** Checked after every wait: a lock seen at any point ends the press, and nothing more is read. */
  locked(): boolean;
  /** Whether a mark from this window would be hidden on the panel now (its window or its place is excluded). */
  hiddenNow(mark: Mark, origin: ExclusionTarget): boolean;
  chromeNoteShown(): boolean;
  noteChromeShown(): void;
  now(): number;
  /** The daemon's log; defaults to console.info. Only `traceLine` goes here. */
  log?(line: string): void;
}

export type CaptureOutcome =
  | { taken: Mark; said: string }
  | { refused: "excluded" | "both-taken" | "locked" | "nothing"; said: string }
  | { copyThenMark: "chrome" | "firefox-switch-off" | "not-readable"; said: string }
  | { clipboard: ClipboardRefusal; said: string };

export interface CaptureOptions {
  /**
   * Marking by voice on win32/darwin: only the IDE is offered. The clipboard there is the desktop's,
   * asked only during a press of the mark key, and a copy the key is waiting for is left for it.
   */
  ideOnly?: boolean;
}

export const CAPTURE_HOLDER = "these-two:capture";
export const EXCLUDED_SAID = "That window is one you've kept me out of.";
export const BOTH_TAKEN_SAID = "You have A and B. Clear one first.";
export const LOCKED_SAID = "Your screen is locked, so I won't mark anything.";
export const NO_WINDOW_SAID = "I can't tell which window is in front, so I didn't read anything.";
/** Marking by voice on Windows and macOS, outside the IDE. */
export const IDE_ONLY_SAID = "Press the mark key to take copied text.";
export const WINDOW_CHANGED_SAID =
  "The window in front changed while I was reading, so I didn't take it. Press the key again.";
/** Said once (G40 d): his launcher is his call, and she never edits it. */
export const CHROME_LAUNCHER_NOTE =
  "Starting it with --force-renderer-accessibility, in your own launcher, would change that; that's your call, and I won't touch it.";
const AGAIN = "Copy it and press the key again.";
const LOCKED: CaptureOutcome = { refused: "locked", said: LOCKED_SAID };

/** What she says on taking a mark she won't show: the label and nothing of its place or text. */
export function hiddenMarkSaid(label: Label): string {
  return `${label}: marked. It's somewhere you've kept me out of, so I won't show it.`;
}

/** As the spatial binder's own list: these programs' windows are never read. */
const PRIVATE_APPS = [...new Set([...CANONICAL_PRIVATE_APPS, "kwalletmanager", "pass"])];

/** The binder's private-window rules (spatialBinding.ts `isWindowExcluded`), before his own exclusions. */
export function windowIsPrivate(app: string, title: string): boolean {
  const lower = app.trim().toLowerCase();
  if (lower !== "" && PRIVATE_APPS.some((name) => lower.includes(name))) return true;
  if (isPrivateAppName(app)) return true;
  return title !== "" && (isPrivateWindowTitle(title) || isBankingWindowTitle(title));
}

const KNOWN_PROGRAMS: Readonly<Record<string, string>> = {
  konsole: "Konsole",
  yakuake: "Yakuake",
  firefox: "Firefox",
  "firefox-esr": "Firefox",
  chrome: "Chrome",
  "google-chrome": "Chrome",
  chromium: "Chromium",
  "chromium-browser": "Chromium",
  code: "VS Code",
  "code-oss": "VS Code",
  codium: "VSCodium",
  kate: "Kate",
  kwrite: "KWrite",
  meld: "Meld",
  dolphin: "Dolphin",
  okular: "Okular",
  alacritty: "Alacritty",
  unrealeditor: "Unreal Editor",
};

const KNOWN_IDES: Readonly<Record<string, string>> = {
  vscode: "VS Code",
  neovim: "Neovim",
  nvim: "Neovim",
  "android-studio": "Android Studio",
  "jetbrains-idea": "IntelliJ IDEA",
  "jetbrains-clion": "CLion",
  "jetbrains-rider": "Rider",
  "jetbrains-pycharm": "PyCharm",
  "jetbrains-webstorm": "WebStorm",
  "jetbrains-goland": "GoLand",
};

/** A program's name as a name and nothing else: no path, no sentence, at most 40 characters. */
function cleanName(raw: string): string {
  const parts = raw.trim().split(".");
  const name = parts.length >= 3 ? (parts[parts.length - 1] ?? raw) : raw;
  return name
    .replace(/[^\p{L}\p{N} ._+-]/gu, "")
    .trim()
    .slice(0, 40);
}

function capitalised(name: string): string {
  return name.length > 0 ? `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}` : name;
}

/** The program's shown name ("Konsole", "Firefox"), from its window class. */
export function shownSource(app: string): string {
  const name = cleanName(app);
  return KNOWN_PROGRAMS[name.toLowerCase()] ?? (capitalised(name) || "a program");
}

/** The IDE's shown name ("VS Code", "Rider"), from the bridge's kind. */
export function ideShownName(ide: string): string {
  const kind = cleanName(ide).toLowerCase();
  const known = KNOWN_IDES[kind];
  if (known) return known;
  const product = kind.startsWith("jetbrains-") ? kind.slice("jetbrains-".length) : kind;
  return capitalised(product) || "your IDE";
}

/** Exactly `mark A: route=… source=… chars=… anchored=… stale=…`: no text, title or path. */
export function traceLine(mark: Mark): string {
  const stale = mark.stale === null ? "no" : (Object.keys(mark.stale)[0] ?? "yes");
  return `mark ${mark.label}: route=${mark.route} source=${mark.source} chars=${mark.text.length} anchored=${mark.anchor?.kind ?? "no"} stale=${stale}`;
}

function isChromeFamily(app: string): boolean {
  return /chrom(e|ium)|brave|vivaldi|microsoft-edge/i.test(app);
}

function isFirefoxFamily(app: string): boolean {
  return /firefox|librewolf|waterfox/i.test(app);
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
}

/** A log line is anchored in the project's logs; anything else in his repositories. */
function anchorText(text: string, deps: AnchorDeps): Promise<FileAnchor | LogAnchor | null> {
  return looksLikeUnrealLogLine(firstLine(text)) ? anchorLog(text, deps) : anchorCode(text, deps);
}

function clipboardSaid(refusal: ClipboardRefusal): string {
  switch (refusal) {
    case "password-like":
      return "That looks like a password; I won't take it.";
    case "unchanged":
      return "Nothing new was copied since your first press, so I didn't take anything. Press the key, copy it, and press again.";
    case "too-late":
      return "That was more than 30 seconds after your first press, so I didn't take it. Press the key, copy it, and press again.";
    case "empty":
      return "The clipboard is empty, so I didn't take anything.";
    case "unavailable":
      return "I can't read the clipboard here, so I didn't take anything.";
    case "no-snapshot":
      return "Press the key, copy it, and press again.";
  }
}

function copyThenMarkSaid(
  kind: "chrome" | "firefox-switch-off" | "not-readable",
  source: string,
  read: SelectionRead,
  withLauncherNote: boolean,
): string {
  if (kind === "chrome") {
    const note = withLauncherNote ? ` ${CHROME_LAUNCHER_NOTE}` : "";
    return `I can't see selections in ${source} unless it was started with accessibility on.${note} ${AGAIN}`;
  }
  if (kind === "firefox-switch-off") {
    return `I can't see selections in ${source} unless accessibility is kept on in my settings before you select. ${AGAIN}`;
  }
  if ("none" in read && read.none === "no-selection") {
    return `I don't see anything selected in ${source}. Select it, or copy it, and press the key again.`;
  }
  return `I can't see what's selected in ${source}. ${AGAIN}`;
}

/**
 * The accessibility bus's reading, holding the switch for this one read unless the setting keeps
 * it on. A lock that lands while the hold is being taken ends it before anything is read.
 */
async function readOverBus(deps: CaptureDeps): Promise<SelectionRead | "locked"> {
  let release: (() => void) | null = null;
  try {
    if (!deps.keepSwitchOn()) release = await deps.hold(CAPTURE_HOLDER).catch(() => null);
    if (deps.locked()) return "locked";
    return await deps.readSelection();
  } catch {
    return { none: "not-on-bus" };
  } finally {
    release?.();
  }
}

/** A program's name for comparing: lower case, letters and digits only, the last part of a dotted class. */
function programKey(name: string): string {
  return cleanName(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Whether what the bus read came from the window whose exclusions were checked: by pid when both
 * are known, else by the program's name. `null`: neither can be compared.
 */
function sameWindow(read: { pid: number; app: string }, fg: ForegroundWindow): boolean | null {
  if (read.pid > 0 && fg.pid !== null && fg.pid > 0) return read.pid === fg.pid;
  const a = programKey(read.app);
  const b = programKey(fg.app);
  if (a === "" || b === "") return null;
  return a === b;
}

/** How far a range's box may stick out of its window (rounding, a focus ring). */
const BOX_SLACK = 2;

/**
 * A range's box on the screen, from its place in the window: moved by the client area's origin
 * (a11yScreenRects.ts). Null when the origin is not known, or when the box does not lie inside the
 * window: a program that reports positions in some other frame is not believed.
 */
export function boxOnScreen(
  box: SelectionBox | null,
  clientOrigin: { x: number; y: number } | null,
  window: Rect | null,
): Rect | null {
  if (box === null || clientOrigin === null || window === null) return null;
  const x = box.x + clientOrigin.x;
  const y = box.y + clientOrigin.y;
  const inside =
    x >= window.x - BOX_SLACK &&
    y >= window.y - BOX_SLACK &&
    x + box.width <= window.x + window.width + BOX_SLACK &&
    y + box.height <= window.y + window.height + BOX_SLACK;
  return inside ? { x, y, width: box.width, height: box.height } : null;
}

interface Taken {
  route: Mark["route"];
  source: string;
  text: string;
  cut: boolean;
  anchor: FileAnchor | LogAnchor | null;
  /** Read over the bus only, with the text (R77). */
  textRect?: Rect | null;
  range?: MarkPlace["range"];
}

/** Redacted first, then cut at 4,000 characters. */
function kept(raw: string, alreadyCut: boolean): { text: string; cut: boolean } {
  const clean = withoutSecrets(raw);
  return { text: clean.slice(0, MAX_MARK_CHARS), cut: alreadyCut || clean.length > MAX_MARK_CHARS };
}

/**
 * The bridge cuts a selection at 4,000 characters (after redacting it) and says nothing of it, so
 * one of exactly 4,000 was cut only if the IDE's range holds more lines than arrived. With no
 * range it cannot be told, and she does not claim it.
 */
function ideCut(sel: IdeSelection): boolean {
  if (sel.text.length > MAX_MARK_CHARS) return true;
  if (sel.text.length < MAX_MARK_CHARS || sel.startLine < 1 || sel.endLine < sel.startLine) {
    return false;
  }
  const parts = sel.text.split("\n");
  const arrived = sel.text.endsWith("\n") ? parts.length - 1 : parts.length;
  return arrived < sel.endLine - sel.startLine + 1;
}

async function fromIde(sel: IdeSelection, deps: AnchorDeps): Promise<Taken> {
  const { text, cut } = kept(sel.text, ideCut(sel));
  let anchor: FileAnchor | LogAnchor | null;
  if (/\.log$/i.test(sel.file)) {
    anchor = await anchorLog(
      text,
      deps,
      sel.startLine >= 1 ? { file: sel.file, line: sel.startLine } : undefined,
    );
  } else if (sel.startLine >= 1 && sel.endLine >= sel.startLine) {
    anchor = await anchorCode(text, deps, {
      file: sel.file,
      startLine: sel.startLine,
      endLine: sel.endLine,
      documentVersion: sel.documentVersion,
      unsaved: sel.unsaved,
    });
  } else {
    anchor = await anchorCode(text, deps);
  }
  return { route: "ide", source: ideShownName(sel.ide), text, cut, anchor };
}

export async function capture(
  store: MarkStore,
  deps: CaptureDeps,
  wanted?: Label,
  options: CaptureOptions = {},
): Promise<CaptureOutcome> {
  if (deps.locked()) return LOCKED;
  const label = wanted ?? store.next();
  if (label === null) return { refused: "both-taken", said: BOTH_TAKEN_SAID };

  // 1. Exclusions, before any read and any hold. A press there also drops a copy still awaited,
  // so what was copied inside it cannot be taken by the next press elsewhere.
  const fg = await deps.foreground().catch(() => null);
  if (deps.locked()) return LOCKED;
  if (fg === null) return { refused: "nothing", said: NO_WINDOW_SAID };
  const target: ExclusionTarget = {
    app: fg.app,
    title: fg.title,
    ...(fg.url === undefined ? {} : { url: fg.url }),
    ...(fg.path === undefined ? {} : { path: fg.path }),
  };
  const excluded = (): CaptureOutcome => {
    deps.clipboard.clear();
    return { refused: "excluded", said: EXCLUDED_SAID };
  };
  if (fg.isPrivate === true || windowIsPrivate(fg.app, fg.title) || deps.isExcluded(target)) {
    return excluded();
  }
  const source = shownSource(fg.app);

  // 2. The IDE, only when the window in front is that IDE's; a file in an excluded folder is not taken.
  let taken: Taken | null = null;
  const ide = await deps.ideSelection(fg.app, fg.title).catch(() => null);
  if (deps.locked()) return LOCKED;
  if (ide !== null && ide.text.trim() !== "") {
    if (deps.isExcluded({ path: ide.file })) return excluded();
    taken = await fromIde(ide, deps.anchor);
    if (deps.locked()) return LOCKED;
  }
  if (taken === null && options.ideOnly === true) {
    return { refused: "nothing", said: IDE_ONLY_SAID };
  }

  // 3. The accessibility bus.
  let read: SelectionRead = { none: "not-on-bus" };
  if (taken === null) {
    const bus = await readOverBus(deps);
    if (bus === "locked" || deps.locked()) return LOCKED;
    read = bus;
    if ("text" in read && read.text.trim() !== "") {
      // The bus read the program it found in front; if that is not the window checked above, the
      // exclusions were checked for another window, so nothing read here is kept. When that
      // cannot be told at all, the bus's text is not used: copy, then mark.
      const same = sameWindow(read, fg);
      if (same === false) return { refused: "nothing", said: WINDOW_CHANGED_SAID };
      if (same === null) {
        read = { none: "not-on-bus" };
      } else {
        const { text, cut } = kept(read.text, read.cut);
        const { where, pid } = read;
        taken = {
          route: "atspi",
          source,
          text,
          cut,
          anchor: await anchorText(text, deps.anchor),
          textRect: boxOnScreen(where?.box ?? null, fg.clientOrigin, fg.rect),
          range:
            where && pid > 0
              ? { pid, frame: where.frame, spans: where.spans, digest: where.digest }
              : null,
        };
        if (deps.locked()) return LOCKED;
      }
    }
  }

  // 4. Copy, then mark: the first press keeps a hash, the second takes what was copied. The
  // clipboard is read here and nowhere earlier, so an excluded window's press never reads it.
  if (taken === null) {
    if (!deps.clipboard.pending()) {
      await deps.clipboard.snapshot();
      if (deps.locked()) {
        deps.clipboard.clear();
        return LOCKED;
      }
      const kind = isChromeFamily(fg.app)
        ? "chrome"
        : isFirefoxFamily(fg.app) && !deps.keepSwitchOn()
          ? "firefox-switch-off"
          : "not-readable";
      const withNote = kind === "chrome" && !deps.chromeNoteShown();
      if (withNote) deps.noteChromeShown();
      return { copyThenMark: kind, said: copyThenMarkSaid(kind, source, read, withNote) };
    }
    const took = await deps.clipboard.take();
    if (deps.locked()) return LOCKED;
    if ("refused" in took) return { clipboard: took.refused, said: clipboardSaid(took.refused) };
    const { text, cut } = kept(took.text, false);
    taken = { route: "clipboard", source, text, cut, anchor: await anchorText(text, deps.anchor) };
  }

  // A lock that came while anchoring drops what was read.
  if (deps.locked()) return LOCKED;
  const mark: Mark = {
    label,
    route: taken.route,
    source: taken.source,
    text: taken.text,
    takenAt: deps.now(),
    windowRect: fg.rect,
    textRect: taken.textRect ?? null,
    anchor: taken.anchor,
    stale: null,
  };
  const place: MarkPlace = { windowId: fg.id ?? null, range: taken.range ?? null };
  store.put(mark, { origin: target, place, cut: taken.cut });
  deps.clipboard.clear(); // a copy still awaited is not wanted now
  (deps.log ?? ((line: string) => console.info(line)))(traceLine(mark));
  // A mark whose place is excluded is kept but not shown, and nothing of that place is said.
  const said = deps.hiddenNow(mark, target) ? hiddenMarkSaid(label) : spokenLabel(mark, taken.cut);
  return { taken: mark, said };
}
