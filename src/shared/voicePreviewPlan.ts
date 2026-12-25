import type { SettingsPatch } from "./settings.ts";

/** Built-in ONNX (Kokoro) voice presets available immediately without installing Full Qwen-TTS. */
const BUILTIN_ONNX_VOICE_NAMES = new Set(["astra", "bright", "calm", "warm", "crisp", "narrator"]);

export interface HonestVoicePreviewPlan {
  statusText: string;
  patch: SettingsPatch | null;
  requiresFullVoice: boolean;
}

/**
 * Ensures onboarding voice preview is 100% honest (`R-4a` / `V-4a`): never plays a designed
 * `.wav` sample and silently switches the user to an unrelated Kokoro voice behind the scenes.
 */
export function planHonestVoicePreview(
  voice: string,
  designedVoicesReady: boolean,
): HonestVoicePreviewPlan {
  const key = voice.trim().toLowerCase();
  if (designedVoicesReady) {
    return {
      statusText: `Playing designed voice "${voice}" (active).`,
      patch: { voice: { engine: "full", design: voice } },
      requiresFullVoice: false,
    };
  }
  if (BUILTIN_ONNX_VOICE_NAMES.has(key)) {
    return {
      statusText: `Playing "${voice}" sample. Saved for built-in ONNX voice ("${voice}"); install Full Qwen-TTS in Step 3 for the designed clone.`,
      patch: { voice: { engine: "light", design: voice } },
      requiresFullVoice: false,
    };
  }
  return {
    statusText: `Previewing "${voice}" sample (requires Full Qwen-TTS in Step 3 — not saved as active; built-in ONNX voice remains selected unless you install Full Voice).`,
    patch: null,
    requiresFullVoice: true,
  };
}
