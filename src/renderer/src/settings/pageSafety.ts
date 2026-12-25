import { element, redrawFromSaved, stamp } from "./dom.ts";
import { drawLiveStatus } from "./liveStatus.ts";
import { showOffline, wireOffline } from "./offline.ts";
import {
  commaList,
  onChange,
  onToggles,
  showText,
  wireOpeners,
  type BuildPage,
  type PageContext,
} from "./pageContext.ts";
import { showPosture, wirePostures } from "./searchAndPresets.ts";

/** "Privacy & safety": what she may do, see, hear and look up, and what she did. */

const SWITCHES = [
  "handsOff",
  "workInPrograms",
  "lookWithoutAsking",
  "watch",
  "hearPc",
  "readNotices",
  "webcamPresence",
] as const;

/** The key is sent on Enter and on leaving the field, but one of the two must do. */
function wireBraveKey(page: PageContext): void {
  const key = element<HTMLInputElement>("braveApiKey");
  let sending = false;
  key.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    sending = true;
    void page.save({ braveApiKey: key.value.trim() }).finally(() => {
      sending = false;
    });
  });
  key.addEventListener("change", () => {
    if (!sending) void page.save({ braveApiKey: key.value.trim() });
  });
}

function wireBraveLimit(page: PageContext): void {
  const control = element<HTMLInputElement>("braveMonthlyLimit");
  control.addEventListener("change", () => {
    const typed = control.value.trim();
    const limit = Number(typed);
    // An emptied or mistyped box must not quietly become 0, which means "no limit".
    if (typed === "" || !Number.isFinite(limit) || limit < 0 || limit > 1_000_000) {
      redrawFromSaved(page.show);
      stamp("Type a number from 0 to 1,000,000. 0 means no limit.", true);
      return;
    }
    void page.save({ braveMonthlyLimit: Math.round(limit) });
  });
}

export const buildSafety: BuildPage = (page) => {
  onToggles(page, [...SWITCHES, "presenceLockOnAway"]);
  onChange<HTMLInputElement>(page, "keepAccessibilityOn", (control) => ({
    theseTwo: { keepAccessibilityOn: control.checked },
  }));
  onChange<HTMLInputElement>(page, "watchSkip", (control) => ({
    watchSkip: commaList(control.value),
  }));
  onChange<HTMLInputElement>(page, "noticesSkip", (control) => ({
    noticesSkip: commaList(control.value),
  }));
  onChange<HTMLInputElement>(page, "searxngUrl", (control) => ({
    searxngUrl: control.value.trim(),
  }));
  wireBraveKey(page);
  wireBraveLimit(page);
  wirePostures(page.save);
  wireOffline(page.show, page.save);
  wireOpeners("sec-record");

  return (view) => {
    showPosture(view);
    for (const name of SWITCHES) element<HTMLInputElement>(name).checked = view[name];
    element<HTMLInputElement>("presenceLockOnAway").checked = view.presenceLockOnAway === true;
    showText("watchSkip", view.watchSkip.join(", "));
    showText("noticesSkip", view.noticesSkip.join(", "));
    // Selections are read over the accessibility bus on Linux only: elsewhere the switch means nothing.
    element<HTMLInputElement>("keepAccessibilityOn").checked =
      view.theseTwo?.keepAccessibilityOn === true;
    element("keepAccessibilityOn-row").hidden = view.theseTwo?.readsSelections !== true;
    element("hands-note").textContent =
      view.hands === null
        ? "Not possible here: the helper for it could not start."
        : [
            view.hands.controls
              ? "She can read and press programs' buttons and menus."
              : view.station.platform === "win32"
                ? "She reads the screen and uses the mouse and the keyboard."
                : "She cannot read programs' buttons here (python-gobject is missing).",
            view.hands.input
              ? "She can also click and type like a person."
              : "She cannot click or type here.",
            "You are asked for each program, and again before anything that looks like deleting, sending or confirming.",
          ].join(" ");
    showOffline(view);
    drawLiveStatus();

    showText("searxngUrl", view.searxngUrl);
    showText("braveApiKey", "");
    element<HTMLInputElement>("braveApiKey").placeholder = view.hasBraveKey
      ? "A key is set. Type a new one to replace it."
      : "Paste a key to use it";
    element("brave-note").textContent = view.hasBraveKey
      ? "To remove the key, clear this box and press Enter."
      : "";
    showText("braveMonthlyLimit", String(view.braveMonthlyLimit));
    element("brave-limit-row").hidden = !view.hasBraveKey;
    element("brave-used").textContent =
      view.braveMonthlyLimit === 0
        ? `${view.braveUsed} used this month. No limit: she will keep searching however many it takes.`
        : `${view.braveUsed} used this month. Counted by calendar month, which may not be the day your plan renews. Past the limit she uses the open sources until the month ends. 0 means no limit.`;
  };
};
