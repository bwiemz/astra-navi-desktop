/**
 * In an Electron process a brain load whose processor weights go into llama.cpp's repack buffer
 * crashes the app once that buffer reaches about 1 GiB (Chromium's allocator refuses the one
 * aligned block llama.cpp asks for). That buffer is only used without a CUDA or Vulkan card. The
 * guard does not start such a load and says why; in plain Node, or with such a card, it checks
 * nothing.
 */
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GgmlType, type Llama, type LlamaModelOptions } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrainNeedsGraphicsCardError,
  cpuWeightCheck,
  cpuWeightCheckFor,
  repackBufferBytes,
  underChromiumAllocator,
  usesRepackBuffer,
  type CpuWeightCheckDeps,
  type WeightTensor,
} from "../src/core/cpuWeightGuard.ts";
import { isVramMemoryError, loadModelAndContextWithFallback } from "../src/core/engine.ts";
import { BRAIN_MODELS } from "../src/core/models.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const SMALL_BRAIN_BYTES = BRAIN_MODELS.small.sizeBytes;
const ELECTRON_VERSIONS = { ...process.versions, electron: "45.4.1" };

/** 64 MiB of repackable weights per layer on the processor, out of 33. */
const perLayer = (onCard: number) => Math.max(0, 33 - onCard) * 64 * MIB;

function deps(overrides: Partial<CpuWeightCheckDeps> = {}): CpuWeightCheckDeps {
  return {
    gpu: "metal",
    fileBytes: SMALL_BRAIN_BYTES,
    freeVramBytes: 1 * GIB,
    smallerBrainExists: false,
    repackBytes: vi.fn(async (onCard: number) => perLayer(onCard)),
    resolveGpuLayers: vi.fn(async () => 33),
    ...overrides,
  };
}

const fit = (contextSize: number): LlamaModelOptions => ({
  modelPath: "/models/brain.gguf",
  gpuLayers: { fitContext: { contextSize } },
});

// Shaped like the small brain: 32 blocks plus the output layer, which reuses the embeddings.
const UP_BYTES = ((2560 * 9216) / 256) * 144; // Q4_K
const DOWN_BYTES = ((9216 * 2560) / 256) * 210; // Q6_K
const EMBD_BYTES = ((2560 * 151_936) / 256) * 210; // Q6_K
const BLOCK_BYTES = UP_BYTES + DOWN_BYTES;
function smallBrainTensors(): WeightTensor[] {
  const tensors: WeightTensor[] = [
    { name: "token_embd.weight", ggmlType: GgmlType.Q6_K, dimensions: [2560, 151_936] },
    { name: "output_norm.weight", ggmlType: GgmlType.F32, dimensions: [2560] },
  ];
  for (let i = 0; i < 32; i += 1) {
    tensors.push(
      { name: `blk.${i}.attn_norm.weight`, ggmlType: GgmlType.F32, dimensions: [2560] },
      { name: `blk.${i}.attn_k.weight`, ggmlType: GgmlType.F16, dimensions: [2560, 512] },
      { name: `blk.${i}.ffn_up.weight`, ggmlType: GgmlType.Q4_K, dimensions: [2560, 9216] },
      { name: `blk.${i}.ffn_down.weight`, ggmlType: GgmlType.Q6_K, dimensions: [9216, 2560] },
    );
  }
  // A prediction block past the model's own count is not loaded.
  tensors.push({ name: "blk.32.ffn_up.weight", ggmlType: GgmlType.Q4_K, dimensions: [2560, 9216] });
  return tensors;
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function sparseModelFile(bytes: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-cpu-guard-"));
  dirs.push(dir);
  const path = join(dir, "brain.gguf");
  await writeFile(path, "");
  await truncate(path, bytes); // sparse: takes no space
  return path;
}

function ggufModule(read: () => Promise<unknown>) {
  const readGgufFileInfo = vi.fn(read);
  const GgufInsights = {
    from: vi.fn(async (fileInfo: unknown) => ({ ggufFileInfo: fileInfo, totalLayers: 33 })),
  };
  return { readGgufFileInfo, GgufInsights, mod: { readGgufFileInfo, GgufInsights } as never };
}

describe("which processes have the limit", () => {
  it("Electron, in the app and run as Node (both carry process.versions.electron)", () => {
    expect(underChromiumAllocator(ELECTRON_VERSIONS)).toBe(true);
    expect(underChromiumAllocator({ node: "22.20.0", electron: "45.4.1" })).toBe(true);
  });

  it("not plain Node, as this test runs", () => {
    expect(underChromiumAllocator()).toBe(false);
    expect(underChromiumAllocator({ node: "24.19.0" })).toBe(false);
  });

  it("the repack buffer is used without a card and with Metal, not with CUDA or Vulkan", () => {
    expect(usesRepackBuffer(false)).toBe(true);
    expect(usesRepackBuffer("metal")).toBe(true);
    expect(usesRepackBuffer("cuda")).toBe(false);
    expect(usesRepackBuffer("vulkan")).toBe(false);
  });

  it("in plain Node there is no check at all: a daemon run with node keeps the processor", async () => {
    const g = ggufModule(async () => ({}));
    const check = await cpuWeightCheckFor(
      g.mod,
      { gpu: false } as unknown as Llama,
      "/nowhere/brain.gguf",
      { freeVramBytes: null },
    );
    expect(check).toBeUndefined();
    expect(g.readGgufFileInfo).not.toHaveBeenCalled();
  });

  it("with a CUDA or Vulkan build there is no check: the processor fallback keeps working", async () => {
    const path = await sparseModelFile(SMALL_BRAIN_BYTES);
    for (const gpu of ["cuda", "vulkan"] as const) {
      const g = ggufModule(async () => ({ fullTensorInfo: smallBrainTensors() }));
      const check = await cpuWeightCheckFor(g.mod, { gpu } as unknown as Llama, path, {
        freeVramBytes: null,
        versions: ELECTRON_VERSIONS,
      });
      expect(check).toBeUndefined();
      expect(g.readGgufFileInfo).not.toHaveBeenCalled();
    }
  });

  it("in Electron without a card, the check reads the model's header once and refuses the small brain", async () => {
    const path = await sparseModelFile(SMALL_BRAIN_BYTES);
    const g = ggufModule(async () => ({ fullTensorInfo: smallBrainTensors() }));
    const check = await cpuWeightCheckFor(g.mod, { gpu: false } as unknown as Llama, path, {
      freeVramBytes: null,
      versions: ELECTRON_VERSIONS,
    });

    expect(check).toBeTypeOf("function");
    for (let i = 0; i < 2; i += 1) {
      await expect(check?.(fit(4096))).rejects.toMatchObject({
        name: "BrainNeedsGraphicsCardError",
        reason: "no-gpu",
      });
    }
    expect(g.readGgufFileInfo).toHaveBeenCalledTimes(1);
    expect(g.readGgufFileInfo).toHaveBeenCalledWith(path);
  });

  it("a header that can't be read lets the load go ahead to report it, and is read again next time", async () => {
    const path = await sparseModelFile(SMALL_BRAIN_BYTES);
    let reads = 0;
    const g = ggufModule(async () => {
      reads += 1;
      if (reads === 1) throw new Error("EIO: i/o error, read");
      return { fullTensorInfo: smallBrainTensors() };
    });
    const check = await cpuWeightCheckFor(g.mod, { gpu: false } as unknown as Llama, path, {
      freeVramBytes: null,
      versions: ELECTRON_VERSIONS,
    });

    await expect(check?.(fit(4096))).resolves.toBeUndefined();
    await expect(check?.(fit(4096))).rejects.toMatchObject({ reason: "no-gpu" });
    expect(reads).toBe(2);
  });

  it("a split model counts all its parts, not just the first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-cpu-guard-"));
    dirs.push(dir);
    for (let part = 1; part <= 3; part += 1) {
      const path = join(dir, `brain-0000${part}-of-00003.gguf`);
      await writeFile(path, "");
      await truncate(path, 400 * MIB); // each under the limit, together over it
    }
    const g = ggufModule(async () => ({ fullTensorInfo: smallBrainTensors() }));
    const check = await cpuWeightCheckFor(
      g.mod,
      { gpu: false } as unknown as Llama,
      join(dir, "brain-00001-of-00003.gguf"),
      { freeVramBytes: null, versions: ELECTRON_VERSIONS },
    );
    await expect(check?.(fit(4096))).rejects.toMatchObject({ reason: "no-gpu" });
  });

  it("on Metal, the split is asked of node-llama-cpp as its own loadModel asks, and decides", async () => {
    const path = await sparseModelFile(SMALL_BRAIN_BYTES);
    for (const [onCard, refused] of [
      [1, true], // 32 blocks on the processor: about 996 MiB
      [23, false], // 10 blocks: about 311 MiB
    ] as const) {
      const resolveModelGpuLayersV2 = vi.fn(async () => ({ gpuLayers: onCard, useMmap: true }));
      const GgufInsights = {
        from: vi.fn(async (fileInfo: unknown) => ({
          ggufFileInfo: fileInfo,
          totalLayers: 33,
          flashAttentionSupported: false,
          configurationResolver: { resolveModelGpuLayersV2 },
        })),
      };
      const readGgufFileInfo = vi.fn(async () => ({ fullTensorInfo: smallBrainTensors() }));
      const check = await cpuWeightCheckFor(
        { readGgufFileInfo, GgufInsights } as never,
        { gpu: "metal", supportsMmap: true } as unknown as Llama,
        path,
        { freeVramBytes: 1 * GIB, versions: ELECTRON_VERSIONS },
      );
      const options = { ...fit(4096), defaultContextFlashAttention: true };

      const outcome = check?.(options);
      if (refused) await expect(outcome).rejects.toMatchObject({ reason: "gpu-busy" });
      else await expect(outcome).resolves.toBeUndefined();
      // The model has no flash attention, so loadModel asks with it off; mmap as node-llama-cpp picks.
      expect(resolveModelGpuLayersV2).toHaveBeenCalledWith(options.gpuLayers, {
        defaultContextFlashAttention: false,
        useMmap: "auto",
      });
    }
  });

  it("on Metal, flash attention defaults as loadModel's does, and mmap is off where unsupported", async () => {
    const path = await sparseModelFile(SMALL_BRAIN_BYTES);
    const resolveModelGpuLayersV2 = vi.fn(async () => ({ gpuLayers: 33, useMmap: false }));
    const GgufInsights = {
      from: vi.fn(async (fileInfo: unknown) => ({
        ggufFileInfo: fileInfo,
        totalLayers: 33,
        flashAttentionSupported: true,
        configurationResolver: { resolveModelGpuLayersV2 },
      })),
    };
    const check = await cpuWeightCheckFor(
      { readGgufFileInfo: vi.fn(async () => ({ fullTensorInfo: [] })), GgufInsights } as never,
      { gpu: "metal", supportsMmap: false } as unknown as Llama,
      path,
      { freeVramBytes: 1 * GIB, versions: ELECTRON_VERSIONS },
    );

    await expect(check?.(fit(4096))).resolves.toBeUndefined();
    expect(resolveModelGpuLayersV2).toHaveBeenCalledWith(fit(4096).gpuLayers, {
      defaultContextFlashAttention: "auto",
      useMmap: false,
    });
  });

  it("a model file that isn't there gets no check: the load reports it as before", async () => {
    const g = ggufModule(async () => ({}));
    const check = await cpuWeightCheckFor(
      g.mod,
      { gpu: false } as unknown as Llama,
      join(tmpdir(), "astra-cpu-guard-missing", "brain.gguf"),
      { freeVramBytes: null, versions: ELECTRON_VERSIONS },
    );
    expect(check).toBeUndefined();
  });
});

describe("how big the repack buffer gets", () => {
  it("each repackable type at its block size, by node-llama-cpp's own type names", () => {
    const blocks: [GgmlType, bytes: number, weights: number][] = [
      [GgmlType.Q4_0, 18, 32],
      [GgmlType.Q8_0, 34, 32],
      [GgmlType.Q2_K, 84, 256],
      [GgmlType.Q4_K, 144, 256],
      [GgmlType.Q5_K, 176, 256],
      [GgmlType.Q6_K, 210, 256],
      [GgmlType.IQ4_NL, 18, 32],
      [GgmlType.MXFP4, 17, 32],
      [GgmlType.Q1_0, 18, 128],
    ];
    for (const [ggmlType, bytes, weights] of blocks) {
      const tensor = { name: "blk.0.ffn_up.weight", ggmlType, dimensions: [weights, 8] };
      expect(repackBufferBytes([tensor], 1, 0), GgmlType[ggmlType]).toBe(8 * bytes);
    }
    for (const ggmlType of [GgmlType.F16, GgmlType.F32, GgmlType.Q3_K, GgmlType.IQ4_XS]) {
      const tensor = { name: "blk.0.ffn_up.weight", ggmlType, dimensions: [256, 8] };
      expect(repackBufferBytes([tensor], 1, 0), GgmlType[ggmlType]).toBe(0);
    }
  });

  it("all on the processor: every block's weights and the reused embeddings, nothing 1-D", () => {
    expect(repackBufferBytes(smallBrainTensors(), 32, 0)).toBe(32 * BLOCK_BYTES + EMBD_BYTES);
  });

  it("the card takes the output layer first, then the last blocks", () => {
    const tensors = smallBrainTensors();
    expect(repackBufferBytes(tensors, 32, 1)).toBe(32 * BLOCK_BYTES);
    expect(repackBufferBytes(tensors, 32, 17)).toBe(16 * BLOCK_BYTES);
    expect(repackBufferBytes(tensors, 32, 33)).toBe(0);
    expect(repackBufferBytes(tensors, 32, 40)).toBe(0);
  });

  it("a model with its own output weight repacks that, not the embeddings", () => {
    const tensors: WeightTensor[] = [
      ...smallBrainTensors(),
      { name: "output.weight", ggmlType: GgmlType.Q4_K, dimensions: [2560, 1024] },
    ];
    const outputBytes = ((2560 * 1024) / 256) * 144;
    expect(repackBufferBytes(tensors, 32, 0)).toBe(32 * BLOCK_BYTES + outputBytes);
    expect(repackBufferBytes(tensors, 32, 1)).toBe(32 * BLOCK_BYTES);
  });

  it("reads 64-bit dimensions", () => {
    const tensor = { name: "blk.0.ffn_up.weight", ggmlType: GgmlType.Q4_K, dimensions: [256n, 4n] };
    expect(repackBufferBytes([tensor], 1, 0)).toBe(4 * 144);
  });
});

describe("the check before each load", () => {
  it("without a usable card, the small brain is not started, with a reason she can say", async () => {
    const d = deps({ gpu: false });
    const error = await cpuWeightCheck(d)(fit(16_384)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BrainNeedsGraphicsCardError);
    expect((error as BrainNeedsGraphicsCardError).reason).toBe("no-gpu");
    expect((error as Error).message).toBe(
      "Her brain can't run on the processor in this app: it would need one block of memory larger than the app can hand out (1 GB), so it was not started. It needs a graphics card.",
    );
    expect(d.resolveGpuLayers).not.toHaveBeenCalled();
    expect(d.repackBytes).toHaveBeenCalledWith(0);
    expect(isVramMemoryError(error)).toBe(false); // nothing smaller will help: no retries
  });

  it("the processor fallback on a busy Metal card is not started either, and says what he can do", async () => {
    const check = cpuWeightCheck(deps({ smallerBrainExists: true }));
    const error = await check({ modelPath: "/m.gguf", gpuLayers: 0 }).catch((e: unknown) => e);

    expect((error as BrainNeedsGraphicsCardError).reason).toBe("gpu-busy");
    expect((error as Error).message).toBe(
      "There isn't enough free graphics memory for her brain right now, and in this app it can't move to the processor instead: it would need one block of memory larger than the app can hand out (1 GB). Close the game or other program using the graphics card, then ask again. A smaller brain, chosen in Settings, may also fit.",
    );
    expect(isVramMemoryError(error)).toBe(true); // a smaller working space may still fit the card
  });

  it("names a smaller brain only when there is one", async () => {
    const error = await cpuWeightCheck(deps({ smallerBrainExists: false }))({
      modelPath: "/m.gguf",
      gpuLayers: 0,
    }).catch((e: unknown) => e);
    expect((error as Error).message).not.toMatch(/smaller brain/);
  });

  it("a model file under the limit loads anywhere, without its header being read", async () => {
    const d = deps({ gpu: false, fileBytes: 512 * MIB });
    await expect(cpuWeightCheck(d)(fit(16_384))).resolves.toBeUndefined();
    expect(d.repackBytes).not.toHaveBeenCalled();
  });

  it("a model whose repack buffer stays under the limit loads wholly on the processor", async () => {
    const d = deps({ gpu: false, fileBytes: 1.1 * GIB, repackBytes: vi.fn(async () => 700 * MIB) });
    await expect(cpuWeightCheck(d)(fit(16_384))).resolves.toBeUndefined();
  });

  it("with room on the card for the whole file, nothing is worked out and the load goes ahead", async () => {
    const d = deps({ freeVramBytes: 30 * GIB, fileBytes: 15.4 * GIB });
    await expect(cpuWeightCheck(d)(fit(16_384))).resolves.toBeUndefined();
    expect(d.resolveGpuLayers).not.toHaveBeenCalled();
    expect(d.repackBytes).not.toHaveBeenCalled();
  });

  it("on a tight card, a split whose processor part stays under the limit loads", async () => {
    const d = deps({ resolveGpuLayers: vi.fn(async () => 23) }); // 10 layers: 640 MiB
    await expect(cpuWeightCheck(d)(fit(4096))).resolves.toBeUndefined();
    expect(d.resolveGpuLayers).toHaveBeenCalledWith(fit(4096));
    expect(d.repackBytes).toHaveBeenCalledWith(23);
  });

  it("on a tight card, a split whose processor part reaches the limit is not started", async () => {
    const d = deps({ resolveGpuLayers: vi.fn(async () => 16) }); // 17 layers: 1088 MiB
    await expect(cpuWeightCheck(d)(fit(4096))).rejects.toMatchObject({ reason: "gpu-busy" });
  });

  it("when the split cannot be worked out, the load goes ahead and reports its own error", async () => {
    const d = deps({
      resolveGpuLayers: vi.fn(async () => {
        throw new Error("Not enough VRAM to fit the model with the requested context size");
      }),
    });
    await expect(cpuWeightCheck(d)(fit(4096))).resolves.toBeUndefined();
  });

  it("when the header can't be read, the load goes ahead and reports its own error", async () => {
    const d = deps({
      gpu: false,
      repackBytes: vi.fn(async () => {
        throw new Error("InvalidGgufMagicError: Invalid GGUF magic");
      }),
    });
    await expect(cpuWeightCheck(d)(fit(4096))).resolves.toBeUndefined();
  });
});

describe("the engine's fallback chain with the check", () => {
  function loader() {
    const model = () => ({
      flashAttentionSupported: false,
      createContext: vi.fn(async () => "ctx"),
      dispose: vi.fn(async () => undefined),
    });
    return {
      loadModel: vi.fn<(options: LlamaModelOptions) => Promise<ReturnType<typeof model>>>(
        async () => model(),
      ),
    };
  }
  const base = {
    modelPath: "/models/brain.gguf",
    effectiveContextSize: 16_384,
    effectiveLean: false,
    allowLeanKv: true,
    freeVramBytes: 1 * GIB,
    adapter: null,
  };

  it("without a card, no load is started at any tier and her reason comes out", async () => {
    const l = loader();
    const check = cpuWeightCheck(deps({ gpu: false }));

    await expect(
      loadModelAndContextWithFallback(l, { ...base, checkCpuWeights: check }),
    ).rejects.toMatchObject({ name: "BrainNeedsGraphicsCardError", reason: "no-gpu" });
    expect(l.loadModel).not.toHaveBeenCalled();
  });

  it("on a busy card, the smaller working space is tried, and loads when it leaves little on the processor", async () => {
    const l = loader();
    const resolveGpuLayers = vi.fn(async (options: LlamaModelOptions) => {
      const fitContext = (options.gpuLayers as { fitContext: { contextSize: number } }).fitContext;
      return fitContext.contextSize > 2048 ? 10 : 30; // the smaller window leaves room for layers
    });
    const check = cpuWeightCheck(deps({ resolveGpuLayers }));

    const result = await loadModelAndContextWithFallback(l, { ...base, checkCpuWeights: check });

    expect(result.cpuFallback).toBe(false);
    expect(l.loadModel).toHaveBeenCalledTimes(1);
    expect(l.loadModel.mock.calls[0]?.[0]).toMatchObject({
      gpuLayers: { fitContext: { contextSize: 2048 } },
    });
  });

  it("on a busy card with no split that fits, the processor fallback is not started and her reason comes out", async () => {
    const l = loader();
    const check = cpuWeightCheck(deps({ resolveGpuLayers: vi.fn(async () => 5) }));

    await expect(
      loadModelAndContextWithFallback(l, { ...base, checkCpuWeights: check }),
    ).rejects.toMatchObject({ reason: "gpu-busy" });
    expect(l.loadModel).not.toHaveBeenCalled();
  });

  it("without the check (plain Node, or a CUDA or Vulkan card) the processor fallback still runs", async () => {
    let calls = 0;
    const l = {
      loadModel: vi.fn(async (options: LlamaModelOptions) => {
        calls += 1;
        if (options.gpuLayers !== 0) throw new Error("Not enough VRAM: out of memory");
        return {
          flashAttentionSupported: false,
          createContext: vi.fn(async () => "cpu-ctx"),
          dispose: vi.fn(async () => undefined),
        };
      }),
    };

    const result = await loadModelAndContextWithFallback(l, base);

    expect(result.cpuFallback).toBe(true);
    expect(calls).toBe(3);
  });
});
