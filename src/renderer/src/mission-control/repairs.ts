import type {
  CodeFixCardView,
  CodeFixRowView,
  CodeFixStateView,
  RepairJobView,
  RepairLogView,
  RepairOutcomeView,
} from "../../../shared/repairEvents.ts";

/**
 * The Repair log card in Mission Control: what her self-repair tried, newest job first. It only
 * reads, but for two kinds of button: while her built-in engine stands in for her brain's server
 * (G23), Retry sends her replies back to the server; and her code fixes (part 3) wait here for
 * his OK, at the PC only. Stopping or retrying any other repair is `astra repair stop|retry`.
 * Every line arrives worded by main (`repairLogView`, `codeFixCardView`); a job's detail and what
 * her code-fix log holds (the diff, the test, the note, each try's summary) are free text, and
 * are set as text only.
 */

const EMPTY_LINE =
  "Nothing has needed repairing. When one of her parts breaks, what she tried shows here.";
const OFF_LINE = "Self-repair is off. Turn it on in Settings.";
const SAFE_MODE_LINE = "Repairs are paused in safe mode.";
const UNAVAILABLE_LINE = "Repair log unavailable right now.";
const UNREADABLE_LINE =
  "Her repair log could not be read, so until she restarts she won't try a fix that uses the graphics card.";

/** Each code fix's state in words, with the badge colour only as backup. */
const CODE_FIX_BADGES: Record<CodeFixStateView, { text: string; className: string }> = {
  queued: { text: "Queued", className: "badge" },
  working: { text: "Working…", className: "badge running" },
  ready: { text: "Waiting for your OK", className: "badge warn" },
  applied: { text: "Applied", className: "badge done" },
  declined: { text: "Discarded", className: "badge" },
  gave_up: { text: "Gave up", className: "badge warn" },
  cancelled: { text: "Stopped", className: "badge" },
};
const TAKES_EFFECT_LINE = "Takes effect at her next start.";
const IN_USE_LINE = "In use since her last start.";
const UNDONE_LINE = "Undone. That takes effect at her next start.";
const UNDONE_IN_EFFECT_LINE = "Undone. Out of use since her last start.";
const TRY_RESULT_WORDS = {
  failed: "it failed",
  passed: "it passed every check",
  interrupted: "it was interrupted",
} as const;

/**
 * Code fixes he said Not now to: folded until this page is closed. Only the page knows; nothing
 * is sent, and her daemon still has the fix waiting for his OK.
 */
const notNow = new Set<string>();

/** Each outcome in words, with the badge colour only as backup. */
const OUTCOME_BADGES: Record<RepairOutcomeView, { text: string; className: string }> = {
  running: { text: "Repairing…", className: "badge running" },
  fixed: { text: "Fixed", className: "badge done" },
  worked_around: { text: "Worked around", className: "badge warn" },
  gave_up: { text: "Gave up", className: "badge warn" },
  needs_code_fix: { text: "Needs a code fix", className: "badge" },
  cancelled: { text: "Stopped", className: "badge" },
  too_slow: { text: "Too slow", className: "badge" },
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * The line under the title: a log that did not answer or could not be read, off, then safe mode,
 * then an empty log (no code fix either); none when it is just working.
 */
function stateLine(view: RepairLogView): string | null {
  if (view.unavailable === true) return UNAVAILABLE_LINE;
  if (view.historyUnreadable === true) return UNREADABLE_LINE;
  if (!view.enabled) return OFF_LINE;
  if (view.safeMode) return SAFE_MODE_LINE;
  const fixes = view.codeFixes?.jobs.length ?? 0;
  return view.jobs.length === 0 && fixes === 0 ? EMPTY_LINE : null;
}

function jobRow(job: RepairJobView, opened: ReadonlySet<string>): HTMLElement {
  const row = el("div", "step-item");
  row.dataset.jobId = job.id;
  const top = el("div", "list-row-top");
  top.appendChild(el("strong", "", job.summary));
  const badge = OUTCOME_BADGES[job.outcome];
  top.appendChild(el("span", badge.className, badge.text));
  row.appendChild(top);

  if (job.lines.length > 0) {
    const details = el("details");
    // Open while she is still trying, so what she is doing now is on show; one he opened stays
    // open when the card is drawn again.
    details.open = job.outcome === "running" || opened.has(job.id);
    details.appendChild(el("summary", "muted", `What she tried (${job.tries})`));
    for (const line of job.lines) details.appendChild(el("div", "muted", line));
    row.appendChild(details);
  }
  if (job.detail) row.appendChild(el("div", "muted", `Last error: ${job.detail}`));
  return row;
}

/** The jobs whose attempts are open in the card `container` holds now; a code fix as `fix:<id>`. */
function openedJobs(container: HTMLElement): Set<string> {
  const opened = new Set<string>();
  for (const row of container.querySelectorAll<HTMLElement>(".step-item[data-job-id]")) {
    const id = row.dataset.jobId;
    if (id !== undefined && row.querySelector("details")?.open === true) opened.add(id);
  }
  for (const row of container.querySelectorAll<HTMLElement>(".step-item[data-fix-id]")) {
    const id = row.dataset.fixId;
    const tries = row.querySelector<HTMLDetailsElement>("details[data-part='tries']");
    if (id !== undefined && tries?.open === true) opened.add(`fix:${id}`);
  }
  return opened;
}

/**
 * What the card's buttons do: her replies back to her brain's server (G23), and his answer to a
 * code fix of hers (part 3). A button is drawn only when the page can send it. Not now is not
 * here: it only folds the row, on this page.
 */
export interface RepairLogActions {
  onRetryBrainServer?(): void;
  onCodeFixApply?(jobId: string, digest: string): void;
  onCodeFixUndo?(jobId: string): void;
  onCodeFixDiscard?(jobId: string): void;
  onCodeFixStop?(jobId: string): void;
  onCodeFixTryAgain?(jobId: string): void;
  onCodeFixRestart?(): void;
}

/**
 * Characters that change how text looks without being seen (format and bidi controls, line and
 * paragraph separators, other control characters but tab and newline), so a diff can read one
 * way and do another (Trojan Source).
 */
const HIDDEN_CHARS = /[\p{Cf}\p{Zl}\p{Zp}\p{Cc}]/gu;

/** `text` with each hidden character shown as `⟨U+XXXX⟩`, so what he sees is what is there (T12-299). */
export function showHiddenChars(text: string): string {
  return text.replace(HIDDEN_CHARS, (ch) => {
    if (ch === "\n" || ch === "\t") return ch;
    const code = ch.codePointAt(0) ?? 0;
    return `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
  });
}

/** A labelled block of her log's text in a `<pre>`, set as text, every hidden character shown. */
function textBlock(part: string, label: string, text: string): HTMLElement[] {
  const pre = el("pre", "code-box", showHiddenChars(text));
  pre.dataset.part = part;
  return [el("div", "muted", label), pre];
}

/**
 * Only his own press counts (R65). A click a script makes, by `element.click()`, `dispatchEvent`
 * or a page script main runs, has `isTrusted` false, and Chromium lets no page script change it:
 * it is an unforgeable own property of each event. So no code outside this fenced file can press
 * Apply, Undo, Restart now or any other button here for him.
 */
function pressedByHand(event: Event): boolean {
  return event.isTrusted === true;
}

/** A row's button; `pageOnly` for one that sends nothing (Not now). */
type Button = { label: string; className?: string; act: () => void; pageOnly?: boolean };

/**
 * A row's buttons. One that sends his answer is pressed once: every button of the row is disabled
 * with it, and the card drawn again after the answer shows what came of it.
 */
function buttonRow(buttons: Button[]): HTMLElement {
  const row = el("div", "btn-row");
  const made: HTMLButtonElement[] = [];
  for (const { label, className, act, pageOnly } of buttons) {
    const b = el("button", className, label);
    b.type = "button";
    b.addEventListener("click", (event) => {
      if (!pressedByHand(event)) return;
      if (pageOnly !== true) for (const other of made) other.disabled = true;
      act();
    });
    made.push(b);
    row.appendChild(b);
  }
  return row;
}

/** The fix waiting for his OK, folded once he says Not now; Apply sends the digest of this fix. */
function readyBody(job: CodeFixRowView, actions: RepairLogActions | null): HTMLElement | null {
  const { ready } = job;
  if (ready === undefined) return null;
  const body = el("details");
  body.dataset.part = "fix";
  body.open = !notNow.has(job.id);
  // Opened again by hand, it stays open when the card is drawn again.
  body.addEventListener("toggle", () => {
    if (body.open) notNow.delete(job.id);
  });
  body.appendChild(el("summary", "muted", "Her fix"));
  body.appendChild(
    el("div", "muted", `What broke: ${job.errorName} at ${job.frame} (in ${job.toolWords})`),
  );
  body.append(
    ...textBlock("diff", "What she changed:", ready.diff),
    ...textBlock("test", "Her new test:", ready.test),
    ...textBlock("note", "Her note:", ready.note),
  );
  body.appendChild(el("div", "muted", `Checks passed: ${ready.checks.join(", ")}`));
  body.appendChild(el("div", "muted", `Written by ${ready.brain}`));
  const apply = actions?.onCodeFixApply;
  if (apply) {
    const discard = actions?.onCodeFixDiscard;
    const buttons: Button[] = [
      { label: "Apply", className: "btn-primary", act: () => apply(job.id, ready.digest) },
      {
        label: "Not now",
        pageOnly: true,
        act: () => {
          notNow.add(job.id);
          body.open = false;
        },
      },
    ];
    if (discard) {
      buttons.push({ label: "Discard", className: "btn-danger", act: () => discard(job.id) });
    }
    body.appendChild(buttonRow(buttons));
  }
  return body;
}

/** What a row says and offers beyond the fix itself, by its state. */
function stateParts(
  job: CodeFixRowView,
  card: CodeFixCardView,
  actions: RepairLogActions | null,
): HTMLElement[] {
  const parts: HTMLElement[] = [];
  const buttons: Button[] = [];
  const add = (label: string, act: ((jobId: string) => void) | undefined): void => {
    if (act) buttons.push({ label, act: () => act(job.id) });
  };
  switch (job.state) {
    case "applied": {
      // Running already (R54): she started on code that holds it, so no restart is needed. The
      // same for an undo she started without the fix (T12-288).
      const { undone } = job;
      const inUse = undone === undefined && job.applied?.inEffect === true;
      const undoneInEffect = undone?.inEffect === true;
      const line =
        undone === undefined
          ? inUse
            ? IN_USE_LINE
            : TAKES_EFFECT_LINE
          : undoneInEffect
            ? UNDONE_IN_EFFECT_LINE
            : UNDONE_LINE;
      parts.push(el("div", "muted", line));
      if (job.detachedNote !== undefined) parts.push(el("div", "muted", job.detachedNote));
      if (job.detachedUndoneNote !== undefined) {
        parts.push(el("div", "muted", job.detachedUndoneNote));
      }
      if (undone === undefined) add("Undo", actions?.onCodeFixUndo);
      const restart = actions?.onCodeFixRestart;
      const waitsForStart = undone === undefined ? !inUse : !undoneInEffect;
      if (card.canRestart && restart && waitsForStart) {
        buttons.push({ label: "Restart now", act: () => restart() });
      }
      break;
    }
    case "queued":
    case "working":
      // The try line (R53), from the counts alone.
      parts.push(
        el(
          "div",
          "muted",
          job.state === "working"
            ? `Trying to fix it: try ${job.counted + 1} of ${job.maxAttempts}.`
            : `Waiting: ${job.counted} of ${job.maxAttempts} tries used so far.`,
        ),
      );
      add("Stop", actions?.onCodeFixStop);
      break;
    case "declined":
    case "gave_up":
      add("Try again", actions?.onCodeFixTryAgain);
      break;
    default:
      break;
  }
  if (buttons.length > 0) parts.push(buttonRow(buttons));
  return parts;
}

/** One of her code-fix jobs; `actions` is null while her code fixes are off here (D12). */
function codeFixRow(
  job: CodeFixRowView,
  card: CodeFixCardView,
  actions: RepairLogActions | null,
  opened: ReadonlySet<string>,
): HTMLElement {
  const row = el("div", "step-item");
  row.dataset.fixId = job.id;
  const top = el("div", "list-row-top");
  top.appendChild(el("strong", "", job.summary));
  const badge = CODE_FIX_BADGES[job.state];
  top.appendChild(el("span", badge.className, badge.text));
  if (job.ready?.swallowsError === true) {
    top.appendChild(el("span", "badge critical", "Swallows an error"));
  }
  row.appendChild(top);
  const body = readyBody(job, actions);
  if (body) row.appendChild(body);
  row.append(...stateParts(job, card, actions));

  if (job.tries.length > 0) {
    const tries = el("details");
    tries.dataset.part = "tries";
    tries.open = job.state === "working" || opened.has(`fix:${job.id}`);
    tries.appendChild(el("summary", "muted", `What she tried (${job.tries.length})`));
    for (const t of job.tries) {
      const said = t.summary ?? (t.result === null ? "still going" : TRY_RESULT_WORDS[t.result]);
      tries.appendChild(el("div", "muted", `Try ${t.n}: ${said}`));
    }
    row.appendChild(tries);
  }
  if (job.detail) row.appendChild(el("div", "muted", `Last error: ${job.detail}`));
  return row;
}

/**
 * Her code fixes: why they wait or do not run here, then each job, newest first. Nothing when
 * there is nothing to say.
 */
function codeFixSection(
  card: CodeFixCardView,
  actions: RepairLogActions,
  opened: ReadonlySet<string>,
): HTMLElement | null {
  const said = card.off ?? card.waiting;
  if (said === undefined && card.jobs.length === 0) return null;
  const section = el("section");
  section.dataset.section = "code-fixes";
  section.appendChild(el("h3", "card-title", "Her code fixes"));
  if (said !== undefined) section.appendChild(el("p", "muted", said));
  if (card.jobs.length > 0) {
    // D12: while they do not run here, the jobs stay on show with no button.
    const live = card.off === undefined ? actions : null;
    const list = el("div", "step-list");
    for (const job of card.jobs) list.appendChild(codeFixRow(job, card, live, opened));
    section.appendChild(list);
  }
  return section;
}

/**
 * The notice while her built-in engine stands in: main's line, and Retry when the page can send
 * it. Retry is pressed once; the card drawn again after it shows what came of it.
 */
function engineHoldNotice(line: string, onRetry: (() => void) | undefined): HTMLElement {
  const notice = el("div", "step-item");
  notice.dataset.notice = "engine-hold";
  const top = el("div", "list-row-top");
  top.appendChild(el("strong", "", line));
  if (onRetry) {
    const retry = el("button", "btn-primary", "Retry her server");
    retry.type = "button";
    retry.addEventListener("click", (event) => {
      if (!pressedByHand(event)) return;
      retry.disabled = true;
      onRetry();
    });
    top.appendChild(retry);
  }
  notice.appendChild(top);
  return notice;
}

/** Draws the card into `container`, replacing what was there; nothing without a view. */
export function renderRepairLog(
  container: HTMLElement,
  view: RepairLogView | undefined,
  actions: RepairLogActions = {},
): void {
  const opened = openedJobs(container);
  container.replaceChildren();
  if (!view) return;

  const card = el("article", "card");
  card.dataset.panel = "repairs";
  const header = el("div", "card-header");
  const info = el("div");
  info.appendChild(el("h2", "card-title", "Repair log"));
  const said = stateLine(view);
  if (said) info.appendChild(el("p", "muted", said));
  header.appendChild(info);
  card.appendChild(header);

  if (view.engineHold) {
    const onRetry = actions.onRetryBrainServer;
    card.appendChild(engineHoldNotice(view.engineHold.line, onRetry && (() => onRetry())));
  }
  const fixes = view.codeFixes && codeFixSection(view.codeFixes, actions, opened);
  if (fixes) card.appendChild(fixes);
  if (view.jobs.length > 0) {
    const list = el("div", "step-list");
    for (const job of view.jobs) list.appendChild(jobRow(job, opened));
    card.appendChild(list);
  }
  const { older } = view;
  if (older > 0) {
    card.appendChild(
      el("p", "muted", `${older} older ${older === 1 ? "repair" : "repairs"}: run astra repairs.`),
    );
  }
  container.appendChild(card);
}
