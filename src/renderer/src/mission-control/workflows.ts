import { button, el, onPress } from "../workbench/dom.ts";

export interface WorkflowViewItem {
  id: string;
  slug: string;
  name: string;
  version: number;
  status: string;
  mode: string;
  stepCount: number;
  updatedAt: string;
}

export interface WorkflowsPanelHandlers {
  onRun(id: string): Promise<unknown>;
  /** Stops the run started here: the step running is stopped and no later step runs. */
  onCancel?(id: string): Promise<unknown>;
  onRatify?(id: string): Promise<unknown>;
  /** Deletes the saved task; the button asks for a second click first. */
  onRemove?(id: string): Promise<unknown>;
  onDiff?(id: string, fromVersion: number, toVersion: number): Promise<string | null>;
  onExport(id: string): Promise<unknown>;
}

const STATUS_WORDS: Record<string, string> = {
  proposed: "Waits for your OK",
  active: "Ready",
  needs_recalibration: "Needs a look: something it uses has changed",
  revoked: "Switched off",
};

/** Things she learned to do by steps: run again without her brain, exactly as saved. */
export function renderWorkflowsPanel(
  container: HTMLElement,
  workflows: readonly WorkflowViewItem[],
  handlers: WorkflowsPanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "pane-card");
  card.dataset.panel = "deterministic-workflows";

  const header = el("div", "card-header");
  const info = el("div");
  info.appendChild(el("h2", "card-title", "Saved tasks"));
  info.appendChild(
    el(
      "p",
      "muted",
      "Things you taught her once. She does them again step by step, quickly and always the same way.",
    ),
  );
  header.appendChild(info);
  card.appendChild(header);

  if (workflows.length === 0) {
    card.appendChild(el("p", "muted", "No saved tasks yet. When she did something well, tell her: save this as a task."));
    container.appendChild(card);
    return;
  }

  const list = el("div", "step-list");
  for (const wf of workflows) {
    const item = el("article", "step-item");
    item.dataset.workflowId = wf.id;

    const top = el("div", "list-row-top");
    top.appendChild(
      el("strong", "", wf.name),
    );
    top.appendChild(el("span", `badge ${wf.status}`, STATUS_WORDS[wf.status] ?? wf.status));
    item.appendChild(top);
    item.appendChild(
      el("p", "muted", `${wf.stepCount === 1 ? "1 step" : `${wf.stepCount} steps`}, version ${wf.version}`),
    );

    const actions = el("div", "btn-row");
    const runBtn = button("Run it now");
    // Stop is there while a run started here is going.
    const stopBtn = handlers.onCancel ? button("Stop", "btn btn-danger") : null;
    if (stopBtn) {
      stopBtn.disabled = true;
      const onCancel = handlers.onCancel;
      stopBtn.addEventListener("click", () => {
        stopBtn.disabled = true;
        void onCancel?.(wf.id);
      });
    }
    runBtn.addEventListener("click", () => {
      runBtn.disabled = true;
      if (stopBtn) stopBtn.disabled = false;
      void handlers.onRun(wf.id).finally(() => {
        runBtn.disabled = false;
        if (stopBtn) stopBtn.disabled = true;
      });
    });
    actions.appendChild(runBtn);
    if (stopBtn) actions.appendChild(stopBtn);

    if (wf.status === "proposed" && handlers.onRatify) {
      const onRatify = handlers.onRatify;
      const ratifyBtn = button("Allow this task", "btn btn-main");
      onPress(ratifyBtn, () => onRatify(wf.id));
      actions.appendChild(ratifyBtn);
    }

    if (handlers.onRemove) {
      const onRemove = handlers.onRemove;
      const removeBtn = button("Remove", "btn btn-danger");
      // Remove deletes an approved task, so the first click only arms it; it disarms after
      // a few seconds so a stray click later does not finish the job.
      let armTimer: ReturnType<typeof setTimeout> | null = null;
      const disarm = (): void => {
        if (armTimer !== null) clearTimeout(armTimer);
        armTimer = null;
        removeBtn.textContent = "Remove";
      };
      removeBtn.addEventListener("click", () => {
        if (armTimer === null) {
          removeBtn.textContent = "Remove? Click again";
          armTimer = setTimeout(disarm, 4000);
          return;
        }
        disarm();
        removeBtn.disabled = true;
        void onRemove(wf.id).finally(() => {
          removeBtn.disabled = false;
        });
      });
      actions.appendChild(removeBtn);
    }

    const diffPre = el("pre", "code-box");
    diffPre.hidden = true;

    if (wf.version > 1 && handlers.onDiff) {
      const onDiff = handlers.onDiff;
      const diffBtn = button("What changed last");
      diffBtn.addEventListener("click", () => {
        diffBtn.disabled = true;
        void onDiff(wf.id, wf.version - 1, wf.version)
          .then((text) => {
            diffPre.textContent = text || "Nothing changed between the last two versions.";
            diffPre.hidden = false;
          })
          .catch((err: unknown) => {
            diffPre.textContent = `This can't be shown right now: ${err instanceof Error ? err.message : String(err)}`;
            diffPre.hidden = false;
          })
          .finally(() => {
            diffBtn.disabled = false;
          });
      });
      actions.appendChild(diffBtn);
    }

    const exportBtn = button("Save as a file");
    onPress(exportBtn, () => handlers.onExport(wf.id));
    actions.appendChild(exportBtn);

    item.appendChild(actions);
    item.appendChild(diffPre);
    list.appendChild(item);
  }

  card.appendChild(list);
  container.appendChild(card);
}
