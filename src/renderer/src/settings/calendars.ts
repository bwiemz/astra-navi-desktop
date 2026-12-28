import type { SettingsView } from "../../../shared/settings.ts";
import { bridge, choose, element, ipcErrorText, stamp } from "./dom.ts";

/** Calendars of his that she may read. */

export function showCalendars(view: SettingsView, onView: (fresh: SettingsView) => void): void {
  element("calendars").replaceChildren(
    ...view.calendars.map((calendar) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = `${calendar.name}: ${calendar.where}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${calendar.name}`);
      remove.addEventListener("click", () => {
        void bridge
          .removeCalendar(calendar.name)
          .then((fresh) => {
            onView(fresh);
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

export function wireCalendars(onView: (fresh: SettingsView) => void): void {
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
          onView(result.view);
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
}
