/**
 * Keeps the desktop app from crashing when her brain's weights would go into llama.cpp's
 * "repack" buffer.
 *
 * In an Electron process (the desktop app, and its binary run as Node for the packaged daemon)
 * `malloc` is Chromium's PartitionAlloc. It deliberately crashes the process (SIGILL / SIGTRAP)
 * on an aligned allocation of about 1 GiB or more. Measured on Electron 45: 1023 MiB allocates
 * and 1024 MiB crashes in the app; plain Node allocates 4 GiB.
 *
 * llama.cpp (node-llama-cpp 3.22) copies the weights it runs on the processor into one repack
 * buffer through `posix_memalign`, but only when it has no CUDA or Vulkan device: with one, those
 * weights stay mapped from the file, or go to the device's pinned memory. Measured with CUDA at 0
 * and 16 of 33 layers on the card: no repack buffer. So it appears when node-llama-cpp runs
 * without a graphics card, and with Metal, which has no pinned memory of its own. For the small
 * brain on the processor it is 1297.97 MiB, exactly its Q4_K layer weights, and the whole app goes
 * down. Here such a load is not started, and she says why instead. Plain Node has no such limit,
 * so there nothing is checked.
 */
import { stat } from "node:fs/promises";
import type * as NodeLlamaCpp from "node-llama-cpp";
import type { Llama, LlamaModelOptions } from "node-llama-cpp";
import { BRAIN_MODELS } from "./models.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/**
 * The largest repack buffer a load may need in an Electron process. The edge is 1 GiB; this
 * stays clear of it, in the app and the packaged daemon alike.
 */
export const CPU_WEIGHTS_LIMIT_BYTES = 960 * MIB;

/**
 * Free graphics memory beyond the file's size at which a load is taken to fit on the card
 * whole, so nothing needs working out. Generous: the working space and its cache fit in it.
 */
const FULL_FIT_HEADROOM_BYTES = 4 * GIB;

/** True in an Electron process, where `malloc` is Chromium's (see above), in either mode. */
export function underChromiumAllocator(
  versions: Readonly<Record<string, string | undefined>> = process.versions,
): boolean {
  return typeof versions["electron"] === "string";
}

/**
 * True when llama.cpp puts the weights it runs on the processor into its repack buffer: without
 * a graphics card, or with Metal. CUDA and Vulkan offer pinned memory, which llama.cpp prefers.
 */
export function usesRepackBuffer(gpu: Llama["gpu"]): boolean {
  return gpu === false || gpu === "metal";
}

/**
 * The weight types llama.cpp's processor code may repack (ggml-cpu/repack.cpp), by ggml type id,
 * as [bytes, weights] per block (ggml-common.h). Which of them it repacks depends on the processor
 * (on a Zen 4, only Q4_K), so all are counted.
 */
const REPACKABLE_BLOCKS: ReadonlyMap<number, readonly [bytes: number, weights: number]> = new Map([
  [2, [18, 32]], // Q4_0
  [8, [34, 32]], // Q8_0
  [10, [84, 256]], // Q2_K
  [12, [144, 256]], // Q4_K
  [13, [176, 256]], // Q5_K
  [14, [210, 256]], // Q6_K
  [20, [18, 32]], // IQ4_NL
  [39, [17, 32]], // MXFP4
  [41, [18, 128]], // Q1_0
]);

/** One weight from a model's GGUF tensor table. */
export interface WeightTensor {
  readonly name: string;
  readonly ggmlType: number;
  readonly dimensions: readonly (number | bigint)[];
}

/**
 * At most how many bytes llama.cpp would copy into its repack buffer with `gpuLayers` layers on a
 * card, counted as node-llama-cpp counts them: `blockCount` blocks plus the output layer. The card
 * takes the output layer first and then the last blocks. The token embeddings stay mapped from
 * the file, but with no output weight of its own a model reuses them as one, which is repacked
 * when the output layer stays on the processor.
 */
export function repackBufferBytes(
  tensors: readonly WeightTensor[],
  blockCount: number,
  gpuLayers: number,
): number {
  const onCard = Math.max(0, gpuLayers);
  const blocksOnProcessor = Math.min(blockCount, Math.max(0, blockCount + 1 - onCard));
  const outputOnProcessor = onCard === 0;
  const tiedOutput = !tensors.some((t) => t.name === "output.weight");
  let bytes = 0;
  for (const tensor of tensors) {
    const block = REPACKABLE_BLOCKS.get(tensor.ggmlType);
    if (!block || tensor.dimensions.length < 2) continue;
    const layer = /^blk\.(\d+)\./.exec(tensor.name);
    const stays = layer
      ? Number(layer[1]) < blocksOnProcessor
      : outputOnProcessor &&
        (tensor.name === "output.weight" || (tiedOutput && tensor.name === "token_embd.weight"));
    if (!stays) continue;
    const weights = tensor.dimensions.reduce<number>((n, d) => n * Number(d), 1);
    bytes += Math.ceil(weights / block[1]) * block[0];
  }
  return bytes;
}

/** Why the brain was not started: no graphics card to use, or one with too little free. */
export type BrainNeedsGraphicsCardReason = "no-gpu" | "gpu-busy";

const TOO_BIG_FOR_THE_APP =
  "it would need one block of memory larger than the app can hand out (1 GB)";

function needsCardMessage(reason: BrainNeedsGraphicsCardReason, smallerBrainExists: boolean) {
  if (reason === "no-gpu") {
    return `Her brain can't run on the processor in this app: ${TOO_BIG_FOR_THE_APP}, so it was not started. It needs a graphics card.`;
  }
  const smaller = smallerBrainExists ? " A smaller brain, chosen in Settings, may also fit." : "";
  return `There isn't enough free graphics memory for her brain right now, and in this app it can't move to the processor instead: ${TOO_BIG_FOR_THE_APP}. Close the game or other program using the graphics card, then ask again.${smaller}`;
}

/** A load that would have crashed the app, not started. `reason` says which kind. */
export class BrainNeedsGraphicsCardError extends Error {
  override readonly name = "BrainNeedsGraphicsCardError";
  readonly reason: BrainNeedsGraphicsCardReason;

  constructor(reason: BrainNeedsGraphicsCardReason, smallerBrainExists: boolean) {
    super(needsCardMessage(reason, smallerBrainExists));
    this.reason = reason;
  }
}

/** Throws `BrainNeedsGraphicsCardError` before a load that would crash the app. */
export type CpuWeightCheck = (options: LlamaModelOptions) => Promise<void>;

export interface CpuWeightCheckDeps {
  /** `llama.gpu`: false when node-llama-cpp runs on the processor only. */
  gpu: Llama["gpu"];
  fileBytes: number;
  freeVramBytes: number | null;
  smallerBrainExists: boolean;
  /** At most how big the repack buffer gets with this many layers on the card. */
  repackBytes(gpuLayers: number): Promise<number>;
  /** How many layers node-llama-cpp would put on the card for these options. */
  resolveGpuLayers(options: LlamaModelOptions): Promise<number>;
}

/** The check, from its parts (see `cpuWeightCheckFor` for the real ones). */
export function cpuWeightCheck(deps: CpuWeightCheckDeps): CpuWeightCheck {
  return async (options) => {
    // The buffer holds part of the file, so a file this small cannot need too big a one.
    if (deps.fileBytes < CPU_WEIGHTS_LIMIT_BYTES) return;
    const { gpuLayers } = options;
    let onCard: number;
    if (deps.gpu === false || gpuLayers === 0) {
      onCard = 0;
    } else if (typeof gpuLayers === "number") {
      onCard = gpuLayers;
    } else if (typeof gpuLayers === "object") {
      // Room for the whole file and then some: all of it goes to the card.
      if (
        deps.freeVramBytes !== null &&
        deps.freeVramBytes >= deps.fileBytes + FULL_FIT_HEADROOM_BYTES
      ) {
        return;
      }
      try {
        onCard = await deps.resolveGpuLayers(options);
      } catch {
        return; // it cannot be placed at all: the load itself fails, and says why
      }
    } else {
      return; // "auto" and "max" are not asked for by the engine
    }
    let bytes: number;
    try {
      bytes = await deps.repackBytes(onCard);
    } catch {
      return; // the model's header can't be read: the load fails on it too, and says why
    }
    if (bytes < CPU_WEIGHTS_LIMIT_BYTES) return;
    throw new BrainNeedsGraphicsCardError(
      deps.gpu === false ? "no-gpu" : "gpu-busy",
      deps.smallerBrainExists,
    );
  };
}

type GgufModule = Pick<typeof NodeLlamaCpp, "readGgufFileInfo" | "GgufInsights">;

/** A model file's size, its parts summed when it is split ("…-00001-of-00003.gguf"). */
async function modelFileBytes(modelPath: string): Promise<number> {
  const split = /-\d{5}-of-(\d{5})(\.gguf)$/i.exec(modelPath);
  if (!split) return (await stat(modelPath)).size;
  const [, parts = "", extension = ""] = split;
  const base = modelPath.slice(0, split.index);
  let total = 0;
  for (let part = 1; part <= Number(parts); part += 1) {
    total += (await stat(`${base}-${String(part).padStart(5, "0")}-of-${parts}${extension}`)).size;
  }
  return total;
}

/**
 * The check for loading `modelPath` with `llama`, or undefined where nothing needs checking:
 * outside Electron, with a CUDA or Vulkan build, or when the file can't be looked at (the load
 * then fails with its own reason). The model's header is read only when a load is checked.
 */
export async function cpuWeightCheckFor(
  llamaMod: GgufModule,
  llama: Llama,
  modelPath: string,
  options: {
    freeVramBytes: number | null;
    versions?: Readonly<Record<string, string | undefined>>;
  },
): Promise<CpuWeightCheck | undefined> {
  if (!underChromiumAllocator(options.versions) || !usesRepackBuffer(llama.gpu)) return undefined;
  let fileBytes: number;
  try {
    fileBytes = await modelFileBytes(modelPath);
  } catch {
    return undefined;
  }
  const readInsights = async () =>
    llamaMod.GgufInsights.from(await llamaMod.readGgufFileInfo(modelPath), llama);
  let insights: ReturnType<typeof readInsights> | null = null;
  const getInsights = () =>
    (insights ??= readInsights().catch((error: unknown) => {
      insights = null;
      throw error;
    }));
  return cpuWeightCheck({
    gpu: llama.gpu,
    fileBytes,
    freeVramBytes: options.freeVramBytes,
    smallerBrainExists: fileBytes > BRAIN_MODELS.small.sizeBytes,
    repackBytes: async (gpuLayers) => {
      const read = await getInsights();
      const tensors = read.ggufFileInfo.fullTensorInfo;
      // Without the tensor table, count the whole file: never too little.
      if (!tensors) return fileBytes;
      return repackBufferBytes(tensors, read.totalLayers - 1, gpuLayers);
    },
    resolveGpuLayers: async (modelOptions) => {
      const read = await getInsights();
      // As node-llama-cpp's own loadModel asks it.
      const flash = modelOptions.defaultContextFlashAttention ?? "auto";
      const resolved = await read.configurationResolver.resolveModelGpuLayersV2(
        modelOptions.gpuLayers,
        {
          defaultContextFlashAttention: read.flashAttentionSupported ? flash : false,
          useMmap: !llama.supportsMmap ? false : (modelOptions.useMmap ?? "auto"),
        },
      );
      return resolved.gpuLayers;
    },
  });
}
