import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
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

/**
 * How long the process may take before it counts as stuck: for a clause so long, and so much more
 * for each letter of it. A slow computer with a busy processor needs a small part of that.
 */
const CLAUSE_PATIENCE_MS = 30_000;
const LETTER_PATIENCE_MS = 1_000;
/** The same for starting the process, and for loading the model from a slow disk. */
const START_PATIENCE_MS = 120_000;

/** The voice process ended without being asked to. `started` is false when it never came up. */
class VoiceProcessEnded extends Error {
  readonly started: boolean;

  constructor(message: string, started: boolean) {
    super(message);
    this.name = "VoiceProcessEnded";
    this.started = started;
  }
}

interface Waiter {
  id: number;
  resolve(sound: VoiceSound | undefined): void;
  reject(error: Error): void;
  /** Runs out when the process has taken too long over it. */
  patience: NodeJS.Timeout;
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

const SETPRIV = "/usr/bin/setpriv";

/**
 * How the voice process is started so that it ends with this one, however that ends. While it
 * makes a clause it notices nothing, for seconds, so on Linux the system is asked to end it
 * (`prctl(PR_SET_PDEATHSIG)`, through the tool of util-linux). Without that it ends by itself once
 * the clause is made (kokoroHost.ts).
 */
function endsWithThisProcess(): { execPath?: string; execArgv: string[] } {
  if (process.platform !== "linux" || !existsSync(SETPRIV)) return { execArgv: [] };
  return { execPath: SETPRIV, execArgv: ["--pdeathsig", "KILL", "--", process.execPath] };
}

/**
 * One voice process and the model in it. It starts again by itself when it is needed and has
 * ended: a request it ended on, or before, is made once more, and only then given up on. One that
 * no longer answers is ended, and counts as that.
 *
 * It is given one clause at a time, because it cannot be told to forget one: the others wait here,
 * where they can still be taken back, and are not lost with it when it ends.
 */
export class KokoroProcess implements KokoroLikeEngine {
  private readonly load: Omit<KokoroLoad, "mayDownload">;
  private readonly hostPath: string;
  private readonly now: () => number;
  private readonly patienceMs: number | null;
  private child: ChildProcess | null = null;
  /** Whether the process of the moment has said that it is there. */
  private started = false;
  /** Settles once the process of the moment has the model; null while there is none. */
  private running: Promise<void> | null = null;
  private loaded = false;
  /** Settles when every clause asked for so far has been made or given up. */
  private turn: Promise<void> = Promise.resolve();
  /** What the process has been asked and has not yet answered. */
  private waiting: Waiter | null = null;
  private lastId = 0;
  private deaths = 0;
  private lastDeathAt = 0;
  private disposed = false;

  constructor(
    load: Omit<KokoroLoad, "mayDownload">,
    options: {
      hostPath?: string;
      now?: () => number;
      /** In place of what each request may take (tests). */
      patienceMs?: number;
    } = {},
  ) {
    this.load = load;
    this.hostPath = options.hostPath ?? kokoroHostPath();
    this.now = options.now ?? Date.now;
    this.patienceMs = options.patienceMs ?? null;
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

  generate(
    text: string,
    options: { voice: string; speed?: number; signal?: AbortSignal },
  ): Promise<VoiceSound> {
    const { voice, speed, signal } = options;
    const made = this.turn.then(() =>
      this.retried(async () => {
        signal?.throwIfAborted();
        await this.up();
        signal?.throwIfAborted();
        const patienceMs = CLAUSE_PATIENCE_MS + text.length * LETTER_PATIENCE_MS;
        const sound = await this.ask({ kind: "say", text, voice, speed }, patienceMs);
        this.deaths = 0;
        if (!sound) throw new Error("The process that makes her voice sent no sound.");
        return sound;
      }),
    );
    // Not the sound itself: that would stay in memory until the next clause.
    this.turn = made.then(
      () => undefined,
      () => undefined,
    );
    return made;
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
      if (this.disposed || !(error instanceof VoiceProcessEnded)) throw error;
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
        // Should that have been what went wrong the last time, it goes without.
        ...(this.deaths === 0 ? endsWithThisProcess() : { execArgv: [] }),
        env: voiceProcessEnv(),
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        windowsHide: true,
      });
    } catch (error) {
      throw notStarted(error instanceof Error ? error.message : String(error));
    }
    this.child = child;
    this.started = false;
    const ended = (how: string): void => {
      this.lose(
        child,
        this.started
          ? new VoiceProcessEnded(
              `The process that makes her voice ended by itself (${how}).`,
              true,
            )
          : notStarted(how),
      );
    };
    child.once("exit", (code, signal) => ended(signal ?? `exit code ${String(code)}`));
    child.once("error", (error) => ended(error.message));
    // Cut off from here it is of no use, and it says why it ended by its exit.
    child.once("disconnect", () => child.kill("SIGKILL"));
    child.on("message", (message) => {
      // One that was given up on may still say something: that is no answer of the next one.
      if (this.child === child) this.take(message as VoiceAnswer, child);
    });
    await this.answerTo(0, child, START_PATIENCE_MS);
    this.started = true;
    try {
      await this.ask({ kind: "load", load: this.load }, START_PATIENCE_MS);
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

  private ask(
    request: Unnumbered<VoiceRequest>,
    patienceMs: number,
  ): Promise<VoiceSound | undefined> {
    const child = this.child;
    if (!child) {
      const gone = "The process that makes her voice ended by itself before it was asked.";
      return Promise.reject(new VoiceProcessEnded(gone, true));
    }
    this.lastId += 1;
    const id = this.lastId;
    const answered = this.answerTo(id, child, patienceMs);
    // A message that cannot be sent has lost its process: its exit answers this request.
    child.send({ id, ...request } satisfies VoiceRequest, () => undefined);
    return answered;
  }

  private answerTo(
    id: number,
    child: ChildProcess,
    patienceMs: number,
  ): Promise<VoiceSound | undefined> {
    return new Promise((resolve, reject) => {
      const patience = setTimeout(() => {
        this.lose(
          child,
          new VoiceProcessEnded(
            "The process that makes her voice stopped answering, so it was ended.",
            this.started,
          ),
        );
        child.kill("SIGKILL");
      }, this.patienceMs ?? patienceMs);
      this.waiting = { id, resolve, reject, patience };
      this.holdOpen(child);
    });
  }

  /** `child` is gone, and not because it was put away. */
  private lose(child: ChildProcess, error: VoiceProcessEnded): void {
    if (this.child !== child) return;
    this.deaths += 1;
    this.lastDeathAt = this.now();
    this.forget(error);
  }

  private take(answer: VoiceAnswer, child: ChildProcess): void {
    const waiter = this.waiting;
    if (waiter?.id !== answer.id) return;
    clearTimeout(waiter.patience);
    this.waiting = null;
    this.holdOpen(child);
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
    if (this.waiting) {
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
    const waiter = this.waiting;
    this.waiting = null;
    if (!waiter) return;
    clearTimeout(waiter.patience);
    waiter.reject(reason);
  }
}

function notStarted(how: string): VoiceProcessEnded {
  return new VoiceProcessEnded(
    `The process that makes her voice could not be started (${how}).`,
    false,
  );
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
 * The model in this process does one thing after the other, as a process of its own does, and is
 * not taken from under a clause it is making: putting it away waits for that clause.
 */
function finishingFirst(engine: KokoroLikeEngine): KokoroLikeEngine {
  let making: Promise<unknown> = Promise.resolve();
  return {
    generate: (text, options) => {
      const sound = making.then(() => {
        options.signal?.throwIfAborted();
        return engine.generate(text, options);
      });
      making = sound.then(
        () => undefined,
        () => undefined,
      );
      return sound;
    },
    dispose: async () => {
      await making;
      await disposeKokoro(engine);
    },
  };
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
      // Twice nothing came up. There is no second process on this computer (forbidden, or its
      // file is missing): she still speaks, at the cost of everything else here waiting for
      // each clause.
      console.warn(`[voice] ${error.message} Her voice runs inside the app instead.`);
      return finishingFirst(await loadKokoroHere(load));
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
