import type { CoachOverlayStepState, CoachPracticeCardAction } from "../../shared/ipc.ts";

/**
 * The practice part of the main window's coach card (phase 9 E1): her line, and the buttons
 * that do what his practice words do, so a practice works with her voice muted and with no
 * mic. [Hint] [Show me again] [Done] while it runs; [It worked] [It didn't] while "Did it
 * work?" is asked; one button per part while "Which part?" is. Everything is set as text.
 */

export type CoachPracticeSend = (action: CoachPracticeCardAction, pick?: string) => void;

function byId(id: string): HTMLElement | null {
  return typeof document === "undefined" ? null : document.getElementById(id);
}

function setPracticeButtonsDisabled(disabled: boolean): void {
  const containerIds = ["coach-practice-actions", "coach-practice-answer", "coach-practice-parts"];
  for (const id of containerIds) {
    const container = byId(id);
    if (!container) continue;
    for (const btn of container.querySelectorAll<HTMLButtonElement>("button")) {
      btn.disabled = disabled;
    }
  }
}

/** Shows the practice in `step` on the card, or takes it off when there is none. */
export function renderCoachPracticeCard(
  step: CoachOverlayStepState | null,
  send: CoachPracticeSend,
): void {
  const say = byId("coach-practice-say");
  const actions = byId("coach-practice-actions");
  const answer = byId("coach-practice-answer");
  const parts = byId("coach-practice-parts");
  const practice = step?.practice;
  if (say) {
    say.textContent = practice?.say ?? "";
    say.hidden = !practice?.say;
  }
  const running = practice !== undefined && !practice.over;
  const asking = running ? (practice.asking ?? null) : null;
  if (actions) actions.hidden = !running || asking === "did-it-work";
  if (answer) answer.hidden = asking !== "did-it-work";
  setPracticeButtonsDisabled(false);
  if (!parts) return;
  const listed = asking === "which-part" ? (practice?.parts ?? []) : [];
  parts.replaceChildren(
    ...listed.map((part) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button coach-practice-part";
      button.textContent = `${part.number}. ${part.title}`;
      button.setAttribute("aria-label", `Part ${part.number}: ${part.title}`);
      button.addEventListener("click", () => {
        setPracticeButtonsDisabled(true);
        send("pick", String(part.number));
      });
      return button;
    }),
  );
  parts.hidden = listed.length === 0;
}

/** Wires the card's fixed practice buttons to `send`. */
export function wireCoachPracticeButtons(send: CoachPracticeSend): void {
  const wire = (id: string, action: CoachPracticeCardAction): void => {
    const btn = byId(id) as HTMLButtonElement | null;
    btn?.addEventListener("click", () => {
      if (btn.disabled) return;
      btn.disabled = true;
      send(action);
    });
  };
  wire("coach-practice-hint", "hint");
  wire("coach-practice-again", "again");
  wire("coach-practice-done", "done");
  wire("coach-practice-yes", "yes");
  wire("coach-practice-no", "no");
}
