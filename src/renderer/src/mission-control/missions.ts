import type { WorkspaceFrame, WorkspaceInputEvent } from "../../../core/isolatedWorkspace.ts";
import type { MissionControlAction, MissionDagView } from "../../../shared/missionControl.ts";
import type { MissionInboxSnapshot } from "../../../shared/missionInbox.ts";
import type { RepairLogView } from "../../../shared/repairEvents.ts";
import type { DurableHtnSnapshotView } from "../../../shared/v83DurableHtnIpc.ts";
import { button, drawUnlessTyping, el, emptyState, keepPlace, setChildren } from "../workbench/dom.ts";
import { renderAgentQueuePanel, type AgentQueueViewItem } from "./agentQueue.ts";
import {
  renderDurableHtnPanel,
  type DurableHtnPanelActions,
  type GoalView,
} from "./durableHtnPanel.ts";
import { renderMissionInboxPanel } from "./missionInbox.ts";
import { createTaskDetail, type TaskDetail } from "./taskDetail.ts";
import {
  createTaskList,
  goalEntries,
  openDecision,
  repairEntry,
  taskEntry,
  type TaskEntry,
} from "./taskList.ts";
import { renderWorkflowsPanel, type WorkflowViewItem } from "./workflows.ts";
import { renderWorkspacesPanel, type WorkspaceViewItem } from "./workspaces.ts";

/**
 * The Tasks page: what she works on, in a list on the left, and the one he picked on the right.
 * The page is made once and then only changed where something is new, so a live update takes
 * nothing away from him: not the task he is reading, not the scroll, not the focus.
 */

/** Extracts printable diff text from `mc:mission-action` `workflow:diff` (`WorkflowDiffResult` or string). */
export function extractWorkflowDiffText(result: unknown): string {
  if (typeof result === "string") return result;
  if (
    result &&
    typeof result === "object" &&
    "text" in result &&
    typeof (result as { text?: unknown }).text === "string"
  ) {
    return (result as { text: string }).text;
  }
  return "";
}

export interface MissionsPanelExtraData {
  missionInbox?: MissionInboxSnapshot;
  agentQueue?: readonly AgentQueueViewItem[];
  workspaces?: readonly WorkspaceViewItem[];
  workflows?: readonly WorkflowViewItem[];
  durableHtn?: DurableHtnSnapshotView | null;
  durableHtnActions?: DurableHtnPanelActions;
  /** Her repair log, and the element its owner draws it into. */
  repairs?: { readonly log: RepairLogView; readonly host: HTMLElement };
  /** His answer to the question he was shown, by the question's own id. */
  onAnswer?: (questionId: string, allowed: boolean) => Promise<{ ok: boolean; message: string }>;
  onCaptureWorkspaceFrame?: (id: string) => Promise<WorkspaceFrame | null>;
  onSendWorkspaceInput?: (id: string, event: WorkspaceInputEvent) => Promise<void>;
  onDiffWorkflow?: (id: string, fromVersion: number, toVersion: number) => Promise<string>;
  onError?: (message: string) => void;
  /** He begins a new task: what came of the one before is no longer said. */
  onNewTask?: () => void;
}

/** False when what he asked for could not be done. */
type OnAction = (id: string, action: MissionControlAction) => Promise<unknown>;

interface MissionControlBridgeApi {
  getSnapshot?: () => Promise<{
    missionInbox?: MissionInboxSnapshot;
    agentQueue?: AgentQueueViewItem[];
    workspaces?: WorkspaceViewItem[];
    workflows?: WorkflowViewItem[];
  }>;
  actMission?: (
    id: string,
    action: string,
  ) => Promise<{ ok: boolean; message: string; result?: unknown }>;
  captureWorkspaceFrame?: (
    id: string,
  ) => Promise<{ ok: boolean; frame?: WorkspaceFrame; message?: string }>;
  sendWorkspaceInput?: (
    id: string,
    event: WorkspaceInputEvent,
  ) => Promise<{ ok: boolean; message: string }>;
}

interface MissionControlWindowApi {
  missionControl?: MissionControlBridgeApi;
  workbench?: {
    missionControl?: MissionControlBridgeApi;
  };
}

function getMissionControlApi(): MissionControlBridgeApi | undefined {
  const win = (globalThis as unknown as { window?: MissionControlWindowApi }).window;
  return win?.workbench?.missionControl ?? win?.missionControl;
}

const NEW = "new";
const EMPTY = "empty";
type PaneName = "inbox" | "jobs" | "saved" | "screens" | "repairs";
const PANES: readonly PaneName[] = ["inbox", "jobs", "saved", "screens", "repairs"];

interface TasksPage {
  update(missions: readonly MissionDagView[], onAction: OnAction, extra: MissionsPanelExtraData): void;
  select(key: string): void;
  showQuestion(): void;
}

const pages = new WeakMap<HTMLElement, TasksPage>();

const many = (count: number, one: string, more: string): string =>
  count === 0 ? "None" : count === 1 ? `1 ${one}` : `${count} ${more}`;

function createTasksPage(container: HTMLElement): TasksPage {
  let missions: readonly MissionDagView[] = [];
  let onAction: OnAction = async () => undefined;
  let extra: MissionsPanelExtraData = {};
  let selected = "";
  /** He chose what is shown: then it stays, whatever else becomes more pressing. */
  let chosen = false;
  let detail: { id: string; view: TaskDetail } | null = null;

  const split = el("div", "split");
  const pane = el("div", "task-pane");
  const goalHost = el("div", "detail detail-body");
  const emptyHost = el("div", "detail detail-body");
  const paneHost = (name: PaneName): HTMLElement => {
    const host = el("div", "detail detail-body");
    host.dataset.pane = name;
    return host;
  };
  const hosts: Record<PaneName, HTMLElement> = {
    inbox: paneHost("inbox"),
    jobs: paneHost("jobs"),
    saved: paneHost("saved"),
    screens: paneHost("screens"),
    repairs: paneHost("repairs"),
  };
  const list = createTaskList((key) => {
    chosen = true;
    show(key, true);
  });
  const newTask = button("New task", "btn btn-main", "plus");
  newTask.addEventListener("click", () => select(NEW));
  const noTasks = emptyState(
    "tasks",
    "No tasks yet",
    'Tell her in the chat what you need, for example "Tidy my downloads folder" or "Remind me tomorrow at nine". What takes more than one step shows up here, and you can watch it, pause it or stop it.',
  );
  noTasks.append(newTask);
  emptyHost.append(noTasks);
  split.append(list.root, pane);
  container.replaceChildren(split);

  const signatures = new Map<string, string>();
  const changed = (part: string, value: unknown): boolean => {
    const signature = JSON.stringify(value) ?? "";
    if (signatures.get(part) === signature) return false;
    signatures.set(part, signature);
    return true;
  };

  const dispatch = async (id: string, action: string): Promise<boolean> =>
    (await onAction(id, action as MissionControlAction)) !== false;

  const entries = (): TaskEntry[] => {
    const now = new Date();
    const decision = openDecision(extra.missionInbox, missions);
    const all = [
      ...missions.map((mission) => taskEntry(mission, now)),
      ...goalEntries(extra.durableHtn),
    ];
    const more: TaskEntry[] = [];
    const add = (key: PaneName, title: string, sub: string, icon: TaskEntry["icon"]): void => {
      more.push({ key, group: "more", tone: "calm", icon, title, sub });
    };
    if (extra.missionInbox) {
      if (decision) {
        all.unshift({
          key: "inbox",
          group: "waiting",
          icon: "ask",
          tone: "warn",
          title: decision.prompt,
          sub: "Needs your answer",
        });
      } else {
        add("inbox", "What she checked", many(extra.missionInbox.verifiedOutcomes.length, "result", "results"), "check");
      }
    }
    if (extra.agentQueue) {
      const open = extra.agentQueue.filter(
        (job) => job.state !== "done" && job.state !== "failed" && job.state !== "cancelled",
      );
      add("jobs", "Background jobs", open.length === 0 ? "None open" : `${open.length} open`, "clock");
    }
    if (extra.workflows) {
      add("saved", "Saved tasks", many(extra.workflows.length, "task", "tasks"), "star");
    }
    if (extra.workspaces) {
      add("screens", "Her own screen", extra.workspaces.length === 0 ? "Not open" : `${extra.workspaces.length} open`, "pc");
    }
    if (extra.repairs) {
      const entry = repairEntry(extra.repairs.log);
      (entry.group === "more" ? more : all).push(entry);
    }
    return [...all, ...more];
  };

  /** Shows one thing on the right; the others stay in the page, out of sight. */
  const show = (key: string, isPicked = false): void => {
    const all = entries();
    const known = key === NEW || all.some((entry) => entry.key === key);
    if (!known) {
      chosen = false;
      const order = ["waiting", "running", "stopped", "finished"] as const;
      const first = order.map((group) => all.find((entry) => entry.group === group)).find(Boolean);
      key = first?.key ?? EMPTY;
    }
    selected = key;
    list.update(all, selected);

    let opened = false;
    const mission = key.startsWith("task:")
      ? missions.find((entry) => `task:${entry.id}` === key)
      : undefined;
    if (mission) {
      if (detail?.id !== mission.id) {
        opened = true;
        detail = {
          id: mission.id,
          view: createTaskDetail({
            act: (action) => dispatch(mission.id, action),
            answer: async (questionId, allowed) =>
              (await extra.onAnswer?.(questionId, allowed)) ?? {
                ok: false,
                message: "This can't be answered here.",
              },
          }),
        };
      }
      detail.view.update(mission);
    } else {
      detail = null;
    }

    if (extra.durableHtn !== undefined || extra.durableHtnActions) {
      const view: GoalView = key.startsWith("goal:") ? { missionId: key.slice(5) } : "new";
      if (changed("goals", [view, extra.durableHtn])) {
        const { durableHtn, durableHtnActions } = extra;
        const drawGoals = (): void =>
          renderDurableHtnPanel(
            goalHost,
            durableHtn,
            durableHtnActions && {
              ...durableHtnActions,
              onCreated: (result) => {
                const id = result.missionId ?? result.snapshot.missions.at(-1)?.missionId;
                if (id !== undefined) selected = `goal:${id}`;
              },
            },
            view,
          );
        drawUnlessTyping(goalHost, () => keepPlace(goalHost, drawGoals));
      }
    }
    setChildren(pane, [
      ...(detail ? [detail.view.root] : []),
      goalHost,
      emptyHost,
      ...PANES.map((name) => hosts[name]),
    ]);
    goalHost.hidden = key !== NEW && !key.startsWith("goal:");
    emptyHost.hidden = key !== EMPTY;
    for (const name of PANES) hosts[name].hidden = key !== name;
    // In a narrow window it opens below the list, which may be long. A question in it comes first.
    if (isPicked) pane.scrollIntoView?.({ block: "nearest" });
    if (opened) detail?.view.showQuestion();
  };

  const drawPanels = (): void => {
    if (extra.missionInbox) {
      const inbox = extra.missionInbox;
      // A question that a task on this page asks is not asked a second time here.
      const decision = openDecision(inbox, missions);
      const drawn = { ...inbox, nextDecision: decision };
      if (changed("inbox", drawn)) {
        keepPlace(hosts.inbox, () =>
          renderMissionInboxPanel(hosts.inbox, drawn, {
            onWhereWereWe: (id) => dispatch(id, "inbox:where_were_we"),
            onStop: (id) => dispatch(id, "inbox:stop"),
            onUndo: (id) => dispatch(id, "inbox:undo"),
            onDecide: (id, { decisionId, allow, option }) =>
              dispatch(
                id,
                `inbox:decide:${allow ? "allow" : "deny"}:${encodeURIComponent(decisionId)}:${encodeURIComponent(option)}`,
              ),
          }),
        );
      }
    }
    if (extra.agentQueue && changed("jobs", extra.agentQueue)) {
      const jobs = extra.agentQueue;
      keepPlace(hosts.jobs, () =>
        renderAgentQueuePanel(hosts.jobs, jobs, {
          onPause: (id) => dispatch(id, "queue:pause"),
          onResume: (id) => dispatch(id, "queue:resume"),
          onCancel: (id) => dispatch(id, "queue:cancel"),
          onEnqueue: (title, priority) => dispatch(title, `queue:enqueue:${priority}`),
        }),
      );
    }
    if (extra.workspaces && changed("screens", extra.workspaces)) {
      const api = getMissionControlApi();
      const onCaptureFrame =
        extra.onCaptureWorkspaceFrame ??
        (api?.captureWorkspaceFrame
          ? async (id: string) => {
              const res = await api.captureWorkspaceFrame?.(id);
              if (res && !res.ok) {
                extra.onError?.(res.message ?? "Her screen can't be shown right now.");
                return null;
              }
              return res?.frame ?? null;
            }
          : undefined);
      const onSendInput =
        extra.onSendWorkspaceInput ??
        (api?.sendWorkspaceInput
          ? async (id: string, ev: WorkspaceInputEvent) => {
              const res = await api.sendWorkspaceInput?.(id, ev);
              if (res && !res.ok) {
                extra.onError?.(res.message || "That did not reach her screen.");
              }
            }
          : undefined);
      renderWorkspacesPanel(hosts.screens, extra.workspaces, {
        onCreate: (name) => dispatch(name, "workspace:create"),
        onWatch: (id) => dispatch(id, "workspace:watch"),
        onTakeover: (id) => dispatch(id, "workspace:takeover"),
        onHandback: (id) => dispatch(id, "workspace:handback"),
        onStop: (id) => dispatch(id, "workspace:stop"),
        ...(onCaptureFrame ? { onCaptureFrame } : {}),
        ...(onSendInput ? { onSendInput } : {}),
        ...(extra.onError ? { onError: extra.onError } : {}),
      });
    }
    // Drawn anew only when a saved task changed: its Stop button belongs to a run that goes on.
    if (extra.workflows && changed("saved", extra.workflows)) {
      const api = getMissionControlApi();
      const onDiff =
        extra.onDiffWorkflow ??
        (api?.actMission
          ? async (id: string, fromVersion: number, toVersion: number) => {
              const res = await api.actMission?.(id, `workflow:diff:${fromVersion}:${toVersion}`);
              if (!res) return "";
              if (!res.ok) {
                extra.onError?.(res.message || "The two versions can't be compared right now.");
                return "";
              }
              return extractWorkflowDiffText(res.result);
            }
          : undefined);
      renderWorkflowsPanel(hosts.saved, extra.workflows, {
        onRun: (id) => dispatch(id, "workflow:run"),
        onCancel: (id) => dispatch(id, "workflow:cancel"),
        onRatify: (id) => dispatch(id, "workflow:ratify"),
        onRemove: (id) => dispatch(id, "workflow:remove"),
        onExport: (id) => dispatch(id, "workflow:export"),
        ...(onDiff ? { onDiff } : {}),
      });
    }
    if (extra.repairs) setChildren(hosts.repairs, [extra.repairs.host]);
  };

  const select = (key: string): void => {
    chosen = true;
    show(key);
    if (key !== NEW) return;
    extra.onNewTask?.();
    // With large text the form is taller than the window: its button is to be seen, and the field above all.
    const field = goalHost.querySelector("textarea");
    for (const part of [pane, goalHost.querySelector(".goal-new .btn-main"), field]) {
      part?.scrollIntoView?.({ block: "nearest" });
    }
    field?.focus({ preventScroll: true });
  };

  return {
    update(nextMissions, nextOnAction, nextExtra) {
      missions = nextMissions;
      onAction = nextOnAction;
      extra = nextExtra;
      drawPanels();
      // Nothing was chosen yet and there was nothing to show: something may have come since.
      show(!chosen && selected === EMPTY ? "" : selected);
    },
    select,
    showQuestion: () => detail?.view.showQuestion(),
  };
}

export function renderMissionsPanel(
  container: HTMLElement,
  missions: readonly MissionDagView[],
  onAction: OnAction,
  extra?: MissionsPanelExtraData,
): void {
  let page = pages.get(container);
  if (!page) {
    page = createTasksPage(container);
    pages.set(container, page);
  }
  const current = page;
  current.update(missions, onAction, extra ?? {});
  if (extra) return;

  const mcApi = getMissionControlApi();
  if (!mcApi?.getSnapshot) return;
  void mcApi
    .getSnapshot()
    .then((snap) => {
      if (!snap) return;
      current.update(missions, onAction, {
        ...(snap.missionInbox ? { missionInbox: snap.missionInbox } : {}),
        ...(snap.agentQueue ? { agentQueue: snap.agentQueue } : {}),
        ...(snap.workspaces ? { workspaces: snap.workspaces } : {}),
        ...(snap.workflows ? { workflows: snap.workflows } : {}),
      });
    })
    .catch(() => undefined);
}

/** Goes to the open task's question, for when he comes back to the page. */
export function showOpenQuestion(container: HTMLElement): void {
  pages.get(container)?.showQuestion();
}

/** "New task" at the top of the page: the form for a goal in his project. */
export function openNewTask(container: HTMLElement): void {
  pages.get(container)?.select(NEW);
}
