import "./settingsPanels/mountOnLoad.ts";
import "./settings.css";
import "./settings/mcpDirectoryPanel.css";
import "./settings/phase3Panels.css";
import type {
  SettingsPage,
  SettingsPatch,
  SettingsView,
} from "../../shared/settings.ts";
import type {
  LiveSubtitlesMode,
  LiveSubtitlesStatus,
  PerchStatus,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_CONFIG,
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
} from "../../shared/liveSubtitles.ts";
import { DEFAULT_PERCH_OFF_DETAIL } from "../../shared/windowPerching.ts";
import {
  bridge,
  choose,
  element,
  fill,
  ipcErrorText,
  setAdvancedMode,
  stamp,
} from "./settings/dom.ts";
import { showLessons } from "./settings/lessonsPanel.ts";
import { showOnboarding, wireOnboarding } from "./settings/onboarding.ts";
import { showPosture, wireSearchAndPresets } from "./settings/searchAndPresets.ts";
import {
  wireControlCenterTabs,
  type ControlCenterController,
} from "./settings/controlCenterTabs.ts";
import {
  mountPhase1ControlCenterPanels,
  type Phase1ControlCenterHandle,
} from "./settings/phase1Panels.ts";
import {
  mountPhase3ControlCenterPanels,
  type Phase3ControlCenterHandle,
} from "./settings/phase3Panels.ts";
import {
  mountRoadmapV3Panels,
  type RoadmapV3PanelsHandle,
} from "./settings/roadmapV3Panel.ts";
import {
  mountTailscaleMeshWizardById,
  type CompanionPairedDeviceSummary,
  type TailscaleMeshWizardHandle,
  type TrustLedgerPlatformKind,
  type TrustLedgerTransport,
} from "./settings/tailscaleMeshWizard.ts";
import { mountMcpDirectoryPanelById } from "./settings/mcpDirectoryPanel.ts";
import { mountWasmCommunityKeysPanel } from "./settings/wasmCommunityPanel.ts";
import { mountAvatarStudioPanel } from "./settings/avatarStudioPanel.ts";
import { showStation, wireDevices } from "./settings/devices.ts";
import { showMachines, wireFleet } from "./settings/fleet.ts";
import { showMcpServers, wireMcpSettings } from "./settings/mcp.ts";
import { wirePluginConnections } from "./settings/pluginConnections.ts";
import { showListeners, wireListeners } from "./settings/listeners.ts";
import { showCharacterAndVision, wireCharacterAndVision } from "./settings/character.ts";
import { showConnectors, wireConnectors } from "./settings/connectors.ts";
import {
  refreshMemoryManager,
  showDreamingStatus,
  showRecallModelStatus,
  wireMemoryManager,
} from "./settings/memory.ts";
import {
  mountDreamingJournalPanelById,
  type DreamingJournalPanelHandle,
} from "./settings/dreamingJournalPanel.ts";
import { showSyncPairing, wireSyncPairing } from "./settings/syncPairing.ts";
import { showFasterReplies, wireFasterReplies } from "./settings/fasterReplies.ts";
import { showHelperModels } from "./settings/helperModels.ts";
import { showInferenceBackend, wireInferenceBackend } from "./settings/inference.ts";
import { showCustomBrainModels, wireCustomBrainModels } from "./settings/customBrainModels.ts";
import { wireTraces } from "./settings/traces.ts";
import { showSystem, wireSystem } from "./settings/system.ts";
import { mountUpdatesDiagnosticsPanel } from "./settings/updatesDiagnosticsPanel.ts";
import { mountBetaReportDrawer } from "./settings/betaReportDrawer.ts";
import { mountMemoryOsPrivacyPanel } from "./settings/memoryOsPrivacyPanel.ts";
import { mountComputeSentinelPanel } from "./settings/computeSentinelPanel.ts";
import { mountSmartHomeMatterPanel } from "./settings/smartHomeMatterController.ts";
import { mountPluginsFormalBadgePanel } from "./settings/pluginsFormalBadgeController.ts";
import { mountDreamingCompartmentsPanel } from "./settings/dreamingCompartmentsController.ts";
import { mountHouseholdRoomsPanel } from "./settings/householdRoomsController.ts";
import { mountReachyEmbodimentPanel } from "./settings/reachyEmbodimentController.ts";
import { mountSmartTurnPanel } from "./settings/smartTurnController.ts";
import { mountMemoryV7Panel } from "./settings/memoryV7Controller.ts";
import { mountTruthfulnessPanel } from "./settings/truthfulnessController.ts";
import { mountProactivityPanel } from "./settings/proactivityController.ts";
import { mountVrmXrContinuityPanel } from "./settings/vrmXrContinuityController.ts";
import { mountRealtimeReflexPanel } from "./settings/realtimeReflexController.ts";
import { mountSovereignRecoveryPanel } from "./settings/sovereignRecoveryPanel.ts";
import { mountFlourishingPanel } from "./settings/flourishingController.ts";
import {
  showTacticalOfficer,
  showTacticalOfficerStatus,
  wireTacticalOfficer,
} from "./settings/tacticalOfficer.ts";
import {
  showWindowsAgentPlatform,
  showWindowsAgentPlatformStatus,
  wireWindowsAgentPlatform,
} from "./settings/windowsAgentPlatform.ts";

const LIGHT_VOICE = "light";
const DEFAULT_WEBCAM_OFF_TEXT = "Off (RAM-only — zero frames written to disk or uploaded).";
const DEFAULT_HOLOGRAM_OFF_TEXT = "Off (symmetric 3D camera; RAM-only when enabled).";
let webcamPresenceChecked = false;
let hologramModeChecked = false;
let windowPerchingChecked = false;
let liveSubtitlesChecked = false;
let controlCenter: ControlCenterController | null = null;
let phase1Panels: Phase1ControlCenterHandle | null = null;
let phase3Panels: Phase3ControlCenterHandle | null = null;
let roadmapV3Panels: RoadmapV3PanelsHandle | null = null;
let dreamingJournalPanel: DreamingJournalPanelHandle | null = null;
let meshWizardHandle: TailscaleMeshWizardHandle | null = null;

function inferStationDevicePlatform(name: string): TrustLedgerPlatformKind {
  const lower = name.toLowerCase();
  if (lower.includes("wear") || lower.includes("watch")) return "watch";
  if (lower.includes("iphone") || lower.includes("ipad") || lower.includes("ios")) return "ios";
  if (lower.includes("android") || lower.includes("pixel") || lower.includes("galaxy")) {
    return "android";
  }
  return "phone";
}

function inferEndpointTransport(endpoint: string): TrustLedgerTransport {
  const lower = endpoint.toLowerCase();
  if (lower.includes("127.0.0.1") || lower.includes("localhost") || lower.includes("[::1]")) {
    return "loopback";
  }
  if (/https?:\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(lower)) return "tailscale";
  return "lan";
}

function buildTrustLedgerDevices(view: SettingsView): CompanionPairedDeviceSummary[] {
  const out: CompanionPairedDeviceSummary[] = [];
  const seen = new Set<string>();
  const stationHasTailscale = view.station.addresses.some((addr) =>
    /100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr),
  );
  for (const dev of view.station.devices) {
    if (!dev.id || seen.has(dev.id)) continue;
    seen.add(dev.id);
    out.push({
      id: dev.id,
      name: dev.name,
      platform: inferStationDevicePlatform(dev.name),
      transport: stationHasTailscale ? "tailscale" : "lan",
      certSha256: view.station.fingerprint,
      certPinned: Boolean(view.station.fingerprint),
      lastSeenAt: dev.lastSeenAt ?? dev.pairedAt,
    });
  }
  for (const peer of view.sync?.peers ?? []) {
    if (!peer.nodeId || seen.has(peer.nodeId)) continue;
    seen.add(peer.nodeId);
    out.push({
      id: peer.nodeId,
      name: peer.label || peer.nodeId,
      platform: "laptop",
      role: "sync-peer",
      transport: inferEndpointTransport(peer.endpoint),
      certSha256: peer.fingerprint,
      certPinned: Boolean(peer.fingerprint),
      lastSeenAt: peer.lastSyncedAt ?? peer.pairedAt,
    });
  }
  return out;
}

function showSubtitlesStatus(status: LiveSubtitlesStatus | undefined): void {
  const el = document.getElementById("liveSubtitles-status");
  if (!el) return;
  if (!status || !liveSubtitlesChecked) {
    el.textContent = `Status: ${DEFAULT_LIVE_SUBTITLES_OFF_DETAIL}`;
    el.dataset["state"] = "off";
    el.classList.remove("failed");
    return;
  }
  el.textContent = `Status: ${status.detail}`;
  el.dataset["state"] = status.state;
  el.classList.toggle(
    "failed",
    status.state === "model-missing" || status.state === "unavailable" || status.state === "error",
  );
}

function showPerchStatus(status: PerchStatus | undefined): void {
  const perchEl = document.getElementById("windowPerching-status");
  if (!perchEl) return;
  if (!status || !windowPerchingChecked) {
    perchEl.textContent = `Status: ${DEFAULT_PERCH_OFF_DETAIL}`;
    perchEl.dataset["state"] = "off";
    perchEl.classList.remove("failed");
    return;
  }
  perchEl.textContent = `Status: ${status.detail}`;
  perchEl.dataset["state"] = status.state;
  perchEl.classList.toggle("failed", status.state === "unsupported");
}

function showWebcamStatus(status: WebcamPresenceStatus | undefined): void {
  if (!status) return;
  const isError =
    status.state === "unavailable" || status.state === "denied" || status.state === "error";

  const webcamEl = document.getElementById("webcamPresence-status");
  if (webcamEl) {
    if (webcamPresenceChecked) {
      webcamEl.textContent = `Status: ${status.detail}`;
      webcamEl.dataset["state"] = status.state;
      webcamEl.classList.toggle("failed", isError);
    } else if (hologramModeChecked && status.state !== "off") {
      webcamEl.textContent = `Status: Shared with Hologram Mode — ${status.detail}`;
      webcamEl.dataset["state"] = status.state;
      webcamEl.classList.toggle("failed", isError);
    } else {
      webcamEl.textContent = `Status: ${DEFAULT_WEBCAM_OFF_TEXT}`;
      webcamEl.dataset["state"] = "off";
      webcamEl.classList.remove("failed");
    }
  }

  const holoEl = document.getElementById("hologramMode-status");
  if (holoEl) {
    if (hologramModeChecked) {
      holoEl.textContent = `Status: ${status.detail}`;
      holoEl.dataset["state"] = status.state;
      holoEl.classList.toggle("failed", isError);
    } else {
      holoEl.textContent = `Status: ${DEFAULT_HOLOGRAM_OFF_TEXT}`;
      holoEl.dataset["state"] = "off";
      holoEl.classList.remove("failed");
    }
  }
}

/** Puts the app's settings on the page. */
function show(view: SettingsView): void {
  setAdvancedMode(view.advancedSettings);
  controlCenter?.syncAdvancedMode(view.advancedSettings);
  element("days").textContent =
    view.daysTogether === 1 ? "Day 1 aboard." : `Day ${view.daysTogether} aboard.`;

  showPosture(view);
  showOnboarding(view);
  showCharacterAndVision(view);
  showInferenceBackend(view);
  showCustomBrainModels(view, show);
  showSystem(view);
  phase1Panels?.syncView(view);
  phase3Panels?.syncView(view);
  roadmapV3Panels?.syncView(view);
  meshWizardHandle?.setTrustLedgerDevices(buildTrustLedgerDevices(view));

  fill(
    element<HTMLSelectElement>("brain"),
    [
      { value: "auto", label: "Choose for this computer" },
      ...view.brains.map((b) => ({ value: b.id, label: b.label })),
    ],
    view.brain,
  );
  fill(
    element<HTMLSelectElement>("language"),
    view.languages.map((language) => ({ value: language.code, label: language.label })),
    view.language,
  );
  choose(
    element<HTMLSelectElement>("thinkingTokens"),
    String(view.thinkingTokens),
    (value) => `${value} tokens (set in the settings file)`,
  );
  choose(
    element<HTMLSelectElement>("idleUnloadMinutes"),
    String(view.idleUnloadMinutes),
    (value) => `${value} quiet minutes (set in the settings file)`,
  );
  element<HTMLInputElement>("yieldToGames").checked = view.yieldToGames;
  element<HTMLInputElement>("quietInGames").checked = view.quietInGames;
  showTacticalOfficer(view);
  element<HTMLInputElement>("leanMemory").checked = view.leanMemory;
  element<HTMLInputElement>("fittingTools").checked = view.fittingTools;
  element<HTMLInputElement>("keepTraces").checked = view.keepTraces;
  element<HTMLInputElement>("lowPowerStage").checked = view.lowPowerStage;
  element<HTMLInputElement>("stageFullFrameRate").checked = view.stageFullFrameRate;

  const sessionNotice = element("desktop-session-notice");
  sessionNotice.hidden = !view.desktopSessionNotice;
  sessionNotice.textContent = view.desktopSessionNotice ?? "";

  fill(
    element<HTMLSelectElement>("voice"),
    [
      ...(view.designedVoicesReady
        ? view.voices.map((name) => ({
            value: name,
            label: `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`,
          }))
        : []),
      { value: LIGHT_VOICE, label: "Light (English only)" },
    ],
    view.voiceEngine === "light" || !view.designedVoicesReady ? LIGHT_VOICE : view.voiceDesign,
  );
  element("voice-note").textContent = view.designedVoicesReady
    ? "Picking one makes her say a line in it."
    : "Built-in voice is active. Optional Qwen-TTS designed voices can be set up in the 60s Setup Wizard.";
  element<HTMLInputElement>("speed").value = String(view.speed);
  element("speed-shown").textContent = `${view.speed.toFixed(2)}×`;
  element<HTMLSelectElement>("speak").value = view.speak;
  element<HTMLInputElement>("alwaysListening").checked = view.alwaysListening;
  const needsName = element<HTMLInputElement>("needsName");
  needsName.checked = view.needsName || view.alwaysListening;
  needsName.disabled = view.alwaysListening;
  const names = element<HTMLInputElement>("otherNames");
  if (document.activeElement !== names) names.value = view.otherNames.join(", ");
  const wakeWarnEl = document.getElementById("otherNames-warning");
  if (wakeWarnEl) {
    const warnings = view.wakeAliasWarnings ?? [];
    wakeWarnEl.hidden = warnings.length === 0;
    wakeWarnEl.textContent = warnings.join(" ");
  }

  element<HTMLInputElement>("lookWithoutAsking").checked = view.lookWithoutAsking;
  element<HTMLInputElement>("handsOff").checked = view.handsOff;
  element<HTMLInputElement>("keepConversations").checked = view.keepConversations;
  element("notes").textContent = `${view.notes} note${view.notes === 1 ? "" : "s"} so far.`;
  element("exchanges").textContent =
    `${view.pastExchanges} exchange${view.pastExchanges === 1 ? "" : "s"} kept, on this computer only.`;
  element<HTMLButtonElement>("forget").disabled = view.pastExchanges === 0;

  element<HTMLInputElement>("doNotDisturb").checked = view.doNotDisturb;
  element<HTMLInputElement>("presenceLockOnAway").checked = view.presenceLockOnAway === true;
  element<HTMLInputElement>("morningBriefing").checked = view.morningBriefing;
  element<HTMLInputElement>("startAtLogin").checked = view.startAtLogin;

  element<HTMLInputElement>("watch").checked = view.watch;
  const skip = element<HTMLInputElement>("watchSkip");
  if (document.activeElement !== skip) skip.value = view.watchSkip.join(", ");
  element<HTMLInputElement>("hearPc").checked = view.hearPc;
  const subs = view.liveSubtitles ?? DEFAULT_LIVE_SUBTITLES_CONFIG;
  liveSubtitlesChecked = subs.enabled;
  element<HTMLInputElement>("liveSubtitles").checked = subs.enabled;
  element<HTMLSelectElement>("liveSubtitles-mode").value = subs.mode;
  element<HTMLInputElement>("liveSubtitles-dualLine").checked = subs.dualLine;
  element<HTMLInputElement>("liveSubtitles-includeMicInCalls").checked = subs.includeMicInCalls;
  element<HTMLInputElement>("liveSubtitles-callsTranslate").checked = subs.callsTranslateToEnglish;
  const callsModeSelected = subs.mode === "calls";
  element<HTMLInputElement>("liveSubtitles-includeMicInCalls").disabled = !callsModeSelected;
  element<HTMLInputElement>("liveSubtitles-callsTranslate").disabled = !callsModeSelected;
  showSubtitlesStatus(view.liveSubtitlesStatus);
  const repair = view.selfRepair ?? { enabled: true, maxAttempts: 10 };
  element<HTMLInputElement>("selfRepair").checked = repair.enabled;
  const repairTries = element<HTMLInputElement>("selfRepair-maxAttempts");
  if (document.activeElement !== repairTries) repairTries.value = String(repair.maxAttempts);
  element<HTMLInputElement>("readNotices").checked = view.readNotices;
  const noticesSkip = element<HTMLInputElement>("noticesSkip");
  if (document.activeElement !== noticesSkip) noticesSkip.value = view.noticesSkip.join(", ");
  webcamPresenceChecked = view.webcamPresence;
  hologramModeChecked = view.hologramMode;
  windowPerchingChecked = view.windowPerching;
  element<HTMLInputElement>("webcamPresence").checked = view.webcamPresence;
  element<HTMLInputElement>("hologramMode").checked = view.hologramMode;
  element<HTMLInputElement>("windowPerching").checked = view.windowPerching;
  element<HTMLInputElement>("goWhereSheWorks").checked = view.goWhereSheWorks;
  showWebcamStatus(view.webcamPresenceStatus);
  showPerchStatus(view.windowPerchingStatus);
  element<HTMLInputElement>("workInPrograms").checked = view.workInPrograms;
  // Selections are read over the accessibility bus on Linux only: elsewhere the switch means nothing.
  element<HTMLInputElement>("keepAccessibilityOn").checked =
    view.theseTwo?.keepAccessibilityOn === true;
  element("keepAccessibilityOn-row").hidden = view.theseTwo?.readsSelections !== true;
  element("hands-note").textContent =
    view.hands === null
      ? "Not available here: the helper could not start."
      : [
          view.hands.controls
            ? "She can read and press programs' buttons and menus."
            : view.station.platform === "win32"
              ? "Using Windows screen reading, pointer, and keyboard controls."
              : "She cannot read programs' controls here (python-gobject is missing).",
          view.hands.input
            ? "She can also click and type like a person."
            : "She cannot click or type here.",
          "You are asked before she works in each program, and again for anything that reads like deleting, sending or confirming.",
        ].join(" ");
  showStation(view, show);
  showMcpServers(view, show);
  showWindowsAgentPlatform(view, show);
  showListeners(view);
  showConnectors(view, show);
  showDreamingStatus(view);
  dreamingJournalPanel?.syncView(view);
  showSyncPairing(view, show);
  showRecallModelStatus(view);
  showHelperModels(view, show);
  showFasterReplies();
  refreshMemoryManager(show);
  showMachines(view, show);
  showCalendars(view);
  showVocabulary(view);
  showLessons();

  const searxng = element<HTMLInputElement>("searxngUrl");
  if (document.activeElement !== searxng) searxng.value = view.searxngUrl;
  const brave = element<HTMLInputElement>("braveApiKey");
  if (document.activeElement !== brave) brave.value = "";
  brave.placeholder = view.hasBraveKey
    ? "A key is set. Type a new one to replace it."
    : "Paste a key to use it";
  element("brave-note").textContent = view.hasBraveKey
    ? "To remove the key, clear this box and press Enter."
    : "";
  const limit = element<HTMLInputElement>("braveMonthlyLimit");
  if (document.activeElement !== limit) limit.value = String(view.braveMonthlyLimit);
  element("brave-limit-row").hidden = !view.hasBraveKey;
  element("brave-used").textContent =
    view.braveMonthlyLimit === 0
      ? `${view.braveUsed} used this month. No limit: she will keep searching however many it takes.`
      : `${view.braveUsed} used this month. Counted by calendar month, which may not be the day your plan renews. Past the limit she uses the open sources until the month ends. 0 means no limit.`;
}

let vocabularyAudio: HTMLAudioElement | null = null;

/** The words he taught her, one row each. His text is set as text, never as markup. */
function showVocabulary(view: SettingsView): void {
  element("vocabulary-list").replaceChildren(
    ...view.vocabulary.map((word) => {
      const item = document.createElement("li");
      const what = document.createElement("span");
      what.textContent = [
        word.term,
        `heard as: ${word.heardAs.join(", ")}`,
        ...(word.sayAs ? [`say: ${word.sayAs}`] : []),
        "You set this",
      ].join(" · ");
      const note = document.createElement("span");
      note.className = "why";
      note.setAttribute("role", "status");
      const listen = document.createElement("button");
      listen.type = "button";
      listen.className = "quiet";
      listen.textContent = "Listen";
      listen.setAttribute("aria-label", `Listen to ${word.term}`);
      listen.addEventListener("click", () => {
        note.textContent = "";
        void bridge
          .sayVocabulary(word.id)
          .then((address) => {
            if (!address) {
              note.textContent = "Her voice isn't ready yet.";
              return;
            }
            vocabularyAudio?.pause();
            vocabularyAudio = new Audio(address);
            void vocabularyAudio.play().catch((error: unknown) => {
              note.textContent = ipcErrorText(error, "She could not say it.");
            });
          })
          .catch((error: unknown) => {
            note.textContent = ipcErrorText(error, "She could not say it.");
          });
      });
      const forget = document.createElement("button");
      forget.type = "button";
      forget.className = "danger";
      forget.textContent = "Forget";
      forget.setAttribute("aria-label", `Forget ${word.term}`);
      forget.addEventListener("click", () => {
        void bridge
          .forgetVocabulary(word.id)
          .then(show)
          .catch((error: unknown) => stamp(ipcErrorText(error, "Not forgotten"), true));
      });
      item.append(what, note, listen, forget);
      return item;
    }),
  );
}

element<HTMLFormElement>("vocabulary-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const term = element<HTMLInputElement>("vocabulary-term");
  const heard = element<HTMLInputElement>("vocabulary-heard");
  const say = element<HTMLInputElement>("vocabulary-say");
  const note = element("vocabulary-note");
  const add = element<HTMLButtonElement>("vocabulary-add");
  const sayAs = say.value.trim();
  const heardAs = heard.value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  add.disabled = true;
  note.textContent = "";
  bridge
    .addVocabulary({ term: term.value, heardAs, ...(sayAs ? { sayAs } : {}) })
    .then(
      (fresh) => {
        term.value = "";
        heard.value = "";
        say.value = "";
        show(fresh);
        stamp("Added");
      },
      (error: unknown) => {
        // What he typed stays, so he can mend it.
        note.textContent = ipcErrorText(error, "That did not work.");
      },
    )
    .finally(() => {
      add.disabled = false;
    });
});

function showCalendars(view: SettingsView): void {
  element("calendars").replaceChildren(
    ...view.calendars.map((calendar) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = `${calendar.name}: ${calendar.where}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        void bridge
          .removeCalendar(calendar.name)
          .then((fresh) => {
            show(fresh);
            stamp("Removed");
          })
          .catch((error: unknown) => stamp(ipcErrorText(error, "Not removed"), true));
      });
      item.append(name, remove);
      return item;
    }),
  );
  choose(
    element<HTMLSelectElement>("headsUpMinutes"),
    String(view.headsUpMinutes),
    (value) => `${value} minutes before (set in the settings file)`,
  );
}

element<HTMLFormElement>("calendar-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = element<HTMLInputElement>("calendar-name");
  const source = element<HTMLInputElement>("calendar-source");
  const note = element("calendar-note");
  const add = element<HTMLButtonElement>("calendar-add");
  add.disabled = true;
  note.textContent = "";
  bridge
    .addCalendar({ name: name.value, source: source.value })
    .then(
      (result) => {
        if (!result.ok) {
          note.textContent = result.why;
          return;
        }
        // Where it is does not stay on the page once it has been taken.
        name.value = "";
        source.value = "";
        show(result.view);
        stamp("Added");
      },
      () => {
        note.textContent = "That did not work.";
      },
    )
    .finally(() => {
      add.disabled = false;
    });
});

/** Reads what is really set and redraws; when it cannot be read, says why. */
function reload(): Promise<void> {
  return bridge.load().then(show, (error: unknown) => {
    stamp(ipcErrorText(error, "The settings could not be read."), true);
  });
}

/** Saves a change and redraws; `false` when it was refused (the reason is stamped). */
async function save(patch: SettingsPatch): Promise<boolean> {
  try {
    show(await bridge.save(patch));
    stamp("Saved");
    return true;
  } catch (error) {
    // Put the page back to what is really set, and say what went wrong. If it cannot be
    // read either, the reason for the refusal is still said.
    await bridge
      .load()
      .then(show)
      .catch(() => undefined);
    stamp(ipcErrorText(error, "Not saved"), true);
    return false;
  }
}

function onChange<T extends HTMLElement>(id: string, patch: (control: T) => SettingsPatch): void {
  const control = element<T>(id);
  control.addEventListener("change", () => void save(patch(control)));
}

const toggles = [
  "alwaysListening",
  "needsName",
  "lookWithoutAsking",
  "handsOff",
  "keepConversations",
  "doNotDisturb",
  "presenceLockOnAway",
  "morningBriefing",
  "startAtLogin",
  "workInPrograms",
  "watch",
  "hearPc",
  "readNotices",
  "webcamPresence",
  "hologramMode",
  "windowPerching",
  "goWhereSheWorks",
  "station",
  "pingPhone",
  "yieldToGames",
  "quietInGames",
  "leanMemory",
  "fittingTools",
  "keepTraces",
  "lowPowerStage",
  "stageFullFrameRate",
] as const;
for (const name of toggles) {
  onChange<HTMLInputElement>(name, (control) => ({ [name]: control.checked }));
}

onChange<HTMLInputElement>("liveSubtitles", (control) => ({
  liveSubtitles: { enabled: control.checked },
}));
onChange<HTMLSelectElement>("liveSubtitles-mode", (control) => ({
  liveSubtitles: { mode: control.value as LiveSubtitlesMode },
}));
onChange<HTMLInputElement>("liveSubtitles-dualLine", (control) => ({
  liveSubtitles: { dualLine: control.checked },
}));
onChange<HTMLInputElement>("liveSubtitles-includeMicInCalls", (control) => ({
  liveSubtitles: { includeMicInCalls: control.checked },
}));
onChange<HTMLInputElement>("liveSubtitles-callsTranslate", (control) => ({
  liveSubtitles: { callsTranslateToEnglish: control.checked },
}));

onChange<HTMLInputElement>("keepAccessibilityOn", (control) => ({
  theseTwo: { keepAccessibilityOn: control.checked },
}));

onChange<HTMLInputElement>("selfRepair", (control) => ({
  selfRepair: { enabled: control.checked },
}));
onChange<HTMLInputElement>("selfRepair-maxAttempts", (control) => ({
  selfRepair: { maxAttempts: Number(control.value) },
}));

onChange<HTMLSelectElement>("brain", (control) => ({ brain: control.value }));
onChange<HTMLSelectElement>("language", (control) => ({
  language: control.value as SettingsView["language"],
}));
onChange<HTMLSelectElement>("thinkingTokens", (control) => ({
  thinkingTokens: Number(control.value),
}));
onChange<HTMLSelectElement>("headsUpMinutes", (control) => ({
  headsUpMinutes: Number(control.value),
}));
onChange<HTMLSelectElement>("idleUnloadMinutes", (control) => ({
  idleUnloadMinutes: Number(control.value),
}));
onChange<HTMLSelectElement>("speak", (control) => ({
  speak: control.value as SettingsView["speak"],
}));
onChange<HTMLSelectElement>("voice", (control) =>
  control.value === LIGHT_VOICE
    ? { voice: { engine: "light", design: "" } }
    : { voice: { engine: "full", design: control.value } },
);
onChange<HTMLInputElement>("speed", (control) => ({ speed: Number(control.value) }));
element<HTMLInputElement>("speed").addEventListener("input", (event) => {
  element("speed-shown").textContent =
    `${Number((event.target as HTMLInputElement).value).toFixed(2)}×`;
});
onChange<HTMLInputElement>("otherNames", (control) => ({
  otherNames: control.value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean),
}));
onChange<HTMLInputElement>("watchSkip", (control) => ({
  watchSkip: control.value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean),
}));
onChange<HTMLInputElement>("noticesSkip", (control) => ({
  noticesSkip: control.value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean),
}));
onChange<HTMLInputElement>("searxngUrl", (control) => ({ searxngUrl: control.value.trim() }));
const braveApiKeyInput = element<HTMLInputElement>("braveApiKey");
let skipNextBraveChange = false;
braveApiKeyInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  skipNextBraveChange = true;
  void save({ braveApiKey: braveApiKeyInput.value.trim() }).finally(() => {
    skipNextBraveChange = false;
  });
});
braveApiKeyInput.addEventListener("change", () => {
  if (skipNextBraveChange) return;
  void save({ braveApiKey: braveApiKeyInput.value.trim() });
});
element<HTMLInputElement>("braveMonthlyLimit").addEventListener("change", (event) => {
  const control = event.target as HTMLInputElement;
  const typed = control.value.trim();
  const limit = Number(typed);
  // An emptied or mistyped box must not quietly become 0, which means "no limit".
  if (typed === "" || !Number.isFinite(limit) || limit < 0 || limit > 1_000_000) {
    // Put the box back to what is set; if that cannot be read, the reason below still stands.
    void bridge
      .load()
      .then(show)
      .catch(() => undefined);
    stamp("Type a number from 0 to 1,000,000. 0 means no limit.", true);
    return;
  }
  void save({ braveMonthlyLimit: Math.round(limit) });
});

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-open]")) {
  button.addEventListener("click", () => bridge.open(button.dataset["open"] as SettingsPage));
}
element<HTMLButtonElement>("forget").addEventListener("click", (event) => {
  const btn = event.currentTarget as HTMLButtonElement;
  if (btn.disabled) return;
  btn.disabled = true;
  void bridge
    .forgetConversations()
    .then(show)
    .catch((error: unknown) => {
      btn.disabled = false;
      stamp(ipcErrorText(error, "Not forgotten"), true);
    });
});

onChange<HTMLInputElement>("advancedSettings", (control) => {
  setAdvancedMode(control.checked);
  controlCenter?.syncAdvancedMode(control.checked);
  return { advancedSettings: control.checked };
});

wireSearchAndPresets(save);
controlCenter = wireControlCenterTabs();
phase1Panels = mountPhase1ControlCenterPanels(bridge, { onViewUpdated: show });
phase3Panels = mountPhase3ControlCenterPanels(bridge, {
  autoLoad: false,
  onViewUpdated: show,
});
roadmapV3Panels = mountRoadmapV3Panels(bridge, {
  save,
  autoLoad: false,
  onViewUpdated: show,
});
dreamingJournalPanel = mountDreamingJournalPanelById(bridge, {
  autoLoad: false,
  onViewUpdated: show,
});
mountWasmCommunityKeysPanel(bridge);
const avatarStudioRoot = document.getElementById("avatar-studio-root");
if (avatarStudioRoot) {
  mountAvatarStudioPanel(avatarStudioRoot, bridge);
}
if (bridge.mcpDirectory) {
  mountMcpDirectoryPanelById(bridge.mcpDirectory, undefined, { autoLoad: false });
}
if (bridge.tailscaleMesh) {
  const revokeFn = bridge.tailscaleMesh.revokeEverywhere;
  meshWizardHandle = mountTailscaleMeshWizardById(bridge.tailscaleMesh, undefined, {
    autoDiscover: false,
    ...(revokeFn
      ? {
          revokeEverywhere: async (deviceId: string, opts?: { reason?: string }) => {
            const res = await revokeFn(deviceId, opts);
            if (!res || res.ok !== false) {
              void reload();
            }
            return res || undefined;
          },
        }
      : {}),
  });
}
wireOnboarding(show, save);
wireDevices(show);
wireCharacterAndVision(show, save);
wireMcpSettings(show);
wireWindowsAgentPlatform(show, save);
wirePluginConnections();
wireListeners(show, save);
wireConnectors(show);
wireMemoryManager(show);
wireSyncPairing(show, save);
wireInferenceBackend(save);
wireFasterReplies();
wireCustomBrainModels(show, save);
wireFleet(show);
wireTraces();
wireSystem(show, save);
mountUpdatesDiagnosticsPanel(bridge, { autoLoad: true });
mountBetaReportDrawer(bridge);
mountMemoryOsPrivacyPanel(bridge, { autoLoad: true });
mountComputeSentinelPanel(bridge, { autoLoad: true });
mountSmartHomeMatterPanel(bridge, { autoLoad: true });
mountPluginsFormalBadgePanel(bridge, { autoLoad: true });
mountDreamingCompartmentsPanel(bridge, { autoLoad: true });
mountHouseholdRoomsPanel(bridge, { autoLoad: true });
mountReachyEmbodimentPanel(bridge, { autoLoad: true });
mountVrmXrContinuityPanel(bridge, { autoLoad: true });
mountSmartTurnPanel(bridge, { autoLoad: true });
mountMemoryV7Panel(bridge, { autoLoad: true });
mountTruthfulnessPanel(bridge, { autoLoad: true });
mountProactivityPanel(bridge, { autoLoad: true });
mountRealtimeReflexPanel(bridge, { autoLoad: true });
mountSovereignRecoveryPanel(bridge, { autoLoad: true });
mountFlourishingPanel(bridge, { autoLoad: true });
wireTacticalOfficer(show, save);
bridge.onWebcamStatus?.(showWebcamStatus);
bridge.onPerchStatus?.(showPerchStatus);
bridge.onSubtitlesStatus?.(showSubtitlesStatus);
bridge.onTacticalStatus?.(showTacticalOfficerStatus);
bridge.onWindowsAgentStatus?.(showWindowsAgentPlatformStatus);

// The tray menu changes the same settings; pick those changes up when the window comes back
// without replacing list DOM nodes mid-click (which would drop the user's first click).
let pointerDownInWindow = false;
let pendingFocusReload = false;
let pendingFocusView: SettingsView | null = null;
let focusReloadTimer = 0;

const flushPendingFocusReload = (): void => {
  if (pointerDownInWindow) return;
  if (pendingFocusView !== null) {
    const view = pendingFocusView;
    pendingFocusView = null;
    pendingFocusReload = false;
    show(view);
    return;
  }
  if (pendingFocusReload) {
    pendingFocusReload = false;
    void reload();
  }
};

const notePointerDown = (): void => {
  pointerDownInWindow = true;
  window.clearTimeout(focusReloadTimer);
};
const notePointerUp = (): void => {
  if (!pointerDownInWindow) return;
  pointerDownInWindow = false;
  if (pendingFocusReload || pendingFocusView !== null) {
    window.clearTimeout(focusReloadTimer);
    focusReloadTimer = window.setTimeout(flushPendingFocusReload, 0);
  }
};
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("pointerdown", notePointerDown, true);
  document.addEventListener("mousedown", notePointerDown, true);
}
window.addEventListener("pointerup", notePointerUp, true);
window.addEventListener("mouseup", notePointerUp, true);
window.addEventListener("pointercancel", notePointerUp, true);
window.addEventListener("blur", () => {
  pointerDownInWindow = false;
  window.clearTimeout(focusReloadTimer);
});

window.addEventListener("focus", () => {
  if (pointerDownInWindow) {
    pendingFocusReload = true;
    return;
  }
  bridge.load().then(
    (view) => {
      if (pointerDownInWindow) {
        pendingFocusView = view;
        return;
      }
      show(view);
    },
    (error: unknown) => {
      stamp(ipcErrorText(error, "The settings could not be read."), true);
    },
  );
});
void reload();
