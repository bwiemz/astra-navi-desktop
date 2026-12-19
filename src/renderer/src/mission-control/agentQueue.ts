import type { AgentJobState } from "../../../core/agentQueue.ts";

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

export function renderAgentQueuePanel(
  container: HTMLElement,
  jobs: readonly AgentQueueViewItem[],
  handlers: AgentQueuePanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "card");
  card.dataset.panel = "agent-queue";

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "Background jobs"));
  const running = jobs.filter((j) => j.state === "running").length;
  const queued = jobs.filter((j) => j.state === "queued").length;
  const takeover = jobs.filter((j) => j.state === "takeover").length;
  titleWrap.appendChild(
    el(
      "p",
      "muted",
      `${running} running · ${queued} queued · ${takeover} takeover · ${jobs.length} total`,
    ),
  );
  header.appendChild(titleWrap);
  card.appendChild(header);

  if (handlers.onEnqueue) {
    const onEnqueue = handlers.onEnqueue;
    const form = el("div", "btn-row");
    const titleInput = el("input");
    titleInput.type = "text";
    titleInput.placeholder = "New background job...";
    titleInput.setAttribute("aria-label", "New background job title");
    const prioInput = el("input");
    prioInput.type = "number";
    prioInput.value = "1";
    prioInput.min = "0";
    prioInput.max = "100";
    prioInput.setAttribute("aria-label", "Job priority");
    prioInput.title = "Priority (0–100, higher runs first)";
    const addBtn = el("button", "btn-primary", "Add job");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => {
      const title = titleInput.value.trim();
      if (!title) {
        titleInput.setCustomValidity("Enter a job title before adding.");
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
    card.appendChild(el("p", "muted", "No background agent jobs in queue."));
    container.appendChild(card);
    return;
  }

  const list = el("div", "step-list");
  for (const job of jobs) {
    const row = el("article", "step-item");
    row.dataset.jobId = job.id;

    const top = el("div", "list-row-top");
    top.appendChild(
      el(
        "strong",
        "",
        `${job.title} (P${job.priority}${job.workspaceId ? ` · ws:${job.workspaceId}` : ""})`,
      ),
    );
    top.appendChild(el("span", `badge ${job.state}`, job.state));
    row.appendChild(top);

    if (job.error) {
      row.appendChild(el("p", "muted", `Error: ${job.error}`));
    }
    if (job.note) {
      row.appendChild(el("p", "muted", job.note));
    }

    const actions = el("div", "btn-row");
    const isTerminal = job.state === "done" || job.state === "failed" || job.state === "cancelled";

    if (
      !isTerminal &&
      (job.state === "queued" || job.state === "running" || job.state === "waiting_approval")
    ) {
      const pauseBtn = el("button", "", "Pause");
      pauseBtn.type = "button";
      pauseBtn.addEventListener("click", () => {
        pauseBtn.disabled = true;
        void Promise.resolve(handlers.onPause(job.id)).finally(() => {
          pauseBtn.disabled = false;
        });
      });
      actions.appendChild(pauseBtn);
    }

    if (
      job.state === "paused" ||
      job.state === "takeover" ||
      job.state === "waiting_approval"
    ) {
      const resumeBtn = el("button", "btn-primary", "Resume");
      resumeBtn.type = "button";
      resumeBtn.addEventListener("click", () => {
        resumeBtn.disabled = true;
        void Promise.resolve(handlers.onResume(job.id)).finally(() => {
          resumeBtn.disabled = false;
        });
      });
      actions.appendChild(resumeBtn);
    }

    if (!isTerminal) {
      const cancelBtn = el("button", "btn-danger", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        cancelBtn.disabled = true;
        void Promise.resolve(handlers.onCancel(job.id)).finally(() => {
          cancelBtn.disabled = false;
        });
      });
      actions.appendChild(cancelBtn);
    }

    if (actions.childElementCount > 0) {
      row.appendChild(actions);
    }
    list.appendChild(row);
  }
  card.appendChild(list);
  container.appendChild(card);
}
