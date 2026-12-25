import { fork, type ChildProcess } from "node:child_process";
import { extname, join, resolve } from "node:path";
import { helperModelOnDisk } from "../helperModels.ts";
import { HUB_MODEL_PINS } from "../hubModelPins.ts";
import { downloadPinnedFiles } from "../verifiedHub.ts";
import {
  disposeKokoro,
  KOKORO_REPO,
  kokoroFiles,
  loadKokoroHere,
  type KokoroLikeEngine,
  type KokoroLoad,
} from "./kokoroModel.ts";

/**
 * Kokoro in a process of its own (kokoroHost.ts).
 *
 * `onnxruntime-node` runs a model on the thread that asks for it, so in the app's own process one
 * clause stops everything else there (the microphone's frames, the windows, the daemon's
 * clients) until it is made. A worker thread is no way out: the library keeps one constructor
 * for the whole process and aborts it when a second thread uses it. Ending the process is also
 * the only way to get all of the model's memory back.
 */

export interface VoiceSound {
  audio: Float32Array;
  sampling_rate: number;
}

export type VoiceRequest =
  | { id: number; kind: "load"; load: Omit<KokoroLoad, "mayDownload"> }
  | { id: number; kind: "say"; text: string; voice: string; speed: number | undefined };

/** Answers carry the id of their request; 0 is the process saying that it is there. */
export type VoiceAnswer =
  | { id: number; ok: true; sound?: VoiceSound }
  | { id: number; ok: false; name: string; message: string };

type Unnumbered<T> = T extends unknown ? Omit<T, "id"> : never;

/** Deaths in a row, with no clause finished between them, after which she stops trying for a while. */
const MAX_DEATHS_IN_A_ROW = 4;
const REST_AFTER_DEATHS_MS = 60_000;

/** The voice process ended by itself. `started` is false when it never came up at all. */
class VoiceProcessEnded extends Error {
  readonly started: boolean;

  constructor(how: string, started: boolean) {
    super(
      started
        ? `The process that makes her voice ended by itself (${how}).`
        : `The process that makes her voice could not be started (${how}).`,
    );
    this.name = "VoiceProcessEnded";
    this.started = started;
  }
}

/**
 * The voice process's own file: beside this one when run from source, and `out/voice/` when
 * built (electron.vite.config.ts), where this one is in `out/main`, `out/cli` or `out/chunks`.
 */
export function kokoroHostPath(): string {
  return extname(import.meta.filename) === ".ts"
    ? join(import.meta.dirname, "kokoroHost.ts")
    : join(import.meta.dirname, "..", "voice", "kokoroHost.js");
}

/** This process's environment without anything secret: the voice process needs none of it. */
export function voiceProcessEnv(
  base: Readonly<NodeJS.ProcessEnv> = process.env,
  electron = process.versions["electron"] !== undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (/^(ASTRA_NAVI|AI_CHAN)_|PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH/i.test(name)) continue;
    env[name] = value;
  }
  // In the desktop app (and its daemon) the program at hand is Electron: this makes it Node.
  if (electron) env["ELECTRON_RUN_AS_NODE"] = "1";
  return env;
}

/**
 * One voice process and the model in it. It starts again by itself when it is needed and has
 * ended: a clause it ended on is asked for once more, and only then given up on.
 */
export class KokoroProcess implements KokoroLikeEngine {
  private readonly load: Omit<KokoroLoad, "mayDownload">;
  private readonly hostPath: string;
  private readonly now: () => number;
  private child: ChildProcess | null = null;
  /** Settles once the process of the moment has the model; null while there is none. */
  private running: Promise<void> | null = null;
  private loaded = false;
  private readonly waiting = new Map<
    number,
    { resolve(sound: VoiceSound | undefined): void; reject(error: Error): void }
  >();
  private lastId = 0;
  private deaths = 0;
  private lastDeathAt = 0;
  private disposed = false;

  constructor(
    load: Omit<KokoroLoad, "mayDownload">,
    options: { hostPath?: string; now?: () => number } = {},
  ) {
    this.load = load;
    this.hostPath = options.hostPath ?? kokoroHostPath();
    this.now = options.now ?? Date.now;
  }

  /** The id of the process of the moment, or null while there is none. */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** Has the model in memory when it settles. */
  start(): Promise<void> {
    return this.retried(() => this.up());
  }

  generate(text: string, options: { voice: string; speed?: number }): Promise<VoiceSound> {
    return this.retried(async () => {
      await this.up();
      const { voice, speed } = options;
      const sound = await this.ask({ kind: "say", text, voice, speed });
      this.deaths = 0;
      if (!sound) throw new Error("The process that makes her voice sent no sound.");
      return sound;
    });
  }

  /** Ends the process for good, whatever it is doing. Settles once it is gone. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const child = this.child;
    this.forget(new Error("Her voice was put away while it was in use."));
    if (child) await end(child);
  }

  private async retried<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (this.disposed || !(error instanceof VoiceProcessEnded) || !error.started) throw error;
      return work();
    }
  }

  private up(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Her voice has been put away."));
    if (this.running) return this.running;
    const since = this.now() - this.lastDeathAt;
    if (this.deaths >= MAX_DEATHS_IN_A_ROW && since < REST_AFTER_DEATHS_MS) {
      return Promise.reject(
        new Error(
          "The process that makes her voice keeps ending by itself, so she is not speaking " +
            "aloud for now. She will try again within a minute.",
        ),
      );
    }
    const running = this.startProcess();
    this.running = running;
    running.catch(() => {
      if (this.running === running) this.running = null;
    });
    return running;
  }

  private async startProcess(): Promise<void> {
    let child: ChildProcess;
    try {
      child = fork(this.hostPath, [], {
        // Sound goes over as bytes, not as a list of numbers in JSON.
        serialization: "advanced",
        execArgv: [],
        env: voiceProcessEnv(),
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        windowsHide: true,
      });
    } catch (error) {
      throw new VoiceProcessEnded(error instanceof Error ? error.message : String(error), false);
    }
    this.child = child;
    let started = false;
    const ended = (how: string): void => {
      if (this.child !== child) return;
      this.deaths += 1;
      this.lastDeathAt = this.now();
      this.forget(new VoiceProcessEnded(how, started));
    };
    child.once("exit", (code, signal) => ended(signal ?? `exit code ${String(code)}`));
    child.once("error", (error) => ended(error.message));
    // Cut off from here it is of no use, and it says why it ended by its exit.
    child.once("disconnect", () => child.kill("SIGKILL"));
    child.on("message", (message) => this.take(message as VoiceAnswer));
    await new Promise<void>((resolve, reject) => {
      this.waiting.set(0, { resolve: () => resolve(), reject });
    });
    started = true;
    try {
      await this.ask({ kind: "load", load: this.load });
      this.loaded = true;
    } catch (error) {
      // Refused, not dead: the next request starts afresh.
      if (this.child === child) {
        this.forget(error instanceof Error ? error : new Error(String(error)));
        await end(child);
      }
      throw error;
    }
  }

  private ask(request: Unnumbered<VoiceRequest>): Promise<VoiceSound | undefined> {
    const child = this.child;
    if (!child) return Promise.reject(new VoiceProcessEnded("gone", true));
    this.lastId += 1;
    const id = this.lastId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.holdOpen(child);
      // A message that cannot be sent has lost its process: its exit answers this request.
      child.send({ id, ...request } satisfies VoiceRequest, () => undefined);
    });
  }

  private take(answer: VoiceAnswer): void {
    const waiter = this.waiting.get(answer.id);
    if (!waiter) return;
    this.waiting.delete(answer.id);
    if (this.child) this.holdOpen(this.child);
    if (answer.ok) {
      waiter.resolve(answer.sound);
      return;
    }
    const error = new Error(answer.message);
    error.name = answer.name;
    waiter.reject(error);
  }

  /** A voice at rest does not keep a program running that has nothing else to do. */
  private holdOpen(child: ChildProcess): void {
    if (this.waiting.size > 0) {
      child.ref();
      child.channel?.ref();
    } else {
      child.unref();
      child.channel?.unref();
    }
  }

  private forget(reason: Error): void {
    this.child = null;
    this.running = null;
    this.loaded = false;
    const waiters = [...this.waiting.values()];
    this.waiting.clear();
    for (const waiter of waiters) waiter.reject(reason);
  }
}

/** Ends a voice process that is no longer wanted; settles once it is gone. */
function end(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((done) => {
    child.ref();
    child.once("exit", () => done());
    child.kill("SIGKILL");
  });
}

/**
 * Starts a voice process with the model in it. What is missing is fetched here, in this process,
 * and only with the user's yes: the voice process itself never downloads.
 */
async function startKokoro(
  load: KokoroLoad,
  options: { hostPath?: string },
): Promise<KokoroLikeEngine> {
  const { cacheDir, quantization, mayDownload } = load;
  const files = kokoroFiles(quantization);
  const pin = load.pin ?? HUB_MODEL_PINS[KOKORO_REPO];
  const fetchFiles = async (): Promise<void> => {
    const { env } = await import("@huggingface/transformers");
    await downloadPinnedFiles(env, { repo: KOKORO_REPO, files, cacheDir });
  };
  if (mayDownload && !helperModelOnDisk("kokoro", cacheDir, files)) await fetchFiles();
  const engine = new KokoroProcess({ cacheDir, quantization, ...(pin ? { pin } : {}) }, options);
  try {
    await engine.start();
  } catch (error) {
    if (error instanceof VoiceProcessEnded) {
      if (error.started) throw error;
      // No second process on this computer (forbidden, or its file is missing): she still
      // speaks, at the cost of everything else here waiting for each clause.
      console.warn(`[voice] ${error.message} Her voice runs inside the app instead.`);
      return loadKokoroHere(load);
    }
    if (!mayDownload) throw error;
    // A file here may be damaged. With the user's yes it is replaced by the pinned one; when
    // every file is as pinned this fetches nothing, and the load fails again as it did.
    await fetchFiles();
    await engine.start();
  }
  return engine;
}

interface SharedKokoro {
  engine: Promise<KokoroLikeEngine>;
  users: number;
}
const inUse = new Map<string, SharedKokoro>();

/**
 * Kokoro, loaded. The desktop's voice and a daemon in the same program get the same process, so
 * there is never a second copy of the model; it ends when the last of them lets go.
 */
export async function loadKokoro(
  load: KokoroLoad,
  options: { hostPath?: string } = {},
): Promise<KokoroLikeEngine> {
  const key = `${resolve(load.cacheDir)}::${load.quantization}`;
  let shared = inUse.get(key);
  if (!shared) {
    shared = { engine: startKokoro(load, options), users: 0 };
    inUse.set(key, shared);
  }
  const mine = shared;
  mine.users += 1;
  const forget = (): void => {
    if (inUse.get(key) === mine) inUse.delete(key);
  };
  let engine: KokoroLikeEngine;
  try {
    engine = await mine.engine;
  } catch (error) {
    // Not remembered: the next one to need it tries again.
    forget();
    throw error;
  }
  let held = true;
  return {
    isLoaded: () => held && (engine.isLoaded?.() ?? true),
    generate: (text, options) =>
      held
        ? engine.generate(text, options)
        : Promise.reject(new Error("Her voice has been put away.")),
    dispose: async () => {
      if (!held) return;
      held = false;
      mine.users -= 1;
      if (mine.users > 0) return;
      forget();
      await disposeKokoro(engine);
    },
  };
}
