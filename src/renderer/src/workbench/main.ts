import "./style.css";
import type { WorkspaceFrame, WorkspaceInputEvent } from "../../../core/isolatedWorkspace.ts";
import type { MissionControlM4Snapshot } from "../../../main/missionControlIpc.ts";
import type { OrderList, ReminderList } from "../../../shared/everyday.ts";
import type { PolicyComposerSnapshot } from "../../../shared/studioTools.ts";
import { BRAIN_RETRY_WAITING, CODE_FIX_NOT_SENT } from "../../../shared/repairEvents.ts";
import type { DurableHtnSnapshotView } from "../../../shared/v83DurableHtnIpc.ts";
import { WORKBENCH_TABS, type WorkbenchBridge, type WorkbenchTab } from "../../../shared/workbench.ts";
import { renderMemoryPanel } from "../mission-control/memory.ts";
import {
  extractWorkflowDiffText,
  openNewTask,
  renderMissionsPanel,
  showOpenQuestion,
} from "../mission-control/missions.ts";
import { renderRepairLog, type RepairLogActions } from "../mission-control/repairs.ts";
import { countQuestions } from "../mission-control/taskList.ts";
import { createActivityView, type ActivityView } from "./activity.ts";
import { renderWorkbenchAudioPanel } from "./audioCalibration.ts";
import { createWorkbenchAvatarPanel } from "./avatarStudio.ts";
import { renderWorkbenchBrowserToolsPanel } from "./browserTools.ts";
import { renderWorkbenchComputerUsePanel } from "./computerUsePanel.ts";
import {
  renderWorkbenchCredentialDisclosurePanel,
  type CredentialDisclosureUiState,
} from "./credentialDisclosurePanel.ts";
import { loadingState, onPress, problemState } from "./dom.ts";
import { renderWorkbenchFleetDagPanel } from "./fleetDagPanel.ts";
import { renderWorkbenchHomeClusterPanel, type HomeClusterUiState } from "./homeClusterPanel.ts";
import { renderWorkbenchPolicyPanel, updateAutomationLists } from "./policyComposer.ts";
import {
  renderWorkbenchProjectTimelineGraphPanel,
  type ProjectTimelineGraphUiState,
} from "./projectTimelineGraph.ts";
import {
  renderWorkbenchToolCatalogPanel,
  type ToolCatalogUiState,
} from "./toolCatalogPanel.ts";
import {
  renderWorkbenchSubWorkerCowDiffPanel,
  type SubWorkerCowUiState,
} from "./subWorkerCowDiff.ts";
import { renderWorkbenchXrayPanel } from "./turnXray.ts";
import { renderWorkbenchTurnXrayProbePanel } from "./turnXrayPanel.ts";
import { renderWorkbenchVHarnessAuditPanel } from "./vharnessAuditPanel.ts";
import { renderWorkbenchSkillEvolutionDgmPanel } from "./skillEvolutionDgmPanel.ts";
import {
  renderWorkbenchSharedGroundPanel,
  type SharedGroundPanelUiState,
} from "./sharedGroundPanel.ts";
import { renderWorkbenchSel4EdgePanel } from "./sel4EdgePanel.ts";
import { renderWorkbenchOmniShadowPanel } from "./omniShadowPanel.ts";
import {
  renderWorkbenchRoomTwinPanel,
  type RoomTwinPanelUiState,
} from "./roomTwinPanel.ts";
import { renderWorkbenchRoboticsSafetyPanel } from "./roboticsSafetyPanel.ts";
import { renderWorkbenchVisionScopeTaintPanel } from "./visionScopeTaint.ts";
import { renderWorkbenchWave2Panel } from "./wave2Panel.ts";

declare global {
  interface Window {
    workbench: WorkbenchBridge;
  }
}

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing Workbench DOM element #${id}.`);
  return el as T;
}

const titleEl = requireEl<HTMLElement>("wb-title");
const subtitleEl = requireEl<HTMLElement>("wb-subtitle");
const statusEl = requireEl<HTMLElement>("wb-status");
const expertEl = requireEl<HTMLElement>("wb-expert");
const questionsEl = requireEl<HTMLElement>("wb-questions");
const labEl = requireEl<HTMLDetailsElement>("wb-lab");
const newTaskBtn = requireEl<HTMLButtonElement>("wb-new-task");
const refreshBtn = requireEl<HTMLButtonElement>("wb-refresh");
const awayEl = requireEl<HTMLElement>("wb-away");
const panelMap: Record<WorkbenchTab, HTMLElement> = {
  missions: requireEl<HTMLElement>("panel-missions"),
  memory: requireEl<HTMLElement>("panel-memory"),
  policy: requireEl<HTMLElement>("panel-policy"),
  xray: requireEl<HTMLElement>("panel-xray"),
  audio: requireEl<HTMLElement>("panel-audio"),
  avatar: requireEl<HTMLElement>("panel-avatar"),
  extensions: requireEl<HTMLElement>("panel-extensions"),
  browser: requireEl<HTMLElement>("panel-browser"),
  "project-graph": requireEl<HTMLElement>("panel-project-graph"),
  fleet: requireEl<HTMLElement>("panel-fleet"),
  "tool-catalog": requireEl<HTMLElement>("panel-tool-catalog"),
  subworkers: requireEl<HTMLElement>("panel-subworkers"),
  "computer-use": requireEl<HTMLElement>("panel-computer-use"),
  "vision-vpi": requireEl<HTMLElement>("panel-vision-vpi"),
  credentials: requireEl<HTMLElement>("panel-credentials"),
  "home-cluster": requireEl<HTMLElement>("panel-home-cluster"),
  vharness: requireEl<HTMLElement>("panel-vharness"),
  "skill-evolution-dgm": requireEl<HTMLElement>("panel-skill-evolution-dgm"),
  "shared-ground": requireEl<HTMLElement>("panel-shared-ground"),
  "sel4-edge": requireEl<HTMLElement>("panel-sel4-edge"),
  "omni-shadow": requireEl<HTMLElement>("panel-omni-shadow"),
  "room-twin": requireEl<HTMLElement>("panel-room-twin"),
  "robotics-safety": requireEl<HTMLElement>("panel-robotics-safety"),
};
const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".wb-nav-btn"));
const mainEl = panelMap.missions.parentElement;

const bridge = window.workbench;
const FIRST_TAB: WorkbenchTab = "missions";
let activeTab: WorkbenchTab = FIRST_TAB;
let lastMc: MissionControlM4Snapshot | null = null;
let lastDurableHtn: DurableHtnSnapshotView | null = null;
let lastPolicy: PolicyComposerSnapshot | null = null;
let lastReminders: ReminderList | null = null;
let lastOrders: OrderList | null = null;
const roomTwinUiState: RoomTwinPanelUiState = {
  recallQueryDraft: "",
  lastRecallMessage: null,
};
const sharedGroundUiState: SharedGroundPanelUiState = {
  editingId: null,
  editingDraftSummary: "",
  draftCategory: "declared_constraints",
  draftKey: "",
  draftSummary: "",
};
const homeClusterUiState: HomeClusterUiState = {
  lastSelfTestSummary: null,
  peerBackend: "llama-server",
  peerLabel: "",
  peerHost: "",
  peerPort: "8443",
  peerPin: "",
  peerRole: "worker",
  peerModelId: "",
};
const xrayState = { selectedTurnId: null as string | null };
const credentialDisclosureUiState: CredentialDisclosureUiState = {
  selectedCredentialId: "",
  selectedClaimsByCred: {},
  audience: "https://concierge.example",
  nonce: "",
  issueHardwareBound: false,
  lastPreview: null,
  lastSelfTestSummary: null,
};
const subWorkerCowUiState: SubWorkerCowUiState = {
  scriptDraft: 'let hits = await vfs.search({ query: "Astra" }); return { matchCount: len(hits.matches) };',
};
const toolCatalogUiState: ToolCatalogUiState = {
  query: "",
  category: "all",
  lastSearch: null,
};
const projectGraphUiState: ProjectTimelineGraphUiState = {
  selectedProjectId: "",
  showSuperseded: true,
  lastSymbolQueryOutput: null,
  lastEraseReceipt: null,
  eraseQuestion: null,
};

const setStatus = (msg: string): void => {
  statusEl.textContent = msg;
};
/** What went wrong, without the words Electron puts around it. */
const sentence = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']*': (?:\w*Error: )?/,
    "",
  );

/** One thing he asked for: what came of it in words, then the page read again. False if it failed. */
async function act(work: () => Promise<{ ok: boolean; message: string }>): Promise<boolean> {
  let ok = false;
  try {
    const result = await work();
    ok = result.ok;
    setStatus(result.message);
  } catch (error) {
    setStatus(sentence(error));
  }
  await refresh();
  return ok;
}

// Her repair log changed: only its card is drawn again, so nothing he is doing elsewhere on the
// page is reset. A change during a read is read once more after it.
const repairsHost = document.createElement("div");
let readingRepairs = false;
let repairsChanged = false;

const RESTART_WAITING = "Building her first. This can take a few minutes.";

/** His answer to a code fix of hers: main's sentence on the status line, then the card read again. */
function answerCodeFix(
  send: () => Promise<{ ok: boolean; message: string }>,
  waiting?: string,
): void {
  void (async () => {
    if (waiting !== undefined) setStatus(waiting);
    try {
      setStatus((await send()).message);
    } catch {
      setStatus(CODE_FIX_NOT_SENT);
    }
    await refreshRepairLog();
  })();
}

const mc = window.workbench.missionControl;

/**
 * The card's Retry (G23): her replies back to her brain's server, then the card read again. Her
 * code fixes' buttons (part 3), the same way; Not now never leaves the page.
 */
const repairActions: RepairLogActions = {
  onCodeFixApply: (jobId, digest) => answerCodeFix(() => mc.applyCodeFix(jobId, digest)),
  onCodeFixUndo: (jobId) => answerCodeFix(() => mc.undoCodeFix(jobId)),
  onCodeFixDiscard: (jobId) => answerCodeFix(() => mc.discardCodeFix(jobId)),
  onCodeFixStop: (jobId) => answerCodeFix(() => mc.stopCodeFix(jobId)),
  onCodeFixTryAgain: (jobId) => answerCodeFix(() => mc.tryCodeFixAgain(jobId)),
  onCodeFixRestart: () => answerCodeFix(() => mc.restartAfterCodeFix(), RESTART_WAITING),
  onRetryBrainServer: (): void => {
    void (async () => {
      // Until main answers, which it does by its deadline: still asking, then what came of it.
      setStatus(BRAIN_RETRY_WAITING);
      try {
        const res = await window.workbench.missionControl.retryBrainServer();
        setStatus(res.message);
      } catch {
        setStatus("Her brain's server couldn't be tried again just now. Try again.");
      }
      await refreshRepairLog();
    })();
  },
};

let repairsDrawn: string | undefined;
/**
 * The log is drawn from nothing each time, so only when it changed: a task that moves on must not
 * take the button from under his pointer. `again` draws it all the same, its buttons fresh.
 */
function drawRepairLog(again = false): void {
  const repairs = lastMc?.repairs;
  const signature = JSON.stringify(repairs);
  if (!again && signature === repairsDrawn) return;
  repairsDrawn = signature;
  renderRepairLog(repairsHost, repairs, repairActions);
}

async function refreshRepairLog(): Promise<void> {
  if (readingRepairs || refreshBtn.disabled) {
    repairsChanged = true;
    return;
  }
  readingRepairs = true;
  try {
    const mc = await window.workbench.missionControl.getSnapshot();
    const { repairs } = mc as MissionControlM4Snapshot;
    // Not read at all yet: the first read of the page draws the log with the rest.
    if (!lastMc) return;
    lastMc = { ...lastMc, repairs };
    drawRepairLog(true);
    drawQuestions();
    if (activeTab === "missions") drawTasks();
  } catch {
    // The next change, or Refresh, reads it again.
  } finally {
    readingRepairs = false;
    afterRepairRead();
  }
}

function afterRepairRead(): void {
  if (!repairsChanged) return;
  repairsChanged = false;
  void refreshRepairLog();
}

window.workbench.onRepairsChanged(() => void refreshRepairLog());

/** Saves an exported task as a file, or puts it on the clipboard where that can't be done. */
async function saveExport(id: string, bundle: string, message: string): Promise<string> {
  try {
    const url = URL.createObjectURL(new Blob([bundle], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `workflow-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.bundle.json`;
    link.click();
    URL.revokeObjectURL(url);
    return `${message} It is in your downloads.`;
  } catch {
    try {
      await navigator.clipboard.writeText(bundle);
      return `${message} It is on your clipboard.`;
    } catch {
      return "The task could not be saved as a file.";
    }
  }
}

function drawTasks(): void {
  if (!lastMc) return;
  renderMissionsPanel(
    panelMap.missions,
    lastMc.missions,
    (id, action) =>
      act(async () => {
        const res = await bridge.missionControl.actMission(id, action);
        if (String(action) !== "workflow:export" || !res.ok || typeof res.result !== "string") {
          return res;
        }
        return { ok: true, message: await saveExport(id, res.result, res.message) };
      }),
    {
      missionInbox: lastMc.missionInbox,
      agentQueue: lastMc.agentQueue,
      workspaces: lastMc.workspaces,
      workflows: lastMc.workflows,
      ...(lastMc.repairs ? { repairs: { log: lastMc.repairs, host: repairsHost } } : {}),
      onError: setStatus,
      onNewTask: () => setStatus(""),
      onAnswer: async (questionId, allowed) => {
        const result = await bridge.everyday.answerQuestion(questionId, allowed);
        setStatus(result.message);
        await refresh();
        return result;
      },
      onDiffWorkflow: async (id, fromVersion, toVersion) => {
        const res = await bridge.missionControl.actMission(
          id,
          `workflow:diff:${fromVersion}:${toVersion}` as Parameters<
            typeof bridge.missionControl.actMission
          >[1],
        );
        if (!res.ok) {
          setStatus(res.message || "The two versions can't be compared right now.");
          return "";
        }
        return extractWorkflowDiffText(res.result);
      },
      onCaptureWorkspaceFrame: async (id) => {
        const mcApi = bridge.missionControl as unknown as {
          captureWorkspaceFrame?: (
            wsId: string,
          ) => Promise<{ ok: boolean; frame?: WorkspaceFrame; message?: string }>;
        };
        if (!mcApi.captureWorkspaceFrame) return null;
        const res = await mcApi.captureWorkspaceFrame(id);
        if (!res.ok) {
          setStatus(res.message ?? "Her screen can't be shown right now.");
          return null;
        }
        return res.frame ?? null;
      },
      onSendWorkspaceInput: async (id, event) => {
        const mcApi = bridge.missionControl as unknown as {
          sendWorkspaceInput?: (
            wsId: string,
            input: WorkspaceInputEvent,
          ) => Promise<{ ok: boolean; message: string }>;
        };
        const res = await mcApi.sendWorkspaceInput?.(id, event);
        if (!res?.ok) setStatus(res?.message || "That did not reach her screen.");
      },
      durableHtn: lastDurableHtn,
      durableHtnActions: {
        bridge: bridge.durableHtn,
        setStatus,
        refresh: async () => {
          lastDurableHtn = await bridge.durableHtn.getSnapshot();
          drawQuestions();
          drawTasks();
        },
      },
    },
  );
  drawRepairLog();
}

/** The number beside "Tasks" counts questions and nothing else. */
function drawQuestions(): void {
  if (!lastMc) return;
  const count = countQuestions(
    lastMc.missions,
    lastDurableHtn,
    lastMc.missionInbox,
    lastMc.repairs,
  );
  questionsEl.hidden = count === 0;
  questionsEl.textContent = String(count);
  questionsEl.setAttribute("aria-label", `${count} ${count === 1 ? "needs" : "need"} your answer`);
}

function drawMemory(): void {
  if (!lastMc) return;
  renderMemoryPanel(panelMap.memory, lastMc.memories, lastMc.episodes, lastMc.thresholds, {
    onUpsertMemory: (input) => act(() => bridge.missionControl.upsertMemory(input)),
    onPinMemory: (id, pinned) => act(() => bridge.missionControl.pinMemory(id, pinned)),
    onDeleteMemory: (id) => act(() => bridge.missionControl.deleteMemory(id)),
    onDeleteEpisode: (id) => act(() => bridge.missionControl.deleteEpisode(id)),
  });
}

async function readAutomations(): Promise<void> {
  const [reminders, orders] = await Promise.all([
    bridge.everyday.listReminders().catch((): ReminderList => ({ ok: false, reminders: [] })),
    bridge.everyday.listOrders().catch((): OrderList => ({ ok: false, orders: [] })),
  ]);
  // A list that can't be read this time stays as it was read before.
  if (reminders.ok || !lastReminders?.ok) lastReminders = reminders;
  if (orders.ok || !lastOrders?.ok) lastOrders = orders;
  sayAway("lists", !reminders.ok || !orders.ok);
}

const drawAutomationLists = (): void =>
  updateAutomationLists(panelMap.policy, lastReminders, lastOrders);

function drawAutomations(): void {
  if (!lastMc || !lastPolicy) return;
  renderWorkbenchPolicyPanel(
    panelMap.policy,
    { policy: lastPolicy, mc: lastMc, reminders: lastReminders, orders: lastOrders },
    {
      everyday: bridge.everyday,
      studio: bridge.studioTools,
      setStatus,
      refresh,
      reload: async () => {
        await readAutomations();
        drawAutomationLists();
      },
      onVerifyPolicies: async () => {
        const graph = await bridge.missionControl.verifyPolicies();
        setStatus(
          graph.ok ? "Her rules fit together." : `Serious findings in her rules: ${graph.counts.critical}.`,
        );
        if (lastMc) lastMc = { ...lastMc, policyGraph: graph };
        drawAutomations();
        return graph;
      },
      onSkillAction: (id, action) => act(() => bridge.missionControl.setSkillStatus(id, action)),
      onRunReplay: (bundlePath) => bridge.missionControl.inspectReplay(bundlePath),
    },
  );
}

type Work = MissionControlM4Snapshot;
type Part = NonNullable<Work["unread"]>[number];

/** What she did not answer for this time is shown as it was read before, never as empty. */
function withWhatWasRead(next: Work, before: Work | null): Work {
  if (!next.unread || !before) return next;
  const kept = (part: Part): boolean =>
    next.unread?.includes(part) === true && before.unread?.includes(part) !== true;
  return {
    ...next,
    ...(kept("missions") ? { missions: before.missions, missionInbox: before.missionInbox } : {}),
    ...(kept("memories") ? { memories: before.memories } : {}),
    // From here on only what was never read at all.
    unread: next.unread.filter((part) => !kept(part)),
  };
}
/** Throws when this list was never read: the page then says so, and offers to try again. */
function mustBeRead(part: Part): void {
  if (lastMc?.unread?.includes(part)) throw new Error("Her background service does not answer.");
}

const AWAY_RETRY_MS = 10_000;
let awayRetry: number | undefined;
/** What was not answered when it was last asked for: her tasks and notes, or his two lists. */
const unanswered = new Set<"work" | "lists">();
/** Says that what he sees is from before, for as long as it is, and looks again by itself. */
function sayAway(what: "work" | "lists", away: boolean): void {
  if (away) unanswered.add(what);
  else unanswered.delete(what);
  awayEl.hidden = unanswered.size === 0;
  window.clearTimeout(awayRetry);
  awayRetry = awayEl.hidden ? undefined : window.setTimeout(workMayHaveChanged, AWAY_RETRY_MS);
}

/** Her tasks, questions and notes, which more than one page and the count show. */
async function readWork(): Promise<void> {
  const [mcRes, goalsRes] = await Promise.allSettled([
    bridge.missionControl.getSnapshot(),
    bridge.durableHtn.getSnapshot(),
  ]);
  if (goalsRes.status === "fulfilled") lastDurableHtn = goalsRes.value;
  if (mcRes.status === "rejected") throw mcRes.reason;
  const next = mcRes.value as Work;
  lastMc = withWhatWasRead(next, lastMc);
  sayAway("work", (next.unread?.length ?? 0) > 0);
  drawQuestions();
}

let activity: ActivityView | null = null;
const xrayHost = document.createElement("div");
const probesHost = document.createElement("div");
let avatarPanel: ReturnType<typeof createWorkbenchAvatarPanel> | null = null;

/** What each page reads and draws. Only the page he looks at is read. */
const loaders: Record<WorkbenchTab, () => Promise<void>> = {
  missions: async () => {
    await readWork();
    mustBeRead("missions");
    drawTasks();
  },
  memory: async () => {
    await readWork();
    mustBeRead("memories");
    drawMemory();
  },
  policy: async () => {
    const [policy] = await Promise.all([
      bridge.studioTools.getPolicyComposerSnapshot(),
      readWork(),
      readAutomations(),
    ]);
    lastPolicy = policy;
    drawAutomations();
  },
  xray: async () => {
    if (!activity) {
      activity = createActivityView(panelMap.xray, { everyday: bridge.everyday, setStatus });
      activity.expert.append(xrayHost, probesHost);
    }
    const refresh = (): Promise<void> => load("xray");
    // What she did is there without the technical details, and a detail without the other.
    const detail = (host: HTMLElement, draw: () => Promise<void>): Promise<void> =>
      draw().catch((error: unknown) => {
        host.replaceChildren(
          problemState("This can't be shown right now", "Nothing is lost.", refresh, sentence(error)),
        );
      });
    await Promise.all([
      activity.reload(),
      detail(xrayHost, async () => {
        const xray = await bridge.studioTools.getTurnXraySnapshot();
        renderWorkbenchXrayPanel(xrayHost, xray, xrayState, {
          studio: bridge.studioTools,
          setStatus,
          refresh,
        });
      }),
      detail(probesHost, async () => {
        const probes = await bridge.whiteBoxProbes.getSnapshot();
        renderWorkbenchTurnXrayProbePanel(probesHost, probes, {
          whiteBoxProbes: bridge.whiteBoxProbes,
          setStatus,
          refresh,
        });
      }),
    ]);
  },
  audio: () => {
    panelMap.audio.replaceChildren();
    renderWorkbenchAudioPanel(panelMap.audio, bridge.studioTools, setStatus);
    return Promise.resolve();
  },
  avatar: async () => {
    const snapshot = await bridge.studioTools.getAvatarStudioSnapshot();
    if (!avatarPanel) {
      panelMap.avatar.replaceChildren();
      avatarPanel = createWorkbenchAvatarPanel(panelMap.avatar, bridge.studioTools, setStatus);
      avatarPanel.setActive(activeTab === "avatar");
    }
    avatarPanel.update(snapshot);
  },
  extensions: async () => {
    renderWorkbenchWave2Panel(panelMap.extensions, await bridge.wave2.getSnapshot(), {
      wave2: bridge.wave2,
      setStatus,
      refresh: () => load("extensions"),
    });
  },
  browser: async () => {
    renderWorkbenchBrowserToolsPanel(panelMap.browser, await bridge.webMcp.getStatus(), {
      webMcp: bridge.webMcp,
      setStatus,
      refresh: () => load("browser"),
    });
  },
  "project-graph": () => loadProjectGraph(projectGraphUiState.selectedProjectId || undefined),
  fleet: async () => {
    renderWorkbenchFleetDagPanel(panelMap.fleet, await bridge.a2aFleet.getStatus(), {
      a2aFleet: bridge.a2aFleet,
      setStatus,
      refresh: () => load("fleet"),
    });
  },
  "tool-catalog": async () => {
    renderWorkbenchToolCatalogPanel(
      panelMap["tool-catalog"],
      await bridge.toolCatalog.getSnapshot(),
      toolCatalogUiState,
      { toolCatalog: bridge.toolCatalog, setStatus, refresh: () => load("tool-catalog") },
    );
  },
  subworkers: async () => {
    renderWorkbenchSubWorkerCowDiffPanel(
      panelMap.subworkers,
      await bridge.subWorkerCow.getSnapshot(),
      subWorkerCowUiState,
      { subWorkerCow: bridge.subWorkerCow, setStatus, refresh: () => load("subworkers") },
    );
  },
  "computer-use": async () => {
    renderWorkbenchComputerUsePanel(
      panelMap["computer-use"],
      await bridge.computerUse.getSnapshot(),
      { computerUse: bridge.computerUse, setStatus, refresh: () => load("computer-use") },
    );
  },
  "vision-vpi": async () => {
    renderWorkbenchVisionScopeTaintPanel(
      panelMap["vision-vpi"],
      await bridge.visionVpi.getSnapshot(),
      { visionVpi: bridge.visionVpi, setStatus, refresh: () => load("vision-vpi") },
    );
  },
  credentials: async () => {
    renderWorkbenchCredentialDisclosurePanel(
      panelMap.credentials,
      await bridge.credentials.getSnapshot(),
      credentialDisclosureUiState,
      { credentials: bridge.credentials, setStatus, refresh: () => load("credentials") },
    );
  },
  "home-cluster": async () => {
    renderWorkbenchHomeClusterPanel(
      panelMap["home-cluster"],
      await bridge.homeCluster.getSnapshot(),
      homeClusterUiState,
      { homeCluster: bridge.homeCluster, setStatus, refresh: () => load("home-cluster") },
    );
  },
  vharness: async () => {
    renderWorkbenchVHarnessAuditPanel(panelMap.vharness, await bridge.vharness.getSnapshot(), {
      vharness: bridge.vharness,
      setStatus,
      refresh: () => load("vharness"),
    });
  },
  "skill-evolution-dgm": async () => {
    renderWorkbenchSkillEvolutionDgmPanel(
      panelMap["skill-evolution-dgm"],
      await bridge.projectLoraDgm.getSnapshot(),
      {
        projectLoraDgm: bridge.projectLoraDgm,
        setStatus,
        refresh: () => load("skill-evolution-dgm"),
      },
    );
  },
  "shared-ground": async () => {
    renderWorkbenchSharedGroundPanel(
      panelMap["shared-ground"],
      await bridge.causalGround.getSnapshot(),
      sharedGroundUiState,
      { causalGround: bridge.causalGround, setStatus, refresh: () => load("shared-ground") },
    );
  },
  "sel4-edge": async () => {
    renderWorkbenchSel4EdgePanel(panelMap["sel4-edge"], await bridge.sel4Edge.getSnapshot(), {
      sel4Edge: bridge.sel4Edge,
      setStatus,
      refresh: () => load("sel4-edge"),
    });
  },
  "omni-shadow": async () => {
    renderWorkbenchOmniShadowPanel(
      panelMap["omni-shadow"],
      await bridge.omniShadow.getSnapshot(),
      { omniShadow: bridge.omniShadow, setStatus, refresh: () => load("omni-shadow") },
    );
  },
  "room-twin": async () => {
    renderWorkbenchRoomTwinPanel(
      panelMap["room-twin"],
      await bridge.roomTwin.getSnapshot(),
      roomTwinUiState,
      { roomTwin: bridge.roomTwin, setStatus, refresh: () => load("room-twin") },
    );
  },
  "robotics-safety": async () => {
    renderWorkbenchRoboticsSafetyPanel(
      panelMap["robotics-safety"],
      await bridge.roboticsSafety.getSnapshot(),
      {
        roboticsSafety: bridge.roboticsSafety,
        setStatus,
        refresh: () => load("robotics-safety"),
      },
    );
  },
};

async function loadProjectGraph(projectId?: string): Promise<void> {
  renderWorkbenchProjectTimelineGraphPanel(
    panelMap["project-graph"],
    await bridge.projectGraph.getSnapshot(projectId),
    projectGraphUiState,
    {
      projectGraph: bridge.projectGraph,
      setStatus,
      refresh: (nextPid?: string) => loadProjectGraph(nextPid),
    },
  );
}

/** The pages that were drawn once: a later read that fails leaves what they show. */
const loaded = new Set<WorkbenchTab>();
/** The everyday pages are read each time he comes to them; a Lab tool keeps what he did there. */
const LAB = new Set(WORKBENCH_TABS.filter((tab) => tab.lab).map((tab) => tab.id));

async function load(tab: WorkbenchTab): Promise<void> {
  const host = panelMap[tab];
  const first = !loaded.has(tab);
  // Most pages are there at once: only one that takes its time says that it is coming.
  const slow = first
    ? setTimeout(() => {
        if (!loaded.has(tab) && host.childElementCount === 0) host.replaceChildren(loadingState());
      }, 250)
    : undefined;
  try {
    await loaders[tab]();
    loaded.add(tab);
  } catch (error) {
    if (first && !loaded.has(tab)) {
      host.replaceChildren(
        problemState(
          "This page can't be shown right now",
          "Nothing is lost. Try again. If it stays like this, close Astra and open her again.",
          () => load(tab),
          sentence(error),
        ),
      );
    } else {
      setStatus("What you see may be out of date. The arrow at the top right reads it again.");
    }
  } finally {
    clearTimeout(slow);
  }
}

function selectTab(next: WorkbenchTab): void {
  activeTab = next;
  const meta = WORKBENCH_TABS.find((tab) => tab.id === next);
  const lab = meta?.lab === true;
  titleEl.textContent = meta?.name ?? "Workbench";
  subtitleEl.textContent = meta?.about ?? "";
  expertEl.hidden = !lab;
  expertEl.textContent = lab ? `Lab: ${meta?.title ?? ""}` : "";
  newTaskBtn.hidden = next !== "missions";
  if (lab) labEl.open = true;
  for (const btn of navButtons) {
    const match = btn.dataset.tab === next;
    btn.classList.toggle("active", match);
    btn.setAttribute("aria-selected", String(match));
    if (match) moveStop(btn);
  }
  for (const key of Object.keys(panelMap) as WorkbenchTab[]) panelMap[key].hidden = key !== next;
  avatarPanel?.setActive(next === "avatar");
  if (mainEl) mainEl.scrollTop = 0;
  if (next === "missions") showOpenQuestion(panelMap.missions);
}

/** One Tab stop per list of pages; the arrow keys go from one to the next. */
function moveStop(to: HTMLButtonElement): void {
  const group = to.closest('[role="tablist"]');
  for (const btn of navButtons) {
    if (btn.closest('[role="tablist"]') === group) btn.tabIndex = btn === to ? 0 : -1;
  }
}

for (const btn of navButtons) {
  btn.addEventListener("click", () => {
    const tab = (btn.dataset.tab as WorkbenchTab) || "missions";
    if (tab !== activeTab) setStatus("");
    selectTab(tab);
    if (!loaded.has(tab) || !LAB.has(tab)) void load(tab);
  });
  btn.addEventListener("keydown", (event) => {
    const group = navButtons.filter(
      (other) => other.closest('[role="tablist"]') === btn.closest('[role="tablist"]'),
    );
    const at = group.indexOf(btn);
    const to =
      event.key === "ArrowDown"
        ? group[(at + 1) % group.length]
        : event.key === "ArrowUp"
          ? group[(at - 1 + group.length) % group.length]
          : event.key === "Home"
            ? group[0]
            : event.key === "End"
              ? group.at(-1)
              : undefined;
    if (!to) return;
    event.preventDefault();
    moveStop(to);
    to.focus();
  });
}

bridge.onSelectTab((tab, opening) => {
  // He chose a page while the window was still loading: it stays.
  if (opening && activeTab !== FIRST_TAB) return;
  selectTab(tab);
  void refresh();
});

/** These pages read her tasks and questions themselves; on the others only the count needs them. */
const READS_WORK: ReadonlySet<WorkbenchTab> = new Set(["missions", "memory", "policy"]);
const readCount = (): Promise<void> =>
  READS_WORK.has(activeTab)
    ? Promise.resolve()
    : readWork().catch((error: unknown) => setStatus(sentence(error)));

/** Reads the page he is on again, and how many questions wait. */
async function refresh(): Promise<void> {
  refreshBtn.disabled = true;
  try {
    await Promise.all([load(activeTab), readCount()]);
  } finally {
    refreshBtn.disabled = false;
    afterRepairRead();
  }
}

refreshBtn.addEventListener("click", () => {
  setStatus("");
  void refresh();
});
onPress(requireEl<HTMLButtonElement>("wb-away-again"), refresh);
newTaskBtn.addEventListener("click", () => openNewTask(panelMap.missions));

// A task moved on, a question came, a reminder was said: read a few times a second at most,
// however fast it goes.
const WORK_READ_EVERY_MS = 400;
let workRead: number | undefined;
function workMayHaveChanged(): void {
  if (workRead !== undefined || document.hidden) return;
  workRead = window.setTimeout(() => {
    workRead = undefined;
    const lists = activeTab === "policy" || unanswered.has("lists");
    Promise.all([readWork(), ...(lists ? [readAutomations()] : [])])
      .then(() => {
        if (LAB.has(activeTab)) return;
        // The first read of this page did not get through: now it may.
        if (!loaded.has(activeTab)) return load(activeTab);
        if (activeTab === "policy") drawAutomationLists();
        if (activeTab === "missions") drawTasks();
        if (activeTab === "memory") drawMemory();
        if (activeTab === "xray") return activity?.renew();
      })
      // The next change, or his next look, reads it again; so does the clock while she is away.
      .catch(() => sayAway("work", unanswered.has("work")));
  }, WORK_READ_EVERY_MS);
}
bridge.onWorkChanged(workMayHaveChanged);
// What changed while the window was hidden, and the times that say "today".
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (!LAB.has(activeTab)) void load(activeTab);
  void readCount();
});

selectTab(activeTab);
void refresh();
