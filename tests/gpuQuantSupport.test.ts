import { describe, expect, it } from "vitest";
import {
  detectNvidiaGpuCapabilities,
  parseComputeCapability,
  parseNvidiaSmiGpuCsv,
  probeLlamaServerFp4Support,
  resolveEffectiveQuantProfile,
  type LlamaServerFp4Support,
  type NvidiaGpuInfo,
} from "../src/core/gpuQuantSupport.ts";
import { buildManagedLlamaServerArgs } from "../src/core/llamaServerBackend.ts";

const RTX_PRO_4500_BLACKWELL: NvidiaGpuInfo = {
  name: "NVIDIA RTX PRO 4500 Blackwell",
  computeCapMajor: 12,
  computeCapMinor: 0,
  computeCap: "12.0",
  smArch: "sm_120",
  memoryTotalMiB: 32623,
  driverVersion: "620.85.02",
  isBlackwellSm120: true,
};

const RTX_4090_ADA: NvidiaGpuInfo = {
  name: "NVIDIA GeForce RTX 4090",
  computeCapMajor: 8,
  computeCapMinor: 9,
  computeCap: "8.9",
  smArch: "sm_89",
  memoryTotalMiB: 24564,
  driverVersion: "570.124.04",
  isBlackwellSm120: false,
};

const FP4_CAPABLE_RUNTIME: LlamaServerFp4Support = {
  probed: true,
  binaryPath: "/usr/local/lib/ollama/llama-server",
  version: "0.4.1-dev (build 1, commit 391fac164)",
  cudaBackendPath: "/usr/local/lib/ollama/cuda_v13/libggml-cuda.so",
  mxfp4Supported: true,
  nvfp4Supported: true,
  blackwellNativeFp4Compiled: true,
  quantizeMxfp4MoeSupported: true,
  evidence: ["BLACKWELL_NATIVE_FP4", "GGML_TYPE_MXFP4", "GGML_TYPE_NVFP4"],
  reason: "FP4 kernels verified.",
};

const NO_FP4_RUNTIME: LlamaServerFp4Support = {
  probed: true,
  binaryPath: "/usr/bin/llama-server",
  version: "0.2.0",
  cudaBackendPath: null,
  mxfp4Supported: false,
  nvfp4Supported: false,
  blackwellNativeFp4Compiled: false,
  quantizeMxfp4MoeSupported: false,
  evidence: [],
  reason: "No FP4 kernels detected.",
};

describe("Blackwell SM120 NVFP4/MXFP4 GPU detection and runtime capability gate", () => {
  it("parses NVIDIA compute capabilities and identifies SM120+ Blackwell GPUs", () => {
    expect(parseComputeCapability("12.0")).toEqual({
      major: 12,
      minor: 0,
      computeCap: "12.0",
      smArch: "sm_120",
    });
    expect(parseComputeCapability("8.9")).toEqual({
      major: 8,
      minor: 9,
      computeCap: "8.9",
      smArch: "sm_89",
    });
    expect(parseComputeCapability("invalid")).toBeNull();

    const parsed = parseNvidiaSmiGpuCsv(
      [
        "NVIDIA GeForce RTX 4090, 8.9, 24564 MiB, 570.124.04",
        "NVIDIA RTX PRO 4500 Blackwell, 12.0, 32623 MiB, 620.85.02",
      ].join("\n"),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.isBlackwellSm120).toBe(false);
    expect(parsed[1]?.isBlackwellSm120).toBe(true);
    expect(parsed[1]?.memoryTotalMiB).toBe(32623);
  });

  it("detects NVIDIA GPU capabilities via execFile and handles missing nvidia-smi gracefully", async () => {
    const ok = await detectNvidiaGpuCapabilities({
      nvidiaSmiBinary: "/mock/bin/nvidia-smi",
      execFileImpl: async () => ({
        stdout: "NVIDIA RTX PRO 4500 Blackwell, 12.0, 32623 MiB, 620.85.02\n",
        stderr: "",
      }),
    });
    expect(ok.available).toBe(true);
    expect(ok.hasBlackwellSm120).toBe(true);
    expect(ok.primaryGpu?.smArch).toBe("sm_120");

    const missing = await detectNvidiaGpuCapabilities({
      nvidiaSmiBinary: "/mock/bin/nvidia-smi",
      execFileImpl: async () => {
        throw new Error("spawn nvidia-smi ENOENT");
      },
    });
    expect(missing.available).toBe(false);
    expect(missing.hasBlackwellSm120).toBe(false);
    expect(missing.primaryGpu).toBeNull();

    let called = false;
    const unresolved = await detectNvidiaGpuCapabilities({
      nvidiaSmiBinary: null,
      execFileImpl: async () => {
        called = true;
        return { stdout: "", stderr: "" };
      },
    });
    expect(called).toBe(false);
    expect(unresolved.available).toBe(false);
    expect(unresolved.primaryGpu).toBeNull();
  });

  it("probes llama-server version and compiled NVFP4/MXFP4 kernel markers", async () => {
    const supported = await probeLlamaServerFp4Support("/mock/llama-server", {
      execFileImpl: async () => ({
        stdout: "version: 0.4.1-dev (build 1, commit 391fac164)\n",
        stderr: "",
      }),
      inspectMarkersImpl: async () => [
        "BLACKWELL_NATIVE_FP4",
        "GGML_TYPE_NVFP4",
        "GGML_TYPE_MXFP4",
      ],
    });
    expect(supported.probed).toBe(true);
    expect(supported.nvfp4Supported).toBe(true);
    expect(supported.mxfp4Supported).toBe(true);
    expect(supported.blackwellNativeFp4Compiled).toBe(true);

    const legacy = await probeLlamaServerFp4Support("/mock/old-llama-server", {
      execFileImpl: async () => ({ stdout: "version: 0.1.0\n", stderr: "" }),
      inspectMarkersImpl: async () => [],
    });
    expect(legacy.nvfp4Supported).toBe(false);
    expect(legacy.mxfp4Supported).toBe(false);
  });

  it("holds Q4_K_M as default unless NVFP4/MXFP4 is opted-in, SM120+runtime verified, and passes 3-run eval gate", () => {
    // Default (no preference) holds Q4_K_M even on Blackwell + FP4 runtime.
    const def = resolveEffectiveQuantProfile({
      gpu: RTX_PRO_4500_BLACKWELL,
      runtimeSupport: FP4_CAPABLE_RUNTIME,
    });
    expect(def.effectiveQuant).toBe("Q4_K_M");
    expect(def.fallbackOccurred).toBe(false);

    // Preferred NVFP4 without evalNonRegressionVerified falls back to Q4_K_M (kill-criterion).
    const unverified = resolveEffectiveQuantProfile({
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: false,
      gpu: RTX_PRO_4500_BLACKWELL,
      runtimeSupport: FP4_CAPABLE_RUNTIME,
    });
    expect(unverified.effectiveQuant).toBe("Q4_K_M");
    expect(unverified.fallbackOccurred).toBe(true);
    expect(unverified.promotionGatePassed).toBe(false);
    expect(unverified.gateReasons.some((r) => r.includes("evalNonRegressionVerified"))).toBe(true);

    // Non-Blackwell SM89 falls back to Q4_K_M even when evalNonRegressionVerified=true.
    const nonBlackwell = resolveEffectiveQuantProfile({
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: true,
      gpu: RTX_4090_ADA,
      runtimeSupport: FP4_CAPABLE_RUNTIME,
    });
    expect(nonBlackwell.effectiveQuant).toBe("Q4_K_M");
    expect(nonBlackwell.fallbackOccurred).toBe(true);

    // Legacy runtime without FP4 kernels falls back to Q4_K_M.
    const legacyRuntime = resolveEffectiveQuantProfile({
      preferredQuant: "MXFP4",
      optInFp4: true,
      evalNonRegressionVerified: true,
      artifactAvailable: true,
      gpu: RTX_PRO_4500_BLACKWELL,
      runtimeSupport: NO_FP4_RUNTIME,
    });
    expect(legacyRuntime.effectiveQuant).toBe("Q4_K_M");
    expect(legacyRuntime.fallbackOccurred).toBe(true);

    // Omitting artifactAvailable MUST fail closed and hold Q4_K_M!
    const missingArtifactFlag = resolveEffectiveQuantProfile({
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: true,
      gpu: RTX_PRO_4500_BLACKWELL,
      runtimeSupport: FP4_CAPABLE_RUNTIME,
    });
    expect(missingArtifactFlag.effectiveQuant).toBe("Q4_K_M");
    expect(missingArtifactFlag.fallbackOccurred).toBe(true);
    expect(missingArtifactFlag.promotionGatePassed).toBe(false);

    // Full promotion succeeds ONLY when all 5 gates pass.
    const promoted = resolveEffectiveQuantProfile({
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: true,
      artifactAvailable: true,
      gpu: RTX_PRO_4500_BLACKWELL,
      runtimeSupport: FP4_CAPABLE_RUNTIME,
    });
    expect(promoted.effectiveQuant).toBe("NVFP4");
    expect(promoted.fallbackOccurred).toBe(false);
    expect(promoted.promotionGatePassed).toBe(true);
  });

  it("integrates effectiveQuantProfile into buildManagedLlamaServerArgs while holding Q4_K_M default", () => {
    const argsRes = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        preferredQuant: "NVFP4",
        optInFp4: true,
        evalNonRegressionVerified: false,
      },
      port: 8080,
      apiKey: "test-key",
      gpuInfo: RTX_PRO_4500_BLACKWELL,
      fp4Support: FP4_CAPABLE_RUNTIME,
    });
    expect(argsRes.effectiveQuantProfile.effectiveQuant).toBe("Q4_K_M");
    expect(argsRes.effectiveQuantProfile.fallbackOccurred).toBe(true);
    expect(argsRes.effectiveQuantProfile.blackwellSm120Detected).toBe(true);
  });
});
