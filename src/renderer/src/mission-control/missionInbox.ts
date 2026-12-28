import type { MissionInboxSnapshot, MissionInboxStatus } from "../../../shared/missionInbox.ts";
import { button, el, onPress, pagedList } from "../workbench/dom.ts";

export interface MissionInboxPanelHandlers {
  onWhereWereWe(taskId: string): Promise<unknown>;
  onStop(taskId: string): Promise<unknown>;
  onUndo(taskId: string): Promise<unknown>;
  onDecide(
    taskId: string,
    decision: { decisionId: string; allow: boolean; option: string },
  ): Promise<unknown>;
}

const STATUS_WORDS: Record<MissionInboxStatus, string> = {
  running: "Working",
  waiting_decision: "Needs your answer",
  paused: "Paused",
  completed: "Done",
  stopped: "Stopped",
  undone: "Undone",
  failed: "Did not work",
};

/**
 * What she works on now, what she checked, and a question that belongs to no task. "Where were
 * we?", "Stop that" and "Undo that" act on the same `lastActionableTaskId` as his spoken words
 * and his phone do.
 */
export function renderMissionInboxPanel(
  container: HTMLElement,
  inbox: MissionInboxSnapshot | undefined,
  handlers: MissionInboxPanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "pane-card");
  card.setAttribute("aria-label", "What she checked");

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "What she checked"));
  const objective = inbox?.activeObjective ?? null;
  const boundTaskId = inbox?.lastActionableTaskId ?? objective?.taskId ?? "active";

  if (objective) {
    titleWrap.appendChild(
      el(
        "p",
        "muted",
        `${objective.title}${objective.progress ? ` · ${objective.progress}` : ""}`,
      ),
    );
  } else {
    titleWrap.appendChild(el("p", "muted", "She is not on anything right now."));
  }
  header.appendChild(titleWrap);

  const actions = el("div", "btn-row");
  if (objective) {
    actions.appendChild(el("span", `badge ${objective.status}`, STATUS_WORDS[objective.status] ?? objective.status));
  }

  const addActionBtn = (
    parent: HTMLElement,
    label: string,
    cls: string,
    fn: () => Promise<unknown>,
    disabled = false,
  ): void => {
    const btn = button(label, cls);
    btn.disabled = disabled;
    onPress(btn, fn);
    parent.appendChild(btn);
  };

  addActionBtn(actions, "Where were we?", "btn", () => handlers.onWhereWereWe(boundTaskId));
  addActionBtn(actions, "Stop that", "btn btn-danger", () => handlers.onStop(boundTaskId), !objective);
  addActionBtn(actions, "Undo that", "btn", () => handlers.onUndo(boundTaskId), !objective);

  header.appendChild(actions);
  card.appendChild(header);

  if (objective?.summary) {
    card.appendChild(el("p", "muted", objective.summary));
  }

  const verifiedWrap = el("div", "step-list");
  verifiedWrap.appendChild(
    pagedList(container, inbox?.verifiedOutcomes ?? [], {
      key: (outcome) => outcome.id,
      draw: (outcome) => {
        const row = el("div", "step-item");
        const top = el("div", "list-row-top");
        top.appendChild(el("strong", "", outcome.label));
        top.appendChild(el("span", "badge done", "Checked"));
        row.appendChild(top);
        if (outcome.detail) {
          row.appendChild(el("div", "muted", outcome.detail));
        }
        return row;
      },
      empty: () =>
        el(
          "p",
          "muted",
          "When she finishes something she looks whether it really worked. What she found shows here.",
        ),
      className: "step-list",
      size: 20,
    }),
  );

  const decision = inbox?.nextDecision ?? null;
  if (decision && !decision.resolvedAt) {
    const decBox = el("div", "question");
    const top = el("div", "list-row-top");
    top.appendChild(el("strong", "", "Needs your answer"));
    decBox.appendChild(top);
    decBox.appendChild(el("p", "", decision.prompt));

    const decBtns = el("div", "btn-row");
    const opts = decision.options.length > 0 ? decision.options : ["Approve", "Deny"];
    opts.forEach((opt, idx) => {
      const isDeny = /^(deny|cancel|no|reject|stop)$/i.test(opt.trim());
      addActionBtn(decBtns, opt, idx === 0 && !isDeny ? "btn btn-main" : "btn", () =>
        handlers.onDecide(decision.taskId, {
          decisionId: decision.id,
          allow: !isDeny,
          option: opt,
        }),
      );
    });
    decBox.appendChild(decBtns);
    card.appendChild(decBox);
  }

  card.appendChild(verifiedWrap);
  container.appendChild(card);
}
