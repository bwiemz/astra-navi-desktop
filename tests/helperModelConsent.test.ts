import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEmbedder } from "../src/core/embedder.ts";
import { downloadHelperModel } from "../src/core/helperModelDownload.ts";
import {
  HELPER_MODEL_KEYS,
  HELPER_MODELS,
  helperDownloadQuestion,
  helperModelBytes,
  helperModelOnDisk,
  helperModelSizeMb,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../src/core/helperModels.ts";
import { HELPER_HUB_PINS, type HubPinnedRepo } from "../src/core/hubModelPins.ts";
import { Sight } from "../src/core/sight.ts";
import { ClipTranscriber } from "../src/core/transcriber.ts";
import { FullVoice } from "../src/core/voice/fullVoice.ts";
import { LightVoice } from "../src/core/voice/lightVoice.ts";
import { Listener } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import {
  pinnedHelperUrls as pinnedUrls,
  putHelperModelOnDisk as putOnDisk,
  stillOnDisk,
} from "./helpers/helperModelFiles.ts";
import { gitBlobSha1Hex, serveFiles } from "./helpers/pinnedFiles.ts";

/**
 * A helper model (her voice, her ears, describing a picture, finding notes by meaning) is
 * fetched from Hugging Face only once the user has said yes to that model. These tests drive
 * the real loaders. Every request the model library makes goes through the global `fetch`,
 * which is replaced here by a recorder that refuses: nothing reaches outside, and a request
 * started without the user's yes shows up instead of failing unseen.
 */

const realAllowRemoteModels = hfEnv.allowRemoteModels;
const realRemoteHost = hfEnv.remoteHost;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  hfEnv.remoteHost = realRemoteHost;
  await OnnxVoice.disposeSharedEngines().catch(() => undefined);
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

const allow =
  (...keys: HelperModelKey[]): MayDownloadHelper =>
  (key) =>
    keys.includes(key);

async function whitePng(dir: string): Promise<string> {
  const file = join(dir, "picture.png");
  await sharp({
    create: { width: 64, height: 48, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toFile(file);
  return file;
}

/** A real Sight whose text reader is a stand-in, so no OCR engine is started for a blank picture. */
function sightFor(
  cacheDir: string,
  mayDownload: MayDownloadHelper,
  needed: HelperModelKey[][] = [],
): Sight {
  const sight = new Sight(cacheDir, join(cacheDir, "work"), {
    mayDownload,
    onModelNeeded: (keys) => needed.push([...keys]),
  });
  (sight as unknown as { ocr: unknown }).ocr = {
    recognize: () => Promise.resolve({ boxes: [], text: "", engine: "tesseract", ms: 0 }),
    rest: () => Promise.resolve(),
  };
  cleanups.push(() => sight.rest());
  return sight;
}

function listenerFor(
  cacheDir: string,
  language: string | null,
  mayDownload: MayDownloadHelper,
): Listener {
  return new Listener({
    cacheDir,
    language,
    mayDownload,
    onState: () => undefined,
    onSpeechStart: () => undefined,
    onUtterance: () => undefined,
    onError: () => undefined,
  });
}

/**
 * Each helper model the app itself fetches, with the real loader that reads it. `use` is what
 * the feature does first: it rejects, in the words shown to the user, when it cannot load.
 */
interface Loader {
  what: string;
  /** The models this loader reads. */
  keys: HelperModelKey[];
  use(cacheDir: string, mayDownload: MayDownloadHelper): Promise<unknown>;
  /** The words the refusal is said in. */
  refusal: RegExp;
}

const LOADERS: Loader[] = [
  {
    what: "finding notes by meaning (multilingual-e5-small)",
    keys: ["recall"],
    use: (cacheDir, mayDownload) =>
      new LocalEmbedder(cacheDir, { mayDownload: () => mayDownload("recall") }).embed(
        ["where is the spare key"],
        "query",
      ),
    refusal:
      /^The recall model \(multilingual-e5-small\) is not on this computer, and downloading it has not been allowed\./,
  },
  {
    what: "hearing English (Silero VAD and Moonshine)",
    keys: ["vad", "moonshine"],
    use: (cacheDir, mayDownload) => listenerFor(cacheDir, null, mayDownload).warm(),
    refusal:
      /^Listening needs Silero VAD and Moonshine Base, which are not on this computer\. This needs a one-time download of about 69 MB from Hugging Face\. Allow it in Settings under "Helper models", or run `astra models helpers download vad moonshine`\.$/,
  },
  {
    what: "hearing another language (Silero VAD and Whisper)",
    keys: ["vad", "whisper"],
    use: (cacheDir, mayDownload) => listenerFor(cacheDir, "japanese", mayDownload).warm(),
    refusal:
      /^Listening needs Silero VAD and Whisper Small, which are not on this computer\. This needs a one-time download of about 514 MB from Hugging Face\. Allow it in Settings under "Helper models", or run `astra models helpers download vad whisper`\.$/,
  },
  {
    what: "turning a recorded clip into words (Whisper)",
    keys: ["whisper"],
    use: (cacheDir, mayDownload) =>
      new ClipTranscriber(cacheDir, { mayDownload }).transcribe(new Float32Array(16_000)),
    refusal:
      /^Turning recorded sound into words needs Whisper Small, which is not on this computer\. This needs a one-time download of about 512 MB from Hugging Face\. Allow it in Settings under "Helper models", or run `astra models helpers download whisper`\.$/,
  },
  {
    what: "her built-in voice (Kokoro, streaming)",
    keys: ["kokoro"],
    use: (cacheDir, mayDownload) =>
      new OnnxVoice({ cacheDir, voice: "af_heart", speed: 1, mayDownload }).warm(),
    refusal:
      /^Speaking aloud needs Kokoro-82M, which is not on this computer\. This needs a one-time download of about 92 MB from Hugging Face\. Allow it in Settings under "Helper models", or run `astra models helpers download kokoro`\.$/,
  },
  {
    what: "her built-in voice (Kokoro, sentence at a time)",
    keys: ["kokoro"],
    use: (cacheDir, mayDownload) =>
      new LightVoice({ cacheDir, voice: "af_heart", speed: 1, mayDownload }).synthesize("Hello."),
    refusal: /^Speaking aloud needs Kokoro-82M, which is not on this computer\./,
  },
];

describe("what the user is asked about a helper model is what would be downloaded", () => {
  it("lists only pinned files for each model, and states their pinned sizes added up", () => {
    const sizes: Record<string, number> = {};
    for (const key of HELPER_MODEL_KEYS) {
      const spec = HELPER_MODELS[key];
      if (spec.files === null) continue;
      const pin = HELPER_HUB_PINS[spec.repo];
      expect(pin, `${spec.repo} is pinned to a commit`).toBeDefined();
      let bytes = 0;
      for (const file of spec.files) {
        const pinned = pin?.files[file];
        expect(pinned, `${spec.repo}/${file} is pinned`).toBeDefined();
        bytes += pinned?.size ?? 0;
      }
      expect(helperModelBytes(key)).toBe(bytes);
      expect(helperModelSizeMb(key)).toBe(Math.max(1, Math.round(bytes / 1_000_000)));
      sizes[key] = helperModelSizeMb(key);
    }
    // The numbers the words that ask are built from; a new pin that changes one changes them.
    expect(sizes).toEqual({
      recall: 135,
      florence2: 360,
      moonshine: 67,
      whisper: 512,
      vad: 2,
      kokoro: 92,
      nliSpanVerifier: 99,
    });
    expect(helperDownloadQuestion(["florence2"])).toBe(
      "This needs a one-time download of about 360 MB from Hugging Face. Allow it in Settings " +
        'under "Helper models", or run `astra models helpers download florence2`.',
    );
    // The one model this program does not fetch itself has no pin: its size is its
    // publisher's, said as such.
    expect(HELPER_MODELS.qwenTts.files).toBeNull();
    expect(helperModelSizeMb("qwenTts")).toBe(2500);
  });
});

describe("a helper model that is not on this computer is not fetched without the user's yes", () => {
  for (const loader of LOADERS) {
    it(`${loader.what}: says what it needs and fetches nothing`, async () => {
      const cacheDir = await tempDir("astra-helper-consent-off-");
      const fetched = recordFetches();

      await expect(loader.use(cacheDir, allow())).rejects.toThrow(loader.refusal);

      expect(fetched).toEqual([]);
      for (const key of loader.keys) expect(helperModelOnDisk(key, cacheDir)).toBe(false);
    });

    it(`${loader.what}: once allowed, asks only for its pinned files`, async () => {
      const cacheDir = await tempDir("astra-helper-consent-on-");
      const fetched = recordFetches();

      // The recorder refuses the download, so the load fails; what it asked for is the point.
      await expect(loader.use(cacheDir, allow(...loader.keys))).rejects.toThrow(/test: no network/);

      expect(fetched.length).toBeGreaterThan(0);
      const pinned = loader.keys.flatMap(pinnedUrls);
      for (const url of fetched) expect(pinned).toContain(url);
    });

    it(`${loader.what}: a copy already on this computer is read and checked without the yes; nothing is fetched and nothing is deleted`, async () => {
      const cacheDir = await tempDir("astra-helper-consent-disk-");
      const paths: string[] = [];
      for (const key of loader.keys) paths.push(...(await putOnDisk(key, cacheDir)));
      for (const key of loader.keys) expect(helperModelOnDisk(key, cacheDir)).toBe(true);
      const fetched = recordFetches();

      // The loader no longer asks for a download: it reads the copy here. These stand-in files
      // are not the pinned ones, so the load stops where the first is checked, on this
      // computer. The copy is neither replaced from the network nor removed.
      const outcome = await loader.use(cacheDir, allow()).then(
        () => null,
        (error: unknown) => error as Error,
      );
      expect(outcome?.name).not.toBe("HelperModelNotDownloadedError");
      expect(outcome?.name).not.toBe("RecallModelNotDownloadedError");
      expect(outcome?.message).toMatch(
        / on this computer does not match its pinned digest, and downloading \S+ has not been allowed\.$/,
      );
      expect(fetched).toEqual([]);
      expect(await stillOnDisk(paths)).toBe(true);
    });
  }

  it("describing a picture (Florence-2): gives the text without a description, says the model is needed, and fetches nothing", async () => {
    const cacheDir = await tempDir("astra-helper-consent-sight-");
    const picture = await whitePng(cacheDir);
    const fetched = recordFetches();
    const needed: HelperModelKey[][] = [];
    const sight = sightFor(cacheDir, allow(), needed);

    expect(sight.pictureModelMissing()).toBe(true);
    const seen = await sight.read(picture);

    expect(seen.description).toBe("");
    expect(seen.descriptionNeedsDownload).toBe(true);
    expect(needed).toEqual([["florence2"]]);
    expect(fetched).toEqual([]);
  });

  it("describing a picture (Florence-2): once allowed, asks only for its pinned files", async () => {
    const cacheDir = await tempDir("astra-helper-consent-sight-on-");
    const picture = await whitePng(cacheDir);
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sight = sightFor(cacheDir, allow("florence2"));

    expect(sight.pictureModelMissing()).toBe(false);
    const seen = await sight.read(picture);

    // The refused download is a failed description, not a request for the user's yes.
    expect(seen.descriptionNeedsDownload).toBeUndefined();
    expect(fetched.length).toBeGreaterThan(0);
    for (const url of fetched) expect(pinnedUrls("florence2")).toContain(url);
  });

  it("describing a picture (Florence-2): a copy already on this computer is read and checked without the yes; nothing is fetched and nothing is deleted", async () => {
    const cacheDir = await tempDir("astra-helper-consent-sight-disk-");
    const paths = await putOnDisk("florence2", cacheDir);
    const picture = await whitePng(cacheDir);
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const needed: HelperModelKey[][] = [];
    const sight = sightFor(cacheDir, allow(), needed);

    expect(sight.pictureModelMissing()).toBe(false);
    const seen = await sight.read(picture);

    expect(seen.descriptionNeedsDownload).toBeUndefined();
    expect(needed).toEqual([]);
    expect(fetched).toEqual([]);
    expect(await stillOnDisk(paths)).toBe(true);
  });

  it("a yes to one model fetches that model only", async () => {
    const fetched = recordFetches();

    // Her ears need two models. The detector alone being allowed is not a yes to the
    // recogniser: listening refuses, names only what is missing, and fetches neither.
    const neither = await tempDir("astra-helper-consent-one-");
    await expect(listenerFor(neither, null, allow("vad")).warm()).rejects.toThrow(
      /^Listening needs Moonshine Base, which is not on this computer\. This needs a one-time download of about 67 MB from Hugging Face\./,
    );
    expect(fetched).toEqual([]);

    // With the recogniser here already, only the allowed detector is asked for.
    const oneHere = await tempDir("astra-helper-consent-one-here-");
    await putOnDisk("moonshine", oneHere);
    await expect(listenerFor(oneHere, null, allow("vad")).warm()).rejects.toThrow(
      /test: no network/,
    );
    expect(fetched).toEqual(pinnedUrls("vad"));

    // The other way round: the detector's copy here is not the pinned one, and it is the
    // recogniser that is allowed. The detector is not asked for, and its copy is left as it is
    // (the load stops there, so the recogniser is not reached).
    fetched.length = 0;
    const otherHere = await tempDir("astra-helper-consent-other-here-");
    const detector = await putOnDisk("vad", otherHere);
    await expect(listenerFor(otherHere, null, allow("moonshine")).warm()).rejects.toThrow(
      "onnx-community/silero-vad/onnx/model.onnx on this computer does not match its pinned " +
        "digest, and downloading onnx-community/silero-vad has not been allowed.",
    );
    expect(fetched.filter((url) => url.includes("silero-vad"))).toEqual([]);
    for (const url of fetched) expect(pinnedUrls("moonshine")).toContain(url);
    expect(await stillOnDisk(detector)).toBe(true);
  });
});

describe("the user's yes downloads exactly the files the loader reads", () => {
  it("downloadHelperModel fetches each listed file of the pinned commit once, after which the model counts as on this computer", async () => {
    for (const key of HELPER_MODEL_KEYS) {
      const spec = HELPER_MODELS[key];
      if (spec.files === null) continue;
      // Stand-in files, pinned by their own digests, served from this computer.
      const revision = "0123456789abcdef0123456789abcdef01234567";
      const bodies = Object.fromEntries(
        spec.files.map((file) => [file, Buffer.from(`stand-in for ${spec.repo}/${file}`)]),
      );
      const pins: Record<string, HubPinnedRepo> = {
        [spec.repo]: {
          revision,
          files: Object.fromEntries(
            Object.entries(bodies).map(([file, body]) => [
              file,
              { size: body.length, gitBlobSha1: gitBlobSha1Hex(body) },
            ]),
          ),
        },
      };
      const server = await serveFiles(
        cleanups,
        Object.fromEntries(
          Object.entries(bodies).map(([file, body]) => [
            `/${spec.repo}/resolve/${revision}/${file}`,
            body,
          ]),
        ),
      );
      hfEnv.remoteHost = `${server.base}/`;
      hfEnv.allowRemoteModels = true;
      const cacheDir = await tempDir("astra-helper-download-");

      expect(helperModelOnDisk(key, cacheDir, spec.files, pins)).toBe(false);
      await downloadHelperModel(key, cacheDir, { pins });

      expect(server.requests.map((request) => request.path).sort()).toEqual(
        spec.files.map((file) => `/${spec.repo}/resolve/${revision}/${file}`).sort(),
      );
      expect(helperModelOnDisk(key, cacheDir, spec.files, pins)).toBe(true);
      for (const file of spec.files) {
        const kept = await readFile(join(cacheDir, ...spec.repo.split("/"), file));
        expect(kept.equals(bodies[file] ?? Buffer.alloc(0))).toBe(true);
      }

      // Asked again with everything here: nothing more is fetched.
      await downloadHelperModel(key, cacheDir, { pins });
      expect(server.requests).toHaveLength(spec.files.length);
    }
  });

  it("keeps nothing of a download that does not match its pin, and fetches nothing while downloads are switched off", async () => {
    const spec = HELPER_MODELS.vad;
    const revision = "0123456789abcdef0123456789abcdef01234567";
    const expected = Buffer.from("the pinned detector");
    const pins: Record<string, HubPinnedRepo> = {
      [spec.repo]: {
        revision,
        files: {
          "onnx/model.onnx": { size: expected.length, gitBlobSha1: gitBlobSha1Hex(expected) },
        },
      },
    };
    const server = await serveFiles(cleanups, {
      [`/${spec.repo}/resolve/${revision}/onnx/model.onnx`]: Buffer.from("something else!!!!!"),
    });
    hfEnv.remoteHost = `${server.base}/`;
    const cacheDir = await tempDir("astra-helper-download-bad-");

    hfEnv.allowRemoteModels = false;
    await expect(downloadHelperModel("vad", cacheDir, { pins })).rejects.toThrow(
      "model downloads are switched off",
    );
    expect(server.requests).toHaveLength(0);

    hfEnv.allowRemoteModels = true;
    await expect(downloadHelperModel("vad", cacheDir, { pins })).rejects.toThrow(/does not match/);
    expect(helperModelOnDisk("vad", cacheDir)).toBe(false);
    expect(existsSync(join(cacheDir, ...spec.repo.split("/"), "onnx", "model.onnx"))).toBe(false);
  });
});

describe("the optional Python voice downloads its own model only with the user's yes", () => {
  /**
   * A stand-in for the voice environment's Python: this Node, running a script that writes
   * down whether it was told to stay offline, then exits (so the voice never becomes ready).
   */
  async function voiceFor(
    dir: string,
    mayDownload: MayDownloadHelper,
  ): Promise<{ voice: FullVoice; started: string; modelCache: string }> {
    const started = join(dir, "started.txt");
    const script = join(dir, "server.mjs");
    await writeFile(
      script,
      'import { writeFileSync } from "node:fs";\n' +
        `writeFileSync(${JSON.stringify(started)}, ` +
        '`${process.env.HF_HUB_OFFLINE ?? "unset"} ${process.env.TRANSFORMERS_OFFLINE ?? "unset"} ${process.env.HF_HOME}`);\n',
    );
    const modelCache = join(dir, "voice-hf");
    const voice = new FullVoice({
      python: process.execPath,
      serverScript: script,
      referenceAudio: join(dir, "reference.wav"),
      referenceText: "reference",
      modelCache,
      idleStopMs: 0,
      mayDownload,
    });
    cleanups.push(() => voice.dispose());
    return { voice, started, modelCache };
  }

  async function putQwenOnDisk(modelCache: string): Promise<void> {
    const snapshot = join(
      modelCache,
      "hub",
      "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base",
      "snapshots",
      "0000000000000000000000000000000000000000",
    );
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(snapshot, "config.json"), "{}");
    await writeFile(join(snapshot, "model.safetensors"), "stand-in weights");
  }

  it("without the model and without the yes, the speech server is not started at all", async () => {
    const { voice, started } = await voiceFor(await tempDir("astra-helper-qwen-off-"), allow());

    expect(voice.modelsMissing()).toEqual(["qwenTts"]);
    await expect(voice.warm()).rejects.toThrow(
      /^The designed voice needs Qwen3-TTS, which is not on this computer\. This needs a one-time download of about 2\.5 GB from Hugging Face\. Allow it in Settings under "Helper models", or run `astra models helpers download qwenTts`\.$/,
    );
    expect(existsSync(started)).toBe(false);
  });

  it("a download of the model that stopped half way does not count as the model being here", async () => {
    const dir = await tempDir("astra-helper-qwen-half-");
    const { voice, started, modelCache } = await voiceFor(dir, allow());
    await putQwenOnDisk(modelCache);
    const blobs = join(modelCache, "hub", "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base", "blobs");
    await mkdir(blobs, { recursive: true });
    await writeFile(join(blobs, "0123abcd.incomplete"), "half a file");

    expect(voice.modelsMissing()).toEqual(["qwenTts"]);
    await expect(voice.warm()).rejects.toThrow(/^The designed voice needs Qwen3-TTS/);
    expect(existsSync(started)).toBe(false);
  });

  it("with a model already downloaded and no yes, the server starts told to stay offline", async () => {
    const dir = await tempDir("astra-helper-qwen-disk-");
    const { voice, started, modelCache } = await voiceFor(dir, allow());
    await putQwenOnDisk(modelCache);

    expect(voice.modelsMissing()).toEqual([]);
    await expect(voice.warm()).rejects.toThrow(/The speech server stopped/);
    expect(await readFile(started, "utf8")).toBe(`1 1 ${modelCache}`);
  });

  it("with the yes, the server starts free to download", async () => {
    // Whatever the machine running this has set is passed on untouched; here, nothing.
    vi.stubEnv("HF_HUB_OFFLINE", undefined);
    vi.stubEnv("TRANSFORMERS_OFFLINE", undefined);
    const dir = await tempDir("astra-helper-qwen-on-");
    const { voice, started, modelCache } = await voiceFor(dir, allow("qwenTts"));

    expect(voice.modelsMissing()).toEqual([]);
    await expect(voice.warm()).rejects.toThrow(/The speech server stopped/);
    expect(await readFile(started, "utf8")).toBe(`unset unset ${modelCache}`);
  });
});
