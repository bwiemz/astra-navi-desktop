import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChatHistoryItem } from "node-llama-cpp";
import {
  gpuUtilization,
  listLinuxDrmVramCards,
  mapLinuxPciVendor,
  readLinuxDrmVram,
  readLinuxGpuVram,
} from "../src/core/cardWatch.ts";
import {
  applyReasoningHistoryPolicy,
  buildEngineLlamaCppArgs,
  isVramMemoryError,
  isVulkanFlashAttentionKvError,
  loadModelAndContextWithFallback,
  LocalEngine,
  type LoadableModel,
} from "../src/core/engine.ts";
import {
  computeHybridMaxContext,
  detectVulkanFlashAttentionDrop,
  inferGpuVendor,
  nextFallbackBackend,
  parseVulkanInfoForFlashAttention,
  probeLocalHardware,
  probeVulkanFlashAttention,
  recommendHardwareTier,
  recommendModelRunPlan,
  recommendMoeCpuOffload,
  selectComputeBackend,
  type HardwareProfile,
} from "../src/core/hardwareTuner.ts";
import {
  BRAIN_MODELS,
  buildLlamaCpp10Args,
  estimateHybridKvCacheBreakdown,
  findCatalogEntry,
  resolveBrain,
  resolveMtpLaunchConfig,
  resolveReasoningHistoryRule,
  ROLLING_MODEL_CATALOG,
} from "../src/core/models.ts";
import { parseWin32GpuVramJson } from "../src/core/platform/windows.ts";

const GIB = 1024 ** 3;

function requireCatalogEntry(presetId: string) {
  const entry = findCatalogEntry(presetId);
  if (!entry) throw new Error(`Missing catalog entry: ${presetId}`);
  return entry;
}

describe("Phase 1: Win32 DXGI 1.4 LUID-matched VRAM contract", () => {
  it("implements LUID-matched IDXGIFactory4::EnumAdapterByLuid + IDXGIAdapter3::QueryVideoMemoryInfo without waking sleeping D3 dGPUs", () => {
    const cs = readFileSync(
      join(import.meta.dirname, "..", "hands", "win-hands-native", "Program.cs"),
      "utf8",
    );

    // DXGI 1.4 GUIDs and vtable contracts
    expect(cs).toContain("1bc6ea02-ef36-464f-bf0c-21ca39e5168a"); // IID_IDXGIFactory4
    expect(cs).toContain("645967a4-1392-4310-a798-8053ce3e93fd"); // IID_IDXGIAdapter3
    expect(cs).toContain("CreateDXGIFactory1");
    expect(cs).toContain("DxgiFactory4EnumAdapterByLuidDelegate");
    expect(cs).toContain("DxgiAdapter3QueryVideoMemoryInfoDelegate");
    expect(cs).toContain("DXGI_QUERY_VIDEO_MEMORY_INFO");
    expect(cs).toContain("QueryDisplayConfig");
    expect(cs).toContain("QdcOnlyActivePaths");
    expect(cs).toContain("DisplayConfigGetDeviceInfo");

    // Must match LUID strictly, reject software WARP adapters, and never enumerate all adapters blindly
    expect(cs).toContain("descLuid.Equals(targetLuid)");
    expect(cs).toContain("DxgiAdapterFlagSoftware");
    expect(cs).not.toContain("EnumAdapters1");

    // Vendor mapping across NVIDIA, AMD Radeon, and Intel Arc
    expect(cs).toContain('0x10DE => "nvidia"');
    expect(cs).toContain('0x1002 => "amd"');
    expect(cs).toContain('0x8086 => "intel"');

    // Preserves static security invariants (no shell execution, AOT JSON source-gen intact)
    expect(cs).toContain("WinHandsJsonContext");
    expect(cs).not.toMatch(/UseShellExecute\s*=\s*true/i);
    expect(cs).not.toMatch(/\b(?:cmd\.exe|powershell|pwsh)\b/i);

    // Enriched DXGI JSON (utilizationPercent omitted when null via JsonIgnore) parses cleanly through WindowsPlatformAdapter
    expect(cs).toContain(
      "[property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? utilizationPercent",
    );
    const parsed = parseWin32GpuVramJson(
      JSON.stringify({
        totalBytes: 16 * GIB,
        freeBytes: 12 * GIB,
        source: "dxgi",
        budgetBytes: 14 * GIB,
        currentUsageBytes: 2 * GIB,
        dedicatedVideoMemoryBytes: 16 * GIB,
        adapterName: "AMD Radeon RX 7800 XT",
        vendor: "amd",
        adapterLuid: "0x00000000:0x00012345",
        luidMatched: true,
      }),
    );
    expect(parsed).toEqual({
      totalBytes: 16 * GIB,
      freeBytes: 12 * GIB,
      source: "dxgi",
    });
  });
});

describe("Phase 1: Linux AMD/Intel DRM sysfs VRAM reads", () => {
  it("reads AMD Radeon and Intel Arc VRAM from /sys/class/drm/cardN/device/ and prefers discrete over iGPU", async () => {
    expect(mapLinuxPciVendor("0x1002")).toBe("amd");
    expect(mapLinuxPciVendor("0x8086")).toBe("intel");
    expect(mapLinuxPciVendor("0x10de")).toBe("nvidia");
    expect(mapLinuxPciVendor("0x9999")).toBe("unknown");

    const drmRoot = await mkdtemp(join(tmpdir(), "astra-drm-amd-"));
    try {
      // card0: small 512 MiB AMD iGPU
      const igpuDev = join(drmRoot, "card0", "device");
      await mkdir(igpuDev, { recursive: true });
      await writeFile(join(igpuDev, "vendor"), "0x1002\n");
      await writeFile(join(igpuDev, "device"), "0x164e\n");
      await writeFile(join(igpuDev, "uevent"), "DRIVER=amdgpu\n");
      await writeFile(join(igpuDev, "mem_info_vram_total"), String(512 * 1024 * 1024));
      await writeFile(join(igpuDev, "mem_info_vram_used"), String(128 * 1024 * 1024));
      await writeFile(join(igpuDev, "gpu_busy_percent"), "4\n");

      // card1: discrete 24 GiB AMD Radeon RX 7900 XTX
      const dgpuDev = join(drmRoot, "card1", "device");
      await mkdir(dgpuDev, { recursive: true });
      await writeFile(join(dgpuDev, "vendor"), "0x1002\n");
      await writeFile(join(dgpuDev, "device"), "0x744c\n");
      await writeFile(join(dgpuDev, "uevent"), "DRIVER=amdgpu\n");
      await writeFile(join(dgpuDev, "product_name"), "AMD Radeon RX 7900 XTX\n");
      await writeFile(join(dgpuDev, "mem_info_vram_total"), String(24 * GIB));
      await writeFile(join(dgpuDev, "mem_info_vram_used"), String(3 * GIB));
      await writeFile(join(dgpuDev, "gpu_busy_percent"), "18\n");
      await writeFile(join(dgpuDev, "max_link_speed"), "16.0 GT/s PCIe\n");
      await writeFile(join(dgpuDev, "max_link_width"), "16\n");

      // Non-card entries (renderD128, card0-DP-1) are ignored
      await mkdir(join(drmRoot, "card0-DP-1"), { recursive: true });
      await mkdir(join(drmRoot, "renderD128"), { recursive: true });

      const cards = await listLinuxDrmVramCards(drmRoot);
      expect(cards).toHaveLength(2);
      expect(cards[0]?.card).toBe("card1");
      expect(cards[0]?.vendor).toBe("amd");
      expect(cards[0]?.gpuName).toBe("AMD Radeon RX 7900 XTX");
      expect(cards[0]?.totalVramBytes).toBe(24 * GIB);
      expect(cards[0]?.usedVramBytes).toBe(3 * GIB);
      expect(cards[0]?.freeVramBytes).toBe(21 * GIB);
      expect(cards[0]?.busyPercent).toBe(18);
      expect(cards[0]?.pcieBandwidthGbps).toBeCloseTo(31.5, 1);

      const primary = await readLinuxDrmVram({ drmRoot });
      expect(primary?.card).toBe("card1");

      const snap = await readLinuxGpuVram({
        nvidiaSmiCommand: "/nonexistent/nvidia-smi",
        drmRoot,
      });
      expect(snap).toMatchObject({
        gpuName: "AMD Radeon RX 7900 XTX",
        totalVramBytes: 24 * GIB,
        freeVramBytes: 21 * GIB,
        usedVramBytes: 3 * GIB,
        utilizationPercent: 18,
        vendor: "amd",
        source: "sysfs",
      });

      const busy = await gpuUtilization("/nonexistent/nvidia-smi", { drmRoot });
      expect(busy).toBe(18);

      const hw = await probeLocalHardware({
        platform: "linux",
        nvidiaSmiCommand: "/nonexistent/nvidia-smi",
        drmRoot,
        measureBandwidth: false,
      });
      expect(hw.gpuName).toBe("AMD Radeon RX 7900 XTX");
      expect(hw.gpuVendor).toBe("amd");
      expect(hw.vramSource).toBe("sysfs");
      expect(hw.totalVramBytes).toBe(24 * GIB);
      expect(hw.freeVramBytes).toBe(21 * GIB);
      expect(hw.computeBackend).toBe("rocm");
    } finally {
      await rm(drmRoot, { recursive: true, force: true });
    }
  });

  it("reads Intel Arc sysfs VRAM via mem_info_vram_* and lmem_* fallback", async () => {
    const drmRoot = await mkdtemp(join(tmpdir(), "astra-drm-intel-"));
    try {
      const arcDev = join(drmRoot, "card0", "device");
      await mkdir(arcDev, { recursive: true });
      await writeFile(join(arcDev, "vendor"), "0x8086\n");
      await writeFile(join(arcDev, "device"), "0x56a0\n");
      await writeFile(join(arcDev, "uevent"), "DRIVER=xe\n");
      await writeFile(join(arcDev, "lmem_total_bytes"), String(16 * GIB));
      await writeFile(join(arcDev, "lmem_used_bytes"), String(2 * GIB));

      const card = await readLinuxDrmVram({ drmRoot });
      expect(card).toMatchObject({
        vendor: "intel",
        driver: "xe",
        totalVramBytes: 16 * GIB,
        usedVramBytes: 2 * GIB,
        freeVramBytes: 14 * GIB,
      });
      expect(card?.gpuName).toContain("Intel Arc");

      const hw = await probeLocalHardware({
        platform: "linux",
        nvidiaSmiCommand: "/nonexistent/nvidia-smi",
        drmRoot,
        measureBandwidth: false,
      });
      expect(hw.gpuVendor).toBe("intel");
      expect(hw.computeBackend).toBe("vulkan");
    } finally {
      await rm(drmRoot, { recursive: true, force: true });
    }
  });
});

describe("Phase 1 & 3.1: Vulkan FA preflight, backend fallback, hybrid KV modeling, and MoE CPU offload", () => {
  it("probes Vulkan Flash-Attention extensions and guards against V-cache quantization crashes", async () => {
    expect(detectVulkanFlashAttentionDrop("error: V cache quantization requires flash_attn")).toBe(
      true,
    );
    expect(
      detectVulkanFlashAttentionDrop("ggml_vulkan: flash_attn disabled for head_dim=256"),
    ).toBe(true);
    expect(detectVulkanFlashAttentionDrop("ggml_vulkan: initialized cleanly")).toBe(false);

    const goodVk = parseVulkanInfoForFlashAttention(
      `
      GPU0:
        deviceName = AMD Radeon RX 7900 XTX (RADV NAVI31)
        driverInfo = Mesa 25.0.1
        VK_KHR_cooperative_matrix
        VK_KHR_16bit_storage
        VK_KHR_shader_float16_int8
      `,
      256,
    );
    expect(goodVk.vulkanAvailable).toBe(true);
    expect(goodVk.flashAttentionSupported).toBe(true);
    expect(goodVk.kvValueQuantizationSafe).toBe(true);
    expect(goodVk.cooperativeMatrixSupported).toBe(true);

    const legacyVk = parseVulkanInfoForFlashAttention(
      `
      GPU0:
        deviceName = AMD Radeon RX 580 (RADV POLARIS10)
        driverInfo = Mesa 24.2.0
      `,
      256,
    );
    expect(legacyVk.vulkanAvailable).toBe(true);
    expect(legacyVk.flashAttentionSupported).toBe(false);
    expect(legacyVk.kvValueQuantizationSafe).toBe(false);
    expect(legacyVk.fallbackReason).toContain("V cache quantization requires flash_attn");

    const llvmpipe = parseVulkanInfoForFlashAttention(
      `deviceName = llvmpipe (LLVM 19.1.0, 256 bits)`,
      256,
    );
    expect(llvmpipe.vulkanAvailable).toBe(false);
    expect(llvmpipe.flashAttentionSupported).toBe(false);

    const probedFromDropLog = await probeVulkanFlashAttention({
      llamaPreflightLog: "llama_init_from_model: V cache quantization requires flash_attn",
    });
    expect(probedFromDropLog.flashAttentionSupported).toBe(false);
    expect(probedFromDropLog.kvValueQuantizationSafe).toBe(false);

    const probedViaRunner = await probeVulkanFlashAttention({
      runner: async () => `
        deviceName = Intel(R) Arc(tm) A770 Graphics (DG2)
        VK_KHR_cooperative_matrix
        VK_KHR_16bit_storage
      `,
    });
    expect(probedViaRunner.flashAttentionSupported).toBe(true);

    // Backend selection & deterministic fallback chains
    const nvProfile: HardwareProfile = {
      gpuName: "NVIDIA GeForce RTX 4090",
      totalVramBytes: 24 * GIB,
      freeVramBytes: 22 * GIB,
      systemRamBytes: 64 * GIB,
      cpuThreads: 16,
      activeGameOrRender: false,
      platform: "linux",
    };
    const nvSel = selectComputeBackend(nvProfile);
    expect(inferGpuVendor(nvProfile)).toBe("nvidia");
    expect(nvSel.selectedBackend).toBe("cuda");
    expect(nvSel.fallbackOrder).toEqual(["cuda", "vulkan", "cpu"]);
    expect(nextFallbackBackend("cuda", nvSel.fallbackOrder)).toBe("vulkan");
    expect(nextFallbackBackend("vulkan", nvSel.fallbackOrder)).toBe("cpu");
    expect(nextFallbackBackend("cpu", nvSel.fallbackOrder)).toBeNull();

    const amdProfile: HardwareProfile = {
      gpuName: "AMD Radeon RX 7800 XT",
      gpuVendor: "amd",
      totalVramBytes: 16 * GIB,
      freeVramBytes: 15 * GIB,
      systemRamBytes: 32 * GIB,
      cpuThreads: 16,
      activeGameOrRender: false,
      platform: "linux",
    };
    const amdSel = selectComputeBackend(amdProfile);
    expect(amdSel.selectedBackend).toBe("rocm");
    expect(amdSel.fallbackOrder).toEqual(["rocm", "vulkan", "cpu"]);

    // When ROCm is excluded and Vulkan lacks FA, V-cache quantization is safely disabled
    const amdVkNoFa = selectComputeBackend(amdProfile, {
      exclude: ["rocm"],
      vulkanProbe: legacyVk,
    });
    expect(amdVkNoFa.selectedBackend).toBe("vulkan");
    expect(amdVkNoFa.flashAttentionSafe).toBe(false);
    expect(amdVkNoFa.kvValueQuantizationSafe).toBe(false);

    const recNoFa = recommendHardwareTier({
      ...amdProfile,
      computeBackend: "vulkan",
      vulkanFlashAttentionSupported: false,
    });
    expect(recNoFa.computeBackend).toBe("vulkan");
    expect(recNoFa.flashAttentionSafe).toBe(false);
    expect(recNoFa.kvCacheValuePrecision).toBe("f16");
    expect(recNoFa.kvCachePrecision).toBe("f16");

    // buildLlamaCpp10Args enforces unquantized V cache when flashAttention === false
    const safeArgs = buildLlamaCpp10Args({
      modelPath: "/models/qwen3.5-9b.gguf",
      contextSize: 16_384,
      flashAttention: false,
      kvCachePrecision: "q8_0",
    });
    expect(safeArgs).toContain("-fa");
    expect(safeArgs[safeArgs.indexOf("-fa") + 1]).toBe("off");
    expect(safeArgs[safeArgs.indexOf("-ctv") + 1]).toBe("f16");
  });

  it("models hybrid linear/full attention KV cache (Qwen3.8-27B 16/64 full layers) to unlock longer context on 24 GB GPUs", () => {
    const qwen27b = BRAIN_MODELS.large;
    expect(qwen27b.attentionLayout?.totalLayers).toBe(64);
    expect(qwen27b.attentionLayout?.fullAttentionLayers).toBe(16);

    const breakdown32k = estimateHybridKvCacheBreakdown(qwen27b, 32_768, "q8_0");
    expect(breakdown32k.fullAttentionRatio).toBe(0.25);
    expect(breakdown32k.hybridSavingsRatio).toBeGreaterThan(0.65);
    expect(breakdown32k.totalBytes).toBeLessThan(breakdown32k.naiveFullAttentionBytes * 0.35);

    // On a 24 GB GPU (~20.4 GB effective budget), hybrid math unlocks 32k-64k context vs naive 16k
    const fit24 = computeHybridMaxContext(qwen27b, 20.4, "Q4_K_M", "q8_0");
    expect(fit24.maxContextTokens).toBeGreaterThanOrEqual(32_768);
    expect(fit24.maxContextTokens).toBeGreaterThan(fit24.naiveMaxContextTokens);

    const rec24 = recommendHardwareTier(
      {
        gpuName: "NVIDIA GeForce RTX 4090",
        totalVramBytes: 24 * GIB,
        freeVramBytes: 23 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
        memoryBandwidthGbps: 1008,
      },
      "large",
    );
    expect(rec24.tier).toBe("large");
    expect(rec24.contextSize).toBeGreaterThanOrEqual(32_768);
    expect(rec24.hybridKvBreakdown?.fullAttentionRatio).toBe(0.25);

    // Gemma 4 sliding-window hybrid savings & GLM-4.7-Flash MLA savings
    const gemma31b = requireCatalogEntry("gemma-4-31b").model;
    const gemmaBd = estimateHybridKvCacheBreakdown(gemma31b, 32_768, "q8_0");
    expect(gemmaBd.hybridSavingsRatio).toBeGreaterThan(0.75);

    const glm47 = requireCatalogEntry("glm-4.7-flash-moe").model;
    const glmBd = estimateHybridKvCacheBreakdown(glm47, 32_768, "q8_0");
    expect(glmBd.hybridSavingsRatio).toBeGreaterThan(0.8);
  });

  it("recommends granular MoE expert CPU offloading (--n-cpu-moe / -ot) for 8-12 GB VRAM cards running 26B-35B MoE models", () => {
    const gemma26Moe = requireCatalogEntry("gemma-4-26b-a4b-moe").model;
    const qwen36Moe = requireCatalogEntry("qwen3.6-35b-a3b-moe").model;

    // 8 GB card + 32 GB RAM -> offloads all routed experts via `-ot ".ffn_.*_exps.=CPU"` (or high layer count)
    const plan8Gb = recommendMoeCpuOffload(
      {
        gpuName: "RTX 4060 8GB",
        totalVramBytes: 8 * GIB,
        freeVramBytes: 7.5 * GIB,
        systemRamBytes: 32 * GIB,
        cpuThreads: 12,
        activeGameOrRender: false,
      },
      qwen36Moe,
      16_384,
    );
    expect(plan8Gb.enabled).toBe(true);
    expect(plan8Gb.cliFlags.length).toBe(2);
    expect(
      plan8Gb.cliFlags[0] === "-ot" || plan8Gb.cliFlags[0] === "--n-cpu-moe",
    ).toBe(true);
    if (plan8Gb.strategy === "all-experts-cpu") {
      expect(plan8Gb.cliFlags).toEqual(["-ot", ".ffn_.*_exps.=CPU"]);
    }

    // 12 GB card + 32 GB RAM running 26B-A4B MoE -> granular `--n-cpu-moe N` partial-layer offload
    const plan12Gb = recommendMoeCpuOffload(
      {
        gpuName: "RTX 4070 12GB",
        totalVramBytes: 12 * GIB,
        freeVramBytes: 11 * GIB,
        systemRamBytes: 32 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
      gemma26Moe,
      16_384,
    );
    expect(plan12Gb.enabled).toBe(true);
    expect(plan12Gb.strategy).toBe("partial-layers");
    expect(plan12Gb.nCpuMoeLayers).toBeGreaterThan(0);
    expect(plan12Gb.nCpuMoeLayers).toBeLessThan(plan12Gb.totalMoeLayers);
    expect(plan12Gb.cliFlags).toEqual(["--n-cpu-moe", String(plan12Gb.nCpuMoeLayers)]);

    // 32 GB card running 26B-A4B MoE -> fits entirely in VRAM, no offload needed
    const plan32Gb = recommendMoeCpuOffload(
      {
        gpuName: "RTX PRO 4500",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 30 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
      gemma26Moe,
      16_384,
    );
    expect(plan32Gb.enabled).toBe(false);
    expect(plan32Gb.strategy).toBe("none");
    expect(plan32Gb.cliFlags).toEqual([]);

    // End-to-end run plan embeds MoE offload flags cleanly
    const runPlan = recommendModelRunPlan(
      {
        gpuName: "RTX 4070 12GB",
        totalVramBytes: 12 * GIB,
        freeVramBytes: 11 * GIB,
        systemRamBytes: 32 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      },
      qwen36Moe,
      { modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf", enableMtp: true },
    );
    expect(runPlan.moeCpuOffload.enabled).toBe(true);
    expect(runPlan.cliArgs).toContain("--spec-type");
    expect(runPlan.cliArgs).toContain("draft-mtp");
    expect(
      runPlan.cliArgs.includes("--n-cpu-moe") || runPlan.cliArgs.includes("-ot"),
    ).toBe(true);
  });
});

describe("Phase 3.1: Native MTP, verified rolling catalog, Vulkan FA recovery, and reasoning-history rules", () => {
  it("enables native MTP (--spec-type draft-mtp) with Q8_0 main KV and unquantized f16 MTP draft cache", () => {
    const qwen36 = requireCatalogEntry("qwen3.6-35b-a3b-moe").model;
    const mtpCfg = resolveMtpLaunchConfig(qwen36, {
      draftTokens: 4,
      flashAttentionSafe: true,
      preferQuantizedMainKv: true,
    });
    expect(mtpCfg.enabled).toBe(true);
    expect(mtpCfg.mtpDraftTokens).toBe(4);
    expect(mtpCfg.mainKvKeyPrecision).toBe("q8_0");
    expect(mtpCfg.mainKvValuePrecision).toBe("q8_0");
    expect(mtpCfg.mtpDraftKvPrecision).toBe("f16");

    const built = buildEngineLlamaCppArgs({
      modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
      model: qwen36,
      contextSize: 32_768,
      lean: true,
      mtpEnabled: true,
      mtpDraftTokens: 4,
      flashAttentionSafe: true,
    });
    expect(built.args).toContain("--spec-type");
    expect(built.args).toContain("draft-mtp");
    expect(built.args).toContain("--spec-draft-n-max");
    expect(built.args[built.args.indexOf("--spec-draft-n-max") + 1]).toBe("4");
    expect(built.args[built.args.indexOf("-ctk") + 1]).toBe("q8_0");
    expect(built.args[built.args.indexOf("-ctv") + 1]).toBe("q8_0");
    // MTP draft cache stays explicitly unquantized (f16)
    expect(built.args[built.args.indexOf("--cache-type-k-draft") + 1]).toBe("f16");
    expect(built.args[built.args.indexOf("--cache-type-v-draft") + 1]).toBe("f16");

    // On Vulkan without FA, main V-cache stays f16 while MTP draft cache remains f16
    const vkSafeMtp = buildEngineLlamaCppArgs({
      modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
      model: qwen36,
      contextSize: 16_384,
      lean: true,
      mtpEnabled: true,
      flashAttentionSafe: false,
    });
    expect(vkSafeMtp.args[vkSafeMtp.args.indexOf("-fa") + 1]).toBe("off");
    expect(vkSafeMtp.args[vkSafeMtp.args.indexOf("-ctv") + 1]).toBe("f16");
    expect(vkSafeMtp.args[vkSafeMtp.args.indexOf("--cache-type-v-draft") + 1]).toBe("f16");

    // LocalEngine.buildLlamaServerLaunchPlan surfaces MTP + backend + args cleanly
    const engine = new LocalEngine({
      modelsDir: "/models",
      choice: "qwen3.6-35b-a3b-moe",
      contextSize: 32_768,
      idleUnloadMs: 0,
      lean: true,
      mtp: { enabled: true, draftTokens: 3 },
      onStatus: () => undefined,
    });
    const plan = engine.buildLlamaServerLaunchPlan({
      platform: "linux",
      gpuName: "NVIDIA RTX 4090",
      totalVramBytes: 24 * GIB,
      freeVramBytes: 22 * GIB,
      systemRamBytes: 64 * GIB,
      cpuThreads: 16,
      activeGameOrRender: false,
    });
    expect(plan.mtp.enabled).toBe(true);
    expect(plan.computeBackend).toBe("cuda");
    expect(plan.args).toContain("draft-mtp");
    expect(plan.args[plan.args.indexOf("--cache-type-k-draft") + 1]).toBe("f16");
  });

  it("recovers from Vulkan V-cache quantization flash_attn crashes in loadModelAndContextWithFallback", async () => {
    expect(
      isVulkanFlashAttentionKvError(new Error("V cache quantization requires flash_attn")),
    ).toBe(true);

    // 1) Proactive guard when preflight flagged vulkanFlashAttentionSupported: false
    const proactiveCalls: Array<{ flash?: unknown; kvV?: unknown }> = [];
    const proactiveLoader = {
      loadModel: vi.fn(async () => ({
        flashAttentionSupported: true,
        createContext: vi.fn(async (opts?: { flashAttention?: unknown; experimentalKvCacheValueType?: unknown }) => {
          proactiveCalls.push({
            flash: opts?.flashAttention,
            kvV: opts?.experimentalKvCacheValueType,
          });
          return "vk-safe-ctx";
        }),
        dispose: vi.fn(async () => undefined),
      })),
    };
    const res1 = await loadModelAndContextWithFallback(proactiveLoader, {
      modelPath: "/models/test.gguf",
      effectiveContextSize: 16_384,
      effectiveLean: true,
      allowLeanKv: true,
      freeVramBytes: 12 * GIB,
      adapter: null,
      computeBackend: "vulkan",
      vulkanFlashAttentionSupported: false,
    });
    expect(res1.cpuFallback).toBe(false);
    expect(res1.flashAttentionFallback).toBe(true);
    expect(proactiveCalls).toEqual([{ flash: false, kvV: undefined }]);

    // 2) Reactive recovery if Vulkan unexpectedly drops FA at runtime
    let attempt = 0;
    const reactiveLoader = {
      loadModel: vi.fn(async (): Promise<LoadableModel<string>> => ({
        flashAttentionSupported: true,
        createContext: vi.fn(async (opts?: { experimentalKvCacheValueType?: unknown }) => {
          attempt += 1;
          if (attempt === 1 && opts?.experimentalKvCacheValueType === "Q8_0") {
            throw new Error("V cache quantization requires flash_attn");
          }
          return "recovered-gpu-ctx";
        }),
        dispose: vi.fn(async () => undefined),
      })),
    };
    const res2 = await loadModelAndContextWithFallback(reactiveLoader, {
      modelPath: "/models/test.gguf",
      effectiveContextSize: 16_384,
      effectiveLean: true,
      allowLeanKv: true,
      freeVramBytes: 12 * GIB,
      adapter: null,
      computeBackend: "vulkan",
    });
    expect(res2.cpuFallback).toBe(false);
    expect(res2.flashAttentionFallback).toBe(true);
    expect(res2.context).toBe("recovered-gpu-ctx");
    expect(attempt).toBe(2);
  });

  it("recognises node-llama-cpp's own out-of-memory error, which sets no name (R3)", () => {
    // node-llama-cpp's InsufficientMemoryError extends Error and never sets `name`.
    class InsufficientMemoryError extends Error {}
    // Worded so only the class can give it away, not the message.
    const unnamed = new InsufficientMemoryError("The model needs more than is free on the card");
    expect(unnamed.name).toBe("Error");
    expect(isVramMemoryError(unnamed)).toBe(true);
    expect(
      isVramMemoryError(new Error("Not enough VRAM to fit the model with the specified settings")),
    ).toBe(true);
    expect(isVramMemoryError(new Error("Loading was cancelled."))).toBe(false);
  });

  it("falls back to the CPU for one load after node-llama-cpp's out-of-memory, then tries the GPU again (R3)", async () => {
    class InsufficientMemoryError extends Error {}
    const gpuLayersSeen: unknown[] = [];
    let cardBusy = true;
    const loader = {
      loadModel: vi.fn(async (opts: { gpuLayers?: unknown }): Promise<LoadableModel<string>> => {
        gpuLayersSeen.push(opts.gpuLayers);
        if (cardBusy && opts.gpuLayers !== 0) {
          throw new InsufficientMemoryError(
            "Not enough VRAM to fit the model with the specified settings",
          );
        }
        return {
          flashAttentionSupported: false,
          createContext: vi.fn(async () => (opts.gpuLayers === 0 ? "cpu-ctx" : "gpu-ctx")),
          dispose: vi.fn(async () => undefined),
        };
      }),
    };
    const opts = {
      modelPath: "/models/test.gguf",
      effectiveContextSize: 16_384,
      effectiveLean: false,
      allowLeanKv: true,
      freeVramBytes: 8 * GIB,
      adapter: null,
    };
    const before = structuredClone(opts);

    const first = await loadModelAndContextWithFallback(loader, opts);
    expect(first.cpuFallback).toBe(true);
    expect(first.context).toBe("cpu-ctx");
    expect(gpuLayersSeen.map((g) => g === 0)).toEqual([false, false, true]);

    cardBusy = false;
    gpuLayersSeen.length = 0;
    const second = await loadModelAndContextWithFallback(loader, opts);
    expect(second.cpuFallback).toBe(false);
    expect(second.context).toBe("gpu-ctx");
    expect(gpuLayersSeen).toHaveLength(1);
    expect(gpuLayersSeen[0]).not.toBe(0);
    // Nothing it was given was changed: the fallback is not a setting.
    expect(opts).toEqual(before);
  });

  it("includes modernized 12-16 GB and 24-32 GB verified catalog entries (Gemma 4, Qwen3.6-35B-A3B MTP, GLM-4.7-Flash)", () => {
    const verifiedModernPresets = ["gemma-4-12b", "qwen3.6-35b-a3b-moe"] as const;
    const pendingModernPresets = [
      "gemma-4-26b-a4b-moe",
      "gemma-4-31b",
      "glm-4.7-flash-moe",
    ] as const;

    for (const id of [...verifiedModernPresets, ...pendingModernPresets]) {
      const entry = requireCatalogEntry(id);
      expect(entry.model.url).toMatch(/^https:\/\/huggingface\.co\/.+\.gguf$/);
      expect(entry.model.sizeBytes).toBeGreaterThan(1_000_000_000);
      const resolved = resolveBrain(id, "/models", 24 * GIB);
      expect(resolved.download?.url).toBe(entry.model.url);
    }

    for (const id of verifiedModernPresets) {
      const entry = requireCatalogEntry(id);
      expect(entry.benchmarkStatus).toBe("verified");
      expect(entry.benchmarks?.overallScorePercent).toBeGreaterThanOrEqual(90);
      expect(entry.benchmarks?.tokensPerSec).toBeGreaterThan(50);
      expect(entry.benchmarks?.measuredAt).toBe(
        id === "qwen3.6-35b-a3b-moe" ? "2026-12-21" : "2026-12-14",
      );
    }
    for (const id of pendingModernPresets) {
      const entry = requireCatalogEntry(id);
      expect(entry.benchmarkStatus).toBe("pending_gpu");
      expect(entry.benchmarks).toBeUndefined();
    }

    expect(ROLLING_MODEL_CATALOG.length).toBeGreaterThanOrEqual(11);
    expect(findCatalogEntry("qwen3.6-35b-a3b-moe")?.model.supportsMtp).toBe(true);
    expect(findCatalogEntry("glm-4.7-flash-moe")?.model.supportsMtp).toBe(true);
  });

  it("enforces per-family reasoning-history rules (preserve for Qwen3.8/GLM-4.7-Flash; strip prior thoughts for Gemma 4 except active tool turns)", () => {
    const qwenRule = resolveReasoningHistoryRule("qwen3.8-27b");
    const glmRule = resolveReasoningHistoryRule("glm-4.7-flash-moe");
    const gemmaRule = resolveReasoningHistoryRule("gemma-4-26b-a4b-moe");

    expect(qwenRule.preservePriorTurnThoughtsOnNextUserTurn).toBe(true);
    expect(glmRule.preservePriorTurnThoughtsOnNextUserTurn).toBe(true);
    expect(gemmaRule.preservePriorTurnThoughtsOnNextUserTurn).toBe(false);
    expect(gemmaRule.preserveThinkingDuringToolTurns).toBe(true);

    const completedWithToolHistory: ChatHistoryItem[] = [
      { type: "user", text: "Check CPU load" },
      {
        type: "model",
        response: [
          { type: "segment", segmentType: "thought", text: "I should check system status.", ended: true },
          {
            type: "functionCall",
            name: "ship_status",
            params: {},
            result: "CPU 12%",
          },
          { type: "segment", segmentType: "thought", text: "Load is low, reply concisely.", ended: true },
          "<thought>hidden inline</thought>\nCPU load is 12%.",
        ],
      },
    ];

    // Qwen3.8 & GLM-4.7-Flash preserve thinking across tool turns and next user turns
    const keptQwen = applyReasoningHistoryPolicy(completedWithToolHistory, qwenRule);
    const qwenResp = (keptQwen[1] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(qwenResp.filter((p) => typeof p !== "string" && p.type === "segment")).toHaveLength(2);

    const keptGlm = applyReasoningHistoryPolicy(completedWithToolHistory, glmRule);
    const glmResp = (keptGlm[1] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(glmResp.filter((p) => typeof p !== "string" && p.type === "segment")).toHaveLength(2);

    // Gemma 4 strips prior thoughts before next user turn while preserving tool calls & visible text
    const strippedGemma = applyReasoningHistoryPolicy(completedWithToolHistory, gemmaRule);
    const gemmaResp = (strippedGemma[1] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(gemmaResp.filter((p) => typeof p !== "string" && p.type === "segment")).toHaveLength(0);
    expect(gemmaResp.filter((p) => typeof p !== "string" && p.type === "functionCall")).toHaveLength(1);
    expect(gemmaResp.find((p) => typeof p === "string")).toBe("CPU load is 12%.");

    // Gemma 4 PRESERVES thoughts during an active tool-call turn (auto-detected trailing functionCall)
    const activeToolHistory: ChatHistoryItem[] = [
      ...completedWithToolHistory,
      { type: "user", text: "Now list running timers" },
      {
        type: "model",
        response: [
          { type: "segment", segmentType: "thought", text: "Need to inspect timers tool.", ended: true },
          {
            type: "functionCall",
            name: "list_timers",
            params: {},
            result: "2 timers",
          },
        ],
      },
    ];
    const gemmaMidTool = applyReasoningHistoryPolicy(activeToolHistory, gemmaRule);
    // Prior completed turn's thoughts stripped:
    const priorTurnResp = (gemmaMidTool[1] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(priorTurnResp.filter((p) => typeof p !== "string" && p.type === "segment")).toHaveLength(0);
    // Active trailing tool-call turn's thoughts preserved:
    const activeTurnResp = (gemmaMidTool[3] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(activeTurnResp.filter((p) => typeof p !== "string" && p.type === "segment")).toHaveLength(1);

    // LocalEngine enforces family reasoning policy via prepareHistoryForNextUserTurn()
    const gemmaEngine = new LocalEngine({
      modelsDir: "/models",
      choice: "gemma-4-12b",
      contextSize: 16_384,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    expect(gemmaEngine.reasoningHistoryRule().policy).toBe("strip-before-user-turn");
    gemmaEngine.setHistory(completedWithToolHistory);
    const cleaned = gemmaEngine.prepareHistoryForNextUserTurn();
    const cleanedModelResp = (cleaned[1] as Extract<ChatHistoryItem, { type: "model" }>).response;
    expect(cleanedModelResp.some((p) => typeof p !== "string" && p.type === "segment")).toBe(false);
  });
});
