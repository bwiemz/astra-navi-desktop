import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import type { ActionTransactionRunner } from "../core/actionTransaction.ts";
import type { Brain } from "../core/brain.ts";
import type { ConfigStore } from "../core/config.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import type { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import type { McpHub } from "../core/mcpClient.ts";
import type { McpLockfileStore } from "../core/mcpLockfile.ts";
import type { MemoryStore } from "../core/memory.ts";
import type { ApprovalDesk } from "../core/missionApproval.ts";
import type { MissionBoard } from "../core/missionPlan.ts";
import type { PeerStateSyncEngine } from "../core/peerSync.ts";
import type { Reach } from "../core/reach.ts";
import type { Recall } from "../core/recall.ts";
import type { RepairClock } from "../core/selfRepair/clock.ts";
import type { CompiledSkillStore } from "../core/skillCompiler.ts";
import type { StandingOrders } from "../core/standingOrders.ts";
import type { MemorySyncBridge } from "../core/sync/memorySyncBridge.ts";
import type { TraceKeeper } from "../core/trace.ts";
import type { PluginTrustVerifier } from "../core/pluginSigning.ts";
import type { VaultReindexStats } from "../core/vaultRag.ts";
import type { HybridVisualGrounder } from "../core/visualGrounder.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { ProjectGraphController } from "../daemon/handlers/projectGraphHandlers.ts";
import type { A2aFleetController } from "../daemon/handlers/a2aFleetHandlers.ts";
import type { RoomProtocolsController } from "../daemon/handlers/roomProtocolsHandlers.ts";
import type { SubWorkerCowController } from "../daemon/handlers/subWorkerCowHandlers.ts";
import type { HardwareAuthConciergeController } from "../daemon/handlers/hardwareAuthConciergeHandlers.ts";
import type { HomeClusterController } from "../daemon/handlers/homeClusterHandlers.ts";
import type { DurableHtnController } from "../daemon/handlers/durableHtnHandlers.ts";
import type { VHarnessController } from "../daemon/handlers/vharnessHandlers.ts";
import type { ProjectLoraDgmController } from "../daemon/handlers/projectLoraDgmHandlers.ts";
import type { CausalGroundController } from "../daemon/handlers/causalGroundHandlers.ts";
import type { Sel4EdgeController } from "../daemon/handlers/sel4EdgeHandlers.ts";
import type { OmniShadowController } from "../daemon/handlers/omniShadowHandlers.ts";
import type { RoomTwinController } from "../daemon/handlers/roomTwinHandlers.ts";
import type { RoboticsSafetyController } from "../daemon/handlers/roboticsSafetyHandlers.ts";
import type { VisionVpiController } from "../daemon/handlers/visionVpiHandlers.ts";
import type { WhiteBoxProbeController } from "../daemon/handlers/whiteBoxProbeHandlers.ts";
import { DEFAULT_PAGE_LOOK, pageGroundColour } from "../shared/appearance.ts";
import { WORKBENCH_TABS, type WorkbenchTab } from "../shared/workbench.ts";
import { createA2aFleetIpc } from "./a2aFleetIpc.ts";
import { createComputerUseIpc } from "./computerUseIpc.ts";
import { createMissionControlIpc, type MissionControlDeps } from "./missionControlIpc.ts";
import { createProjectGraphIpc } from "./projectGraphIpc.ts";
import { createStudioToolsIpc } from "./studioToolsIpc.ts";
import { createSubWorkerCowIpc } from "./subWorkerCowIpc.ts";
import { createToolCatalogIpc } from "./toolCatalogIpc.ts";
import { createHardwareAuthConciergeIpc } from "./hardwareAuthConciergeIpc.ts";
import { createHomeClusterIpc } from "./homeClusterIpc.ts";
import { createEverydayIpc, type EverydayIpcDeps } from "./everydayIpc.ts";
import { createDurableHtnIpc } from "./durableHtnIpc.ts";
import { createVHarnessIpc } from "./vharnessIpc.ts";
import { createProjectLoraDgmIpc } from "./projectLoraDgmIpc.ts";
import { createCausalGroundIpc } from "./causalGroundIpc.ts";
import { createSel4EdgeIpc } from "./sel4EdgeIpc.ts";
import { createOmniShadowIpc } from "./omniShadowIpc.ts";
import { createRoomTwinIpc } from "./roomTwinIpc.ts";
import { createRoboticsSafetyIpc } from "./roboticsSafetyIpc.ts";
import type { PageLookController } from "./pageLook.ts";
import { createVisionVpiIpc } from "./visionVpiIpc.ts";
import { createWhiteBoxProbeIpc } from "./whiteBoxProbeIpc.ts";
import { createWave2Ipc } from "./wave2Ipc.ts";
import { createWebMcpIpc } from "./webMcpIpc.ts";
import { attachNavigationGuards, buildHardenedWebPreferences } from "./windowSecurity.ts";

/**
 * Single secondary Electron window (`workbench.html`) consolidating Mission Control,
 * Memory Graph, Policy Composer, Turn X-Ray, and Avatar Studio behind one Chromium
 * process and one hardened preload script.
 */

export interface WorkbenchDeps {
  appOrigin: string;
  config: ConfigStore;
  dataDir(): string;
  workspaceDir: string;
  pluginsDir?: string;
  communityKeyStore?: () => PluginTrustVerifier | null;
  /** The daemon's sealed pin file, where plugin approvals are kept. */
  pluginPins?: () => Promise<McpLockfileStore | null> | McpLockfileStore | null;
  onPluginsChanged?: () => Promise<void> | void;
  onVaultChanged?: () => Promise<void> | void;
  /** Reads the approved Vault folders again into the daemon's index (Reindex). */
  reindexVault?: () => Promise<VaultReindexStats | null>;
  encryptedStore?(): EncryptedStore | null;
  exclusionPolicy?(): ExclusionPolicy | null;
  syncEngine?(): PeerStateSyncEngine | null;
  syncBridge?(): MemorySyncBridge | null;
  ensureSync?(): { engine: PeerStateSyncEngine; bridge: MemorySyncBridge } | null;
  board(): MissionBoard | null;
  approvalDesk(): ApprovalDesk | null;
  memoryStore(): MemoryStore | null;
  episodic(): EpisodicGraph | null;
  orders(): StandingOrders | null;
  skills(): CompiledSkillStore | null;
  traces: TraceKeeper;
  recall(): Recall | null;
  brain(): Brain | null;
  mcpHub?(): McpHub | null;
  roomProtocols?(): RoomProtocolsController | null;
  projectGraph?(): ProjectGraphController | null;
  a2aFleet?(): A2aFleetController | null;
  subWorkerCow?(): SubWorkerCowController | null;
  visionVpi?(): VisionVpiController | null;
  hardwareAuthConcierge?(): HardwareAuthConciergeController | null;
  homeCluster?(): HomeClusterController | null;
  durableHtn?(): DurableHtnController | null;
  whiteBoxProbes?(): WhiteBoxProbeController | null;
  vharness?(): VHarnessController | null;
  projectLoraDgm?(): ProjectLoraDgmController | null;
  causalGround?(): CausalGroundController | null;
  sel4Edge?(): Sel4EdgeController | null;
  omniShadow?(): OmniShadowController | null;
  roomTwin?(): RoomTwinController | null;
  roboticsSafety?(): RoboticsSafetyController | null;
  visualGrounder?(): HybridVisualGrounder | null;
  actionTransactionRunner?(): ActionTransactionRunner | null;
  reach?(): Reach | null;
  isLocked?(): boolean;
  assertDataUnlocked?(actionLabel: string): void;
  attachedClient?(): AttachedDaemonClient | null;
  /** Her daemon's `repair.list` answer, for Mission Control's Repair log card. */
  repairList?(): Promise<unknown>;
  /** G23: `repair.retry` of her brain, for the Repair log card's Retry. */
  retryBrainRepair?(): Promise<unknown>;
  /** The clock the Retry's deadline runs on (tests pin it). */
  repairClock?: RepairClock;
  /** Part 3: her daemon's `repair.codeFix.*` RPCs, for the Repair log card's code fixes. */
  codeFixCall?: MissionControlDeps["codeFixCall"];
  /** Her daemon's RPCs for reminders, watches, activity and answers to a task's question. */
  everydayCall?: EverydayIpcDeps["everydayCall"];
  /** True while her daemon runs inside the app: the card offers Restart now only then. */
  daemonEmbedded?(): boolean;
  /** Appearance and text size of the app's pages. */
  pageLook?: PageLookController;
  /** Quits the app cleanly and starts it again (the card's Restart now, once her code built). */
  relaunchApp?(): void;
}

export interface WorkbenchController {
  window(): BrowserWindow | null;
  open(tab?: WorkbenchTab): void;
  registerIpc(): void;
  fromWorkbenchWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
  activeTab(): WorkbenchTab;
  /** Tells the open page her repair log changed, so its Repair log card reads it again. */
  repairsChanged(): void;
  /** Tells the open page that a task or a question changed, so it reads them again. */
  workChanged(): void;
}

const VALID_TABS = new Set<string>(WORKBENCH_TABS.map((t) => t.id));

function normalizeTab(tab: WorkbenchTab | undefined): WorkbenchTab {
  return tab && VALID_TABS.has(tab) ? tab : "missions";
}

export function createWorkbenchController(deps: WorkbenchDeps): WorkbenchController {
  let wbWindow: BrowserWindow | null = null;
  let currentTab: WorkbenchTab = "missions";
  let pageReady = false;
  let ipcRegistered = false;

  function fromWorkbenchWindow(
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ): boolean {
    return (
      wbWindow !== null &&
      !wbWindow.isDestroyed() &&
      event.sender === wbWindow.webContents
    );
  }

  const mcIpc = createMissionControlIpc({
    ...deps,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const studioIpc = createStudioToolsIpc({
    appOrigin: deps.appOrigin,
    config: deps.config,
    memoryStore: deps.memoryStore,
    orders: deps.orders,
    skills: deps.skills,
    traces: deps.traces,
    onPluginsChanged: deps.onPluginsChanged,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const wave2Ipc = createWave2Ipc({
    config: deps.config,
    workspaceDir: deps.workspaceDir,
    dataDir: deps.dataDir(),
    pluginsDir: deps.pluginsDir,
    communityKeyStore: deps.communityKeyStore,
    encryptedStore: deps.encryptedStore,
    memoryStore: deps.memoryStore,
    episodicGraph: deps.episodic,
    exclusionPolicy: deps.exclusionPolicy,
    syncEngine: deps.syncEngine,
    syncBridge: deps.syncBridge,
    ensureSync: deps.ensureSync,
    pluginPins: deps.pluginPins,
    onPluginsChanged: deps.onPluginsChanged,
    onVaultChanged: deps.onVaultChanged,
    reindexVault: deps.reindexVault,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const webMcpIpc = createWebMcpIpc({
    config: deps.config,
    roomProtocols: deps.roomProtocols,
    attachedClient: deps.attachedClient,
    exclusionPolicy: deps.exclusionPolicy,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const projectGraphIpc = createProjectGraphIpc({
    config: deps.config,
    workspaceDir: deps.workspaceDir,
    encryptedStore: deps.encryptedStore,
    projectGraph: deps.projectGraph,
    attachedClient: deps.attachedClient,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const a2aFleetIpc = createA2aFleetIpc({
    config: deps.config,
    a2aFleet: deps.a2aFleet,
    attachedClient: deps.attachedClient,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const toolCatalogIpc = createToolCatalogIpc({
    config: deps.config,
    brain: deps.brain,
    mcpHub: deps.mcpHub,
    roomProtocols: deps.roomProtocols,
    a2aFleet: deps.a2aFleet,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const subWorkerCowIpc = createSubWorkerCowIpc({
    config: deps.config,
    subWorkerCow: deps.subWorkerCow,
    attachedClient: deps.attachedClient,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const computerUseIpc = createComputerUseIpc({
    config: deps.config,
    dataDir: deps.dataDir,
    visualGrounder: deps.visualGrounder,
    actionTransactionRunner: deps.actionTransactionRunner,
    reach: deps.reach,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const visionVpiIpc = createVisionVpiIpc({
    config: deps.config,
    visionVpi: deps.visionVpi,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const hardwareAuthConciergeIpc = createHardwareAuthConciergeIpc({
    config: deps.config,
    hardwareAuthConcierge: deps.hardwareAuthConcierge,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const homeClusterIpc = createHomeClusterIpc({
    config: deps.config,
    homeCluster: deps.homeCluster,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const durableHtnIpc = createDurableHtnIpc({
    config: deps.config,
    durableHtn: deps.durableHtn,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const whiteBoxProbeIpc = createWhiteBoxProbeIpc({
    config: deps.config,
    whiteBoxProbes: deps.whiteBoxProbes,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const vharnessIpc = createVHarnessIpc({
    vharness: deps.vharness,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const projectLoraDgmIpc = createProjectLoraDgmIpc({
    projectLoraDgm: deps.projectLoraDgm,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const causalGroundIpc = createCausalGroundIpc({
    causalGround: deps.causalGround,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const sel4EdgeIpc = createSel4EdgeIpc({
    sel4Edge: deps.sel4Edge,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const omniShadowIpc = createOmniShadowIpc({
    omniShadow: deps.omniShadow,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const roomTwinIpc = createRoomTwinIpc({
    roomTwin: deps.roomTwin,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });
  const roboticsSafetyIpc = createRoboticsSafetyIpc({
    roboticsSafety: deps.roboticsSafety,
    attachedClient: deps.attachedClient,
    isLocked: deps.isLocked,
    assertDataUnlocked: deps.assertDataUnlocked,
    isAuthorizedSender: fromWorkbenchWindow,
  });

  const everydayIpc = createEverydayIpc({
    everydayCall: deps.everydayCall,
    isAuthorizedSender: fromWorkbenchWindow,
  });

  function tell(channel: string): void {
    if (wbWindow && !wbWindow.isDestroyed() && pageReady) wbWindow.webContents.send(channel);
  }

  function sendTab(win: BrowserWindow, tab: WorkbenchTab, opening = false): void {
    win.webContents.send("workbench:select-tab", tab, opening);
  }

  function open(tab?: WorkbenchTab): void {
    currentTab = normalizeTab(tab);
    if (wbWindow && !wbWindow.isDestroyed()) {
      wbWindow.show();
      wbWindow.focus();
      if (pageReady) sendTab(wbWindow, currentTab);
      return;
    }

    pageReady = false;
    const win = new BrowserWindow({
      width: 1220,
      height: 780,
      minWidth: 820,
      minHeight: 560,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: deps.pageLook?.ground() ?? pageGroundColour(DEFAULT_PAGE_LOOK, true),
      title: "Astra Navi — Workbench",
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/workbench.cjs"),
        isPackaged: app.isPackaged,
      }),
    });
    wbWindow = win;
    win.removeMenu();
    win.once("ready-to-show", () => win.show());
    win.webContents.once("did-finish-load", () => {
      pageReady = true;
      if (!win.isDestroyed()) sendTab(win, currentTab, true);
    });
    win.on("closed", () => {
      if (wbWindow === win) {
        wbWindow = null;
        pageReady = false;
      }
    });
    attachNavigationGuards(win.webContents, { kind: "deny-all" });
    void win.loadURL(`${deps.appOrigin}/workbench.html`);
  }

  function registerIpc(): void {
    if (ipcRegistered) return;
    ipcRegistered = true;
    mcIpc.registerIpc();
    studioIpc.registerIpc();
    wave2Ipc.registerIpc();
    webMcpIpc.registerIpc();
    projectGraphIpc.registerIpc();
    a2aFleetIpc.registerIpc();
    toolCatalogIpc.registerIpc();
    subWorkerCowIpc.registerIpc();
    computerUseIpc.registerIpc();
    visionVpiIpc.registerIpc();
    hardwareAuthConciergeIpc.registerIpc();
    homeClusterIpc.registerIpc();
    durableHtnIpc.registerIpc();
    whiteBoxProbeIpc.registerIpc();
    vharnessIpc.registerIpc();
    projectLoraDgmIpc.registerIpc();
    causalGroundIpc.registerIpc();
    sel4EdgeIpc.registerIpc();
    omniShadowIpc.registerIpc();
    roomTwinIpc.registerIpc();
    roboticsSafetyIpc.registerIpc();
    everydayIpc.registerIpc();
  }

  return {
    window: () => wbWindow,
    open,
    registerIpc,
    fromWorkbenchWindow,
    activeTab: () => currentTab,
    repairsChanged: () => tell("workbench:repairs-changed"),
    workChanged: () => tell("workbench:work-changed"),
  };
}
