import type {
  MissionControlAction,
  MissionDagView,
  MissionStepNodeView,
} from "../../../shared/missionControl.ts";
import { ACTION_WORDS } from "../../../shared/plainWords.ts";
import {
  button,
  confirmInPlace,
  el,
  fold,
  isHeld,
  onPress,
  onRelease,
  setChildren,
  setText,
  whenWords,
} from "../workbench/dom.ts";
import { icon, type IconName } from "../workbench/icons.ts";
import { createQuestionCard } from "../workbench/questionCard.ts";
import { drawingOf } from "./drawing.ts";

/** One task: its steps on a thread, her question inside the step it is about, what he can do below. */

export interface TaskDetailActions {
  act(action: MissionControlAction): Promise<unknown>;
  answer(questionId: string, allowed: boolean): Promise<{ ok: boolean; message: string }>;
}

export interface TaskDetail {
  readonly root: HTMLElement;
  update(task: MissionDagView): void;
  /** Scrolls to her question, for when he opens the task. Never while he is reading it. */
  showQuestion(): void;
}

const STEP_LOOK: Record<MissionStepNodeView["state"], { cls: string; mark: IconName | null; say: string }> = {
  waiting: { cls: "later", mark: null, say: "Still to do" },
  asking: { cls: "now", mark: "ask", say: "Needs your answer" },
  running: { cls: "busy", mark: "busy", say: "Working" },
  done: { cls: "done", mark: "check", say: "Done" },
  skipped: { cls: "done", mark: "check", say: "Nothing to do" },
  failed: { cls: "failed", mark: "warn", say: "Did not work" },
  refused: { cls: "failed", mark: "x", say: "Not allowed" },
  interrupted: { cls: "failed", mark: "warn", say: "Interrupted" },
};

/** The steps as one picture, for the technical details. */
function stepsPicture(task: MissionDagView): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const wide = 175;
  const high = 52;
  const gap = 36;
  // Drawn in its own units and sized in rem: the whole picture grows with his text size.
  const across = Math.max(360, task.nodes.length * (wide + gap) + 20);
  const svg = drawingOf(across, 82, `The steps of ${task.title} and what each waits for`);
  const add = (tag: string, cls: string, at: Record<string, number>, text?: string): void => {
    const node = document.createElementNS(ns, tag);
    node.setAttribute("class", cls);
    for (const [name, value] of Object.entries(at)) node.setAttribute(name, String(value));
    if (text !== undefined) node.textContent = text;
    svg.appendChild(node);
  };
  for (const edge of task.edges) {
    const y = 14 + high / 2;
    add("line", `dag-edge ${edge.relation}`, {
      x1: 16 + edge.fromStep * (wide + gap) + wide,
      y1: y,
      x2: 16 + edge.toStep * (wide + gap),
      y2: y,
    });
  }
  task.nodes.forEach((node, at) => {
    const x = 16 + at * (wide + gap);
    add("rect", `dag-node ${node.state}`, { x, y: 14, width: wide, height: high, rx: 8 });
    add("text", "dag-title", { x: x + 10, y: 36, "font-size": 13 }, `${at + 1}. ${node.title.slice(0, 20)}`);
    add("text", "dag-sub", { x: x + 10, y: 55, "font-size": 13 }, `${node.state} · ${node.whereName.slice(0, 14)}`);
  });
  return svg;
}

interface TechnicalDetails {
  readonly root: HTMLElement;
  update(task: MissionDagView): void;
}

/** The technical side of one step. */
function createTechStep(): { root: HTMLElement; update(node: MissionStepNodeView): void } {
  const root = el("div", "tech-step");
  const name = el("strong");
  const command = el("pre", "code-box");
  const facts = el("p", "sub");
  const answered = el("p", "sub", "What the program answered");
  const output = el("pre", "code-box");
  const change = fold("What this step changed in the answer");
  const diff = el("pre", "code-box");
  change.appendChild(diff);
  root.append(name, command, facts, answered, output, change);
  return {
    root,
    update(node) {
      setText(name, `Step ${node.index + 1}: ${node.title} (${node.whereName})`);
      setText(command, node.command);
      const said = [
        `state ${node.state}`,
        ...(node.tried > 1 ? [`${node.tried} tries`] : []),
        ...(node.finishedAt ? [`finished ${whenWords(node.finishedAt)}`] : []),
        ...(node.approvedSummary ? [node.approvedSummary] : []),
      ];
      setText(facts, said.join(" · "));
      setText(output, node.outputPreview ?? "");
      answered.hidden = output.hidden = !node.outputPreview;
      setText(diff, node.diffPreview ?? "");
      change.hidden = !node.diffPreview;
    },
  };
}

/**
 * Made once and then changed only where something is new: he may be reading a long output, have
 * opened a part or selected text to copy, while another step goes on.
 */
function createTechnicalDetails(): TechnicalDetails {
  const root = el("div", "tech-body");
  const picture = el("div", "dag-svg");
  const note = el("p", "sub");
  const storyTitle = el("strong", "", "What happened, in order");
  const story = el("ol", "tech-story");
  const steps: ReturnType<typeof createTechStep>[] = [];
  let entries = new Map<string, HTMLElement>();
  let pictured = "";

  const drawStory = (task: MissionDagView): void => {
    const next = new Map<string, HTMLElement>();
    for (const { at, kind, text } of task.thread) {
      const words = `${whenWords(at)} · ${kind}: ${text}`;
      // The same thing can happen twice in a minute.
      let key = words;
      while (next.has(key)) key += " ";
      next.set(key, entries.get(key) ?? el("li", "sub", words));
    }
    entries = next;
    setChildren(story, [...next.values()]);
  };

  return {
    root,
    update(task) {
      const look = JSON.stringify([
        task.title,
        task.nodes.map(({ title, state, whereName }) => [title, state, whereName]),
        task.edges,
      ]);
      if (look !== pictured) {
        pictured = look;
        picture.replaceChildren(stepsPicture(task));
      }
      setText(note, task.note ? `Note: ${task.note}` : "");
      task.nodes.forEach((node, at) => (steps[at] ??= createTechStep()).update(node));
      steps.length = task.nodes.length;
      drawStory(task);
      setChildren(root, [
        ...(task.nodes.length > 0 ? [picture] : []),
        ...(task.note ? [note] : []),
        ...steps.map((step) => step.root),
        ...(task.thread.length > 0 ? [storyTitle, story] : []),
      ]);
    },
  };
}

/** The step line's second row: only what helps him, never the program's own words. */
function stepSub(task: MissionDagView, node: MissionStepNodeView): string {
  const where = node.where === "here" ? "" : `on ${node.whereName}`;
  if (node.state === "failed" || node.state === "refused" || node.state === "interrupted") {
    return [task.stop?.sentence ?? STEP_LOOK[node.state].say, where].filter(Boolean).join(" ");
  }
  if (node.state === "running") return ["Working on it", where].filter(Boolean).join(" ");
  if (node.state === "skipped") return "Nothing to do";
  if (node.state === "done" && node.approvedSummary) {
    return ["You allowed it", where].filter(Boolean).join(", ");
  }
  return where;
}

export function createTaskDetail(actions: TaskDetailActions): TaskDetail {
  const root = el("section", "detail");
  const head = el("header", "detail-head");
  const body = el("div", "detail-body");
  body.tabIndex = -1;
  const notice = el("div", "notice");
  const track = el("ol", "track");
  const tech = fold(ACTION_WORDS.technicalDetails);
  const technical = createTechnicalDetails();
  tech.appendChild(technical.root);
  const foot = el("footer", "detail-foot");
  body.append(notice, track, tech);
  root.append(head, body, foot);

  const drawn = new Map<string, string>();
  /** True when this part's content is not what it was: only then is it drawn again. */
  const changed = (part: string, value: unknown): boolean => {
    const signature = JSON.stringify(value);
    if (drawn.get(part) === signature) return false;
    drawn.set(part, signature);
    return true;
  };
  const steps = new Map<number, HTMLElement>();
  let card: { id: string; node: HTMLElement } | null = null;

  const drawStep = (task: MissionDagView, node: MissionStepNodeView): HTMLElement => {
    const here =
      task.pendingApprovalStep === null
        ? node.state === "asking"
        : task.pendingApprovalStep === node.index + 1;
    const questionId = here ? task.pendingApprovalId : null;
    const sub = questionId === null ? stepSub(task, node) : "";
    const state = questionId === null ? node.state : "asking";
    const kept = steps.get(node.index);
    const differs = changed(`step${node.index}`, [state, node.title, sub, questionId]);
    if (kept && !differs) return kept;
    // A background service of another version may know a state that this page does not.
    const look = (STEP_LOOK as Partial<typeof STEP_LOOK>)[state] ?? STEP_LOOK.waiting;
    const item = el("li", look.cls);
    const mark = el("span", "mark");
    if (look.mark) mark.appendChild(icon(look.mark));
    const name = el("b", "", node.title);
    // The mark says how the step is by its shape; this says it to someone who cannot see it.
    name.appendChild(el("span", "visually-hidden", `. ${look.say}.`));
    item.append(mark, name);
    if (sub) item.appendChild(el("span", "sub", sub));
    if (questionId !== null && task.pendingApprovalFacts) {
      if (card?.id !== questionId) {
        const facts = task.pendingApprovalFacts;
        card = {
          id: questionId,
          node: createQuestionCard(
            {
              // The step's name stands right above: it is not said twice.
              facts: facts.herWords === node.title ? { ...facts, herWords: null } : facts,
              sensitive: task.pendingApprovalSensitive,
            },
            (allowed) => actions.answer(questionId, allowed),
          ),
        };
      }
      item.appendChild(card.node);
    }
    steps.set(node.index, item);
    return item;
  };

  let shown: MissionDagView | null = null;
  /** The same button for as long as it says the same: a live update never takes it from him. */
  const footButtons = new Map<string, HTMLButtonElement>();
  const footButton = (
    label: string,
    cls: string,
    press: (node: HTMLButtonElement) => void,
    mark?: IconName,
  ): HTMLButtonElement => {
    const kept = footButtons.get(label);
    if (kept) return kept;
    const node = button(label, cls, mark);
    press(node);
    footButtons.set(label, node);
    return node;
  };
  let closeStop = (): void => undefined;

  const drawFoot = (): void => {
    if (!shown) return;
    const task = shown;
    if (!task.canPauseOrCancel) closeStop();
    if (isHeld(foot)) return;
    const does =
      (action: MissionControlAction) =>
      (node: HTMLButtonElement): void =>
        onPress(node, () => actions.act(action));
    const buttons: HTMLButtonElement[] = [];
    if (task.canResume) {
      buttons.push(footButton(task.stop?.button ?? "Go on", "btn btn-main", does("resume")));
    }
    if (task.canPauseOrCancel && task.state !== "blocked") {
      buttons.push(footButton("Pause", "btn btn-plain", does("pause"), "pause"));
    }
    const open = task.nodes.find((node) => node.state !== "done" && node.state !== "skipped");
    // A step that has not begun is at its start already, and a task he stopped is over for good.
    if (task.canRollback && open?.state !== "waiting" && task.state !== "cancelled") {
      const back = footButton(
        open ? "Back to the start of this step" : "Go back one step",
        "btn btn-plain",
        does("rollback"),
        "undo",
      );
      back.title = `She goes back${open ? "" : " one step"} and waits: nothing runs until you press Go on. What the step changed so far stays as it is.`;
      buttons.push(back);
    }
    if (task.canPauseOrCancel) {
      buttons.push(
        footButton(ACTION_WORDS.stopTask, "btn btn-danger push", (stop) =>
          stop.addEventListener("click", () => {
            closeStop = confirmInPlace(
              stop,
              foot,
              {
                words: "Stop this task for good? What is done stays done, the rest is not done.",
                yes: ACTION_WORDS.stopTask,
                no: "Keep going",
                about: task.title,
              },
              () => actions.act("cancel"),
            );
          }),
        ),
      );
    }
    const hadFocus = foot.contains(document.activeElement);
    foot.hidden = buttons.length === 0;
    setChildren(foot, buttons);
    if (hadFocus && !foot.contains(document.activeElement)) (buttons[0] ?? body).focus();
  };
  onRelease(foot, drawFoot);

  const update = (task: MissionDagView): void => {
    root.setAttribute("aria-label", task.title);
    if (changed("head", [task.title, task.goal, task.wakeDescription, task.state])) {
      const words: HTMLElement[] = [el("h2", "", task.title)];
      if (task.goal && task.goal !== task.title) words.push(el("p", "", task.goal));
      if (task.wakeDescription) words.push(el("p", "sub", `She goes on by herself: ${task.wakeDescription}`));
      head.replaceChildren(...words);
    }
    if (changed("notice", task.stop)) {
      const { stop } = task;
      notice.hidden = stop === null;
      notice.className = `notice ${stop?.kind === "trouble" ? "is-problem" : "is-calm"}`;
      if (stop) {
        const words = el("div");
        words.append(el("strong", "", `${stop.name}. ${stop.sentence}`), el("p", "sub", stop.suggestion));
        notice.replaceChildren(
          icon(stop.kind === "trouble" ? "warn" : "pause", "i"),
          words,
        );
      }
    }
    const hadFocus = track.contains(document.activeElement);
    if (task.pendingApprovalId === null) card = null;
    setChildren(track, task.nodes.map((node) => drawStep(task, node)));
    // Answered by key, the question goes with the button he was on: he stays at this task.
    if (hadFocus && !track.contains(document.activeElement)) body.focus({ preventScroll: true });
    for (const at of steps.keys()) if (at >= task.nodes.length) steps.delete(at);
    if (changed("tech", [task.nodes, task.edges, task.thread, task.note])) technical.update(task);
    shown = task;
    drawFoot();
  };
  // "nearest": down to its end where all of it fits, otherwise to its beginning.
  const showQuestion = (): void => card?.node.scrollIntoView({ block: "nearest" });
  return { root, update, showQuestion };
}
