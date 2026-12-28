import type { SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

/** The words he taught her: how each is written, heard and said. */

let playing: HTMLAudioElement | null = null;

/** One row for each word. His text is set as text, never as markup. */
export function showVocabulary(view: SettingsView, onView: (fresh: SettingsView) => void): void {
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
            playing?.pause();
            playing = new Audio(address);
            void playing.play().catch((error: unknown) => {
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
          .then(onView)
          .catch((error: unknown) => stamp(ipcErrorText(error, "Not forgotten"), true));
      });
      item.append(what, note, listen, forget);
      return item;
    }),
  );
}

export function wireVocabulary(onView: (fresh: SettingsView) => void): void {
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
          onView(fresh);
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
}
