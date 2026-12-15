/**
 * The designed voice's speech server (voice-server/server.py) loads Qwen3-TTS from the copy
 * already on this computer and asks huggingface.co nothing while it is there. Given the model's
 * Hugging Face name instead of its folder, transformers' tokenizer asks the Hub about the model
 * at every start: without the user's yes to downloads (HF_HUB_OFFLINE=1) that question fails,
 * so the voice could not start at all, and with the yes every start sent requests out.
 *
 * The real FullVoice runs the real server.py under `python3`, with small stand-ins for numpy,
 * torch, huggingface_hub and qwen_tts first on PYTHONPATH. The huggingface_hub stand-in looks
 * the cache up as the real one does (refs/main, then that snapshot) and writes down every call
 * that would reach the network; the qwen_tts stand-in, given a name rather than a folder, asks
 * the Hub as transformers 4.57.3 does. Nothing here opens a socket.
 *
 * The voice designer (voice-server/design.py), which makes a reference clip from a written
 * description, loads its own model the same way, and is run the same way here.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEVER_DOWNLOAD, type MayDownloadHelper } from "../src/core/helperModels.ts";
import { FullVoice } from "../src/core/voice/fullVoice.ts";
import { pythonImportsGate } from "./helpers/pythonDbus.ts";
import { testLimit } from "./helpers/testLimit.ts";

const PYTHON = pythonImportsGate("python3", "Python 3", "import json");
const SERVER_SCRIPT = resolve(import.meta.dirname, "..", "voice-server", "server.py");
const DESIGN_SCRIPT = resolve(import.meta.dirname, "..", "voice-server", "design.py");
const DESIGN_REPO = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign";
const DESIGN_REPO_DIR = join("hub", "models--Qwen--Qwen3-TTS-12Hz-1.7B-VoiceDesign");
const runFile = promisify(execFile);
const REPO_DIR = join("hub", "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base");
const ON_DISK_COMMIT = "5d83992436eae1d760afd27aff78a71d676296fc";
const FETCHED_COMMIT = "1111111111111111111111111111111111111111";
const ALLOWED: MayDownloadHelper = () => true;

const STUBS: Record<string, string> = {
  "numpy/__init__.py": `
import struct

float32 = "float32"


class ndarray:
    def __init__(self, values):
        self.values = [float(v) for v in values]

    @property
    def size(self):
        return len(self.values)

    def reshape(self, *_shape):
        return self

    def astype(self, _dtype, copy=True):
        return self

    def tobytes(self):
        return struct.pack(f"<{len(self.values)}f", *self.values)


def asarray(values, dtype=None):
    return values if isinstance(values, ndarray) else ndarray(values)
`,
  "torch/__init__.py": `
import contextlib

bfloat16 = "bfloat16"
float32 = "float32"


class cuda:
    @staticmethod
    def is_available():
        return False


def inference_mode():
    return contextlib.nullcontext()


def manual_seed(_seed):
    pass
`,
  "soundfile/__init__.py": `
def write(path, data, sample_rate):
    with open(path, "w", encoding="utf-8") as out:
        out.write(f"{sample_rate} {list(data)}")
`,
  "huggingface_hub/__init__.py": `
import json
import os
from pathlib import Path

from . import constants
from .errors import LocalEntryNotFoundError

FETCHED_COMMIT = "${FETCHED_COMMIT}"


def log(event):
    with open(os.environ["FAKE_HUB_LOG"], "a", encoding="utf-8") as out:
        out.write(json.dumps(event) + "\\n")


def snapshot_download(repo_id, *, local_files_only=False, **_kwargs):
    storage = Path(os.environ["HF_HOME"]) / "hub" / ("models--" + repo_id.replace("/", "--"))
    if not (local_files_only or constants.HF_HUB_OFFLINE):
        log({"network": "snapshot_download", "repo": repo_id})
        folder = storage / "snapshots" / FETCHED_COMMIT
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "model.safetensors").write_text("fetched weights")
        (storage / "refs").mkdir(exist_ok=True)
        (storage / "refs" / "main").write_text(FETCHED_COMMIT)
        return str(folder)
    ref = storage / "refs" / "main"
    if ref.is_file():
        folder = storage / "snapshots" / ref.read_text().strip()
        if folder.is_dir():
            return str(folder)
    raise LocalEntryNotFoundError("Cannot find an appropriate cached snapshot folder")
`,
  "huggingface_hub/constants.py": `
import os

HF_HUB_OFFLINE = os.environ.get("HF_HUB_OFFLINE", "").upper() in {"1", "ON", "YES", "TRUE"}
`,
  "huggingface_hub/errors.py": `
class LocalEntryNotFoundError(FileNotFoundError):
    pass


class OfflineModeIsEnabled(ConnectionError):
    pass
`,
  "qwen_tts/__init__.py": `
from pathlib import Path

from huggingface_hub import constants, log
from huggingface_hub.errors import OfflineModeIsEnabled


class Qwen3TTSModel:
    @classmethod
    def from_pretrained(cls, name, **kwargs):
        log({"load": name, "localFilesOnly": kwargs.get("local_files_only", False)})
        if not Path(name).is_dir():
            # What transformers 4.57.3's tokenizer does with a name: ask the Hub about it.
            if constants.HF_HUB_OFFLINE:
                raise OfflineModeIsEnabled(f"Cannot reach https://huggingface.co/api/models/{name}")
            log({"network": "model_info", "repo": name})
        elif not (Path(name) / "model.safetensors").is_file():
            raise OSError(f"{name} does not appear to have a file named model.safetensors")
        return cls()

    def create_voice_clone_prompt(self, ref_audio, ref_text):
        return {"ref_audio": ref_audio, "ref_text": ref_text}

    def generate_voice_clone(self, text, language, voice_clone_prompt):
        return [[0.25, -0.5, 0.75]], 24000

    def generate_voice_design(self, text, language, instruct):
        return [[0.25, -0.5, 0.75]], 24000
`,
};

interface HubEvent {
  network?: string;
  load?: string;
  localFilesOnly?: boolean;
}

let dir = "";
const voices: FullVoice[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-voice-server-"));
  for (const [file, body] of Object.entries(STUBS)) {
    const path = join(dir, "stubs", file);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, body.trimStart());
  }
  await writeFile(join(dir, "reference.wav"), "stand-in clip");
  await writeFile(join(dir, "reference.txt"), "stand-in words");
  vi.stubEnv("PYTHONPATH", join(dir, "stubs"));
  vi.stubEnv("FAKE_HUB_LOG", join(dir, "hub-log.jsonl"));
  // Whatever the machine running this has set is not passed on; a test sets it when it means to.
  vi.stubEnv("HF_HUB_OFFLINE", undefined);
  vi.stubEnv("TRANSFORMERS_OFFLINE", undefined);
});

afterEach(async () => {
  for (const voice of voices.splice(0)) await voice.dispose();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function voiceFor(mayDownload: MayDownloadHelper): FullVoice {
  const voice = new FullVoice({
    python: "python3",
    serverScript: SERVER_SCRIPT,
    referenceAudio: join(dir, "reference.wav"),
    referenceText: join(dir, "reference.txt"),
    modelCache: join(dir, "voice-hf"),
    idleStopMs: 0,
    mayDownload,
  });
  voices.push(voice);
  return voice;
}

/** A finished download, laid out as huggingface_hub leaves it: refs/main names the snapshot. */
async function putQwenOnDisk(
  options: { weights?: boolean; repoDir?: string } = {},
): Promise<string> {
  const storage = join(dir, "voice-hf", options.repoDir ?? REPO_DIR);
  const snapshot = join(storage, "snapshots", ON_DISK_COMMIT);
  await mkdir(snapshot, { recursive: true });
  await mkdir(join(storage, "refs"), { recursive: true });
  await writeFile(join(storage, "refs", "main"), ON_DISK_COMMIT);
  await writeFile(join(snapshot, "config.json"), "{}");
  if (options.weights !== false) await writeFile(join(snapshot, "model.safetensors"), "weights");
  return snapshot;
}

async function hubLog(): Promise<HubEvent[]> {
  const path = join(dir, "hub-log.jsonl");
  if (!existsSync(path)) return [];
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as HubEvent);
}

async function networkCalls(): Promise<HubEvent[]> {
  return (await hubLog()).filter((event) => event.network !== undefined);
}

async function loads(): Promise<HubEvent[]> {
  return (await hubLog()).filter((event) => event.load !== undefined);
}

describe("the designed voice's speech server loads the model from the copy on this computer", () => {
  it.skipIf(!PYTHON.run)(
    "without the yes to downloads (told to stay offline) it speaks from the copy on disk",
    async () => {
      PYTHON.require();
      const snapshot = await putQwenOnDisk();
      const voice = voiceFor(NEVER_DOWNLOAD);

      const audio = await voice.synthesize("Hello there.", "en");

      expect(audio.sampleRate).toBe(24_000);
      expect([...audio.samples]).toEqual([0.25, -0.5, 0.75]);
      expect(await loads()).toEqual([{ load: snapshot, localFilesOnly: true }]);
      expect(await networkCalls()).toEqual([]);
    },
    testLimit(15_000),
  );

  it.skipIf(!PYTHON.run)(
    "with the yes, a model already here is still loaded without asking huggingface.co anything, start after start",
    async () => {
      PYTHON.require();
      const snapshot = await putQwenOnDisk();
      const voice = voiceFor(ALLOWED);

      await voice.synthesize("One.", "en");
      await voice.synthesize("Two.", "en");
      await voice.rest(); // as after a quiet spell: the next sentence starts a fresh server
      await voice.synthesize("Three.", "en");

      expect(await loads()).toEqual([
        { load: snapshot, localFilesOnly: true },
        { load: snapshot, localFilesOnly: true },
      ]);
      expect(await networkCalls()).toEqual([]);
    },
    testLimit(15_000),
  );

  it.skipIf(!PYTHON.run)(
    "with the yes and no model yet, it is fetched once and then loaded from its folder",
    async () => {
      PYTHON.require();
      const voice = voiceFor(ALLOWED);
      const fetched = join(dir, "voice-hf", REPO_DIR, "snapshots", FETCHED_COMMIT);

      await voice.synthesize("Hello.", "en");
      await voice.rest();
      await voice.synthesize("Hello again.", "en");

      expect(await networkCalls()).toEqual([
        { network: "snapshot_download", repo: "Qwen/Qwen3-TTS-12Hz-0.6B-Base" },
      ]);
      expect(await loads()).toEqual([
        { load: fetched, localFilesOnly: true },
        { load: fetched, localFilesOnly: true },
      ]);
    },
    testLimit(15_000),
  );

  it.skipIf(!PYTHON.run)(
    "a copy with a file missing is fetched again with the yes, and reported, not fetched, when offline",
    async () => {
      PYTHON.require();
      const snapshot = await putQwenOnDisk({ weights: false });

      vi.stubEnv("HF_HUB_OFFLINE", "1"); // the user's own setting, passed on with the yes
      await expect(voiceFor(ALLOWED).synthesize("Hello.", "en")).rejects.toThrow(
        /^OSError: .*does not appear to have a file named model\.safetensors$/,
      );
      expect(await networkCalls()).toEqual([]);

      vi.stubEnv("HF_HUB_OFFLINE", undefined);
      const audio = await voiceFor(ALLOWED).synthesize("Hello.", "en");

      expect(audio.samples).toHaveLength(3);
      expect(await networkCalls()).toEqual([
        { network: "snapshot_download", repo: "Qwen/Qwen3-TTS-12Hz-0.6B-Base" },
      ]);
      expect(await loads()).toEqual([
        { load: snapshot, localFilesOnly: true },
        { load: snapshot, localFilesOnly: true },
        {
          load: join(dir, "voice-hf", REPO_DIR, "snapshots", FETCHED_COMMIT),
          localFilesOnly: true,
        },
      ]);
    },
    testLimit(15_000),
  );
});

/** Runs the real design.py as its README says to, with the model cache at `voice-hf`. */
async function design(): Promise<string> {
  const out = join(dir, "designed");
  await runFile(
    "python3",
    [DESIGN_SCRIPT, "--out", out, "--name", "mine", "--describe", "A bright, cheerful voice."],
    { env: { ...process.env, HF_HOME: join(dir, "voice-hf") } },
  );
  return readFile(join(out, "mine.wav"), "utf8");
}

describe("the voice designer loads its model from the copy on this computer too", () => {
  it.skipIf(!PYTHON.run)(
    "told to stay offline, it designs a voice from the copy on disk",
    async () => {
      PYTHON.require();
      const snapshot = await putQwenOnDisk({ repoDir: DESIGN_REPO_DIR });
      vi.stubEnv("HF_HUB_OFFLINE", "1");

      expect(await design()).toBe("24000 [0.25, -0.5, 0.75]");
      expect(await loads()).toEqual([{ load: snapshot, localFilesOnly: true }]);
      expect(await networkCalls()).toEqual([]);
    },
    testLimit(15_000),
  );

  it.skipIf(!PYTHON.run)(
    "with the network on and the model already here, it asks huggingface.co nothing",
    async () => {
      PYTHON.require();
      const snapshot = await putQwenOnDisk({ repoDir: DESIGN_REPO_DIR });

      await design();

      expect(await loads()).toEqual([{ load: snapshot, localFilesOnly: true }]);
      expect(await networkCalls()).toEqual([]);
    },
    testLimit(15_000),
  );

  it.skipIf(!PYTHON.run)(
    "with no copy yet, it is fetched once and loaded from its folder",
    async () => {
      PYTHON.require();

      await design();

      expect(await networkCalls()).toEqual([{ network: "snapshot_download", repo: DESIGN_REPO }]);
      expect(await loads()).toEqual([
        {
          load: join(dir, "voice-hf", DESIGN_REPO_DIR, "snapshots", FETCHED_COMMIT),
          localFilesOnly: true,
        },
      ]);
    },
    testLimit(15_000),
  );
});
