import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KokoroLoad } from "../src/core/voice/kokoroModel.ts";
import {
  kokoroHostPath,
  KokoroProcess,
  loadKokoro,
  voiceProcessEnv,
} from "../src/core/voice/kokoroProcess.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { putTinyKokoro } from "./helpers/tinyKokoro.ts";

/**
 * Her voice in a process of its own: real child processes throughout. Where the process has to
 * end, hang or refuse at will, a stand-in program (helpers/standInVoiceHost.ts) speaks the same
 * messages; the rest runs the real one, on a real ONNX graph small enough to carry here.
 */

const STAND_IN = join(import.meta.dirname, "helpers", "standInVoiceHost.ts");
const VOICE = { voice: "af_heart", speed: 1 };
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function modelFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-process-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function standIn(options: { now?: () => number; quantization?: "q8" | "q4" } = {}) {
  const cacheDir = await modelFolder();
  const engine = new KokoroProcess(
    { cacheDir, quantization: options.quantization ?? "q8" },
    { hostPath: STAND_IN, ...(options.now ? { now: options.now } : {}) },
  );
  cleanups.push(() => engine.dispose());
  /** What its processes were asked, in order, without their ids. */
  const asked = (): string[] =>
    existsSync(join(cacheDir, "asked.log"))
      ? readFileSync(join(cacheDir, "asked.log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.slice(line.indexOf(" ") + 1))
      : [];
  return { engine, asked };
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  // Ended, and only waiting for whoever adopted it to take note.
  if (process.platform !== "linux") return false;
  try {
    return /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return true;
  }
}

describe("her voice in a process of its own", () => {
  it("makes sound with the real program and model library, and is gone once it is put away", async () => {
    const cacheDir = await modelFolder();
    const engine = new KokoroProcess({
      cacheDir,
      quantization: "q8",
      pin: await putTinyKokoro(cacheDir),
    });
    cleanups.push(() => engine.dispose());
    expect(engine.isLoaded()).toBe(false);
    await engine.start();
    expect(engine.isLoaded()).toBe(true);
    const pid = engine.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(process.pid);

    const hello = await engine.generate("Hello.", VOICE);
    expect(hello.sampling_rate).toBe(24_000);
    expect(hello.audio).toBeInstanceOf(Float32Array);
    expect(hello.audio.length).toBeGreaterThan(0);
    expect(hello.audio.length % 2400).toBe(0);
    expect(hello.audio.every((sample) => Math.abs(sample - 0.1) < 1e-6)).toBe(true);
    // A voice the library does not have is refused in its own words; the process stays.
    await expect(engine.generate("Hello.", { voice: "nobody" })).rejects.toThrow(/nobody/);
    expect(engine.pid).toBe(pid);

    await engine.dispose();
    expect(isGone(pid)).toBe(true);
    expect(engine.pid).toBeNull();
  }, 60_000);

  it("reads only files that match their pin, and never fetches one itself", async () => {
    const cacheDir = await modelFolder();
    await putTinyKokoro(cacheDir);
    // The pin of the model she ships with, not of the files here.
    await expect(
      loadKokoro({ cacheDir, quantization: "q8", mayDownload: false }),
    ).rejects.toThrow(/does not match its pinned digest, and downloading \S+ has not been allowed/);
  }, 60_000);

  it("leaves this process free while a clause is made", async () => {
    const { engine } = await standIn();
    await engine.start();
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    try {
      await engine.generate("busy 400", VOICE);
    } finally {
      clearInterval(timer);
    }
    // One thread for both would give none at all until the clause is made.
    expect(ticks).toBeGreaterThan(5);
  }, 30_000);

  it("answers each of several requests with its own sound, in the order they came", async () => {
    const { engine, asked } = await standIn();
    const sounds = await Promise.all(
      ["a", "bbb", "cc"].map((text) => engine.generate(text, VOICE)),
    );
    expect(sounds.map((sound) => sound.audio.length)).toEqual([1, 3, 2]);
    expect(asked()).toEqual(["load", "say a", "say bbb", "say cc"]);
  }, 30_000);

  it("passes on what the process could not say, and goes on with it", async () => {
    const { engine, asked } = await standIn();
    await expect(engine.generate("refuse", VOICE)).rejects.toMatchObject({
      name: "TypeError",
      message: "cannot say that",
    });
    expect((await engine.generate("next", VOICE)).audio.length).toBe(4);
    expect(asked()).toEqual(["load", "say refuse", "say next"]);
  }, 30_000);

  it("starts a new process when one ends on a clause, and says that clause after all", async () => {
    const { engine, asked } = await standIn();
    const sound = await engine.generate("die 1", VOICE);
    expect(sound.audio.length).toBe(5);
    expect(asked()).toEqual(["load", "say die 1", "load", "say die 1"]);
  }, 30_000);

  it("gives a clause up when it ends the process twice, says so, and speaks the next one", async () => {
    const { engine, asked } = await standIn();
    await expect(engine.generate("die 9", VOICE)).rejects.toThrow(
      /The process that makes her voice ended by itself \((SIGKILL|exit code 1)\)/,
    );
    expect(engine.pid).toBeNull();
    expect((await engine.generate("next", VOICE)).audio.length).toBe(4);
    expect(asked()).toEqual(["load", "say die 9", "load", "say die 9", "load", "say next"]);
  }, 30_000);

  it("stops trying for a minute after four deaths in a row, then tries again", async () => {
    let clock = 1_000_000;
    const { engine, asked } = await standIn({ now: () => clock });
    await expect(engine.generate("die 9", VOICE)).rejects.toThrow(/ended by itself/);
    await expect(engine.generate("die 9 again", VOICE)).rejects.toThrow(/ended by itself/);
    const before = asked().length;
    await expect(engine.generate("hello", VOICE)).rejects.toThrow(/keeps ending by itself/);
    expect(asked()).toHaveLength(before);
    expect(engine.pid).toBeNull();
    clock += 60_000;
    expect((await engine.generate("hello", VOICE)).audio.length).toBe(5);
    // A finished clause wipes the slate clean.
    await expect(engine.generate("die 9 more", VOICE)).rejects.toThrow(/ended by itself/);
    expect((await engine.generate("hello", VOICE)).audio.length).toBe(5);
  }, 60_000);

  it("notices a process that ended while nothing was being said, and loads it again when asked", async () => {
    const { engine, asked } = await standIn();
    await engine.start();
    process.kill(engine.pid ?? 0, "SIGKILL");
    await vi.waitFor(() => expect(engine.isLoaded()).toBe(false));
    expect((await engine.generate("back", VOICE)).audio.length).toBe(4);
    expect(asked()).toEqual(["load", "load", "say back"]);
  }, 30_000);

  it("ends at once when it is put away in the middle of a clause, and does not come back", async () => {
    const { engine, asked } = await standIn();
    await engine.start();
    const pid = engine.pid ?? 0;
    const speaking = engine.generate("busy 20000", VOICE);
    const refused = expect(speaking).rejects.toThrow(/put away while it was in use/);
    await vi.waitFor(() => expect(asked()).toContain("say busy 20000"));
    const from = performance.now();
    await engine.dispose();
    expect(performance.now() - from).toBeLessThan(5_000);
    await refused;
    expect(isGone(pid)).toBe(true);
    await expect(engine.generate("more", VOICE)).rejects.toThrow(/has been put away/);
    expect(engine.pid).toBeNull();
  }, 30_000);

  it("says why a model could not be loaded, and leaves no process behind", async () => {
    const { engine, asked } = await standIn({ quantization: "q4" });
    await expect(engine.start()).rejects.toMatchObject({
      name: "RangeError",
      message: "no such weights here",
    });
    expect(engine.pid).toBeNull();
    // Refused is not dead: it is not tried twice for one request.
    expect(asked()).toEqual(["load"]);
  }, 30_000);

  it("ends with the program that started it, however that ends, and holds no program open", async () => {
    const cacheDir = await modelFolder();
    const program = (ending: string): string => `
      import { KokoroProcess } from ${JSON.stringify(join(import.meta.dirname, "../src/core/voice/kokoroProcess.ts"))};
      const engine = new KokoroProcess(
        { cacheDir: ${JSON.stringify(cacheDir)}, quantization: "q8" },
        { hostPath: ${JSON.stringify(STAND_IN)} },
      );
      await engine.generate("hello", { voice: "af_heart" });
      console.log(engine.pid);
      ${ending}`;
    for (const ending of ["", "process.exit(3);", 'process.kill(process.pid, "SIGKILL");']) {
      const parent = spawn(
        process.execPath,
        ["--input-type=module-typescript", "--eval", program(ending)],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let out = "";
      parent.stdout.on("data", (data) => (out += String(data)));
      await new Promise((done) => parent.once("close", done));
      const pid = Number(out.trim());
      expect(pid, ending).toBeGreaterThan(0);
      await vi.waitFor(() => expect(isGone(pid)).toBe(true), { timeout: 10_000 });
    }
  }, 60_000);
});

describe("who shares the voice process", () => {
  it("gives everyone who asks for the same model one process, which ends with the last of them", async () => {
    const cacheDir = await modelFolder();
    const load: KokoroLoad = {
      cacheDir,
      quantization: "q8",
      mayDownload: false,
      pin: await putTinyKokoro(cacheDir),
    };
    const [desktop, daemon] = await Promise.all([loadKokoro(load), loadKokoro(load)]);
    cleanups.push(async () => {
      await desktop.dispose?.();
      await daemon.dispose?.();
    });
    expect((await desktop.generate("One.", VOICE)).audio.length).toBeGreaterThan(0);
    await desktop.dispose?.();
    await desktop.dispose?.();
    await expect(desktop.generate("Two.", VOICE)).rejects.toThrow(/put away/);
    expect(daemon.isLoaded?.()).toBe(true);
    expect((await daemon.generate("Two.", VOICE)).audio.length).toBeGreaterThan(0);
    await daemon.dispose?.();
    expect(daemon.isLoaded?.()).toBe(false);
  }, 60_000);

  it("speaks inside this process, and says so, where a second one cannot be started", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cacheDir = await modelFolder();
    const engine = await loadKokoro(
      { cacheDir, quantization: "q8", mayDownload: false, pin: await putTinyKokoro(cacheDir) },
      { hostPath: join(cacheDir, "not-here.js") },
    );
    cleanups.push(async () => engine.dispose?.());
    expect((await engine.generate("Hello.", VOICE)).audio.length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/could not be started .*Her voice runs inside the app instead/),
    );
  }, 60_000);

  it("warms her voice again after its process ended", async () => {
    const { engine, asked } = await standIn();
    await engine.start();
    const voice = new OnnxVoice({
      cacheDir: "unused",
      voice: "astra",
      speed: 1,
      loadEngine: () => Promise.resolve(engine),
      shareSession: true,
    });
    cleanups.push(() => OnnxVoice.disposeSharedEngines());
    await voice.warm({ primeInference: true });
    await voice.warm({ primeInference: true });
    expect(asked()).toEqual(["load", "say Hi."]);
    process.kill(engine.pid ?? 0, "SIGKILL");
    await vi.waitFor(() => expect(engine.isLoaded()).toBe(false));
    await voice.warm({ primeInference: true });
    expect(asked()).toEqual(["load", "say Hi.", "load", "say Hi."]);
  }, 30_000);
});

describe("what the voice process is started with", () => {
  it("is a file of its own, from source and in the built app", () => {
    expect(existsSync(kokoroHostPath())).toBe(true);
    const config = readFileSync(join(import.meta.dirname, "../electron.vite.config.ts"), "utf8");
    // `kokoroHostPath` looks for `out/voice/kokoroHost.js` from a file in a folder beside it.
    expect(config).toContain('"voice/kokoroHost": resolve(import.meta.dirname, "src/core/voice/');
  });

  it("is given this computer's environment, and nothing of hers or secret", () => {
    const env = voiceProcessEnv(
      {
        PATH: "/usr/bin",
        SystemRoot: "C:\\Windows",
        TEMP: "C:\\Temp",
        LD_LIBRARY_PATH: "/opt/lib",
        ASTRA_NAVI_PASSPHRASE: "x",
        ASTRA_NAVI_DATA_DIR: "x",
        HF_TOKEN: "x",
        AWS_SECRET_ACCESS_KEY: "x",
        OPENAI_API_KEY: "x",
        DB_PASSWORD: "x",
        SSH_AUTH_SOCK: "x",
      },
      false,
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      TEMP: "C:\\Temp",
      LD_LIBRARY_PATH: "/opt/lib",
    });
  });

  it("runs as plain Node where the program at hand is Electron", () => {
    expect(voiceProcessEnv({}, true)).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    expect(voiceProcessEnv({}, false)).toEqual({});
  });
});
