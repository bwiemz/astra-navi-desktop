import type { LiveSubtitlesMode } from "../../../shared/ipc.ts";
import { DEFAULT_LIVE_SUBTITLES_CONFIG } from "../../../shared/liveSubtitles.ts";
import type { SettingsView } from "../../../shared/settings.ts";
import { bridge, element, fill } from "./dom.ts";
import { drawLiveStatus } from "./liveStatus.ts";
import { commaList, onChange, onToggles, showText, type BuildPage } from "./pageContext.ts";
import { mountVoiceSectionPanel } from "./phase1Panels.ts";
import { showVocabulary, wireVocabulary } from "./vocabulary.ts";

/** "Voice": how she speaks, how she listens, the words she was taught, and subtitles. */

const LIGHT_VOICE = "light";

type Voice = ReturnType<typeof mountVoiceSectionPanel>;
let voice: Voice | null = null;

/** One panel in two places: the microphone here, the technical part under "Hearing & sight". */
export function voicePanel(onView: (fresh: SettingsView) => void): Voice {
  voice ??= mountVoiceSectionPanel(bridge, { onViewUpdated: onView });
  return voice;
}

export const buildVoice: BuildPage = (page) => {
  onToggles(page, ["alwaysListening", "needsName"]);
  onChange<HTMLSelectElement>(page, "language", (control) => ({
    language: control.value as SettingsView["language"],
  }));
  onChange<HTMLSelectElement>(page, "voice", (control) =>
    control.value === LIGHT_VOICE
      ? { voice: { engine: "light", design: "" } }
      : { voice: { engine: "full", design: control.value } },
  );
  onChange<HTMLInputElement>(page, "speed", (control) => ({ speed: Number(control.value) }));
  element<HTMLInputElement>("speed").addEventListener("input", (event) => {
    element("speed-shown").textContent =
      `${Number((event.target as HTMLInputElement).value).toFixed(2)}×`;
  });
  onChange<HTMLSelectElement>(page, "speak", (control) => ({
    speak: control.value as SettingsView["speak"],
  }));
  onChange<HTMLInputElement>(page, "otherNames", (control) => ({
    otherNames: commaList(control.value),
  }));

  onChange<HTMLInputElement>(page, "liveSubtitles", (control) => ({
    liveSubtitles: { enabled: control.checked },
  }));
  onChange<HTMLSelectElement>(page, "liveSubtitles-mode", (control) => ({
    liveSubtitles: { mode: control.value as LiveSubtitlesMode },
  }));
  onChange<HTMLInputElement>(page, "liveSubtitles-dualLine", (control) => ({
    liveSubtitles: { dualLine: control.checked },
  }));
  onChange<HTMLInputElement>(page, "liveSubtitles-includeMicInCalls", (control) => ({
    liveSubtitles: { includeMicInCalls: control.checked },
  }));
  onChange<HTMLInputElement>(page, "liveSubtitles-callsTranslate", (control) => ({
    liveSubtitles: { callsTranslateToEnglish: control.checked },
  }));

  wireVocabulary(page.show);
  const microphone = voicePanel(page.show);

  return (view) => {
    fill(
      element<HTMLSelectElement>("language"),
      view.languages.map((language) => ({ value: language.code, label: language.label })),
      view.language,
    );
    fill(
      element<HTMLSelectElement>("voice"),
      [
        ...(view.designedVoicesReady
          ? view.voices.map((name) => ({
              value: name,
              label: `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`,
            }))
          : []),
        { value: LIGHT_VOICE, label: "Light (English only)" },
      ],
      view.voiceEngine === "light" || !view.designedVoicesReady ? LIGHT_VOICE : view.voiceDesign,
    );
    element("voice-note").textContent = view.designedVoicesReady
      ? "She says a line in it when you choose one."
      : 'More voices are an extra download. You find it in "Run set-up again".';
    element<HTMLInputElement>("speed").value = String(view.speed);
    element("speed-shown").textContent = `${view.speed.toFixed(2)}×`;
    element<HTMLSelectElement>("speak").value = view.speak;
    element<HTMLInputElement>("alwaysListening").checked = view.alwaysListening;
    const needsName = element<HTMLInputElement>("needsName");
    needsName.checked = view.needsName || view.alwaysListening;
    needsName.disabled = view.alwaysListening;
    showText("otherNames", view.otherNames.join(", "));
    const warnings = view.wakeAliasWarnings ?? [];
    const warning = element("otherNames-warning");
    warning.hidden = warnings.length === 0;
    warning.textContent = warnings.join(" ");

    const subtitles = view.liveSubtitles ?? DEFAULT_LIVE_SUBTITLES_CONFIG;
    const calls = subtitles.mode === "calls";
    element<HTMLInputElement>("liveSubtitles").checked = subtitles.enabled;
    element<HTMLSelectElement>("liveSubtitles-mode").value = subtitles.mode;
    element<HTMLInputElement>("liveSubtitles-dualLine").checked = subtitles.dualLine;
    const microphoneToo = element<HTMLInputElement>("liveSubtitles-includeMicInCalls");
    microphoneToo.checked = subtitles.includeMicInCalls;
    microphoneToo.disabled = !calls;
    const translate = element<HTMLInputElement>("liveSubtitles-callsTranslate");
    translate.checked = subtitles.callsTranslateToEnglish;
    translate.disabled = !calls;
    drawLiveStatus();
    showVocabulary(view, page.show);
    microphone.syncView(view);
  };
};
