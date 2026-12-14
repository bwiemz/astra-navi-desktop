import type {
  RepairJobView,
  RepairLogView,
  RepairOutcomeView,
} from "../../../shared/repairEvents.ts";

/**
 * The Repair log card in Mission Control: what her self-repair tried, newest job first. It only
 * reads, but for one button: while her built-in engine stands in for her brain's server (G23),
 * Retry sends her replies back to the server. Stopping or retrying any other repair is
 * `astra repair stop|retry`. Every line arrives worded by main (`repairLogView`, which also picks
 * the newest jobs); a job's detail is the only free text, and it is set as text.
 */

const EMPTY_LINE =
  "Nothing has needed repairing. When one of her parts breaks, what she tried shows here.";
const OFF_LINE = "Self-repair is off. Turn it on in Settings.";
const SAFE_MODE_LINE = "Repairs are paused in safe mode.";
const UNAVAILABLE_LINE = "Repair log unavailable right now.";
const UNREADABLE_LINE =
  "Her repair log could not be read, so until she restarts she won't try a fix that uses the graphics card.";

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
 * then an empty log; none when it is just working.
 */
function stateLine(view: RepairLogView): string | null {
  if (view.unavailable === true) return UNAVAILABLE_LINE;
  if (view.historyUnreadable === true) return UNREADABLE_LINE;
  if (!view.enabled) return OFF_LINE;
  if (view.safeMode) return SAFE_MODE_LINE;
  return view.jobs.length === 0 ? EMPTY_LINE : null;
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

/** The jobs whose attempts are open in the card `container` holds now. */
function openedJobs(container: HTMLElement): Set<string> {
  const opened = new Set<string>();
  for (const row of container.querySelectorAll<HTMLElement>(".step-item[data-job-id]")) {
    const id = row.dataset.jobId;
    if (id !== undefined && row.querySelector("details")?.open === true) opened.add(id);
  }
  return opened;
}

/** What the card's one button does: her replies back to her brain's server. */
export interface RepairLogActions {
  onRetryBrainServer?(): void;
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
    retry.addEventListener("click", () => {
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
