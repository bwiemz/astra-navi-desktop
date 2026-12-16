/**
 * "These two" (8A) in the daemon: the one store of his marks, what a press of the mark key runs,
 * the re-check after each change, the evidence between A and B, and the drops (lock, quit, idle).
 * Marks live in memory only. The view goes out as a `marks` brain event, which stays on this PC;
 * the only line logged is the capture's trace line (no text, no title, no path).
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { clientOriginOf } from "../core/a11yScreenRects.ts";
import type { AccessibilitySwitch } from "../core/accessibilitySwitch.ts";
import type { WindowDetail } from "../core/desktop.ts";
import type { ExclusionPolicy, ExclusionTarget } from "../core/exclusionPolicy.ts";
import {
  gitFileUncommitted,
  gitGrepFixed,
  gitHead,
  gitLinesChanged,
  gitRepoRoot,
  gitShowHead,
} from "../core/gitReadOnly.ts";
import type { IdeBridgeServer } from "../core/ideBridge.ts";
import { ideFamilyMatches } from "../core/ideWindowMatch.ts";
import type { PlatformAdapter, SelectionRead } from "../core/platform/adapter.ts";
import {
  anchorCode,
  anchorLog,
  readBranchString,
  readFileCapped,
  recheck,
  type AnchorDeps,
} from "../core/theseTwo/anchor.ts";
import {
  boxOnScreen,
  capture,
  LOCKED_SAID,
  windowIsPrivate,
  type CaptureDeps,
  type CaptureOptions,
  type ForegroundWindow,
  type IdeSelection,
} from "../core/theseTwo/capture.ts";
import {
  ClipboardMark,
  HANDED_CLIPBOARD_MAX,
  klipperCurrentItem,
  type ClipboardSource,
  type ClipboardWant,
} from "../core/theseTwo/clipboardMark.ts";
import { markedPairBlock, marksStub, type MarkedTurn } from "../core/theseTwo/markedPrompt.ts";
import {
  MarkStore,
  placeOf,
  staleQuestion,
  type Label,
  type MarkOrigin,
} from "../core/theseTwo/marks.ts";
import { pairEvidence, rolesOf, type PairEvidenceDeps } from "../core/theseTwo/pairEvidence.ts";
import type { FileAnchor, LogAnchor, Mark, Rect } from "../core/theseTwo/types.ts";
import { readLogLine } from "../core/theseTwo/unrealLogLine.ts";
import {
  detectActiveUnrealProject,
  findLatestUnrealBuildLog,
  parseUnrealBuildLog,
  readLogTail,
} from "../core/unrealBuildWatch.ts";
import { windowRectOf } from "../core/workPresenceHost.ts";
import type { BrainEvent, EvidenceLine, MarkOnScreen, MarksView } from "../shared/ipc.ts";

/** Held while `theseTwo.keepAccessibilityOn` is on. */
export const KEEP_HOLDER = "these-two";

export interface TheseTwoSettings {
  keepAccessibilityOn: boolean;
  chromeNoteShown: boolean;
}

/**
 * Asks a desktop for his clipboard at copy-then-mark (win32/darwin): its text, or null when it was
 * not read. Desktop main answers only while its own press of the mark key is in flight.
 */
export type AskClipboard = (want: ClipboardWant) => Promise<unknown>;

/** Where the desktop holds the clipboard and the daemon asks for it; Linux reads Klipper here. */
const DESKTOP_CLIPBOARD: ReadonlySet<NodeJS.Platform> = new Set(["win32", "darwin"]);

type IdeBridgeView = Pick<
  IdeBridgeServer,
  "isRunning" | "listClients" | "getCursorContext" | "getAllowedWorkspaces" | "listWorkspaces"
>;

export interface TheseTwoWiringDeps {
  config: {
    readonly value: { theseTwo: TheseTwoSettings };
    update(patch: { theseTwo: TheseTwoSettings }): Promise<void>;
  };
  emit(event: BrainEvent): void;
  /** A setting she changed herself (the Chrome note's flag): attached desktops reload theirs. */
  onConfigChanged?(path: string): void;
  /** The desktop in this process (embedded): asked before the client that pressed. */
  desktopClipboard?: AskClipboard;
  /** The screen is locked or her data is. */
  locked(): boolean;
  adapter(): Pick<PlatformAdapter, "platform" | "windowManager" | "accessibilityTree"> | null;
  accessibilitySwitch(): Pick<AccessibilitySwitch, "hold"> | null;
  ideBridge(): IdeBridgeView | null;
  exclusionPolicy():
    (Pick<ExclusionPolicy, "isExcluded"> & Partial<Pick<ExclusionPolicy, "onChange">>) | null;
  /** Build watch's approved roots. */
  approvedRoots(): readonly string[];
  // Seams for tests; the daemon leaves them out.
  /** Linux's clipboard (Klipper by default). */
  clipboardSource?: ClipboardSource;
  anchor?: Partial<AnchorDeps>;
  recheck?: typeof recheck;
  linesChanged?: PairEvidenceDeps["linesChanged"];
  latestBuildAt?: (warningPath: string | null) => PairEvidenceDeps["latestBuildAt"];
  now?: () => number;
  log?: (line: string) => void;
  idleMs?: number;
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The latest Unreal build log's time, counted only when it is a real build: not the warning's own
 * log (in Saved/Logs the newest .log is usually the editor log holding the warning, written after
 * it), and its tail shows a build that went red or green. Never claims a build it didn't see.
 */
export function latestBuildAtFor(
  warningPath: string | null,
): (projectDir: string) => Promise<number | null> {
  return async (projectDir) => {
    try {
      const file = await findLatestUnrealBuildLog(projectDir);
      if (file === null) return null;
      const real = await realpath(file);
      if (warningPath !== null) {
        const warning = await realpath(warningPath).catch(() => path.resolve(warningPath));
        if (samePath(real, warning)) return null;
      }
      const { status } = parseUnrealBuildLog(await readLogTail(real), { projectDir });
      if (status !== "red" && status !== "green") return null;
      return (await stat(real)).mtimeMs;
    } catch {
      return null;
    }
  };
}

/**
 * The IDE selection's lines from the bridge's range (1-based, end column exclusive). A range that
 * ends at column 1 of a later line selects nothing on that line, so the last line is the one
 * before it; any other end column includes the end line. 0 when the IDE sent no range.
 */
export function selectionLines(
  range: {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  } | null,
): { startLine: number; endLine: number } {
  if (range === null) return { startLine: 0, endLine: 0 };
  const endLine =
    range.endLine > range.startLine && range.endColumn <= 1 ? range.endLine - 1 : range.endLine;
  return { startLine: range.startLine, endLine };
}

/**
 * One turn's block, the stub its saved forms keep, the facts given with it, and each mark's label
 * and shown place for the reply's log entry (R66a), as the panel shows them.
 */
function turnOf(marks: readonly Mark[], evidence: readonly EvidenceLine[]): MarkedTurn {
  return {
    block: markedPairBlock(marks, evidence),
    stub: marksStub(marks.map((mark) => mark.label)),
    evidence,
    shown: marks.map((mark) => ({ label: mark.label, place: placeOf(mark.anchor) })),
  };
}

/** The client area's origin, only when the window manager gave it: a guess would move a box. */
function knownClientOrigin(w: WindowDetail): { x: number; y: number } | null {
  return typeof w.clientX === "number" && typeof w.clientY === "number" ? clientOriginOf(w) : null;
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Her own windows, by class: she stands beside things, and her overlay covers the whole screen. */
const OWN_APP = /^(?:astra|ai).?(?:navi|chan)/i;

/** Whether another window lies over any of `rect`: what shows there is that window's, not `w`'s. */
function coveredIn(rect: Rect, w: WindowDetail, windows: readonly WindowDetail[]): boolean {
  return windows.some(
    (over) =>
      over.id !== w.id &&
      !over.minimized &&
      over.elsewhere !== true &&
      !OWN_APP.test(over.app) &&
      (over.order === undefined || w.order === undefined || over.order > w.order) &&
      over.x < rect.x + rect.width &&
      rect.x < over.x + over.width &&
      over.y < rect.y + rect.height &&
      rect.y < over.y + over.height,
  );
}

function isGone(mark: Mark): boolean {
  return mark.stale !== null && "gone" in mark.stale;
}

export class TheseTwoWiring {
  readonly store: MarkStore;
  private readonly deps: TheseTwoWiringDeps;
  private readonly clipboard: ClipboardMark;
  private readonly klipper: ClipboardSource;
  /** The client whose press is being captured, asked for the clipboard; null between captures. */
  private askClient: AskClipboard | null = null;
  private readonly now: () => number;
  private readonly anchorDeps: AnchorDeps;
  private evidence: EvidenceLine[] = [];
  /** The two marks `evidence` was worked out for: a changed or replaced mark makes it stale. */
  private evidenceFor: readonly [Mark, Mark] | null = null;
  /** The last view sent; it starts as the empty panel, so an empty view is never sent first. */
  private lastSent = JSON.stringify({ marks: [], evidence: [], notice: null, awaitingCopy: false });
  private chain: Promise<unknown> = Promise.resolve();
  /** Bumped by a lock and by her stop, so a capture that was reading then takes nothing. */
  private epoch = 0;
  private stopped = false;
  private keepWanted = false;
  private keepTurn = 0;
  private keepRelease: (() => void) | null = null;
  /** The policy whose rule changes re-send the view (M4), and the call that stops listening. */
  private watched: { policy: object | null; stop: (() => void) | null } = {
    policy: null,
    stop: null,
  };

  constructor(deps: TheseTwoWiringDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.klipper = deps.clipboardSource ?? klipperCurrentItem();
    this.clipboard = new ClipboardMark({
      source: { readCurrent: (want) => this.readClipboard(want) },
      now: this.now,
    });
    this.store = new MarkStore({
      now: this.now,
      ...(deps.idleMs === undefined ? {} : { idleMs: deps.idleMs }),
      hiddenNow: (mark, origin) => this.hidden(mark, origin),
      awaitingCopy: () => this.clipboard.pending(),
      onChange: (view) => {
        this.evidence = [];
        this.evidenceFor = null;
        this.publish(view);
      },
    });
    this.anchorDeps = {
      repos: () => Promise.resolve(this.repos()),
      unrealProject: () => this.unrealProject(),
      readBranch: readBranchString,
      readFile: readFileCapped,
      readLogLine,
      git: {
        root: gitRepoRoot,
        head: gitHead,
        grep: gitGrepFixed,
        uncommitted: gitFileUncommitted,
        showHead: gitShowHead,
      },
      // Inside an allowed folder, an excluded subfolder, Saved/Logs or file is still not read (M3).
      excluded: (file) => this.excluded({ path: file }),
      ...deps.anchor,
    };
  }

  /**
   * One press of the mark key, or "mark this" / "mark this as B". `askClient` is the client that
   * pressed (attached): on win32/darwin it is asked for the clipboard at copy-then-mark only.
   */
  capture(
    params: { label?: Label } & CaptureOptions = {},
    askClient?: AskClipboard,
  ): Promise<MarksView> {
    return this.serial(async () => {
      const epoch = this.epoch;
      const { label, ...options } = params;
      this.askClient = askClient ?? null;
      try {
        const outcome = await capture(this.store, this.captureDeps(), label, options);
        return await this.refresh(outcome.said, epoch);
      } finally {
        this.askClient = null;
      }
    });
  }

  forget(which: Label | "both"): Promise<MarksView> {
    return this.serial(async () => {
      const epoch = this.epoch;
      if (which === "both") this.clipboard.clear();
      this.store.forget(which, "asked");
      return this.refresh(null, epoch);
    });
  }

  /**
   * His marks for one turn of his own (spec §7), or null with none to send: none held, every one
   * held hidden now, her stop, or a lock. Re-checked first, by the same refresh a capture runs,
   * so a moved mark is asked about once in the view's notice and the block shows each mark as it
   * is now. The block is for that turn's model call only; its saved forms keep `stub`.
   */
  marksForTurn(): Promise<MarkedTurn | null> {
    return this.serial(async () => {
      const epoch = this.epoch;
      if (this.stopped || this.deps.locked()) return null;
      let evidence: readonly EvidenceLine[] = [];
      try {
        await this.refresh(null, epoch);
        evidence = this.evidence;
      } catch {
        // Not re-checked: the marks go as they were taken, with no facts between them.
      }
      // A lock (or her stop) while they were re-checked: nothing goes.
      if (this.epoch !== epoch) return null;
      // Counts as using them; a mark hidden now is left out (and then so is the evidence).
      const marks = this.store.forTurn();
      if (marks.length === 0) return null;
      return turnOf(marks, marks.length === 2 ? evidence : []);
    });
  }

  /**
   * The marks as held now, for a turn that could not wait for `marksForTurn` (a re-check slow on
   * git or a log): no re-check and no queue, a hidden mark still left out, and the facts last
   * worked out only while they are for these same two marks. Null as `marksForTurn` would be.
   */
  marksAsHeld(): MarkedTurn | null {
    if (this.stopped || this.deps.locked()) return null;
    const marks = this.store.forTurn();
    if (marks.length === 0) return null;
    const [a, b] = marks;
    const pair = this.evidenceFor;
    const same = pair !== null && a === pair[0] && b === pair[1];
    return turnOf(marks, same ? this.evidence : []);
  }

  /** The marks as they are now, without re-checking (for a desktop that attaches). */
  list(): MarksView {
    return this.store.view((m, o) => this.hidden(m, o), this.evidence, null);
  }

  /**
   * Where a mark is on screen now, asked just before it is highlighted (spec §5, R77). Its window's
   * frame, unless three things hold: the window is where it was at the mark, the range reads the
   * same, and its box could be read; then that box, `verified`, if no other window lies over it.
   * Null when there is nothing to outline: no such mark, a lock, a window gone, minimized or on
   * another desktop, or one he has kept her out of since (or that shows something private now),
   * checked before the range is read and again after.
   * It takes no hold on the accessibility switch: off, a program that needs it is approximate.
   */
  async where(label: Label): Promise<MarkOnScreen | null> {
    const epoch = this.epoch;
    const mark = this.store.get(label);
    const place = this.store.placeFor(label);
    const look = async (): Promise<{ w: WindowDetail; all: readonly WindowDetail[] } | null> => {
      const layout = await this.deps
        .adapter()
        ?.windowManager.layout()
        .catch(() => null);
      if (this.stopped || this.epoch !== epoch || this.deps.locked()) return null;
      if (this.store.get(label) !== mark || this.hiddenNow(label)) return null;
      const all = layout?.windows ?? [];
      const w = all.find((win) => win.id === place?.windowId);
      if (!w || w.minimized || w.elsewhere === true || !(w.width > 0 && w.height > 0)) return null;
      const { app, title } = w;
      return windowIsPrivate(app, title) || this.excluded({ app, title }) ? null : { w, all };
    };
    if (mark === null || !place || this.stopped || this.deps.locked()) return null;
    const before = await look();
    if (before === null) return null;
    const unmoved = (w: WindowDetail): boolean =>
      mark.windowRect !== null && sameRect(windowRectOf(w), mark.windowRect);
    const tree = this.deps.adapter()?.accessibilityTree;
    const { range } = place;
    if (range === null || !tree?.selectionExtents || !unmoved(before.w)) {
      return { rect: windowRectOf(before.w), verified: false };
    }
    const now = await tree
      .selectionExtents({ pid: range.pid, frame: range.frame, spans: range.spans })
      .catch(() => null);
    const after = await look();
    if (after === null) return null;
    const frame = windowRectOf(after.w);
    const reads = now !== null && "digest" in now && now.digest === range.digest ? now.box : null;
    const rect = unmoved(after.w) ? boxOnScreen(reads, knownClientOrigin(after.w), frame) : null;
    return rect === null || coveredIn(rect, after.w, after.all)
      ? { rect: frame, verified: false }
      : { rect, verified: true };
  }

  /**
   * His answer to a stale mark. Yes: a moved mark follows its lines, one taken on another branch
   * is found again on this one, a gone one is looked for by its text anywhere. No: it is kept as
   * taken (still shown stale) and she stops asking.
   */
  reanchor(label: Label, accept: boolean): Promise<MarksView> {
    return this.serial(async () => {
      const epoch = this.epoch;
      const mark = this.store.get(label);
      if (mark !== null && !accept) this.store.stopAsking(label);
      // A hidden mark is not looked for: that would read the place he excluded.
      if (mark !== null && accept && mark.stale !== null && !this.hiddenNow(label)) {
        const anchor = await this.anchorAgain(mark);
        // A lock while it was looked for: nothing found is kept, and nothing more is read.
        if (this.epoch !== epoch) return this.afterLock(null);
        if (this.store.get(label) === mark) {
          this.store.update(label, { anchor, stale: null });
          this.store.resumeAsking(label);
        }
      }
      return this.refresh(null, epoch);
    });
  }

  /** The screen locked (or the computer is going to sleep, which reaches the daemon as a lock). */
  onLock(): void {
    this.epoch += 1;
    this.clipboard.clear();
    this.store.forget("both", "lock");
    this.publish(this.list());
  }

  /** Her start, the first or one after a stop: marks may be taken, and the kept hold is taken. */
  start(): void {
    this.stopped = false;
    this.syncKeepSwitch();
  }

  /** Her stop: both marks and any pending copy go, and the kept hold is let go. */
  stop(): void {
    this.stopped = true;
    this.epoch += 1;
    this.clipboard.clear();
    this.store.forget("both", "quit");
    this.store.dispose();
    this.watched.stop?.();
    this.watched = { policy: null, stop: null };
    this.syncKeepSwitch();
  }

  /**
   * Holds the switch from her start, or from when the setting is turned on, until it is turned
   * off. Only where selections are read over the accessibility bus (Linux).
   */
  syncKeepSwitch(): void {
    const want =
      !this.stopped &&
      this.deps.config.value.theseTwo.keepAccessibilityOn === true &&
      this.canReadSelections();
    if (want === this.keepWanted) return;
    this.keepWanted = want;
    const turn = ++this.keepTurn;
    if (!want) {
      const release = this.keepRelease;
      this.keepRelease = null;
      release?.();
      return;
    }
    const owner = this.deps.accessibilitySwitch();
    if (owner === null) return;
    owner.hold(KEEP_HOLDER).then(
      (release) => {
        if (turn !== this.keepTurn || !this.keepWanted) release();
        else this.keepRelease = release;
      },
      () => {
        // Not held: the next change of setting tries again.
        if (turn === this.keepTurn) this.keepWanted = false;
      },
    );
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private publish(view: MarksView): void {
    this.watchExclusions();
    const key = JSON.stringify(view);
    if (view.notice === null && key === this.lastSent) return;
    this.lastSent = key;
    this.deps.emit({ type: "marks", view });
  }

  /**
   * Listens to the policy in force, from the first view sent: a rule he adds while a mark is shown
   * hides it at once (G40 e, again before display), not at the next change. The policy can be
   * replaced, so it is looked up each time; after her stop nothing listens until a view is sent.
   */
  private watchExclusions(): void {
    if (this.stopped) return;
    const policy = this.deps.exclusionPolicy();
    if (policy === this.watched.policy) return;
    this.watched.stop?.();
    const stop = policy?.onChange?.(() => this.publish(this.list())) ?? null;
    this.watched = { policy, stop };
  }

  /**
   * After every capture, forget and re-anchor: re-check the marks (a gone one is not followed again
   * until he re-anchors or clears it), ask once about any newly stale one, work out the evidence,
   * and send the view, so the panel shows it before he asks. `epoch` is the one its job started
   * in: a lock (or her stop) since then ends it at once, with nothing more read and no notice but
   * a press's "your screen is locked": any other would speak of the marks the lock dropped.
   */
  private async refresh(said: string | null, epoch: number): Promise<MarksView> {
    const check = this.deps.recheck ?? recheck;
    for (const mark of this.store.all()) {
      if (this.epoch !== epoch) break;
      // A gone mark waits for him; a hidden one is not looked at (no re-check, no git).
      if (isGone(mark) || this.hiddenNow(mark.label)) continue;
      const r = await check(mark, this.anchorDeps);
      if (this.epoch !== epoch) break;
      if (this.store.get(mark.label) !== mark) continue; // dropped or replaced meanwhile
      this.store.update(mark.label, { stale: r.stale, ...(r.anchor ? { anchor: r.anchor } : {}) });
    }
    if (this.epoch !== epoch) return this.afterLock(said);
    const questions: string[] = [];
    for (const label of ["A", "B"] as const) {
      const mark = this.store.get(label);
      if (mark === null || !this.store.shouldAsk(label) || this.hiddenNow(label)) continue;
      const q = staleQuestion(mark);
      if (q !== null) questions.push(q);
      this.store.noteAsked(label);
    }
    const a = this.store.get("A");
    const b = this.store.get("B");
    let evidence: EvidenceLine[] = [];
    if (a !== null && b !== null && !this.hiddenNow("A") && !this.hiddenNow("B")) {
      evidence = await pairEvidence(a, b, this.evidenceDeps(a, b, epoch)).catch(() => []);
      if (this.epoch !== epoch) return this.afterLock(said);
      if (this.store.get("A") !== a || this.store.get("B") !== b) evidence = [];
    }
    this.evidence = evidence;
    this.evidenceFor = evidence.length > 0 && a !== null && b !== null ? [a, b] : null;
    const notice = [said, ...questions].filter((s): s is string => s !== null).join(" ");
    const view = this.store.view((m, o) => this.hidden(m, o), evidence, notice || null);
    this.publish(view);
    return view;
  }

  /**
   * What a job cut short by a lock or her stop sends: the marks as held now, and no notice but
   * the press's own "your screen is locked", which names nothing of a mark.
   */
  private afterLock(said: string | null): MarksView {
    const notice = said === LOCKED_SAID ? said : null;
    const view = this.store.view((m, o) => this.hidden(m, o), this.evidence, notice);
    this.publish(view);
    return view;
  }

  private hiddenNow(label: Label): boolean {
    return this.list().marks.some((m) => m.label === label && m.hidden);
  }

  /** Git and the build log for the pair, read only while `epoch` holds (no lock since). */
  private evidenceDeps(a: Mark, b: Mark, epoch: number): PairEvidenceDeps {
    const warning = rolesOf(a, b)?.warning.anchor;
    const warningPath = warning?.kind === "log" ? warning.path : null;
    const linesChanged = this.deps.linesChanged ?? gitLinesChanged;
    const latestBuildAt = (this.deps.latestBuildAt ?? latestBuildAtFor)(warningPath);
    const current = (): boolean => this.epoch === epoch;
    return {
      linesChanged: (...args) =>
        current() ? linesChanged(...args) : Promise.reject(new Error("locked")),
      latestBuildAt: (projectDir) =>
        current() ? latestBuildAt(projectDir) : Promise.resolve(null),
    };
  }

  private async anchorAgain(mark: Mark): Promise<FileAnchor | LogAnchor | null> {
    const { stale, anchor } = mark;
    if (stale !== null && "moved" in stale && anchor?.kind === "file") {
      const span = anchor.endLine - anchor.startLine;
      return { ...anchor, startLine: stale.moved.to, endLine: stale.moved.to + span };
    }
    // Another branch: found again on the one he is on. Gone: looked for by its text anywhere.
    if (anchor?.kind === "log") return anchorLog(mark.text, this.anchorDeps);
    return anchorCode(mark.text, this.anchorDeps);
  }

  /** At display: the window it came from, or its place, may be excluded since. Fails closed. */
  private hidden(mark: Mark, origin: MarkOrigin | null): boolean {
    const policy = this.deps.exclusionPolicy();
    if (policy === null) return true;
    if (origin !== null) {
      if (windowIsPrivate(origin.app ?? "", origin.title ?? "")) return true;
      if (policy.isExcluded(origin)) return true;
    }
    return mark.anchor !== null && policy.isExcluded({ path: mark.anchor.path });
  }

  private excluded(target: ExclusionTarget): boolean {
    const policy = this.deps.exclusionPolicy();
    return policy === null || policy.isExcluded(target);
  }

  private canReadSelections(): boolean {
    const adapter = this.deps.adapter();
    return (
      adapter?.platform === "linux" && typeof adapter.accessibilityTree.readSelection === "function"
    );
  }

  private captureDeps(): CaptureDeps {
    const epoch = this.epoch;
    const settings = (): TheseTwoSettings => this.deps.config.value.theseTwo;
    return {
      foreground: () => this.foreground(),
      isExcluded: (target) => this.excluded(target),
      ideSelection: (app, title) => this.ideSelection(app, title),
      readSelection: () => this.readSelection(),
      // The setting is on and its hold is really in place.
      keepSwitchOn: () => settings().keepAccessibilityOn === true && this.keepRelease !== null,
      hold: (holder) => {
        const owner = this.deps.accessibilitySwitch();
        return owner !== null && this.canReadSelections()
          ? owner.hold(holder)
          : Promise.resolve(() => undefined);
      },
      clipboard: this.clipboard,
      anchor: this.anchorDeps,
      locked: () => this.stopped || this.epoch !== epoch || this.deps.locked(),
      hiddenNow: (mark, origin) => this.hidden(mark, origin),
      chromeNoteShown: () => settings().chromeNoteShown === true,
      noteChromeShown: () => {
        void this.deps.config.update({ theseTwo: { ...settings(), chromeNoteShown: true } }).then(
          () => this.deps.onConfigChanged?.("theseTwo"),
          () => undefined,
        );
      },
      now: this.now,
      ...(this.deps.log ? { log: this.deps.log } : {}),
    };
  }

  /**
   * His clipboard, read at copy-then-mark only (capture's step 4: after the exclusions, the IDE and
   * the bus). On win32/darwin the desktop is asked, the one in this process before the client that
   * pressed; its text is cut before it is hashed or taken, so both presses agree. No answer, or
   * anything but text, is unproven (null), never "". On Linux, Klipper.
   */
  private async readClipboard(want: ClipboardWant): Promise<string | null> {
    if (!DESKTOP_CLIPBOARD.has(this.deps.adapter()?.platform ?? process.platform)) {
      return this.klipper.readCurrent(want);
    }
    const ask = this.deps.desktopClipboard ?? this.askClient;
    if (ask === null) return null;
    const text = await ask(want).catch(() => null);
    return typeof text === "string" ? text.slice(0, HANDED_CLIPBOARD_MAX) : null;
  }

  /** The active window, read once (the rule Sight's authoritative foreground uses). */
  private async foreground(): Promise<ForegroundWindow | null> {
    const adapter = this.deps.adapter();
    if (adapter === null) return null;
    const layout = await adapter.windowManager.layout().catch(() => null);
    const w = layout?.windows.find((win) => win.active && !win.minimized);
    if (!w) return null;
    const sized = w.width > 0 && w.height > 0;
    return {
      id: w.id,
      app: w.app,
      title: w.title,
      pid: Number.isInteger(w.pid) && w.pid > 0 ? w.pid : null,
      rect: sized ? windowRectOf(w) : null,
      clientOrigin: knownClientOrigin(w),
      isPrivate: windowIsPrivate(w.app, w.title),
    };
  }

  private readSelection(): Promise<SelectionRead> {
    const tree = this.deps.adapter()?.accessibilityTree;
    return tree?.readSelection ? tree.readSelection() : Promise.resolve({ none: "not-on-bus" });
  }

  /**
   * The bridge's selection, only when the window in front is that IDE's (its class matches the
   * IDE's kind, as RB38's presence matching does). Several windows of one IDE: the one whose
   * folder the title names, else the one heard from last. The title only picks; it is not kept.
   */
  private async ideSelection(appClass: string, title = ""): Promise<IdeSelection | null> {
    const bridge = this.deps.ideBridge();
    if (bridge === null || !bridge.isRunning()) return null;
    const clients = bridge.listClients().filter((c) => ideFamilyMatches(c.ide, appClass));
    const lowerTitle = title.toLowerCase();
    const named = (ws: readonly string[]): number =>
      Number(
        ws.some((w) => {
          const folder = path.basename(w).toLowerCase();
          return folder !== "" && lowerTitle.includes(folder);
        }),
      );
    // With several windows of that IDE, only one whose folder the title names is asked: the one
    // heard from last may not be the one in front. With one, it is that window.
    const candidates =
      clients.length > 1 ? clients.filter((c) => named(c.workspaces) === 1) : clients;
    const [chosen] = [...candidates].sort((x, y) => y.lastSeenAt.localeCompare(x.lastSeenAt));
    if (!chosen) return null;
    const workspace = chosen.workspaces[0];
    const res = await bridge
      .getCursorContext({
        ...(workspace === undefined ? {} : { workspace }),
        includeHover: false,
        includeDefinitions: false,
      })
      .catch(() => null);
    const cursor = res?.ok === true && res.clientId === chosen.clientId ? res.cursor : null;
    if (cursor === null || cursor.selection.trim() === "") return null;
    const range = cursor.selectionRange ?? null;
    if (range && range.startLine === range.endLine && range.startColumn === range.endColumn) {
      return null; // a caret, not a selection
    }
    return {
      text: cursor.selection,
      file: cursor.file,
      ...selectionLines(range),
      documentVersion: cursor.documentVersion ?? null,
      unsaved: cursor.dirty ?? null,
      ide: chosen.ide,
    };
  }

  /** The active Unreal project, unless its folder is excluded; without asking him or pinning anything. */
  private unrealProject(): ReturnType<AnchorDeps["unrealProject"]> {
    const bridge = this.deps.ideBridge();
    const project = detectActiveUnrealProject({
      ...(bridge === null ? {} : { ideBridge: bridge }),
      allowedWorkspaces: [...this.deps.approvedRoots()],
    });
    return project === null || this.excluded({ path: project.projectDir })
      ? null
      : {
          projectName: project.projectName,
          projectDir: project.projectDir,
          logsDir: project.logsDir,
        };
  }

  /** Where code marks are looked for: the IDE's allowed folders, the Unreal project, approved roots. */
  private repos(): string[] {
    const ide = this.deps.ideBridge()?.getAllowedWorkspaces() ?? [];
    const project = this.unrealProject();
    const all = [
      ...ide,
      ...(project === null ? [] : [project.projectDir]),
      ...this.deps.approvedRoots(),
    ];
    // A folder he excluded is never searched for a mark's place.
    return [...new Set(all)].filter((root) => !this.excluded({ path: root })).slice(0, 3);
  }
}
