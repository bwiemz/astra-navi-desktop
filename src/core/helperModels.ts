import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  D_FINE_PIN,
  GTA1_7B_PIN,
  HELPER_HUB_PINS,
  HUB_MODEL_PINS,
  isOptInVoiceModelPinVerified,
  MDEBERTA_V3_XNLI_PIN,
  NIGHTWATCH_0_8B_PIN,
  NLI_DEBERTA_V3_XSMALL_PIN,
  OMNIPARSER_ICON_DETECT_V3_SEAM,
  OPENCUA_7B_PIN,
  PYKEIO_ORT_PIN,
  RF_DETR_PIN,
  SMART_TURN_V3_PIN,
  SMOLVLM2_256M_PIN,
  SMOLVLM2_500M_PIN,
  UI_TARS_1_5_7B_PIN,
  type HubPinnedRepo,
  type OptInGroundingModelPin,
  type OptInReflexModelPin,
  type OptInVoiceModelId,
} from "./hubModelPins.ts";

/**
 * The helper models: small models beside her brain that are fetched from Hugging Face the
 * first time they are needed. None is fetched until the user says yes to that one
 * (`config.helperModels.<key>`); turning on the feature that uses it is not that yes. A copy
 * already on this computer is used without asking, since reading it sends nothing.
 *
 * For each: the repository, the files its loader reads (the ones a download fetches, and the
 * ones that must be here for it to count as on disk), and the words that say what it is for.
 * Sizes are added up from the pinned sizes of those files (`hubModelPins.ts`), so what the
 * user is asked about is what would be downloaded.
 */

export const HELPER_MODEL_KEYS = [
  "recall",
  "florence2",
  "moonshine",
  "whisper",
  "vad",
  "kokoro",
  "qwenTts",
  "nliSpanVerifier",
] as const;
export type HelperModelKey = (typeof HELPER_MODEL_KEYS)[number];

export function isHelperModelKey(value: unknown): value is HelperModelKey {
  return typeof value === "string" && (HELPER_MODEL_KEYS as readonly string[]).includes(value);
}

export interface HelperModelSpec {
  /** The repository on Hugging Face. */
  repo: string;
  /** What the model is called where the user reads about it. */
  name: string;
  /** What she uses it for, as the end of "It ...". */
  purpose: string;
  /** What she does while it is not here. */
  without: string;
  /**
   * The files the loader reads, relative to `<cacheDir>/<repo>/`. Null for the one model that
   * is not fetched by this program: the optional Python voice downloads its own (see
   * `fullVoice.ts`), into the Hugging Face cache layout, unpinned.
   */
  files: readonly string[] | null;
  /** For a model without pinned files: roughly what its publisher's download weighs. */
  approxBytes?: number;
  /** Optional explicit commit revision SHA (when surfaced directly on the catalog entry). */
  revision?: string;
  /** Optional SPDX license identifier (e.g. `Apache-2.0`). */
  spdxLicense?: string;
  /** Optional primary ONNX weight SHA-256 digest. */
  onnxSha256?: string;
  /** Optional primary ONNX weight byte length. */
  onnxBytes?: number;
}

const TOKENIZER = ["tokenizer.json", "tokenizer_config.json"] as const;

export const HELPER_MODELS: Readonly<Record<HelperModelKey, HelperModelSpec>> = {
  recall: {
    repo: "Xenova/multilingual-e5-small",
    name: "multilingual-e5-small",
    purpose: "finds her notes by meaning",
    without: "she finds notes by their words only",
    files: ["config.json", ...TOKENIZER, "onnx/model_quantized.onnx"],
  },
  florence2: {
    repo: "onnx-community/Florence-2-base-ft",
    name: "Florence-2",
    purpose: "describes what a picture of the screen shows",
    without: "she reads only the text on the screen",
    files: [
      "config.json",
      "generation_config.json",
      "preprocessor_config.json",
      ...TOKENIZER,
      "onnx/embed_tokens_fp16.onnx",
      "onnx/vision_encoder_fp16.onnx",
      "onnx/encoder_model_q4.onnx",
      "onnx/decoder_model_merged_q4.onnx",
    ],
  },
  moonshine: {
    repo: "onnx-community/moonshine-base-ONNX",
    name: "Moonshine Base",
    purpose: "turns what you say in English into words",
    without: "she cannot hear you speak English",
    files: [
      "config.json",
      "generation_config.json",
      "preprocessor_config.json",
      ...TOKENIZER,
      "onnx/encoder_model_quantized.onnx",
      "onnx/decoder_model_merged_quantized.onnx",
    ],
  },
  whisper: {
    repo: "onnx-community/whisper-small",
    name: "Whisper Small",
    purpose:
      "turns speech in other languages, what the PC played and a phone's voice note into words",
    without: "she cannot hear those",
    files: [
      "config.json",
      "generation_config.json",
      "preprocessor_config.json",
      ...TOKENIZER,
      "onnx/encoder_model.onnx",
      "onnx/decoder_model_merged_quantized.onnx",
    ],
  },
  vad: {
    repo: "onnx-community/silero-vad",
    name: "Silero VAD",
    purpose: "tells when someone is speaking into the microphone",
    without: "she cannot listen to the microphone",
    files: ["onnx/model.onnx"],
  },
  kokoro: {
    repo: "onnx-community/Kokoro-82M-v1.0-ONNX",
    name: "Kokoro-82M",
    purpose: "is her built-in voice",
    without: "her replies are text only",
    files: ["config.json", ...TOKENIZER, "onnx/model_quantized.onnx"],
  },
  qwenTts: {
    repo: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    name: "Qwen3-TTS",
    purpose: "is the optional designed voice (the Python voice environment)",
    without: "the designed voice cannot start",
    files: null,
    // Not pinned to a commit or a digest; what its set-up script says it weighs.
    approxBytes: 2_500_000_000,
  },
  nliSpanVerifier: {
    repo: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
    name: "nli-deberta-v3-xsmall-ONNX",
    revision: NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
    spdxLicense: NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense,
    onnxSha256: NLI_DEBERTA_V3_XSMALL_PIN.onnx.sha256,
    onnxBytes: NLI_DEBERTA_V3_XSMALL_PIN.onnx.size,
    purpose: "verifies reply spans on CPU against tool receipts and turn evidence",
    without: "she verifies claims with deterministic receipt and lexical checks only",
    files: [
      NLI_DEBERTA_V3_XSMALL_PIN.config.filePath,
      NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.filePath,
      NLI_DEBERTA_V3_XSMALL_PIN.tokenizerConfig.filePath,
      NLI_DEBERTA_V3_XSMALL_PIN.specialTokensMap.filePath,
      NLI_DEBERTA_V3_XSMALL_PIN.onnx.filePath,
    ],
  },
};

function defaultHelperPins(): Readonly<Record<string, HubPinnedRepo>> {
  const nliPin = HELPER_HUB_PINS[NLI_DEBERTA_V3_XSMALL_PIN.hfRepo];
  return nliPin
    ? { ...HUB_MODEL_PINS, [NLI_DEBERTA_V3_XSMALL_PIN.hfRepo]: nliPin }
    : HUB_MODEL_PINS;
}

/** The bytes a download of this model fetches: the pinned sizes of its files, added up. */
export function helperModelBytes(
  key: HelperModelKey,
  pins: Readonly<Record<string, HubPinnedRepo>> = defaultHelperPins(),
): number {
  const spec = HELPER_MODELS[key];
  if (spec.files === null) return spec.approxBytes ?? 0;
  const pin = Object.hasOwn(pins, spec.repo) ? pins[spec.repo] : undefined;
  if (!pin) throw new Error(`${spec.repo} has no pinned revision.`);
  let total = 0;
  for (const file of spec.files) {
    const pinned = Object.hasOwn(pin.files, file) ? pin.files[file] : undefined;
    if (!pinned) throw new Error(`${spec.repo}/${file} is not a file of the pinned commit.`);
    total += pinned.size;
  }
  return total;
}

/** The size in whole megabytes (10^6 bytes), at least 1. */
export function helperModelSizeMb(key: HelperModelKey): number {
  return Math.max(1, Math.round(helperModelBytes(key) / 1_000_000));
}

/** "about 360 MB", or "about 2.5 GB" from a thousand megabytes up. */
export function aboutSize(megabytes: number): string {
  return megabytes >= 1000 ? `about ${(megabytes / 1000).toFixed(1)} GB` : `about ${megabytes} MB`;
}

/** Where the Python voice's own download is kept, in the Hugging Face cache layout. */
function hfCacheSnapshots(cacheDir: string, repo: string): string {
  return join(cacheDir, "hub", `models--${repo.replaceAll("/", "--")}`, "snapshots");
}

/**
 * Whether every file the model's loader reads is in the cache folder. For the transformers.js
 * models that is `<cacheDir>/<repo>/<file>`, each at the size its pin states: a file cut short,
 * or one left by a version that fetched another commit, does not count. Whether each matches
 * its digest is checked when it is loaded (reading it all here would take seconds). For the
 * Python voice, `cacheDir` is its Hugging Face cache (`HF_HOME`), and a finished snapshot
 * counts.
 */
export function helperModelOnDisk(
  key: HelperModelKey,
  cacheDir: string,
  files: readonly string[] | null = HELPER_MODELS[key].files,
  pins: Readonly<Record<string, HubPinnedRepo>> = defaultHelperPins(),
): boolean {
  const spec = HELPER_MODELS[key];
  if (files === null) return pythonVoiceModelOnDisk(cacheDir, spec.repo);
  const pin = Object.hasOwn(pins, spec.repo) ? pins[spec.repo] : undefined;
  if (!pin) return false;
  return files.every((file) => {
    const pinned = Object.hasOwn(pin.files, file) ? pin.files[file] : undefined;
    if (!pinned) return false;
    try {
      return statSync(join(cacheDir, ...spec.repo.split("/"), file)).size === pinned.size;
    } catch {
      return false;
    }
  });
}

/**
 * Whether the Python voice has a finished download of its model: a snapshot holding weights,
 * and no file left half-fetched. Its files are not pinned, so this is as much as can be told
 * without loading it; a download that stopped between two files still counts.
 */
function pythonVoiceModelOnDisk(cacheDir: string, repo: string): boolean {
  try {
    const snapshots = hfCacheSnapshots(cacheDir, repo);
    const blobs = join(snapshots, "..", "blobs");
    let halfFetched = false;
    try {
      halfFetched = readdirSync(blobs).some((name) => name.endsWith(".incomplete"));
    } catch {
      // No blobs folder: a snapshot copied here by hand, with the files themselves in it.
    }
    if (halfFetched) return false;
    return readdirSync(snapshots).some((name) =>
      readdirSync(join(snapshots, name)).some((file) => /\.(safetensors|bin|pt)$/.test(file)),
    );
  } catch {
    return false;
  }
}

/** "Florence-2", "Silero VAD and Moonshine Base", "A, B and C". */
function namesOf(keys: readonly HelperModelKey[]): string {
  const names = keys.map((key) => HELPER_MODELS[key].name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1] ?? ""}`;
}

/** How to say yes from a terminal. */
export function helperDownloadCommand(keys: readonly HelperModelKey[]): string {
  return `astra models helpers download ${keys.join(" ")}`;
}

/**
 * The question, in the words every place that asks it uses: how much would be downloaded,
 * from where, and where to say yes. Nothing is fetched before that.
 */
export function helperDownloadQuestion(keys: readonly HelperModelKey[]): string {
  const megabytes = keys.reduce((sum, key) => sum + helperModelSizeMb(key), 0);
  return (
    `This needs a one-time download of ${aboutSize(megabytes)} from Hugging Face. ` +
    `Allow it in Settings under "Helper models", or run \`${helperDownloadCommand(keys)}\`.`
  );
}

/**
 * Thrown instead of fetching a helper model the user has not allowed. `what` names what was
 * being done ("Describing the screen"), so the message stands on its own wherever it is shown.
 */
export class HelperModelNotDownloadedError extends Error {
  readonly keys: readonly HelperModelKey[];

  constructor(what: string, keys: readonly HelperModelKey[]) {
    const missing = namesOf(keys);
    super(
      `${what} needs ${missing}, which ${keys.length === 1 ? "is" : "are"} not on this ` +
        `computer. ${helperDownloadQuestion(keys)}`,
    );
    this.name = "HelperModelNotDownloadedError";
    this.keys = [...keys];
  }
}

/** `HelperModelNotDownloadedError`, told by name so a caller need not share this module's copy. */
export function isHelperModelNotDownloaded(error: unknown): error is HelperModelNotDownloadedError {
  return error instanceof Error && error.name === "HelperModelNotDownloadedError";
}

/** Whether a helper model may be fetched: the user's yes for that one. Never by default. */
export type MayDownloadHelper = (key: HelperModelKey) => boolean;

export const NEVER_DOWNLOAD: MayDownloadHelper = () => false;

/**
 * The models among `keys` that are neither on this computer nor allowed to be fetched. A
 * loader refuses while this is not empty, before the model library is asked for anything.
 */
export function helperModelsMissing(
  keys: readonly HelperModelKey[],
  cacheDir: string,
  mayDownload: MayDownloadHelper,
  filesOf?: (key: HelperModelKey) => readonly string[] | null,
): HelperModelKey[] {
  return keys.filter(
    (key) => !mayDownload(key) && !helperModelOnDisk(key, cacheDir, filesOf?.(key)),
  );
}

export type HelperModelState =
  /** Every file is here: it loads without asking and without fetching. */
  | "on-disk"
  /** Not here, and not allowed: nothing is fetched, and what needs it says so. */
  | "not-downloaded"
  /** Allowed, not here yet: it is fetched now or the next time it is needed. */
  | "allowed"
  | "downloading"
  /** Allowed, and the last download failed. */
  | "failed";

/** One helper model as shown in Settings, the CLI and `model.helper.status`. */
export interface HelperModelStatus {
  key: HelperModelKey;
  name: string;
  repo: string;
  purpose: string;
  without: string;
  sizeMb: number;
  /** False for the one model whose size is its publisher's, not a pinned one. */
  sizePinned: boolean;
  /** The user's yes to fetching it from Hugging Face. */
  downloadAllowed: boolean;
  onDisk: boolean;
  state: HelperModelState;
  detail: string;
}

export interface HelperModelProgress {
  downloading: boolean;
  failure: string | null;
}

/** Where each helper model's files are kept. */
export interface HelperModelDirs {
  /** `<models>/speech`: the transformers.js models. */
  hub: string;
  /** `<models>/voice-hf`: the Python voice's own Hugging Face cache. */
  pythonVoice: string;
}

export function describeHelperModel(
  key: HelperModelKey,
  allowed: boolean,
  dirs: HelperModelDirs,
  progress: HelperModelProgress = { downloading: false, failure: null },
): HelperModelStatus {
  const spec = HELPER_MODELS[key];
  const sizeMb = helperModelSizeMb(key);
  const onDisk = helperModelOnDisk(key, spec.files === null ? dirs.pythonVoice : dirs.hub);
  const state: HelperModelState = onDisk
    ? "on-disk"
    : progress.downloading
      ? "downloading"
      : !allowed
        ? "not-downloaded"
        : progress.failure !== null
          ? "failed"
          : "allowed";
  const size = `${aboutSize(sizeMb)} from Hugging Face`;
  const detail =
    state === "on-disk"
      ? `${spec.name} is on this computer. It ${spec.purpose}.`
      : state === "downloading"
        ? `${spec.name} is downloading (${size}).`
        : state === "not-downloaded"
          ? `${spec.name} is not on this computer and has not been allowed to download, so ${spec.without}. It ${spec.purpose}. Allow it (${size}) in Settings or with \`${helperDownloadCommand([key])}\`.`
          : state === "failed"
            ? `${spec.name} could not be downloaded (${progress.failure ?? "unknown"}), so ${spec.without}. Try again in Settings or with \`${helperDownloadCommand([key])}\`.`
            : spec.files === null
              ? `${spec.name} is allowed and downloads (${size}) the first time the designed voice speaks.`
              : `${spec.name} is allowed and downloads (${size}) the next time it is needed.`;
  return {
    key,
    name: spec.name,
    repo: spec.repo,
    purpose: spec.purpose,
    without: spec.without,
    sizeMb,
    sizePinned: spec.files !== null,
    downloadAllowed: allowed,
    onDisk,
    state,
    detail,
  };
}

// --- Phase 4 Track 2: Opt-In Voice Endpointing & Streaming ASR Helper Metadata ---

export const OPT_IN_VOICE_HELPER_KEYS = ["smartTurnV3", "moonshineV2Streaming"] as const;
export type OptInVoiceHelperKey = (typeof OPT_IN_VOICE_HELPER_KEYS)[number];

export interface OptInVoiceHelperSpec {
  readonly key: OptInVoiceHelperKey;
  readonly pinId: OptInVoiceModelId;
  readonly name: string;
  readonly repo: string;
  readonly spdxLicense: string;
  readonly revision?: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly cpuFile?: { readonly filePath: string; readonly size: number; readonly sha256: string };
  readonly gpuFile?: { readonly filePath: string; readonly size: number; readonly sha256: string };
  readonly purpose: string;
  readonly without: string;
  readonly approxBytes: number;
  readonly defaultEnabled: false;
}

/**
 * Metadata for optional voice ONNX accelerators (`smart-turn-v3` int8 endpointing — verified
 * upstream pin in Phase v7.0 — and Moonshine v2 streaming). Kept separate from `HELPER_MODEL_KEYS`
 * so core config keys and `HUB_MODEL_PINS` stay strictly synchronized with `npm run check:model-sizes`.
 */
export const OPT_IN_VOICE_HELPER_SPECS: Readonly<Record<OptInVoiceHelperKey, OptInVoiceHelperSpec>> =
  {
    smartTurnV3: {
      key: "smartTurnV3",
      pinId: "smart-turn-v3-int8",
      name: "Pipecat Smart Turn v3 (int8)",
      repo: SMART_TURN_V3_PIN.hfRepo,
      spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
      revision: SMART_TURN_V3_PIN.hfRevision,
      githubRepo: SMART_TURN_V3_PIN.githubRepo,
      githubRevision: SMART_TURN_V3_PIN.githubRevision,
      cpuFile: SMART_TURN_V3_PIN.cpu,
      gpuFile: SMART_TURN_V3_PIN.gpu,
      purpose: "scores conversational turn completion on 180 ms pauses for sub-500ms voice replies",
      without: "she uses the built-in zero-dependency prosody and lexical endpointing fallback",
      approxBytes: SMART_TURN_V3_PIN.cpu.size,
      defaultEnabled: false,
    },
    moonshineV2Streaming: {
      key: "moonshineV2Streaming",
      pinId: "moonshine-v2-streaming-small",
      name: "Moonshine v2 Streaming Small",
      repo: "UsefulSensors/moonshine-streaming-small",
      spdxLicense: "MIT",
      purpose: "streams incremental English speech partials in bounded sliding windows",
      without: "she uses Moonshine Base ONNX with bounded sliding-window streaming",
      approxBytes: 98_000_000,
      defaultEnabled: false,
    },
  };

export interface OptInVoiceHelperStatus {
  key: OptInVoiceHelperKey;
  pinId: OptInVoiceModelId;
  name: string;
  repo: string;
  sizeMb: number;
  upstreamPinVerified: boolean;
  fallbackActive: boolean;
  detail: string;
}

/** Returns honest, fail-closed status for optional Phase 4 voice ONNX accelerators. */
export function describeOptInVoiceHelper(
  key: OptInVoiceHelperKey,
  options: { byoVerifiedOnDisk?: boolean } = {},
): OptInVoiceHelperStatus {
  const spec = OPT_IN_VOICE_HELPER_SPECS[key];
  const verified = isOptInVoiceModelPinVerified(spec.pinId);
  const sizeMb = Math.max(1, Math.round(spec.approxBytes / 1_000_000));
  const fallbackActive = options.byoVerifiedOnDisk !== true && !verified;
  const detail =
    options.byoVerifiedOnDisk === true
      ? `${spec.name} is verified locally on disk. It ${spec.purpose}.`
      : verified
        ? `${spec.name} (${aboutSize(sizeMb)}) is available for opt-in download.`
        : `${spec.name} uses an unverified upstream pin, so remote download stays blocked and ${spec.without}.`;
  return {
    key,
    pinId: spec.pinId,
    name: spec.name,
    repo: spec.repo,
    sizeMb,
    upstreamPinVerified: verified,
    fallbackActive,
    detail,
  };
}

// --- Phase v7.1 & v7.3: Pinned CPU NLI Helper Metadata (`MIT` / `Apache-2.0`) ---

export const OPT_IN_NLI_HELPER_KEYS = ["mdebertaV3Xnli", "nliDebertaV3Xsmall"] as const;
export type OptInNliHelperKey = (typeof OPT_IN_NLI_HELPER_KEYS)[number];

export interface OptInNliHelperSpec {
  readonly key: OptInNliHelperKey;
  readonly pinId: string;
  readonly name: string;
  readonly repo: string;
  readonly upstreamBaseRepo?: string;
  readonly spdxLicense: "MIT" | "Apache-2.0";
  readonly revision: string;
  readonly localSubdir: string;
  readonly onnxFile: { readonly filePath: string; readonly size: number; readonly sha256: string };
  readonly tokenizerFile: { readonly filePath: string; readonly size: number; readonly sha256: string };
  readonly configFile: { readonly filePath: string; readonly size: number; readonly sha256: string };
  readonly purpose: string;
  readonly without: string;
  readonly approxBytes: number;
  readonly hotPathAllowed: boolean;
}

/**
 * Cryptographically pinned CPU NLI helpers:
 * - `mdebertaV3Xnli`: `MoritzLaurer/mDeBERTa-v3-base-mnli-xnli` (`MIT`, commit
 *   `8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c`) for memory writes & idle dreaming (`hotPathAllowed: false`).
 * - `nliDebertaV3Xsmall`: `onnx-community/nli-deberta-v3-xsmall-ONNX` (base
 *   `cross-encoder/nli-deberta-v3-xsmall`, `Apache-2.0`, commit `e8b96a58cbfed9e8d43932208db32a2a74a98e51`)
 *   for real `< 150 MB` RAM, `<= 25 ms` CPU p95 `CpuSpanVerifier` span verification (`hotPathAllowed: true`).
 */
export const OPT_IN_NLI_HELPER_SPECS: Readonly<Record<OptInNliHelperKey, OptInNliHelperSpec>> = {
  mdebertaV3Xnli: {
    key: "mdebertaV3Xnli",
    pinId: MDEBERTA_V3_XNLI_PIN.id,
    name: "mDeBERTa-v3-base MNLI-XNLI (int8)",
    repo: MDEBERTA_V3_XNLI_PIN.hfRepo,
    spdxLicense: MDEBERTA_V3_XNLI_PIN.spdxLicense,
    revision: MDEBERTA_V3_XNLI_PIN.hfRevision,
    localSubdir: "nli/mdeberta-v3-base-mnli-xnli",
    onnxFile: MDEBERTA_V3_XNLI_PIN.onnx,
    tokenizerFile: MDEBERTA_V3_XNLI_PIN.tokenizer,
    configFile: MDEBERTA_V3_XNLI_PIN.config,
    purpose:
      "verifies cross-lingual EN/JA/ZH entailment and contradiction during memory writes and idle dreaming",
    without:
      "she verifies cross-script memory writes with Hepburn/Pinyin rules and multilingual-e5-small embeddings",
    approxBytes:
      MDEBERTA_V3_XNLI_PIN.onnx.size +
      MDEBERTA_V3_XNLI_PIN.tokenizer.size +
      MDEBERTA_V3_XNLI_PIN.config.size,
    hotPathAllowed: false,
  },
  nliDebertaV3Xsmall: {
    key: "nliDebertaV3Xsmall",
    pinId: NLI_DEBERTA_V3_XSMALL_PIN.id,
    name: "NLI DeBERTa-v3-xsmall (int8 ONNX)",
    repo: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
    upstreamBaseRepo: NLI_DEBERTA_V3_XSMALL_PIN.upstreamBaseRepo,
    spdxLicense: NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense,
    revision: NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
    localSubdir: "nli/nli-deberta-v3-xsmall-onnx",
    onnxFile: NLI_DEBERTA_V3_XSMALL_PIN.onnx,
    tokenizerFile: NLI_DEBERTA_V3_XSMALL_PIN.tokenizer,
    configFile: NLI_DEBERTA_V3_XSMALL_PIN.config,
    purpose:
      "verifies reply spans against tool receipts and turn evidence on CPU (< 150 MB RAM, <= 25 ms p95)",
    without:
      "she verifies reply spans with deterministic receipt and lexical matching only",
    approxBytes:
      NLI_DEBERTA_V3_XSMALL_PIN.onnx.size +
      NLI_DEBERTA_V3_XSMALL_PIN.tokenizer.size +
      NLI_DEBERTA_V3_XSMALL_PIN.tokenizerConfig.size +
      NLI_DEBERTA_V3_XSMALL_PIN.specialTokensMap.size +
      NLI_DEBERTA_V3_XSMALL_PIN.config.size,
    hotPathAllowed: true,
  },
};

/** Checks whether the pinned NLI ONNX model & tokenizer exist at exact pinned byte sizes on disk. */
export function optInNliHelperOnDisk(key: OptInNliHelperKey, modelsRootDir: string): boolean {
  const spec = OPT_IN_NLI_HELPER_SPECS[key];
  const baseDir = join(modelsRootDir, ...spec.localSubdir.split("/"));
  const required = [spec.onnxFile, spec.tokenizerFile, spec.configFile];
  return required.every((f) => {
    try {
      return statSync(join(baseDir, ...f.filePath.split("/"))).size === f.size;
    } catch {
      return false;
    }
  });
}
// --- Phase v7.1 Track 2: SPDX-Audited Opt-In Visual Episodic & PII ONNX Helper Metadata ---

export const OPT_IN_VISUAL_MEMORY_HELPER_KEYS = [
  "glinerMultiPiiApache",
  "siglip2BaseVision",
  "nvidiaGlinerPiiByo",
] as const;
export type OptInVisualMemoryHelperKey = (typeof OPT_IN_VISUAL_MEMORY_HELPER_KEYS)[number];

export interface OptInVisualMemoryHelperSpec {
  readonly key: OptInVisualMemoryHelperKey;
  readonly name: string;
  readonly repo: string;
  readonly upstreamBaseRepo: string;
  readonly upstreamBaseRevision: string;
  readonly revision: string;
  readonly spdxLicense: string;
  readonly optInByo: boolean;
  readonly recommended: boolean;
  readonly defaultEnabled: false;
  readonly purpose: string;
  readonly without: string;
  readonly onnxFile: {
    readonly filePath: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
}

/**
 * Verbatim SPDX-audited metadata for optional Phase v7.1 Visual Episodic Memory ONNX helpers.
 * - Default CPU ONNX PII scrubber (`onnx-community/gliner_multi_pii-v1`, base `urchade/gliner_multi_pii-v1`)
 *   and optional visual embedder (`onnx-community/siglip2-base-patch16-224-ONNX`, base `google/siglip2-base-patch16-224`)
 *   are strictly `Apache-2.0`.
 * - `nvidia/gliner-PII` uses `NVIDIA-Open-Model-License` and is strictly marked
 *   `optInByo: true, recommended: false` per `catalogPinning.ts` policy.
 * - Kept separate from `HELPER_MODEL_KEYS` so `HUB_MODEL_PINS` and `check:model-sizes` stay synchronized.
 */
export const OPT_IN_VISUAL_MEMORY_HELPER_SPECS: Readonly<
  Record<OptInVisualMemoryHelperKey, OptInVisualMemoryHelperSpec>
> = {
  glinerMultiPiiApache: {
    key: "glinerMultiPiiApache",
    name: "GLiNER Multi-PII v1 (INT8 ONNX)",
    repo: "onnx-community/gliner_multi_pii-v1",
    upstreamBaseRepo: "urchade/gliner_multi_pii-v1",
    upstreamBaseRevision: "1fcf13e85f4eef5394e1fcd406cf2ca9ea82351d",
    revision: "2e0397a7e8a250d76c37122232b3cbde42c8d629",
    spdxLicense: "Apache-2.0",
    optInByo: false,
    recommended: true,
    defaultEnabled: false,
    purpose: "runs secondary local CPU NER PII scrubbing before writing visual episodic history",
    without: "she runs the built-in deterministic Luhn, IBAN, JWT, API-key, OTP, SSN, and secret scrubbers",
    onnxFile: {
      filePath: "onnx/model_int8.onnx",
      size: 349_120_924,
      sha256: "3efb3b91aef91ae11cd781126133063a33a2ffd7787ec73057bbd57a9781a7ab",
    },
  },
  siglip2BaseVision: {
    key: "siglip2BaseVision",
    name: "SigLIP 2 Base Patch16-224 Vision (INT8 ONNX)",
    repo: "onnx-community/siglip2-base-patch16-224-ONNX",
    upstreamBaseRepo: "google/siglip2-base-patch16-224",
    upstreamBaseRevision: "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2",
    revision: "dedd1e35000301332db9d8d769b3c0f9d5af72ad",
    spdxLicense: "Apache-2.0",
    optInByo: false,
    recommended: true,
    defaultEnabled: false,
    purpose: "computes local Apache-2.0 visual semantic embeddings for opt-in episodic recall",
    without: "she uses accessibility-first redacted text embeddings with zero raw screenshots",
    onnxFile: {
      filePath: "onnx/vision_model_int8.onnx",
      size: 94_553_333,
      sha256: "0dd31785a2713f1113ef2272472165c69d580473dae38d7b47568ac587795e70",
    },
  },
  nvidiaGlinerPiiByo: {
    key: "nvidiaGlinerPiiByo",
    name: "NVIDIA GLiNER-PII (BYO Opt-In Only)",
    repo: "nvidia/gliner-PII",
    upstreamBaseRepo: "nvidia/gliner-PII",
    upstreamBaseRevision: "bd23e8ef4425fd04e34c5204ab49ffaa706eae79",
    revision: "bd23e8ef4425fd04e34c5204ab49ffaa706eae79",
    spdxLicense: "NVIDIA-Open-Model-License",
    optInByo: true,
    recommended: false,
    defaultEnabled: false,
    purpose: "optional BYO PII NER model under NVIDIA Open Model License (never default/recommended)",
    without: "she uses the Apache-2.0 GLiNER Multi-PII v1 model and deterministic PII scrubbers",
    onnxFile: null,
  },
};

// --- Phase v7.2 Track 1: SPDX-Audited Opt-In Visual Grounding Helper Metadata ---

export const OPT_IN_GROUNDING_HELPER_KEYS = [
  "gta1_7b",
  "uiTars15_7b",
  "openCua7b",
  "omniParserIconDetectV3",
] as const;
export type OptInGroundingHelperKey = (typeof OPT_IN_GROUNDING_HELPER_KEYS)[number];

export interface OptInGroundingHelperSpec {
  readonly key: OptInGroundingHelperKey;
  readonly pin: OptInGroundingModelPin;
  readonly localSubdir: string;
  readonly purpose: string;
  readonly without: string;
  readonly approxBytes: number;
  readonly defaultEnabled: false;
}

/**
 * Cryptographically pinned Phase v7.2 visual grounding models (`GTA1-7B`, `UI-TARS-1.5-7B`,
 * `OpenCUA-7B`, and the `MIT`-only `OmniParser icon_detect_v3` seam). Kept separate from
 * `HELPER_MODEL_KEYS` so `HUB_MODEL_PINS` and `npm run check:model-sizes` stay synchronized.
 */
export const OPT_IN_GROUNDING_HELPER_SPECS: Readonly<
  Record<OptInGroundingHelperKey, OptInGroundingHelperSpec>
> = {
  gta1_7b: {
    key: "gta1_7b",
    pin: GTA1_7B_PIN,
    localSubdir: "grounding",
    purpose:
      "grounds small opaque-canvas UI icons and buttons at high accuracy via a dedicated Apache-2.0 7B GGUF sidecar",
    without:
      "she reuses the active Qwen3.5/Qwen3-VL Brain mmproj with 2-pass coarse-to-fine native-DPI cropping (+0 GB VRAM)",
    approxBytes:
      (GTA1_7B_PIN.ggufModel?.size ?? 0) + (GTA1_7B_PIN.mmprojFiles[0]?.size ?? 0),
    defaultEnabled: false,
  },
  uiTars15_7b: {
    key: "uiTars15_7b",
    pin: UI_TARS_1_5_7B_PIN,
    localSubdir: "grounding",
    purpose:
      "provides a secondary Apache-2.0 7B GUI grounding sidecar for dense desktop and web canvas widgets",
    without:
      "she reuses the active Qwen3.5/Qwen3-VL Brain mmproj with 2-pass coarse-to-fine native-DPI cropping (+0 GB VRAM)",
    approxBytes:
      (UI_TARS_1_5_7B_PIN.ggufModel?.size ?? 0) +
      (UI_TARS_1_5_7B_PIN.mmprojFiles[0]?.size ?? 0),
    defaultEnabled: false,
  },
  openCua7b: {
    key: "openCua7b",
    pin: OPENCUA_7B_PIN,
    localSubdir: "grounding",
    purpose:
      "offers an MIT-licensed 7B computer-use grounder after local convert_hf_to_gguf.py conversion",
    without: "she uses the active Brain mmproj 2-pass grounder or drop-in GTA1-7B / UI-TARS-1.5-7B GGUFs",
    approxBytes: 4_700_000_000,
    defaultEnabled: false,
  },
  omniParserIconDetectV3: {
    key: "omniParserIconDetectV3",
    pin: OMNIPARSER_ICON_DETECT_V3_SEAM,
    localSubdir: "grounding/som",
    purpose:
      "adds an MIT-only local CPU/NPU Set-of-Mark icon detector seam for opaque Blender/UE5/WebGL canvases",
    without: "she uses native OS accessibility trees plus 2-pass native-DPI visual grounding",
    approxBytes: 180_000_000,
    defaultEnabled: false,
  },
};

/** Checks whether a pinned opt-in grounding GGUF + mmproj pair exists at exact pinned sizes on disk. */
export function optInGroundingHelperOnDisk(
  key: OptInGroundingHelperKey,
  modelsRootDir: string,
): boolean {
  const spec = OPT_IN_GROUNDING_HELPER_SPECS[key];
  const gguf = spec.pin.ggufModel;
  if (!gguf) return false;
  const dir = join(modelsRootDir, ...spec.localSubdir.split("/"));
  const modelOk = (() => {
    try {
      return statSync(join(dir, gguf.fileName)).size === gguf.size;
    } catch {
      return false;
    }
  })();
  if (!modelOk) return false;
  if (spec.pin.mmprojFiles.length === 0) return true;
  return spec.pin.mmprojFiles.some((mm) => {
    try {
      return statSync(join(dir, mm.fileName)).size === mm.size;
    } catch {
      return false;
    }
  });
}

// --- Phase v7.5 Track 2: SPDX-Audited Opt-In Real-Time Reflex Helper Metadata ---

export const OPT_IN_REFLEX_HELPER_KEYS = [
  "rfDetr",
  "dFineN",
  "nightWatch08b",
  "smolVlm2_256m",
  "smolVlm2_500m",
  "pykeioOrt",
] as const;
export type OptInReflexHelperKey = (typeof OPT_IN_REFLEX_HELPER_KEYS)[number];

export interface OptInReflexHelperSpec {
  readonly key: OptInReflexHelperKey;
  readonly pin: OptInReflexModelPin;
  readonly localSubdir: string;
  readonly purpose: string;
  readonly without: string;
  readonly approxBytes: number;
  readonly defaultEnabled: false;
}

/**
 * Cryptographically pinned Phase v7.5 System-0/System-1 reflex models & runtime contracts.
 * Kept separate from `HELPER_MODEL_KEYS` so core `HUB_MODEL_PINS` and `check:model-sizes` stay synchronized.
 */
export const OPT_IN_REFLEX_HELPER_SPECS: Readonly<
  Record<OptInReflexHelperKey, OptInReflexHelperSpec>
> = {
  rfDetr: {
    key: "rfDetr",
    pin: RF_DETR_PIN,
    localSubdir: "reflex/rf-detr",
    purpose: "runs Apache-2.0 sub-5ms System-0 object detection (Nano/S/M/L & Seg) with CUDA Graphs",
    without: "she runs Tier-A declarative ReflexGraph ROI + optical flow + Kalman lead prediction",
    approxBytes: 118_000_000,
    defaultEnabled: false,
  },
  dFineN: {
    key: "dFineN",
    pin: D_FINE_PIN,
    localSubdir: "reflex/d-fine-n",
    purpose: "runs Apache-2.0 ONNX opset-17 sub-3ms System-0 detection on GPU or NPU",
    without: "she uses Tier-A ReflexGraph ROI + optical flow + Kalman lead prediction",
    approxBytes: 16_000_000,
    defaultEnabled: false,
  },
  nightWatch08b: {
    key: "nightWatch08b",
    pin: NIGHTWATCH_0_8B_PIN,
    localSubdir: "reflex/nightwatch-0.8b",
    purpose: "runs a 10-15 Hz Qwen3.5-0.8B visual watcher emitting Interrupt, Void, and Wake interventions",
    without: "she uses deterministic pre-commit ROI hash & local change-gate monitoring",
    approxBytes: 540_000_000,
    defaultEnabled: false,
  },
  smolVlm2_256m: {
    key: "smolVlm2_256m",
    pin: SMOLVLM2_256M_PIN,
    localSubdir: "reflex/smolvlm2-256m",
    purpose: "provides an ultra-light Apache-2.0 ONNX micro-VLM reflex fallback on 8-12 GB / edge systems",
    without: "she uses Qwen3.5-0.8B Action DSL or Tier-A ReflexGraph execution",
    approxBytes: SMOLVLM2_256M_PIN.onnxFile?.size ?? 77_366_473,
    defaultEnabled: false,
  },
  smolVlm2_500m: {
    key: "smolVlm2_500m",
    pin: SMOLVLM2_500M_PIN,
    localSubdir: "reflex/smolvlm2-500m",
    purpose: "provides a compact Apache-2.0 ONNX micro-VLM reflex fallback on 8-12 GB / edge systems",
    without: "she uses Qwen3.5-0.8B Action DSL or Tier-A ReflexGraph execution",
    approxBytes: SMOLVLM2_500M_PIN.onnxFile?.size ?? 205_328_508,
    defaultEnabled: false,
  },
  pykeioOrt: {
    key: "pykeioOrt",
    pin: PYKEIO_ORT_PIN,
    localSubdir: "reflex/runtime",
    purpose: "pins the MIT/Apache-2.0 Rust ONNX Runtime dynamic-binding reference for hands/astra-reflex",
    without: "hands/astra-reflex dynamically loads libonnxruntime via OrtGetApiBase",
    approxBytes: 1_500_000,
    defaultEnabled: false,
  },
};

/** Checks whether a pinned opt-in reflex ONNX file exists on disk at its exact pinned byte size. */
export function optInReflexHelperOnDisk(
  key: OptInReflexHelperKey,
  modelsRootDir: string,
): boolean {
  const spec = OPT_IN_REFLEX_HELPER_SPECS[key];
  const onnx = spec.pin.onnxFile;
  if (!onnx) return false;
  try {
    return statSync(join(modelsRootDir, ...spec.localSubdir.split("/"), ...onnx.filePath.split("/"))).size === onnx.size;
  } catch {
    return false;
  }
}
