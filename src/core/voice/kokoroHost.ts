/**
 * The voice process: loads Kokoro and turns text into sound for the process that started it
 * (kokoroProcess.ts). It has no window, opens no port and fetches nothing; it answers messages,
 * one at a time and in order, and ends with the process that started it.
 */
import { loadKokoroHere, type KokoroLikeEngine } from "./kokoroModel.ts";
import type { VoiceAnswer, VoiceRequest } from "./kokoroProcess.ts";

let engine: KokoroLikeEngine | null = null;
let turn: Promise<void> = Promise.resolve();

const answer = (message: VoiceAnswer): void => {
  process.send?.(message);
};

async function carryOut(request: VoiceRequest): Promise<VoiceAnswer> {
  if (request.kind === "load") {
    engine = await loadKokoroHere({ ...request.load, mayDownload: false });
    return { id: request.id, ok: true };
  }
  if (!engine) throw new Error("The voice process was asked to speak before it had a model.");
  const { audio, sampling_rate } = await engine.generate(request.text, {
    voice: request.voice,
    speed: request.speed,
  });
  return { id: request.id, ok: true, sound: { audio, sampling_rate } };
}

process.on("message", (request: VoiceRequest) => {
  turn = turn.then(async () => {
    try {
      answer(await carryOut(request));
    } catch (error) {
      const { name, message } = error instanceof Error ? error : new Error(String(error));
      answer({ id: request.id, ok: false, name, message });
    }
  });
});

// Whoever started it is gone, however it went. Nothing here needs saving, and an ordinary exit
// would run the model library's own clean-up, which can crash with a session still open.
process.once("disconnect", () => process.kill(process.pid, "SIGKILL"));

answer({ id: 0, ok: true });
