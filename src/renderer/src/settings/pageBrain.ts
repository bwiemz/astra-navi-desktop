import { wireBrainChoices } from "./brainChoices.ts";
import { choose, element, fill } from "./dom.ts";
import { showFasterReplies, wireFasterReplies } from "./fasterReplies.ts";
import { renderHelperModels } from "./helperModels.ts";
import { showInferenceBackend, wireInferenceBackend } from "./inference.ts";
import { onChange, onToggles, type BuildPage } from "./pageContext.ts";

/** "Brain & speed": which brain, games, sleep, and the small helpers beside it. */

export const buildBrain: BuildPage = (page) => {
  const toggles = ["yieldToGames", "quietInGames", "leanMemory", "fittingTools"] as const;
  onToggles(page, toggles);
  onChange<HTMLSelectElement>(page, "brain", (control) => ({ brain: control.value }));
  onChange<HTMLSelectElement>(page, "thinkingTokens", (control) => ({
    thinkingTokens: Number(control.value),
  }));
  onChange<HTMLSelectElement>(page, "idleUnloadMinutes", (control) => ({
    idleUnloadMinutes: Number(control.value),
  }));
  const showChoices = wireBrainChoices(page);
  wireFasterReplies();
  wireInferenceBackend(page.save);

  return (view) => {
    fill(
      element<HTMLSelectElement>("brain"),
      [
        { value: "auto", label: "Choose for this computer" },
        ...view.brains.map((brain) => ({ value: brain.id, label: brain.label })),
      ],
      view.brain,
    );
    choose(
      element<HTMLSelectElement>("thinkingTokens"),
      String(view.thinkingTokens),
      (value) => `${value} tokens (set in the settings file)`,
    );
    choose(
      element<HTMLSelectElement>("idleUnloadMinutes"),
      String(view.idleUnloadMinutes),
      (value) => `${value} quiet minutes (set in the settings file)`,
    );
    element<HTMLInputElement>("yieldToGames").checked = view.yieldToGames;
    element<HTMLInputElement>("quietInGames").checked = view.quietInGames;
    element<HTMLInputElement>("leanMemory").checked = view.leanMemory;
    element<HTMLInputElement>("fittingTools").checked = view.fittingTools;
    const session = element("desktop-session-notice");
    session.hidden = !view.desktopSessionNotice;
    session.textContent = view.desktopSessionNotice ?? "";
    showChoices(view);
    showInferenceBackend(view);
    showFasterReplies();
    renderHelperModels("helper-models-list", "helper-models-note", view, page.show);
  };
};
