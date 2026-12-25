/**
 * The voice process: loads Kokoro and turns text into sound for the process that started it
 * (kokoroProcess.ts). It has no window, opens no port and fetches nothing; it answers messages,
 * one at a time and in order, and ends with the process that started it.
 */
import { writeSync } from "node:fs";
import { loadKokoroHere, type KokoroLikeEngine } from "./kokoroModel.ts";
import type { VoiceAnswer, VoiceRequest } from "./kokoroProcess.ts";

let engine: KokoroLikeEngine | null = null;
let turn: Promise<void> = Promise.resolve();

/**
 * Nothing here needs saving, and an ordinary exit would run the model library's own clean-up,
 * which can crash with a session still open.
 */
const endNow = (): void => {
  process.kill(process.pid, "SIGKILL");
};

// Whoever started it is gone, however it went.
process.once("disconnect", endNow);
// The model library throws what nobody caught once more, and Node then prints the line it came
// from: all of that library, 1.3 MB on one line, on the terminal or in the journal.
process.on("uncaughtException", (error) => {
  const told = error instanceof Error ? (error.stack ?? error.message) : String(error);
  try {
    writeSync(2, `Her voice process ends: ${told.slice(0, 2_000)}\n`);
  } catch {
    // Nobody reads it any more.
  }
  endNow();
});
// A terminal that was closed is no reason to stop speaking.
process.stderr.on("error", () => undefined);

/**
 * Settles once the answer is on its way. While a clause is being made nothing else is noticed
 * here, so that whoever asked is gone may first show in the answer that no longer arrives.
 */
const answer = (message: VoiceAnswer): Promise<void> =>
  new Promise((resolve) => {
    process.send?.(message, (error: Error | null) => {
      if (error) endNow();
      resolve();
    });
  });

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
      await answer(await carryOut(request));
    } catch (error) {
      const { name, message } = error instanceof Error ? error : new Error(String(error));
      await answer({ id: request.id, ok: false, name, message });
    }
  });
});

void answer({ id: 0, ok: true });
