import { showStation, wireDevices } from "./devices.ts";
import { element } from "./dom.ts";
import { onToggles, type BuildPage } from "./pageContext.ts";

/** "Phone & devices": one switch, one code, and the name and password a phone asks for. */

export const buildDevices: BuildPage = (page) => {
  onToggles(page, ["station", "pingPhone"]);
  wireDevices(page.show);
  for (const [button, target] of [
    ["cc-jump-machines", "machine-form"],
    ["cc-jump-lan-sync", "sync-summary-status"],
  ] as const) {
    element<HTMLButtonElement>(button).addEventListener("click", () => page.reveal(target));
  }
  return (view) => showStation(view, page.show);
};
