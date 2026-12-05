import { Socket as UdpSocket } from "node:dgram";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigSchema } from "../src/core/config.ts";
import {
  HELPER_MODEL_KEYS,
  HELPER_MODELS,
  type HelperModelKey,
  type HelperModelStatus,
} from "../src/core/helperModels.ts";
import { HUB_MODEL_PINS } from "../src/core/hubModelPins.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { SHIP_EARS_RATE } from "../src/core/shipEars.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * The daemon fetches a helper model only once the user has said yes to that model. With none
 * allowed and none on disk, looking at the screen and listening back to the PC still answer,
 * say in plain words what they could not do and what it would take, and send nothing. These
 * tests drive the daemon's own Brain, tools, RPC handlers and CLI; the desktop (windows,
 * pixels, the text reader, the sound the PC played) is a stand-in, and so is the model that
 * decides which tools to call. Every request the model library makes goes through the global
 * `fetch`, replaced here by a recorder that refuses.
 */

const PASSPHRASE = "helper-model-consent";
const realAllowRemoteModels = hfEnv.allowRemoteModels;
const realPath = process.env["PATH"];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  process.env["PATH"] = realPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Records every request made through the global `fetch` and refuses it. */
function recordFetches(): string[] {
  // As in a real install, the model library may fetch (tests/setup.ts forbids it).
  hfEnv.allowRemoteModels = true;
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("test: no network"));
  });
  return urls;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/**
 * Writes down every TCP connection and UDP datagram. One to a host off this machine is never
 * made: it fails at once, so the test itself reaches nothing outside.
 */
function recordConnections(): string[] {
  const contacted: string[] = [];
  const realConnect = Socket.prototype.connect;
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const [first, second] = args;
    let host: string | null = null;
    if (typeof first === "object" && first !== null && !("path" in first)) {
      const given = (first as { host?: unknown }).host;
      host = typeof given === "string" ? given : "localhost";
    } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
      host = typeof second === "string" ? second : "localhost";
    }
    if (host !== null) contacted.push(host);
    if (host !== null && !isLoopback(host)) {
      process.nextTick(() => this.destroy(new Error(`Test refused a connection to ${host}`)));
      return this;
    }
    return (realConnect as (...a: unknown[]) => Socket).apply(this, args);
  });
  vi.spyOn(UdpSocket.prototype, "send").mockImplementation(function (
    this: UdpSocket,
    ...args: unknown[]
  ) {
    const host = args.find((arg, index) => index > 0 && typeof arg === "string");
    contacted.push(typeof host === "string" ? host : "udp");
  });
  return contacted;
}

interface Running {
  daemon: AstraDaemon;
  /** What the user was asked before a tool ran; each was answered yes. */
  asked: PermissionRequest[];
  /** What the user was told plainly, outside a reply. */
  notices: string[];
  /** Requests made through the daemon's own `fetch`. */
  daemonFetches: string[];
}

function newDaemon(dataDir: string, options: { timers?: boolean } = {}): Running {
  const asked: PermissionRequest[] = [];
  const notices: string[] = [];
  const daemonFetches: string[] = [];
  let daemonRef: AstraDaemon | null = null;
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: options.timers !== true,
    encryptionPassphrase: PASSPHRASE,
    fetchImpl: (input: string | URL | Request) => {
      daemonFetches.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("test: no network"));
    },
    uiBridge: {
      onBrainEvent: (ev) => {
        if (ev.type !== "permission") return;
        asked.push(ev.request);
        queueMicrotask(() => daemonRef?.getBrain()?.answerPermission(ev.request.id, "allow"));
      },
      onShowNotice: (text) => notices.push(text),
    },
  });
  daemonRef = daemon;
  return { daemon, asked, notices, daemonFetches };
}

async function startDaemon(dataDir: string, options: { timers?: boolean } = {}): Promise<Running> {
  const running = newDaemon(dataDir, options);
  cleanups.push(() => running.daemon.stop());
  await running.daemon.start();
  return running;
}

const WINDOW = {
  id: "win-1",
  pid: 4242,
  app: "kate",
  title: "notes.txt — Kate",
  active: true,
  minimized: false,
  fullScreen: false,
  dialog: false,
  order: 1,
  x: 0,
  y: 0,
  width: 320,
  height: 240,
};
const SCREEN_TEXT = "ERROR 42: the disk is full";

/**
 * Stands in for the desktop: one window, a blank picture of it, and a text reader that
 * "reads" one line. The daemon's real Sight does everything else, including deciding
 * whether the picture model may be loaded.
 */
async function fakeDesktop(daemon: AstraDaemon): Promise<void> {
  const adapter = daemon.getPlatformAdapter();
  const sight = daemon.getSight();
  if (!adapter || !sight) throw new Error("Expected the daemon's platform adapter and Sight");
  const png = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();
  const desktop = adapter as unknown as {
    windowManager: { layout: () => Promise<unknown> };
    accessibilityTree: { controls: () => Promise<unknown> };
    screenCapture: {
      captureScreen: (file: string) => Promise<void>;
      captureWindow: (win: unknown, file: string) => Promise<void>;
    };
  };
  desktop.windowManager.layout = () =>
    Promise.resolve({ width: 320, height: 240, windows: [WINDOW] });
  desktop.accessibilityTree.controls = () =>
    Promise.resolve({ controls: [], text: [], more: 0, unavailable: false });
  desktop.screenCapture.captureScreen = (file) => writeFile(file, png);
  desktop.screenCapture.captureWindow = (_win, file) => writeFile(file, png);
  (sight as unknown as { ocr: unknown }).ocr = {
    recognize: () => Promise.resolve({ boxes: [], text: SCREEN_TEXT, engine: "tesseract", ms: 0 }),
    rest: () => Promise.resolve(),
  };
}

/** Stands in for her memory of what the PC played: two seconds of a steady tone. */
async function fakeEars(daemon: AstraDaemon): Promise<void> {
  const reach = daemon.getReach();
  if (!reach) throw new Error("Expected the daemon's Reach");
  const tone = new Float32Array(2 * SHIP_EARS_RATE);
  for (let i = 0; i < tone.length; i += 1) {
    tone[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / SHIP_EARS_RATE);
  }
  (reach as unknown as { ears: unknown }).ears = {
    running: true,
    recent: () => tone,
    start: () => undefined,
    stop: () => undefined,
  };
  const config = daemon.getConfigStore();
  await config.update({ hearing: { ...config.value.hearing, pcAudio: true } });
}

/** Puts a stand-in for every file the model's loader reads where a real download would. */
async function putOnDisk(key: HelperModelKey, dataDir: string): Promise<void> {
  const spec = HELPER_MODELS[key];
  for (const file of spec.files ?? []) {
    const path = join(dataDir, "models", "speech", ...spec.repo.split("/"), file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.endsWith(".json") ? "{}" : "not a model");
  }
}

function pinnedUrls(key: HelperModelKey): string[] {
  const spec = HELPER_MODELS[key];
  const pin = HUB_MODEL_PINS[spec.repo];
  if (!pin) throw new Error(`${spec.repo} is not pinned`);
  return (spec.files ?? []).map(
    (file) => `https://huggingface.co/${spec.repo}/resolve/${pin.revision}/${file}`,
  );
}

function rpc(daemon: AstraDaemon, method: string, params: Record<string, unknown> = {}) {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`${method} is not registered`);
  return Promise.resolve(handler(params, { emitEvent: () => undefined }));
}

const LOOK_NOT_ALLOWED =
  "She will see everything on your screen right now. Nothing leaves this computer, and " +
  "nothing is downloaded. Her picture model (Florence-2) is not on this computer, so she " +
  "will read the text on the screen but may not be able to describe what it shows. You can " +
  "allow its one-time download (about 360 MB from Hugging Face) in Settings under " +
  '"Helper models".';
const LOOK_HERE = "She will see everything on your screen right now. Nothing leaves this computer.";
const LOOK_TO_DOWNLOAD =
  "She will see everything on your screen right now. What she sees stays on this computer. " +
  "Her picture model (Florence-2) is not on this computer yet: you allowed its download, so " +
  "it is fetched first (about 360 MB from Hugging Face).";
const PICTURE_NOTE =
  /^You could only read the text, not describe what the picture shows: the model for that \(Florence-2\) is not on this computer\. \S+ can allow its one-time download \(about 360 MB from Hugging Face\) in Settings under "Helper models"\.$/m;

describe("looking at the screen without the picture model (Florence-2)", () => {
  it("asks in words that are true of that look, reads the text without describing it, tells the user once what a description needs, and fetches nothing", async () => {
    const fetched = recordFetches();
    const { daemon, asked, notices, daemonFetches } = await startDaemon(
      await tempDir("astra-helper-look-"),
    );
    await fakeDesktop(daemon);
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("my screen") ? [{ name: TOOLS.lookAtScreen, params: {} }] : [],
    );

    await daemon.sendChat({ taskId: "default", text: "What does my screen say?" });
    await daemon.sendChat({ taskId: "default", text: "Look at my screen again." });

    // The question before each look says what it can and cannot give, and that nothing is
    // downloaded by saying yes.
    expect(asked.map((request) => request.note)).toEqual([LOOK_NOT_ALLOWED, LOOK_NOT_ALLOWED]);
    // She read the screen; in place of a description she is told why there is none.
    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) {
      expect(result).toContain(`Text on screen:\n${SCREEN_TEXT}`);
      expect(result).toMatch(PICTURE_NOTE);
      expect(result).not.toContain("It looks like:");
    }
    // The user is told once, not at every look, and it is remembered across restarts.
    expect(notices).toEqual([
      "Describing the screen needs a one-time download of about 360 MB from Hugging Face " +
        '(Florence-2). Allow it in Settings under "Helper models", or run ' +
        "`astra models helpers download florence2`.",
    ]);
    await vi.waitFor(() =>
      expect(daemon.getConfigStore().value.alertsRaised["helper-model:florence2"]).toBeTypeOf(
        "number",
      ),
    );
    expect(daemon.getConfigStore().value.helperModels.florence2).toBe(false);
    expect(fetched).toEqual([]);
    expect(daemonFetches).toEqual([]);
  }, 60_000);

  it("with the model already on this computer, the question is the plain one, the model is read from disk without the yes, and nothing is fetched", async () => {
    const dataDir = await tempDir("astra-helper-look-disk-");
    await putOnDisk("florence2", dataDir);
    const fetched = recordFetches();
    // The stand-in files are not a working model: describing fails, locally, and is logged.
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { daemon, asked, notices, daemonFetches } = await startDaemon(dataDir);
    await fakeDesktop(daemon);
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("my screen") ? [{ name: TOOLS.lookAtScreen, params: {} }] : [],
    );

    await daemon.sendChat({ taskId: "default", text: "What does my screen say?" });

    expect(asked.map((request) => request.note)).toEqual([LOOK_HERE]);
    expect(toolResults[0]).toContain(`Text on screen:\n${SCREEN_TEXT}`);
    expect(toolResults[0]).not.toMatch(/not on this computer|one-time download/);
    expect(notices).toEqual([]);
    expect(daemon.getConfigStore().value.helperModels.florence2).toBe(false);
    expect(fetched).toEqual([]);
    expect(daemonFetches).toEqual([]);
  }, 60_000);

  it("once its download is allowed, the question says it is fetched first, and the look asks only for its pinned files", async () => {
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { daemon, asked, notices } = await startDaemon(await tempDir("astra-helper-look-on-"));
    await fakeDesktop(daemon);
    const config = daemon.getConfigStore();
    await config.update({ helperModels: { ...config.value.helperModels, florence2: true } });
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("my screen") ? [{ name: TOOLS.lookAtScreen, params: {} }] : [],
    );

    await daemon.sendChat({ taskId: "default", text: "What does my screen say?" });

    expect(asked.map((request) => request.note)).toEqual([LOOK_TO_DOWNLOAD]);
    expect(toolResults[0]).toContain(`Text on screen:\n${SCREEN_TEXT}`);
    expect(notices).toEqual([]);
    expect(fetched.length).toBeGreaterThan(0);
    for (const url of fetched) expect(pinnedUrls("florence2")).toContain(url);
  }, 60_000);
});

describe("listening back to the PC without the recogniser (Whisper)", () => {
  it("says the sound could not be turned into words and what that needs, tells the user once, and fetches nothing", async () => {
    const fetched = recordFetches();
    const { daemon, notices, daemonFetches } = await startDaemon(
      await tempDir("astra-helper-listen-"),
    );
    await fakeEars(daemon);
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("just say") ? [{ name: TOOLS.listenToPc, params: { seconds: 10 } }] : [],
    );

    await daemon.sendChat({ taskId: "default", text: "What did they just say?" });
    await daemon.sendChat({ taskId: "default", text: "And what did they just say now?" });

    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) {
      expect(result).toMatch(
        /^Nothing was heard: you cannot turn sound into words yet: the model for that \(Whisper Small\) is not on this computer\. \S+ can allow its one-time download \(about 512 MB from Hugging Face\) in Settings under "Helper models"\.$/,
      );
    }
    expect(notices).toEqual([
      "Turning recorded sound into words needs a one-time download of about 512 MB from " +
        'Hugging Face (Whisper Small). Allow it in Settings under "Helper models", or run ' +
        "`astra models helpers download whisper`.",
    ]);
    expect(fetched).toEqual([]);
    expect(daemonFetches).toEqual([]);
  }, 60_000);
});

describe("the user's yes to a helper model, from the daemon and the CLI", () => {
  it("model.helper.status lists every helper model with its pinned size and fetches nothing; model.helper.allow saves the yes for the named model only and downloads only that one", async () => {
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { daemon, daemonFetches } = await startDaemon(await tempDir("astra-helper-rpc-"));

    const { models } = (await rpc(daemon, "model.helper.status")) as {
      models: HelperModelStatus[];
    };
    expect(
      models.map((model) => [model.key, model.state, model.sizeMb, model.downloadAllowed]),
    ).toEqual([
      ["recall", "not-downloaded", 135, false],
      ["florence2", "not-downloaded", 360, false],
      ["moonshine", "not-downloaded", 67, false],
      ["whisper", "not-downloaded", 512, false],
      ["vad", "not-downloaded", 2, false],
      ["kokoro", "not-downloaded", 92, false],
      ["qwenTts", "not-downloaded", 2500, false],
    ]);
    expect(models.find((model) => model.key === "florence2")?.detail).toBe(
      "Florence-2 is not on this computer and has not been allowed to download, so she reads " +
        "only the text on the screen. It describes what a picture of the screen shows. Allow " +
        "it (about 360 MB from Hugging Face) in Settings or with " +
        "`astra models helpers download florence2`.",
    );
    expect((await daemon.status()).helperModels?.map((model) => model.key)).toEqual([
      ...HELPER_MODEL_KEYS,
    ]);
    expect(fetched).toEqual([]);

    // A name that is not a helper model is refused, and nothing is saved or fetched for it.
    await expect(rpc(daemon, "model.helper.allow", { models: ["vad", "all"] })).rejects.toThrow(
      /model\.helper\.allow needs "models"/,
    );
    await expect(rpc(daemon, "model.helper.allow", {})).rejects.toThrow(/needs "models"/);
    expect(daemon.getConfigStore().value.helperModels.vad).toBe(false);
    expect(fetched).toEqual([]);

    // The user's yes to the voice detector: saved, and its one pinned file is asked for.
    await rpc(daemon, "model.helper.allow", { models: ["vad"] });
    expect(daemon.getConfigStore().value.helperModels).toEqual({
      recall: false,
      florence2: false,
      moonshine: false,
      whisper: false,
      vad: true,
      kokoro: false,
      qwenTts: false,
    });
    // The recorder refuses the download; that is said where status is shown.
    await vi.waitFor(
      async () => {
        const now = (await rpc(daemon, "model.helper.status")) as { models: HelperModelStatus[] };
        const vad = now.models.find((model) => model.key === "vad");
        expect(vad?.state).toBe("failed");
        expect(vad?.detail).toMatch(/could not be downloaded \(.*test: no network.*\)/);
      },
      { timeout: 10_000 },
    );
    expect(fetched).toEqual(pinnedUrls("vad"));

    // The recall model allowed from its own control (Settings -> Her memory, model.recall.allow)
    // is the same yes, and how its download went is told here too.
    await rpc(daemon, "model.recall.allow");
    await vi.waitFor(
      async () => {
        const now = (await rpc(daemon, "model.helper.status")) as { models: HelperModelStatus[] };
        const recall = now.models.find((model) => model.key === "recall");
        expect(recall).toMatchObject({ downloadAllowed: true, state: "failed" });
        expect(recall?.detail).toMatch(/could not be downloaded \(.*test: no network.*\)/);
      },
      { timeout: 10_000 },
    );
    for (const url of fetched) {
      expect([...pinnedUrls("vad"), ...pinnedUrls("recall")]).toContain(url);
    }
    expect(daemonFetches).toEqual([]);
  }, 60_000);

  it("astra models helpers shows what is here and what a download would be; astra models helpers download fetches the named model only", async () => {
    const dataDir = await tempDir("astra-helper-cli-");
    await putOnDisk("moonshine", dataDir);
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cli = async (args: string[]): Promise<{ code: number; out: string }> => {
      let out = "";
      const code = await runCli([...args, "--standalone"], {
        stdout: { write: (s) => void (out += s) },
        stderr: { write: (s) => void (out += s) },
        createDaemon: () => newDaemon(dataDir).daemon,
      });
      return { code, out };
    };

    const shown = await cli(["models", "helpers"]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("florence2: not-downloaded (about 360 MB, download not allowed)");
    expect(shown.out).toContain("whisper: not-downloaded (about 512 MB, download not allowed)");
    expect(shown.out).toContain("qwenTts: not-downloaded (about 2.5 GB, download not allowed)");
    // A copy already here is used without the yes.
    expect(shown.out).toContain("moonshine: on-disk (about 67 MB, download not allowed)");
    expect(shown.out).toContain("astra models helpers download kokoro");

    const status = await cli(["status"]);
    expect(status.out).toContain(
      "helperModels: recall=not-downloaded florence2=not-downloaded moonshine=on-disk " +
        "whisper=not-downloaded vad=not-downloaded kokoro=not-downloaded " +
        "qwenTts=not-downloaded (details: astra models helpers)",
    );
    expect(fetched).toEqual([]);

    // No model named, or a name that is not one ("all"): refused, nothing fetched.
    expect((await cli(["models", "helpers", "download"])).code).not.toBe(0);
    expect((await cli(["models", "helpers", "download", "all"])).code).not.toBe(0);
    expect(fetched).toEqual([]);

    // Run here, the command waits for the download; the recorder refuses it, and it says so.
    const download = await cli(["models", "helpers", "download", "kokoro"]);
    expect(download.code).toBe(0);
    expect(download.out).toContain("kokoro: failed (about 92 MB, download allowed)");
    expect(download.out).toContain("test: no network");
    expect(download.out).not.toContain("florence2");
    expect(fetched.length).toBeGreaterThan(0);
    for (const url of fetched) expect(pinnedUrls("kokoro")).toContain(url);

    // The yes is kept: the next run shows it, and still fetches nothing by being asked.
    fetched.length = 0;
    const after = await cli(["models", "helpers", "--json"]);
    const listed = (JSON.parse(after.out) as { models: HelperModelStatus[] }).models;
    expect(listed.filter((model) => model.downloadAllowed).map((model) => model.key)).toEqual([
      "kokoro",
    ]);
    expect(fetched).toEqual([]);
  }, 60_000);
});

describe("nothing is sent while no helper model has been allowed", () => {
  /** Commands that could reach the network, each replaced by a stand-in that does nothing. */
  async function standInPath(): Promise<void> {
    const dir = await tempDir("astra-helper-offline-bin-");
    const names = ["checkupdates", "pacman", "yay", "paru", "apt", "apt-get", "dnf", "zypper"];
    for (const name of [...names, "flatpak", "snap", "fwupdmgr", "curl", "wget", "ssh"]) {
      const file = join(dir, name);
      await writeFile(file, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(file, 0o755);
    }
    // With PATH set to this folder alone, no other command can run either.
    process.env["PATH"] = dir;
  }

  it("a daemon start with features switched on, then the first use of each, makes no request and contacts no host off this machine", async () => {
    const dataDir = await tempDir("astra-helper-offline-");

    // As after an upgrade: the features were switched on by an earlier version, which fetched
    // their models on first use; this install has none of them on disk, and no yes for any.
    const earlier = await startDaemon(dataDir);
    const before = earlier.daemon.getConfigStore();
    await before.update({
      sight: { ...before.value.sight, withoutAsking: true },
      voice: { ...before.value.voice, alwaysListening: true, speak: "always" },
    });
    await earlier.daemon.stop();

    await standInPath();
    const contacted = recordConnections();
    const fetched = recordFetches();
    const { daemon, notices, daemonFetches } = await startDaemon(dataDir, { timers: true });
    const config = daemon.getConfigStore();
    expect(config.value.sight.withoutAsking).toBe(true);
    expect(Object.values(config.value.helperModels)).toEqual(HELPER_MODEL_KEYS.map(() => false));

    await fakeDesktop(daemon);
    await fakeEars(daemon);
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("Expected the daemon's memory store");
    await memory.save({ kind: "fact", text: "The garage door keypad code is 4417." });
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("my screen")
        ? [{ name: TOOLS.lookAtScreen, params: {} }]
        : text.includes("just say")
          ? [{ name: TOOLS.listenToPc, params: {} }]
          : [],
    );

    // Finding a note by meaning (multilingual-e5-small), then by the model directly.
    await daemon.sendChat({ taskId: "default", text: "What was the garage door keypad code?" });
    await expect(daemon.getRecall()?.embedder.embed(["keypad"], "query")).rejects.toThrow(
      /has not been allowed/,
    );
    // Describing the screen (Florence-2).
    await daemon.sendChat({ taskId: "default", text: "What does my screen say?" });
    // Turning recorded sound into words (Whisper): what the PC played, and a phone's voice note
    // (the same recogniser, behind the same check).
    await daemon.sendChat({ taskId: "default", text: "What did they just say?" });
    // Reading where every helper model stands.
    const { models } = (await rpc(daemon, "model.helper.status")) as {
      models: HelperModelStatus[];
    };

    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatch(PICTURE_NOTE);
    expect(toolResults[1]).toContain("(Whisper Small) is not on this computer");
    expect(models.map((model) => model.state)).toEqual(
      HELPER_MODEL_KEYS.map(() => "not-downloaded"),
    );
    // Each was said to the user once.
    expect(notices.filter((notice) => notice.includes("one-time download"))).toHaveLength(2);

    expect(fetched).toEqual([]);
    expect(daemonFetches).toEqual([]);
    expect(contacted.filter((host) => !isLoopback(host))).toEqual([]);

    // The recorders do see requests: one made now is in each.
    await fetch("https://huggingface.co/recorder-check").catch(() => undefined);
    expect(fetched).toEqual(["https://huggingface.co/recorder-check"]);
    await new Promise<void>((resolve) => {
      const probe = new Socket();
      probe.once("error", () => resolve());
      probe.once("connect", () => {
        probe.destroy();
        resolve();
      });
      probe.connect(1, "127.0.0.1");
    });
    expect(contacted).toContain("127.0.0.1");
  }, 90_000);

  it("settings written before the other helper models had a yes of their own allow none of them", () => {
    // What an install that had allowed the recall model wrote: only that one is a yes.
    const upgraded = ConfigSchema.parse({ helperModels: { recall: true } });
    expect(upgraded.helperModels).toEqual({
      recall: true,
      florence2: false,
      moonshine: false,
      whisper: false,
      vad: false,
      kokoro: false,
      qwenTts: false,
    });
    // And one that had never been asked about any.
    expect(Object.values(ConfigSchema.parse({}).helperModels)).toEqual(
      HELPER_MODEL_KEYS.map(() => false),
    );
  });
});
