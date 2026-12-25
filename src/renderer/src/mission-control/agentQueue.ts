import type { AgentJobState } from "../../../core/agentQueue.ts";
import { button, el, onPress, pagedList } from "../workbench/dom.ts";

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
  onPause(id: string): Promise<void>;
  onResume(id: string): Promise<void>;
  onCancel(id: string): Promise<void>;
  onEnqueue?(title: string, priority: number): Promise<void>;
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

/** Work she does on the side while he goes on: what is still open first. */
export function renderAgentQueuePanel(
  container: HTMLElement,
  jobs: readonly AgentQueueViewItem[],
  handlers: AgentQueuePanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "pane-card");
  card.dataset.panel = "agent-queue";

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "Background jobs"));
  const running = jobs.filter((j) => j.state === "running").length;
  const queued = jobs.filter((j) => j.state === "queued").length;
  titleWrap.appendChild(
    el(
      "p",
      "muted",
      jobs.length === 0
        ? "Work she does on the side while you go on."
        : `${running} working, ${queued} waiting, ${jobs.length} in all`,
    ),
  );
  header.appendChild(titleWrap);
  card.appendChild(header);

  if (handlers.onEnqueue) {
    const onEnqueue = handlers.onEnqueue;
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
    addBtn.addEventListener("click", () => {
      const title = titleInput.value.trim();
      if (!title) {
        titleInput.setCustomValidity("Write what she should do first.");
        titleInput.reportValidity();
        return;
      }
      titleInput.setCustomValidity("");
      addBtn.disabled = true;
      const prio = Number(prioInput.value);
      void Promise.resolve(onEnqueue(title, Number.isFinite(prio) ? prio : 0))
        .then(() => {
          titleInput.value = "";
        })
        .finally(() => {
          addBtn.disabled = false;
        });
    });
    titleInput.addEventListener("input", () => titleInput.setCustomValidity(""));
    const prioLabel = el("label", "muted");
    prioLabel.append(el("span", "", "Priority "), prioInput);
    form.append(titleInput, prioLabel, addBtn);
    card.appendChild(form);
  }

  if (jobs.length === 0) {
    card.appendChild(el("p", "muted", "No jobs yet. Write one above, or tell her in the chat to do something in the background."));
    container.appendChild(card);
    return;
  }

  const open = jobs.filter((job) => !over(job));
  const drawJob = (job: AgentQueueViewItem): HTMLElement => {
    const row = el("article", "step-item");
    row.dataset.jobId = job.id;

    const top = el("div", "list-row-top");
    top.appendChild(
      el(
        "strong",
        "",
        job.title,
      ),
    );
    top.appendChild(el("span", `badge ${job.state}`, STATE_WORDS[job.state] ?? job.state));
    row.appendChild(top);

    if (job.priority > 0 && !over(job)) row.appendChild(el("p", "muted", `Priority ${job.priority}`));
    if (job.error) row.appendChild(el("p", "muted", job.error));
    if (job.note) {
      row.appendChild(el("p", "muted", job.note));
    }

    const actions = el("div", "btn-row");
    const add = (label: string, cls: string, work: (id: string) => Promise<void>): void => {
      const node = button(label, cls);
      onPress(node, async () => work(job.id));
      actions.appendChild(node);
    };
    if (job.state === "queued" || job.state === "running" || job.state === "waiting_approval") {
      add("Pause", "btn", handlers.onPause);
    }
    if (job.state === "paused" || job.state === "takeover" || job.state === "waiting_approval") {
      add("Go on", "btn", handlers.onResume);
    }
    if (!over(job)) add("Stop", "btn btn-danger", handlers.onCancel);
    if (actions.childElementCount > 0) row.appendChild(actions);
    return row;
  };
  card.appendChild(pagedList(container, [...open, ...jobs.filter(over)], drawJob, "step-list"));
  container.appendChild(card);
}
