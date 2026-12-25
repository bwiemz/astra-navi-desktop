/**
 * A program whose voice process is in the middle of a long clause when the program is killed, as
 * by `kill -9` or a crash. It prints the id of that process and how long such a clause takes.
 * Run with the model folder (helpers/tinyKokoro.ts) and how the process is started: "app" as the
 * app does it, "bare" by nothing but `fork`.
 */
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  kokoroHostPath,
  KokoroProcess,
  voiceProcessEnv,
} from "../../src/core/voice/kokoroProcess.ts";
import { putTinyKokoro } from "./tinyKokoro.ts";

const [cacheDir = "", how = "app"] = process.argv.slice(2);
const pin = await putTinyKokoro(cacheDir);
const load = { cacheDir, quantization: "q8", pin } as const;
const LONG = "hello there my friend ".repeat(20);

let pid: number | undefined;
let say: (text: string) => Promise<unknown>;
if (how === "app") {
  const engine = new KokoroProcess(load);
  await engine.start();
  pid = engine.pid ?? undefined;
  say = (text) => engine.generate(text, { voice: "af_heart" });
} else {
  const host = fork(kokoroHostPath(), [], {
    serialization: "advanced",
    execArgv: [],
    env: voiceProcessEnv(),
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  pid = host.pid;
  await once(host, "message");
  host.send({ id: 1, kind: "load", load });
  await once(host, "message");
  say = (text) => {
    host.send({ id: 2, kind: "say", text, voice: "af_heart" });
    return once(host, "message");
  };
}
// The first takes longer than any after it.
await say(LONG);
const began = performance.now();
await say(LONG);
console.log(JSON.stringify({ pid, clauseMs: performance.now() - began }));
void say(LONG).catch(() => undefined);
setTimeout(() => process.kill(process.pid, "SIGKILL"), 30);
