import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What the user is asked to allow for a helper model must be what its loader reads: the list
 * in `helperModels.ts` decides what a yes downloads, what the size shown adds up, and what
 * counts as "already on this computer". Here each real loader runs against a stand-in for
 * its repository, served from this computer: every file of the pinned commit is on offer,
 * under its real name, with stand-in contents pinned by their own digests. The model library
 * gets as far as opening the weights, which are not a model, and stops there; nothing is
 * loaded. What it asked for on the way is the point.
 */

const standIns = vi.hoisted(() => ({ bodies: {} as Record<string, Buffer> }));

vi.mock("../src/core/hubModelPins.ts", async (importOriginal) => {
  const actual = await importOriginal<{
    HUB_MODEL_PINS: Record<string, { revision: string; files: Record<string, unknown> }>;
  }>();
  /** Contents the model library accepts as far as it reads them before the weights. */
  const bodyOf = (repo: string, file: string): string => {
    if (file === "tokenizer.json") {
      return JSON.stringify({
        version: "1.0",
        truncation: null,
        padding: null,
        added_tokens: [],
        normalizer: null,
        pre_tokenizer: { type: "Whitespace" },
        post_processor: null,
        decoder: null,
        model: { type: "WordLevel", vocab: { "[UNK]": 0, hello: 1 }, unk_token: "[UNK]" },
      });
    }
    if (file === "tokenizer_config.json") return '{"tokenizer_class":"PreTrainedTokenizer"}';
    if (file === "config.json") {
      if (repo.includes("Florence")) {
        return '{"model_type":"florence2","is_encoder_decoder":true,"text_config":{},"vision_config":{}}';
      }
      if (repo.includes("moonshine")) return '{"model_type":"moonshine"}';
      if (repo.includes("whisper")) return '{"model_type":"whisper"}';
      if (repo.includes("Kokoro")) return '{"model_type":"style_text_to_speech_2"}';
      return '{"model_type":"bert"}';
    }
    if (file === "preprocessor_config.json") {
      if (repo.includes("Florence")) {
        return '{"processor_class":"Florence2Processor","image_processor_type":"CLIPImageProcessor"}';
      }
      return repo.includes("whisper")
        ? '{"processor_class":"WhisperProcessor","feature_extractor_type":"WhisperFeatureExtractor"}'
        : '{"processor_class":"MoonshineProcessor","feature_extractor_type":"MoonshineFeatureExtractor"}';
    }
    if (file.endsWith(".json")) return "{}";
    return `stand-in for ${repo}/${file}: not a model`;
  };
  const pins: Record<string, { revision: string; files: Record<string, unknown> }> = {};
  for (const [repo, pin] of Object.entries(actual.HUB_MODEL_PINS)) {
    const files: Record<string, unknown> = {};
    for (const file of Object.keys(pin.files)) {
      const body = Buffer.from(bodyOf(repo, file));
      standIns.bodies[`/${repo}/resolve/${pin.revision}/${file}`] = body;
      files[file] = {
        size: body.length,
        gitBlobSha1: createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex"),
      };
    }
    pins[repo] = { revision: pin.revision, files };
  }
  return { ...actual, HUB_MODEL_PINS: pins };
});

import { LocalEmbedder } from "../src/core/embedder.ts";
import {
  HELPER_MODELS,
  helperModelOnDisk,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../src/core/helperModels.ts";
import { HUB_MODEL_PINS } from "../src/core/hubModelPins.ts";
import { Sight } from "../src/core/sight.ts";
import { ClipTranscriber } from "../src/core/transcriber.ts";
import { LightVoice } from "../src/core/voice/lightVoice.ts";
import { Listener } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { serveFiles, type ServedFiles } from "./helpers/pinnedFiles.ts";

const realAllowRemoteModels = hfEnv.allowRemoteModels;
const realRemoteHost = hfEnv.remoteHost;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

/** The files of this model's repository that were asked of the server, in order of name. */
function asked(server: ServedFiles, key: HelperModelKey): string[] {
  const spec = HELPER_MODELS[key];
  const prefix = `/${spec.repo}/resolve/${HUB_MODEL_PINS[spec.repo]?.revision ?? ""}/`;
  return [
    ...new Set(
      server.requests
        .map((request) => request.path)
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length)),
    ),
  ].sort();
}

const allow =
  (...keys: HelperModelKey[]): MayDownloadHelper =>
  (key) =>
    keys.includes(key);

interface Loader {
  what: string;
  key: HelperModelKey;
  use(cacheDir: string, mayDownload: MayDownloadHelper): Promise<unknown>;
}

const LOADERS: Loader[] = [
  {
    what: "finding notes by meaning (multilingual-e5-small)",
    key: "recall",
    use: (cacheDir, mayDownload) =>
      new LocalEmbedder(cacheDir, { mayDownload: () => mayDownload("recall") }).embed(
        ["hello"],
        "query",
      ),
  },
  {
    what: "describing a picture (Florence-2)",
    key: "florence2",
    use: async (cacheDir, mayDownload) => {
      const picture = join(cacheDir, "picture.png");
      await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .png()
        .toFile(picture);
      const sight = new Sight(cacheDir, join(cacheDir, "work"), { mayDownload });
      (sight as unknown as { ocr: unknown }).ocr = {
        recognize: () => Promise.resolve({ boxes: [], text: "", engine: "tesseract", ms: 0 }),
        rest: () => Promise.resolve(),
      };
      cleanups.push(() => sight.rest());
      const seen = await sight.read(picture);
      // A look hides why the picture went undescribed; here it must not be for want of a yes.
      if (seen.descriptionNeedsDownload) throw new Error("asked for a download");
    },
  },
  {
    what: "telling when someone speaks (Silero VAD)",
    key: "vad",
    // Her ears load the detector first; with stand-in weights the load ends there.
    use: (cacheDir, mayDownload) =>
      new Listener({
        cacheDir,
        language: null,
        mayDownload: (key) => key === "moonshine" || mayDownload(key),
        onState: () => undefined,
        onSpeechStart: () => undefined,
        onUtterance: () => undefined,
        onError: () => undefined,
      }).warm(),
  },
  {
    what: "turning a recorded clip into words (Whisper)",
    key: "whisper",
    use: (cacheDir, mayDownload) =>
      new ClipTranscriber(cacheDir, { mayDownload }).transcribe(new Float32Array(16_000)),
  },
  {
    what: "her built-in voice (Kokoro, streaming)",
    key: "kokoro",
    use: (cacheDir, mayDownload) =>
      new OnnxVoice({ cacheDir, voice: "af_heart", speed: 1, mayDownload }).warm(),
  },
  {
    what: "her built-in voice (Kokoro, sentence at a time)",
    key: "kokoro",
    use: (cacheDir, mayDownload) =>
      new LightVoice({ cacheDir, voice: "af_heart", speed: 1, mayDownload }).synthesize("Hello."),
  },
];

const HUB_REFUSAL =
  /is not on this computer|has not been allowed|does not match|has not been downloaded|one-time download/;

describe("the files a helper model's yes covers are the files its loader reads", () => {
  for (const loader of LOADERS) {
    it(`${loader.what}: once allowed it downloads exactly the listed files, and with them here it loads without the yes and asks for nothing`, async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const server = await serveFiles(cleanups, standIns.bodies);
      hfEnv.remoteHost = `${server.base}/`;
      hfEnv.allowRemoteModels = true;
      const cacheDir = await tempDir("astra-helper-files-");
      const listed = [...(HELPER_MODELS[loader.key].files ?? [])].sort();

      // Allowed, nothing here yet: every listed file is fetched, and no other file of the
      // repository, though all of them are on offer.
      const first = await loader.use(cacheDir, allow(loader.key)).then(
        () => null,
        (error: unknown) => error as Error,
      );
      await vi.waitFor(() => expect(asked(server, loader.key)).toEqual(listed), {
        timeout: 10_000,
      });
      expect(first?.message ?? "").not.toMatch(HUB_REFUSAL);
      // It got as far as opening the weights (a look keeps that failure to itself).
      if (loader.key !== "florence2") expect(first?.message).toMatch(/protobuf parsing failed/);
      await vi.waitFor(() => expect(helperModelOnDisk(loader.key, cacheDir)).toBe(true));

      // Now on this computer, and no yes: the same load reads them from disk. It gets as far
      // as it did before (the weights are stand-ins) and asks the network for nothing.
      const requestsBefore = server.requests.length;
      const second = await loader.use(cacheDir, allow()).then(
        () => null,
        (error: unknown) => error as Error,
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(second?.message ?? "").not.toMatch(HUB_REFUSAL);
      expect(second?.message).toBe(first?.message);
      expect(server.requests).toHaveLength(requestsBefore);
      expect(asked(server, loader.key)).toEqual(listed);
    }, 60_000);
  }
});
