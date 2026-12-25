import {
  type Step,
  stepAnswer,
  stepAnswered,
  stepAsked,
  stepDone,
  stepEnded,
} from "../conversation.ts";

export interface LiveStepsDeps {
  trail: HTMLElement;
  liveScroll: HTMLElement;
  showBalloon(): void;
}

/** The steps she takes in the reply on show, and the trail that lists them. */
export interface LiveSteps {
  all(): Step[];
  /** One step as a row, here and in the conversation so far. */
  element(step: Step): HTMLLIElement;
  /** A tool of hers runs now. */
  started(label: string): void;
  /** How that tool ended. */
  ended(ok: boolean): void;
  /** Whether a tool of hers runs now. */
  runs(): boolean;
  /** Nothing of hers runs any more: some tools never say that they ended. */
  noneRuns(): void;
  asked(id: string, title: string): void;
  /** `pressed` is what was pressed here, which only tells a no from silence. */
  answered(
    id: string,
    allowed: boolean,
    pressed: "allow" | "allow-session" | "deny" | undefined,
    reason?: "spoke-over" | "said-no",
  ): void;
  clear(): void;
}

export function createLiveSteps({ trail, liveScroll, showBalloon }: LiveStepsDeps): LiveSteps {
  let steps: Step[] = [];
  /** The step of the tool running now, until her brain says how it ended. */
  let runningStep: Step | null = null;
  /** True while that tool runs. Some never say that they ended: her next word ends those. */
  let stepRuns = false;

  function element(step: Step): HTMLLIElement {
    const item = document.createElement("li");
    item.className = "step";
    item.dataset["kind"] = step.kind;
    // Not done yet: a turning ring in place of the tick.
    if (stepRuns && step === runningStep) item.dataset["runs"] = "true";
    // A tool that did nothing: the page draws a cross in place of the tick.
    if (step.didNotWork === true) item.dataset["ended"] = "didnt-work";
    const label = document.createElement("span");
    label.className = "step-label";
    label.textContent = step.label;
    item.append(label);
    const answer = stepAnswer(step);
    if (answer !== null) {
      // How a question ended is a mark of the page's own: no words in a step can draw one.
      const mark = document.createElement("span");
      mark.className = "step-answer";
      mark.textContent = answer;
      item.append(mark);
    }
    return item;
  }

  function render(): void {
    // A step she is still asking about is not listed yet: the question itself is on show.
    const settled = steps.filter((step) => step.kind !== "asking");
    trail.replaceChildren(...settled.map(element));
    trail.hidden = settled.length === 0;
  }

  /** Draws the trail again after a step was added or changed, and keeps its end in view. */
  function changed(): void {
    render();
    if (trail.hidden) return;
    showBalloon();
    liveScroll.scrollTop = liveScroll.scrollHeight;
  }

  function noneRuns(): void {
    if (!stepRuns) return;
    stepRuns = false;
    render();
  }

  return {
    all: () => steps,
    element,
    started(label) {
      runningStep = stepDone(steps, label);
      stepRuns = true;
      changed();
    },
    ended(ok) {
      // One that did nothing is not shown as done.
      if (stepEnded(runningStep, ok)) changed();
      noneRuns();
      runningStep = null;
    },
    runs: () => stepRuns,
    noneRuns,
    asked(id, title) {
      // A question is a step of its own, and stays off the trail until it is answered.
      stepAsked(steps, id, title);
    },
    answered(id, allowed, pressed, reason) {
      stepAnswered(steps, id, allowed, pressed, reason);
      changed();
    },
    clear() {
      steps = [];
      runningStep = null;
      stepRuns = false;
      render();
    },
  };
}
