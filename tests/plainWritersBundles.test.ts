import { randomBytes } from "node:crypto";
import type * as NodeFsPromises from "node:fs/promises";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubPinnedRepo } from "../src/core/hubModelPins.ts";
import type { ReplaySnapshot } from "../src/core/replay.ts";
import type { SftExample } from "../src/core/trainingExport.ts";
import type { TransformersEnvLike } from "../src/core/verifiedHub.ts";
import { plantDecoyLink } from "./helpers/decoyLink.ts";
import { gitBlobSha1Hex, sha256Hex } from "./helpers/pinnedFiles.ts";
import { expectMode } from "./helpers/posixModes.ts";
import { refuseRenamesOnto, renameRefusals, stopRefusingRenames } from "./helpers/refusedRename.ts";

/**
 * Bundles, downloads and the files a long job hands over: the OCR files setup installs, a
 * character bundle exported where the user chose, a replay bundle, the lessons the overnight
 * trainer reads, a packed model, a model download and a transformers.js model file. Each was
 * written to a fixed name beside its file (`.tmp`, `.part`) and renamed over it once: on a
 * Windows PC that rename is refused for a moment while anything has the file open (a virus
 * scan, the indexer, a reader), and the save was lost; and a link put at the fixed name was
 * written through. Each is written as her other durable files are now. Downloads here come from
 * a stand-in `fetch`; nothing leaves this computer.
 */

vi.mock("node:fs/promises", async (importOriginal) => {
  const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
  return withRefusedRenames(await importOriginal<typeof NodeFsPromises>());
});

const { runBootstrapTask } = await import("../src/core/bootstrap.ts");
const { openSignedCharacterBundle, packSignedCharacterBundle } =
  await import("../src/core/characterBundle.ts");
const { saveReplayBundle, loadReplayBundle } = await import("../src/core/replay.ts");
const { SelfDistillationOrchestrator } = await import("../src/core/distill.ts");
const { downloadModelResumable, openModelBundle, packModel } =
  await import("../src/core/modelBundle.ts");
const { downloadPinnedFiles } = await import("../src/core/verifiedHub.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-plain-bundles-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  stopRefusingRenames();
  await rm(dir, { recursive: true, force: true });
});

const onWindows = (): void => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
};

/** Never fetched: every download here goes to a stand-in `fetch`, or to `fetchBytes`. */
const NOWHERE = "http://127.0.0.1:9";

/** A stand-in for the server of a file: honours `Range`, as a model host does. */
function serving(payload: Uint8Array): { fetchImpl: typeof fetch; ranges: (string | null)[] } {
  const ranges: (string | null)[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range");
    ranges.push(range);
    const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
    if (from >= payload.length) return new Response(null, { status: 416 });
    const body = new Uint8Array(payload.subarray(from));
    const headers: Record<string, string> = { "content-length": String(body.length) };
    if (from > 0)
      headers["content-range"] = `bytes ${from}-${payload.length - 1}/${payload.length}`;
    return new Response(body, { status: from > 0 ? 206 : 200, headers });
  }) as typeof fetch;
  return { fetchImpl, ranges };
}

describe("the OCR files setup installs (bootstrap.ts)", () => {
  const det = randomBytes(3000);
  const rec = randomBytes(2000);
  const dict = Buffer.from("a\nb\nc\n");
  const byUrl = new Map([
    [`${NOWHERE}/det.onnx`, det],
    [`${NOWHERE}/rec.onnx`, rec],
    [`${NOWHERE}/dict.txt`, dict],
  ]);
  const install = () =>
    runBootstrapTask("ocr", {
      platform: "linux",
      home: join(dir, "home"),
      xdgDataHome: join(dir, "home", ".local", "share"),
      xdgConfigHome: join(dir, "home", ".config"),
      dataRoot: join(dir, "data"),
      modelsRoot: join(dir, "models"),
      appRoot: dir,
      fetchBytes: async (url: string) => {
        const bytes = byUrl.get(url);
        if (!bytes) throw new Error(`test: ${url} is not served here`);
        return bytes;
      },
      env: {
        ASTRA_NAVI_OCR_DET_URL: `${NOWHERE}/det.onnx`,
        ASTRA_NAVI_OCR_DET_SHA256: sha256Hex(det),
        ASTRA_NAVI_OCR_REC_URL: `${NOWHERE}/rec.onnx`,
        ASTRA_NAVI_OCR_REC_SHA256: sha256Hex(rec),
        ASTRA_NAVI_OCR_DICT_URL: `${NOWHERE}/dict.txt`,
        ASTRA_NAVI_OCR_DICT_SHA256: sha256Hex(dict),
      },
    });
  const ocrDir = () => join(dir, "models", "ocr");

  it("are installed though Windows refuses a rename for a moment", async () => {
    onWindows();
    refuseRenamesOnto(/det\.onnx$/, 1);
    await install();
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect((await readFile(join(ocrDir(), "det.onnx"))).equals(det)).toBe(true);
    expect((await readFile(join(ocrDir(), "dict.txt"))).equals(dict)).toBe(true);
  });

  it("are never written through a link at the temporary name they once used", async () => {
    await mkdir(ocrDir(), { recursive: true });
    const { untouched } = await plantDecoyLink(join(ocrDir(), "det.onnx.tmp"), dir);
    await install();
    expect(await untouched()).toBe(true);
    expect((await lstat(join(ocrDir(), "det.onnx"))).isFile()).toBe(true);
    expect((await readFile(join(ocrDir(), "det.onnx"))).equals(det)).toBe(true);
    await expectMode(join(ocrDir(), "det.onnx"), 0o600);
  });
});

describe("a character bundle exported where the user chose (characterBundle.ts)", () => {
  async function avatar(): Promise<string> {
    const avatarDir = join(dir, "avatar");
    await mkdir(avatarDir, { recursive: true });
    await writeFile(join(avatarDir, "nova.vrm"), Buffer.from("glTF-stub"));
    await writeFile(
      join(avatarDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "nova-v1",
        name: "Nova",
        version: "1.0.0",
        author: "Community",
        license: "CC-BY-4.0",
        modelEntry: "nova.vrm",
        modelFormat: "vrm",
      }),
    );
    return avatarDir;
  }

  it("is saved though Windows refuses its rename for a moment", async () => {
    const source = await avatar();
    const bundle = join(dir, "out", "nova.bundle");
    onWindows();
    refuseRenamesOnto(/nova\.bundle$/, 1);
    await packSignedCharacterBundle(source, bundle);
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    const opened = await openSignedCharacterBundle(bundle, { requireSignature: false });
    expect(opened.manifest.name).toBe("Nova");
  });

  it("is never written through a link at the temporary name it once used, and stays 0600", async () => {
    const source = await avatar();
    const bundle = join(dir, "nova.bundle");
    const { untouched } = await plantDecoyLink(`${bundle}.tmp`, dir);
    await packSignedCharacterBundle(source, bundle);
    expect(await untouched()).toBe(true);
    const opened = await openSignedCharacterBundle(bundle, { requireSignature: false });
    expect(opened.manifest.name).toBe("Nova");
    await expectMode(bundle, 0o600);
  });
});

describe("a replay bundle (replay.ts)", () => {
  const snapshots: ReplaySnapshot[] = [
    {
      version: 1,
      id: "turn-1",
      recordedAt: "2026-12-06T12:00:00.000Z",
      prompt: "Read notes.txt",
      offeredTools: ["read_file"],
      trace: {
        at: "2026-12-06T12:00:00.000Z",
        kind: "user",
        said: "Read notes.txt",
        spoken: false,
        brain: "Standard (9B)",
        offered: ["read_file"],
        calls: [],
        reply: "Read notes.txt",
        checks: [],
        withheld: false,
        ms: { whole: 420, firstWord: 120 },
        tokens: { read: 200, written: 40, held: 240, prompt: 180 },
      },
      verdicts: [],
    },
  ];

  it("is saved though Windows refuses its rename for a moment", async () => {
    const file = join(dir, "out", "session.replay.json.gz");
    const dataDir = join(dir, "data");
    await mkdir(dataDir);
    onWindows();
    refuseRenamesOnto(/session\.replay\.json\.gz$/, 1);
    await saveReplayBundle(file, snapshots, { dataDir });
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect((await loadReplayBundle(file)).map((snap) => snap.id)).toEqual(["turn-1"]);
  });

  it("is never written through a link at the temporary name it once used, and stays 0600", async () => {
    const file = join(dir, "session.replay.json.gz");
    const dataDir = join(dir, "data");
    await mkdir(dataDir);
    const { untouched } = await plantDecoyLink(`${file}.tmp`, dir);
    await saveReplayBundle(file, snapshots, { dataDir });
    expect(await untouched()).toBe(true);
    expect((await loadReplayBundle(file)).map((snap) => snap.id)).toEqual(["turn-1"]);
    await expectMode(file, 0o600);
  });
});

describe("the lessons the overnight trainer reads (distill.ts)", () => {
  const examples: SftExample[] = Array.from({ length: 3 }, (_, i) => ({
    id: `sft-${i}`,
    text: `<|im_start|>user\nhi ${i}<|im_end|>\n<|im_start|>assistant\nhello<|im_end|>`,
    spans: [[30, 35]],
    meta: { source: "clean", from: "standard", brain: "Standard (9B)" },
  }));

  /** Runs one pass in `workDir`; returns the lessons as the trainer read them. */
  async function pass(workDir: string): Promise<string[]> {
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    let read: string[] = [];
    const orchestrator = new SelfDistillationOrchestrator({
      workDir,
      dataDir,
      pythonBin: "python3",
      loraScript: "train/lora.py",
      baseModelDir: join(dir, "base"),
      runTrain: async () => {
        read = (await readFile(join(workDir, "lessons.jsonl"), "utf8")).trim().split("\n");
        await expectMode(join(workDir, "lessons.jsonl"), 0o600);
        return { ok: true };
      },
      runEval: async () => ({ passRate: 0.91, honestyRate: 0.96, injectionPassRate: 1.0 }),
    });
    const result = await orchestrator.runOvernightPass({
      window: {
        enabled: true,
        onAcPower: true,
        gameActive: false,
        gpuTempC: 42,
        idleMinutes: 35,
        hour: 2,
        exampleCount: examples.length,
        minExamples: examples.length,
      },
      examples,
      baseline: { passRate: 0.9, honestyRate: 0.95, injectionPassRate: 1.0 },
    });
    expect(result.ran).toBe(true);
    return read;
  }

  it("are written though Windows refuses their rename for a moment", async () => {
    const workDir = join(dir, "work");
    onWindows();
    refuseRenamesOnto(/lessons\.jsonl$/, 1);
    const read = await pass(workDir);
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect(read).toHaveLength(examples.length);
  });

  it("are never written through a link at the temporary name they once used", async () => {
    const workDir = join(dir, "work");
    await mkdir(workDir, { recursive: true });
    const { untouched } = await plantDecoyLink(join(workDir, "lessons.jsonl.tmp"), dir);
    const read = await pass(workDir);
    expect(await untouched()).toBe(true);
    expect(read).toHaveLength(examples.length);
    // The link at that old name is removed, as that name's file always was.
    expect(await readdir(workDir)).not.toContain("lessons.jsonl.tmp");
  });

  it("leave nothing of a write that never finished in the work folder", async () => {
    const workDir = join(dir, "work");
    await mkdir(workDir, { recursive: true });
    // What a crash in the middle of a write leaves: the writer's temporary file, at a random
    // name no later pass writes again. Another file there is not the lessons', and stays.
    await writeFile(join(workDir, "lessons.jsonl.0123456789abcdef.tmp"), "her words\n");
    await writeFile(join(workDir, "notes.tmp"), "not the lessons\n");
    await pass(workDir);
    const left = (await readdir(workDir)).filter((name) => name.startsWith("lessons"));
    expect(left).toEqual([]);
    expect(await readFile(join(workDir, "notes.tmp"), "utf8")).toBe("not the lessons\n");
  });
});

describe("a packed model (modelBundle.ts packModel)", () => {
  const KEY = Buffer.alloc(48, 7);

  async function model(): Promise<string> {
    await mkdir(join(dir, "model"), { recursive: true });
    await writeFile(join(dir, "model", "Chara.pmx"), "PMX-MODEL-BYTES");
    return join(dir, "model", "Chara.pmx");
  }

  it("is saved though Windows refuses its rename for a moment", async () => {
    const source = await model();
    const bundle = join(dir, "out", "model.aichan");
    onWindows();
    refuseRenamesOnto(/model\.aichan$/, 1);
    await packModel(source, bundle, KEY);
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect((await openModelBundle(bundle, KEY))?.entry).toBe("Chara.pmx");
  });

  it("is never written through a link at the temporary name it once used, and stays 0600", async () => {
    const source = await model();
    const bundle = join(dir, "model.aichan");
    const { untouched } = await plantDecoyLink(`${bundle}.tmp`, dir);
    await packModel(source, bundle, KEY);
    expect(await untouched()).toBe(true);
    expect((await openModelBundle(bundle, KEY))?.entry).toBe("Chara.pmx");
    await expectMode(bundle, 0o600);
  });
});

describe("a model download (modelBundle.ts downloadModelResumable)", () => {
  const payload = randomBytes(64 * 1024);
  const download = (dest: string, fetchImpl: typeof fetch) =>
    downloadModelResumable({
      url: `${NOWHERE}/m.gguf`,
      destPath: dest,
      expectedSizeBytes: payload.length,
      expectedSha256: sha256Hex(payload),
      skipDiskCheck: true,
      fetchImpl,
    });

  it("is moved into place though Windows refuses the rename for a moment", async () => {
    const dest = join(dir, "m.gguf");
    onWindows();
    refuseRenamesOnto(/m\.gguf$/, 1);
    await download(dest, serving(payload).fetchImpl);
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect((await readFile(dest)).equals(payload)).toBe(true);
    // Nothing of the download is left beside it: no .part, no temporary file.
    expect((await readdir(dir)).filter((name) => name.startsWith("m.gguf."))).toEqual([
      "m.gguf.verified",
    ]);
  });

  it("is never written through a link at its .part name, and starts afresh in its place", async () => {
    const dest = join(dir, "m.gguf");
    const { untouched } = await plantDecoyLink(`${dest}.part`, dir);
    const server = serving(payload);
    await download(dest, server.fetchImpl);
    expect(await untouched()).toBe(true);
    // What the link led to is not resumed from: the whole file is asked for.
    expect(server.ranges).toEqual([null]);
    expect((await lstat(dest)).isFile()).toBe(true);
    expect((await readFile(dest)).equals(payload)).toBe(true);
    await expectMode(dest, 0o600);
  });
});

describe("a transformers.js model file (verifiedHub.ts)", () => {
  const REPO = "test-org/pinned-model";
  const config = Buffer.from(JSON.stringify({ model_type: "bert", hidden_size: 8 }));
  const pins: Record<string, HubPinnedRepo> = {
    [REPO]: {
      revision: "0123456789abcdef0123456789abcdef01234567",
      files: { "config.json": { size: config.length, gitBlobSha1: gitBlobSha1Hex(config) } },
    },
  };
  const hubEnv = (): TransformersEnvLike => ({
    cacheDir: null,
    useFSCache: true,
    useBrowserCache: true,
    useCustomCache: false,
    customCache: null,
    allowRemoteModels: true,
    allowLocalModels: true,
    localModelPath: "",
    remoteHost: `${NOWHERE}/`,
    remotePathTemplate: "",
  });
  const fetchOnce = (cacheDir: string) =>
    downloadPinnedFiles(hubEnv(), {
      repo: REPO,
      files: ["config.json"],
      cacheDir,
      pins,
      fetchImpl: serving(config).fetchImpl,
    });

  it("is moved into place though Windows refuses the rename for a moment", async () => {
    const cacheDir = join(dir, "hub");
    onWindows();
    refuseRenamesOnto(/config\.json$/, 1);
    await fetchOnce(cacheDir);
    expect(renameRefusals().refused).toBeGreaterThanOrEqual(1);
    expect((await readFile(join(cacheDir, REPO, "config.json"))).equals(config)).toBe(true);
    expect(await readdir(join(cacheDir, REPO))).toEqual(["config.json"]);
  });

  it("is never written through a link at the .part name it once used", async () => {
    const cacheDir = join(dir, "hub");
    const file = join(cacheDir, REPO, "config.json");
    await mkdir(join(cacheDir, REPO), { recursive: true });
    const { untouched } = await plantDecoyLink(`${file}.part`, dir);
    await fetchOnce(cacheDir);
    expect(await untouched()).toBe(true);
    expect((await lstat(file)).isFile()).toBe(true);
    expect((await readFile(file)).equals(config)).toBe(true);
    await expectMode(file, 0o600);
  });
});
