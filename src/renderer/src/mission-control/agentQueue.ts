import type { AgentJobState } from "../../../core/agentQueue.ts";
import { button, el, onPress, pagedList, setChildren } from "../workbench/dom.ts";

export interface AgentQueueViewItem {
  id: string;
  title: string;
  task: string;
  priority: number;
  state: AgentJobState;
  status: AgentJobState;
  workspaceId?: string;
  workflowId?: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error?: string;
  note?: string;
}

export interface AgentQueuePanelHandlers {
  onPause(id: string): Promise<unknown>;
  onResume(id: string): Promise<unknown>;
  onCancel(id: string): Promise<unknown>;
  /** False when the job was not taken: then his words stay in the field. */
  onEnqueue?(title: string, priority: number): Promise<boolean>;
}

const STATE_WORDS: Record<AgentJobState, string> = {
  queued: "Waiting its turn",
  running: "Working",
  paused: "Paused",
  waiting_approval: "Needs your answer",
  takeover: "You have her screen",
  done: "Done",
  failed: "Did not work",
  cancelled: "Stopped",
};
const over = (job: AgentQueueViewItem): boolean =>
  job.state === "done" || job.state === "failed" || job.state === "cancelled";

interface JobsPage {
  update(jobs: readonly AgentQueueViewItem[], handlers: AgentQueuePanelHandlers): void;
}
const pages = new WeakMap<HTMLElement, JobsPage>();

function createJobsPage(container: HTMLElement): JobsPage {
  let handlers: AgentQueuePanelHandlers | null = null;
  const card = el("section", "pane-card");
  card.dataset.panel = "agent-queue";
  const header = el("div", "card-header");
  const titleWrap = el("div");
  const count = el("p", "muted");
  titleWrap.append(el("h2", "card-title", "Background jobs"), count);
  header.appendChild(titleWrap);

  // Made once: what he is writing here stays, however often her jobs move on.
  const form = el("div", "toolbar");
  const titleInput = el("input", "input grow");
  titleInput.type = "text";
  titleInput.placeholder = "New background job...";
  titleInput.setAttribute("aria-label", "New background job title");
  const prioInput = el("input", "input narrow");
  prioInput.type = "number";
  prioInput.value = "1";
  prioInput.min = "0";
  prioInput.max = "100";
  prioInput.setAttribute("aria-label", "Job priority");
  prioInput.title = "Priority (0–100, higher runs first)";
  const addBtn = button("Add job", "btn btn-main");
  onPress(addBtn, async () => {
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.setCustomValidity("Write what she should do first.");
      titleInput.reportValidity();
      return;
    }
    const prio = Number(prioInput.value);
    if (await handlers?.onEnqueue?.(title, Number.isFinite(prio) ? prio : 0)) titleInput.value = "";
  });
  titleInput.addEventListener("input", () => titleInput.setCustomValidity(""));
  const prioLabel = el("label", "muted");
  prioLabel.append(el("span", "", "Priority "), prioInput);
  form.append(titleInput, prioLabel, addBtn);

  const drawJob = (job: AgentQueueViewItem): HTMLElement => {
    const row = el("article", "step-item");
    const top = el("div", "list-row-top");
    top.append(
      el("strong", "", job.title),
      el("span", `badge ${job.state}`, STATE_WORDS[job.state] ?? job.state),
    );
    row.appendChild(top);
    if (job.priority > 0 && !over(job)) row.appendChild(el("p", "muted", `Priority ${job.priority}`));
    if (job.error) row.appendChild(el("p", "muted", job.error));
    if (job.note) row.appendChild(el("p", "muted", job.note));

    const actions = el("div", "btn-row");
    const add = (label: string, cls: string, act: "onPause" | "onResume" | "onCancel"): void => {
      const node = button(label, cls);
      onPress(node, async () => handlers?.[act](job.id));
      actions.appendChild(node);
    };
    if (job.state === "queued" || job.state === "running" || job.state === "waiting_approval") {
      add("Pause", "btn", "onPause");
    }
    if (job.state === "paused" || job.state === "takeover" || job.state === "waiting_approval") {
      add("Go on", "btn", "onResume");
    }
    if (!over(job)) add("Stop", "btn btn-danger", "onCancel");
    if (actions.childElementCount > 0) row.appendChild(actions);
    return row;
  };

  return {
    update(jobs, next) {
      handlers = next;
      const running = jobs.filter((j) => j.state === "running").length;
      const queued = jobs.filter((j) => j.state === "queued").length;
      count.textContent =
        jobs.length === 0
          ? "Work she does on the side while you go on."
          : `${running} working, ${queued} waiting, ${jobs.length} in all`;
      const list = pagedList(container, [...jobs.filter((job) => !over(job)), ...jobs.filter(over)], {
        key: (job) => job.id,
        draw: drawJob,
        empty: () =>
          el(
            "p",
            "muted",
            "No jobs yet. Write one above, or tell her in the chat to do something in the background.",
          ),
        className: "step-list",
      });
      setChildren(card, [header, ...(next.onEnqueue ? [form] : []), list]);
      if (card.parentElement !== container) container.replaceChildren(card);
    },
  };
}

/** Work she does on the side while he goes on: what is still open first. */
export function renderAgentQueuePanel(
  container: HTMLElement,
  jobs: readonly AgentQueueViewItem[],
  handlers: AgentQueuePanelHandlers,
): void {
  let page = pages.get(container);
  if (!page) {
    page = createJobsPage(container);
    pages.set(container, page);
  }
  page.update(jobs, handlers);
}
