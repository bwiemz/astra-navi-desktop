import type { SettingsPage, SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element } from "./dom.ts";

/** What every page of Settings is given. */
export interface PageContext {
  /** Puts fresh settings on every page that has been opened. */
  readonly show: (view: SettingsView) => void;
  /** Saves and redraws; `false` when it was refused (the reason is said on the page). */
  readonly save: (patch: SettingsPatch) => Promise<boolean>;
  readonly reload: () => Promise<void>;
  /** The settings as they were last read. */
  readonly current: () => SettingsView | null;
  /** Opens the page an element is on, and brings it into view. */
  readonly reveal: (elementId: string) => void;
}

/**
 * Wires one page, once, when it is first opened. What it returns puts the settings on it, then
 * and each time they change.
 */
export type BuildPage = (page: PageContext) => (view: SettingsView) => void;

/** Saves what a control says as soon as it is changed. */
export function onChange<T extends HTMLElement>(
  page: PageContext,
  id: string,
  patch: (control: T) => SettingsPatch,
): void {
  const control = element<T>(id);
  control.addEventListener("change", () => void page.save(patch(control)));
}

type Toggle = {
  [Key in keyof SettingsPatch]-?: NonNullable<SettingsPatch[Key]> extends boolean ? Key : never;
}[keyof SettingsPatch];

/** Switches whose element carries the name of the setting. */
export function onToggles(page: PageContext, names: readonly Toggle[]): void {
  for (const name of names) {
    onChange<HTMLInputElement>(page, name, (control) => ({ [name]: control.checked }));
  }
}

/** "signal, thunderbird" as a list. */
export const commaList = (typed: string): string[] =>
  typed
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

/** Writes a saved text into its field, but never under the user's fingers. */
export function showText(id: string, value: string): void {
  const field = element<HTMLInputElement>(id);
  if (document.activeElement !== field) field.value = value;
}

/** Buttons that open one of her lists as a window of its own. */
export function wireOpeners(sectionId: string): void {
  const section = element(sectionId);
  for (const button of section.querySelectorAll<HTMLButtonElement>("button[data-open]")) {
    button.addEventListener("click", () => bridge.open(button.dataset["open"] as SettingsPage));
  }
}
