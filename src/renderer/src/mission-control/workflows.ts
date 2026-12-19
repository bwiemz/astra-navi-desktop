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
  onRun(id: string): Promise<void>;
  /** Stops the run started here: the step running is stopped and no later step runs. */
  onCancel?(id: string): Promise<void>;
  onRatify?(id: string): Promise<void>;
  /** Deletes the saved task; the button asks for a second click first. */
  onRemove?(id: string): Promise<void>;
  onDiff?(id: string, fromVersion: number, toVersion: number): Promise<string | null>;
  onExport(id: string): Promise<void>;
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

export function renderWorkflowsPanel(
  container: HTMLElement,
  workflows: readonly WorkflowViewItem[],
  handlers: WorkflowsPanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "card");
  card.dataset.panel = "deterministic-workflows";

  const header = el("div", "card-header");
  const info = el("div");
  info.appendChild(el("h2", "card-title", "Deterministic Script Workflows"));
  info.appendChild(
    el(
      "p",
      "muted",
      `${workflows.length} recorded workflow(s) · replays at script speed (0 AI calls) until a check drifts`,
    ),
  );
  header.appendChild(info);
  card.appendChild(header);

  if (workflows.length === 0) {
    card.appendChild(el("p", "muted", "No deterministic workflows recorded yet."));
    container.appendChild(card);
    return;
  }

  const list = el("div", "step-list");
  for (const wf of workflows) {
    const item = el("article", "step-item");
    item.dataset.workflowId = wf.id;

    const top = el("div", "list-row-top");
    top.appendChild(
      el("strong", "", `${wf.name} (v${wf.version} · ${wf.stepCount} step(s) · ${wf.mode})`),
    );
    top.appendChild(el("span", `badge ${wf.status}`, wf.status));
    item.appendChild(top);

    const actions = el("div", "btn-row");
    const runBtn = el("button", "btn-primary", "Run Script");
    runBtn.type = "button";
    // Stop is there while a run started here is going.
    const stopBtn = handlers.onCancel ? el("button", "btn-danger", "Stop") : null;
    if (stopBtn) {
      stopBtn.type = "button";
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
      const ratifyBtn = el("button", "btn-ok", "Ratify");
      ratifyBtn.type = "button";
      ratifyBtn.addEventListener("click", () => {
        ratifyBtn.disabled = true;
        void onRatify(wf.id).finally(() => {
          ratifyBtn.disabled = false;
        });
      });
      actions.appendChild(ratifyBtn);
    }

    if (handlers.onRemove) {
      const onRemove = handlers.onRemove;
      const removeBtn = el("button", "btn-danger", "Remove");
      removeBtn.type = "button";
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
      const diffBtn = el("button", "", `Diff v${wf.version - 1}..v${wf.version}`);
      diffBtn.type = "button";
      diffBtn.addEventListener("click", () => {
        diffBtn.disabled = true;
        void onDiff(wf.id, wf.version - 1, wf.version)
          .then((text) => {
            diffPre.textContent = text || "(no differences)";
            diffPre.hidden = false;
          })
          .catch((err: unknown) => {
            diffPre.textContent = `Could not load diff: ${err instanceof Error ? err.message : String(err)}`;
            diffPre.hidden = false;
          })
          .finally(() => {
            diffBtn.disabled = false;
          });
      });
      actions.appendChild(diffBtn);
    }

    const exportBtn = el("button", "", "Export Signed Bundle");
    exportBtn.type = "button";
    exportBtn.addEventListener("click", () => {
      exportBtn.disabled = true;
      void handlers.onExport(wf.id).finally(() => {
        exportBtn.disabled = false;
      });
    });
    actions.appendChild(exportBtn);

    item.appendChild(actions);
    item.appendChild(diffPre);
    list.appendChild(item);
  }

  card.appendChild(list);
  container.appendChild(card);
}
