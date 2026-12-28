import type { SettingsView } from "./settings.ts";

/**
 * Her voices, named the same wherever one is shown, and which of them really speaks. Only
 * voices that can speak on this PC are offered: a designed one needs "More voices".
 */

export const LIGHT_VOICE = "light";

type VoiceState = Pick<
  SettingsView,
  "voices" | "designedVoicesReady" | "voiceEngine" | "voiceDesign"
>;

export const voiceLabel = (voice: string): string =>
  voice === LIGHT_VOICE
    ? "Light (English only)"
    : `${voice.charAt(0).toUpperCase()}${voice.slice(1)}`;

export function voiceChoices({
  voices,
  designedVoicesReady,
}: Pick<VoiceState, "voices" | "designedVoicesReady">): { value: string; label: string }[] {
  return [...(designedVoicesReady ? voices : []), LIGHT_VOICE].map((value) => ({
    value,
    label: voiceLabel(value),
  }));
}

/** The voice he hears. A designed one that is not there any more gives way to the first that is. */
export function speakingVoice(state: VoiceState): string {
  if (state.voiceEngine === "light" || !state.designedVoicesReady) return LIGHT_VOICE;
  return state.voices.includes(state.voiceDesign)
    ? state.voiceDesign
    : (state.voices[0] ?? LIGHT_VOICE);
}

/** What is kept in the settings when he chooses a voice. */
export const voiceSetting = (voice: string): { engine: "full" | "light"; design: string } =>
  voice === LIGHT_VOICE ? { engine: "light", design: "" } : { engine: "full", design: voice };

/** What he has to know when a voice cannot speak her language; empty when it can. */
export const voiceLanguageNote = (
  voice: string,
  language: { readonly code: string; readonly label: string },
): string =>
  voice === LIGHT_VOICE && language.code !== "en"
    ? `This voice speaks only English, so her answers in ${language.label} come as text, without sound.`
    : "";
