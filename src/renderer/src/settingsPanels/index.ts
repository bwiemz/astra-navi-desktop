import { mountPanelSlot, type PanelNode } from "./domBuilder.ts";
import { CHARACTER_BOTTOM_NODES } from "./characterPanel.ts";
import { COMPUTE_SENTINEL_NODES } from "./computeSentinelPanel.ts";
import { MACHINES_NODES } from "./devicesPanel.ts";
import { DREAMING3_COMPARTMENTS_NODES } from "./dreamingCompartmentsPanel.ts";
import {
  APPEARANCE_NODES,
  BACKUP_NODES,
  CHARACTER_LOOK_NODES,
  CHARACTER_TOP_NODES,
  CONVERSATION_NODES,
  DESKTOP_NODES,
  MEMORY_TOP_NODES,
  MIND_LANGUAGE_NODES,
  OFFLINE_NODES,
  PAIRED_DEVICES_NODES,
  PRESENCE_LOCK_NODES,
  RECORD_NODES,
  RECOVERY_NODES,
  SAFETY_HANDS_NODES,
  SENSES_BOTTOM_NODES,
  SENSES_TOP_NODES,
  SIGN_IN_NODES,
  SUBTITLES_NODES,
  SUPPORT_NODES,
  UPDATES_NODES,
  VOCABULARY_NODES,
  VOICE_CORE_NODES,
  WATCH_SWITCHES_NODES,
} from "./everydayPanels.ts";
import { FLOURISHING_BOUNDARIES_NODES } from "./flourishingPanel.ts";
import { HOUSEHOLD_ROOMS_NODES } from "./householdRoomsPanel.ts";
import { LESSONS_NODES } from "./lessonsPanel.ts";
import { LISTENERS_NODES } from "./listenersPanel.ts";
import { MCP_BODY_NODES } from "./mcpPanel.ts";
import { MEMORY_OS_PRIVACY_NODES } from "./memoryOsPrivacyPanel.ts";
import { MEMORY_BOTTOM_NODES } from "./memoryPanel.ts";
import { MEMORY_V7_NODES } from "./memoryV7Panel.ts";
import { MIND_CUSTOM_AFTER_NODES, MIND_CUSTOM_HF_FORM_NODES, MIND_VRAM_NODES } from "./mindPanel.ts";
import { ONBOARDING_V61_NODES } from "./onboardingV61Panel.ts";
import { PLUGINS_FORMAL_BADGES_NODES } from "./pluginsFormalBadgePanel.ts";
import { PROACTIVITY_ADAPTATION_NODES } from "./proactivityPanel.ts";
import { REACHY_EMBODIMENT_NODES } from "./reachyEmbodimentPanel.ts";
import { REALTIME_REFLEX_NODES } from "./realtimeReflexPanel.ts";
import { SMART_HOME_MATTER_NODES } from "./smartHomeMatterPanel.ts";
import { SMART_TURN_NODES } from "./smartTurnPanel.ts";
import { SOVEREIGN_RECOVERY_NODES } from "./sovereignRecoveryPanel.ts";
import { TACTICAL_NODES } from "./tacticalPanel.ts";
import { TRUTHFULNESS_NODES } from "./truthfulnessPanel.ts";
import { UPDATES_DIAGNOSTICS_NODES } from "./updatesDiagnosticsPanel.ts";
import { VISION_NODES } from "./visionPanel.ts";
import { MIND_REMOTE_FIELDS_NODES, SELF_REPAIR_NODES } from "./voiceAndCorePanels.ts";
import { VRM_XR_CONTINUITY_NODES } from "./vrmXrContinuityPanel.ts";

/** What belongs into each `.cc-panel-slot` of `settings.html`. */
export const PANEL_SLOTS: Readonly<Record<string, readonly PanelNode[]>> = {
  "slot-appearance": APPEARANCE_NODES,
  "slot-character-top": CHARACTER_TOP_NODES,
  "slot-character-look": CHARACTER_LOOK_NODES,
  "slot-desktop": DESKTOP_NODES,
  "slot-watch-switches": WATCH_SWITCHES_NODES,
  "slot-voice-core": VOICE_CORE_NODES,
  "slot-vocabulary": VOCABULARY_NODES,
  "slot-subtitles": SUBTITLES_NODES,
  "slot-mind-language": MIND_LANGUAGE_NODES,
  "slot-mind-remote-fields": MIND_REMOTE_FIELDS_NODES,
  "slot-memory-top": MEMORY_TOP_NODES,
  "slot-conversations": CONVERSATION_NODES,
  "slot-lessons": LESSONS_NODES,
  "slot-paired-devices": PAIRED_DEVICES_NODES,
  "slot-sign-in": SIGN_IN_NODES,
  "slot-safety-hands": SAFETY_HANDS_NODES,
  "slot-senses-top": SENSES_TOP_NODES,
  "slot-senses-bottom": SENSES_BOTTOM_NODES,
  "slot-presence-lock": PRESENCE_LOCK_NODES,
  "slot-offline": OFFLINE_NODES,
  "slot-record": RECORD_NODES,
  "slot-updates": UPDATES_NODES,
  "slot-backup": BACKUP_NODES,
  "slot-recovery": RECOVERY_NODES,
  "slot-support": SUPPORT_NODES,
  "slot-mind-vram": MIND_VRAM_NODES,
  "slot-mind-custom-hf-form": MIND_CUSTOM_HF_FORM_NODES,
  "slot-mind-custom-after": MIND_CUSTOM_AFTER_NODES,
  "slot-compute-sentinel": COMPUTE_SENTINEL_NODES,
  "slot-vision": VISION_NODES,
  "slot-smart-turn": SMART_TURN_NODES,
  "slot-realtime-reflex": REALTIME_REFLEX_NODES,
  "slot-proactivity-adaptation": PROACTIVITY_ADAPTATION_NODES,
  "slot-memory-bottom": MEMORY_BOTTOM_NODES,
  "slot-memory-os-privacy": MEMORY_OS_PRIVACY_NODES,
  "slot-sovereign-recovery": SOVEREIGN_RECOVERY_NODES,
  "slot-memory-v7": MEMORY_V7_NODES,
  "slot-dreaming3-compartments": DREAMING3_COMPARTMENTS_NODES,
  "slot-mcp-body": MCP_BODY_NODES,
  "slot-plugins-formal-badges": PLUGINS_FORMAL_BADGES_NODES,
  "slot-listeners": LISTENERS_NODES,
  "slot-character-bottom": CHARACTER_BOTTOM_NODES,
  "slot-tactical": TACTICAL_NODES,
  "slot-smart-home-matter": SMART_HOME_MATTER_NODES,
  "slot-household-rooms": HOUSEHOLD_ROOMS_NODES,
  "slot-continuity-reachy": REACHY_EMBODIMENT_NODES,
  "slot-vrm-xr-continuity": VRM_XR_CONTINUITY_NODES,
  "slot-machines": MACHINES_NODES,
  "slot-self-repair": SELF_REPAIR_NODES,
  "slot-truthfulness-calibration": TRUTHFULNESS_NODES,
  "slot-flourishing-boundaries": FLOURISHING_BOUNDARIES_NODES,
  "slot-updates-diagnostics": UPDATES_DIAGNOSTICS_NODES,
  "slot-onboarding-v61": ONBOARDING_V61_NODES,
};

/**
 * Fills the slots inside one part of the page, through DOM calls only (no markup as text).
 * A slot that is filled already is left as it is.
 */
export function mountSlotsIn(part: ParentNode, doc: Document = document): void {
  for (const slot of part.querySelectorAll<HTMLElement>(".cc-panel-slot")) {
    const nodes = PANEL_SLOTS[slot.id];
    if (nodes) mountPanelSlot(doc, slot.id, nodes);
  }
}
