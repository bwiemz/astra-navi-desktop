import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import { LocalEmbedder, type Extractor } from "../src/core/embedder.ts";
import { buildLocalSideContextOptions } from "../src/core/engine.ts";
import { recommendHardwareTier, type HardwareProfile } from "../src/core/hardwareTuner.ts";
import { BRAIN_MODELS, MOE_WORKSTATION_MODELS, pickAutomatically } from "../src/core/models.ts";
import {
  computeCpuRamCapBytes,
  DEFAULT_ONNX_IDLE_EVICT_MS,
  GIB,
  MIB,
  OnnxRuntimePool,
  resolveVramBudgetTierId,
  ResourceGovernor,
  VRAM_TIER_PROFILES,
} from "../src/core/resourceGovernor.ts";
import { buildVisionMessages, LlamaVisionSidecar } from "../src/core/visionSidecar.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHw(totalVramGb: number, freeVramGb: number, systemRamGb = 32): HardwareProfile {
  return {
    gpuName: `Test GPU ${totalVramGb}GB`,
    totalVramBytes: totalVramGb * GIB,
    freeVramBytes: freeVramGb * GIB,
    systemRamBytes: systemRamGb * GIB,
    cpuThreads: 16,
    activeGameOrRender: false,
    platform: "linux",
    gpuVendor: "nvidia",
    memoryBandwidthGbps: totalVramGb >= 24 ? 900 : 450,
  };
}

describe("VRAM Tier Budgets, 8 GB OOM Cliff Fix & 16 GB Primary Target", () => {
  it("picks 4B (small) on 8 GB GPUs, 9B (standard) on 12/16 GB, 27B (large) on 24/32 GB (keeping 35B-A3B explicit opt-in), and xl on 64+ GB", () => {
    expect(pickAutomatically(null).id).toBe("small");
    expect(pickAutomatically(6 * GIB).id).toBe("small");
    expect(pickAutomatically(8 * GIB).id).toBe("small");
    expect(pickAutomatically(8 * GIB).fileName).toBe(BRAIN_MODELS.small.fileName);

    expect(pickAutomatically(12 * GIB).id).toBe("standard");
    expect(pickAutomatically(16 * GIB).id).toBe("standard");
    expect(pickAutomatically(16 * GIB).fileName).toBe(BRAIN_MODELS.standard.fileName);

    expect(pickAutomatically(24 * GIB).id).toBe("large");
    expect(pickAutomatically(24 * GIB).fileName).toBe(BRAIN_MODELS.large.fileName);

    // 32 GB defaults to dense 27B Large so first boot never downloads an unprompted 22 GB MoE file.
    expect(pickAutomatically(32 * GIB).id).toBe("large");
    expect(pickAutomatically(32 * GIB).fileName).toBe(BRAIN_MODELS.large.fileName);
    expect(MOE_WORKSTATION_MODELS.largeMoe.architecture).toBe("moe");

    expect(pickAutomatically(64 * GIB).id).toBe("xl");
    expect(pickAutomatically(96 * GIB).id).toBe("xl");
  });

  it("recommends safe hardware tiers across 8 / 12 / 16 (primary) / 24 / 32 / 96 GB GPUs", () => {
    const rec8 = recommendHardwareTier(makeHw(8, 7, 16), "auto");
    expect(rec8.tier).toBe("small");
    expect(rec8.vramBudgetTier).toBe("8gb");
    expect(rec8.leanMemory).toBe(true);

    const rec12 = recommendHardwareTier(makeHw(12, 11, 16), "auto");
    expect(rec12.tier).toBe("standard");
    expect(rec12.vramBudgetTier).toBe("12gb");

    const rec16 = recommendHardwareTier(makeHw(16, 15, 32), "auto");
    expect(rec16.tier).toBe("standard");
    expect(rec16.vramBudgetTier).toBe("16gb");
    expect(rec16.contextSize).toBeGreaterThanOrEqual(16_384);

    const rec24 = recommendHardwareTier(makeHw(24, 22, 64), "auto");
    expect(rec24.tier).toBe("large");
    expect(rec24.vramBudgetTier).toBe("24gb");

    const rec32 = recommendHardwareTier(makeHw(32, 30, 64), "auto");
    expect(rec32.tier).toBe("large");
    expect(rec32.vramBudgetTier).toBe("32gb");
    expect(rec32.architecture).toBe("dense");

    const rec96 = recommendHardwareTier(makeHw(96, 94, 192), "auto");
    expect(rec96.tier).toBe("xl");
    expect(rec96.vramBudgetTier).toBe("enterprise");
  });

  it("defines exact 16 GB primary target and 8/12/24/32/enterprise budget profiles", () => {
    const p16 = VRAM_TIER_PROFILES["16gb"];
    expect(p16.primaryTarget).toBe(true);
    expect(p16.recommendedBrainTier).toBe("standard");
    expect(p16.llmBudgetGb).toBe(6.0);
    expect(p16.osAndStageNominalGb).toBe(2.0);
    expect(p16.visionModelId).toBe("qwen3.5-2b-vl");
    expect(p16.visionBudgetGb).toBe(2.3);
    expect(p16.allowGpuTts).toBe(true);
    expect(p16.estimatedPeakVramGb).toBeCloseTo(12.6, 1);

    const p8 = VRAM_TIER_PROFILES["8gb"];
    expect(p8.recommendedBrainTier).toBe("small");
    expect(p8.llmBudgetGb).toBe(3.8);
    expect(p8.visionModelId).toBe("qwen3.5-0.8b-vl");
    expect(p8.visionMinFreeGpuVramGb).toBe(1.8);
    expect(p8.allowGpuTts).toBe(false);

    const p12 = VRAM_TIER_PROFILES["12gb"];
    expect(p12.recommendedBrainTier).toBe("standard");
    expect(p12.visionModelId).toBe("qwen3.5-2b-vl");
    expect(p12.allowGpuTts).toBe(false);

    expect(resolveVramBudgetTierId(8 * GIB)).toBe("8gb");
    expect(resolveVramBudgetTierId(12 * GIB)).toBe("12gb");
    expect(resolveVramBudgetTierId(16 * GIB)).toBe("16gb");
    expect(resolveVramBudgetTierId(24 * GIB)).toBe("24gb");
    expect(resolveVramBudgetTierId(32 * GIB)).toBe("32gb");
    expect(resolveVramBudgetTierId(64 * GIB)).toBe("enterprise");
    expect(resolveVramBudgetTierId(8 * GIB, "16gb")).toBe("16gb");
  });

  it("enforces <= 8 GiB CPU RAM cap on 16 GB hosts and scales cleanly on larger hosts", () => {
    expect(computeCpuRamCapBytes(16 * GIB)).toBe(8 * GIB);
    expect(computeCpuRamCapBytes(8 * GIB)).toBe(4 * GIB);
    expect(computeCpuRamCapBytes(32 * GIB)).toBe(16 * GIB);
    expect(computeCpuRamCapBytes(64 * GIB)).toBeGreaterThan(32 * GIB);
    expect(computeCpuRamCapBytes(16 * GIB, 6144)).toBe(6144 * MIB);
  });
});

describe("ResourceGovernor arbitration, stage yield & ONNX pool", () => {
  it("blocks GPU TTS on 8 GB and 12 GB tiers while granting it on 16 GB primary target", async () => {
    const gov8 = new ResourceGovernor({
      hardwareProfile: makeHw(8, 3.0, 16),
      rssBytes: () => 2 * GIB,
    });
    const tts8 = await gov8.requestAllocation({
      id: "voice:tts",
      kind: "voice",
      label: "Qwen3-TTS GPU",
      vramBytes: Math.round(2.3 * GIB),
      ramBytes: 512 * MIB,
    });
    expect(tts8.granted).toBe(false);
    expect(tts8.device).toBe("cpu");
    expect(tts8.reason).toMatch(/CPU-only/i);

    const gov12 = new ResourceGovernor({
      hardwareProfile: makeHw(12, 4.0, 16),
      rssBytes: () => 2 * GIB,
    });
    const tts12 = await gov12.requestAllocation({
      id: "voice:tts",
      kind: "voice",
      label: "Qwen3-TTS GPU",
      vramBytes: Math.round(2.3 * GIB),
      ramBytes: 512 * MIB,
    });
    expect(tts12.granted).toBe(false);
    expect(tts12.device).toBe("cpu");

    const gov16 = new ResourceGovernor({
      hardwareProfile: makeHw(16, 6.0, 32),
      rssBytes: () => 3 * GIB,
    });
    const tts16 = await gov16.requestAllocation({
      id: "voice:tts",
      kind: "voice",
      label: "Qwen3-TTS GPU",
      vramBytes: Math.round(2.3 * GIB),
      ramBytes: 512 * MIB,
    });
    expect(tts16.granted).toBe(true);
    expect(tts16.device).toBe("gpu");
    expect(gov16.recommendProfile().allowGpuTts).toBe(true);
  });

  it("arbitrates 8 GB mid-turn vision: yields 3D stage to reach >= 1.8 GiB, restores on release, and forces -ngl 0 if still < 1.8 GiB", async () => {
    const yieldEvents: string[] = [];
    const restoreEvents: string[] = [];
    const gov = new ResourceGovernor({
      hardwareProfile: makeHw(8, 1.3, 16),
      rssBytes: () => 2 * GIB,
      onStageYield: (req) => {
        yieldEvents.push(req.mode);
        return { yielded: true, mode: req.mode, freedVramBytes: Math.round(0.8 * GIB) };
      },
      onStageRestore: (info) => {
        restoreEvents.push(info.reason);
      },
    });

    // 1.3 GiB free + 0.8 GiB stage yield = 2.1 GiB >= 1.8 GiB floor -> grants GPU!
    const okDecision = await gov.arbitrateVisionSpawn({
      modelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      mmprojPath: "/models/Qwen3.5-0.8B-mmproj-F16.gguf",
      source: "dedicated",
      estimatedVramBytes: Math.round(1.3 * GIB),
      freeVramBytes: Math.round(1.3 * GIB),
      localModelLoaded: true,
      gpuBusy: false,
    });
    expect(okDecision.gpuLayers).toBe("99");
    expect(okDecision.device).toBe("gpu");
    expect(okDecision.stageYielded).toBe(true);
    expect(okDecision.stageYieldMode).toBe("2d-fallback");
    expect(yieldEvents).toEqual(["2d-fallback"]);

    await gov.releaseSlot("vision");
    expect(restoreEvents.length).toBe(1);

    // 0.7 GiB free + 0.8 GiB yield = 1.5 GiB < 1.8 GiB floor -> forces CPU (-ngl 0) without useless yield
    const tightDecision = await gov.arbitrateVisionSpawn({
      modelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      mmprojPath: "/models/Qwen3.5-0.8B-mmproj-F16.gguf",
      source: "dedicated",
      estimatedVramBytes: Math.round(1.3 * GIB),
      freeVramBytes: Math.round(0.7 * GIB),
      localModelLoaded: true,
      gpuBusy: false,
    });
    expect(tightDecision.gpuLayers).toBe("0");
    expect(tightDecision.device).toBe("cpu");
  });

  it("evicts idle ONNX sessions after 5 minutes and under 16 GB host <= 8 GiB RAM pressure", async () => {
    let clock = 1_000_000;
    const disposed: string[] = [];
    const pool = new OnnxRuntimePool({
      defaultIdleEvictMs: DEFAULT_ONNX_IDLE_EVICT_MS,
      now: () => clock,
    });

    pool.register({
      id: "embedder",
      label: "Embedder",
      executionProvider: "cpu",
      estimatedRamBytes: 250 * MIB,
      priority: 10,
      dispose: () => {
        disposed.push("embedder");
      },
    });
    pool.register({
      id: "stt:moonshine",
      label: "Moonshine",
      executionProvider: "cpu",
      estimatedRamBytes: 400 * MIB,
      priority: 20,
      dispose: () => {
        disposed.push("stt:moonshine");
      },
    });

    // Lock stt:moonshine in flight so idle eviction skips it
    expect(pool.acquire("stt:moonshine")).toBe(true);
    clock += DEFAULT_ONNX_IDLE_EVICT_MS + 1000;
    const evictedIdle = await pool.evictIdle();
    expect(evictedIdle).toEqual(["embedder"]);
    expect(disposed).toEqual(["embedder"]);
    expect(pool.has("stt:moonshine")).toBe(true);

    // Release and advance 5 min -> now moonshine evicts
    pool.release("stt:moonshine");
    clock += DEFAULT_ONNX_IDLE_EVICT_MS + 1000;
    expect(await pool.evictIdle()).toEqual(["stt:moonshine"]);
    expect(pool.totalRamBytes()).toBe(0);

    // Governor RAM pressure reclamation on 16 GB host (8 GiB cap)
    let rss = Math.round(7.6 * GIB);
    const gov = new ResourceGovernor({
      hardwareProfile: makeHw(16, 10, 16),
      rssBytes: () => rss,
      now: () => clock,
    });
    gov.onnxPool.register({
      id: "florence2",
      label: "Florence-2",
      executionProvider: "cpu",
      estimatedRamBytes: 700 * MIB,
      priority: 5,
      dispose: () => {
        rss -= 700 * MIB;
      },
    });
    const alloc = await gov.requestAllocation({
      id: "voice:kokoro",
      kind: "voice",
      label: "Kokoro CPU TTS",
      vramBytes: 0,
      ramBytes: 600 * MIB,
    });
    expect(alloc.granted).toBe(true);
    expect(alloc.evictedSlots).toContain("florence2");
    expect(alloc.cpuRamCapBytes).toBe(8 * GIB);
  });
});

describe("LocalEmbedder dispose & idle eviction + LocalEngine side-context KV + VisionSidecar O-2a", () => {
  it("disposes LocalEmbedder ONNX pipeline on demand and on idle timer, and reloads cleanly", async () => {
    const dir = await makeTempDir("astra-embedder-dispose-");
    let loads = 0;
    let disposes = 0;
    const gov = new ResourceGovernor({
      hardwareProfile: makeHw(16, 12, 16),
      rssBytes: () => 2 * GIB,
    });

    const embedder = new LocalEmbedder(dir, {
      idleEvictMs: 40,
      resourceGovernor: gov,
      loader: async () => {
        loads += 1;
        const fn: Extractor = Object.assign(
          async (texts: string[]) => ({
            dims: [texts.length, 4],
            data: new Float32Array(texts.length * 4).fill(0.5),
          }),
          {
            dispose: () => {
              disposes += 1;
            },
          },
        );
        return fn;
      },
    });

    const vecs1 = await embedder.embed(["hello world"], "query");
    expect(vecs1).toHaveLength(1);
    expect(embedder.isLoaded()).toBe(true);
    expect(gov.onnxPool.has("embedder")).toBe(true);

    // Explicit dispose frees extractor and unregisters from ONNX pool
    await embedder.dispose();
    expect(embedder.isLoaded()).toBe(false);
    expect(disposes).toBe(1);
    expect(gov.onnxPool.has("embedder")).toBe(false);

    // Subsequent embed reloads cleanly, then auto-evicts on idle timer
    await embedder.embed(["reload after dispose"], "passage");
    expect(loads).toBe(2);
    expect(embedder.isLoaded()).toBe(true);

    await new Promise((r) => setTimeout(r, 90));
    expect(embedder.isLoaded()).toBe(false);
    expect(disposes).toBe(2);
  });

  it("applies Flash Attention + Q8_0 KV quantization to localModelSideQuestion contexts while honoring Vulkan FA safety", () => {
    const cudaOpts = buildLocalSideContextOptions({
      contextSize: { min: 2048, max: 6144 },
      adapter: null,
      flashAttentionSupported: true,
      computeBackend: "cuda",
    });
    expect(cudaOpts.flashAttention).toBe(true);
    expect(cudaOpts.experimentalKvCacheKeyType).toBe("Q8_0");
    expect(cudaOpts.experimentalKvCacheValueType).toBe("Q8_0");

    const vulkanBlockedOpts = buildLocalSideContextOptions({
      contextSize: { min: 2048, max: 6144 },
      adapter: null,
      flashAttentionSupported: true,
      computeBackend: "vulkan",
      vulkanFlashAttentionSupported: false,
    });
    expect(vulkanBlockedOpts.flashAttention).toBe(false);
    expect(vulkanBlockedOpts.experimentalKvCacheValueType).toBeUndefined();
  });

  it("fixes O-2a SoM prompt box colors (solid cyan controls + dashed yellow OCR, never red) and wires ResourceGovernor into LlamaVisionSidecar", async () => {
    const msgs = buildVisionMessages("BASE64", { mode: "som" });
    const userContent = msgs[1]?.content;
    const promptText =
      Array.isArray(userContent) && userContent[0] && "text" in userContent[0]
        ? (userContent[0].text ?? "")
        : "";
    expect(promptText).toMatch(/cyan/i);
    expect(promptText).toMatch(/yellow/i);
    expect(promptText).not.toMatch(/numbered red Set-of-Mark/i);

    const dir = await makeTempDir("astra-vis-gov-");
    await writeFile(join(dir, "Qwen3.5-0.8B-Q4_K_M.gguf"), "stub");
    await writeFile(join(dir, "Qwen3.5-0.8B-mmproj-F16.gguf"), "stub");
    const gov = new ResourceGovernor({
      hardwareProfile: makeHw(8, 1.0, 16),
      rssBytes: () => 2 * GIB,
    });
    const sidecar = new LlamaVisionSidecar({
      modelsDir: dir,
      brainChoice: () => "auto",
      totalVramBytes: () => 8 * GIB,
      resourceGovernor: gov,
      localModelLoaded: () => true,
      freeVramBytes: async () => Math.round(1.0 * GIB),
    });
    expect(sidecar.status().modelPath).toContain("Qwen3.5-0.8B-Q4_K_M.gguf");
    await sidecar.dispose();
  });

  it("provides sensible ConfigSchema defaults for hardware, customBrain, and global hotkeys", async () => {
    const defaults = ConfigSchema.parse({});
    expect(defaults.hardware).toEqual({
      vramBudgetProfile: "auto",
      cpuRamCapMb: 0,
    });
    expect(defaults.customBrain).toEqual({
      activeCustomBrainId: null,
      models: [],
    });
    expect(defaults.hotkeys).toEqual({
      pushToTalk: "CommandOrControl+Shift+Space",
      summonHide: "Alt+Shift+A",
      clickThrough: "",
      markSelection: "Alt+Shift+M",
      dismissMarks: "",
    });

    const dir = await makeTempDir("astra-cfg-hw-");
    const store = new ConfigStore(join(dir, "config.json"));
    await store.load();
    await store.update({
      hardware: { vramBudgetProfile: "16gb", cpuRamCapMb: 8192 },
    });
    const reloaded = new ConfigStore(join(dir, "config.json"));
    await reloaded.load();
    expect(reloaded.value.hardware).toEqual({ vramBudgetProfile: "16gb", cpuRamCapMb: 8192 });
  });
});
