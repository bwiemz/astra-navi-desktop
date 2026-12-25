/**
 * CI Gate — Roadmap v6 "No-Vaporware" Vertical Runtime Wiring Contract.
 *
 * Enforces two core architectural invariants on every PR:
 * 1. `USER_FACING_REGISTRY`: every user-facing feature marked `"mounted"` MUST prove live
 *    vertical wiring across all 4 layers via static AST value-import reachability and exact
 *    IPC channel + preload bridge symbol verification:
 *      coreModule (src/core/...)
 *        -> daemonOrMainModule (src/daemon/... or src/main/...)
 *        -> preloadModule (src/preload/... exposing exact channel + bridge symbol)
 *        -> uiOrCliOrMobileSurface (src/renderer/..., src/cli/..., phone-app/..., wear-app/...)
 *    Explicitly pending Roadmap v6 mounts are tracked under `"planned_v6_0_t2"` .. `"planned_v6_4"`
 *    so subsequent tracks flip them to `"mounted"` as they ship, and no `"mounted"` feature can
 *    ever silently regress into an unmounted daemon island.
 * 2. `docs/CLAIMS.md` Live-Runtime Honesty Cross-Check: delegates to `scripts/verify-claims-honesty.ts`
 *    and independently verifies that every row tagged `live_runtime` cites real runtime I/O modules
 *    or real I/O test files (zero `IO = []` simulator-only modules).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  extractCitedSrcModules,
  inspectModuleIoImports,
  isSimulatorOnlyCoreModule,
  parseClaimsTableRows,
  rowClaimsLiveRuntime,
  verifyClaimsHonesty,
} from "../scripts/verify-claims-honesty.ts";

const ROOT = resolve(import.meta.dirname, "..");

export type WiringStatus =
  | "mounted"
  | "planned_v6_0_t2"
  | "planned_v6_1"
  | "planned_v6_2"
  | "planned_v6_3"
  | "planned_v6_4";

export interface UserFacingWiringEntry {
  readonly id: string;
  readonly status: WiringStatus;
  /** Core domain module (`src/core/...`). */
  readonly coreModule: string;
  /** Daemon or Electron main controller/IPC module (`src/daemon/...` or `src/main/...`). */
  readonly daemonOrMainModule: string;
  /** Optional secondary Electron main IPC registration module when separated from the controller. */
  readonly mainIpcModule?: string;
  /** Preload bridge module (`src/preload/...`) exposing the feature to renderer pages. */
  readonly preloadModule: string | null;
  /** Exact IPC channel string bridged between main and preload (required for `"mounted"`). */
  readonly preloadChannel: string | null;
  /** Optional shared constant expression used in `mainIpcModule` instead of a literal channel string. */
  readonly mainChannelConst?: string;
  /** Exact preload bridge method/namespace symbol invoked by the UI surface (required for `"mounted"`). */
  readonly preloadSymbol: string | null;
  /** User-facing UI, CLI, or mobile surface (`src/renderer/...`, `src/cli/...`, `phone-app/...`, `wear-app/...`). */
  readonly uiOrCliOrMobileSurface: string | null;
  /** Optional parent UI entrypoint that passes `bridge.<preloadSymbol>` into `uiOrCliOrMobileSurface`. */
  readonly uiBridgeCaller?: string;
  /** Optional DOM IDs / selectors expected in `settings.html`, `index.html`, or modular panel builders. */
  readonly domAnchors?: readonly string[];
  /** Concise audit note describing the vertical edge or remaining roadmap mount work. */
  readonly notes: string;
}

export const USER_FACING_REGISTRY: readonly UserFacingWiringEntry[] = [
  // =========================================================================
  // MOUNTED 4-LAYER VERTICAL FEATURES (Verified LIVE on every CI run)
  // =========================================================================
  {
    id: "shared-stories",
    status: "mounted",
    coreModule: "src/core/storyOffers.ts",
    daemonOrMainModule: "src/main/storiesIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "stories:draft",
    preloadSymbol: "storyDraft",
    uiOrCliOrMobileSurface: "src/renderer/src/detailCard.ts",
    notes: "C1 Shared Stories: daemon Stories -> main storiesIpc -> preload storyDraft -> detailCard UI.",
  },
  {
    id: "these-two",
    status: "mounted",
    coreModule: "src/core/theseTwo/marks.ts",
    daemonOrMainModule: "src/main/theseTwoDesktop.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "marks:forget",
    preloadSymbol: "marksForget",
    uiOrCliOrMobileSurface: "src/renderer/src/marksPanel.ts",
    domAnchors: ["marks-panel"],
    notes: "8A These Two marks: core marks -> main theseTwoDesktop -> preload marksForget -> marksPanel.",
  },
  {
    id: "practice-lessons",
    status: "mounted",
    coreModule: "src/core/practiceRun.ts",
    daemonOrMainModule: "src/main/practiceCardIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "coach:practice",
    preloadSymbol: "coachPractice",
    uiOrCliOrMobileSurface: "src/renderer/src/main.ts",
    notes: "Phase 9 E1 Practice runs: daemon PracticeRuns -> practiceCardIpc -> preload coachPractice -> companion stage.",
  },
  {
    id: "workPresence",
    status: "mounted",
    coreModule: "src/core/workPresenceHost.ts",
    daemonOrMainModule: "src/main/workPresence.ts",
    mainIpcModule: "src/main/desktopIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "stage:work-presence-ready",
    preloadSymbol: "reportWorkPresenceReady",
    uiOrCliOrMobileSurface: "src/renderer/src/main/stageBootstrap.ts",
    notes: "Work Presence stage travel: core host -> main workPresence/desktopIpc -> preload -> stageBootstrap.",
  },
  {
    id: "personalVocabulary",
    status: "mounted",
    coreModule: "src/core/vocabularyBook.ts",
    daemonOrMainModule: "src/main/settingsHandlers/vocabularyIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:vocabulary-add",
    preloadSymbol: "addVocabulary",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/vocabulary.ts",
    notes: "Personal Vocabulary book: core vocabularyBook -> vocabularyIpc -> preload addVocabulary -> Settings UI.",
  },
  {
    id: "settings-core",
    status: "mounted",
    coreModule: "src/core/config.ts",
    daemonOrMainModule: "src/main/settingsIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:load",
    preloadSymbol: "load",
    uiOrCliOrMobileSurface: "src/renderer/src/settings.ts",
    domAnchors: ["control-center-main", "settings-search"],
    notes: "Core Settings Control Center: ConfigStore -> settingsIpc -> preload load/save -> Settings UI.",
  },
  {
    id: "voiceControl",
    status: "mounted",
    coreModule: "src/core/voice/listener.ts",
    daemonOrMainModule: "src/main/voiceControl.ts",
    mainIpcModule: "src/main/desktopIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "voice:listen",
    preloadSymbol: "setListening",
    uiOrCliOrMobileSurface: "src/renderer/src/main.ts",
    domAnchors: ["mic"],
    notes: "Voice listen/speak control: Listener -> voiceControl/desktopIpc -> preload setListening -> companion UI.",
  },
  {
    id: "avatar-studio",
    status: "mounted",
    coreModule: "src/core/avatarStudioMapper.ts",
    daemonOrMainModule: "src/main/settingsHandlers/avatarStudioIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:avatar-studio-inspect",
    mainChannelConst: "AVATAR_STUDIO_IPC_CHANNELS.inspectSource",
    preloadSymbol: "avatarStudio",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/avatarStudioPanel.ts",
    domAnchors: ["avatar-studio-root"],
    notes: "Avatar Studio pipeline: avatarStudioMapper -> avatarStudioIpc -> preload avatarStudio -> Settings panel.",
  },
  {
    id: "plugins",
    status: "mounted",
    coreModule: "src/core/pluginConnections.ts",
    daemonOrMainModule: "src/main/pluginConnectionsIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "plugins:view",
    preloadSymbol: "pluginConnections",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/pluginConnections.ts",
    domAnchors: ["sec-plugins"],
    notes: "Plugin connections & approvals: pluginConnections -> pluginConnectionsIpc -> preload -> Settings panel.",
  },
  {
    id: "projectWatch",
    status: "mounted",
    coreModule: "src/core/projectWatchLedger.ts",
    daemonOrMainModule: "src/main/settingsHandlers/projectWatchIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:project-watch-list",
    preloadSymbol: "projectWatch",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memory.ts",
    notes: "Project Watch ledger: projectWatchLedger -> projectWatchIpc -> preload projectWatch -> Memory settings UI.",
  },
  {
    id: "dreaming-journal",
    status: "mounted",
    coreModule: "src/core/memoryDreamer.ts",
    daemonOrMainModule: "src/main/settingsHandlers/dreamingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:dreaming-journal-list",
    preloadSymbol: "listDreamingJournal",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/dreamingJournalPanel.ts",
    notes: "Memory Dreaming & journal inspection: MemoryDreamer -> dreamingIpc -> preload -> dreamingJournalPanel.",
  },
  {
    id: "sync-pairing",
    status: "mounted",
    coreModule: "src/core/sync/syncPairing.ts",
    daemonOrMainModule: "src/main/settingsHandlers/connectorsSyncIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:sync-pair-begin",
    preloadSymbol: "syncPairBegin",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/syncPairing.ts",
    notes: "Encrypted LAN Sync Pairing: syncPairing -> connectorsSyncIpc -> preload syncPairBegin -> Settings syncPairing.",
  },
  {
    id: "mcp-directory",
    status: "mounted",
    coreModule: "src/core/mcpDirectory.ts",
    daemonOrMainModule: "src/main/mcpDirectoryIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "mcp-directory:list-presets",
    mainChannelConst: "MCP_DIRECTORY_IPC.listPresets",
    preloadSymbol: "mcpDirectory",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/mcpDirectoryPanel.ts",
    uiBridgeCaller: "src/renderer/src/settings/pageAdvanced.ts",
    domAnchors: ["mcp-directory-root"],
    notes: "MCP Preset Directory: mcpDirectory -> mcpDirectoryIpc -> preload mcpDirectory -> mcpDirectoryPanel.",
  },
  {
    id: "tailscale-mesh",
    status: "mounted",
    coreModule: "src/core/tailscaleMesh.ts",
    daemonOrMainModule: "src/main/tailscaleMeshIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "tailscale-mesh:discover",
    mainChannelConst: "TAILSCALE_MESH_IPC.discover",
    preloadSymbol: "tailscaleMesh",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/tailscaleMeshWizard.ts",
    uiBridgeCaller: "src/renderer/src/settings/pageAdvanced.ts",
    domAnchors: ["tailscale-mesh-wizard-root"],
    notes: "Tailscale Private Mesh wizard: tailscaleMesh -> tailscaleMeshIpc -> preload -> tailscaleMeshWizard.",
  },
  {
    id: "cloud-cascade",
    status: "mounted",
    coreModule: "src/core/hybridPipeline.ts",
    daemonOrMainModule: "src/main/settingsHandlers/cloudCascadeIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:cascade-status",
    preloadSymbol: "cascade",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/cloudCascadePanel.ts",
    domAnchors: ["cloud-cascade-root"],
    notes: "Cloud Cascade & hybrid routing: hybridPipeline -> cloudCascadeIpc -> preload cascade -> cloudCascadePanel.",
  },
  {
    id: "lessons-manager",
    status: "mounted",
    coreModule: "src/core/lessons.ts",
    daemonOrMainModule: "src/main/settingsHandlers/lessonsIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:lessons-list",
    preloadSymbol: "listLessons",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/lessonsPanel.ts",
    domAnchors: ["sec-lessons"],
    notes: "Lessons CRUD & practice launch: lessons -> lessonsIpc -> preload listLessons -> lessonsPanel.",
  },

  // =========================================================================
  // AUDITED PENDING VERTICAL MOUNTS (Roadmap v6.0 Track 2 through v6.4)
  // Flipped to "mounted" as each vertical slice lands preload + UI/CLI wiring.
  // =========================================================================
  {
    id: "betaTelemetryIpc",
    status: "mounted",
    coreModule: "src/core/crashReport.ts",
    daemonOrMainModule: "src/main/betaTelemetryIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "beta:updater-status",
    mainChannelConst: "BETA_TELEMETRY_IPC_CHANNELS.updaterStatus",
    preloadSymbol: "betaDiagnostics",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/updatesDiagnosticsPanel.ts",
    domAnchors: ["updates-diagnostics-panel"],
    notes: "Mounted v6.0 Track 2: crashReport + crashSummary + signedUpdater -> betaTelemetryIpc -> preload betaDiagnostics -> Settings Updates & Diagnostics panel.",
  },
  {
    id: "mcpElicitation",
    status: "mounted",
    coreModule: "src/core/mcpElicitation.ts",
    daemonOrMainModule: "src/daemon/handlers/roomProtocolsHandlers.ts",
    mainIpcModule: "src/main/mcpElicitationIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "mcpElicitation:respond",
    mainChannelConst: "MCP_ELICITATION_IPC_CHANNELS.respond",
    preloadSymbol: "mcpElicitation",
    uiOrCliOrMobileSurface: "src/renderer/src/main/mcpElicitationModal.ts",
    domAnchors: ["mcp-elicitation-modal"],
    notes: "Mounted v6.0 Track 2: mcpElicitation -> roomProtocolsHandlers + mcpElicitationIpc -> preload/index.ts mcpElicitation -> Stage interactive modal.",
  },
  {
    id: "memoryOs",
    status: "mounted",
    coreModule: "src/core/memoryOs.ts",
    daemonOrMainModule: "src/daemon/handlers/syncConnectorsHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/memoryOsPrivacyIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:memory-os-snapshot",
    mainChannelConst: "MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot",
    preloadSymbol: "memoryOs",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryOsPrivacyPanel.ts",
    domAnchors: ["memory-os-privacy-root"],
    notes: "Mounted v6.0 Track 2: 6-tier MemoryOsStore -> syncConnectorsHandlers + memoryOsPrivacyIpc -> preload memoryOs -> Settings Memory & Privacy panel.",
  },
  {
    id: "erasureCascade",
    status: "mounted",
    coreModule: "src/core/erasureCascade.ts",
    daemonOrMainModule: "src/daemon/handlers/syncConnectorsRpc.ts",
    mainIpcModule: "src/main/settingsHandlers/memoryOsPrivacyIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:erasure-cascade-run",
    mainChannelConst: "MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun",
    preloadSymbol: "erasureCascade",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryOsPrivacyPanel.ts",
    domAnchors: ["erasure-cascade-panel"],
    notes: "Mounted v6.0 Track 2: 7-surface erasureCascade -> syncConnectorsRpc + memoryOsPrivacyIpc -> preload erasureCascade -> Settings Memory & Privacy panel.",
  },
  {
    id: "anlifeBundle",
    status: "mounted",
    coreModule: "src/core/anlifeBundle.ts",
    daemonOrMainModule: "src/core/profileBackup.ts",
    mainIpcModule: "src/main/settingsHandlers/memoryOsPrivacyIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:anlife-export",
    mainChannelConst: "MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeExport",
    preloadSymbol: "anlifeBundle",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryOsPrivacyPanel.ts",
    domAnchors: ["anlife-bundle-panel"],
    notes: "Mounted v6.0 Track 2: portable encrypted .anlife export/import -> memoryOsPrivacyIpc -> preload anlifeBundle -> Settings Memory & Privacy panel (plus CLI).",
  },
  {
    id: "localServerDiscovery",
    status: "mounted",
    coreModule: "src/core/localServerDiscovery.ts",
    daemonOrMainModule: "src/main/settingsHandlers/onboardingShippingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "onboarding:discover-local-servers",
    mainChannelConst: "ONBOARDING_SHIPPING_IPC_CHANNELS.discoverLocalServers",
    preloadSymbol: "onboardingShipping",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/onboarding.ts",
    domAnchors: ["wiz-v61-onboarding-panel", "wiz-local-servers-list"],
    notes: "Mounted v6.1 Track 2: strictly loopback 127.0.0.1 local server auto-discovery -> onboardingShippingIpc -> preload onboardingShipping -> Settings Onboarding Step 1.",
  },
  {
    id: "twoStageOnboarding",
    status: "mounted",
    coreModule: "src/core/twoStageOnboarding.ts",
    daemonOrMainModule: "src/main/settingsHandlers/onboardingShippingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "onboarding:two-stage-start",
    mainChannelConst: "ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageStart",
    preloadSymbol: "onboardingShipping",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/onboarding.ts",
    domAnchors: ["wiz-hw-fit-badge", "wiz-early"],
    notes: "Mounted v6.1 Track 2: <90s two-stage instant warmup & hardware-fit badge -> onboardingShippingIpc -> preload onboardingShipping -> Settings Onboarding Step 1.",
  },
  {
    id: "betaReportDrawer",
    status: "mounted",
    coreModule: "src/core/betaReport.ts",
    daemonOrMainModule: "src/main/settingsHandlers/onboardingShippingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "beta-report:preview",
    mainChannelConst: "ONBOARDING_SHIPPING_IPC_CHANNELS.betaReportPreview",
    preloadSymbol: "onboardingShipping",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/betaReportDrawer.ts",
    domAnchors: ["beta-report-drawer-section", "beta-report-json-preview"],
    notes: "Mounted v6.1 Track 2: unified scrubbed Beta Report drawer -> onboardingShippingIpc -> preload onboardingShipping -> Settings Updates & Diagnostics drawer.",
  },
  {
    id: "actionPreview",
    status: "mounted",
    coreModule: "src/core/savedTaskPreview.ts",
    daemonOrMainModule: "src/core/savedTaskRun.ts",
    mainIpcModule: "src/main/approvalPreviewIpc.ts",
    preloadModule: "src/preload/index.ts",
    preloadChannel: "approvalPreview:declassify-target-once",
    mainChannelConst: "APPROVAL_PREVIEW_IPC_CHANNELS.declassifyTargetOnce",
    preloadSymbol: "approvalPreview",
    uiOrCliOrMobileSurface: "src/renderer/src/main/permissionController.ts",
    domAnchors: [
      "permission-impact-card",
      "permission-trust-target-once",
      "taint-provenance-drawer",
      "approval-budget-card",
    ],
    notes: "Mounted v6.1 Track 1: 4-row ActionPreview impact & counterfactual diff cards, plain-English IFC provenance drawer, 2m/1-use single-target declassification, and deterministic 3/turn & 6/episode approval budget circuit breaker.",
  },
  {
    id: "webMcp",
    status: "mounted",
    coreModule: "src/core/webMcpBridge.ts",
    daemonOrMainModule: "src/daemon/handlers/roomProtocolsHandlers.ts",
    mainIpcModule: "src/main/webMcpIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "webmcp:status",
    mainChannelConst: "WEBMCP_IPC_CHANNELS.status",
    preloadSymbol: "webMcp",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/browserTools.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-browser", "panel-browser"],
    notes: "Mounted v6.1 Track 1: Chrome 150+ WebMCP (document.modelContext ?? navigator.modelContext + declarative HTML <form toolname=...>) policy bridge -> webMcpIpc -> preload webMcp -> Workbench Browser Tools inspector.",
  },
  {
    id: "matter",
    status: "mounted",
    coreModule: "src/core/matter14Local.ts",
    daemonOrMainModule: "src/daemon/handlers/roomProtocolsHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/smartHomeDreamingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:matter-status",
    mainChannelConst: "SMART_HOME_DREAMING_IPC_CHANNELS.matterStatus",
    preloadSymbol: "smartHomeMatter",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/smartHomeMatterController.ts",
    domAnchors: [
      "smart-home-matter-root",
      "matter-pairing-code",
      "matter-commission-btn",
      "matter-experimental-cameras",
    ],
    notes: "Mounted v6.2 Track 2: real pure-Node @matter/main + @matter/nodejs Matter 1.4 controller (+ off-by-default experimental 1.5.1 RAM-only cameras) -> roomProtocolsHandlers + smartHomeDreamingIpc -> preload smartHomeMatter -> Settings Smart Home (Matter) panel.",
  },
  {
    id: "dreaming3",
    status: "mounted",
    coreModule: "src/core/dreaming3Compartments.ts",
    daemonOrMainModule: "src/daemon/handlers/dreaming3PccHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/smartHomeDreamingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:dreaming3-status",
    mainChannelConst: "SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Status",
    preloadSymbol: "dreaming3",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/dreamingCompartmentsController.ts",
    domAnchors: [
      "dreaming3-compartments-root",
      "dreaming3-enabled-toggle",
      "dreaming3-audit-badge",
      "dreaming3-compartments-list",
    ],
    notes: "Mounted v6.2 Track 2: real local PyTorch QLoRA + DurableUn BF16->INT4 audited skills/style compartments -> dreaming3PccHandlers + smartHomeDreamingIpc -> preload dreaming3 -> Settings Dreaming & Compartments panel.",
  },
  {
    id: "household",
    status: "mounted",
    coreModule: "src/core/household.ts",
    daemonOrMainModule: "src/daemon/handlers/roomProtocolsHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/householdRoomsIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:household-status",
    mainChannelConst: "HOUSEHOLD_ROOMS_IPC_CHANNELS.status",
    preloadSymbol: "householdRooms",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/householdRoomsController.ts",
    domAnchors: [
      "household-rooms-root",
      "hh-guest-mode-toggle",
      "hh-enroll-member-btn",
      "hh-diarization-consent",
    ],
    notes: "Mounted v6.3 Track 1: CPU CAM++ / 80-bin log-Mel Fbank speaker attribution, opt-in CC-BY-4.0 pyannote diarization, 4-partition HKDF household memory vault -> roomProtocolsHandlers + householdRoomsIpc -> preload householdRooms -> Settings Household & Rooms panel (+ Android Companion helper).",
  },
  {
    id: "reachyMini",
    status: "mounted",
    coreModule: "src/core/reachyMiniAdapter.ts",
    daemonOrMainModule: "src/daemon/handlers/reachyMiniHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/continuityReachyIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:continuity-reachy-status",
    mainChannelConst: "CONTINUITY_REACHY_IPC_CHANNELS.status",
    preloadSymbol: "continuityReachy",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/reachyEmbodimentController.ts",
    domAnchors: [
      "continuity-4device-root",
      "reachy-embodiment-root",
      "reachy-estop-btn",
      "reachy-gaze-follow-toggle",
    ],
    notes: "Mounted v6.3 Track 2: Reachy Mini 9-DoF embodiment (offline_sim/usb_serial/pinned_mtls_lan, fail-safe Physical E-Stop even while vault is locked, torque/pose clamps, gaze-follow) + 4-Device Continuity Lease Ledger -> reachyMiniHandlers + continuityReachyIpc -> preload continuityReachy -> Settings Devices & Embodiment panel.",
  },
  {
    id: "projectKnowledgeGraph",
    status: "mounted",
    coreModule: "src/core/projectKnowledgeGraph.ts",
    daemonOrMainModule: "src/daemon/handlers/projectGraphHandlers.ts",
    mainIpcModule: "src/main/projectGraphIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "project-graph:snapshot",
    mainChannelConst: "PROJECT_GRAPH_IPC_CHANNELS.snapshot",
    preloadSymbol: "projectGraph",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/projectTimelineGraph.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-project-graph", "panel-project-graph"],
    notes: "Mounted v6.4 Track 1: Bi-Temporal Project & Codebase Knowledge Graph (owner_projects, Graphiti + RepoGraph AST local MCP) + Contingent L0-L3 Fading-Scaffolding & Anti-Collapse -> projectGraphHandlers + projectGraphIpc -> preload/workbench.ts projectGraph -> Workbench Project Timeline & Graph tab.",
  },
  {
    id: "a2aFleet",
    status: "mounted",
    coreModule: "src/core/a2aFleetOrchestrator.ts",
    daemonOrMainModule: "src/daemon/handlers/a2aFleetHandlers.ts",
    mainIpcModule: "src/main/a2aFleetIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "a2a-fleet:status",
    mainChannelConst: "A2A_FLEET_IPC_CHANNELS.status",
    preloadSymbol: "a2aFleet",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/fleetDagPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-fleet", "panel-fleet"],
    notes: "Mounted v6.4 Track 2: cross-machine AAIF A2A + MCP Personal Fleet Orchestrator (signed Ed25519 Agent Cards, pre-transmit pinned-mTLS HTTPS, Mission DAG execution, local Owner + Phone/Watch CrossDeviceApprovalToken write gate, 0-orphan crash recovery) -> a2aFleetHandlers + a2aFleetIpc -> preload workbench a2aFleet -> Workbench Personal Fleet DAG tab.",
  },
  {
    id: "smartTurnV3",
    status: "mounted",
    coreModule: "src/core/voice/smartTurnOnnx.ts",
    daemonOrMainModule: "src/main/voiceControl.ts",
    mainIpcModule: "src/main/settingsHandlers/voiceHardwareIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "voice:smart-turn-status",
    mainChannelConst: "NATIVE_VOICE_IPC_CHANNELS.smartTurnStatus",
    preloadSymbol: "smartTurn",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/smartTurnController.ts",
    domAnchors: [
      "smart-turn-root",
      "smart-turn-session-badge",
      "smart-turn-threshold-slider",
      "smart-turn-hold-nod-toggle",
    ],
    notes: "Mounted v7.0 Track 2: pinned pipecat-ai/smart-turn-v3 (BSD-2-Clause, lazy onnxruntime-node Whisper 80-mel log-mel) + hesitation hold (>600 ms) subtle avatar nods -> voiceControl + voiceHardwareIpc -> preload/settings.ts smartTurn -> Settings Voice & Latency card.",
  },
  {
    id: "deferredToolCatalog",
    status: "mounted",
    coreModule: "src/core/deferredToolCatalog.ts",
    daemonOrMainModule: "src/core/brain.ts",
    mainIpcModule: "src/main/toolCatalogIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "tool-catalog:snapshot",
    mainChannelConst: "TOOL_CATALOG_IPC_CHANNELS.snapshot",
    preloadSymbol: "toolCatalog",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/toolCatalogPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-tool-catalog", "panel-tool-catalog"],
    notes: "Mounted v7.0 Track 2: 2-tier immutable deferred tool scaling (45 -> 200+ tools in <2,200 Tier-0 prefix tokens, hybrid BM25 + ScaleMCP TDWA, 100% grammarGuard + guarded() + MCP10 + ToolSequenceGuard + ShadowIfcTracker enforcement on invoke_tool) -> brain + toolCatalogIpc -> preload/workbench.ts toolCatalog -> Workbench Tool Catalog & Search tab.",
  },
  {
    id: "ttcKvTelemetry",
    status: "mounted",
    coreModule: "src/core/ttcRouter.ts",
    daemonOrMainModule: "src/main/studioToolsIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "studio:xray-ttc-kv-telemetry",
    preloadSymbol: "getTtcKvTelemetry",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/turnXray.ts",
    domAnchors: ["tab-xray", "panel-xray"],
    notes: "Mounted v7.0 Track 1: Adaptive TTC Difficulty Router (no_think/short_think/deep_verify), byte-identical immutable KV prefix (timings.cache_n reuse), Slot-0 flush guard, and unified --spec-type acceptance telemetry -> studioToolsIpc -> preload/workbench.ts getTtcKvTelemetry -> Workbench Turn X-Ray.",
  },
  {
    id: "proceduralSkillsV7",
    status: "mounted",
    coreModule: "src/core/proceduralSkillStore.ts",
    daemonOrMainModule: "src/daemon/handlers/memoryV7Handlers.ts",
    mainIpcModule: "src/main/memoryV7Ipc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:memory-v7-skill-ratify",
    mainChannelConst: "MEMORY_V7_IPC_CHANNELS.ratifySkill",
    preloadSymbol: "memoryV7",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryV7Controller.ts",
    domAnchors: [
      "memory-v7-root",
      "memory-v7-skills-section",
      "memory-v7-skills-list",
      "memory-v7-provenance-section",
    ],
    notes: "Mounted v7.1 Track 2: Zero-forgetting Memp dual-granularity procedural skill store (encrypted SQLite, WASI-0.3 IR dry-run, 2-failure auto-recalibration, <15 ms planning recall) -> memoryV7Handlers + memoryV7Ipc -> preload/settings.ts memoryV7 -> Settings Memory, Skills & Visual History panel.",
  },
  {
    id: "visualEpisodicMemoryV7",
    status: "mounted",
    coreModule: "src/core/memoryConnectors/screenTimeline.ts",
    daemonOrMainModule: "src/daemon/handlers/memoryV7Handlers.ts",
    mainIpcModule: "src/main/memoryV7Ipc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:memory-v7-visual-configure",
    mainChannelConst: "MEMORY_V7_IPC_CHANNELS.configureVisual",
    preloadSymbol: "memoryV7",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryV7Controller.ts",
    domAnchors: [
      "memory-v7-visual-section",
      "memory-v7-visual-enabled",
      "memory-v7-visual-thumbs-enabled",
      "memory-v7-forget-15m-btn",
      "memory-v7-forget-app-btn",
      "memory-v7-shred-visual-btn",
    ],
    notes: "Mounted v7.1 Track 2: Opt-in privacy-safe Visual Episodic Memory v2 (Default OFF, pre-gate, <2 ms 64-bit dHash dedup, dual on-device PII scrubbing, second opt-in AES-256-GCM <=256 MiB thumbnail ring, visual_episodic HKDF 7-surface erasure) -> memoryV7Handlers + memoryV7Ipc -> preload/settings.ts memoryV7 -> Settings Memory, Skills & Visual History panel.",
  },
  {
    id: "provenanceConflictReviewV7",
    status: "mounted",
    coreModule: "src/core/memoryProvenance.ts",
    daemonOrMainModule: "src/daemon/handlers/memoryV7Handlers.ts",
    mainIpcModule: "src/main/memoryV7Ipc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:memory-v7-conflict-resolve",
    mainChannelConst: "MEMORY_V7_IPC_CHANNELS.resolveConflict",
    preloadSymbol: "memoryV7",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/memoryV7Controller.ts",
    domAnchors: [
      "memory-v7-provenance-section",
      "memory-v7-provenance-summary",
      "memory-v7-stale-conflicts-summary",
      "memory-v7-stale-conflicts-list",
      "memory-v7-provenance-badges-list",
    ],
    notes: "Mounted v7.1 Track 1: 6-Class Structural Provenance Inspector ([OWNER:told], [HOUSEHOLD:*], [TOOL:verified], [QUOTED:third_party], [EXTERNAL:untrusted], [ASTRA:inferred]) + STALE Owner Conflict Review Diff (Accept Update / Keep Owner / Dismiss) + Encrypted SQLite HippoRAG-2/MemR3 -> memoryV7Handlers + memoryV7Ipc -> preload/settings.ts memoryV7 -> Settings Memory, Skills & Visual History panel.",
  },
  {
    id: "truthfulnessCalibrationV73",
    status: "mounted",
    coreModule: "src/core/onnxSpanVerifier.ts",
    daemonOrMainModule: "src/daemon/bootstrap/brainAndSubsystems.ts",
    mainIpcModule: "src/main/settingsHandlers/truthfulnessIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "truthfulness:status",
    mainChannelConst: "TRUTHFULNESS_IPC_CHANNELS.getStatus",
    preloadSymbol: "truthfulness",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/truthfulnessController.ts",
    domAnchors: [
      "truthfulness-calibration-root",
      "truthfulness-onnx-badge",
      "truthfulness-onnx-toggle",
      "truthfulness-singlepass-toggle",
      "truthfulness-alpha-slider",
      "truthfulness-inflation-slider",
      "truthfulness-antisyc-select",
      "truthfulness-gbnf-toggle",
    ],
    notes: "Mounted v7.3 Track 2: Real CPU ONNX span verifier (pinned nli-deberta-v3-xsmall-ONNX, Apache-2.0, O_NOFOLLOW + SHA-256), single-pass split-conformal abstention (α=0.05, ≤ 3% abstention inflation ceiling), non-receipt anti-sycophancy stance policy & prefix GBNF mood-tag grammar -> truthfulnessIpc -> preload/settings.ts truthfulness -> Settings Truthfulness & Calibration card.",
  },
  {
    id: "subWorkerCowDiffV72",
    status: "mounted",
    coreModule: "src/core/missionSubWorkers.ts",
    daemonOrMainModule: "src/daemon/handlers/subWorkerCowHandlers.ts",
    mainIpcModule: "src/main/subWorkerCowIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "subworker-cow:approve-apply",
    mainChannelConst: "SUBWORKER_COW_IPC_CHANNELS.approveApply",
    preloadSymbol: "subWorkerCow",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/subWorkerCowDiff.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-subworkers", "panel-subworkers"],
    notes: "Mounted v7.2 Track 2: 11-dimension monotonic confinement (child <= parent <1ms + Z3 SMT), confined research/CoW bwrap build_fix/staging ui_verify sub-workers, real wasmtime 51+ WASI-0.3 CodeAct runner with value-level IFC sink blocking, and <100ms abortAll -> subWorkerCowHandlers + subWorkerCowIpc -> preload/workbench.ts subWorkerCow -> Workbench Sub-Worker & CoW Diff tab.",
  },
  {
    id: "computerUseGroundingV72",
    status: "mounted",
    coreModule: "src/core/actionTransaction.ts",
    daemonOrMainModule: "src/daemon/bootstrap/companionAndReach.ts",
    mainIpcModule: "src/main/computerUseIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "computer-use:run-self-test",
    mainChannelConst: "COMPUTER_USE_IPC_CHANNELS.runSelfTest",
    preloadSymbol: "computerUse",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/computerUsePanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-computer-use", "panel-computer-use", "groundingTier"],
    notes: "Mounted v7.2 Track 1: Native Rust Linux AT-SPI2 + Wayland ConnectToEIS / uinput (hands/linux-hands-native), 2-pass coarse-to-fine native-DPI 4K visual grounding + SPDX-audited GTA1-7B / UI-TARS-1.5-7B / OpenCUA-7B pins + 0 HiDPI drift, closed-loop <150ms ActionTransaction + CoW rollback -> companionAndReach + computerUseIpc -> preload/workbench.ts computerUse -> Workbench Computer Use & Grounding tab & Settings Senses grounding tier.",
  },
  {
    id: "visionScopeTaintV73",
    status: "mounted",
    coreModule: "src/core/deltaVisionEngine.ts",
    daemonOrMainModule: "src/daemon/handlers/visionVpiHandlers.ts",
    mainIpcModule: "src/main/visionVpiIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "vision-vpi:clear-taint",
    mainChannelConst: "VISION_VPI_IPC_CHANNELS.clearTaint",
    preloadSymbol: "visionVpi",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/visionScopeTaint.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-vision-vpi", "panel-vision-vpi"],
    notes: "Mounted v7.3 Track 1: Two-Stage Change-Gated Continuous Delta-Vision (Stage 0 64x36 CPU luma + OS event triggers, HARD Game-Mode 0 fps + 0 MiB VLM sidecar unload, Stage 1 libmtmd describeFrameWindow 640px/1280px) & Structural VPI-Bench Quarantine (dual-slot schema, NFKC/ZWSP/BiDi & spoofed badge stripping, DOM/a11y vs. OCR contrast-anomaly detector, Brain + ShadowIfcTracker visionTainted latch) -> visionVpiHandlers + visionVpiIpc -> preload/workbench.ts visionVpi -> Workbench Vision Scope & Taint tab.",
  },
  {
    id: "banditProactivityV74",
    status: "mounted",
    coreModule: "src/core/proactiveInterruptionController.ts",
    daemonOrMainModule: "src/daemon/handlers/proactivityV7Handlers.ts",
    mainIpcModule: "src/main/proactivityV7Ipc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:proactivity-v7-reset",
    mainChannelConst: "PROACTIVITY_V7_IPC_CHANNELS.resetPolicy",
    preloadSymbol: "proactivityV7",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/proactivityController.ts",
    domAnchors: [
      "proactivity-adaptation-root",
      "proactivity-policy-badge",
      "proactivity-drope-bounds",
      "proactivity-epsilon-select",
      "proactivity-hard-blocks",
      "proactivity-reward-table",
      "proactivity-evaluate-btn",
      "proactivity-reset-btn",
    ],
    notes: "Mounted v7.4 Track 1: Zero-PII interruption-log.enc Schema v2 (actionPropensity in [0.05,1.0], channelOptionsMask, postDeliveryResolution, p=1.0 on 100% of Game/Focus/Sleep/Farewell), regularized DR-OPE + anytime-valid LCB contextual bandit with eps<=0.05 safe exploration and <=10-reaction automatic rollback, hard anti-manipulation reward invariants (arXiv:2508.19258, mirrorGain<=0.35, EN/JA/ZH farewell dark-pattern guard) -> proactivityV7Handlers + proactivityV7Ipc -> preload/settings.ts proactivityV7 -> Settings Proactivity & Adaptation panel.",
  },
  {
    id: "vrmXrContinuityV74",
    status: "mounted",
    coreModule: "src/core/stationContinuityWs.ts",
    daemonOrMainModule: "src/core/station.ts",
    mainIpcModule: "src/main/settingsHandlers/vrmXrContinuityIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:vrm-xr-status",
    mainChannelConst: "VRM_XR_CONTINUITY_IPC_CHANNELS.status",
    preloadSymbol: "vrmXrContinuity",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/vrmXrContinuityController.ts",
    domAnchors: [
      "vrm-xr-continuity-root",
      "vrm-choreography-toggle",
      "vrm-gamemode-fallback-badge",
      "vrm-avsync-telemetry",
      "vrm-byo-neural-toggle",
      "vrm-byo-beat2-ack",
      "xr-hud-enabled-toggle",
      "xr-pconly-guard-badge",
      "xr-connection-status-line",
    ],
    notes: "Mounted v7.4 Track 2: 0-VRAM prosody-coupled VRM 1.0 choreography (|Delta_AV|<=30ms, 0 Hz idle settle, 1-frame Game-Mode fallback, 0 wrist/torso clipping, BYO GestureLSM/BEAT2 >=16GB/<=40W gate) + zero-XR station-client-core + isolated 2D xr-app Glimmer HUD + 5-endpoint xr_hud arbitration & fail-closed pcOnly guard -> stationContinuityWs/station -> vrmXrContinuityIpc -> preload/settings.ts vrmXrContinuity -> Settings Embodiment & XR Continuity panel.",
  },
  {
    id: "realtimeReflexV75",
    status: "mounted",
    coreModule: "src/core/reflexCompiler.ts",
    daemonOrMainModule: "src/daemon/handlers/realtimeReflexHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/realtimeReflexIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:realtime-reflex-status",
    mainChannelConst: "REALTIME_REFLEX_IPC_CHANNELS.status",
    preloadSymbol: "realtimeReflex",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/realtimeReflexController.ts",
    domAnchors: [
      "realtime-reflex-root",
      "reflex-estop-btn",
      "reflex-clear-estop-btn",
      "reflex-wayland-tier",
      "reflex-intent-lease-badge",
      "reflex-anticheat-badge",
      "reflex-hud-overlay-toggle",
      "reflex-telemetry-line",
      "reflex-hud-overlay",
    ],
    notes: "Mounted v7.5 Track 2: Independent Rust hands/astra-reflex System-0 engine (dynamic ORT/CUDA Graph + NVOF/Kalman + Tier-A ReflexGraph + Tier-B WASI-0.3 50k fuel/4MiB) + System-1 Qwen3.5-0.8B 1-4 tok GBNF Action DSL & NightWatch-0.8B watcher + Brain Reflex Compiler -> realtimeReflexHandlers + realtimeReflexIpc -> preload/settings.ts realtimeReflex & preload/index.ts reflexHud -> Settings Real-Time Reflex & Input panel + Stage HUD latency overlay.",
  },
  {
    id: "pqcTlsTransportV80",
    status: "mounted",
    coreModule: "src/core/pqcTls.ts",
    daemonOrMainModule: "src/daemon/handlers/configRecoveryHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/sovereignRecoveryIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:sovereign-recovery-pqc-diagnostic",
    mainChannelConst: "SOVEREIGN_RECOVERY_IPC_CHANNELS.pqcDiagnostic",
    preloadSymbol: "sovereignRecovery",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/sovereignRecoveryPanel.ts",
    domAnchors: [
      "sovereign-recovery-root",
      "sovereign-pqc-badge",
      "sovereign-pqc-diag-btn",
      "sovereign-pqc-diag-output",
    ],
    notes: "Mounted v8.0 Track 1: Hybrid PQC TLS 1.3 (X25519MLKEM768) fail-closed transport guard + fragmented ClientHello diagnostic wired across Station, HomeCluster, A2A, PAIR LAN offload, and pinned Connectors -> configRecoveryHandlers + sovereignRecoveryIpc -> preload/settings.ts sovereignRecovery -> Settings Sovereign Recovery & PQC Transport panel.",
  },
  {
    id: "slip39SovereignRecoveryV80",
    status: "mounted",
    coreModule: "src/core/slip39Recovery.ts",
    daemonOrMainModule: "src/daemon/handlers/configRecoveryHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/sovereignRecoveryIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:sovereign-recovery-slip39-generate",
    mainChannelConst: "SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39Generate",
    preloadSymbol: "sovereignRecovery",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/sovereignRecoveryPanel.ts",
    domAnchors: [
      "sovereign-anlife-hybrid-panel",
      "sovereign-anlife-export-btn",
      "sovereign-anlife-verify-btn",
      "sovereign-slip39-panel",
      "sovereign-slip39-generate-btn",
      "sovereign-slip39-verify-btn",
      "sovereign-slip39-restore-btn",
    ],
    notes: "Mounted v8.0 Track 1: Hybrid X25519+ML-KEM-768 .anlife v2 archive encryption + spec-compliant two-level SLIP-0039 Shamir recovery shards (1,024-word wordlist, RS1024 checksum, GF(256) Lagrange, 4-round Feistel PBKDF2, zero cloud escrow) -> configRecoveryHandlers + sovereignRecoveryIpc -> preload/settings.ts sovereignRecovery -> Settings Sovereign Recovery & PQC Transport panel.",
  },
  {
    id: "hardwarePresenceAuthV80",
    status: "mounted",
    coreModule: "src/core/hardwarePresenceAuth.ts",
    daemonOrMainModule: "src/daemon/handlers/hardwareAuthConciergeHandlers.ts",
    mainIpcModule: "src/main/hardwareAuthConciergeIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "hardware-auth-sdjwt:verify-presence",
    mainChannelConst: "HARDWARE_AUTH_SDJWT_IPC_CHANNELS.verifyPresence",
    preloadSymbol: "credentials",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/credentialDisclosurePanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-credentials", "panel-credentials"],
    notes: "Mounted v8.0 Track 2: W3C WebAuthn Level 3 (prf HKDF-SHA256 KEK derivation + RFC 8949 CBOR/COSE ES256/Ed25519/RS256 + single-use challenge + UV=1 + monotonic signCount + fail-closed hardware lock non-bypass + real OS TPM/FIDO2/WinHello/Secure Enclave probe) persisted in hardware-presence-auth.enc -> hardwareAuthConciergeHandlers + hardwareAuthConciergeIpc -> preload/workbench.ts credentials -> Workbench Credentials & Presence tab.",
  },
  {
    id: "sdJwtConciergeV80",
    status: "mounted",
    coreModule: "src/core/sdJwtConcierge.ts",
    daemonOrMainModule: "src/daemon/handlers/hardwareAuthConciergeHandlers.ts",
    mainIpcModule: "src/main/hardwareAuthConciergeIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "hardware-auth-sdjwt:present-credential",
    mainChannelConst: "HARDWARE_AUTH_SDJWT_IPC_CHANNELS.presentCredential",
    preloadSymbol: "credentials",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/credentialDisclosurePanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-credentials", "panel-credentials"],
    notes: "Mounted v8.0 Track 2: Live IETF RFC 9901 SD-JWT (dc+sd-jwt/vc+sd-jwt, ES256 IEEE P1363 & EdDSA, 128-bit salted SHA-256 _sd + decoys, mandatory kb+jwt holder binding with optional WebAuthn UV=1 presence gate, 0-undisclosed-claim wire leak audit) wired into ExternalConcierge & persisted in concierge-sdjwt-vault.enc -> hardwareAuthConciergeHandlers + hardwareAuthConciergeIpc -> preload/workbench.ts credentials -> Workbench Credentials & Presence tab.",
  },
  {
    id: "thinkerTalkerDuplexV81",
    status: "mounted",
    coreModule: "src/core/voice/thinkerTalkerDuplex.ts",
    daemonOrMainModule: "src/daemon/handlers/voiceAudioHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/voiceHardwareIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "voice:duplex-status",
    mainChannelConst: "NATIVE_VOICE_IPC_CHANNELS.duplexVoiceStatus",
    preloadSymbol: "duplexVoice",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/smartTurnController.ts",
    domAnchors: [
      "duplex-voice-root",
      "duplex-speech-probe-badge",
      "duplex-talker-backend-badge",
      "duplex-shmem-badge",
      "duplex-latency-badge",
      "duplex-endpoint-input",
      "duplex-probe-btn",
      "duplex-hibiki-optin-toggle",
      "duplex-noisy-fallback-toggle",
      "duplex-status-line",
    ],
    notes: "Mounted v8.1 Track 1: Policy-Split Thinker-Talker Full-Duplex Voice (ShadowIfc acoustic provenance + MCP10 dual-gate + GBNF immutability, policy-cleared prosody stream, live /v1/audio/speech capability probe + HTTP PCM streaming with BYO Hibiki/Mimi CC-BY-4.0 opt-in default OFF + Apache-2.0 streaming PCM cascade fallback, Gander task_resolve + Sage-Interaction async delegation + Realtime-Venus <|turn_eos|> <40 ms barge-in over ShmemControlPlane, noisy-room >1.0 pt auto-fallback kill criterion) -> voiceAudioHandlers + voiceHardwareIpc -> preload/settings.ts duplexVoice -> Settings Full-Duplex Thinker-Talker Voice card.",
  },
  {
    id: "xrAmbientGestureBusV81",
    status: "mounted",
    coreModule: "src/core/xrAmbientGestureBus.ts",
    daemonOrMainModule: "src/daemon/handlers/spatialMemoryHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/vrmXrContinuityIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:vrm-xr-configure",
    mainChannelConst: "VRM_XR_CONTINUITY_IPC_CHANNELS.configure",
    preloadSymbol: "vrmXrContinuity",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/vrmXrContinuityController.ts",
    domAnchors: [
      "spatial-memory-xr-gestures-root",
      "xr-ambient-gestures-toggle",
      "xr-ambient-min-dwell-input",
      "xr-ambient-min-confidence-input",
      "xr-ambient-latency-badge",
      "xr-ambient-pconly-blocks",
      "xr-ambient-last-gesture-line",
    ],
    notes: "Mounted v8.1 Track 2: Abstract OpenXR Gaze/Pinch Ambient Micro-Gesture Input Bus (gaze_dwell>=250ms, hand_pinch, double_pinch, head_nod_dismiss + reserved emg_pinch/emg_flick, monotonic replay defense, <300ms silent HUD dismiss/snooze/confirm_safe over X25519MLKEM768 TLS WS, fail-closed 403 pcOnly refusal) -> stationContinuityWs + spatialMemoryHandlers + vrmXrContinuityIpc -> preload/settings.ts vrmXrContinuity -> Settings Spatial Memory & XR Ambient Gestures UI.",
  },
  {
    id: "spatialObjectMemoryV81",
    status: "mounted",
    coreModule: "src/core/spatialObjectMemory.ts",
    daemonOrMainModule: "src/daemon/handlers/spatialMemoryHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/vrmXrContinuityIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:vrm-xr-spatial-erase",
    mainChannelConst: "VRM_XR_CONTINUITY_IPC_CHANNELS.spatialErase",
    preloadSymbol: "vrmXrContinuity",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/vrmXrContinuityController.ts",
    domAnchors: [
      "spatial-memory-xr-gestures-root",
      "spatial-zero-raw-video-badge",
      "spatial-gamemode-pause-badge",
      "spatial-memory-enabled-toggle",
      "spatial-objects-list",
      "spatial-zone-input",
      "spatial-erase-zone-btn",
      "spatial-wipe-all-btn",
    ],
    notes: "Mounted v8.1 Track 2: Local-Only Encrypted 3D Semantic Object-Memory SQLite store (spatial-object-memory.enc via node:sqlite + EncryptedStore, Default OFF, 0 cold-boot writes, 0 plaintext bytes on disk, hardcoded Zero-Raw-Video-Retention with RAM keyframe zeroization, Game-Mode Hard Pause, and atomic 7-surface ErasureCascade integration) -> spatialMemoryHandlers + vrmXrContinuityIpc -> preload/settings.ts vrmXrContinuity -> Settings Spatial Memory & XR Ambient Gestures UI.",
  },
  {
    id: "executionEngineProfileV82",
    status: "mounted",
    coreModule: "src/core/executionEngineProfile.ts",
    daemonOrMainModule: "src/daemon/handlers/executionEngineHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/computeAudioIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:execution-engine-select",
    mainChannelConst: "EXECUTION_ENGINE_IPC_CHANNELS.select",
    preloadSymbol: "computeAudio",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/computeSentinelPanel.ts",
    domAnchors: [
      "execution-engine-root",
      "ee-active-badge",
      "ee-fallback-badge",
      "ee-profile-select",
      "ee-probe-btn",
      "ee-apply-btn",
      "ee-status-line",
      "ee-caps-list",
      "ee-gates-list",
      "ee-audit-list",
    ],
    notes: "Mounted v8.2 Track 1: Execution Engine profile resolver & fail-closed block-diffusion graduation gate (live llama-server --help/--version capability probe, speculative-ar-default fallback enforcement, SPDX pin audit for RWKV-7/Fast-dLLM v2/LLaDA 2.0) -> executionEngineHandlers + computeAudioIpc -> preload/settings.ts computeAudio.executionEngine -> Settings Compute -> Execution Engine UI.",
  },
  {
    id: "lumineSecondThoughtV82",
    status: "mounted",
    coreModule: "src/core/lumineSecondThought.ts",
    daemonOrMainModule: "src/daemon/handlers/executionEngineHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/computeAudioIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:execution-engine-second-thought",
    mainChannelConst: "EXECUTION_ENGINE_IPC_CHANNELS.secondThought",
    preloadSymbol: "computeAudio",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/computeSentinelPanel.ts",
    domAnchors: [
      "execution-engine-root",
      "ee-lumine-line",
      "ee-second-thought-toggle",
      "ee-second-thought-selftest-btn",
      "ee-second-thought-line",
    ],
    notes: "Mounted v8.2 Track 1: Wave 3 Lumine 2 streaming optimizations (SASH sliding-anchor state budgeter, FP8-or-q8_0 KV negotiation, chained T=4 MTP, 4K action-vocabulary trie GBNF shortlist, AOT warmup) + Second Thought idle-window read-only parallel speculation (ShadowIfc read_only_safe sink enforcement, 0 committed side effects, mismatch/barge-in/vault-lock/Game-Mode abort) -> executionEngineHandlers + computeAudioIpc -> preload/settings.ts computeAudio.executionEngine -> Settings Compute -> Execution Engine UI.",
  },
  {
    id: "rwkvRecurrentProfileV82",
    status: "mounted",
    coreModule: "src/core/rwkvRecurrentProfile.ts",
    daemonOrMainModule: "src/daemon/handlers/executionEngineHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/computeAudioIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:execution-engine-rwkv-clear",
    mainChannelConst: "EXECUTION_ENGINE_IPC_CHANNELS.clearRwkv",
    preloadSymbol: "computeAudio",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/computeSentinelPanel.ts",
    domAnchors: [
      "execution-engine-root",
      "ee-rwkv-clear-btn",
      "ee-rwkv-line",
      "ee-rwkv-snapshots-list",
    ],
    notes: "Mounted v8.2 Track 1: Opt-in RWKV-7 (Apache-2.0) O(1)-VRAM infinite-context recurrent profile (GGUF header verifier, constant-size recurrent state modeling across 16K..1M tokens, encrypted rwkv-state-snapshots.enc via EncryptedStore with 0 plaintext bytes, 0 cold-boot writes, 1-bit tamper rejection, and Buffer.fill(0) zeroization on unload/vault-lock) -> executionEngineHandlers + computeAudioIpc -> preload/settings.ts computeAudio.executionEngine -> Settings Compute -> Execution Engine UI.",
  },
  {
    id: "homeClusterPrimaRpcV82",
    status: "mounted",
    coreModule: "src/core/primaClusterAdapter.ts",
    daemonOrMainModule: "src/daemon/handlers/homeClusterHandlers.ts",
    mainIpcModule: "src/main/homeClusterIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "home-cluster:add-peer",
    mainChannelConst: "HOME_CLUSTER_IPC_CHANNELS.addPeer",
    preloadSymbol: "homeCluster",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/homeClusterPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-home-cluster", "panel-home-cluster"],
    notes: "Mounted v8.2/P1 #5: Zero-Python Cross-OS Home-Cluster Routing & Pinned LAN Peer Configuration (real llama-server / rpc-server / prima.cpp / external BYO mlx.distributed+JACCL & exo over X25519MLKEM768 TLS 1.3 DER SHA-256 pinned TLS, real local host GPU telemetry, zero fake loopback rings or synthetic tokens, SSRF/mDNS/exo-spawn refusal) -> homeClusterHandlers + homeClusterIpc -> preload/workbench.ts homeCluster -> Workbench Home Cluster Topology & Thermal tab.",
  },
  {
    id: "clusterFailoverCircuitBreakerV82",
    status: "mounted",
    coreModule: "src/core/clusterFailover.ts",
    daemonOrMainModule: "src/daemon/handlers/homeClusterHandlers.ts",
    mainIpcModule: "src/main/homeClusterIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "home-cluster:reset-circuit",
    mainChannelConst: "HOME_CLUSTER_IPC_CHANNELS.resetCircuit",
    preloadSymbol: "homeCluster",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/homeClusterPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-home-cluster", "panel-home-cluster"],
    notes: "Mounted v8.2/P1 #5: Local-First SQLite Circuit-Breaker Failover Controller wired into ModelRouter (node:sqlite sealed in cluster-failover.enc with 0 plaintext bytes and 0 cold-boot writes, <2.0 s mid-generation TCP RST failover from real OpenAI-compat PQC-TLS SSE peer to Astra's real local inference backend with 0 synthetic tokens, 0 corrupted tool calls, and 0 MCP10 violations, rolling 1-hour >2 failover/thermal auto-disable quarantined_circuit_open with post-cooldown user reset) -> homeClusterHandlers + homeClusterIpc -> preload/workbench.ts homeCluster -> Workbench Home Cluster Topology & Thermal tab.",
  },
  {
    id: "durableHtnMissionsV83",
    status: "mounted",
    coreModule: "src/core/durableHtnEngine.ts",
    daemonOrMainModule: "src/daemon/handlers/durableHtnHandlers.ts",
    mainIpcModule: "src/main/durableHtnIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "durable-htn:create-mission",
    mainChannelConst: "DURABLE_HTN_IPC_CHANNELS.createMission",
    preloadSymbol: "durableHtn",
    uiOrCliOrMobileSurface: "src/renderer/src/mission-control/durableHtnPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-missions", "panel-missions"],
    notes: "Mounted v8.3 Track 1: SQLite-WAL Multi-Hour Durable HTN Missions (durable-htn-missions.enc via EncryptedStore with 0 plaintext bytes and 0 cold-boot writes, Ed25519-signed Verifiable Mission Envelopes, <=15m fresh-context capability-attenuated leaf workers, atomic idempotency_keys + side_effect_ledger surviving real SIGKILL with 0 duplicates, >=3 hash loop breaker + bounded replanning, AWAITING_USER_APPROVAL irreversibility suspend gates, CoW write-bounds Kill Criterion) -> durableHtnHandlers + durableHtnIpc -> preload/workbench.ts durableHtn -> Mission Control Durable HTN Missions & Lookahead panel.",
  },
  {
    id: "signedMissionEnvelopeV83",
    status: "mounted",
    coreModule: "src/core/missionEnvelope.ts",
    daemonOrMainModule: "src/daemon/handlers/durableHtnHandlers.ts",
    mainIpcModule: "src/main/durableHtnIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "durable-htn:reconcile-mission",
    mainChannelConst: "DURABLE_HTN_IPC_CHANNELS.reconcileMission",
    preloadSymbol: "durableHtn",
    uiOrCliOrMobileSurface: "src/renderer/src/mission-control/durableHtnPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-missions", "panel-missions"],
    notes: "Mounted v8.3 Track 1: Ed25519-Signed Verifiable Mission Envelopes (canonical JSON Ed25519 sign/verify on start, resume, and leaf-worker dispatch, <=8h duration cap, <=3 retries/node, symlink-resolved CoW allowedWriteRoots enforcement with ENVELOPE_WRITE_OUT_OF_BOUNDS fail-closed rejection) -> durableHtnHandlers + durableHtnIpc -> preload/workbench.ts durableHtn -> Mission Control Durable HTN Missions & Lookahead panel.",
  },
  {
    id: "webDreamerLookaheadV83",
    status: "mounted",
    coreModule: "src/core/webDreamerLookahead.ts",
    daemonOrMainModule: "src/daemon/handlers/durableHtnHandlers.ts",
    mainIpcModule: "src/main/durableHtnIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "durable-htn:run-lookahead-preview",
    mainChannelConst: "DURABLE_HTN_IPC_CHANNELS.runLookaheadPreview",
    preloadSymbol: "durableHtn",
    uiOrCliOrMobileSurface: "src/renderer/src/mission-control/durableHtnPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-missions", "panel-missions"],
    notes: "Mounted v8.3 Track 1: Advisory <800 ms WebDreamer/WMA Pre-Action Consequence Lookahead strictly for irreversible external web/GUI/MCP actions (bypassing local code/FS mutations where CoW sandboxes remain sole verifier), rendered inside ActionPreview cards + Mission Control Durable HTN panel with rolling Brier calibration auto-disable (>0.25) -> durableHtnHandlers + durableHtnIpc -> preload/workbench.ts durableHtn.",
  },
  {
    id: "vharnessTapKernelV90",
    status: "mounted",
    coreModule: "src/core/vharnessKernel.ts",
    daemonOrMainModule: "src/daemon/handlers/vharnessHandlers.ts",
    mainIpcModule: "src/main/vharnessIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "vharness:run-self-test",
    mainChannelConst: "VHARNESS_IPC_CHANNELS.runSelfTest",
    preloadSymbol: "vharness",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/vharnessAuditPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-vharness", "panel-vharness"],
    notes: "Mounted v9.0 Track 1: Verus-verified Rust astra-vharness-kernel microkernel (44 verified items, 0 errors, 0 admit/assume, Kani FFI bounds harnesses, <1.5 ms p95 verification) + immutable SHA-256-pinned Lean 4 TAP proof-carrying action tickets + C-Trace enforcement wired into Brain/ToolHost and DurableHtnEngine + encrypted vharness-audit.enc -> vharnessHandlers + vharnessIpc -> preload/workbench.ts vharness -> Workbench Kernel & Proof Ticket Audit tab.",
  },
  {
    id: "projectLoraAdaptersV91",
    status: "mounted",
    coreModule: "src/core/projectLoraAdapters.ts",
    daemonOrMainModule: "src/daemon/handlers/projectLoraDgmHandlers.ts",
    mainIpcModule: "src/main/projectLoraDgmIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "project-lora-dgm:forget-adapter",
    mainChannelConst: "PROJECT_LORA_DGM_IPC_CHANNELS.forgetAdapter",
    preloadSymbol: "projectLoraDgm",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/skillEvolutionDgmPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-skill-evolution-dgm", "panel-skill-evolution-dgm"],
    notes: "Mounted v9.1 Track 1: Tier-0 frozen quantized base + Tier-1 per-project deletable .lora adapters (manifest-pinned baseModelSha256, projectScopeId, provenance <= INTERNAL_PROJECT, fail-closed PII/private-fact gate, <200 ms llama-server /lora-adapters hot-swap, random+zero+unlink cryptographic shred + 7-surface erasure -> 0% canary recall across BF16/Q4_K_M/IQ4_XS, encrypted project-lora-adapters.enc with 0 cold-boot writes) -> projectLoraDgmHandlers + projectLoraDgmIpc -> preload/workbench.ts projectLoraDgm -> Workbench Project LoRA & Skill Evolution tab.",
  },
  {
    id: "skillOnlyDgmV91",
    status: "mounted",
    coreModule: "src/core/skillOnlyDgm.ts",
    daemonOrMainModule: "src/daemon/handlers/projectLoraDgmHandlers.ts",
    mainIpcModule: "src/main/projectLoraDgmIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "project-lora-dgm:ratify-candidate",
    mainChannelConst: "PROJECT_LORA_DGM_IPC_CHANNELS.ratifyCandidate",
    preloadSymbol: "projectLoraDgm",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/skillEvolutionDgmPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-skill-evolution-dgm", "panel-skill-evolution-dgm"],
    notes: "Mounted v9.1 Track 1: Immutable-evaluator Skill-Only Darwinian Evolution strictly over declarative procedural skills, RepoGraph retrieval weights, and tool-routing heuristics (out-of-band 0o555 SHA-256-pinned evaluator verified pre- & post-eval with permanent halt on drift, 100% DGM Node-114 self-tampering quarantine, >=10% replay gain across 60 historical missions with 0 security regressions, exact approve/reject Owner ratification feeding live into Brain skill/tool-routing lookup, encrypted skill-dgm-archive.enc with 0 cold-boot writes) -> projectLoraDgmHandlers + projectLoraDgmIpc -> preload/workbench.ts projectLoraDgm -> Workbench Project LoRA & Skill Evolution tab.",
  },
  {
    id: "causalGroundSharedGroundV91",
    status: "mounted",
    coreModule: "src/core/sharedGroundLedger.ts",
    daemonOrMainModule: "src/daemon/handlers/causalGroundHandlers.ts",
    mainIpcModule: "src/main/causalGroundIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "causal-ground:run-self-test",
    mainChannelConst: "CAUSAL_GROUND_IPC_CHANNELS.runSelfTest",
    preloadSymbol: "causalGround",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/sharedGroundPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-shared-ground", "panel-shared-ground"],
    notes: "Mounted v9.1 Track 2: Selective CMI causal memory gating (<150 ms p95) wired live into Recall/HippoRAG/Brain + empirical CausalCompose tool-effect graph wired into Brain & DurableHtnEngine + inspectable symbolic Shared-Ground ledger (causal-ground.enc, zero covert profiling, editable=true/deletable=true, 7-surface erasure) + Adaptive Anti-Deskilling Agency Slider (config.companion.agencyMode in Settings & Brain) -> causalGroundHandlers + causalGroundIpc -> preload/workbench.ts causalGround -> Workbench Shared Ground & Causality tab.",
  },
  {
    id: "tb5RdmaBridgeV92",
    status: "mounted",
    coreModule: "src/core/tb5RdmaBridge.ts",
    daemonOrMainModule: "src/daemon/handlers/homeClusterHandlers.ts",
    mainIpcModule: "src/main/homeClusterIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "home-cluster:probe-tb5-host",
    mainChannelConst: "HOME_CLUSTER_IPC_CHANNELS.probeTb5Host",
    preloadSymbol: "homeCluster",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/homeClusterPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-home-cluster", "panel-home-cluster"],
    notes: "Mounted v9.2 Track 2: Zero-Python C++ mlx.distributed/JACCL TB5 RDMA Tensor-Parallel Bridge wired live into HomeClusterFabricManager, ClusterFailoverRouter, and ModelRouter alongside prima.cpp (honest rdma_active vs unavailable_on_host host probe, zero Python spawn enforcement, pre-transmit DER SHA-256 pinned X25519MLKEM768 mTLS dispatch with 0 bytes on MITM/downgrade and <2.0 s local failover) -> homeClusterHandlers + homeClusterIpc -> preload/workbench.ts homeCluster -> Workbench Home Cluster Topology & Thermal tab.",
  },
  {
    id: "sel4EdgeSupervisorV92",
    status: "mounted",
    coreModule: "src/core/sel4EdgeSupervisor.ts",
    daemonOrMainModule: "src/daemon/handlers/sel4EdgeHandlers.ts",
    mainIpcModule: "src/main/sel4EdgeIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "sel4-edge:trigger-policy-halt",
    mainChannelConst: "SEL4_EDGE_IPC_CHANNELS.triggerPolicyHalt",
    preloadSymbol: "sel4Edge",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/sel4EdgePanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-sel4-edge", "panel-sel4-edge"],
    notes: "Mounted v9.2 Track 2: Compiled pure-Rust no_std zero-unsafe seL4 Microkit Protection-Domain Edge Safety Supervisor (hands/astra-sel4-supervisor + microkit/astra_edge_supervisor.system + microkit/pd_entry.rs, <5 ms policy halt on forged/replayed/stale/out-of-envelope frames, 0 GPL kernel source, honest host_bridge_verified vs hardware_board_not_attached) wired live into AstraDaemon + VHarnessKernelSupervisor Tier-3 fail-closed halt gating + encrypted sel4-edge-supervisor.enc (0 cold-boot writes, 0 plaintext, cacheGeneration vault-lock safety) -> sel4EdgeHandlers + sel4EdgeIpc -> preload/workbench.ts sel4Edge -> Workbench seL4 Edge Supervisor tab.",
  },
  {
    id: "dualHeadOmniAndFastWeightShadowV92",
    status: "mounted",
    coreModule: "src/core/fastWeightShadowState.ts",
    daemonOrMainModule: "src/daemon/handlers/omniShadowHandlers.ts",
    mainIpcModule: "src/main/omniShadowIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "omni-shadow:run-self-test",
    mainChannelConst: "OMNI_SHADOW_IPC_CHANNELS.runSelfTest",
    preloadSymbol: "omniShadow",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/omniShadowPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-omni-shadow", "panel-omni-shadow"],
    notes: "Mounted v9.2 Track 1: Dual-Channel Taint-Partitioned Native Omni Controller (src/core/dualHeadOmniPartition.ts: <200 ms acoustic backchannel head vs text/control GBNF <|tool_call|> barrier + vHarness/TAP watermark + AMBIENT_AUDIO_UNTRUSTED into ShadowIfc wired live into ThinkerTalkerDuplexCoordinator, DesktopDuplexSpeechChannel, and Brain) + IFC-Isolated Fast-Weight (Titans/TTT-E2E) Shadow-State Manager (fast-weight-shadow.enc, byte-identical rollback with 0 surviving poisoned bytes, cacheGeneration vault-lock safety, 7-surface cryptographic erasure) + opt-in Mamba-3/Titans/Huginn ExecutionEngineProfile with honest fallback -> omniShadowHandlers + omniShadowIpc -> preload/workbench.ts omniShadow -> Workbench Omni & Shadow-State tab.",
  },
  {
    id: "roomDigitalTwinAndStereoArV93",
    status: "mounted",
    coreModule: "src/core/roomDigitalTwin.ts",
    daemonOrMainModule: "src/daemon/handlers/roomTwinHandlers.ts",
    mainIpcModule: "src/main/roomTwinIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "room-twin:erase",
    mainChannelConst: "ROOM_TWIN_IPC_CHANNELS.erase",
    preloadSymbol: "roomTwin",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/roomTwinPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-room-twin", "panel-room-twin"],
    notes: "Mounted v9.3 Track 1: Local Encrypted 3D Room Digital Twin (Clio BSD-2-Clause + opt-in SpatialLM-Qwen-0.5B CC-BY-4.0, room-digital-twin.enc, <1.5 GB VRAM / <2 GB RAM ResourceGovernor caps, Zero-Raw-Video-Retention volatile RAM zeroization, Game-Mode auto-pause, 0 outbound network traffic, live Brain spatial recall, 7-surface cryptographic erasure, cacheGeneration vault-lock & 1-bit GCM tamper fail-closed) + Hard License SBOM Gate (0 FLAME/HOV-SG/MonoGS/RTG-SLAM/InsightFace) + FLAME-free ICT-FaceKit MIT L2 9-band SH relighting (<2 ms @ 60 FPS wired into VRM 1.0 stage) + Tethered OpenXR Stereo AR (XREAL Aura ~70 deg FoV, <3 cm 6DoF anchor drift, X25519MLKEM768 pinned TLS) -> roomTwinHandlers + roomTwinIpc + vrmXrContinuityIpc -> preload/workbench.ts roomTwin + Settings Room Twin & Erasure -> Workbench 3D Room Twin & Stereo AR tab.",
  },
  {
    id: "roboticsSafetyCbfV93",
    status: "mounted",
    coreModule: "src/core/roboticsSafetyBridge.ts",
    daemonOrMainModule: "src/daemon/handlers/roboticsSafetyHandlers.ts",
    mainIpcModule: "src/main/roboticsSafetyIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "robotics-safety:trigger-estop",
    mainChannelConst: "ROBOTICS_SAFETY_IPC_CHANNELS.triggerEstop",
    preloadSymbol: "roboticsSafety",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/roboticsSafetyPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-robotics-safety", "panel-robotics-safety"],
    notes: "Mounted v9.3 Track 2: Safe Desktop Robotics — Async SmolVLA loopback HTTP bridge (>=20 Hz, Apache-2.0, SSRF-guarded, honest no_hardware_arm_attached / smolvla_sidecar_not_configured) gated strictly by Lean 4 TAP + VHarnessKernelSupervisor + Sel4EdgeSupervisor BEFORE driving compiled pure-Rust zero-unsafe >=1000 Hz OSCBF + ISO 10218 SSM + <10 N pet-safe force limiter + <=50 ms dead-man watchdog (hands/astra-robotics-cbf) + fail-closed robotics-safety.enc (0 cold-boot writes, 0 plaintext, single-flight loadPromise + cacheGeneration mutationQueue, 1-bit tamper E_STOP_TAMPER_HALT across restart) -> roboticsSafetyHandlers + roboticsSafetyIpc -> preload/workbench.ts roboticsSafety -> Workbench Robotics Safety & Bounds tab.",
  },
  {
    id: "flourishingGuardV83",
    status: "mounted",
    coreModule: "src/core/flourishingGuard.ts",
    daemonOrMainModule: "src/daemon/handlers/flourishingHandlers.ts",
    mainIpcModule: "src/main/settingsHandlers/flourishingIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:flourishing-configure",
    mainChannelConst: "FLOURISHING_IPC_CHANNELS.configure",
    preloadSymbol: "flourishing",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/flourishingController.ts",
    domAnchors: [
      "flourishing-boundaries-root",
      "flourishing-open-core-badge",
      "flourishing-local-only-badge",
      "flourishing-epistemic-toggle",
      "flourishing-nocturnal-toggle",
      "flourishing-social-bridge-toggle",
      "flourishing-nocturnal-start",
      "flourishing-nocturnal-end",
      "flourishing-daily-minutes",
      "flourishing-streak-days",
      "flourishing-save-btn",
      "flourishing-refresh-btn",
      "flourishing-reset-history-btn",
      "flourishing-summary-grid",
    ],
    notes: "Mounted v8.3 Track 2: Strictly open-core, never-paywalled RCT-backed Epistemic-Honesty & Anti-Dependency Flourishing Guard (Guingrich & Graziano AIES 2025, Zhang et al. 2025, Fang et al. MIT+OpenAI RCT) + Local-Only Encrypted SQLite Usage-Health Pacing (usage-health-pacing.enc via node:sqlite + EncryptedStore, 0 plaintext bytes, 0 cold-boot writes, 0 outbound telemetry bytes) -> evidenceStancePolicy + flourishingHandlers + flourishingIpc -> preload/settings.ts flourishing -> Settings Well-Being & Boundaries panel.",
  },
  {
    id: "whiteBoxProbesTurnXrayV90",
    status: "mounted",
    coreModule: "src/core/whiteBoxProbes.ts",
    daemonOrMainModule: "src/daemon/handlers/whiteBoxProbeHandlers.ts",
    mainIpcModule: "src/main/whiteBoxProbeIpc.ts",
    preloadModule: "src/preload/workbench.ts",
    preloadChannel: "whitebox-probes:snapshot",
    mainChannelConst: "WHITEBOX_PROBES_IPC_CHANNELS.snapshot",
    preloadSymbol: "whiteBoxProbes",
    uiOrCliOrMobileSurface: "src/renderer/src/workbench/turnXrayPanel.ts",
    uiBridgeCaller: "src/renderer/src/workbench/main.ts",
    domAnchors: ["tab-xray", "panel-xray"],
    notes: "Mounted v9.0 Track 2: Calibrated Quantized White-Box Linear Probes & JumpReLU Top-K SAE Advisory Escalation Sensors (compiled Rust hands/astra-probe-engine over f32/f16/q4_k/fp4 l_out-{k} residual tensors <0.3ms / <3% tok/s tax, paired BF16 vs Q4_K_M/FP4 Platt+temperature calibration enforcing <0.02 AUROC delta & <=0.5% benign FPR with auto-demotion to diagnostic_only, live Brain advisory escalation to Tier-2 verifier never censoring chat, encrypted whitebox-probes.enc with 0 cold-boot writes & 0 plaintext) -> whiteBoxProbeHandlers + whiteBoxProbeIpc -> preload/workbench.ts whiteBoxProbes -> Workbench Turn X-Ray probe panel.",
  },
  {
    id: "whiteBoxProbesSettingsV90",
    status: "mounted",
    coreModule: "src/core/whiteBoxProbes.ts",
    daemonOrMainModule: "src/daemon/handlers/whiteBoxProbeHandlers.ts",
    mainIpcModule: "src/main/whiteBoxProbeIpc.ts",
    preloadModule: "src/preload/settings.ts",
    preloadChannel: "settings:whitebox-probes-configure",
    mainChannelConst: "WHITEBOX_PROBES_IPC_CHANNELS.settingsConfigure",
    preloadSymbol: "whiteBoxProbes",
    uiOrCliOrMobileSurface: "src/renderer/src/settings/truthfulnessController.ts",
    domAnchors: ["safety-whitebox-probe-mode", "safety-whitebox-probe-badge"],
    notes: "Mounted v9.0 Track 2 Settings toggle: persisted config.safety.whiteBoxProbeEscalation (advisory_escalate | diagnostic_only | off) driving live Brain/AstraDaemon via registerWhiteBoxProbeSettingsIpc -> preload/settings.ts whiteBoxProbes -> Settings Truthfulness & Calibration panel.",
  },
];

const PRODUCTION_ENTRYPOINTS = [
  "src/daemon/runtime.ts",
  "src/daemon/index.ts",
  "src/main/index.ts",
  "src/preload/index.ts",
  "src/preload/settings.ts",
  "src/preload/workbench.ts",
  "src/renderer/src/main.ts",
  "src/renderer/src/settings.ts",
  "src/renderer/src/workbench/main.ts",
  "src/cli/index.ts",
  "src/entry/main/index.ts",
  "src/entry/cli/index.ts",
] as const;

function normRel(absPath: string): string {
  return relative(ROOT, absPath).split("\\").join("/");
}

function resolveImportPath(fromAbs: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromAbs), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    base.replace(/\.js$/, ".ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Collects all non-type value import/export targets (including dynamic imports) from a TS source file. */
function collectValueDependencies(fileAbs: string): string[] {
  const sourceText = readFileSync(fileAbs, "utf8");
  const sf = ts.createSourceFile(fileAbs, sourceText, ts.ScriptTarget.Latest, true);
  const targets = new Set<string>();

  const addSpec = (spec: string): void => {
    const resolved = resolveImportPath(fileAbs, spec);
    if (resolved) targets.add(resolved);
  };

  function walk(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const ic = node.importClause;
      const isTypeOnly =
        Boolean(ic?.isTypeOnly) ||
        Boolean(
          ic &&
            !ic.name &&
            ic.namedBindings &&
            ts.isNamedImports(ic.namedBindings) &&
            ic.namedBindings.elements.length > 0 &&
            ic.namedBindings.elements.every((el) => el.isTypeOnly),
        );
      if (!isTypeOnly) addSpec(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const isTypeOnly =
        node.isTypeOnly ||
        Boolean(
          node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((el) => el.isTypeOnly),
        );
      if (!isTypeOnly) addSpec(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteral(firstArg)) {
        addSpec(firstArg.text);
      }
    }
    ts.forEachChild(node, walk);
  }

  walk(sf);
  return [...targets];
}

function buildReachableValueGraph(entrypoints: readonly string[]): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const rel of entrypoints) {
    const abs = join(ROOT, rel);
    if (existsSync(abs) && !visited.has(abs)) {
      visited.add(abs);
      queue.push(abs);
    }
  }
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current) continue;
    for (const next of collectValueDependencies(current)) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return new Set([...visited].map(normRel));
}

function loadRendererDomCorpus(): string {
  const files = [
    "src/renderer/index.html",
    "src/renderer/settings.html",
    "src/renderer/workbench.html",
    "src/renderer/src/settingsPanels/characterPanel.ts",
    "src/renderer/src/settingsPanels/lessonsPanel.ts",
    "src/renderer/src/settingsPanels/everydayPanels.ts",
    "src/renderer/src/settingsPanels/visionPanel.ts",
    "src/renderer/src/settingsPanels/tacticalPanel.ts",
    "src/renderer/src/settingsPanels/listenersPanel.ts",
    "src/renderer/src/settingsPanels/voiceAndCorePanels.ts",
    "src/renderer/src/settingsPanels/devicesPanel.ts",
    "src/renderer/src/settingsPanels/mcpPanel.ts",
    "src/renderer/src/settingsPanels/memoryPanel.ts",
    "src/renderer/src/settingsPanels/memoryOsPrivacyPanel.ts",
    "src/renderer/src/settingsPanels/mindPanel.ts",
    "src/renderer/src/settingsPanels/onboardingV61Panel.ts",
    "src/renderer/src/settingsPanels/betaReportDrawerPanel.ts",
    "src/renderer/src/settingsPanels/updatesDiagnosticsPanel.ts",
    "src/renderer/src/settingsPanels/smartHomeMatterPanel.ts",
    "src/renderer/src/settingsPanels/pluginsFormalBadgePanel.ts",
    "src/renderer/src/settingsPanels/dreamingCompartmentsPanel.ts",
    "src/renderer/src/settingsPanels/householdRoomsPanel.ts",
    "src/renderer/src/settingsPanels/reachyEmbodimentPanel.ts",
    "src/renderer/src/settingsPanels/smartTurnPanel.ts",
    "src/renderer/src/settingsPanels/memoryV7Panel.ts",
    "src/renderer/src/settingsPanels/truthfulnessPanel.ts",
    "src/renderer/src/settingsPanels/proactivityPanel.ts",
    "src/renderer/src/settingsPanels/vrmXrContinuityPanel.ts",
    "src/renderer/src/settingsPanels/realtimeReflexPanel.ts",
    "src/renderer/src/settingsPanels/sovereignRecoveryPanel.ts",
    "src/renderer/src/settingsPanels/flourishingPanel.ts",
    "src/renderer/src/settingsPanels/computeSentinelPanel.ts",
    "src/renderer/src/workbench/subWorkerCowDiff.ts",
    "src/renderer/src/workbench/computerUsePanel.ts",
    "src/renderer/src/workbench/visionScopeTaint.ts",
    "src/renderer/src/workbench/turnXrayPanel.ts",
  ];
  return files
    .map((rel) => join(ROOT, rel))
    .filter((abs) => existsSync(abs))
    .map((abs) => readFileSync(abs, "utf8"))
    .join("\n");
}

function extractCitedTestFiles(cellText: string): string[] {
  const out = new Set<string>();
  const re = /`(tests\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|js|mjs))`/g;
  for (const m of cellText.matchAll(re)) {
    if (m[1]) out.add(m[1]);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

describe("Roadmap v6 Runtime Wiring Contract & No-Vaporware CI Gate", () => {
  const reachableFromEntrypoints = buildReachableValueGraph(PRODUCTION_ENTRYPOINTS);
  const reachableFromMainOrDaemon = buildReachableValueGraph([
    "src/daemon/runtime.ts",
    "src/main/index.ts",
  ]);
  const reachableFromUiOrCli = buildReachableValueGraph([
    "src/renderer/src/main.ts",
    "src/renderer/src/settings.ts",
    "src/renderer/src/workbench/main.ts",
    "src/cli/index.ts",
  ]);
  const domCorpus = loadRendererDomCorpus();

  it("maintains unique feature IDs and covers both mounted 4-layer features and audited planned v6 mounts", () => {
    const ids = USER_FACING_REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    const mounted = USER_FACING_REGISTRY.filter((e) => e.status === "mounted");
    const planned = USER_FACING_REGISTRY.filter((e) => e.status !== "mounted");
    expect(mounted.length).toBeGreaterThanOrEqual(45);
    expect(planned.length).toBe(0);

    for (const requiredPlanned of [
      "betaTelemetryIpc",
      "mcpElicitation",
      "memoryOs",
      "erasureCascade",
      "anlifeBundle",
      "actionPreview",
      "webMcp",
      "matter",
      "dreaming3",
      "household",
      "reachyMini",
      "projectKnowledgeGraph",
      "a2aFleet",
    ]) {
      expect(ids, `Registry must explicitly audit ${requiredPlanned}`).toContain(requiredPlanned);
    }
  });

  it("verifies every mounted feature end-to-end across core -> daemon/main -> preload -> UI/CLI", () => {
    const mounted = USER_FACING_REGISTRY.filter((e) => e.status === "mounted");
    const failures: string[] = [];

    for (const entry of mounted) {
      // 1. All 4 vertical layers must be declared and exist on disk.
      const requiredFiles = [
        ["coreModule", entry.coreModule],
        ["daemonOrMainModule", entry.daemonOrMainModule],
        ...(entry.mainIpcModule ? ([["mainIpcModule", entry.mainIpcModule]] as const) : []),
        ["preloadModule", entry.preloadModule],
        ["uiOrCliOrMobileSurface", entry.uiOrCliOrMobileSurface],
      ] as const;

      for (const [label, rel] of requiredFiles) {
        if (!rel) {
          failures.push(`${entry.id}: missing ${label}`);
          continue;
        }
        if (!existsSync(join(ROOT, rel))) {
          failures.push(`${entry.id}: ${label} does not exist on disk (${rel})`);
        }
      }

      if (!entry.preloadModule || !entry.preloadChannel || !entry.preloadSymbol || !entry.uiOrCliOrMobileSurface) {
        failures.push(`${entry.id}: mounted entry must specify preloadModule, preloadChannel, preloadSymbol, and uiOrCliOrMobileSurface`);
        continue;
      }

      // 2. Real static value-import reachability (no dead islands or type-only wiring).
      if (!reachableFromEntrypoints.has(entry.coreModule)) {
        failures.push(`${entry.id}: coreModule ${entry.coreModule} is not reachable via value imports from production entrypoints`);
      }
      if (!reachableFromMainOrDaemon.has(entry.daemonOrMainModule)) {
        failures.push(`${entry.id}: daemonOrMainModule ${entry.daemonOrMainModule} is not reachable from main/daemon`);
      }
      if (entry.mainIpcModule && !reachableFromMainOrDaemon.has(entry.mainIpcModule)) {
        failures.push(`${entry.id}: mainIpcModule ${entry.mainIpcModule} is not reachable from main/daemon`);
      }
      if (!reachableFromUiOrCli.has(entry.uiOrCliOrMobileSurface)) {
        failures.push(`${entry.id}: uiOrCliOrMobileSurface ${entry.uiOrCliOrMobileSurface} is not reachable from renderer/CLI entrypoints`);
      }

      // 3. Exact IPC channel consistency between main IPC handler and preload bridge.
      const mainIpcPath = join(ROOT, entry.mainIpcModule ?? entry.daemonOrMainModule);
      const preloadPath = join(ROOT, entry.preloadModule);
      const uiPath = join(ROOT, entry.uiOrCliOrMobileSurface);
      if (existsSync(mainIpcPath) && existsSync(preloadPath) && existsSync(uiPath)) {
        const mainSrc = readFileSync(mainIpcPath, "utf8");
        const preloadSrc = readFileSync(preloadPath, "utf8");
        const uiSrc = readFileSync(uiPath, "utf8");
        const callerSrc =
          entry.uiBridgeCaller && existsSync(join(ROOT, entry.uiBridgeCaller))
            ? readFileSync(join(ROOT, entry.uiBridgeCaller), "utf8")
            : "";

        const expectedChannel = entry.preloadChannel;
        let mainHandlesChannel = mainSrc.includes(expectedChannel);
        if (!mainHandlesChannel && entry.mainChannelConst && mainSrc.includes(entry.mainChannelConst)) {
          // Verify a 1-hop value dependency of mainIpcPath defines the exact literal channel string.
          mainHandlesChannel = collectValueDependencies(mainIpcPath).some((depAbs) =>
            readFileSync(depAbs, "utf8").includes(expectedChannel),
          );
        }
        if (!mainHandlesChannel) {
          failures.push(
            `${entry.id}: main IPC module ${entry.mainIpcModule ?? entry.daemonOrMainModule} does not handle channel "${entry.preloadChannel}"`,
          );
        }
        if (!preloadSrc.includes(entry.preloadChannel)) {
          failures.push(
            `${entry.id}: preload ${entry.preloadModule} does not expose channel "${entry.preloadChannel}"`,
          );
        }
        const symbolInPreload = new RegExp(`\\b${entry.preloadSymbol}\\s*:`).test(preloadSrc);
        if (!symbolInPreload) {
          failures.push(
            `${entry.id}: preload ${entry.preloadModule} does not define bridge symbol "${entry.preloadSymbol}"`,
          );
        }
        const symbolRe = new RegExp(`\\b${entry.preloadSymbol}\\b`);
        const symbolInUi = symbolRe.test(uiSrc) || (callerSrc !== "" && symbolRe.test(callerSrc));
        if (!symbolInUi) {
          failures.push(
            `${entry.id}: UI surface ${entry.uiOrCliOrMobileSurface} does not reference preload symbol "${entry.preloadSymbol}"`,
          );
        }
      }

      // 4. Verified DOM anchors when declared.
      for (const anchor of entry.domAnchors ?? []) {
        const present =
          domCorpus.includes(`id="${anchor}"`) ||
          domCorpus.includes(`"id": "${anchor}"`) ||
          domCorpus.includes(`id: "${anchor}"`);
        if (!present) {
          failures.push(`${entry.id}: expected DOM anchor #${anchor} missing from renderer HTML/panels`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("verifies every audited planned_v6_* entry references real on-disk core & daemon/main modules", () => {
    const planned = USER_FACING_REGISTRY.filter((e) => e.status !== "mounted");
    const failures: string[] = [];

    for (const entry of planned) {
      if (!existsSync(join(ROOT, entry.coreModule))) {
        failures.push(`${entry.id} (${entry.status}): missing coreModule ${entry.coreModule}`);
      }
      if (!existsSync(join(ROOT, entry.daemonOrMainModule))) {
        failures.push(`${entry.id} (${entry.status}): missing daemonOrMainModule ${entry.daemonOrMainModule}`);
      }
      if (entry.uiOrCliOrMobileSurface && !existsSync(join(ROOT, entry.uiOrCliOrMobileSurface))) {
        failures.push(
          `${entry.id} (${entry.status}): missing declared surface ${entry.uiOrCliOrMobileSurface}`,
        );
      }
    }

    expect(failures).toEqual([]);
  });

  it("cross-checks docs/CLAIMS.md via verify-claims-honesty.ts: zero simulator-only or IO=[] live_runtime claims", async () => {
    const honestyReport = await verifyClaimsHonesty({ rootDir: ROOT });
    expect(honestyReport.skipped).toBe(false);
    expect(honestyReport.violations).toEqual([]);
    expect(honestyReport.ok).toBe(true);

    const claimsMd = readFileSync(join(ROOT, "docs", "CLAIMS.md"), "utf8");
    const rows = parseClaimsTableRows(claimsMd);
    expect(rows.length).toBeGreaterThan(100);

    const liveRows = rows.filter((row) => rowClaimsLiveRuntime(row));
    const violations: string[] = [];

    for (const row of liveRows) {
      const srcModules = extractCitedSrcModules(`${row.codeLocations} ${row.provingTests}`);
      const testFiles = extractCitedTestFiles(row.provingTests);

      for (const mod of srcModules) {
        if (isSimulatorOnlyCoreModule(mod)) {
          violations.push(
            `${row.claimId}: live_runtime claim cites simulator-only core module ${mod}`,
          );
        }
      }

      const candidateFiles = [...srcModules, ...testFiles];
      if (candidateFiles.length === 0) {
        violations.push(`${row.claimId}: live_runtime claim cites no src/ or tests/ files`);
        continue;
      }

      let hasRealIoReference = false;
      for (const rel of candidateFiles) {
        const abs = join(ROOT, rel);
        if (!existsSync(abs)) {
          violations.push(`${row.claimId}: cited file ${rel} does not exist on disk`);
          continue;
        }
        const content = readFileSync(abs, "utf8");
        if (inspectModuleIoImports(content).length > 0) {
          hasRealIoReference = true;
          break;
        }
        // Check 1-hop real-I/O value imports (e.g., thin helper delegating to a real I/O runtime).
        for (const depAbs of collectValueDependencies(abs)) {
          const depRel = normRel(depAbs);
          if (isSimulatorOnlyCoreModule(depRel)) continue;
          if (inspectModuleIoImports(readFileSync(depAbs, "utf8")).length > 0) {
            hasRealIoReference = true;
            break;
          }
        }
        if (hasRealIoReference) break;
      }

      if (!hasRealIoReference) {
        violations.push(
          `${row.claimId}: live_runtime claim cites only IO=[] modules (${candidateFiles.join(", ")})`,
        );
      }
    }

    expect(violations).toEqual([]);
  });
});
