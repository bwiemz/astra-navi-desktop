import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AutoConfig, env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEmbedder } from "../src/core/embedder.ts";
import { HUB_MODEL_PINS, type HubPinnedRepo } from "../src/core/hubModelPins.ts";
import { isWellFormedPin } from "../src/core/pinnedDigest.ts";
import { Sight } from "../src/core/sight.ts";
import { ClipTranscriber } from "../src/core/transcriber.ts";
import { loadFromVerifiedHub, type TransformersEnvLike } from "../src/core/verifiedHub.ts";
import { LightVoice } from "../src/core/voice/lightVoice.ts";
import { ENGLISH_STT_MODEL, Listener, MULTILINGUAL_STT_MODEL } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import {
  gitBlobSha1Hex,
  runCleanups,
  serveFiles,
  tempDirFor,
  type Cleanups,
} from "./helpers/pinnedFiles.ts";

/**
 * The speech, voice, embedding and picture models run through transformers.js, which reads
 * each file through the verified cache (`verifiedHub.ts`): pinned files only, downloaded from
 * the pinned commit and handed over only once they match their digest. The real
 * transformers.js loads a model config here from a server on 127.0.0.1; nothing reaches
 * Hugging Face.
 */

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;

const cleanups: Cleanups = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await runCleanups(cleanups);
});
const tempDir = (prefix: string) => tempDirFor(cleanups, prefix);

const REPO = "test-org/pinned-model";
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const config = Buffer.from(JSON.stringify({ model_type: "bert", hidden_size: 8 }));
const pins: Record<string, HubPinnedRepo> = {
  [REPO]: {
    revision: REVISION,
    files: { "config.json": { size: config.length, gitBlobSha1: gitBlobSha1Hex(config) } },
  },
};
const remotePath = `/${REPO}/resolve/${REVISION}/config.json`;

/** Points transformers.js at the loopback server for one test and puts it back after. */
function useHost(base: string, downloads: boolean): void {
  const before = { host: hfEnv.remoteHost, remote: hfEnv.allowRemoteModels };
  hfEnv.remoteHost = `${base}/`;
  hfEnv.allowRemoteModels = downloads;
  cleanups.push(async () => {
    hfEnv.remoteHost = before.host;
    hfEnv.allowRemoteModels = before.remote;
  });
}

const loadConfig = (cacheDir: string, withPins = pins) =>
  loadFromVerifiedHub(hfEnv, { repos: [REPO], cacheDir, pins: withPins }, () =>
    AutoConfig.from_pretrained(REPO),
  );

describe("transformers.js models load only pinned files that match their digest", () => {
  it("pins every file of the speech, voice, embedding and picture models to a commit and a digest", () => {
    expect(Object.keys(HUB_MODEL_PINS).sort()).toEqual(
      [
        "Xenova/multilingual-e5-small",
        "onnx-community/Florence-2-base-ft",
        "onnx-community/Kokoro-82M-v1.0-ONNX",
        "onnx-community/silero-vad",
        ENGLISH_STT_MODEL,
        MULTILINGUAL_STT_MODEL,
      ].sort(),
    );
    for (const [repo, pin] of Object.entries(HUB_MODEL_PINS)) {
      expect(pin.revision, repo).toMatch(HEX40);
      expect(Object.keys(pin.files).length, repo).toBeGreaterThan(0);
      for (const [file, digest] of Object.entries(pin.files)) {
        expect(isWellFormedPin(digest), `${repo}/${file}`).toBe(true);
        expect(digest.size).toBeGreaterThan(0);
        // Model weights are LFS files, which have a published SHA-256.
        if (file.endsWith(".onnx")) expect(digest.sha256, `${repo}/${file}`).toMatch(HEX64);
      }
    }
  });

  it("downloads a model file from the pinned commit and hands it to transformers.js only after it matches its pin", async () => {
    const server = await serveFiles(cleanups, { [remotePath]: config });
    const cacheDir = await tempDir("astra-pin-hub-ok-");
    useHost(server.base, true);
    // transformers.js would send this token on its own downloads; the pinned path sends none.
    vi.stubEnv("HF_TOKEN", "hf_not_a_real_token");

    const loaded = await loadConfig(cacheDir);

    expect((loaded as unknown as { hidden_size: number }).hidden_size).toBe(8);
    expect(server.requests.map((r) => r.path)).toEqual([remotePath]);
    expect(server.credentials).toEqual([]);
    expect((await readFile(join(cacheDir, REPO, "config.json"))).equals(config)).toBe(true);
    // transformers.js is never told it may fetch on its own, even after the load; the switch
    // still allows the verified cache's downloads, so a later load fetches its pinned file.
    expect(hfEnv.allowRemoteModels).toBe(false);
    const laterDir = await tempDir("astra-pin-hub-later-");
    await loadConfig(laterDir);
    expect(server.requests.map((r) => r.path)).toEqual([remotePath, remotePath]);
  });

  it("deletes a model file download that does not match its pin and fails the load with the reason", async () => {
    const tampered = Buffer.from('{"model_type":"tampered"}');
    const server = await serveFiles(cleanups, { [remotePath]: tampered });
    const cacheDir = await tempDir("astra-pin-hub-bad-");
    useHost(server.base, true);

    await expect(loadConfig(cacheDir)).rejects.toThrow(
      `The download of ${REPO}/config.json does not match the git blob SHA-1 ` +
        `${gitBlobSha1Hex(config)} its publisher lists`,
    );
    expect(existsSync(join(cacheDir, REPO, "config.json"))).toBe(false);
    expect(await readdir(join(cacheDir, REPO))).toEqual([]);
  });

  it("replaces a cached model file that does not match its pin with the pinned one", async () => {
    const server = await serveFiles(cleanups, { [remotePath]: config });
    const cacheDir = await tempDir("astra-pin-hub-stale-");
    await mkdir(join(cacheDir, REPO), { recursive: true });
    // As left by a download from `main` before files were pinned.
    await writeFile(join(cacheDir, REPO, "config.json"), '{"model_type":"bert","hidden_size":1}');
    useHost(server.base, true);

    const loaded = await loadConfig(cacheDir);

    expect((loaded as unknown as { hidden_size: number }).hidden_size).toBe(8);
    expect((await readFile(join(cacheDir, REPO, "config.json"))).equals(config)).toBe(true);
  });

  it("never fetches a file the pins do not list, nor anything while model downloads are switched off", async () => {
    const server = await serveFiles(cleanups, { [remotePath]: config });
    const cacheDir = await tempDir("astra-pin-hub-none-");
    useHost(server.base, true);

    const otherFile: Record<string, HubPinnedRepo> = {
      [REPO]: {
        revision: REVISION,
        files: { "tokenizer.json": { size: config.length, gitBlobSha1: gitBlobSha1Hex(config) } },
      },
    };
    await expect(loadConfig(cacheDir, otherFile)).rejects.toThrow(
      `${REPO}/config.json is not a file of the pinned commit ${REVISION}.`,
    );

    hfEnv.allowRemoteModels = false;
    await expect(loadConfig(cacheDir)).rejects.toThrow(
      `${REPO}/config.json has not been downloaded, and model downloads are switched off.`,
    );
    expect(hfEnv.allowRemoteModels).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it("reads a matching copy on disk of a model the user has not allowed, and fetches nothing for it", async () => {
    const server = await serveFiles(cleanups, { [remotePath]: config });
    const cacheDir = await tempDir("astra-pin-hub-not-allowed-");
    useHost(server.base, true);
    const notAllowed = () =>
      loadFromVerifiedHub(hfEnv, { repos: [REPO], cacheDir, pins, mayDownload: false }, () =>
        AutoConfig.from_pretrained(REPO),
      );

    // Not here: refused, not fetched, though downloads in general are on.
    await expect(notAllowed()).rejects.toThrow(
      `${REPO}/config.json is not on this computer, and downloading ${REPO} has not been allowed.`,
    );
    // Here but altered: not fetched again either.
    await mkdir(join(cacheDir, REPO), { recursive: true });
    await writeFile(join(cacheDir, REPO, "config.json"), '{"model_type":"bert","hidden_size":1}');
    await expect(notAllowed()).rejects.toThrow(
      `${REPO}/config.json on this computer does not match its pinned digest, and downloading ` +
        `${REPO} has not been allowed.`,
    );
    expect(server.requests).toHaveLength(0);
    // It cannot be replaced, so it is left as it is: never loaded, and not ours to delete.
    expect(await readFile(join(cacheDir, REPO, "config.json"), "utf8")).toBe(
      '{"model_type":"bert","hidden_size":1}',
    );

    // Here and matching its pin: read, still without a request.
    await writeFile(join(cacheDir, REPO, "config.json"), config);
    const loaded = await notAllowed();
    expect((loaded as unknown as { hidden_size: number }).hidden_size).toBe(8);
    expect(server.requests).toHaveLength(0);

    // Allowed later: the same cache fetches it.
    await writeFile(join(cacheDir, REPO, "config.json"), '{"model_type":"bert","hidden_size":1}');
    await loadConfig(cacheDir);
    expect(server.requests.map((r) => r.path)).toEqual([remotePath]);
  });

  it("lets no file request still under way when a load fails fetch its file itself, unpinned", async () => {
    // Two files are asked for together, as Sight asks for its model, processor and tokenizer.
    // The first is not pinned and fails the load at once; the second's pinned download is held
    // until then, and what comes back does not match its pin. transformers.js, finding no file
    // in the cache, would fetch it from `main` itself if downloads looked switched on by then.
    const other = "test-org/pinned-other";
    const otherPinned = `/${other}/resolve/${REVISION}/config.json`;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let otherAnswered = (): void => undefined;
    const answered = new Promise<void>((resolve) => {
      otherAnswered = resolve;
    });
    const paths: string[] = [];
    const server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      paths.push(path);
      if (path === otherPinned) {
        void held.then(() => {
          res.on("finish", otherAnswered);
          res.writeHead(200).end('{"model_type":"tampered"}');
        });
        return;
      }
      if (path.includes("/resolve/main/")) {
        res.writeHead(200, { "content-type": "application/json" }).end(config);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    useHost(`http://127.0.0.1:${port}`, true);
    const cacheDir = await tempDir("astra-pin-hub-straggler-");
    const twoRepos: Record<string, HubPinnedRepo> = {
      [REPO]: {
        revision: REVISION,
        files: { "tokenizer.json": { size: config.length, gitBlobSha1: gitBlobSha1Hex(config) } },
      },
      [other]: pins[REPO] as HubPinnedRepo,
    };

    const load = loadFromVerifiedHub(
      hfEnv,
      { repos: [REPO, other], cacheDir, pins: twoRepos },
      () => Promise.all([AutoConfig.from_pretrained(REPO), AutoConfig.from_pretrained(other)]),
    );
    await expect(load).rejects.toThrow(`${REPO}/config.json is not a file of the pinned commit`);
    release();
    await answered;
    // The second request's own failure comes after the load ended; give it time to finish.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(paths).toContain(otherPinned);
    expect(paths.filter((path) => path.includes("/resolve/main/"))).toEqual([]);
  });

  it("says why its own load failed, not what a request left over from another model's load ran into", async () => {
    // One cache serves every model. A load that fails can leave a file request behind, and
    // that request can fail while the next model is loading; the next load's own reason is
    // the one to give.
    const env: TransformersEnvLike = {
      cacheDir: null,
      useFSCache: true,
      useBrowserCache: false,
      useCustomCache: false,
      customCache: null,
      allowRemoteModels: true,
      allowLocalModels: true,
      localModelPath: "",
      remoteHost: "http://127.0.0.1:9/",
      remotePathTemplate: "",
    };
    const first = "test-org/first-model";
    const second = "test-org/second-model";
    const bothPinned: Record<string, HubPinnedRepo> = {
      [first]: pins[REPO] as HubPinnedRepo,
      [second]: pins[REPO] as HubPinnedRepo,
    };
    const cacheDir = await tempDir("astra-pin-hub-two-loads-");
    const fetched: string[] = [];
    const noNetwork: typeof fetch = (input) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("test: no network"));
    };
    /** Asks the cache for a repository's config as transformers.js does, and fails as it does. */
    const ask = async (repo: string): Promise<void> => {
      const cache = env.customCache as { match(key: string): Promise<Response | undefined> };
      const found = await cache.match(`${env.remoteHost}${repo}/resolve/${REVISION}/config.json`);
      if (!found) throw new Error("file was not found locally");
    };

    // The first model may not be downloaded and is not on this computer.
    await expect(
      loadFromVerifiedHub(
        env,
        { repos: [first], cacheDir, pins: bothPinned, mayDownload: false, fetchImpl: noNetwork },
        () => ask(first),
      ),
    ).rejects.toThrow(`downloading ${first} has not been allowed`);

    // The second may be, and its download fails. A request left over from the first load
    // is refused while the second is under way.
    const secondLoad = loadFromVerifiedHub(
      env,
      { repos: [second], cacheDir, pins: bothPinned, mayDownload: true, fetchImpl: noNetwork },
      async () => {
        await ask(first).catch(() => undefined);
        await ask(second);
      },
    );
    await expect(secondLoad).rejects.toThrow("test: no network");
    expect(fetched).toEqual([`http://127.0.0.1:9/${second}/resolve/${REVISION}/config.json`]);
  });

  it("routes the embedding, speech, voice and picture model loaders through the pinned files", async () => {
    // Downloads are switched off for tests (tests/setup.ts), and each cache folder is empty, so
    // every loader stops at its first file with the verified cache's own message.
    expect(hfEnv.allowRemoteModels).toBe(false);
    const offline = (repo: string) =>
      new RegExp(
        `^${repo.replaceAll(".", "\\.")}/\\S+ has not been downloaded, ` +
          "and model downloads are switched off\\.$",
      );

    // Each model is asked for only once the user allowed it (recallModelConsent.test.ts,
    // helperModelConsent.test.ts); allowed here, so every load goes on to the verified cache.
    const mayDownload = (): boolean => true;
    const embedDir = await tempDir("astra-pin-embed-");
    const embedder = new LocalEmbedder(embedDir, { mayDownload });
    await expect(embedder.embed(["hello"], "query")).rejects.toThrow(
      offline("Xenova/multilingual-e5-small"),
    );

    const sttDir = await tempDir("astra-pin-stt-");
    await expect(
      new ClipTranscriber(sttDir, { mayDownload }).transcribe(new Float32Array(1600)),
    ).rejects.toThrow(offline(MULTILINGUAL_STT_MODEL));

    const listenDir = await tempDir("astra-pin-listen-");
    const listener = new Listener({
      cacheDir: listenDir,
      language: null,
      mayDownload,
      onState: () => undefined,
      onSpeechStart: () => undefined,
    } as unknown as ConstructorParameters<typeof Listener>[0]);
    await expect(listener.warm()).rejects.toThrow(offline("onnx-community/silero-vad"));

    const voiceDir = await tempDir("astra-pin-voice-");
    const light = new LightVoice({
      cacheDir: voiceDir,
      voice: "af_heart",
      speed: 1,
      mayDownload,
    });
    await expect(light.warm()).rejects.toThrow(offline("onnx-community/Kokoro-82M-v1.0-ONNX"));
    const onnxDir = await tempDir("astra-pin-onnx-");
    const onnx = new OnnxVoice({ cacheDir: onnxDir, voice: "af_heart", speed: 1, mayDownload });
    await expect(onnx.warm()).rejects.toThrow(offline("onnx-community/Kokoro-82M-v1.0-ONNX"));

    const sightDir = await tempDir("astra-pin-sight-");
    const sight = new Sight(sightDir, sightDir, { mayDownload });
    await expect((sight as unknown as { load(): Promise<unknown> }).load()).rejects.toThrow(
      offline("onnx-community/Florence-2-base-ft"),
    );
  });
});
