import { isDeepStrictEqual } from "node:util";
import type { FastVoiceMarks, MarkLabel } from "../core/fastVoiceCommands.ts";
import { HANDED_CLIPBOARD_MAX } from "../core/theseTwo/clipboardMark.ts";
import {
  MARKS_NOT_CHANGED,
  type BrainEvent,
  type DetailItem,
  type EvidenceLine,
  type MarkOnScreen,
  type MarkView,
  type MarksView,
} from "../shared/ipc.ts";
import type { DetailJumps } from "./detailJumps.ts";
import type { MarksOverlayPayload } from "./guidedCoachOverlay.ts";

export { MARKS_NOT_CHANGED };

/**
 * "These two" (8A) in desktop main: the mark and dismiss keys, his marks by voice, and the
 * daemon's `marks` views passed on to her window. A mark's absolute path stays here; the window
 * gets a jump id instead, as her cards' items do (8B-3b), and opens by that id. Nothing here is
 * written to disk, and no log line carries a window title, a folder or a mark's text. Nothing here
 * moves the pointer, types, or takes focus: her window is only ever shown inactive, and so is the
 * overlay that outlines his marks while she answers about them.
 */

/** Where the daemon asks desktop main for his clipboard; on Linux it reads Klipper itself. */
const HANDS_OVER_CLIPBOARD: ReadonlySet<NodeJS.Platform> = new Set(["win32", "darwin"]);

const NO_MARKS: MarksView = { marks: [], evidence: [], notice: null, awaitingCopy: false };

/** How long the highlights stay once the reply about his marks has ended (R78). */
const HIGHLIGHT_LINGER_MS = 8_000;
/** How often their places are asked for again while shown: he may scroll, or move a window. */
const HIGHLIGHT_RECHECK_MS = 2_000;

export type MarksLink = "dropped" | "restored";

export interface TheseTwoDesktopDeps {
  /** `process.platform`. */
  platform: NodeJS.Platform;
  /** One daemon call: the embedded daemon's `invokeRpc`, or the attached link's `call`. */
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  jumps: Pick<DetailJumps, "issue">;
  /** Sends a brain event to her window (`brain:event`). */
  toWindow(event: BrainEvent): void;
  /** Says her line about the marks as a read-out: words heard over it are not his (G26). */
  sayReadOut(line: string): void;
  /** Electron's clipboard text; read on win32/darwin only, when the daemon asks during a press. */
  readClipboard(): Promise<string>;
  /** Her window, or null when there is none. */
  window(): { isVisible(): boolean; showInactive(): void } | null;
  locked(): boolean;
  /** The click-through overlay's highlights, boxes and labels only; null ends them. */
  showMarks?(payload: MarksOverlayPayload | null): Promise<boolean>;
}

/** The highlights of one reply: its labels still held, and where each was when last asked. */
interface Highlight {
  labels: MarkLabel[];
  at: Map<MarkLabel, MarkOnScreen>;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function isLabel(value: unknown): value is MarkLabel {
  return value === "A" || value === "B";
}

function isMark(value: unknown): value is MarkView {
  if (typeof value !== "object" || value === null) return false;
  const mark = value as Record<string, unknown>;
  return (
    isLabel(mark["label"]) &&
    typeof mark["hidden"] === "boolean" &&
    typeof mark["preview"] === "string" &&
    (mark["openPath"] === undefined || typeof mark["openPath"] === "string")
  );
}

function isEvidence(value: unknown): value is EvidenceLine {
  if (typeof value !== "object" || value === null) return false;
  const line = value as Record<string, unknown>;
  return (
    (line["tag"] === "for" || line["tag"] === "against" || line["tag"] === "neutral") &&
    typeof line["text"] === "string"
  );
}

/** A view as the daemon sent it, only as well formed as it came; null when it is no view. */
export function readMarksView(raw: unknown): MarksView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const view = raw as Record<string, unknown>;
  const { marks, evidence, notice, awaitingCopy } = view;
  if (!Array.isArray(marks) || !marks.every(isMark)) return null;
  if (!Array.isArray(evidence) || !evidence.every(isEvidence)) return null;
  if (notice !== null && typeof notice !== "string") return null;
  if (typeof awaitingCopy !== "boolean") return null;
  return { marks, evidence, notice, awaitingCopy };
}

/** `marks.where`'s answer, or null for nothing to outline (and for anything that is no answer). */
function readMarkOnScreen(raw: unknown): MarkOnScreen | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { rect, verified } = raw as Record<string, unknown>;
  if (typeof rect !== "object" || rect === null || typeof verified !== "boolean") return null;
  const { x, y, width, height } = rect as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const box = { x, y, width, height } as MarkOnScreen["rect"];
  return box.width > 0 && box.height > 0 ? { rect: box, verified } : null;
}

/** A mark as her window gets it: the shown fields only, never `openPath` or `root`. */
export function shownMark(mark: MarkView): MarkView {
  return {
    label: mark.label,
    source: mark.source,
    route: mark.route,
    takenAt: mark.takenAt,
    place: mark.place,
    revision: mark.revision,
    ...(typeof mark.repeats === "string" ? { repeats: mark.repeats } : {}),
    preview: mark.preview,
    moreLines: mark.moreLines,
    cut: mark.cut,
    stale: mark.stale,
    hidden: mark.hidden,
  };
}

/** "Source/Shooter/MyActor.cpp:118-131" → that file at line 118; "ShooterGame.log:4212" likewise. */
function placeOf(place: string | null): { file?: string; line?: number } {
  const at = place === null ? null : /^(.+):(\d+)(?:-\d+)?$/.exec(place);
  if (!at?.[1] || !at[2]) return place ? { file: place } : {};
  return { file: at[1], line: Number(at[2]) };
}

/** The jump's item: only desktop main ever sees its path. */
function jumpItem(mark: MarkView & { openPath: string }): DetailItem {
  return { source: "diagnostics", text: "", openPath: mark.openPath, ...placeOf(mark.place) };
}

export class TheseTwoDesktop {
  private readonly deps: TheseTwoDesktopDeps;
  /** The mark key's press whose `marks.capture` is in flight; the clipboard is answered only then. */
  private pressing: object | null = null;
  /** Presses and spoken captures, one at a time: each reads what the last one left. */
  private presses: Promise<unknown> = Promise.resolve();
  /** Views reach the window in the order they came, each once its jump ids are issued. */
  private sending: Promise<void> = Promise.resolve();
  /** What is outlined while she answers about his marks; null between such replies. */
  private highlight: Highlight | null = null;
  private highlightEnds: ReturnType<typeof setTimeout> | null = null;
  private highlightRecheck: ReturnType<typeof setTimeout> | null = null;
  /** Each time the places are asked for, so that only the latest answers are shown. */
  private locating = 0;
  /** What the overlay was last given to show; null for nothing. */
  private outlined: MarksOverlayPayload | null = null;

  /** What her voice may do with his marks (`FastVoiceCommandContext.marks`). */
  readonly voice: FastVoiceMarks = {
    capture: (label) => this.captureByVoice(label),
    forget: (which) => this.forgetByVoice(which),
    reanchor: (which) => this.reanchorByVoice(which),
  };

  constructor(deps: TheseTwoDesktopDeps) {
    this.deps = deps;
  }

  /** A `marks` view from the daemon: her line is said as a read-out, and the window gets the view. */
  onMarks(raw: unknown): void {
    const view = readMarksView(raw);
    if (view === null) {
      console.warn("[these-two] a malformed marks view was dropped");
      return;
    }
    if (view.notice !== null && view.notice.trim() !== "") this.deps.sayReadOut(view.notice);
    this.send(view);
    this.followMarks(view);
  }

  /**
   * Every other event of hers: his marks are outlined from the reply whose call carried them until
   * 8 s after it ends, or until his next turn starts (R78). A turn she starts herself, and a later
   * part of the same message, ends nothing.
   */
  onEvent(event: BrainEvent): void {
    if (event.type === "reply-start") {
      const labels = event.marked?.marks.map(({ label }) => label) ?? [];
      if (labels.length === 0) return;
      this.endHighlightTimers();
      this.highlight = { labels, at: new Map() };
      void this.locate();
    } else if (event.type === "reply-end" || (event.type === "status" && event.state === "idle")) {
      if (this.highlight === null || this.highlightEnds !== null) return;
      this.highlightEnds = setTimeout(() => this.hideHighlight(), HIGHLIGHT_LINGER_MS);
      this.highlightEnds.unref?.();
    } else if (event.type === "status" && event.state === "thinking") {
      if (!event.initiated && event.correction !== true) this.hideHighlight();
    }
  }

  /** The screen locked, or the computer is going to sleep: nothing stays outlined. */
  onLock(): void {
    this.hideHighlight();
  }

  /**
   * The mark key. A hidden window is shown without focus, as push-to-talk shows it, and only once
   * the capture is done: shown before, her own window could be the one in front when it is read.
   */
  pressMark(): Promise<void> {
    return this.oneAtATime(async () => {
      const press = {};
      this.pressing = press;
      try {
        await this.deps.call("marks.capture", {});
      } catch (error) {
        console.warn("[these-two] the mark key's call failed:", errorName(error));
      } finally {
        if (this.pressing === press) this.pressing = null;
      }
      const window = this.deps.window();
      if (!this.deps.locked() && window !== null && !window.isVisible()) window.showInactive();
    });
  }

  /**
   * The daemon's ask for his clipboard (`ui.marksClipboard`, or the embedded daemon's bridge): on
   * win32/darwin, at copy-then-mark, after its exclusions. Answered only while this desktop's own
   * press of the mark key is in flight and the screen is not locked: the text, cut as the daemon
   * cuts it, which hashes it itself. Null otherwise, when it cannot be read, and when a lock or the
   * press's end came while it was read.
   */
  async answerClipboard(want: unknown): Promise<string | null> {
    const press = this.pressing;
    if (press === null || (want !== "hash" && want !== "text")) return null;
    if (!HANDS_OVER_CLIPBOARD.has(this.deps.platform) || this.deps.locked()) return null;
    let text: string;
    try {
      text = await this.deps.readClipboard();
    } catch (error) {
      console.warn("[these-two] the clipboard could not be read:", errorName(error));
      return null;
    }
    if (this.deps.locked() || this.pressing !== press) return null;
    return text.slice(0, HANDED_CLIPBOARD_MAX);
  }

  /** The dismiss key: both marks go, and any copy the mark key was waiting for. */
  pressDismiss(): Promise<void> {
    return this.oneAtATime(async () => {
      try {
        await this.deps.call("marks.forget", { which: "both" });
      } catch (error) {
        console.warn("[these-two] the dismiss key's call failed:", errorName(error));
      }
    });
  }

  /** From her window's panel: forget one mark or both. */
  async forget(which: MarkLabel | "both"): Promise<void> {
    await this.deps.call("marks.forget", { which });
  }

  /** From her window's panel: his answer to a stale mark. */
  async reanchor(label: MarkLabel, accept: boolean): Promise<void> {
    await this.deps.call("marks.reanchor", { label, accept });
  }

  /**
   * The daemon's marks as they are now, to her window (on attaching, on a new connection, and on
   * every load of her page). A restarted daemon holds none, so the panel clears. Nothing is said.
   */
  async resync(): Promise<void> {
    try {
      const view = readMarksView(await this.deps.call("marks.list"));
      if (view === null) return;
      this.send({ ...view, notice: null });
    } catch (error) {
      console.warn("[these-two] her marks could not be listed:", errorName(error));
    }
  }

  /**
   * Follows the attached link: a dropped one clears the panel (the daemon may be gone, and its
   * marks with it), and a new one sends the daemon's marks again. Returns a function that stops.
   */
  followLink(link: { onLinkChange(listener: (link: MarksLink) => void): () => void }): () => void {
    return link.onLinkChange((change) => {
      if (change === "restored") {
        void this.resync();
        return;
      }
      this.send(NO_MARKS);
      this.hideHighlight();
    });
  }

  /**
   * The marks changed while they are outlined: one forgotten or hidden now loses its outline at
   * once, and the places of the others are asked for again.
   */
  private followMarks(view: MarksView): void {
    const { highlight } = this;
    if (highlight === null) return;
    const held = (label: MarkLabel): boolean =>
      view.marks.some((mark) => mark.label === label && !mark.hidden);
    const gone = highlight.labels.filter((label) => !held(label));
    highlight.labels = highlight.labels.filter(held);
    if (highlight.labels.length === 0) {
      this.hideHighlight();
      return;
    }
    const dropped = gone.filter((label) => highlight.at.delete(label));
    if (dropped.length > 0) this.draw(highlight);
    void this.locate();
  }

  /**
   * Asks the daemon where each mark is now and outlines those it answers for, and again every
   * 2 s while they are shown, so that an outline does not stay on what he scrolled or moved away.
   * No answer, or a failed one, outlines nothing: the daemon is what checks his exclusions.
   */
  private async locate(): Promise<void> {
    const { highlight } = this;
    if (highlight === null || this.deps.showMarks === undefined) return;
    const asked = ++this.locating;
    const found = await Promise.all(
      highlight.labels.map(async (label) => {
        const raw = await this.deps.call("marks.where", { label }).catch((error: unknown) => {
          console.warn("[these-two] a mark's place could not be asked for:", errorName(error));
          return null;
        });
        return { label, on: readMarkOnScreen(raw) };
      }),
    );
    // Ended, replaced or asked again since, or the screen locked: these answers are old.
    if (this.highlight !== highlight || this.locating !== asked || this.deps.locked()) return;
    highlight.at = new Map(found.flatMap(({ label, on }) => (on === null ? [] : [[label, on]])));
    this.draw(highlight);
    if (this.highlightRecheck !== null) clearTimeout(this.highlightRecheck);
    this.highlightRecheck = setTimeout(() => void this.locate(), HIGHLIGHT_RECHECK_MS);
    this.highlightRecheck.unref?.();
  }

  private draw(highlight: Highlight | null): void {
    const marks = [...(highlight?.at ?? [])].map(([label, { rect, verified }]) => ({
      label,
      rect,
      verified,
      pulse: false,
    }));
    const payload = marks.length > 0 ? { marks } : null;
    if (isDeepStrictEqual(payload, this.outlined)) return;
    this.outlined = payload;
    this.deps.showMarks?.(payload).catch((error: unknown) => {
      console.warn("[these-two] the marks could not be outlined:", errorName(error));
    });
  }

  private hideHighlight(): void {
    this.endHighlightTimers();
    this.highlight = null;
    this.draw(null);
  }

  private endHighlightTimers(): void {
    if (this.highlightEnds !== null) clearTimeout(this.highlightEnds);
    if (this.highlightRecheck !== null) clearTimeout(this.highlightRecheck);
    this.highlightEnds = null;
    this.highlightRecheck = null;
  }

  private captureByVoice(label: MarkLabel | null): Promise<void> {
    return this.oneAtATime(async () => {
      // On win32/darwin the clipboard is answered for the key alone: the IDE alone is offered.
      const ideOnly = HANDS_OVER_CLIPBOARD.has(this.deps.platform);
      await this.deps.call("marks.capture", {
        ...(label === null ? {} : { label }),
        ...(ideOnly ? { ideOnly } : {}),
      });
    });
  }

  private async forgetByVoice(which: MarkLabel | "both"): Promise<string> {
    // Asked first, so the line names what was there; forgetting goes ahead without it.
    const held = await this.heldNow().catch(() => null);
    if (which !== "both" && held !== null && !held.some((mark) => mark.label === which)) {
      return held.length === 0 ? "Nothing is marked." : `${which} isn't marked.`;
    }
    await this.deps.call("marks.forget", { which });
    if (which !== "both") return `Forgot ${which}.`;
    if (held === null || held.length === 2) return "Cleared both.";
    return held[0] ? `Cleared ${held[0].label}.` : "Nothing is marked.";
  }

  private async reanchorByVoice(which: MarkLabel | "both"): Promise<string> {
    const held = await this.heldNow();
    if (held.length === 0) return "Nothing is marked.";
    const asked = held.filter((mark) => which === "both" || mark.label === which);
    if (asked.length === 0) return `${which} isn't marked.`;
    // A hidden mark is never looked for: that would read the place he excluded.
    const stale = asked.filter((mark) => mark.stale !== null && !mark.hidden);
    if (stale.length === 0) {
      return asked.length === 2
        ? "A and B haven't moved."
        : `${asked[0]?.label ?? which} hasn't moved.`;
    }
    const lines: string[] = [];
    for (const { label } of stale) {
      const after = readMarksView(await this.deps.call("marks.reanchor", { label, accept: true }));
      const now = after?.marks.find((mark) => mark.label === label);
      lines.push(
        now !== undefined && now.stale === null && now.place !== null
          ? `Re-anchored ${label}.`
          : `I couldn't find ${label} again, so I'll go by the text you marked.`,
      );
    }
    return lines.join(" ");
  }

  /** The marks the daemon holds now; throws when it cannot be asked. */
  private async heldNow(): Promise<MarkView[]> {
    const view = readMarksView(await this.deps.call("marks.list"));
    if (view === null) throw new Error("No marks view");
    return view.marks;
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.presses.then(work, work);
    this.presses = run.catch(() => undefined);
    return run;
  }

  private send(view: MarksView): void {
    this.sending = this.sending.then(async () => {
      this.deps.toWindow({ type: "marks", view: await this.shown(view) });
    });
    this.sending = this.sending.catch((error: unknown) => {
      console.warn("[these-two] a marks view did not reach the window:", errorName(error));
    });
  }

  /** Paths stripped; a jump id for each shown mark with a place to open. */
  private async shown(view: MarksView): Promise<MarksView> {
    const marks = view.marks.map(shownMark);
    const jumpable = view.marks.flatMap((mark, at) =>
      typeof mark.openPath === "string" && !mark.hidden
        ? [{ at, item: jumpItem({ ...mark, openPath: mark.openPath }) }]
        : [],
    );
    if (jumpable.length > 0) {
      try {
        const issued = await this.deps.jumps.issue(jumpable.map(({ item }) => item));
        jumpable.forEach(({ at }, i) => {
          const jumpId = issued[i]?.jumpId;
          const mark = marks[at];
          if (jumpId !== undefined && mark !== undefined) marks[at] = { ...mark, jumpId };
        });
      } catch (error) {
        console.warn("[these-two] a mark's jump could not be issued:", errorName(error));
      }
    }
    const evidence = view.evidence.map(({ tag, text }) => ({ tag, text }));
    return { marks, evidence, notice: view.notice, awaitingCopy: view.awaitingCopy };
  }
}

/** The mark and dismiss keys, for `applyHotkeys` (an empty key is unbound). */
export function markKeyBindings(
  hotkeys: { markSelection: string; dismissMarks: string },
  desktop: Pick<TheseTwoDesktop, "pressMark" | "pressDismiss">,
): [string, () => void][] {
  return [
    [hotkeys.markSelection.trim(), () => void desktop.pressMark()],
    [hotkeys.dismissMarks.trim(), () => void desktop.pressDismiss()],
  ];
}

/** Registers each bound key; one the desktop refuses (or throws on) is reported as failed. */
export function registerShortcuts(
  bindings: readonly (readonly [string, () => void])[],
  shortcuts: { register(accelerator: string, callback: () => void): boolean },
): { failed: string[] } {
  const failed: string[] = [];
  for (const [accel, handler] of bindings) {
    if (!accel) continue;
    try {
      if (!shortcuts.register(accel, handler)) failed.push(accel);
    } catch {
      failed.push(accel);
    }
  }
  return { failed };
}

/** The daemon's error stays here, by its name only: its words could carry a path. */
async function changingMarks(change: () => Promise<void>): Promise<void> {
  const changed = await change().then(
    () => true,
    (error: unknown) => {
      console.warn("[these-two] the panel's change failed:", errorName(error));
      return false;
    },
  );
  if (!changed) throw new Error(MARKS_NOT_CHANGED);
}

/** Her window's panel: forget and re-anchor, answered for her own window only. */
export function registerMarksIpc(
  ipcMain: Pick<Electron.IpcMain, "handle">,
  deps: {
    fromMainWindow(event: Electron.IpcMainInvokeEvent): boolean;
    marks: Pick<TheseTwoDesktop, "forget" | "reanchor">;
  },
): void {
  ipcMain.handle("marks:forget", async (event, which: unknown): Promise<void> => {
    if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
    if (which !== "both" && !isLabel(which)) throw new Error("Forget A, B or both.");
    await changingMarks(() => deps.marks.forget(which));
  });
  ipcMain.handle(
    "marks:reanchor",
    async (event, label: unknown, accept: unknown): Promise<void> => {
      if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
      if (!isLabel(label) || typeof accept !== "boolean") {
        throw new Error("Re-anchor A or B, yes or no.");
      }
      await changingMarks(() => deps.marks.reanchor(label, accept));
    },
  );
}
