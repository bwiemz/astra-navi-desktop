import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalEngine, type ModelDownloadState } from "../src/core/engine.ts";
import { failureWords } from "../src/core/failureWords.ts";
import type * as models from "../src/core/models.ts";
import {
  BRAIN_MODELS,
  type BrainChoice,
  type BrainModel,
  type ResolvedModel,
} from "../src/core/models.ts";
import { verifiedMarkerPath } from "../src/core/pinnedDigest.ts";

/**
 * The brain's own download and load path, end to end: `LocalEngine` resolves the model,
 * downloads it with `downloadModelResumable` (resuming a `.part`), and checks it against
 * its pinned SHA-256 before llama.cpp is given it. The catalog entry is the real small
 * brain's, with its address pointed at a server on 127.0.0.1 serving known bytes and its
 * digest set to theirs; llama.cpp is replaced by a recorder that stops before loading.
 */

const stub = vi.hoisted(() => ({
  model: null as null | { url: string; sha256: string; sizeBytes: number },
  loadModelCalls: 0,
}));

vi.mock("node-llama-cpp", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getLlama: async () => ({
      gpu: false,
      loadModel: async () => {
        stub.loadModelCalls += 1;
        throw new Error("test: stopped before llama.cpp loads the model");
      },
    }),
  };
});

vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof models>();
  return {
    ...actual,
    resolveBrain: (choice: string, modelsDir: string, vram: number | null): ResolvedModel => {
      const real = actual.resolveBrain("small", modelsDir, vram);
      if (choice !== "small" || !stub.model || !real.download) {
        return actual.resolveBrain(choice as never, modelsDir, vram);
      }
      const download: BrainModel = { ...real.download, ...stub.model };
      return { ...real, download };
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  stub.model = null;
  stub.loadModelCalls = 0;
});

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** With `stallAt`, the first request gets that many bytes and then nothing more. */
async function serveModel(
  payload: Buffer,
  stallAt?: number,
): Promise<{ url: string; ranges: (string | null)[] }> {
  const ranges: (string | null)[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const range = req.headers.range ?? null;
    ranges.push(range);
    const start = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
    if (start >= payload.length) {
      res.writeHead(416).end();
      return;
    }
    if (stallAt !== undefined && ranges.length === 1) {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.write(payload.subarray(0, stallAt));
      return;
    }
    res.writeHead(start > 0 ? 206 : 200, {
      "content-length": String(payload.length - start),
      ...(start > 0
        ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` }
        : {}),
    });
    res.end(payload.subarray(start));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/${BRAIN_MODELS.small.fileName}`, ranges };
}

async function makeEngine(
  choice: BrainChoice = "small",
): Promise<{ engine: LocalEngine; modelPath: string }> {
  const modelsDir = await mkdtemp(join(tmpdir(), "astra-pinned-brain-"));
  cleanups.push(() => rm(modelsDir, { recursive: true, force: true }));
  const engine = new LocalEngine({
    modelsDir,
    choice,
    contextSize: 2048,
    idleUnloadMs: 0,
    onStatus: () => undefined,
  });
  cleanups.push(() => engine.dispose());
  return { engine, modelPath: join(modelsDir, BRAIN_MODELS.small.fileName) };
}

const settled = (engine: LocalEngine): Promise<ModelDownloadState> =>
  engine.brainDownloads.whenEnded();

interface EngineInternals {
  nativeLocalSession(systemPrompt: string): Promise<unknown>;
}

describe("the brain download checks its pinned SHA-256 on the engine's own path", () => {
  it("resumes the brain's .part download and marks it ready only once the whole file matches its pinned SHA-256", async () => {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload);
    stub.model = { url: server.url, sha256: sha256(payload), sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine();
    await writeFile(`${modelPath}.part`, payload.subarray(0, 100_000));

    await engine.startBackgroundDownload("small");
    const state = await settled(engine);

    expect(state).toMatchObject({ state: "ready", error: null });
    expect(server.ranges).toEqual(["bytes=100000-"]);
    expect((await readFile(modelPath)).equals(payload)).toBe(true);
    expect(existsSync(verifiedMarkerPath(modelPath))).toBe(true);
  });

  it("pauses the brain download keeping its .part, and Resume finishes it with a Range request before checking its pinned SHA-256", async () => {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload, 100_000);
    stub.model = { url: server.url, sha256: sha256(payload), sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine();

    await engine.startBackgroundDownload("small");
    const running = settled(engine);
    const deadline = Date.now() + 5000;
    while ((await stat(`${modelPath}.part`).catch(() => null))?.size !== 100_000) {
      if (Date.now() > deadline) throw new Error("the first 100000 bytes never reached .part");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(engine.pauseDownload().state).toBe("paused");
    expect((await running).state).toBe("paused");
    expect((await stat(`${modelPath}.part`)).size).toBe(100_000);
    expect(existsSync(modelPath)).toBe(false);

    await engine.resumeDownload();
    const state = await settled(engine);

    expect(state).toMatchObject({ state: "ready", error: null });
    expect(server.ranges).toEqual([null, "bytes=100000-"]);
    expect((await readFile(modelPath)).equals(payload)).toBe(true);
    expect(existsSync(verifiedMarkerPath(modelPath))).toBe(true);
  });

  it("deletes a resumed brain download that does not match its pinned SHA-256 and reports why", async () => {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload);
    const pin = sha256(payload);
    stub.model = { url: server.url, sha256: pin, sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine();
    await writeFile(`${modelPath}.part`, randomBytes(100_000));

    await engine.startBackgroundDownload("small");
    const state = await settled(engine);

    expect(state.state).toBe("error");
    expect(state.error).toBe(
      `The download of ${BRAIN_MODELS.small.fileName} does not match the SHA-256 ${pin} its publisher lists (got ${state.error?.match(/got ([a-f0-9]{64})/)?.[1]}). The file was removed; download it again.`,
    );
    expect(existsSync(modelPath)).toBe(false);
    expect(existsSync(`${modelPath}.part`)).toBe(false);
  });

  it("removes a brain file on disk that does not match its pinned SHA-256 before llama.cpp loads it", async () => {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload);
    stub.model = { url: server.url, sha256: sha256(payload), sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine();
    // Full size, so it counts as downloaded: one fetched before digests were pinned, or swapped.
    await writeFile(modelPath, randomBytes(payload.length));

    await expect((engine as unknown as EngineInternals).nativeLocalSession("sys")).rejects.toThrow(
      /does not match the SHA-256 [a-f0-9]{64} its publisher lists .*The file was removed; download it again\.$/,
    );
    expect(stub.loadModelCalls).toBe(0);
    expect(existsSync(modelPath)).toBe(false);
    expect(server.ranges).toEqual([]);
  });

  it("hands llama.cpp a brain file on disk only after it matches its pinned SHA-256", async () => {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload);
    stub.model = { url: server.url, sha256: sha256(payload), sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine();
    await writeFile(modelPath, payload);

    await expect((engine as unknown as EngineInternals).nativeLocalSession("sys")).rejects.toThrow(
      "test: stopped before llama.cpp loads the model",
    );
    expect(stub.loadModelCalls).toBeGreaterThan(0);
    expect(existsSync(verifiedMarkerPath(modelPath))).toBe(true);
    expect(server.ranges).toEqual([]);
  });
});

describe("what stops the download of a brain, and what does not", () => {
  const FIRST = 100_000;

  /** A download of which the first bytes are on the disk; the rest comes when it is asked again. */
  async function begun(choice?: BrainChoice): Promise<{
    engine: LocalEngine;
    modelPath: string;
    ranges: (string | null)[];
  }> {
    const payload = randomBytes(256 * 1024);
    const server = await serveModel(payload, FIRST);
    stub.model = { url: server.url, sha256: sha256(payload), sizeBytes: payload.length };
    const { engine, modelPath } = await makeEngine(choice);
    await engine.startBackgroundDownload("small");
    await vi.waitFor(async () => {
      expect((await stat(`${modelPath}.part`)).size).toBe(FIRST);
    });
    return { engine, modelPath, ranges: server.ranges };
  }

  /** A brain of his own, which is on this PC. */
  async function ownBrain(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-own-brain-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "own.gguf");
    await writeFile(path, "a brain of his own");
    return path;
  }

  it("goes on when the model is let go, and when the same brain is chosen", async () => {
    const own = await ownBrain();
    const { engine, ranges } = await begun(own);
    // As a new language does it, or a game that wants the memory.
    await engine.unload();
    expect(engine.downloadState()).toMatchObject({ state: "downloading", error: null });
    await engine.setChoice("small");
    expect(engine.downloadState()).toMatchObject({ state: "downloading", error: null });
    expect(ranges).toEqual([null]);
  });

  it("comes on when a brain that is here is chosen meanwhile, and leaves her with that one", async () => {
    const { engine, ranges } = await begun();
    const own = await ownBrain();
    await engine.setChoice(own);
    expect(engine.downloadState()).toMatchObject({ state: "downloading", tier: "small", uses: own });

    engine.pauseDownload();
    await engine.resumeDownload();
    expect(await settled(engine)).toMatchObject({ state: "ready", uses: own });
    expect(ranges).toEqual([null, `bytes=${FIRST}-`]);
  });

  it("stays paused when Pause was pressed last, also right after Go on", async () => {
    const { engine, ranges } = await begun();
    engine.pauseDownload();
    const goingOn = engine.resumeDownload();
    engine.pauseDownload();
    await goingOn;
    expect((await settled(engine)).state).toBe("paused");
    expect(ranges).toEqual([null]);
  });

  it("is given up when Cancel was pressed last, and Go on brings nothing back", async () => {
    const { engine, modelPath, ranges } = await begun();
    engine.pauseDownload();
    const goingOn = engine.resumeDownload();
    expect((await engine.cancelDownload()).state).toBe("idle");
    await goingOn;
    expect((await engine.resumeDownload()).state).toBe("idle");
    expect((await settled(engine)).state).toBe("idle");
    expect(ranges).toEqual([null]);
    // What is here is kept for when he wants it after all.
    expect((await stat(`${modelPath}.part`)).size).toBe(FIRST);
    await engine.startBackgroundDownload("small");
    expect((await settled(engine)).state).toBe("ready");
    expect(ranges).toEqual([null, `bytes=${FIRST}-`]);
  });

  it("is one download however often Go on is pressed", async () => {
    const { engine, ranges } = await begun();
    engine.pauseDownload();
    await Promise.all([engine.resumeDownload(), engine.resumeDownload()]);
    expect((await settled(engine)).state).toBe("ready");
    expect(ranges).toEqual([null, `bytes=${FIRST}-`]);
  });

  it("does not keep a brain that is here waiting", async () => {
    const { engine } = await begun(await ownBrain());
    await expect((engine as unknown as EngineInternals).nativeLocalSession("sys")).rejects.toThrow(
      "test: stopped before llama.cpp loads the model",
    );
    expect(engine.downloadState().state).toBe("downloading");
  });

  it.each(["runs", "is paused", "was given up"] as const)(
    "answers a message at once, and fetches nothing for it, while the download %s",
    async (how) => {
      const { engine, ranges } = await begun();
      if (how === "is paused") engine.pauseDownload();
      if (how === "was given up") await engine.cancelDownload();
      const { state } = engine.downloadState();
      const error = await (engine as unknown as EngineInternals).nativeLocalSession("sys").then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(failureWords(error)).toMatchObject(
        {
          runs: { sentence: "Her brain is still on its way: 38 % is here.", button: "Try again" },
          "is paused": {
            sentence: "Her brain is not all here yet: its download is paused at 38 %.",
            button: "Go on with the download",
          },
          "was given up": { button: "Choose a brain" },
        }[how],
      );
      expect(engine.downloadState().state).toBe(state);
      expect(ranges).toEqual([null]);
      expect(stub.loadModelCalls).toBe(0);
    },
  );
});
