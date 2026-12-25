import type { MissionDagView } from "../../../shared/missionControl.ts";
import type { MissionInboxSnapshot } from "../../../shared/missionInbox.ts";
import { TASK_STATE_WORDS } from "../../../shared/plainWords.ts";
import type { RepairLogView } from "../../../shared/repairEvents.ts";
import type { DurableHtnSnapshotView, DurableMissionState } from "../../../shared/v83DurableHtnIpc.ts";
import { button, dayWords, el, keepPlace, midSentence, setChildren } from "../workbench/dom.ts";
import { icon, type IconName } from "../workbench/icons.ts";
import { MISSION_STATE_LABEL } from "./durableHtnPanel.ts";

/** The left side of the Tasks page: every job of hers as one line, the ones that wait for him first. */

export type TaskGroup = "waiting" | "running" | "stopped" | "finished" | "more";

export interface TaskEntry {
  readonly key: string;
  readonly group: TaskGroup;
  readonly icon: IconName;
  readonly tone: "warn" | "accent" | "danger" | "ok" | "calm";
  readonly title: string;
  readonly sub: string;
  readonly progress?: { readonly done: number; readonly total: number };
}

const GROUP_WORDS: Record<TaskGroup, string> = {
  waiting: "Waiting for you",
  running: "Running",
  stopped: "Stopped",
  finished: "Finished",
  more: "More she keeps here",
};
const GROUPS = Object.keys(GROUP_WORDS) as TaskGroup[];
/** Lines drawn per group at first, and with each "Show more". */
const LINES = 40;

const stepsDone = (task: MissionDagView): number =>
  task.nodes.filter((node) => node.state === "done" || node.state === "skipped").length;

export function taskEntry(task: MissionDagView, now = new Date()): TaskEntry {
  const base = { key: `task:${task.id}`, title: task.title };
  const total = task.nodes.length;
  if (task.pendingApprovalId !== null) {
    return {
      ...base,
      group: "waiting",
      icon: "ask",
      tone: "warn",
      sub: `Needs your answer. Step ${task.pendingApprovalStep ?? stepsDone(task) + 1} of ${total}`,
    };
  }
  if (task.stop) {
    const paused = task.stop.kind === "paused";
    return {
      ...base,
      group: "stopped",
      icon: paused ? "pause" : "warn",
      tone: paused ? "calm" : "danger",
      sub: `${task.stop.name}. ${task.stop.sentence}`,
    };
  }
  if (task.state === "completed" || task.state === "cancelled") {
    const when = task.finishedAt === null ? "" : `, ${midSentence(dayWords(task.finishedAt, now))}`;
    return {
      ...base,
      group: "finished",
      icon: task.state === "completed" ? "check" : "x",
      tone: task.state === "completed" ? "ok" : "calm",
      sub: `${TASK_STATE_WORDS[task.state].name}${when}`,
    };
  }
  const done = stepsDone(task);
  const current = task.nodes[done];
  return {
    ...base,
    group: "running",
    icon: task.state === "running" ? "busy" : "clock",
    tone: "accent",
    sub:
      task.state === "running"
        ? `Working. Step ${Math.min(done + 1, total)} of ${total}${current ? `: ${current.title}` : ""}`
        : task.wakeDescription
          ? `Waits: ${task.wakeDescription}`
          : TASK_STATE_WORDS[task.state].name,
    ...(total > 1 ? { progress: { done, total } } : {}),
  };
}

const GOAL_GROUPS: Partial<Record<DurableMissionState, TaskGroup>> = {
  AWAITING_USER_APPROVAL: "waiting",
  WAITING_FOR_APPLY: "waiting",
  NEEDS_CLEARER_GOAL: "waiting",
  // The next step is started by him, so a goal that is ready waits for him too.
  READY: "waiting",
  RUNNING: "running",
  PAUSED_THERMAL_GAME_MODE: "running",
  COMPLETED: "finished",
  NOTHING_DONE: "finished",
  ABORTED_USER_REJECTED: "finished",
};
const GOAL_LOOK: Record<TaskGroup, Pick<TaskEntry, "icon" | "tone">> = {
  waiting: { icon: "ask", tone: "warn" },
  running: { icon: "busy", tone: "accent" },
  stopped: { icon: "warn", tone: "danger" },
  finished: { icon: "check", tone: "ok" },
  more: { icon: "tasks", tone: "calm" },
};

export function goalEntries(goals: DurableHtnSnapshotView | null | undefined): TaskEntry[] {
  return (goals?.missions ?? []).map((goal) => {
    const group = GOAL_GROUPS[goal.state] ?? "stopped";
    const done = goal.nodes.filter((node) => node.state === "completed" || node.state === "skipped");
    return {
      key: `goal:${goal.missionId}`,
      group,
      ...GOAL_LOOK[group],
      ...(goal.state === "COMPLETED" || group !== "finished" ? {} : { icon: "x", tone: "calm" }),
      title: goal.title,
      sub: MISSION_STATE_LABEL[goal.state] ?? goal.state,
      ...(group === "running" && goal.nodes.length > 1
        ? { progress: { done: done.length, total: goal.nodes.length } }
        : {}),
    };
  });
}

/** Code fixes of hers that wait for his OK. Where they do not run, there is no button to answer one. */
const codeFixesReady = (repairs: RepairLogView | undefined): number =>
  repairs?.codeFixes?.off === undefined
    ? (repairs?.codeFixes?.jobs ?? []).filter((job) => job.state === "ready").length
    : 0;

/** Her repair log as a line: up among what waits or runs while something does, else at the end. */
export function repairEntry(repairs: RepairLogView): TaskEntry {
  const line = (group: TaskGroup, sub: string): TaskEntry => ({
    key: "repairs",
    group,
    ...GOAL_LOOK[group],
    ...(group === "more" ? { icon: "undo" } : {}),
    title: "Repair log",
    sub,
  });
  if (codeFixesReady(repairs) > 0) return line("waiting", "Needs your answer: a fix for her own code");
  if (repairs.engineHold) {
    return line("stopped", "Her brain's server did not start. Her built-in one stands in.");
  }
  if (repairs.jobs.some((job) => job.outcome === "running")) return line("running", "Repairing now");
  if (repairs.codeFixes?.jobs.some((job) => job.state === "working")) {
    return line("running", "Working on a fix for her own code");
  }
  return line("more", "What she tried on herself");
}

/** The inbox's own question, unless a task on this page already asks the same one. */
export function openDecision(
  inbox: MissionInboxSnapshot | undefined,
  tasks: readonly MissionDagView[],
): NonNullable<MissionInboxSnapshot["nextDecision"]> | null {
  const decision = inbox?.nextDecision ?? null;
  if (!decision || decision.resolvedAt) return null;
  const asked = new Set(tasks.map((task) => task.pendingApprovalId));
  return asked.has(decision.approvalId ?? decision.id) || asked.has(decision.id) ? null : decision;
}

/** How many questions wait for an answer: the number beside "Tasks". */
export function countQuestions(
  tasks: readonly MissionDagView[],
  goals: DurableHtnSnapshotView | null | undefined,
  inbox: MissionInboxSnapshot | undefined,
  repairs?: RepairLogView,
): number {
  return (
    tasks.filter((task) => task.pendingApprovalId !== null).length +
    (goals?.missions ?? []).filter((goal) => goal.state === "AWAITING_USER_APPROVAL").length +
    (openDecision(inbox, tasks) ? 1 : 0) +
    codeFixesReady(repairs)
  );
}

interface Line {
  readonly node: HTMLButtonElement;
  signature: string;
}

export interface TaskList {
  readonly root: HTMLElement;
  /** Draws what changed; a line that stays the same is not touched. */
  update(entries: readonly TaskEntry[], selected: string): void;
}

export function createTaskList(onSelect: (key: string) => void): TaskList {
  const root = el("div", "task-list");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Her tasks");
  const lines = new Map<string, Line>();
  const headings = new Map<TaskGroup, HTMLElement>();
  const moreButtons = new Map<TaskGroup, HTMLButtonElement>();
  const shown = new Map<TaskGroup, number>();
  let last: { entries: readonly TaskEntry[]; selected: string } = { entries: [], selected: "" };

  const line = (entry: TaskEntry, current: boolean): HTMLButtonElement => {
    const signature = JSON.stringify([entry, current]);
    let kept = lines.get(entry.key);
    if (!kept) {
      const node = el("button", "task");
      node.type = "button";
      node.dataset.id = entry.key;
      node.addEventListener("click", () => onSelect(entry.key));
      kept = { node, signature: "" };
      lines.set(entry.key, kept);
    }
    if (kept.signature === signature) return kept.node;
    kept.signature = signature;
    const parts: (HTMLElement | SVGElement)[] = [
      icon(entry.icon, `i tone-${entry.tone}`),
      el("b", "", entry.title),
      el("span", "sub", entry.sub),
    ];
    if (entry.progress) {
      const bar = el("progress", "bar");
      bar.max = entry.progress.total;
      bar.value = entry.progress.done;
      bar.setAttribute("aria-label", `${entry.progress.done} of ${entry.progress.total} steps done`);
      parts.push(bar);
    }
    kept.node.replaceChildren(...parts);
    kept.node.setAttribute("aria-current", String(current));
    return kept.node;
  };

  const update = (entries: readonly TaskEntry[], selected: string): void => {
    last = { entries, selected };
    const keep = new Set<string>();
    const next: HTMLElement[] = [];
    for (const group of GROUPS) {
      const members = entries.filter((entry) => entry.group === group);
      if (members.length === 0) continue;
      let heading = headings.get(group);
      if (!heading) {
        heading = el("h2", "", GROUP_WORDS[group]);
        headings.set(group, heading);
      }
      next.push(heading);
      const limit = shown.get(group) ?? LINES;
      const drawn = members.filter((entry, at) => at < limit || entry.key === selected);
      for (const entry of drawn) {
        keep.add(entry.key);
        next.push(line(entry, entry.key === selected));
      }
      const left = members.length - drawn.length;
      if (left <= 0) continue;
      let more = moreButtons.get(group);
      if (!more) {
        more = button("", "btn btn-plain task-more");
        more.addEventListener("click", () => {
          shown.set(group, (shown.get(group) ?? LINES) + LINES);
          update(last.entries, last.selected);
        });
        moreButtons.set(group, more);
      }
      more.textContent = `Show more (${left} left)`;
      next.push(more);
    }
    for (const key of lines.keys()) if (!keep.has(key)) lines.delete(key);
    keepPlace(root, () => setChildren(root, next));
  };
  return { root, update };
}
