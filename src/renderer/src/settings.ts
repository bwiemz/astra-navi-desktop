import "./settings.css";
import "./settings/mcpDirectoryPanel.css";
import "./settings/phase3Panels.css";
import { FAILURE_WORDS } from "../../shared/plainWords.ts";
import type { SettingsPatch, SettingsView } from "../../shared/settings.ts";
import { restoreBackup } from "./settings/backup.ts";
import { nameControls } from "./settings/controlNames.ts";
import {
  tabSpec,
  wireControlCenterTabs,
  type ControlCenterTabId,
} from "./settings/controlCenterTabs.ts";
import {
  bridge,
  element,
  ipcErrorText,
  machineWords,
  notSavedText,
  problemWords,
  setAdvancedMode,
  stamp,
  stampProblem,
} from "./settings/dom.ts";
import { wireDownloads } from "./settings/downloads.ts";
import { onPerch, onSubtitles, onWebcam, showLiveStatus } from "./settings/liveStatus.ts";
import { arrangeNotices, showNotices, wireNotices } from "./settings/notices.ts";
import { showOnboarding, wireOnboarding } from "./settings/onboarding.ts";
import {
  buildDeveloper,
  buildEngine,
  buildHearing,
  buildHome,
  buildNetwork,
  buildRules,
  buildStores,
  buildTools,
} from "./settings/pageAdvanced.ts";
import { buildAstra } from "./settings/pageAstra.ts";
import { buildBrain } from "./settings/pageBrain.ts";
import type { BuildPage, PageContext } from "./settings/pageContext.ts";
import { buildDevices } from "./settings/pageDevices.ts";
import { buildMemory } from "./settings/pageMemory.ts";
import { buildSafety } from "./settings/pageSafety.ts";
import { buildUpdates } from "./settings/pageUpdates.ts";
import { buildVoice } from "./settings/pageVoice.ts";
import { wireSearch } from "./settings/searchAndPresets.ts";
import { sectionOf } from "./settings/searchIndex.ts";
import { showTacticalOfficerStatus } from "./settings/tacticalOfficer.ts";
import { showWindowsAgentPlatformStatus } from "./settings/windowsAgentPlatform.ts";
import { mountSlotsIn } from "./settingsPanels/index.ts";

/**
 * The Settings window: the frame around the pages, the notices, reading and saving. A page is
 * built when it is first opened, so that opening the window reads only what it shows.
 */

const PAGES: Readonly<Record<ControlCenterTabId, BuildPage>> = {
  companion: buildAstra,
  voice: buildVoice,
  brain: buildBrain,
  memory: buildMemory,
  devices: buildDevices,
  safety: buildSafety,
  updates: buildUpdates,
  engine: buildEngine,
  hearing: buildHearing,
  stores: buildStores,
  tools: buildTools,
  home: buildHome,
  network: buildNetwork,
  rules: buildRules,
  developer: buildDeveloper,
};

let latest: SettingsView | null = null;
const opened = new Map<ControlCenterTabId, (view: SettingsView) => void>();
/** Opened, or tried: what is wired once must not be wired twice. */
const tried = new Set<ControlCenterTabId>();
/** The pages that could not be built or drawn, and why: a fault stays on its own page. */
const faults = new Map<ControlCenterTabId, unknown>();
let inSight: readonly ControlCenterTabId[] = [];

function attempt(id: ControlCenterTabId, work: () => void): void {
  try {
    work();
    faults.delete(id);
  } catch (error) {
    console.error(error);
    faults.set(id, error);
  }
}

function showFaults(): void {
  const fault = inSight.find((id) => faults.has(id));
  element("page-problem").hidden = fault === undefined;
  if (fault !== undefined) {
    const why = ipcErrorText(faults.get(fault), FAILURE_WORDS.programming.sentence);
    element("page-problem-why").textContent = why;
  }
  arrangeNotices();
}

/** Puts the app's settings on every page that was opened. */
function show(view: SettingsView): void {
  latest = view;
  setAdvancedMode(view.advancedSettings);
  pages.syncAdvancedMode(view.advancedSettings);
  element("days").textContent = `Day ${view.daysTogether} together`;
  showNotices(view);
  showLiveStatus(view);
  for (const [id, showPage] of opened) attempt(id, () => showPage(view));
  showFaults();
  showOnboarding(view);
}

const sayNotRead = (error: unknown): void => {
  const text = problemWords(error)?.sentence ?? ipcErrorText(error, "The settings could not be read.");
  stampProblem(text, "Try again", () => void reload(), machineWords(error));
};

/** Reads what is really set and redraws; when it cannot be read, says why. */
function reload(): Promise<void> {
  return bridge.load().then(show, sayNotRead);
}

/** Saves a change and redraws; `false` when it was refused (the reason is said). */
async function save(patch: SettingsPatch): Promise<boolean> {
  let fresh: SettingsView;
  try {
    fresh = await bridge.save(patch);
  } catch (error) {
    // The page goes back to what is really set. Trying the same again helps only when the
    // computer was the reason, not when the setting was refused.
    const text = notSavedText(error);
    const machine = machineWords(error);
    if (machine) stampProblem(text, "Try again", () => void save(patch), machine);
    else stamp(text, true);
    await bridge
      .load()
      .then(show)
      .catch(() => undefined);
    return false;
  }
  show(fresh);
  stamp("Saved");
  return true;
}

const page: PageContext = {
  show,
  save,
  reload,
  current: () => latest,
  reveal: (elementId) => {
    const section = sectionOf(elementId);
    if (section) pages.revealSection(section);
    pages.revealElement(elementId);
  },
};

function openPages(tabs: readonly ControlCenterTabId[]): void {
  inSight = tabs;
  for (const id of tabs) {
    if (tried.has(id)) continue;
    tried.add(id);
    attempt(id, () => {
      const sections = (tabSpec(id)?.sections ?? []).map((section) => element(section));
      for (const section of sections) mountSlotsIn(section);
      const showPage = PAGES[id](page);
      for (const section of sections) nameControls(section);
      opened.set(id, showPage);
      if (latest) showPage(latest);
    });
  }
  showFaults();
}

// Everything from the start: also what a page left half built.
element<HTMLButtonElement>("page-problem-again").addEventListener("click", () =>
  window.location.reload(),
);

const advanced = element<HTMLInputElement>("advancedSettings");

const pages = wireControlCenterTabs({
  onOpen: openPages,
  turnAdvancedOn: () => {
    setAdvancedMode(true);
    void save({ advancedSettings: true });
  },
});

advanced.addEventListener("change", () => {
  setAdvancedMode(advanced.checked);
  pages.syncAdvancedMode(advanced.checked);
  void save({ advancedSettings: advanced.checked });
});

wireSearch(({ sectionId, targetId }) => {
  pages.revealSection(sectionId);
  if (targetId) pages.revealElement(targetId);
});
wireNotices(show, () => {
  pages.selectTab("updates");
  return restoreBackup();
});
wireDownloads(() => void reload());
wireOnboarding(show, save);

bridge.onWebcamStatus?.(onWebcam);
bridge.onPerchStatus?.(onPerch);
bridge.onSubtitlesStatus?.(onSubtitles);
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
      sayNotRead(error);
    },
  );
});
void reload();
