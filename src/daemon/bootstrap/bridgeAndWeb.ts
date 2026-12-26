import { homedir } from "node:os";
import { join } from "node:path";
import type { ActionLog } from "../../core/actionLog.ts";
import type { AntiCheatBoundaryGuard } from "../../core/antiCheatGuard.ts";
import { BackgroundBrowserHands } from "../../core/backgroundBrowserHands.ts";
import type { Brain } from "../../core/brain.ts";
import type { Config, ConfigStore } from "../../core/config.ts";
import { SemanticContextPulse } from "../../core/contextPulse.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import {
  autoStartIdeBridge,
  defaultIdeBridgeStatePath,
  type IdeBridgeRedactionConfig,
  type IdeBridgeServer,
} from "../../core/ideBridge.ts";
import type { ImportedSkillRecord } from "../../core/importedSkillRecord.ts";
import type { Initiative } from "../../core/initiative.ts";
import { searchEverywhere } from "../../core/knowledge.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import type { MemoryStore } from "../../core/memory.ts";
import {
  MemoryConnectorManager,
  ScreenTimelineConnector,
  type ConnectorKind,
  type ConnectorOptInState,
} from "../../core/memoryConnectors/index.ts";
import type { OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import { ResearchDesk, researchReport } from "../../core/research.ts";
import type { ToolSequenceGuard } from "../../core/riskRules.ts";
import type { SearchBudget } from "../../core/searchBudget.ts";
import {
  createLiveSemanticBridgeStack,
  McpSemanticBridge,
  type BrowserStepUpRequest,
  type LiveSemanticBridgeStack,
} from "../../core/semanticBridge.ts";
import { SkillMdLoader } from "../../core/skillMdLoader.ts";
import type { HerStore } from "../../core/store.ts";
import { readWebPage, type SearchResult } from "../../core/web.ts";
import { WindowsAgentPlatformController } from "../../core/windowsAgentPlatform/index.ts";
import type { DaemonIpcServer } from "../ipcServer.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";

export interface BridgeAndWebDeps {
  dataPath: string;
  workspacePath: string;
  config: ConfigStore;
  options: AstraDaemonOptions;
  uiBridge: DaemonUiBridge;
  environment: EnvironmentFacts;
  memory: MemoryStore;
  store: HerStore;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  thinker: LocalEngine;
  actions: ActionLog;
  sequenceGuard: ToolSequenceGuard;
  getSearchBudget: () => SearchBudget | null;
  getOfflineCoordinator: () => OfflineCoordinator | null;
  getInitiative: () => Initiative | null;
  getPlatformAdapter: () => PlatformAdapter | null;
  getGameWatch: () => GameWatch | null;
  getAntiCheatGuard: () => AntiCheatBoundaryGuard | null;
  getMcpHub: () => McpHub | null;
  getMemoryStore: () => MemoryStore | null;
  getImportedSkillRecord: () => ImportedSkillRecord | null;
  getOsEventBus: () => OsContextEventBus | null;
  getBrain: () => Brain | null;
  getIpcServer: () => DaemonIpcServer | null;
  getWorkspaceDir: () => string;
  herPrivateDirs: () => string[];
  connectorStatesFromConfig: (cfg: Config) => Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>>;
  persistConnectorStatesToConfig: (
    states: Record<ConnectorKind, ConnectorOptInState>,
  ) => Promise<void>;
  syncPluginsFromConfig: () => Promise<void>;
  confirmBrowserStepUp: (req: BrowserStepUpRequest) => Promise<boolean>;
}

export interface BridgeAndWebBundle {
  webSearch: (query: string, signal?: AbortSignal) => Promise<SearchResult[]>;
  webRead: (
    url: string,
    signal?: AbortSignal,
    options?: { isUrlExcluded?: (url: string) => boolean },
  ) => ReturnType<typeof readWebPage>;
  research: ResearchDesk;
  screenTimeline: ScreenTimelineConnector;
  connectorManager: MemoryConnectorManager;
  skillLoader: SkillMdLoader;
  windowsAgentPlatform: WindowsAgentPlatformController;
  ideBridgeServer: IdeBridgeServer | null;
  ideBridgeRedaction: IdeBridgeRedactionConfig | null;
  semanticBridgeStack: LiveSemanticBridgeStack;
  mcpSemanticBridge: McpSemanticBridge | null;
  backgroundBrowserHands: BackgroundBrowserHands;
  contextPulse: SemanticContextPulse;
}

export async function initializeBridgeAndWeb(
  deps: BridgeAndWebDeps,
): Promise<BridgeAndWebBundle> {
  const {
    dataPath,
    workspacePath,
    config,
    options,
    uiBridge,
    environment,
    memory,
    store,
    encryptedStore,
    exclusionPolicy,
    thinker,
    actions,
    sequenceGuard,
  } = deps;

  const invokeBrowserSearch = (words: string, stop?: AbortSignal): Promise<SearchResult[]> => {
    if (uiBridge.onBrowserSearch) {
      return uiBridge.onBrowserSearch(words, stop);
    }
    const ipcServer = deps.getIpcServer();
    if (ipcServer?.hasReverseRpcClient()) {
      return ipcServer
        .callClient<SearchResult[]>("ui.browserSearch", { words }, { signal: stop })
        .catch(() => []);
    }
    return Promise.resolve([]);
  };

  const hasBrowserReadBridge = (): boolean =>
    Boolean(uiBridge.onBrowserRead) || deps.getIpcServer()?.hasReverseRpcClient() === true;

  const invokeBrowserRead = (
    url: string,
    signal?: AbortSignal,
  ): ReturnType<typeof readWebPage> => {
    if (uiBridge.onBrowserRead) {
      return uiBridge.onBrowserRead(url, signal);
    }
    const ipcServer = deps.getIpcServer();
    if (ipcServer?.hasReverseRpcClient()) {
      return ipcServer.callClient<Awaited<ReturnType<typeof readWebPage>>>(
        "ui.browserRead",
        { url },
        { signal },
      );
    }
    return Promise.reject(new Error("Browser read bridge is unavailable."));
  };

  const webSearch = (query: string, signal?: AbortSignal) => {
    const guard = deps.getOfflineCoordinator()?.guardExternalWebCall("web_search");
    if (guard && !guard.allowed) {
      return Promise.resolve([]);
    }
    const hasBrowser =
      Boolean(uiBridge.onBrowserSearch) || deps.getIpcServer()?.hasReverseRpcClient() === true;
    return searchEverywhere(
      query,
      {
        language: config.value.language,
        linux: environment.commands.has("pacman"),
        searxngUrl: config.value.search.searxngUrl,
        braveApiKey: config.value.search.braveApiKey,
        mayAskBrave: () => deps.getSearchBudget()?.take() ?? true,
        browser: hasBrowser ? invokeBrowserSearch : undefined,
      },
      signal,
    );
  };

  const webRead = async (
    url: string,
    signal?: AbortSignal,
    options?: { isUrlExcluded?: (url: string) => boolean },
  ): ReturnType<typeof readWebPage> => {
    const guard = deps.getOfflineCoordinator()?.guardExternalWebCall(`read_web_page(${url})`);
    if (guard && !guard.allowed) {
      throw new Error(guard.reason);
    }
    const isUrlExcluded = (candidate: string): boolean =>
      Boolean(options?.isUrlExcluded?.(candidate) || deps.exclusionPolicy.isExcluded({ url: candidate }));
    if (isUrlExcluded(url)) {
      throw new Error(`Refused to open "${url}": blocked by your privacy exclusion rules.`);
    }
    try {
      const page = await readWebPage(url, signal, { isUrlExcluded });
      if (isUrlExcluded(page.url)) {
        throw new Error(`Refused to read "${page.url}": blocked by your privacy exclusion rules.`);
      }
      if (page.text.length >= 400 || !hasBrowserReadBridge()) return page;
    } catch (error) {
      if (!hasBrowserReadBridge() || signal?.aborted || /privacy exclusion/i.test(String(error))) {
        throw error;
      }
    }
    if (!hasBrowserReadBridge()) {
      throw new Error("Browser read bridge is unavailable.");
    }
    const bridged = await invokeBrowserRead(url, signal);
    if (isUrlExcluded(bridged.url)) {
      throw new Error(`Refused to read "${bridged.url}": blocked by your privacy exclusion rules.`);
    }
    return bridged;
  };

  const research = new ResearchDesk({
    // Filed under "research" in the cost log, apart from her conversation's turns.
    openWorker: (instructions) => thinker.openWorker(instructions, { taskId: "research" }),
    web: {
      search: (query, signal) => {
        const guard = deps.getOfflineCoordinator()?.guardExternalWebCall("research_web_search");
        if (guard && !guard.allowed) return Promise.resolve([]);
        return searchEverywhere(
          query,
          {
            language: config.value.language,
            linux: environment.commands.has("pacman"),
            searxngUrl: config.value.search.searxngUrl,
            braveApiKey: config.value.search.braveApiKey,
            mayAskBrave: () => deps.getSearchBudget()?.take() ?? true,
          },
          signal,
        );
      },
      read: async (url, signal, options) => {
        const guard = deps.getOfflineCoordinator()?.guardExternalWebCall("research_read_web_page");
        if (guard && !guard.allowed) throw new Error(guard.reason);
        const isUrlExcluded = (candidate: string): boolean =>
          Boolean(
            options?.isUrlExcluded?.(candidate) || deps.exclusionPolicy.isExcluded({ url: candidate }),
          );
        return readWebPage(url, signal, { isUrlExcluded });
      },
    },
    exclusionPolicy: deps.exclusionPolicy,
    language: () => config.value.language,
    userAddress: () => config.value.character.userAddress,
    displayName: () => config.value.character.displayName,
    reportsDir: join(environment.workspace, "reports"),
    memory,
    actions,
    workspace: environment.workspace,
    onFinished: (job) =>
      deps.getInitiative()?.raise({
        kind: "mission",
        requested: true,
        outsideText: true,
        askedAtMs: Date.parse(job.startedAt),
        text: researchReport(job),
        plain:
          job.state === "done"
            ? `The research "${job.title}" is finished. The report is saved at ${job.reportFile ?? "(nowhere)"}.`
            : `The research "${job.title}" ${job.state === "stopped" ? "was stopped" : "failed"}.`,
      }),
  });

  const screenTimelineEnabled = Boolean(
    (config.value.connectors.screenTimeline.enabled &&
      config.value.connectors.screenTimeline.scopeConfirmed) ||
      config.value.visualEpisodic.enabled,
  );
  const screenTimeline = new ScreenTimelineConnector({
    dataDir: dataPath,
    memoryStore: memory,
    store,
    encryptedStore,
    exclusionPolicy,
    enabled: screenTimelineEnabled,
    visualThumbnailsEnabled:
      config.value.visualEpisodic.enabled && config.value.visualEpisodic.visualThumbnailsEnabled,
    visualRetentionDays: config.value.visualEpisodic.visualRetentionDays,
    maxThumbnailRingBytes: config.value.visualEpisodic.maxThumbnailRingMiB * 1024 * 1024,
    // Only consulted while the user has turned the connector on; never during a game.
    observer: {
      readActiveWindow: async () => {
        if (options.activeWindowProbe) return options.activeWindowProbe();
        const layout = await deps.getPlatformAdapter()?.windowManager.layout();
        const focused = layout?.windows.find((w) => w.active && !w.minimized);
        return focused ? { app: focused.app, title: focused.title } : null;
      },
      isGameActive: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
      autoPoll: options.skipBackgroundTimers !== true,
    },
  });
  if (screenTimelineEnabled) {
    await screenTimeline.start();
  }
  const connectorManager = new MemoryConnectorManager({
    dataDir: dataPath,
    memoryStore: memory,
    store,
    encryptedStore,
    exclusionPolicy,
    workspaceDir: deps.getWorkspaceDir(),
    enforceOptIn: true,
    initialStates: deps.connectorStatesFromConfig(config.value),
    screenTimeline,
    onStateChanged: (states) => deps.persistConnectorStatesToConfig(states),
  });
  try {
    connectorManager.keyItemIds();
  } catch (error) {
    console.warn("[connectors] item ids could not be keyed; trying again next start:", error);
  }

  await deps.syncPluginsFromConfig();

  const skillLoader = new SkillMdLoader({
    workspaceDir: deps.getWorkspaceDir(),
    dataDir: dataPath,
    // Without the record (a daemon stopping), every skill is taken for an imported one.
    isImported: (folder, sha256) => deps.getImportedSkillRecord()?.isImported(folder, sha256) ?? true,
  });

  const windowsAgentPlatform = new WindowsAgentPlatformController({
    ...(options.windowsAgentPlatformOverride ?? {}),
    dataDir: dataPath,
    homeDir: environment.home ?? homedir(),
    isHandsOff: () => config.value.handsOff,
    getConfig: () => config.value.windowsAgentPlatform,
    getOutboundMcpListener: () => {
      const mc = config.value.listeners.mcpServer;
      return {
        enabled: mc.enabled,
        host: mc.host,
        port: mc.port,
        hasToken: mc.bearerToken.trim().length >= 32,
      };
    },
    getMcpHub: () => deps.getMcpHub(),
    getExclusionPolicy: () => deps.getMemoryStore()?.getExclusionPolicy() ?? null,
    getPolicyContext: () => ({
      workspace: environment.workspace ?? process.cwd(),
      home: environment.home ?? homedir(),
      privateDirs: deps.herPrivateDirs(),
      handsOff: config.value.handsOff,
      sequenceGuard,
    }),
    getUserMcpServers: () => config.value.mcp.servers,
    onStatusChange: (status) => {
      uiBridge.onWindowsAgentStatusChange?.(status);
    },
  });

  let ideBridgeServer: IdeBridgeServer | null = null;
  let ideBridgeRedaction: IdeBridgeRedactionConfig | null = null;
  if (options.enableIdeBridge === true) {
    const ideStatePath = options.dataDirOverride ? null : defaultIdeBridgeStatePath();
    const ideAuto = await autoStartIdeBridge({
      stateFilePath: ideStatePath,
      allowedWorkspaces: () => [environment.workspace ?? workspacePath],
      remoteWorkspaceMap: () => config.value.ideBridge?.remoteWorkspaceMap ?? [],
      allowConnectedIdeWorkspaces: false,
      registerRedaction: (redaction) => {
        ideBridgeRedaction = redaction;
      },
    });
    ideBridgeServer = ideAuto.ok ? ideAuto.server : null;
    ideBridgeRedaction = ideAuto.ok ? ideAuto.server.getRedactionConfig() : null;
  }

  const mcpHub = deps.getMcpHub();
  const mcpBridgeOptions = {
    appAliases: () => windowsAgentPlatform.getStructuredAppAliases(),
    policyContext: () => ({
      workspace: environment.workspace ?? process.cwd(),
      home: environment.home ?? homedir(),
      privateDirs: deps.herPrivateDirs(),
      handsOff: config.value.handsOff,
      sequenceGuard,
    }),
  };
  const isInteractiveBrowserActionsEnabled = (): boolean =>
    Boolean(config.value.browser?.interactiveBrowserActionsEnabled);
  const onBrowserOutsideText = (): void => {
    deps.getBrain()?.noteBrowserOutsideText();
  };

  const semanticBridgeStack = createLiveSemanticBridgeStack({
    platform: process.platform,
    ideBridge: ideBridgeServer,
    exclusionPolicy,
    browserAllowlist: () => config.value.browser?.allowlist ?? [],
    ...(mcpHub ? { mcpHub, mcpBridgeOptions } : {}),
    interactiveBrowserActionsEnabled: isInteractiveBrowserActionsEnabled,
    sequenceGuard,
    onBrowserOutsideText,
    confirmBrowserStepUp: deps.confirmBrowserStepUp,
    userAddress: config.value.character.userAddress,
  });
  const mcpSemanticBridge =
    semanticBridgeStack.mcpBridge ??
    (mcpHub ? new McpSemanticBridge(mcpHub, mcpBridgeOptions) : null);

  const rawCdpUrl = config.value.browser?.userCdpUrl?.trim() ?? "";
  const antiCheatGuard = deps.getAntiCheatGuard();
  const buildBackgroundBrowserHands = (cdpUrl?: string): BackgroundBrowserHands =>
    new BackgroundBrowserHands({
      allowlist: () => config.value.browser?.allowlist ?? [],
      interactiveBrowserActionsEnabled: isInteractiveBrowserActionsEnabled,
      ...(semanticBridgeStack.browserDom ? { browserDom: semanticBridgeStack.browserDom } : {}),
      ...(cdpUrl ? { cdpEndpointUrl: cdpUrl } : {}),
      exclusionPolicy,
      ...(antiCheatGuard ? { antiCheatGuard } : {}),
      sequenceGuard,
      activeGameOrApp: () => deps.getGameWatch()?.current()?.game ?? null,
      confirmStepUp: deps.confirmBrowserStepUp,
      onOutsideText: onBrowserOutsideText,
      userAddress: config.value.character.userAddress,
    });
  let backgroundBrowserHands: BackgroundBrowserHands;
  try {
    backgroundBrowserHands = buildBackgroundBrowserHands(rawCdpUrl || undefined);
  } catch (err) {
    uiBridge.onError?.("browser:backgroundHands", err);
    backgroundBrowserHands = buildBackgroundBrowserHands(undefined);
  }

  const contextPulse = new SemanticContextPulse({
    enabled: () => Boolean(config.value.contextPulse?.enabled),
    osEventBus: deps.getOsEventBus(),
    ideBridge: ideBridgeServer,
    exclusionPolicy,
    browserAllowlist: () => config.value.browser?.allowlist ?? [],
    home: environment.home,
    workspace: environment.workspace,
    privateDirs: deps.herPrivateDirs(),
  });
  contextPulse.start();

  return {
    webSearch,
    webRead,
    research,
    screenTimeline,
    connectorManager,
    skillLoader,
    windowsAgentPlatform,
    ideBridgeServer,
    ideBridgeRedaction,
    semanticBridgeStack,
    mcpSemanticBridge,
    backgroundBrowserHands,
    contextPulse,
  };
}
