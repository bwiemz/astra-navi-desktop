import {
  MARKS_NOT_CHANGED,
  type AichanBridge,
  type EvidenceLine,
  type MarkedAsk,
  type MarkView,
  type MarksView,
  type StaleReasonView,
} from "../../shared/ipc.ts";

/**
 * His marks A and B on her page ("these two", 8A, spec §8): a plain card in a region of its own,
 * pinned above the conversation and her balloon from the first mark until both are cleared (R70),
 * as useful with no avatar as with one.
 * Each row shows its label, where the mark came from (source, place, revision), when it was taken
 * and the first lines of its text; a stale mark offers its two answers (§4); a mark whose window is
 * excluded now shows one line and none of its text (G40 e). Then the evidence for and against a
 * link, and "Clear both". Everything is set as text, never as markup. Nothing here takes focus,
 * moves the pointer or logs: every button waits for his own press, and he reaches it with Tab.
 */

export type MarkLabel = "A" | "B";

/** What the panel asks of desktop main, each through its own IPC call. */
export interface MarksPanelDeps {
  forget(which: MarkLabel | "both"): void;
  reanchor(label: MarkLabel, accept: boolean): void;
  open(jumpId: string): void;
}

/** Shown while a first press waits for him to copy and press again (§8 has no line for it). */
export const AWAITING_COPY_LINE = "Copy the text, then press the mark key again.";

/** Said under the panel when an open failed with no reason from main (its call itself failed). */
export const MARK_NOT_OPENED = "Her editor could not open that file.";

/** Each mark's text is cut at this many characters (spec §2), and a cut one says so. */
const MARK_CHARS_SHOWN = "4,000";

const LABELS: readonly MarkLabel[] = ["A", "B"];

const TAG_WORDS: Record<EvidenceLine["tag"], string> = {
  for: "For",
  against: "Against",
  neutral: "Neutral",
};

/** Whether the panel has anything to show: a mark, or a first press waiting for a copy. */
export function marksPanelShown(view: MarksView): boolean {
  return view.marks.length > 0 || view.awaitingCopy;
}

function grouped(n: number): string {
  return n.toLocaleString("en-US");
}

/** A branch as she names it: a detached head is its commit (as `branchShown` in core's marks). */
function branchName(branch: string): string {
  const detached = "detached:";
  return branch.startsWith(detached)
    ? `commit ${branch.slice(detached.length, detached.length + 7)}`
    : branch;
}

function button(className: string, label: string, press: () => void): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.className = className;
  made.textContent = label;
  made.addEventListener("click", press);
  return made;
}

function line(className: string, text: string): HTMLParagraphElement {
  const made = document.createElement("p");
  made.className = className;
  made.textContent = text;
  return made;
}

/** "Unreal log · ShooterGame.log:4212 · 16:04:33 · Warning · LogShooter"; the dots unread. */
function whereElement(mark: MarkView): HTMLSpanElement {
  const where = document.createElement("span");
  where.className = "marks-where";
  const parts: [className: string, text: string | null][] = [
    ["marks-source", mark.source],
    ["marks-place", mark.place],
    ["marks-revision", mark.revision],
  ];
  for (const [className, text] of parts) {
    if (text === null || text === "") continue;
    if (where.childElementCount > 0) {
      const dot = document.createElement("span");
      dot.setAttribute("aria-hidden", "true");
      dot.textContent = " · ";
      where.append(dot);
    }
    const piece = document.createElement("span");
    piece.className = className;
    piece.textContent = text;
    where.append(piece);
  }
  return where;
}

function takenElement(at: number): HTMLTimeElement {
  const time = document.createElement("time");
  time.className = "marks-taken";
  time.dateTime = new Date(at).toISOString();
  const clock = new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  time.textContent = `taken ${clock}`;
  return time;
}

/** "(3 more lines)", "(1 more line; cut at 4,000 characters)"; null when it is all shown. */
function moreText(mark: MarkView): string | null {
  const parts: string[] = [];
  if (mark.moreLines > 0) {
    parts.push(`${grouped(mark.moreLines)} more line${mark.moreLines === 1 ? "" : "s"}`);
  }
  if (mark.cut) parts.push(`cut at ${MARK_CHARS_SHOWN} characters`);
  return parts.length > 0 ? `(${parts.join("; ")})` : null;
}

/** Why a mark may be out of date, in one line. */
function staleText(stale: StaleReasonView): string {
  if ("moved" in stale) {
    return `Moved from line ${grouped(stale.moved.from)} to ${grouped(stale.moved.to)}.`;
  }
  if ("branch" in stale) {
    return `Marked on ${branchName(stale.branch.was)}; you're on ${branchName(stale.branch.now)} now.`;
  }
  return "No longer where it was marked.";
}

/** The button that takes the new place (spec §4): "Use line 131", "Find it on main". */
function acceptText(stale: StaleReasonView): string {
  if ("moved" in stale) return `Use line ${grouped(stale.moved.to)}`;
  if ("branch" in stale) return `Find it on ${branchName(stale.branch.now)}`;
  return "Look for it again";
}

/** That button's name, with its mark's label (R71): "Use line 131 for A", "Find A on main". */
function acceptName(stale: StaleReasonView, label: MarkLabel): string {
  if ("moved" in stale) return `Use line ${grouped(stale.moved.to)} for ${label}`;
  if ("branch" in stale) return `Find ${label} on ${branchName(stale.branch.now)}`;
  return `Look for ${label} again`;
}

/** A button whose name says which mark it acts on, where its words alone would not (R71). */
function named(made: HTMLButtonElement, name: string): HTMLButtonElement {
  made.setAttribute("aria-label", name);
  return made;
}

function markRow(mark: MarkView, deps: MarksPanelDeps): HTMLLIElement {
  const { label } = mark;
  const row = document.createElement("li");
  row.className = "marks-row";
  row.dataset["label"] = label;
  const head = document.createElement("div");
  head.className = "marks-head";
  const name = document.createElement("span");
  name.className = "marks-label";
  name.textContent = label;
  head.append(name);
  if (mark.hidden) {
    // Its window is excluded now: its label and this line, and nothing it holds or came from.
    row.dataset["hidden"] = "true";
    const hidden = document.createElement("span");
    hidden.className = "marks-hidden-line";
    hidden.textContent = `${label} is hidden: that window is excluded now`;
    head.append(hidden);
  } else {
    head.append(whereElement(mark), takenElement(mark.takenAt));
  }
  const forget = button("marks-forget", "✕", () => deps.forget(label));
  forget.setAttribute("aria-label", `Forget ${label}`);
  forget.title = `Forget ${label}`;
  head.append(forget);
  const { jumpId } = mark;
  if (!mark.hidden && jumpId !== undefined) {
    const open = button("marks-open", "Open", () => deps.open(jumpId));
    open.setAttribute("aria-label", `Open ${label} in your editor`);
    head.append(open);
  }
  row.append(head);
  if (mark.hidden) return row;

  if (mark.preview !== "") {
    const preview = document.createElement("pre");
    preview.className = "marks-preview";
    preview.textContent = mark.preview;
    row.append(preview);
  }
  const more = moreText(mark);
  if (more !== null) row.append(line("marks-more", more));
  if (mark.repeats !== undefined) row.append(line("marks-repeats", mark.repeats));
  const { stale } = mark;
  if (stale !== null) {
    row.dataset["stale"] = "true";
    row.append(line("marks-stale", staleText(stale)));
    const answers = document.createElement("div");
    answers.className = "marks-stale-actions";
    answers.append(
      named(
        button("marks-reanchor", acceptText(stale), () => deps.reanchor(label, true)),
        acceptName(stale, label),
      ),
      named(
        button("marks-keep", "Keep as taken", () => deps.reanchor(label, false)),
        `Keep ${label} as taken`,
      ),
    );
    row.append(answers);
  }
  return row;
}

/** "A and B go with what you say until you clear them" (spec §7), for the marks that do. */
function rideAlongText(marks: readonly MarkView[]): string | null {
  const going = LABELS.filter((label) => marks.some((m) => m.label === label && !m.hidden));
  const [only] = going;
  if (going.length === 2) return "A and B go with what you say until you clear them.";
  return only === undefined ? null : `${only} goes with what you say until you clear it.`;
}

/**
 * The evidence lines, each with its tag: on the panel, and in the log entry of a reply asked with
 * marks (R66a), under the line naming the marks it was asked with.
 */
export function marksEvidence(evidence: readonly EvidenceLine[]): HTMLElement {
  const box = document.createElement("div");
  box.className = "marks-evidence";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "What speaks for and against a link");
  const list = document.createElement("ul");
  list.className = "marks-evidence-list";
  for (const { tag, text } of evidence) {
    const item = document.createElement("li");
    item.dataset["tag"] = tag;
    const word = document.createElement("span");
    word.className = "marks-evidence-tag";
    word.textContent = TAG_WORDS[tag];
    const said = document.createElement("span");
    said.className = "marks-evidence-text";
    said.textContent = text;
    item.append(word, " ", said);
    list.append(item);
  }
  box.append(list);
  return box;
}

/**
 * What a reply asked with his marks keeps of them (spec §8, R66a): each mark's label and the
 * place the panel showed for it, and the evidence lines its call was given. Never their text.
 */
export interface MarksAskedWith {
  marks: MarkedAsk[];
  evidence: EvidenceLine[];
}

/**
 * What a `reply-start` says its call was asked with (`marked`), as well formed as it came over the
 * daemon link: each mark's label and place, A before B and each once, and each evidence line's tag
 * and text; nothing else it may carry is kept. Null when there is nothing to keep (no `marked`, no
 * lists, or no mark in it).
 */
export function marksAskedWith(marked: unknown): MarksAskedWith | null {
  if (typeof marked !== "object" || marked === null) return null;
  const { marks, evidence } = marked as { marks?: unknown; evidence?: unknown };
  if (!Array.isArray(marks) || !Array.isArray(evidence)) return null;
  const asked: MarkedAsk[] = [];
  for (const label of LABELS) {
    for (const item of marks as unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      const { label: its, place } = item as { label?: unknown; place?: unknown };
      if (its === label && (place === null || typeof place === "string")) {
        asked.push({ label, place });
        break;
      }
    }
  }
  if (asked.length === 0) return null;
  const kept: EvidenceLine[] = [];
  for (const item of evidence as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const { tag, text } = item as { tag?: unknown; text?: unknown };
    if ((tag === "for" || tag === "against" || tag === "neutral") && typeof text === "string") {
      kept.push({ tag, text });
    }
  }
  return { marks: asked, evidence: kept };
}

/** "Asked with A (ShooterGame.log:4212) and B (…)"; a mark with no place is its label alone. */
function askedWithText(marks: readonly MarkedAsk[]): string {
  const each = marks.map(({ label, place }) => (place === null ? label : `${label} (${place})`));
  return `Asked with ${each.join(" and ")}`;
}

/**
 * What a reply's log entry keeps of the marks it was asked with (R66a): the line naming them, then
 * the evidence lines when there were any (a single mark has none), so a reply scrolled back to
 * still says what it weighed.
 */
export function marksAskedWithElement(asked: MarksAskedWith): HTMLElement {
  const box = document.createElement("div");
  box.className = "marks-asked";
  box.append(line("marks-asked-line", askedWithText(asked.marks)));
  if (asked.evidence.length > 0) box.append(marksEvidence(asked.evidence));
  return box;
}

/** What the live line last said of his marks (R71): kept small, and never a mark's text. */
export interface MarksHeard {
  notice: string | null;
  /** The labels held, as said: "A and B", "B", or "" with none. */
  labels: string;
  /** Each evidence line already said, as its tag and text. */
  evidence: readonly string[];
}

/** Before the first view: nothing said yet. */
export const NOTHING_HEARD: MarksHeard = { notice: null, labels: "", evidence: [] };

/**
 * What the live line says for a new view of his marks (R71), and what it has then said: her line
 * about them when it is new, the labels held when they changed ("Marked: A and B.", "Marks
 * cleared."), then each evidence line not said before ("For: …"). Empty when none of that
 * changed. Never a mark's text, source or place.
 */
export function marksAnnouncement(
  before: MarksHeard,
  view: MarksView,
): { said: string; heard: MarksHeard } {
  const notice = view.notice !== null && view.notice.trim() !== "" ? view.notice : null;
  const labels = LABELS.filter((label) => view.marks.some((mark) => mark.label === label)).join(
    " and ",
  );
  const lines = labels === "" ? [] : view.evidence;
  const keyOf = ({ tag, text }: EvidenceLine): string => `${tag}:${text}`;
  const said: string[] = [];
  if (notice !== null && notice !== before.notice) said.push(notice);
  if (labels !== before.labels) said.push(labels === "" ? "Marks cleared" : `Marked: ${labels}`);
  for (const evidenceLine of lines) {
    if (before.evidence.includes(keyOf(evidenceLine))) continue;
    said.push(`${TAG_WORDS[evidenceLine.tag]}: ${evidenceLine.text}`);
  }
  // Each its own sentence, so a screen reader pauses between them.
  const sentences = said.map((part) => (/[.!?…]$/u.test(part.trim()) ? part : `${part}.`));
  return { said: sentences.join(" "), heard: { notice, labels, evidence: lines.map(keyOf) } };
}

/**
 * The panel for one view of his marks. It is drawn afresh for each view that changed, and holds
 * no state of its own beyond its status line (`noteInMarksPanel`).
 */
export function marksPanel(view: MarksView, deps: MarksPanelDeps): HTMLElement {
  // A group, not a landmark, and not live: #marks-announce says what changed (R71).
  const card = document.createElement("div");
  card.className = "marks-card";
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "Your marks A and B");
  if (view.notice !== null && view.notice.trim() !== "") {
    card.append(line("marks-notice", view.notice));
  }
  if (view.awaitingCopy) card.append(line("marks-waiting", AWAITING_COPY_LINE));
  const marks = LABELS.flatMap((label) => view.marks.filter((mark) => mark.label === label));
  if (marks.length > 0) {
    const rows = document.createElement("ol");
    rows.className = "marks-rows";
    rows.append(...marks.map((mark) => markRow(mark, deps)));
    card.append(rows);
  }
  if (marks.length > 0 && view.evidence.length > 0) card.append(marksEvidence(view.evidence));
  const riding = rideAlongText(marks);
  if (riding !== null) card.append(line("marks-ride", riding));
  if (marks.length > 0) {
    const actions = document.createElement("div");
    actions.className = "marks-actions";
    actions.append(button("marks-clear", "Clear both", () => deps.forget("both")));
    card.append(actions);
  }
  // What a failed change or open says, shown until the next view is drawn.
  const status = line("marks-status", "");
  status.setAttribute("role", "status");
  card.append(status);
  return card;
}

/** Puts one line in the panel's status line (a failed change or open), in place of the last. */
export function noteInMarksPanel(panel: HTMLElement, said: string): void {
  const status = panel.querySelector(".marks-status");
  if (status) status.textContent = said;
}

/**
 * The panel's calls to desktop main. A change that fails says only `MARKS_NOT_CHANGED`, never
 * main's error, whose words could name a path; a refused open says main's reason, which is plain
 * words by contract (`IdeOpenAnswer`).
 */
export function marksPanelDeps(
  bridge: Pick<AichanBridge, "marksForget" | "marksReanchor" | "ideOpenLocation">,
  note: (said: string) => void,
): MarksPanelDeps {
  const change = (call: () => Promise<void>): void => {
    Promise.resolve()
      .then(call)
      .catch(() => note(MARKS_NOT_CHANGED));
  };
  return {
    forget: (which) => change(() => bridge.marksForget(which)),
    reanchor: (label, accept) => change(() => bridge.marksReanchor(label, accept)),
    open: (jumpId) => {
      Promise.resolve()
        .then(() => bridge.ideOpenLocation(jumpId))
        .then(
          (answer) => {
            if (!answer.ok) note(answer.reason);
          },
          () => note(MARK_NOT_OPENED),
        );
    },
  };
}
