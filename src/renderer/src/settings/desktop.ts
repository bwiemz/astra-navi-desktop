import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { element } from "./dom.ts";

/** Where she stands on the desktop, and the keyboard shortcuts. */

const HOTKEYS = {
  pushToTalk: "hotkey-ptt",
  summonHide: "hotkey-summon",
  clickThrough: "hotkey-click",
  markSelection: "hotkey-mark",
  dismissMarks: "hotkey-dismiss",
} as const satisfies Record<keyof SettingsView["hotkeys"], string>;

export function showDesktop(view: SettingsView): void {
  element<HTMLSelectElement>("windowMode").value = view.windowMode;
  for (const [key, id] of Object.entries(HOTKEYS)) {
    const field = element<HTMLInputElement>(id);
    if (document.activeElement !== field) {
      field.value = view.hotkeys[key as keyof typeof HOTKEYS];
    }
  }
}

export function wireDesktop(save: (patch: SettingsPatch) => Promise<boolean>): void {
  const windowMode = element<HTMLSelectElement>("windowMode");
  windowMode.addEventListener("change", () => {
    void save({ windowMode: windowMode.value as SettingsView["windowMode"] });
  });
  element<HTMLButtonElement>("hotkey-save").addEventListener("click", () => {
    const status = element("hotkey-status");
    const pushToTalk = element<HTMLInputElement>("hotkey-ptt").value.trim();
    const summonHide = element<HTMLInputElement>("hotkey-summon").value.trim();
    const clickThrough = element<HTMLInputElement>("hotkey-click").value.trim();
    const markSelection = element<HTMLInputElement>("hotkey-mark").value.trim();
    const dismissMarks = element<HTMLInputElement>("hotkey-dismiss").value.trim();
    const hotkeys = { pushToTalk, summonHide, clickThrough, markSelection, dismissMarks };
    status.textContent = "One moment.";
    void save({ hotkeys }).then((saved) => {
      // The stamp below says why, and whether it is stored: one that another program holds is.
      status.textContent = !saved
        ? "Not all of them work."
        : Object.values(hotkeys).some((key) => key !== "")
          ? "They work now."
          : "She has no shortcuts now.";
    });
  });
}
