import type { VoiceBackend } from "../../core/voice/backend.ts";
import { Qwen3StreamingTtsBackend } from "../../core/voice/experimentalMultilingualVoice.ts";
import { ExpressiveGpuTtsBackend } from "../../core/voice/expressiveGpuTts.ts";
import { FullVoice } from "../../core/voice/fullVoice.ts";
import { OnnxVoice } from "../../core/voice/onnxVoice.ts";
import type { Speaker } from "../../core/voice/speaker.ts";

export async function releaseVoiceIdleMemory(
  speaker: Speaker | null,
  voiceBackend: VoiceBackend | null,
): Promise<void> {
  if (speaker && !speaker.quiet) return;
  await speaker?.restIfQuiet().catch(() => undefined);
  if (voiceBackend instanceof OnnxVoice || voiceBackend instanceof ExpressiveGpuTtsBackend) {
    await OnnxVoice.disposeSharedEngines();
  } else if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
    await voiceBackend.yieldGpu();
  }
}

export async function yieldVoiceForGame(voiceBackend: VoiceBackend | null): Promise<void> {
  if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
    await voiceBackend.yieldGpu();
  } else if (typeof voiceBackend?.yieldForGame === "function") {
    await voiceBackend.yieldForGame().catch(() => undefined);
  } else if (voiceBackend instanceof FullVoice) {
    await voiceBackend.rest().catch(() => undefined);
  }
}

export function resumeVoiceAfterGame(voiceBackend: VoiceBackend | null): void {
  if (voiceBackend instanceof Qwen3StreamingTtsBackend) {
    voiceBackend.resumeGpu();
  } else if (typeof voiceBackend?.resumeAfterGame === "function") {
    voiceBackend.resumeAfterGame();
  }
}
