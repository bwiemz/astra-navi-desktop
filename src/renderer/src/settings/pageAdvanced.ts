import { mountAgencyControlsPanelById } from "./agencyControlsPanel.ts";
import { mountBetaReportDrawer } from "./betaReportDrawer.ts";
import { mountCloudCascadePanelById } from "./cloudCascadePanel.ts";
import { mountComputeSentinelPanel } from "./computeSentinelPanel.ts";
import { showConnectors, wireConnectors } from "./connectors.ts";
import { showCustomBrainModels, wireCustomBrainModels } from "./customBrainModels.ts";
import { bridge, element } from "./dom.ts";
import { mountDreamingCompartmentsPanel } from "./dreamingCompartmentsController.ts";
import { mountDreamingJournalPanelById } from "./dreamingJournalPanel.ts";
import { showMachines, wireFleet } from "./fleet.ts";
import { mountFlourishingPanel } from "./flourishingController.ts";
import { mountHouseholdRoomsPanel } from "./householdRoomsController.ts";
import { showListeners, wireListeners } from "./listeners.ts";
import { showMcpServers, wireMcpSettings } from "./mcp.ts";
import { mountMcpDirectoryPanelById } from "./mcpDirectoryPanel.ts";
import { showDreamingStatus, wireDreaming } from "./memory.ts";
import { mountMemoryOsPrivacyPanel } from "./memoryOsPrivacyPanel.ts";
import { mountMemoryV7Panel } from "./memoryV7Controller.ts";
import { showHeldPersona, wireSkillsAndMoving } from "./moving.ts";
import { onChange, onToggles, type BuildPage } from "./pageContext.ts";
import { voicePanel } from "./pageVoice.ts";
import { mountAudioCalibrationPanel, mountDoctorStatusPanel } from "./phase1Panels.ts";
import { wirePluginConnections } from "./pluginConnections.ts";
import { mountPluginsFormalBadgePanel } from "./pluginsFormalBadgeController.ts";
import { mountProactivityPanel } from "./proactivityController.ts";
import { mountReachyEmbodimentPanel } from "./reachyEmbodimentController.ts";
import { mountRealtimeReflexPanel } from "./realtimeReflexController.ts";
import { mountRoadmapV3Panels } from "./roadmapV3Panel.ts";
import { mountSmartHomeMatterPanel } from "./smartHomeMatterController.ts";
import { mountSmartTurnPanel } from "./smartTurnController.ts";
import { mountSovereignRecoveryPanel } from "./sovereignRecoveryPanel.ts";
import { showSyncPairing, wireSyncPairing } from "./syncPairing.ts";
import { showTacticalOfficer, wireTacticalOfficer } from "./tacticalOfficer.ts";
import { mountTailscaleMeshWizardById } from "./tailscaleMeshWizard.ts";
import { wireTraces } from "./traces.ts";
import { buildTrustLedgerDevices } from "./trustedDevices.ts";
import { mountTruthfulnessPanel } from "./truthfulnessController.ts";
import { enhanceDoctorStatusPanelById, mountTurnXrayPanelById } from "./turnXrayPanel.ts";
import { mountUpdatesDiagnosticsPanel } from "./updatesDiagnosticsPanel.ts";
import { showVision, wireVision } from "./vision.ts";
import { mountVrmXrContinuityPanel } from "./vrmXrContinuityController.ts";
import { mountWasmCommunityKeysPanel } from "./wasmCommunityPanel.ts";
import { showWindowsAgentPlatform, wireWindowsAgentPlatform } from "./windowsAgentPlatform.ts";

/** The pages under Advanced. Each panel reads what it shows when its page is first opened. */

const READ_AT_ONCE = { autoLoad: true } as const;

export const buildEngine: BuildPage = (page) => {
  wireCustomBrainModels(page.show, page.save);
  mountComputeSentinelPanel(bridge, READ_AT_ONCE);
  const cascade = mountCloudCascadePanelById(bridge, { autoLoad: false, onViewUpdated: page.show });
  const runtime = mountRoadmapV3Panels(bridge, {
    save: page.save,
    onViewUpdated: page.show,
    part: "runtime",
  });
  return (view) => {
    showCustomBrainModels(view, page.show);
    cascade?.syncView(view);
    runtime.syncView(view);
  };
};

export const buildHearing: BuildPage = (page) => {
  wireVision(page.show, page.save);
  mountSmartTurnPanel(bridge, READ_AT_ONCE);
  mountRealtimeReflexPanel(bridge, READ_AT_ONCE);
  mountProactivityPanel(bridge, READ_AT_ONCE);
  const voice = voicePanel(page.show);
  return (view) => {
    showVision(view);
    voice.syncView(view);
  };
};

export const buildStores: BuildPage = (page) => {
  wireDreaming(page.show);
  wireConnectors(page.show);
  wireSyncPairing(page.show, page.save);
  const journal = mountDreamingJournalPanelById(bridge, {
    autoLoad: false,
    onViewUpdated: page.show,
  });
  const layers = mountRoadmapV3Panels(bridge, {
    save: page.save,
    onViewUpdated: page.show,
    part: "memory",
  });
  mountMemoryOsPrivacyPanel(bridge, READ_AT_ONCE);
  mountSovereignRecoveryPanel(bridge, READ_AT_ONCE);
  mountMemoryV7Panel(bridge, READ_AT_ONCE);
  mountDreamingCompartmentsPanel(bridge, READ_AT_ONCE);
  return (view) => {
    showDreamingStatus(view);
    showConnectors(view, page.show);
    showSyncPairing(view, page.show);
    journal?.syncView(view);
    layers.syncView(view);
  };
};

export const buildTools: BuildPage = (page) => {
  wireMcpSettings(page.show);
  wireWindowsAgentPlatform(page.show, page.save);
  wirePluginConnections();
  wireListeners(page.show, page.save);
  wireSkillsAndMoving(page.show, page.save);
  // The directory asks the network only when its own button is pressed.
  if (bridge.mcpDirectory) {
    mountMcpDirectoryPanelById(bridge.mcpDirectory, undefined, { autoLoad: false });
  }
  mountWasmCommunityKeysPanel(bridge);
  mountPluginsFormalBadgePanel(bridge, READ_AT_ONCE);
  return (view) => {
    showMcpServers(view, page.show);
    showWindowsAgentPlatform(view, page.show);
    showListeners(view);
    showHeldPersona(view);
  };
};

export const buildHome: BuildPage = (page) => {
  wireTacticalOfficer(page.show, page.save);
  mountSmartHomeMatterPanel(bridge, READ_AT_ONCE);
  mountHouseholdRoomsPanel(bridge, READ_AT_ONCE);
  mountReachyEmbodimentPanel(bridge, READ_AT_ONCE);
  mountVrmXrContinuityPanel(bridge, READ_AT_ONCE);
  return showTacticalOfficer;
};

export const buildNetwork: BuildPage = (page) => {
  wireFleet(page.show);
  const revoke = bridge.tailscaleMesh?.revokeEverywhere;
  // It looks for the network only when its own button is pressed.
  const mesh = bridge.tailscaleMesh
    ? mountTailscaleMeshWizardById(bridge.tailscaleMesh, undefined, {
        autoDiscover: false,
        ...(revoke
          ? {
              revokeEverywhere: async (deviceId: string, opts?: { reason?: string }) => {
                const res = await revoke(deviceId, opts);
                if (!res || res.ok !== false) void page.reload();
                return res || undefined;
              },
            }
          : {}),
      })
    : null;
  return (view) => {
    showMachines(view, page.show);
    mesh?.setTrustLedgerDevices(buildTrustLedgerDevices(view));
  };
};

export const buildRules: BuildPage = (page) => {
  onChange<HTMLInputElement>(page, "selfRepair", (control) => ({
    selfRepair: { enabled: control.checked },
  }));
  onChange<HTMLInputElement>(page, "selfRepair-maxAttempts", (control) => ({
    selfRepair: { maxAttempts: Number(control.value) },
  }));
  const agency = mountAgencyControlsPanelById(bridge, {
    autoLoad: false,
    onViewUpdated: page.show,
  });
  mountTruthfulnessPanel(bridge, READ_AT_ONCE);
  mountFlourishingPanel(bridge, READ_AT_ONCE);
  return (view) => {
    const repair = view.selfRepair ?? { enabled: true, maxAttempts: 10 };
    element<HTMLInputElement>("selfRepair").checked = repair.enabled;
    const tries = element<HTMLInputElement>("selfRepair-maxAttempts");
    if (document.activeElement !== tries) tries.value = String(repair.maxAttempts);
    agency?.syncView(view);
  };
};

export const buildDeveloper: BuildPage = (page) => {
  onToggles(page, ["keepTraces"]);
  mountAudioCalibrationPanel(bridge);
  mountDoctorStatusPanel(bridge);
  const doctor = enhanceDoctorStatusPanelById(bridge);
  const xray = mountTurnXrayPanelById(bridge, { autoLoad: false });
  wireTraces();
  mountUpdatesDiagnosticsPanel(bridge, READ_AT_ONCE);
  mountBetaReportDrawer(bridge);
  for (const [button, target] of [
    ["cc-jump-traces", "traces-block"],
    ["cc-jump-support-bundle", "export-support-bundle"],
  ] as const) {
    element<HTMLButtonElement>(button).addEventListener("click", () => page.reveal(target));
  }
  return (view) => {
    element<HTMLInputElement>("keepTraces").checked = view.keepTraces;
    xray?.syncView(view);
    doctor?.setLocked(view.encryption?.locked === true);
  };
};
