import type { MissionInboxSnapshot } from "../../../shared/missionInbox.ts";

export interface MissionInboxPanelHandlers {
  onWhereWereWe(taskId: string): Promise<void>;
  onStop(taskId: string): Promise<void>;
  onUndo(taskId: string): Promise<void>;
  onDecide(
    taskId: string,
    decision: { decisionId: string; allow: boolean; option: string },
  ): Promise<void>;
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

/**
 * Renders the unified Desktop Mission Inbox card showing Current Objective,
 * What Astra Verified, Next Decision Needed, and one-tap Where were we? /
 * Stop that / Undo that buttons bound to the exact same `lastActionableTaskId`
 * as voice commands and Pocket Astra.
 */
export function renderMissionInboxPanel(
  container: HTMLElement,
  inbox: MissionInboxSnapshot | undefined,
  handlers: MissionInboxPanelHandlers,
): void {
  container.replaceChildren();
  const card = el("section", "card mission-inbox-card");
  card.setAttribute("aria-label", "Mission Inbox");

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "Mission Inbox"));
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
    titleWrap.appendChild(el("p", "muted", "No active objective in the Mission Inbox yet."));
  }
  header.appendChild(titleWrap);

  const actions = el("div", "btn-row");
  if (objective) {
    actions.appendChild(el("span", `badge ${objective.status}`, objective.status));
  }

  const addActionBtn = (
    parent: HTMLElement,
    label: string,
    cls: string,
    fn: () => Promise<void>,
    disabled = false,
  ): void => {
    const btn = el("button", cls, label);
    btn.type = "button";
    btn.disabled = disabled;
    btn.addEventListener("click", () => {
      btn.disabled = true;
      void fn().finally(() => {
        btn.disabled = false;
      });
    });
    parent.appendChild(btn);
  };

  addActionBtn(actions, "Where were we?", "btn-primary", () => handlers.onWhereWereWe(boundTaskId));
  addActionBtn(actions, "Stop that", "btn-danger", () => handlers.onStop(boundTaskId), !objective);
  addActionBtn(actions, "Undo that", "", () => handlers.onUndo(boundTaskId), !objective);

  header.appendChild(actions);
  card.appendChild(header);

  if (objective?.summary) {
    card.appendChild(el("p", "muted", `Current objective: ${objective.summary}`));
  }

  const verifiedWrap = el("div", "step-list");
  verifiedWrap.appendChild(el("strong", "", "What Astra verified"));
  const verified = inbox?.verifiedOutcomes ?? [];
  if (verified.length === 0) {
    verifiedWrap.appendChild(el("p", "muted", "No verified outcomes recorded yet."));
  } else {
    for (const outcome of verified.slice(0, 6)) {
      const row = el("div", "step-item");
      const top = el("div", "list-row-top");
      top.appendChild(el("strong", "", outcome.label));
      top.appendChild(el("span", "badge done", "verified"));
      row.appendChild(top);
      if (outcome.detail) {
        row.appendChild(el("div", "muted", outcome.detail));
      }
      verifiedWrap.appendChild(row);
    }
  }
  card.appendChild(verifiedWrap);

  const decision = inbox?.nextDecision ?? null;
  if (decision && !decision.resolvedAt) {
    const decBox = el("div", "step-item");
    const top = el("div", "list-row-top");
    top.appendChild(el("strong", "", "Next decision needed"));
    top.appendChild(el("span", "badge asking", decision.kind));
    decBox.appendChild(top);
    decBox.appendChild(el("p", "", decision.prompt));

    const decBtns = el("div", "btn-row");
    const opts = decision.options.length > 0 ? decision.options : ["Approve", "Deny"];
    opts.forEach((opt, idx) => {
      const isDeny = /^(deny|cancel|no|reject|stop)$/i.test(opt.trim());
      addActionBtn(decBtns, opt, idx === 0 && !isDeny ? "btn-ok" : "btn-danger", () =>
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

  container.appendChild(card);
}
