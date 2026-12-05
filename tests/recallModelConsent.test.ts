import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { AstraDaemon, type RecallModelStatus } from "../src/daemon/runtime.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * The recall model (multilingual-e5-small) is fetched from Hugging Face only once the user
 * allows it. Until then a daemon that has notes finds them by their words, says so where
 * status is shown, and sends nothing. Every request the model library makes goes through the
 * global `fetch`, which is replaced here by a recorder that refuses: nothing reaches outside.
 */

const PASSPHRASE = "recall-model-consent";
const realAllowRemoteModels = hfEnv.allowRemoteModels;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Records every request made through the global `fetch` and refuses it. */
function recordFetches(): string[] {
  // As in a real install, the model library may fetch (tests/setup.ts forbids it): a fetch
  // started without the user's yes shows up here instead of failing unseen.
  hfEnv.allowRemoteModels = true;
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("test: no network"));
  });
  return urls;
}

function newDaemon(dataDir: string, daemonFetches: string[]): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
    fetchImpl: (input: string | URL | Request) => {
      daemonFetches.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("test: no network"));
    },
  });
}

async function startDaemon(dataDir: string, daemonFetches: string[]): Promise<AstraDaemon> {
  const daemon = newDaemon(dataDir, daemonFetches);
  cleanups.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

function rpc(daemon: AstraDaemon, method: string): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`${method} is not registered`);
  return Promise.resolve(handler({}, { emitEvent: () => undefined }));
}

const fromHub = (urls: readonly string[]): string[] =>
  urls.filter((url) => /huggingface\.co|hf\.co/.test(url));

describe("the recall model is downloaded only with the user's yes", () => {
  it("a daemon with notes and no recall model recalls by words in a turn and fetches nothing; after model.recall.allow it downloads", async () => {
    const fetched = recordFetches();
    const daemonFetches: string[] = [];
    const daemon = await startDaemon(await tempDir("astra-recall-consent-"), daemonFetches);
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("Expected the daemon's memory store");
    await memory.save({ kind: "fact", text: "The garage door keypad code is 4417." });
    await memory.save({ kind: "fact", text: "The dentist appointment moved to Thursday." });

    const prompts: string[] = [];
    useScriptedLocalModel(daemon, (text) => {
      prompts.push(text);
      return [];
    });
    await daemon.sendChat(
      { taskId: "default", text: "What was the garage door keypad code again?" },
      () => undefined,
    );

    // Nothing was fetched: not by the turn, its recall, or the tool router.
    expect(fromHub(fetched)).toEqual([]);
    expect(daemonFetches).toEqual([]);
    // Her note was still found, by its words, and put beside the message.
    expect(prompts.join("\n")).toContain("[your notes]");
    expect(prompts.join("\n")).toContain("4417");

    // Where status is shown, it says notes are found by words only, and why.
    const status = (await rpc(daemon, "model.recall.status")) as RecallModelStatus;
    expect(status).toMatchObject({
      model: "multilingual-e5-small",
      downloadAllowed: false,
      onDisk: false,
      state: "not-downloaded",
      matching: "words",
    });
    expect(status.detail).toMatch(/by their words only/);
    const daemonStatus = await daemon.status();
    expect(daemonStatus.recall?.matching).toBe("words");
    expect(fromHub(fetched)).toEqual([]);

    // The user's yes: the download starts (the recorder refuses it, so it fails here).
    const allowed = (await rpc(daemon, "model.recall.allow")) as RecallModelStatus;
    expect(allowed.downloadAllowed).toBe(true);
    expect(daemon.getConfigStore().value.helperModels.recall).toBe(true);
    await vi.waitFor(() => expect(fromHub(fetched).length).toBeGreaterThan(0), {
      timeout: 10_000,
    });
    expect(fromHub(fetched)[0]).toContain("Xenova/multilingual-e5-small");

    // The download failing is said where status is shown, not left looking like "not yet".
    await vi.waitFor(
      async () => {
        const failed = (await rpc(daemon, "model.recall.status")) as RecallModelStatus;
        expect(failed).toMatchObject({ state: "unavailable", matching: "words" });
        expect(failed.detail).toMatch(/could not be loaded \(.*test: no network.*\)/);
      },
      { timeout: 10_000 },
    );
  }, 60_000);

  it("the yes is kept across a restart, and a copy already on disk is read without fetching", async () => {
    const dataDir = await tempDir("astra-recall-consent-disk-");
    const fetched = recordFetches();
    const daemonFetches: string[] = [];

    // A copy already here (from an earlier install) is used without asking: reading it sends
    // nothing. These files are not a working model, so loading fails, but only locally.
    const cache = join(dataDir, "models", "speech", "Xenova", "multilingual-e5-small");
    await mkdir(join(cache, "onnx"), { recursive: true });
    for (const file of ["config.json", "tokenizer.json", "tokenizer_config.json"]) {
      await writeFile(join(cache, file), "{}", "utf8");
    }
    await writeFile(join(cache, "onnx", "model_quantized.onnx"), "not a model", "utf8");

    const daemon = await startDaemon(dataDir, daemonFetches);
    expect(((await rpc(daemon, "model.recall.status")) as RecallModelStatus).onDisk).toBe(true);
    await daemon
      .getRecall()
      ?.embedder.embed(["anything"], "query")
      .catch(() => undefined);
    expect(fromHub(fetched)).toEqual([]);

    // Allowed once, then restarted: the yes is still there.
    const config = daemon.getConfigStore();
    await config.update({ helperModels: { ...config.value.helperModels, recall: true } });
    await daemon.stop();
    const again = await startDaemon(dataDir, daemonFetches);
    expect(((await rpc(again, "model.recall.status")) as RecallModelStatus).downloadAllowed).toBe(
      true,
    );
    expect(daemonFetches).toEqual([]);
  }, 60_000);

  it("astra models recall says words only and fetches nothing; astra models recall download fetches it", async () => {
    const dataDir = await tempDir("astra-recall-consent-cli-");
    const fetched = recordFetches();
    const daemonFetches: string[] = [];
    const cli = async (args: string[]): Promise<{ code: number; out: string }> => {
      let out = "";
      const code = await runCli([...args, "--standalone"], {
        stdout: { write: (s) => void (out += s) },
        stderr: { write: (s) => void (out += s) },
        createDaemon: () => newDaemon(dataDir, daemonFetches),
      });
      return { code, out };
    };

    const asked = await cli(["models", "recall"]);
    expect(asked.code).toBe(0);
    expect(asked.out).toContain("not-downloaded, notes found by words");
    expect(asked.out).toContain("astra models recall download");
    expect(fromHub(fetched)).toEqual([]);

    const status = await cli(["status"]);
    expect(status.out).toContain("recall=words (not-downloaded)");
    expect(fromHub(fetched)).toEqual([]);

    // Run here, the command waits for the download; the recorder refuses it, and it says so.
    const download = await cli(["models", "recall", "download"]);
    expect(download.code).toBe(0);
    expect(download.out).toContain("download allowed");
    expect(download.out).toContain("Downloading the recall model failed");
    expect(fromHub(fetched).some((url) => url.includes("multilingual-e5-small"))).toBe(true);
    expect(daemonFetches).toEqual([]);
  }, 60_000);
});
