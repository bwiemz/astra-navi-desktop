import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";

export { ipcErrorText, machineWords, notSavedText, problemWords } from "./errorWords.ts";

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

const saved = element<HTMLParagraphElement>("saved");
let savedTimer = 0;
/** What the button beside the line does while it is there. */
let help: () => void = () => undefined;
document.getElementById("saved-again")?.addEventListener("click", () => {
  saved.classList.remove("on");
  element("saved-again").hidden = true;
  foldMachineWords(element("saved-again"), null);
  help();
});

/** The one line that says whether a change was saved. It goes by itself; a failure stays longer. */
export function stamp(text: string, failed = false): void {
  saved.textContent = text;
  saved.classList.toggle("failed", failed);
  saved.classList.add("on");
  const again = document.getElementById("saved-again");
  if (again) {
    again.hidden = true;
    foldMachineWords(again, null);
  }
  window.clearTimeout(savedTimer);
  savedTimer = window.setTimeout(() => saved.classList.remove("on"), failed ? 8000 : 1600);
}

/**
 * The same with the one button that helps, and the machine's own words folded away beside it. It
 * stays until the button is pressed or something else is said.
 */
export function stampProblem(
  text: string,
  button: string,
  press: () => void,
  machine: string | null = null,
): void {
  stamp(text, true);
  window.clearTimeout(savedTimer);
  const again = element<HTMLButtonElement>("saved-again");
  again.textContent = button;
  again.hidden = false;
  help = press;
  foldMachineWords(again, machine);
}

/** The machine's own words, folded away right after `place`. `null` takes them away again. */
export function foldMachineWords(place: HTMLElement, machine: string | null): void {
  const next = place.nextElementSibling;
  const old = next?.classList.contains("machine-words") ? next : null;
  // Drawn again with the same words, it stays as he left it.
  if (machine !== null && old?.lastElementChild?.textContent === machine) return;
  old?.remove();
  if (machine === null) return;
  const fold = document.createElement("details");
  fold.className = "machine-words";
  const summary = document.createElement("summary");
  summary.textContent = "Technical details";
  const words = document.createElement("p");
  words.className = "why";
  words.textContent = machine;
  fold.append(summary, words);
  place.after(fold);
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

const drawnFrom = new WeakMap<HTMLElement, string>();

/**
 * Writes a list anew only when `facts`, what it shows, has changed, and then leaves the keyboard
 * on the button it was on (its `data-keep`): a page is redrawn while somebody uses it.
 */
export function drawList(
  list: HTMLElement,
  facts: unknown,
  items: () => readonly HTMLElement[],
): void {
  const now = JSON.stringify(facts);
  if (drawnFrom.get(list) === now) return;
  drawnFrom.set(list, now);
  const at = list.querySelector<HTMLElement>("[data-keep]:focus")?.dataset["keep"];
  list.replaceChildren(...items());
  if (at === undefined) return;
  [...list.querySelectorAll<HTMLElement>("[data-keep]")]
    .find((button) => button.dataset["keep"] === at)
    ?.focus();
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
