import {
  detectActivePosture,
  POSTURE_PRESETS,
  type SettingsPatch,
  type SettingsView,
} from "../../../shared/settings.ts";
import { element, stamp } from "./dom.ts";
import { buildSearchIndex, searchSettings, type SearchEntry } from "./searchIndex.ts";

const postureButtons = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>(".posture-btn[data-posture]"),
];

/** Marks the choice that fits the settings, or says that it is a mix of the user's own. */
export function showPosture(view: SettingsView): void {
  const active = detectActivePosture(view);
  const label = POSTURE_PRESETS.find((preset) => preset.id === active)?.label;
  element("posture-active-label").textContent = `Active: ${label ?? "Custom"}`;
  for (const button of postureButtons()) {
    const chosen = button.dataset["posture"] === active;
    button.classList.toggle("is-active", chosen);
    button.setAttribute("aria-pressed", String(chosen));
  }
}

export function wirePostures(save: (patch: SettingsPatch) => Promise<boolean>): void {
  for (const button of postureButtons()) {
    button.addEventListener("click", () => {
      const preset = POSTURE_PRESETS.find((each) => each.id === button.dataset["posture"]);
      if (!preset) return;
      void save(preset.patch).then((saved) => {
        // When it was refused, the stamp already says why: do not write over it.
        if (saved) stamp(`Set to "${preset.label}"`);
      });
    });
  }
}

/** So many at once; the rest is behind a button. */
const FIRST_RESULTS = 12;

/**
 * "Find a setting": the results take the place of the page while something is typed, whatever
 * page they are on and whether that page was opened yet. Choosing one goes there.
 */
export function wireSearch(goTo: (entry: SearchEntry) => void): void {
  const input = element<HTMLInputElement>("settings-search");
  const clear = element<HTMLButtonElement>("settings-search-clear");
  const count = element("settings-search-count");
  const results = element("search-results");
  const list = element("search-results-list");
  const more = element<HTMLButtonElement>("search-results-more");
  let index: readonly SearchEntry[] = [];
  /** How many parts of the pages were there when the index was made; opening a page adds some. */
  let madeFrom = -1;
  let all = false;

  const upToDate = (): readonly SearchEntry[] => {
    const parts = document.querySelectorAll('[data-panel-mounted="true"]').length;
    if (parts !== madeFrom) {
      index = buildSearchIndex();
      madeFrom = parts;
    }
    return index;
  };

  const close = (): void => {
    input.value = "";
    draw();
  };

  const row = (entry: SearchEntry): HTMLElement => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "result";
    const title = document.createElement("strong");
    title.textContent = entry.title;
    const where = document.createElement("span");
    where.className = "why";
    where.textContent = entry.group === "" ? entry.detail : `${entry.page} › ${entry.group}`;
    button.append(title, where);
    button.addEventListener("click", () => {
      close();
      goTo(entry);
    });
    item.append(button);
    return item;
  };

  const draw = (): void => {
    const query = input.value.trim();
    clear.hidden = query === "";
    results.hidden = query === "";
    if (query === "") {
      delete document.body.dataset["searching"];
      count.textContent = "";
      list.replaceChildren();
      all = false;
      return;
    }
    document.body.dataset["searching"] = "true";
    const found = searchSettings(upToDate(), query);
    count.textContent =
      found.length === 0
        ? "No matching settings found."
        : `Showing ${found.length} matching setting${found.length === 1 ? "" : "s"}.`;
    const shown = all ? found : found.slice(0, FIRST_RESULTS);
    list.replaceChildren(...shown.map(row));
    more.hidden = shown.length === found.length;
    more.textContent = `Show ${found.length - shown.length} more`;
  };

  const buttons = (): HTMLButtonElement[] => [...list.querySelectorAll<HTMLButtonElement>("button")];

  // Made ready while he moves to the keys, so that the first letter does not wait for it.
  input.addEventListener("focus", () => void window.setTimeout(upToDate, 0));
  input.addEventListener("input", () => {
    all = false;
    draw();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && input.value !== "") {
      event.preventDefault();
      close();
    } else if (event.key === "Enter") {
      event.preventDefault();
      buttons()[0]?.click();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons()[0]?.focus();
    }
  });
  list.addEventListener("keydown", (event) => {
    const shown = buttons();
    const at = shown.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      input.focus();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      shown[at + 1]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      (at > 0 ? shown[at - 1] : input)?.focus();
    }
  });
  more.addEventListener("click", () => {
    const next = list.children.length;
    all = true;
    draw();
    buttons()[next]?.focus();
  });
  clear.addEventListener("click", () => {
    close();
    input.focus();
  });
  document.addEventListener("keydown", (event) => {
    const wanted =
      (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k";
    // The set-up is in front of the page while it is open.
    if (!wanted || !element("onboarding-wizard").hidden) return;
    event.preventDefault();
    input.focus();
    input.select();
  });
}
