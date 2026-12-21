import "./style.css";
import type { WorkspaceFrame, WorkspaceInputEvent } from "../../../core/isolatedWorkspace.ts";
import type { MissionControlM4Snapshot } from "../../../main/missionControlIpc.ts";
import type {
  AvatarStudioSnapshot,
  PolicyComposerSnapshot,
  TurnXraySnapshot,
} from "../../../shared/studioTools.ts";
import { BRAIN_RETRY_WAITING, CODE_FIX_NOT_SENT } from "../../../shared/repairEvents.ts";
import type { Wave2Snapshot } from "../../../shared/wave2Control.ts";
import type { WebMcpInspectorSnapshot } from "../../../shared/v61IfcWebMcpIpc.ts";
import type { ProjectGraphWorkbenchSnapshot } from "../../../shared/v64ProjectGraphIpc.ts";
import type { A2aFleetSnapshot } from "../../../shared/v64A2aFleetIpc.ts";
import type { ToolCatalogSnapshotView } from "../../../shared/v70ToolCatalogIpc.ts";
import type { SubWorkerCowSnapshot } from "../../../shared/v72SubWorkerCowIpc.ts";
import type { ComputerUseSnapshotView } from "../../../shared/v72ComputerUseIpc.ts";
import type { VisionVpiSnapshotView } from "../../../shared/v73VisionVpiIpc.ts";
import type { HardwareAuthSdJwtSnapshotView } from "../../../shared/v80HardwareAuthSdJwtIpc.ts";
import type { HomeClusterSnapshotView } from "../../../shared/v82HomeClusterIpc.ts";
import type { DurableHtnSnapshotView } from "../../../shared/v83DurableHtnIpc.ts";
import type { WhiteBoxProbeSnapshotView } from "../../../shared/v90WhiteBoxProbesIpc.ts";
import type { VHarnessSnapshotView } from "../../../shared/v90VharnessIpc.ts";
import type { ProjectLoraDgmSnapshotView } from "../../../shared/v91ProjectLoraDgmIpc.ts";
import type { CausalGroundSnapshotView } from "../../../shared/v91CausalGroundIpc.ts";
import type { Sel4EdgeSnapshotView } from "../../../shared/v92Sel4EdgeIpc.ts";
import type { OmniShadowSnapshotView } from "../../../shared/v92OmniShadowIpc.ts";
import type { RoomTwinSnapshotView } from "../../../shared/v93RoomTwinIpc.ts";
import type { RoboticsSafetySnapshotView } from "../../../shared/v93RoboticsCbfIpc.ts";
import { WORKBENCH_TABS, type WorkbenchBridge, type WorkbenchTab } from "../../../shared/workbench.ts";
import { renderMemoryPanel } from "../mission-control/memory.ts";
import { extractWorkflowDiffText, renderMissionsPanel } from "../mission-control/missions.ts";
import { renderRepairLog, type RepairLogActions } from "../mission-control/repairs.ts";
import { renderWorkbenchAudioPanel } from "./audioCalibration.ts";
import { createWorkbenchAvatarPanel } from "./avatarStudio.ts";
import { renderWorkbenchBrowserToolsPanel } from "./browserTools.ts";
import { renderWorkbenchComputerUsePanel } from "./computerUsePanel.ts";
import {
  renderWorkbenchCredentialDisclosurePanel,
  type CredentialDisclosureUiState,
} from "./credentialDisclosurePanel.ts";
import { renderWorkbenchFleetDagPanel } from "./fleetDagPanel.ts";
import { renderWorkbenchHomeClusterPanel, type HomeClusterUiState } from "./homeClusterPanel.ts";
import { renderWorkbenchPolicyPanel } from "./policyComposer.ts";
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
const refreshBtn = requireEl<HTMLButtonElement>("wb-refresh");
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

let activeTab: WorkbenchTab = "missions";
let lastMc: MissionControlM4Snapshot | null = null;
let lastPolicy: PolicyComposerSnapshot | null = null;
let lastXray: TurnXraySnapshot | null = null;
let lastAvatar: AvatarStudioSnapshot | null = null;
let lastWave2: Wave2Snapshot | null = null;
let lastWebMcp: WebMcpInspectorSnapshot | null = null;
let lastProjectGraph: ProjectGraphWorkbenchSnapshot | null = null;
let lastA2aFleet: A2aFleetSnapshot | null = null;
let lastToolCatalog: ToolCatalogSnapshotView | null = null;
let lastSubWorkerCow: SubWorkerCowSnapshot | null = null;
let lastComputerUse: ComputerUseSnapshotView | null = null;
let lastVisionVpi: VisionVpiSnapshotView | null = null;
let lastCredentials: HardwareAuthSdJwtSnapshotView | null = null;
let lastHomeCluster: HomeClusterSnapshotView | null = null;
let lastDurableHtn: DurableHtnSnapshotView | null = null;
let lastWhiteBoxProbes: WhiteBoxProbeSnapshotView | null = null;
let lastVHarness: VHarnessSnapshotView | null = null;
let lastProjectLoraDgm: ProjectLoraDgmSnapshotView | null = null;
let lastCausalGround: CausalGroundSnapshotView | null = null;
let lastSel4Edge: Sel4EdgeSnapshotView | null = null;
let lastOmniShadow: OmniShadowSnapshotView | null = null;
let lastRoomTwin: RoomTwinSnapshotView | null = null;
const roomTwinUiState: RoomTwinPanelUiState = {
  recallQueryDraft: "",
  lastRecallMessage: null,
};
let lastRoboticsSafety: RoboticsSafetySnapshotView | null = null;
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
};

const setStatus = (msg: string): void => {
  statusEl.textContent = msg;
};

const avatarPanel = createWorkbenchAvatarPanel(
  panelMap.avatar,
  window.workbench.studioTools,
  setStatus,
);

function selectTab(next: WorkbenchTab): void {
  activeTab = next;
  const meta = WORKBENCH_TABS.find((t) => t.id === next);
  titleEl.textContent = meta?.label ?? "Workbench";
  for (const btn of navButtons) {
    const match = btn.dataset.tab === next;
    btn.classList.toggle("active", match);
    btn.setAttribute("aria-selected", String(match));
  }
  (Object.keys(panelMap) as WorkbenchTab[]).forEach((key) => {
    panelMap[key].hidden = key !== next;
  });
  avatarPanel.setActive(next === "avatar");
  if (next === "browser" && !lastWebMcp) {
    void refreshWebMcpOnly();
  }
  if (next === "project-graph" && !lastProjectGraph) {
    void refreshProjectGraphOnly();
  }
  if (next === "fleet" && !lastA2aFleet) {
    void refreshA2aFleetOnly();
  }
  if (next === "tool-catalog" && !lastToolCatalog) {
    void refreshToolCatalogOnly();
  }
  if (next === "subworkers" && !lastSubWorkerCow) {
    void refreshSubWorkerCowOnly();
  }
  if (next === "computer-use" && !lastComputerUse) {
    void refreshComputerUseOnly();
  }
  if (next === "vision-vpi" && !lastVisionVpi) {
    void refreshVisionVpiOnly();
  }
  if (next === "credentials" && !lastCredentials) {
    void refreshCredentialsOnly();
  }
  if (next === "home-cluster" && !lastHomeCluster) {
    void refreshHomeClusterOnly();
  }
  if (next === "xray" && !lastWhiteBoxProbes) {
    void refreshWhiteBoxProbesOnly();
  }
  if (next === "vharness" && !lastVHarness) {
    void refreshVHarnessOnly();
  }
  if (next === "skill-evolution-dgm" && !lastProjectLoraDgm) {
    void refreshProjectLoraDgmOnly();
  }
  if (next === "shared-ground" && !lastCausalGround) {
    void refreshSharedGroundOnly();
  }
  if (next === "sel4-edge" && !lastSel4Edge) {
    void refreshSel4EdgeOnly();
  }
  if (next === "omni-shadow" && !lastOmniShadow) {
    void refreshOmniShadowOnly();
  }
  if (next === "room-twin" && !lastRoomTwin) {
    void refreshRoomTwinOnly();
  }
  if (next === "robotics-safety" && !lastRoboticsSafety) {
    void refreshRoboticsSafetyOnly();
  }
}

async function refreshWhiteBoxProbesOnly(): Promise<void> {
  try {
    lastWhiteBoxProbes = await window.workbench.whiteBoxProbes.getSnapshot();
    renderWorkbenchTurnXrayProbePanel(panelMap.xray, lastWhiteBoxProbes, {
      whiteBoxProbes: window.workbench.whiteBoxProbes,
      setStatus,
      refresh: async () => {
        await refreshWhiteBoxProbesOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshProjectGraphOnly(projectId?: string): Promise<void> {
  try {
    lastProjectGraph = await window.workbench.projectGraph.getSnapshot(projectId);
    renderWorkbenchProjectTimelineGraphPanel(
      panelMap["project-graph"],
      lastProjectGraph,
      projectGraphUiState,
      {
        projectGraph: window.workbench.projectGraph,
        setStatus,
        refresh: async (nextPid?: string) => {
          await refreshProjectGraphOnly(nextPid);
        },
      },
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshWebMcpOnly(): Promise<void> {
  try {
    lastWebMcp = await window.workbench.webMcp.getStatus();
    renderWorkbenchBrowserToolsPanel(panelMap.browser, lastWebMcp, {
      webMcp: window.workbench.webMcp,
      setStatus,
      refresh: async () => {
        await refreshWebMcpOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshA2aFleetOnly(): Promise<void> {
  try {
    lastA2aFleet = await window.workbench.a2aFleet.getStatus();
    renderWorkbenchFleetDagPanel(panelMap.fleet, lastA2aFleet, {
      a2aFleet: window.workbench.a2aFleet,
      setStatus,
      refresh: async () => {
        await refreshA2aFleetOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshToolCatalogOnly(): Promise<void> {
  try {
    lastToolCatalog = await window.workbench.toolCatalog.getSnapshot();
    renderWorkbenchToolCatalogPanel(
      panelMap["tool-catalog"],
      lastToolCatalog,
      toolCatalogUiState,
      {
        toolCatalog: window.workbench.toolCatalog,
        setStatus,
        refresh: async () => {
          await refreshToolCatalogOnly();
        },
      },
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshSubWorkerCowOnly(): Promise<void> {
  try {
    lastSubWorkerCow = await window.workbench.subWorkerCow.getSnapshot();
    renderWorkbenchSubWorkerCowDiffPanel(
      panelMap.subworkers,
      lastSubWorkerCow,
      subWorkerCowUiState,
      {
        subWorkerCow: window.workbench.subWorkerCow,
        setStatus,
        refresh: async () => {
          await refreshSubWorkerCowOnly();
        },
      },
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshComputerUseOnly(): Promise<void> {
  try {
    lastComputerUse = await window.workbench.computerUse.getSnapshot();
    renderWorkbenchComputerUsePanel(panelMap["computer-use"], lastComputerUse, {
      computerUse: window.workbench.computerUse,
      setStatus,
      refresh: async () => {
        await refreshComputerUseOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshVisionVpiOnly(): Promise<void> {
  try {
    lastVisionVpi = await window.workbench.visionVpi.getSnapshot();
    renderWorkbenchVisionScopeTaintPanel(panelMap["vision-vpi"], lastVisionVpi, {
      visionVpi: window.workbench.visionVpi,
      setStatus,
      refresh: async () => {
        await refreshVisionVpiOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshCredentialsOnly(): Promise<void> {
  try {
    lastCredentials = await window.workbench.credentials.getSnapshot();
    renderWorkbenchCredentialDisclosurePanel(
      panelMap.credentials,
      lastCredentials,
      credentialDisclosureUiState,
      {
        credentials: window.workbench.credentials,
        setStatus,
        refresh: async () => {
          await refreshCredentialsOnly();
        },
      },
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshHomeClusterOnly(): Promise<void> {
  try {
    lastHomeCluster = await window.workbench.homeCluster.getSnapshot();
    renderWorkbenchHomeClusterPanel(panelMap["home-cluster"], lastHomeCluster, homeClusterUiState, {
      homeCluster: window.workbench.homeCluster,
      setStatus,
      refresh: async () => {
        await refreshHomeClusterOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshVHarnessOnly(): Promise<void> {
  try {
    lastVHarness = await window.workbench.vharness.getSnapshot();
    renderWorkbenchVHarnessAuditPanel(panelMap.vharness, lastVHarness, {
      vharness: window.workbench.vharness,
      setStatus,
      refresh: async () => {
        await refreshVHarnessOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshProjectLoraDgmOnly(): Promise<void> {
  try {
    lastProjectLoraDgm = await window.workbench.projectLoraDgm.getSnapshot();
    renderWorkbenchSkillEvolutionDgmPanel(panelMap["skill-evolution-dgm"], lastProjectLoraDgm, {
      projectLoraDgm: window.workbench.projectLoraDgm,
      setStatus,
      refresh: async () => {
        await refreshProjectLoraDgmOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshSharedGroundOnly(): Promise<void> {
  try {
    lastCausalGround = await window.workbench.causalGround.getSnapshot();
    renderWorkbenchSharedGroundPanel(
      panelMap["shared-ground"],
      lastCausalGround,
      sharedGroundUiState,
      {
        causalGround: window.workbench.causalGround,
        setStatus,
        refresh: async () => {
          await refreshSharedGroundOnly();
        },
      },
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshSel4EdgeOnly(): Promise<void> {
  try {
    lastSel4Edge = await window.workbench.sel4Edge.getSnapshot();
    renderWorkbenchSel4EdgePanel(panelMap["sel4-edge"], lastSel4Edge, {
      sel4Edge: window.workbench.sel4Edge,
      setStatus,
      refresh: async () => {
        await refreshSel4EdgeOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshOmniShadowOnly(): Promise<void> {
  try {
    lastOmniShadow = await window.workbench.omniShadow.getSnapshot();
    renderWorkbenchOmniShadowPanel(panelMap["omni-shadow"], lastOmniShadow, {
      omniShadow: window.workbench.omniShadow,
      setStatus,
      refresh: async () => {
        await refreshOmniShadowOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshRoomTwinOnly(): Promise<void> {
  try {
    lastRoomTwin = await window.workbench.roomTwin.getSnapshot();
    renderWorkbenchRoomTwinPanel(panelMap["room-twin"], lastRoomTwin, roomTwinUiState, {
      roomTwin: window.workbench.roomTwin,
      setStatus,
      refresh: async () => {
        await refreshRoomTwinOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

async function refreshRoboticsSafetyOnly(): Promise<void> {
  try {
    lastRoboticsSafety = await window.workbench.roboticsSafety.getSnapshot();
    renderWorkbenchRoboticsSafetyPanel(panelMap["robotics-safety"], lastRoboticsSafety, {
      roboticsSafety: window.workbench.roboticsSafety,
      setStatus,
      refresh: async () => {
        await refreshRoboticsSafetyOnly();
      },
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
}

for (const btn of navButtons) {
  btn.addEventListener("click", () => {
    const tab = (btn.dataset.tab as WorkbenchTab) || "missions";
    selectTab(tab);
  });
}

window.workbench.onSelectTab((tab) => {
  selectTab(tab);
  void refresh();
});

// Her repair log changed: only its card is drawn again, so nothing he is doing elsewhere on the
// page is reset. A change during a read is read once more after it.
let repairsHost: HTMLElement | null = null;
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

async function refreshRepairLog(): Promise<void> {
  if (readingRepairs || refreshBtn.disabled) {
    repairsChanged = true;
    return;
  }
  readingRepairs = true;
  try {
    const mc = await window.workbench.missionControl.getSnapshot();
    const { repairs } = mc as MissionControlM4Snapshot;
    if (lastMc) lastMc = { ...lastMc, repairs };
    if (repairsHost) renderRepairLog(repairsHost, repairs, repairActions);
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

function renderAll(): void {
  if (!lastMc || !lastPolicy || !lastXray || !lastAvatar || !lastWave2) return;

  subtitleEl.textContent =
    `${lastMc.missions.length} board mission(s) · ${lastMc.memories.length} memories · ` +
    `${lastXray.turns.length} turns · ${lastMc.standingOrders.length} orders · ` +
    `${lastWave2.vaultRoots.length} vault(s) · ${lastWave2.lanPeers.length} peer(s)`;

  renderMissionsPanel(
    panelMap.missions,
    lastMc.missions,
    async (id, action) => {
      try {
        const res = await window.workbench.missionControl.actMission(id, action);
        setStatus(res.message);
        if (String(action) === "workflow:export" && res.ok && typeof res.result === "string") {
          try {
            const blob = new Blob([res.result], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `workflow-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.bundle.json`;
            a.click();
            URL.revokeObjectURL(url);
            setStatus(`${res.message} (downloaded bundle JSON)`);
          } catch {
            if (typeof navigator.clipboard?.writeText === "function") {
              try {
                await navigator.clipboard.writeText(res.result);
                setStatus(`${res.message} (copied bundle JSON)`);
              } catch {
                setStatus(`${res.message} (download and clipboard copy failed)`);
              }
            } else {
              setStatus(`${res.message} (download failed; clipboard unavailable)`);
            }
          }
        }
        await refresh();
        if (res.ok && (action === "approve" || action === "resume")) {
          setTimeout(() => {
            if (!refreshBtn.disabled) void refresh();
          }, 450);
        }
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    {
      missionInbox: lastMc.missionInbox,
      agentQueue: lastMc.agentQueue,
      workspaces: lastMc.workspaces,
      workflows: lastMc.workflows,
      onError: setStatus,
      onDiffWorkflow: async (id, fromVersion, toVersion) => {
        const res = await window.workbench.missionControl.actMission(
          id,
          `workflow:diff:${fromVersion}:${toVersion}` as Parameters<
            typeof window.workbench.missionControl.actMission
          >[1],
        );
        if (!res.ok) {
          setStatus(res.message || "Could not diff workflow versions.");
          return "";
        }
        return extractWorkflowDiffText(res.result);
      },
      onCaptureWorkspaceFrame: async (id) => {
        const mcApi = window.workbench.missionControl as unknown as {
          captureWorkspaceFrame?: (
            wsId: string,
          ) => Promise<{ ok: boolean; frame?: WorkspaceFrame; message?: string }>;
        };
        if (!mcApi.captureWorkspaceFrame) return null;
        const res = await mcApi.captureWorkspaceFrame(id);
        if (!res.ok) {
          setStatus(res.message ?? "Could not capture workspace frame.");
          return null;
        }
        return res.frame ?? null;
      },
      onSendWorkspaceInput: async (id, event) => {
        const mcApi = window.workbench.missionControl as unknown as {
          sendWorkspaceInput?: (
            wsId: string,
            input: WorkspaceInputEvent,
          ) => Promise<{ ok: boolean; message: string }>;
        };
        if (!mcApi.sendWorkspaceInput) {
          setStatus("Workspace input bridge unavailable.");
          return;
        }
        const res = await mcApi.sendWorkspaceInput(id, event);
        if (!res.ok) {
          setStatus(res.message || "Could not forward workspace input.");
        }
      },
      durableHtn: lastDurableHtn,
      durableHtnActions: {
        bridge: window.workbench.durableHtn,
        setStatus,
        refresh: async () => {
          lastDurableHtn = await window.workbench.durableHtn.getSnapshot();
          renderAll();
        },
      },
    },
  );
  repairsHost = document.createElement("div");
  panelMap.missions.appendChild(repairsHost);
  renderRepairLog(repairsHost, lastMc.repairs, repairActions);

  renderMemoryPanel(panelMap.memory, lastMc.memories, lastMc.episodes, lastMc.thresholds, {
    onUpsertMemory: async (input) => {
      try {
        const res = await window.workbench.missionControl.upsertMemory(input);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    onPinMemory: async (id, pinned) => {
      try {
        const res = await window.workbench.missionControl.pinMemory(id, pinned);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    onDeleteMemory: async (id) => {
      try {
        const res = await window.workbench.missionControl.deleteMemory(id);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    onDeleteEpisode: async (id) => {
      try {
        const res = await window.workbench.missionControl.deleteEpisode(id);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
  });

  renderWorkbenchPolicyPanel(panelMap.policy, lastPolicy, lastMc, {
    studio: window.workbench.studioTools,
    setStatus,
    refresh,
    onVerifyPolicies: async () => {
      const graph = await window.workbench.missionControl.verifyPolicies();
      setStatus(
        graph.ok ? "Policy check clean." : `${graph.counts.critical} critical policy finding(s).`,
      );
      if (lastMc) {
        lastMc = { ...lastMc, policyGraph: graph };
        renderAll();
      }
      return graph;
    },
    onCancelOrder: async (id) => {
      try {
        const res = await window.workbench.missionControl.cancelStandingOrder(id);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    onSkillAction: async (id, action) => {
      try {
        const res = await window.workbench.missionControl.setSkillStatus(id, action);
        setStatus(res.message);
        await refresh();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      }
    },
    onRunReplay: (bundlePath) => window.workbench.missionControl.inspectReplay(bundlePath),
  });

  renderWorkbenchXrayPanel(panelMap.xray, lastXray, xrayState, {
    studio: window.workbench.studioTools,
    setStatus,
    refresh,
  });
  if (lastWhiteBoxProbes) {
    renderWorkbenchTurnXrayProbePanel(panelMap.xray, lastWhiteBoxProbes, {
      whiteBoxProbes: window.workbench.whiteBoxProbes,
      setStatus,
      refresh: async () => {
        await refreshWhiteBoxProbesOnly();
      },
    });
  }

  avatarPanel.update(lastAvatar);

  renderWorkbenchWave2Panel(panelMap.extensions, lastWave2, {
    wave2: window.workbench.wave2,
    setStatus,
    refresh,
  });

  if (lastWebMcp) {
    renderWorkbenchBrowserToolsPanel(panelMap.browser, lastWebMcp, {
      webMcp: window.workbench.webMcp,
      setStatus,
      refresh,
    });
  }
  if (lastProjectGraph) {
    renderWorkbenchProjectTimelineGraphPanel(
      panelMap["project-graph"],
      lastProjectGraph,
      projectGraphUiState,
      {
        projectGraph: window.workbench.projectGraph,
        setStatus,
        refresh: async (nextPid?: string) => {
          await refreshProjectGraphOnly(nextPid);
        },
      },
    );
  }
  if (lastA2aFleet) {
    renderWorkbenchFleetDagPanel(panelMap.fleet, lastA2aFleet, {
      a2aFleet: window.workbench.a2aFleet,
      setStatus,
      refresh,
    });
  }
  if (lastToolCatalog) {
    renderWorkbenchToolCatalogPanel(
      panelMap["tool-catalog"],
      lastToolCatalog,
      toolCatalogUiState,
      {
        toolCatalog: window.workbench.toolCatalog,
        setStatus,
        refresh: async () => {
          await refreshToolCatalogOnly();
        },
      },
    );
  }
  if (lastSubWorkerCow) {
    renderWorkbenchSubWorkerCowDiffPanel(
      panelMap.subworkers,
      lastSubWorkerCow,
      subWorkerCowUiState,
      {
        subWorkerCow: window.workbench.subWorkerCow,
        setStatus,
        refresh: async () => {
          await refreshSubWorkerCowOnly();
        },
      },
    );
  }
  if (lastComputerUse) {
    renderWorkbenchComputerUsePanel(panelMap["computer-use"], lastComputerUse, {
      computerUse: window.workbench.computerUse,
      setStatus,
      refresh: async () => {
        await refreshComputerUseOnly();
      },
    });
  }
  if (lastVisionVpi) {
    renderWorkbenchVisionScopeTaintPanel(panelMap["vision-vpi"], lastVisionVpi, {
      visionVpi: window.workbench.visionVpi,
      setStatus,
      refresh: async () => {
        await refreshVisionVpiOnly();
      },
    });
  }
}

async function refresh(): Promise<void> {
  refreshBtn.disabled = true;
  try {
    const [
      mcRes,
      policyRes,
      xrayRes,
      avatarRes,
      wave2Res,
      webMcpRes,
      projectGraphRes,
      fleetRes,
      toolCatalogRes,
      subWorkerCowRes,
      computerUseRes,
      visionVpiRes,
      credentialsRes,
      durableHtnRes,
      whiteBoxProbesRes,
    ] = await Promise.allSettled([
      window.workbench.missionControl.getSnapshot(),
      window.workbench.studioTools.getPolicyComposerSnapshot(),
      window.workbench.studioTools.getTurnXraySnapshot(),
      window.workbench.studioTools.getAvatarStudioSnapshot(),
      window.workbench.wave2.getSnapshot(),
      window.workbench.webMcp.getStatus(),
      window.workbench.projectGraph.getSnapshot(projectGraphUiState.selectedProjectId || undefined),
      window.workbench.a2aFleet.getStatus(),
      window.workbench.toolCatalog.getSnapshot(),
      window.workbench.subWorkerCow.getSnapshot(),
      window.workbench.computerUse.getSnapshot(),
      window.workbench.visionVpi.getSnapshot(),
      window.workbench.credentials.getSnapshot(),
      window.workbench.durableHtn.getSnapshot(),
      window.workbench.whiteBoxProbes.getSnapshot(),
    ]);
    if (durableHtnRes.status === "fulfilled") lastDurableHtn = durableHtnRes.value;
    if (whiteBoxProbesRes.status === "fulfilled") lastWhiteBoxProbes = whiteBoxProbesRes.value;
    if (mcRes.status === "fulfilled") lastMc = mcRes.value as MissionControlM4Snapshot;
    if (policyRes.status === "fulfilled") lastPolicy = policyRes.value;
    if (xrayRes.status === "fulfilled") lastXray = xrayRes.value;
    if (avatarRes.status === "fulfilled") lastAvatar = avatarRes.value;
    if (wave2Res.status === "fulfilled") lastWave2 = wave2Res.value;
    if (webMcpRes.status === "fulfilled") {
      lastWebMcp = webMcpRes.value;
      renderWorkbenchBrowserToolsPanel(panelMap.browser, lastWebMcp, {
        webMcp: window.workbench.webMcp,
        setStatus,
        refresh: async () => {
          await refreshWebMcpOnly();
        },
      });
    }
    if (projectGraphRes.status === "fulfilled") {
      lastProjectGraph = projectGraphRes.value;
      renderWorkbenchProjectTimelineGraphPanel(
        panelMap["project-graph"],
        lastProjectGraph,
        projectGraphUiState,
        {
          projectGraph: window.workbench.projectGraph,
          setStatus,
          refresh: async (nextPid?: string) => {
            await refreshProjectGraphOnly(nextPid);
          },
        },
      );
    }
    if (fleetRes.status === "fulfilled") {
      lastA2aFleet = fleetRes.value;
      renderWorkbenchFleetDagPanel(panelMap.fleet, lastA2aFleet, {
        a2aFleet: window.workbench.a2aFleet,
        setStatus,
        refresh: async () => {
          await refreshA2aFleetOnly();
        },
      });
    }
    if (toolCatalogRes.status === "fulfilled") {
      lastToolCatalog = toolCatalogRes.value;
      renderWorkbenchToolCatalogPanel(
        panelMap["tool-catalog"],
        lastToolCatalog,
        toolCatalogUiState,
        {
          toolCatalog: window.workbench.toolCatalog,
          setStatus,
          refresh: async () => {
            await refreshToolCatalogOnly();
          },
        },
      );
    }
    if (subWorkerCowRes.status === "fulfilled") {
      lastSubWorkerCow = subWorkerCowRes.value;
      renderWorkbenchSubWorkerCowDiffPanel(
        panelMap.subworkers,
        lastSubWorkerCow,
        subWorkerCowUiState,
        {
          subWorkerCow: window.workbench.subWorkerCow,
          setStatus,
          refresh: async () => {
            await refreshSubWorkerCowOnly();
          },
        },
      );
    }
    if (computerUseRes.status === "fulfilled") {
      lastComputerUse = computerUseRes.value;
      renderWorkbenchComputerUsePanel(panelMap["computer-use"], lastComputerUse, {
        computerUse: window.workbench.computerUse,
        setStatus,
        refresh: async () => {
          await refreshComputerUseOnly();
        },
      });
    }
    if (visionVpiRes.status === "fulfilled") {
      lastVisionVpi = visionVpiRes.value;
      renderWorkbenchVisionScopeTaintPanel(panelMap["vision-vpi"], lastVisionVpi, {
        visionVpi: window.workbench.visionVpi,
        setStatus,
        refresh: async () => {
          await refreshVisionVpiOnly();
        },
      });
    }
    if (credentialsRes.status === "fulfilled") {
      lastCredentials = credentialsRes.value;
      renderWorkbenchCredentialDisclosurePanel(
        panelMap.credentials,
        lastCredentials,
        credentialDisclosureUiState,
        {
          credentials: window.workbench.credentials,
          setStatus,
          refresh: async () => {
            await refreshCredentialsOnly();
          },
        },
      );
    }
    if (lastHomeCluster || activeTab === "home-cluster") {
      await refreshHomeClusterOnly();
    }
    if (lastVHarness || activeTab === "vharness") {
      await refreshVHarnessOnly();
    }
    if (lastProjectLoraDgm || activeTab === "skill-evolution-dgm") {
      await refreshProjectLoraDgmOnly();
    }
    if (lastCausalGround || activeTab === "shared-ground") {
      await refreshSharedGroundOnly();
    }
    if (lastSel4Edge || activeTab === "sel4-edge") {
      await refreshSel4EdgeOnly();
    }
    if (lastOmniShadow || activeTab === "omni-shadow") {
      await refreshOmniShadowOnly();
    }
    if (lastRoomTwin || activeTab === "room-twin") {
      await refreshRoomTwinOnly();
    }
    if (lastRoboticsSafety || activeTab === "robotics-safety") {
      await refreshRoboticsSafetyOnly();
    }
    renderAll();
    const firstErr = [
      mcRes,
      policyRes,
      xrayRes,
      avatarRes,
      wave2Res,
      webMcpRes,
      projectGraphRes,
      fleetRes,
      toolCatalogRes,
      subWorkerCowRes,
      computerUseRes,
      visionVpiRes,
      credentialsRes,
      durableHtnRes,
      whiteBoxProbesRes,
    ].find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstErr) {
      setStatus(
        firstErr.reason instanceof Error ? firstErr.reason.message : String(firstErr.reason),
      );
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  } finally {
    refreshBtn.disabled = false;
    afterRepairRead();
  }
}

refreshBtn.addEventListener("click", () => {
  void refresh();
});

renderWorkbenchAudioPanel(panelMap.audio, window.workbench.studioTools, setStatus);

selectTab(activeTab);
void refresh();
