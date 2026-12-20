import { mountPanelSlot } from "./domBuilder.ts";
import { CHARACTER_TOP_NODES, CHARACTER_BOTTOM_NODES } from "./characterPanel.ts";
import { LESSONS_NODES } from "./lessonsPanel.ts";
import { SENSES_TOP_NODES, SENSES_BOTTOM_NODES } from "./sensesPanel.ts";
import { DEVICES_BOTTOM_NODES, MACHINES_NODES } from "./devicesPanel.ts";
import { MCP_BODY_NODES } from "./mcpPanel.ts";
import { MEMORY_TOP_NODES, MEMORY_BOTTOM_NODES } from "./memoryPanel.ts";
import { MEMORY_OS_PRIVACY_NODES } from "./memoryOsPrivacyPanel.ts";
import { MEMORY_V7_NODES } from "./memoryV7Panel.ts";
import { MIND_VRAM_NODES, MIND_CUSTOM_HF_FORM_NODES, MIND_CUSTOM_AFTER_NODES, MIND_LANGUAGE_NODES } from "./mindPanel.ts";
import { MIND_TACTICAL_SYSTEM_NODES } from "./mindSystemPanel.ts";
import { ONBOARDING_V61_NODES } from "./onboardingV61Panel.ts";
import { COMPUTE_SENTINEL_NODES } from "./computeSentinelPanel.ts";
import { UPDATES_DIAGNOSTICS_NODES } from "./updatesDiagnosticsPanel.ts";
import { SMART_HOME_MATTER_NODES } from "./smartHomeMatterPanel.ts";
import { PLUGINS_FORMAL_BADGES_NODES } from "./pluginsFormalBadgePanel.ts";
import { DREAMING3_COMPARTMENTS_NODES } from "./dreamingCompartmentsPanel.ts";
import { HOUSEHOLD_ROOMS_NODES } from "./householdRoomsPanel.ts";
import { REACHY_EMBODIMENT_NODES } from "./reachyEmbodimentPanel.ts";
import { SMART_TURN_NODES } from "./smartTurnPanel.ts";
import { TRUTHFULNESS_NODES } from "./truthfulnessPanel.ts";
import { PROACTIVITY_ADAPTATION_NODES } from "./proactivityPanel.ts";
import { VRM_XR_CONTINUITY_NODES } from "./vrmXrContinuityPanel.ts";
import { REALTIME_REFLEX_NODES } from "./realtimeReflexPanel.ts";
import { SOVEREIGN_RECOVERY_NODES } from "./sovereignRecoveryPanel.ts";
import { FLOURISHING_BOUNDARIES_NODES } from "./flourishingPanel.ts";
import {
  MIND_REMOTE_FIELDS_NODES,
  SELF_REPAIR_NODES,
  VOICE_CORE_NODES,
  WATCH_SWITCHES_NODES,
} from "./voiceAndCorePanels.ts";

/**
 * Synchronously mounts all modular Settings panel subtrees into their placeholder slots
 * in `src/renderer/settings.html` using pure DOM APIs (zero `innerHTML`).
 * Idempotent and safe in Chromium, Happy-DOM, and `FakeElement` test sandboxes.
 */
export function mountSettingsPanels(doc: Document = document): void {
  mountPanelSlot(doc, "slot-character-top", CHARACTER_TOP_NODES);
  mountPanelSlot(doc, "slot-character-bottom", CHARACTER_BOTTOM_NODES);
  mountPanelSlot(doc, "slot-lessons", LESSONS_NODES);
  mountPanelSlot(doc, "slot-senses-top", SENSES_TOP_NODES);
  mountPanelSlot(doc, "slot-senses-bottom", SENSES_BOTTOM_NODES);
  mountPanelSlot(doc, "slot-devices-bottom", DEVICES_BOTTOM_NODES);
  mountPanelSlot(doc, "slot-machines", MACHINES_NODES);
  mountPanelSlot(doc, "slot-mcp-body", MCP_BODY_NODES);
  mountPanelSlot(doc, "slot-memory-top", MEMORY_TOP_NODES);
  mountPanelSlot(doc, "slot-memory-bottom", MEMORY_BOTTOM_NODES);
  mountPanelSlot(doc, "slot-memory-os-privacy", MEMORY_OS_PRIVACY_NODES);
  mountPanelSlot(doc, "slot-memory-v7", MEMORY_V7_NODES);
  mountPanelSlot(doc, "slot-mind-vram", MIND_VRAM_NODES);
  mountPanelSlot(doc, "slot-compute-sentinel", COMPUTE_SENTINEL_NODES);
  mountPanelSlot(doc, "slot-mind-custom-hf-form", MIND_CUSTOM_HF_FORM_NODES);
  mountPanelSlot(doc, "slot-mind-custom-after", MIND_CUSTOM_AFTER_NODES);
  mountPanelSlot(doc, "slot-mind-language", MIND_LANGUAGE_NODES);
  mountPanelSlot(doc, "slot-mind-tactical-system", MIND_TACTICAL_SYSTEM_NODES);
  mountPanelSlot(doc, "slot-onboarding-v61", ONBOARDING_V61_NODES);
  mountPanelSlot(doc, "slot-updates-diagnostics", UPDATES_DIAGNOSTICS_NODES);
  mountPanelSlot(doc, "slot-smart-home-matter", SMART_HOME_MATTER_NODES);
  mountPanelSlot(doc, "slot-plugins-formal-badges", PLUGINS_FORMAL_BADGES_NODES);
  mountPanelSlot(doc, "slot-dreaming3-compartments", DREAMING3_COMPARTMENTS_NODES);
  mountPanelSlot(doc, "slot-household-rooms", HOUSEHOLD_ROOMS_NODES);
  mountPanelSlot(doc, "slot-continuity-reachy", REACHY_EMBODIMENT_NODES);
  mountPanelSlot(doc, "slot-vrm-xr-continuity", VRM_XR_CONTINUITY_NODES);
  mountPanelSlot(doc, "slot-smart-turn", SMART_TURN_NODES);
  mountPanelSlot(doc, "slot-truthfulness-calibration", TRUTHFULNESS_NODES);
  mountPanelSlot(doc, "slot-proactivity-adaptation", PROACTIVITY_ADAPTATION_NODES);
  mountPanelSlot(doc, "slot-voice-core", VOICE_CORE_NODES);
  mountPanelSlot(doc, "slot-mind-remote-fields", MIND_REMOTE_FIELDS_NODES);
  mountPanelSlot(doc, "slot-self-repair", SELF_REPAIR_NODES);
  mountPanelSlot(doc, "slot-watch-switches", WATCH_SWITCHES_NODES);
  mountPanelSlot(doc, "slot-realtime-reflex", REALTIME_REFLEX_NODES);
  mountPanelSlot(doc, "slot-sovereign-recovery", SOVEREIGN_RECOVERY_NODES);
  mountPanelSlot(doc, "slot-flourishing-boundaries", FLOURISHING_BOUNDARIES_NODES);
}
