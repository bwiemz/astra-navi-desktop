import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";

declare global {
  interface Window {
    aichanSettings: SettingsBridge;
  }
}

export const bridge = window.aichanSettings;

export function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The settings page is missing its "${id}" element.`);
  return found as T;
}

/** What a failed call said, without the wrapping Electron puts round a handler's message. */
export function ipcErrorText(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return (
    error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || fallback
  );
}

const saved = element<HTMLParagraphElement>("saved");
let savedTimer = 0;

export function stamp(text: string, failed = false): void {
  saved.textContent = text;
  saved.classList.toggle("failed", failed);
  saved.classList.add("on");
  window.clearTimeout(savedTimer);
  savedTimer = window.setTimeout(() => saved.classList.remove("on"), failed ? 6000 : 1600);
}

/**
 * Redraws the page from what is really set, after something the caller has already stamped.
 * If the settings cannot be read the page stays as it is: the stamp said what happened, and
 * a second message over it would hide that.
 */
export function redrawFromSaved(onView: (view: SettingsView) => void): void {
  void bridge
    .load()
    .then(onView)
    .catch(() => undefined);
}

/** What the stamp last said, for a part of the page that is in front of it. */
export function stamped(): string {
  return saved.textContent ?? "";
}

export function fill(
  select: HTMLSelectElement,
  options: readonly { value: string; label: string }[],
  value: string,
): void {
  select.replaceChildren(
    ...options.map((option) => {
      const item = document.createElement("option");
      item.value = option.value;
      item.textContent = option.label;
      return item;
    }),
  );
  // A value from the settings file that is not on the list (a custom model path) is still shown.
  if (!options.some((option) => option.value === value)) {
    const custom = document.createElement("option");
    custom.value = value;
    custom.textContent = value;
    select.append(custom);
  }
  select.value = value;
}

/** Selects a value in a fixed list, adding it when the settings file holds one that is not listed. */
export function choose(
  select: HTMLSelectElement,
  value: string,
  describe: (value: string) => string,
): void {
  for (const stale of select.querySelectorAll("option[data-custom]")) stale.remove();
  if (![...select.options].some((option) => option.value === value)) {
    const custom = document.createElement("option");
    custom.value = value;
    custom.textContent = describe(value);
    custom.dataset["custom"] = "";
    select.append(custom);
  }
  select.value = value;
}

export function setAdvancedMode(on: boolean): void {
  document.body.dataset["advanced"] = on ? "true" : "false";
  element<HTMLInputElement>("advancedSettings").checked = on;
}
