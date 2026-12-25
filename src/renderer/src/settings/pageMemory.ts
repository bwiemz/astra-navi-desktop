import { showCalendars, wireCalendars } from "./calendars.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";
import { showLessons, wireLessons } from "./lessonsPanel.ts";
import { refreshMemoryManager, showRecallModelStatus, wireMemoryManager } from "./memory.ts";
import { onChange, onToggles, wireOpeners, type BuildPage } from "./pageContext.ts";
import { mountQuickForgetPanel } from "./phase1Panels.ts";
import { mountScrapbookTimelinePanelById } from "./scrapbookTimelinePanel.ts";

/** "Memory": her notes, past conversations, calendars, lessons, and your time together. */

export const buildMemory: BuildPage = (page) => {
  onToggles(page, ["keepConversations"]);
  onChange<HTMLSelectElement>(page, "headsUpMinutes", (control) => ({
    headsUpMinutes: Number(control.value),
  }));
  wireCalendars(page.show);
  wireMemoryManager(page.show);
  wireOpeners("sec-memory");
  wireLessons();
  mountQuickForgetPanel(bridge);
  const scrapbook = mountScrapbookTimelinePanelById(bridge, { autoLoad: false });

  const forget = element<HTMLButtonElement>("forget");
  forget.addEventListener("click", () => {
    if (forget.disabled) return;
    forget.disabled = true;
    void bridge
      .forgetConversations()
      .then(page.show)
      .catch((error: unknown) => {
        forget.disabled = false;
        stamp(ipcErrorText(error, "Not forgotten"), true);
      });
  });

  return (view) => {
    element<HTMLInputElement>("keepConversations").checked = view.keepConversations;
    element("notes").textContent = `${view.notes} ${view.notes === 1 ? "note" : "notes"} so far`;
    element("exchanges").textContent =
      `${view.pastExchanges} ${view.pastExchanges === 1 ? "exchange" : "exchanges"} kept, on this PC only.`;
    forget.disabled = view.pastExchanges === 0;
    showRecallModelStatus(view);
    refreshMemoryManager(page.show);
    showCalendars(view, page.show);
    showLessons();
    scrapbook?.syncView(view);
  };
};
