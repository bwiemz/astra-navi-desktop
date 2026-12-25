/**
 * Stands in for the voice process's own program (src/core/voice/kokoroHost.ts): it speaks the
 * same messages, loads no model, and does what the text tells it to. What it is asked is written
 * to `asked.log` in the model folder it is given, so a test can read it whatever became of it.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { VoiceAnswer, VoiceRequest } from "../../src/core/voice/kokoroProcess.ts";

let log = "";
const note = (line: string): void => appendFileSync(log, `${process.pid} ${line}\n`);
const timesAsked = (text: string): number =>
  readFileSync(log, "utf8").split("\n").filter((line) => line.endsWith(` say ${text}`)).length;
const answer = (message: VoiceAnswer): void => {
  process.send?.(message);
};

process.on("message", (request: VoiceRequest) => {
  const { id } = request;
  if (request.kind === "load") {
    log = join(request.load.cacheDir, "asked.log");
    note("load");
    if (request.load.quantization === "q4") {
      answer({ id, ok: false, name: "RangeError", message: "no such weights here" });
      return;
    }
    answer({ id, ok: true });
    return;
  }
  const { text } = request;
  note(`say ${text}`);
  // "die 2": ends the first two times it is asked for this.
  const die = /^die (\d+)/.exec(text);
  if (die && timesAsked(text) <= Number(die[1])) process.kill(process.pid, "SIGKILL");
  // "busy 300": holds its only thread that long, as making a clause does.
  const until = performance.now() + Number(/^busy (\d+)/.exec(text)?.[1] ?? 0);
  while (performance.now() < until);
  if (text === "refuse") {
    answer({ id, ok: false, name: "TypeError", message: "cannot say that" });
    return;
  }
  answer({
    id,
    ok: true,
    sound: { audio: new Float32Array(text.length).fill(0.5), sampling_rate: 24_000 },
  });
});
process.once("disconnect", () => process.exit());

answer({ id: 0, ok: true });
