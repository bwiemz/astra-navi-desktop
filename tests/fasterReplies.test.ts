import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStandaloneCustomBrainDispatcher } from "../src/cli/customModels.ts";
import { ConfigStore, type Config } from "../src/core/config.ts";
import {
  describeFasterReplies,
  draftForBrain,
  draftLeftBy,
  serverKnowsDraft,
  type FasterRepliesFacts,
} from "../src/core/fasterReplies.ts";
import {
  ManagedLlamaServerBackend,
  probeLlamaServerCapabilities,
  type ManagedLlamaServerConfig,
} from "../src/core/llamaServerBackend.ts";
import type { downloadModelResumable, ResumableDownloadOptions } from "../src/core/modelBundle.ts";
import { BRAIN_MODELS, PINNED_SPECULATIVE_DRAFT_ASSETS } from "../src/core/models.ts";
import { recordPinVerified, verifiedMarkerPath } from "../src/core/pinnedDigest.ts";
import {
  createFasterReplies,
  type FasterRepliesController,
  type FasterRepliesDeps,
} from "../src/daemon/handlers/fasterReplies.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * "Faster replies": the small model that writes ahead for her brain is offered only where it can
 * work, fetched only after a yes that names it, and removed with its brain. The model files are
 * empty ones of the pinned size, and nothing here reaches the network.
 */

const GIB = 1024 ** 3;

function pinned(id: string): (typeof PINNED_SPECULATIVE_DRAFT_ASSETS)[number] {
  const asset = PINNED_SPECULATIVE_DRAFT_ASSETS.find((entry) => entry.id === id);
  if (!asset) throw new Error(`no draft ${id}`);
  return asset;
}
const DRAFT = pinned("dflash-qwen3.5-9b");
const SMALL_DRAFT = pinned("dflash-qwen3.5-4b");

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-faster-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function sized(path: string, bytes: number): Promise<void> {
  await writeFile(path, "");
  await truncate(path, bytes);
}

const FACTS: FasterRepliesFacts = {
  server: "own-server",
  draft: DRAFT,
  draftOnDisk: false,
  neededVramGb: 12,
  fitsCard: true,
  totalVramBytes: 16 * GIB,
  folderAllowed: true,
  serverKnowsDraft: true,
  choice: "auto",
  running: null,
  unused: null,
  download: null,
  handsOff: false,
  offline: false,
  disk: { availableBytes: 50e9, requiredBytes: DRAFT.sizeBytes * 1.1 },
};

describe("what Settings says about it", () => {
  const say = (facts: Partial<FasterRepliesFacts>): ReturnType<typeof describeFasterReplies> =>
    describeFasterReplies({ ...FACTS, ...facts });

  it("offers it with its size and says that nothing is fetched yet", () => {
    const offered = say({});
    expect(offered).toMatchObject({ state: "offered", id: DRAFT.id, sizeMb: 766, blocked: null });
    expect(offered.detail).toContain("about 766 MB from Hugging Face");
    expect(offered.detail).toContain("Nothing is fetched until you say yes.");
  });

  it("says why it is off, and offers nothing then", () => {
    const reasons: [Partial<FasterRepliesFacts>, RegExp][] = [
      [{ server: "no-program" }, /llama-server program/],
      [{ server: "built-in-engine" }, /built-in engine/],
      [{ server: "other-provider" }, /another server/],
      [{ server: "unnamed-brain" }, /pick by name/],
      [{ server: "no-brain-file" }, /not downloaded yet/],
      [{ server: "stand-in" }, /stands in/],
      [{ draft: null }, /no helper model for this brain/],
      [{ serverKnowsDraft: false }, /too old/],
      [{ serverKnowsDraft: null }, /did not answer when it was asked.*Look here again in a minute/],
      [{ choice: "off" }, /settings file/],
      [{ folderAllowed: false }, /a folder that is a link/],
      [{ folderAllowed: false, draftOnDisk: true }, /a folder that is a link/],
      [{ unused: "damaged", draftOnDisk: true }, /damaged.*Remove it, then download it again/],
      [{ unused: "no-help", draftOnDisk: true }, /too few of the words.*app is restarted/],
      [{ unused: "no-help" }, /too few of the words/],
      [{ fitsCard: false, totalVramBytes: 8 * GIB }, /at least 12 GB.*This one has 8 GB/],
      [{ fitsCard: false, totalVramBytes: null }, /none was found/],
    ];
    for (const [facts, reason] of reasons) {
      const view = say(facts);
      expect(view.state).toBe("off");
      expect(view.detail).toMatch(reason);
    }
  });

  it("keeps the offer but not the button while something else stands in the way", () => {
    expect(say({ handsOff: true })).toMatchObject({ state: "offered" });
    expect(say({ handsOff: true }).blocked).toMatch(/Hands-Off/);
    expect(say({ offline: true }).blocked).toMatch(/offline/);
    expect(say({ disk: { availableBytes: 3e8, requiredBytes: 8.4e8 } }).blocked).toMatch(
      /too little free disk space.*840 MB.*300 MB/,
    );
  });

  it("tells a helper in use from one that is only here", () => {
    const here = { draftOnDisk: true };
    const inUse = { specType: "draft-dflash", draftPath: `/m/${DRAFT.fileName}` };
    expect(say({ ...here, running: inUse }).state).toBe("on");
    expect(say({ ...here, running: { specType: "ngram-mod", draftPath: null } })).toMatchObject({
      state: "ready",
      detail: expect.stringMatching(/not in use/) as string,
    });
    expect(say(here).detail).toMatch(/next time her brain starts/);
    const without = { ...here, running: { specType: "none", draftPath: null } };
    expect(say({ ...without, unused: "no-room" }).detail).toMatch(/too little free memory/);
    expect(say({ ...here, unused: "no-room" }).detail).toMatch(/too little free memory/);
    expect(say({ ...without, unused: "processor" }).detail).toMatch(/without the graphics card/);
    // Why the server left it out is over once it is put away.
    expect(say({ ...here, unused: "processor" }).detail).toBe(say(here).detail);
    for (const facts of [here, without]) {
      expect(say(facts).detail).not.toMatch(/memory|graphics card|damaged/);
    }
    // A brain that writes ahead by itself needs none.
    expect(say({ draft: null, running: { specType: "draft-mtp", draftPath: null } }).state).toBe("on");
  });

  it("says how a download goes, and how it failed", () => {
    const going = say({ download: { draft: DRAFT, percent: 34 } });
    expect(going).toMatchObject({ state: "downloading", id: DRAFT.id, sizeMb: 766 });
    expect(going.detail).toMatch(/^Downloading about 766 MB .* 34 % done\.$/);
    expect(say({ download: { failure: "HTTP 503" } })).toMatchObject({
      state: "failed",
      detail: "The download did not finish: HTTP 503",
    });
  });

  it("shows a download that runs whatever else is so, and says whose it is", () => {
    const download = { draft: DRAFT, percent: 34 };
    for (const facts of [
      { draft: SMALL_DRAFT },
      { draft: null },
      { draft: null, server: "other-provider" },
      { server: "built-in-engine" },
      { choice: "off" },
    ] as Partial<FasterRepliesFacts>[]) {
      const view = say({ ...facts, download });
      expect(view).toMatchObject({ state: "downloading", id: DRAFT.id, sizeMb: 766, onDisk: false });
      expect(/of another brain: about 766 MB/.test(view.detail)).toBe(facts.draft !== undefined);
    }
  });
});

describe("the helper that belongs to a brain", () => {
  it("needs the card its own floor names, and never fits one of 8 GB", async () => {
    const dir = await tempDir();
    const fits = (brain: "small" | "standard" | "large", gib: number | null): boolean | undefined =>
      draftForBrain(BRAIN_MODELS[brain].fileName, dir, gib === null ? null : gib * GIB)?.fitsCard;
    expect(fits("standard", 12)).toBe(true);
    expect(fits("standard", 10)).toBe(false);
    expect(fits("small", 10)).toBe(true);
    expect(fits("small", 8)).toBe(false);
    expect(fits("standard", 8)).toBe(false);
    expect(fits("large", 16)).toBe(false);
    // No card, or one that could not be read: not a guess in its favour.
    expect(fits("standard", null)).toBe(false);
    expect(draftForBrain("gemma-4-12b-it-Q4_K_M.gguf", dir, 24 * GIB)).toBeNull();
  });

  it("counts as here only in its full size", async () => {
    const dir = await tempDir();
    const onDisk = (): boolean | undefined =>
      draftForBrain(BRAIN_MODELS.standard.fileName, dir, 16 * GIB)?.onDisk;
    expect(onDisk()).toBe(false);
    await sized(join(dir, DRAFT.fileName), DRAFT.sizeBytes - 1);
    expect(onDisk()).toBe(false);
    await sized(join(dir, DRAFT.fileName), DRAFT.sizeBytes);
    expect(onDisk()).toBe(true);
  });

  it("needs a server whose --help lists its kind, not one that did not answer", async () => {
    const caps = (help: string): ReturnType<typeof probeLlamaServerCapabilities> =>
      probeLlamaServerCapabilities(`/bin/${help.length}`, {
        execFileImpl: () => Promise.resolve({ stdout: help, stderr: "" }),
      });
    const lists = "--host H\n--spec-type none|draft-mtp|draft-dflash\n-md, --model-draft F\n";
    expect(serverKnowsDraft(DRAFT, await caps(lists))).toBe(true);
    // The launcher needs a flag to name the helper's file with, too.
    expect(serverKnowsDraft(DRAFT, await caps("--host H\n--spec-type draft-dflash\n"))).toBe(false);
    expect(serverKnowsDraft(DRAFT, await caps("--host H\n--spec-type none|draft-mtp\n"))).toBe(false);
    // Not told is not the same as too old.
    expect(serverKnowsDraft(DRAFT, await caps("broken"))).toBeNull();
    expect(serverKnowsDraft(DRAFT, null)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "asks a server that did not answer once again after a minute, and one that did never",
    async () => {
      const dir = await tempDir();
      const bin = join(dir, "llama-server");
      const asked = join(dir, "asked");
      await writeFile(
        bin,
        `#!/bin/sh\necho x >> "${asked}"\n[ "$(wc -l < "${asked}")" -gt 1 ] || exit 1\n` +
          `echo "--host H"\necho "--spec-type none|draft-dflash"\necho "-md F"\n`,
      );
      await chmod(bin, 0o755);
      const times = (): number => readFileSync(asked, "utf8").split("\n").length - 1;
      const knows = async (): Promise<boolean | null> =>
        serverKnowsDraft(DRAFT, await probeLlamaServerCapabilities(bin));
      const start = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(start);
      try {
        expect(await knows()).toBeNull();
        clock.mockReturnValue(start + 59_000);
        expect(await knows()).toBeNull();
        expect(times()).toBe(1);
        clock.mockReturnValue(start + 61_000);
        expect(await knows()).toBe(true);
        clock.mockReturnValue(start + 1e9);
        expect(await knows()).toBe(true);
        expect(times()).toBe(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("is left over when its own brain was removed and nothing else uses it", () => {
    const dir = join("/", "m");
    const removed = join(dir, "custom", "mine", "Qwen3.5-9B-Q6_K.gguf");
    const left = (
      uses: { brains?: string[]; draftPath?: string } = {},
      files: string[] = [],
      brain = removed,
    ): string | undefined =>
      draftLeftBy(
        brain,
        dir,
        { brains: uses.brains ?? [], draftPath: uses.draftPath ?? "" },
        (path) => files.includes(path),
      )?.id;
    expect(left()).toBe(DRAFT.id);
    // Brains of another kind use other helpers.
    expect(left({ brains: ["", "/elsewhere/my-brain.gguf"] })).toBe(DRAFT.id);
    expect(left({}, [join(dir, BRAIN_MODELS.small.fileName)])).toBe(DRAFT.id);
    expect(left({ draftPath: join(dir, SMALL_DRAFT.fileName) })).toBe(DRAFT.id);
    // The settings file may still name the brain whose files are gone.
    expect(left({ brains: [removed] })).toBe(DRAFT.id);

    // Its catalog brain is here, or is being downloaded again.
    const catalogBrain = join(dir, BRAIN_MODELS.standard.fileName);
    expect(left({}, [catalogBrain])).toBeUndefined();
    expect(left({}, [`${catalogBrain}.part`])).toBeUndefined();
    // A brain the owner set up counts even while its disk is away.
    expect(left({ brains: ["/away/Qwen3.5-9B-Q8_0.gguf"] })).toBeUndefined();
    // So does a helper named by hand, whatever brain it is for.
    expect(
      left({ brains: ["/elsewhere/my-brain.gguf"], draftPath: join(dir, DRAFT.fileName) }),
    ).toBeUndefined();
    // Removing a brain that has no helper takes none.
    expect(left({}, [], join(dir, "custom", "x", "my-brain.gguf"))).toBeUndefined();
    expect(left({}, [], join(dir, "custom", "x", "gemma-4-12b-it-Q4_K_M.gguf"))).toBeUndefined();
  });
});

interface SetUp {
  faster: FasterRepliesController;
  config: ConfigStore;
  draftPath: string;
  dir: string;
  downloads: ResumableDownloadOptions[];
  /** Lets the running download end: with its file in place, or with an error. */
  end(error?: Error): Promise<void>;
  server: { stopped: number; running: boolean; turns: number };
  state: { offline: boolean; turn: boolean; brain: "small" | "standard" };
}

async function setUp(
  options: { vramGib?: number | null; brainHere?: boolean; deps?: Partial<FasterRepliesDeps> } = {},
): Promise<SetUp> {
  const dataPath = await tempDir();
  const dir = join(dataPath, "models");
  await mkdir(dir, { recursive: true });
  const brainPath = join(dir, BRAIN_MODELS.standard.fileName);
  if (options.brainHere !== false) await writeFile(brainPath, "brain");
  const config = new ConfigStore(join(dataPath, "config.json"));
  await config.load();
  await config.update({ brain: "standard" });
  const draftPath = join(dir, DRAFT.fileName);
  const downloads: ResumableDownloadOptions[] = [];
  let finish: ((error?: Error) => void) | null = null;
  const state: SetUp["state"] = { offline: false, turn: false, brain: "standard" };
  const server = { stopped: 0, running: false, turns: 0 };
  const caps = await probeLlamaServerCapabilities("/bin/with-dflash", {
    execFileImpl: () =>
      Promise.resolve({ stdout: "--host H\n--spec-type draft-dflash\n-md F\n", stderr: "" }),
  });
  const download: typeof downloadModelResumable = async (request) => {
    downloads.push(request);
    await new Promise<void>((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve());
      request.signal?.addEventListener("abort", () =>
        reject(new DOMException("This operation was aborted", "AbortError")),
      );
    });
    await sized(request.destPath, request.expectedSizeBytes ?? 0);
    return { path: request.destPath, bytes: request.expectedSizeBytes ?? 0, resumed: false };
  };
  const faster = createFasterReplies({
    config,
    dataPath,
    serverChoice: () => ({
      useManaged: true,
      binaryPath: "/bin/with-dflash",
      modelPath: join(dir, BRAIN_MODELS[state.brain].fileName),
    }),
    getServer: () =>
      ({
        status: () => ({
          running: server.running,
          activeSpecType: server.running ? "draft-dflash" : "none",
          activeDraftModelPath: server.running ? draftPath : null,
          activeTurns: server.turns,
        }),
        stop: () => {
          server.stopped += 1;
          server.running = false;
          return Promise.resolve();
        },
      }) as unknown as ManagedLlamaServerBackend,
    isStandInActive: () => false,
    isTurnActive: () => state.turn,
    isOffline: () => state.offline,
    totalVramBytes: () =>
      Promise.resolve(options.vramGib === null ? null : (options.vramGib ?? 16) * GIB),
    probeCapabilities: () => Promise.resolve(caps),
    download,
    ...options.deps,
  });
  cleanups.push(() => faster.dispose());
  const end = async (error?: Error): Promise<void> => {
    finish?.(error);
    const until = Date.now() + 10_000;
    while ((await faster.status()).state === "downloading" && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { faster, config, draftPath, dir, downloads, end, server, state };
}

describe("the download, after a yes", () => {
  it("starts only then, for the pinned file, and is used at the next start", async () => {
    const { faster, downloads, end, draftPath } = await setUp();
    expect(await faster.status()).toMatchObject({ state: "offered", id: DRAFT.id });
    await faster.status();
    expect(downloads).toEqual([]);

    expect(await faster.allow(DRAFT.id)).toMatchObject({ state: "downloading", id: DRAFT.id });
    // A second press does not start a second one.
    await faster.allow(DRAFT.id);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatchObject({
      url: DRAFT.url,
      destPath: draftPath,
      expectedSha256: DRAFT.sha256,
      expectedSizeBytes: DRAFT.sizeBytes,
    });
    expect(downloads[0]?.skipDiskCheck).toBeUndefined();
    downloads[0]?.onProgress?.({ received: DRAFT.sizeBytes / 2, total: DRAFT.sizeBytes });
    expect((await faster.status()).detail).toContain("50 %");
    await end();
    expect(await faster.status()).toMatchObject({ state: "ready", onDisk: true });
  });

  it("is refused for another helper than the one shown, and where it could not work", async () => {
    const { faster, downloads } = await setUp();
    await expect(faster.allow(SMALL_DRAFT.id)).rejects.toThrow(/brain has changed/);
    for (const options of [{ vramGib: 8 }, { vramGib: null }, { brainHere: false }]) {
      const other = await setUp(options);
      await expect(other.faster.allow(DRAFT.id)).rejects.toThrow(/^Off: /);
      expect(other.downloads).toEqual([]);
    }
    expect(downloads).toEqual([]);
  });

  it("does not start with Hands-Off on, offline or without room, and stops when they begin", async () => {
    const { faster, config, state, downloads } = await setUp();
    await config.update({ handsOff: true });
    await expect(faster.allow(DRAFT.id)).rejects.toThrow(/Hands-Off/);
    await config.update({ handsOff: false });
    state.offline = true;
    await expect(faster.allow(DRAFT.id)).rejects.toThrow(/offline/);
    state.offline = false;
    expect(downloads).toEqual([]);

    await faster.allow(DRAFT.id);
    await config.update({ handsOff: true });
    downloads[0]?.onProgress?.({ received: 1, total: DRAFT.sizeBytes });
    await vi.waitFor(async () => expect((await faster.status()).state).toBe("failed"), 10_000);
    expect(await faster.status()).toMatchObject({
      state: "failed",
      detail: expect.stringMatching(/Hands-Off was switched on/) as string,
    });
    await config.update({ handsOff: false });
    // The next yes goes on from what was fetched.
    expect((await faster.allow(DRAFT.id)).state).toBe("downloading");
    expect(downloads[1]?.cleanupPartialOnAbort).toBeUndefined();
  });

  it("keeps nothing that does not match the pinned SHA-256", async () => {
    const asked: string[] = [];
    const { faster, draftPath } = await setUp({
      deps: {
        download: undefined,
        fetchImpl: (input) => {
          asked.push(input instanceof Request ? input.url : String(input));
          return Promise.resolve(new Response("not the model", { status: 200 }));
        },
      },
    });
    const ended = await faster.allow(DRAFT.id, { wait: true });
    expect(ended.state).toBe("failed");
    expect(asked).toEqual([DRAFT.url]);
    expect(existsSync(draftPath)).toBe(false);
  });
});

describe("a change of brain while a helper is downloaded", () => {
  it("still shows that download and lets it be stopped, then offers the new brain's", async () => {
    const { faster, downloads, draftPath, state } = await setUp();
    await faster.allow(DRAFT.id);
    await writeFile(`${draftPath}.part`, "half");
    state.brain = "small";
    await writeFile(join(draftPath, "..", BRAIN_MODELS.small.fileName), "brain");
    expect(await faster.status()).toMatchObject({ state: "downloading", id: DRAFT.id });
    await expect(faster.allow(SMALL_DRAFT.id)).rejects.toThrow(/Stop it, or try again/);
    expect(downloads).toHaveLength(1);

    expect(await faster.remove(DRAFT.id)).toMatchObject({ state: "offered", id: SMALL_DRAFT.id });
    expect(downloads[0]?.signal?.aborted).toBe(true);
    expect(existsSync(`${draftPath}.part`)).toBe(false);
    expect(await faster.allow(SMALL_DRAFT.id)).toMatchObject({
      state: "downloading",
      id: SMALL_DRAFT.id,
    });
    expect(downloads[1]?.url).toBe(SMALL_DRAFT.url);
  });

  it("lets it end, keeps the file, and then offers the new brain's", async () => {
    const { faster, draftPath, state, end } = await setUp();
    await faster.allow(DRAFT.id);
    state.brain = "small";
    await writeFile(join(draftPath, "..", BRAIN_MODELS.small.fileName), "brain");
    await end();
    expect(await faster.status()).toMatchObject({ state: "offered", id: SMALL_DRAFT.id });
    expect(existsSync(draftPath)).toBe(true);
    // Only what is shown can be removed: that file is the other brain's.
    await expect(faster.remove(DRAFT.id)).rejects.toThrow(/brain has changed/);
    expect(existsSync(draftPath)).toBe(true);
  });
});

describe("removing it", () => {
  it("stops a download and deletes what it fetched", async () => {
    const { faster, draftPath, downloads } = await setUp();
    await faster.allow(DRAFT.id);
    await writeFile(`${draftPath}.part`, "half");
    expect(await faster.remove(DRAFT.id)).toMatchObject({ state: "offered", onDisk: false });
    expect(downloads[0]?.signal?.aborted).toBe(true);
    expect(existsSync(`${draftPath}.part`)).toBe(false);
  });

  it("puts a server that uses it to sleep first, but not in the middle of an answer", async () => {
    const { faster, draftPath, server, state } = await setUp();
    await sized(draftPath, DRAFT.sizeBytes);
    await writeFile(verifiedMarkerPath(draftPath), "{}");
    server.running = true;
    expect((await faster.status()).state).toBe("on");
    state.turn = true;
    await expect(faster.remove(DRAFT.id)).rejects.toThrow(/answering right now/);
    state.turn = false;
    server.turns = 1;
    await expect(faster.remove(DRAFT.id)).rejects.toThrow(/answering right now/);
    expect(existsSync(draftPath)).toBe(true);
    server.turns = 0;
    expect((await faster.remove(DRAFT.id)).state).toBe("offered");
    expect(server.stopped).toBe(1);
    expect(existsSync(draftPath)).toBe(false);
    expect(existsSync(verifiedMarkerPath(draftPath))).toBe(false);
  });

  it("goes with its own brain only, and stays while something uses it", async () => {
    const { faster, config, draftPath, dir, state } = await setUp();
    const smallDraftPath = join(dir, SMALL_DRAFT.fileName);
    await sized(draftPath, DRAFT.sizeBytes);
    await sized(smallDraftPath, SMALL_DRAFT.sizeBytes);
    const here = (): boolean[] => [draftPath, smallDraftPath].map((path) => existsSync(path));
    const added = (name: string): string => join(dir, "custom", "mine", name);
    await faster.brainRemoved(added("my-brain.gguf"));
    await faster.brainRemoved(added("Qwen3.5-9B-Q6_K.gguf"));
    expect(here()).toEqual([true, true]);
    await faster.brainRemoved(added("Qwen3.5-4B-Q6_K.gguf"));
    expect(here()).toEqual([true, false]);

    // Her brain is chosen, though its file is not here at this moment.
    const brainPath = join(dir, BRAIN_MODELS.standard.fileName);
    await rm(brainPath);
    await faster.brainRemoved(added("Qwen3.5-9B-Q6_K.gguf"));
    expect(here()).toEqual([true, false]);

    // Another is chosen, and the settings file names this helper.
    state.brain = "small";
    const nameByHand = (draftModelPath: string): Promise<void> =>
      config.update({
        inference: {
          ...config.value.inference,
          managedLlamaServer: {
            enabled: true,
            modelPath: "/elsewhere/my-brain.gguf",
            modelId: "",
            mmprojPath: "",
            binaryPath: "",
            port: 0,
            enableMtp: false,
            cpuMoeLayers: null,
            parallelSlots: 2,
            draftModelPath,
          },
        },
      });
    await nameByHand(draftPath);
    await faster.brainRemoved(added("Qwen3.5-9B-Q6_K.gguf"));
    expect(here()).toEqual([true, false]);
    await nameByHand("");
    await faster.brainRemoved(added("Qwen3.5-9B-Q6_K.gguf"));
    expect(here()).toEqual([false, false]);
  });
});

describe("removing an added brain on the command line while the app is not running", () => {
  it("takes its helper along, unless something still uses it", async () => {
    const { config, dir, draftPath, faster } = await setUp({ brainHere: false });
    await faster.dispose();
    const cli = createStandaloneCustomBrainDispatcher({ config, modelsDir: dir });
    const remove = async (deleteFiles: boolean): Promise<void> => {
      const brain = join(dir, "custom", "mine", "Qwen3.5-9B-Q6_K.gguf");
      await mkdir(dirname(brain), { recursive: true });
      await writeFile(brain, "brain");
      await sized(draftPath, DRAFT.sizeBytes);
      await writeFile(verifiedMarkerPath(draftPath), "{}");
      const added: Config["customBrain"]["models"][number] = {
        id: "mine",
        label: "Mine",
        kind: "huggingface-gguf",
        localPath: brain,
        shardCount: 1,
        sizeBytes: 5,
        userVerifiedSha256: false,
        addedAt: new Date(0).toISOString(),
      };
      await config.update({ customBrain: { activeCustomBrainId: null, models: [added] } });
      expect(await cli.call("models.custom.remove", { id: "mine", deleteFiles })).toEqual({
        removed: true,
        deletedFiles: deleteFiles,
      });
    };

    // The brain she is set to use needs the same helper, though it is not here at this moment.
    await config.update({ brain: "standard" });
    await remove(true);
    expect(existsSync(draftPath)).toBe(true);

    await config.update({ brain: "auto" });
    await remove(false);
    expect(existsSync(draftPath)).toBe(true);
    await remove(true);
    expect(existsSync(draftPath)).toBe(false);
    expect(existsSync(verifiedMarkerPath(draftPath))).toBe(false);

    // Under "auto" each of the app's own brains on the disk counts.
    await writeFile(join(dir, BRAIN_MODELS.standard.fileName), "brain");
    await remove(true);
    expect(existsSync(draftPath)).toBe(true);
  });
});

describe("a brains folder that is a link to another disk", () => {
  it("is offered no helper, because the launcher runs none from there", async () => {
    const { faster, dir, downloads, draftPath } = await setUp();
    const elsewhere = await tempDir();
    await writeFile(join(elsewhere, BRAIN_MODELS.standard.fileName), "brain");
    await rm(dir, { recursive: true });
    await symlink(elsewhere, dir, process.platform === "win32" ? "junction" : "dir");
    expect(await faster.status()).toMatchObject({ state: "off", id: DRAFT.id, onDisk: false });
    await expect(faster.allow(DRAFT.id)).rejects.toThrow(/a folder that is a link/);
    expect(downloads).toEqual([]);
    // One that is there already can be removed all the same.
    await sized(draftPath, DRAFT.sizeBytes);
    expect(await faster.status()).toMatchObject({ state: "off", onDisk: true });
    expect(await faster.remove(DRAFT.id)).toMatchObject({ onDisk: false });
  });
});

// Windows starts no `#!` script without a shell, and the launcher uses none.
describe.skipIf(process.platform === "win32")("why her server left it out", () => {
  const HELP = [
    "--host H",
    "--port P",
    "-np, --parallel N",
    "--kv-unified",
    "-md, --spec-draft-model F",
    "--spec-draft-n-max N",
    "--spec-draft-n-ubatch N",
    "--spec-type [none,draft-dflash]",
  ].join("\n");

  /** The real launcher with a stand-in server, whose answers say how many drafted words it kept. */
  async function launched(
    options: {
      kept?: number;
      freeGib?: number;
      contextSize?: number;
      whole?: boolean;
      gpuBusy?: () => boolean;
    } = {},
  ): Promise<{ faster: FasterRepliesController; server: ManagedLlamaServerBackend; draftPath: string }> {
    let server: ManagedLlamaServerBackend | null = null;
    const { dir, draftPath, faster } = await setUp({
      vramGib: 32,
      deps: { getServer: () => server },
    });
    const bin = join(dir, "llama-server");
    await writeFile(
      bin,
      [
        `#!${process.execPath}`,
        `import { createServer } from "node:http";`,
        `const args = process.argv.slice(2);`,
        `if (args.includes("--help")) { console.log(${JSON.stringify(HELP)}); process.exit(0); }`,
        `const timings = { prompt_n: 10, predicted_n: 10, draft_n: 100, draft_n_accepted: ${options.kept ?? 60} };`,
        `createServer((req, res) => {`,
        `  if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));`,
        `  req.resume();`,
        `  req.on("end", () => {`,
        `    res.writeHead(200, { "content-type": "text/event-stream" });`,
        `    const say = (part) => res.write("data: " + JSON.stringify(part) + "\\n\\n");`,
        `    say({ choices: [{ delta: { role: "assistant", content: "hi there" } }] });`,
        `    say({ choices: [{ delta: {}, finish_reason: "stop" }], timings });`,
        `    res.end("data: [DONE]\\n\\n");`,
        `  });`,
        `}).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");`,
        `process.on("SIGTERM", () => process.exit(0));`,
      ].join("\n"),
    );
    await chmod(bin, 0o755);
    await sized(draftPath, DRAFT.sizeBytes);
    if (options.whole !== false) await recordPinVerified(draftPath, { sha256: DRAFT.sha256 });
    const config: ManagedLlamaServerConfig = {
      enabled: true,
      modelPath: join(dir, BRAIN_MODELS.standard.fileName),
      binaryPath: bin,
      contextSize: options.contextSize ?? 16_384,
      modelsDir: dir,
      speculativeMode: "auto",
      totalVramBytes: 32 * GIB,
      freeVramBytes: (options.freeGib ?? 30) * GIB,
    };
    const backend = new ManagedLlamaServerBackend({
      config: () => config,
      hostRamBytes: 64 * GIB,
      idleUnloadMs: 0,
      ...(options.gpuBusy ? { gpuBusy: options.gpuBusy } : {}),
    });
    server = backend;
    cleanups.push(() => backend.dispose());
    return { faster, server: backend, draftPath };
  }

  it("says that it helped too little, for as long as it stays off for that", async () => {
    const { faster, server } = await launched({ kept: 2 });
    const session = server.createSession({
      taskId: "t",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra.",
    });
    await session.prompt("one", { budgets: { thoughtTokens: 0 } });
    expect((await faster.status()).state).toBe("on");
    for (const text of ["two", "three", "four"]) {
      await session.prompt(text, { budgets: { thoughtTokens: 0 } });
    }
    const putAside = { state: "off", detail: expect.stringMatching(/too few of the words/) as string };
    expect(await faster.status()).toMatchObject(putAside);
    await server.stop();
    expect(await faster.status()).toMatchObject(putAside);
    await server.ensureStarted();
    expect(server.status().activeDraftModelPath).toBeNull();
    expect(await faster.status()).toMatchObject(putAside);
    // Removed, it is not offered again in the same run: it would not be used.
    expect(await faster.remove(DRAFT.id)).toMatchObject({ ...putAside, onDisk: false });
  }, 60_000);

  it("says that its file is damaged, until there is another file", async () => {
    const { faster, server, draftPath } = await launched({ whole: false });
    await server.ensureStarted();
    expect(server.status().lastError).toMatch(/SHA-256 mismatch/);
    expect(await faster.status()).toMatchObject({
      state: "off",
      onDisk: true,
      detail: expect.stringMatching(/damaged/) as string,
    });
    expect(await faster.remove(DRAFT.id)).toMatchObject({ state: "offered" });
    await sized(draftPath, DRAFT.sizeBytes);
    expect(await faster.status()).toMatchObject({
      state: "ready",
      detail: expect.stringMatching(/started without it/) as string,
    });
  }, 60_000);

  it("says that the card had too little room, or that a game has it", async () => {
    // Too little for the helper itself, and enough for it but not for all of them together.
    for (const card of [{ freeGib: 3 }, { freeGib: 5, contextSize: 131_072 }]) {
      const tight = await launched(card);
      await tight.server.ensureStarted();
      expect(await tight.faster.status()).toMatchObject({
        state: "ready",
        detail: expect.stringMatching(/too little free memory/) as string,
      });
    }
    const playing = await launched({ gpuBusy: () => true });
    await playing.server.ensureStarted();
    expect(await playing.faster.status()).toMatchObject({
      state: "ready",
      detail: expect.stringMatching(/without the graphics card/) as string,
    });
  }, 60_000);
});

describe("in the daemon", () => {
  it("answers its RPC calls, fetches nothing by them, and deletes a helper with an added brain's files", async () => {
    const dataPath = await tempDir();
    const asked: string[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dataPath,
      encryptionPassphrase: "faster-replies",
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: (input: string | URL | Request) => {
        asked.push(input instanceof Request ? input.url : String(input));
        return Promise.reject(new Error("test: no network"));
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const status = (await daemon.invokeRpc("model.faster.status")) as { state: string };
    expect(status.state).toBe("off");
    await expect(daemon.invokeRpc("model.faster.allow", {})).rejects.toThrow(/needs "id"/);
    await expect(daemon.invokeRpc("model.faster.allow", { id: DRAFT.id })).rejects.toThrow();
    await expect(daemon.invokeRpc("model.faster.remove", { id: DRAFT.id })).rejects.toThrow();
    expect(asked).toEqual([]);

    const dir = join(dataPath, "models");
    const mine = join(dir, "custom", "mine");
    await mkdir(mine, { recursive: true });
    const added = join(mine, "Qwen3.5-9B-Q6_K.gguf");
    await writeFile(added, "brain");
    await sized(join(dir, DRAFT.fileName), DRAFT.sizeBytes);
    const config = daemon.getConfigStore();
    const register = (): Promise<unknown> =>
      config.update({
        customBrain: {
          activeCustomBrainId: null,
          models: [
            {
              id: "mine",
              label: "Mine",
              kind: "huggingface-gguf",
              localPath: added,
              shardCount: 1,
              sizeBytes: 5,
              userVerifiedSha256: false,
              addedAt: new Date(0).toISOString(),
            },
          ],
        },
      });
    await register();
    await daemon.invokeRpc("models.custom.remove", { id: "mine", deleteFiles: false });
    expect(existsSync(join(dir, DRAFT.fileName))).toBe(true);
    await register();
    await daemon.invokeRpc("models.custom.remove", { id: "mine", deleteFiles: true });
    expect(existsSync(added)).toBe(false);
    expect(existsSync(join(dir, DRAFT.fileName))).toBe(false);
  }, 60_000);
});
