import type { HelperModelView, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, redrawFromSaved } from "./dom.ts";

/**
 * The helper models (her voice, her ears, describing the screen, finding notes by meaning):
 * where each stands, and the one control that lets it be downloaded. Nothing here fetches a
 * model until its button is pressed; switching a feature on elsewhere does not either.
 */

let refreshTimer = 0;

/** What each is for, in a few words; its own name stands in the line below. */
const TITLES: Readonly<Record<string, string>> = {
  recall: "Finding notes by meaning",
  florence2: "Seeing what a picture shows",
  moonshine: "Hearing English",
  whisper: "Hearing other languages and recordings",
  vad: "Noticing when someone speaks",
  kokoro: "Her built-in voice",
  qwenTts: "Her designed voice",
  nliSpanVerifier: "Checking her own answers",
};

export function aboutSize(megabytes: number): string {
  return megabytes >= 1000 ? `about ${(megabytes / 1000).toFixed(1)} GB` : `about ${megabytes} MB`;
}

function standing(model: HelperModelView): string {
  const what = `${model.name}, ${aboutSize(model.sizeMb)} from Hugging Face.`;
  switch (model.state) {
    case "on-disk":
      return `${model.name}. It is on this computer, so nothing is downloaded.`;
    case "downloading":
      return `${what} It is downloading.`;
    case "allowed":
      return `${what} You allowed it. It downloads the next time it is needed.`;
    case "failed":
      return model.detail;
    default:
      return `${what} Until you allow this one download, ${model.without}.`;
  }
}

function buttonLabel(model: HelperModelView): string | null {
  const size = aboutSize(model.sizeMb).replace("about ", "");
  switch (model.state) {
    case "on-disk":
    case "downloading":
      return null;
    case "allowed":
      return model.sizePinned ? `Download now (${size})` : null;
    case "failed":
      return `Try again (${size})`;
    default:
      return `Allow download (${size})`;
  }
}

function render(
  listId: string,
  noteId: string,
  models: readonly HelperModelView[],
  onView: (fresh: SettingsView) => void,
): void {
  const note = element(noteId);
  element<HTMLDivElement>(listId).replaceChildren(
    ...models.map((model) => {
      const row = document.createElement("div");
      row.className = "wiz-service-row";
      row.dataset["helperModel"] = model.key;
      const left = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = TITLES[model.key] ?? model.name;
      const what = document.createElement("div");
      what.className = "why";
      what.textContent = standing(model);
      left.append(title, what);
      row.append(left);
      const label = buttonLabel(model);
      if (label !== null) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quiet";
        button.textContent = label;
        button.addEventListener("click", () => {
          button.disabled = true;
          void bridge
            .allowHelperModel(model.key)
            .then((fresh) => {
              note.textContent = `${model.name}: download allowed.`;
              onView(fresh);
            })
            .catch((error: unknown) => {
              note.textContent = ipcErrorText(error, "Could not allow the download.");
              button.disabled = false;
            });
        });
        row.append(button);
      }
      return row;
    }),
  );
}

/** One list of the helper models, here or in the set-up; it looks again while one is downloading. */
export function renderHelperModels(
  listId: string,
  noteId: string,
  view: SettingsView,
  onView: (fresh: SettingsView) => void,
): void {
  const models = view.helperModels ?? [];
  render(listId, noteId, models, onView);
  window.clearTimeout(refreshTimer);
  if (models.some((model) => model.state === "downloading")) {
    refreshTimer = window.setTimeout(() => redrawFromSaved(onView), 4000);
  }
}
