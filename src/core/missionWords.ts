import type { DurableMission } from "./missionPlan/types.ts";
import type { TaskStopView } from "../shared/missionControl.ts";
import { FAILURE_WORDS } from "../shared/plainWords.ts";
import { failureWords } from "./failureWords.ts";

/** What programs print when the disk is full: common, and none of the classes for her own parts. */
const DISK_FULL = /no space left|disk (?:is )?full|not enough (?:disk )?space|ENOSPC/i;
const NOT_ALLOWED = /permission denied|EACCES|EPERM|operation not permitted/i;
const NOT_FOUND = /no such file or directory|command not found|cannot find|not recognized as/i;

/** What came of the buttons of a task, for the status line: here and in the background service. */
export const TASK_ACTION_WORDS = {
  approve: { done: "Allowed once.", not: "This question was answered already." },
  pause: { done: "Paused. What is done so far stays.", not: "She is not working on this, so there is nothing to pause." },
  resume: { done: "She goes on.", not: "This task does not stand still, so nothing was changed." },
  rollback: {
    done: "She went back and waits. Nothing runs until you press Go on.",
    not: "There is nothing to go back to.",
  },
} as const;
export const TASKS_AWAY = "Her tasks can't be reached right now. Try again in a moment.";
export const NO_QUESTION_NOW = "This task asks nothing right now.";

/** What `MissionBoard.rollback` notes on a task that he took back to the start of a step. */
const WENT_BACK = /^Rolled back to step (\d+) checkpoint\.$/;

/**
 * Why a task stands still, in one sentence, and what to do about it. Null while it runs, waits
 * for an answer or is over. The program's own words are not in it: they stay with the step.
 */
export function taskStop(
  mission: Pick<DurableMission, "state" | "note" | "steps" | "pausedByHandsOff">,
): TaskStopView | null {
  if (mission.state !== "blocked") return null;
  const step = mission.steps.find(
    ({ state }) => state === "failed" || state === "refused" || state === "interrupted",
  );
  if (!step) {
    if (mission.pausedByHandsOff) {
      return {
        kind: "paused",
        name: "Paused",
        sentence: "Hands off is on, so she waits.",
        suggestion: "Turn hands off off, and she goes on by herself.",
        button: "Go on",
      };
    }
    const backAt = WENT_BACK.exec(mission.note ?? "")?.[1];
    if (backAt !== undefined) {
      return {
        kind: "paused",
        name: "Paused",
        sentence: `She is back at the start of step ${backAt} and waits.`,
        suggestion: "Go on does this step again. What it changed before stays as it is.",
        button: "Go on",
      };
    }
    const saving = /could not be saved|saving mission state failed/i.test(mission.note ?? "");
    return {
      kind: saving ? "trouble" : "paused",
      name: saving ? "Did not work" : "Paused",
      sentence: saving ? "She could not write down how far she got." : "She waits until you let her go on.",
      suggestion: saving ? "Make sure there is room on the disk, then go on." : "Go on when you are ready.",
      button: "Go on",
    };
  }
  if (step.state === "interrupted") {
    const note = mission.note ?? "";
    const paused = note.startsWith("Paused");
    const who = note.startsWith("She was closed") ? "Astra Navi was closed" : "She was stopped";
    return {
      kind: paused ? "paused" : "trouble",
      name: paused ? "Paused" : "Interrupted",
      sentence: `${who} in the middle of this step, so how far it got is not known.`,
      suggestion: "Look at what is there first. Try again does the step once more.",
      button: "Try again",
    };
  }
  if (step.state === "refused") {
    const his = (mission.note ?? "").startsWith("You said no");
    return {
      kind: his ? "paused" : "trouble",
      name: his ? "Stopped" : "Did not work",
      sentence: his
        ? "You did not allow this step, so she stopped there."
        : "Her rules don't allow this step, so she stopped there.",
      suggestion: his
        ? "Try again asks you once more. Nothing runs until you allow it."
        : "Trying again only helps after you changed a rule. Otherwise stop the task.",
      button: "Try again",
    };
  }
  const said = `${mission.note ?? ""}\n${step.output}`;
  const name = "Did not work";
  if (DISK_FULL.test(said)) {
    return {
      kind: "trouble",
      name,
      sentence: "There is no room left on the disk.",
      suggestion: "Free some room, then try again.",
      button: "Try again",
    };
  }
  if (NOT_ALLOWED.test(said)) {
    return {
      kind: "trouble",
      name,
      sentence: "The system did not let her read or change something she needs.",
      suggestion: "Check who may open it, then try again.",
      button: "Try again",
    };
  }
  if (NOT_FOUND.test(said)) {
    const { sentence, suggestion } = FAILURE_WORDS.enoent;
    return { kind: "trouble", name, sentence, suggestion, button: "Try again" };
  }
  const words = failureWords(new Error(step.output.trim() || (mission.note ?? "")));
  const known = words !== FAILURE_WORDS.other && words !== FAILURE_WORDS.exit;
  return {
    kind: "trouble",
    name,
    sentence: known ? words.sentence : "A step did not work, so she stopped there.",
    suggestion: known ? words.suggestion : "Try again. The technical details say what the program answered.",
    button: "Try again",
  };
}
