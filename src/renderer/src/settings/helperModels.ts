import type { HelperModelView, SettingsView } from "../../../shared/settings.ts";
import { bridge, element } from "./dom.ts";

/**
 * The helper models (her voice, her ears, describing the screen, finding notes by meaning):
 * where each stands, and the one control that lets it be downloaded. Nothing here fetches a
 * model until its button is pressed; switching a feature on elsewhere does not either.
 */

let refreshTimer = 0;

export function aboutSize(megabytes: number): string {
  return megabytes >= 1000 ? `about ${(megabytes / 1000).toFixed(1)} GB` : `about ${megabytes} MB`;
}

function standing(model: HelperModelView): string {
  const size = `${aboutSize(model.sizeMb)} from Hugging Face`;
  switch (model.state) {
    case "on-disk":
      return "On this computer · used without asking; nothing is downloaded.";
    case "downloading":
      return `Downloading (${size})…`;
    case "allowed":
      return `Allowed · it downloads (${size}) the next time it is needed.`;
    case "failed":
      return `${model.detail}`;
    default:
      return `Not downloaded, so ${model.without}. This needs a one-time download of ${size}. Nothing is fetched until you allow it.`;
  }
}

function buttonLabel(model: HelperModelView): string | null {
  const size = `${aboutSize(model.sizeMb)} from Hugging Face`;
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
      title.textContent = model.name;
      const what = document.createElement("div");
      what.className = "why";
      what.textContent = `It ${model.purpose}. ${standing(model)}`;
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
              const raw = error instanceof Error ? error.message : "Could not allow the download.";
              note.textContent = raw.replace(
                /^Error invoking remote method '[^']+': (?:Error: )?/,
                "",
              );
              button.disabled = false;
            });
        });
        row.append(button);
      }
      return row;
    }),
  );
}

/** Shows the helper models in Settings and in the setup wizard's optional-helpers step. */
export function showHelperModels(view: SettingsView, onView: (fresh: SettingsView) => void): void {
  const models = view.helperModels ?? [];
  render("helper-models-list", "helper-models-note", models, onView);
  render("wiz-helper-models", "wiz-helper-models-note", models, onView);
  // A download goes on in the background: look again until none is running.
  window.clearTimeout(refreshTimer);
  if (models.some((model) => model.state === "downloading")) {
    refreshTimer = window.setTimeout(() => {
      void bridge
        .load()
        .then(onView)
        .catch(() => undefined);
    }, 4000);
  }
}
