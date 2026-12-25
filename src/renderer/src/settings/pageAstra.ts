import { mountAvatarStudioPanel } from "./avatarStudioPanel.ts";
import { showCharacter, wireCharacter } from "./character.ts";
import { showDesktop, wireDesktop } from "./desktop.ts";
import { bridge, element } from "./dom.ts";
import { showHerPicture } from "./herPicture.ts";
import { drawLiveStatus } from "./liveStatus.ts";
import { showLook, wireLook } from "./look.ts";
import { onToggles, type BuildPage } from "./pageContext.ts";
import { mountAnpackImporterPanel, mountDailyRitualsPanel } from "./phase1Panels.ts";

/** "Astra": how she looks, what she calls you, her day, and where she stands. */

const SWITCHES = [
  "morningBriefing",
  "doNotDisturb",
  "lowPowerStage",
  "goWhereSheWorks",
  "windowPerching",
  "startAtLogin",
  "hologramMode",
  "stageFullFrameRate",
] as const;

export const buildAstra: BuildPage = (page) => {
  onToggles(page, SWITCHES);
  wireLook(page.save, page.current);
  wireCharacter(page.show, page.save);
  wireDesktop(page.save);
  mountDailyRitualsPanel(bridge);
  mountAnpackImporterPanel(bridge);
  const studio = document.getElementById("avatar-studio-root");
  if (studio) mountAvatarStudioPanel(studio, bridge);
  element<HTMLButtonElement>("her-look-open").addEventListener("click", () =>
    page.reveal("char-import-model"),
  );
  return (view) => {
    for (const name of SWITCHES) element<HTMLInputElement>(name).checked = view[name];
    showHerPicture(element<HTMLImageElement>("her-picture"), view, "face");
    element("her-name").textContent = view.character.displayName.trim() || "Astra Navi";
    element("her-since").textContent =
      view.daysTogether > 1
        ? `You have known each other for ${view.daysTogether} days.`
        : "Keep her as she is, or bring a character of your own.";
    showLook(view);
    showCharacter(view);
    showDesktop(view);
    drawLiveStatus();
  };
};
