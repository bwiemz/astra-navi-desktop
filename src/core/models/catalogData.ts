import type {
  BrainModel,
  DedicatedVisionModel,
  KvCachePrecision,
  ModelQuantization,
  ReasoningHistoryPolicyId,
  ReasoningHistoryRule,
  SpeculativeDraftModel,
} from "./types.ts";

export const MODELS_GIB = 1024 ** 3;

/** Minimum OS/compositor VRAM safety reserve (GiB) kept free before admitting a GPU draft model. */
export const SPECULATIVE_DRAFT_VRAM_RESERVE_GB = 1.5;

export const KV_PRECISION_FACTOR: Record<KvCachePrecision, number> = {
  f16: 1.0,
  q8_0: 0.55,
  f8_e4m3: 0.52,
  q4_0: 0.3,
  tq4: 0.28,
  tq3: 0.21,
};

export const QUANT_MULTIPLIER: Record<ModelQuantization, number> = {
  Q8_0: 1.78,
  Q6_K: 1.42,
  Q5_K_M: 1.21,
  Q4_K_M: 1.0,
  IQ4_XS: 0.86,
  IQ3_S: 0.72,
};

export const QUANT_PRECISION_ORDER: readonly ModelQuantization[] = [
  "Q8_0",
  "Q6_K",
  "Q5_K_M",
  "Q4_K_M",
  "IQ4_XS",
  "IQ3_S",
];

export const DRAFT_MODELS: readonly SpeculativeDraftModel[] = [
  {
    id: "qwen3.5-0.8b",
    family: "qwen3.5",
    fileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    vramGb: 0.75,
    maxTargetParamsB: 14,
    expectedSpeedup: 1.85,
    specType: "draft-simple",
    upstreamRevision: "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
    url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf",
    sizeBytes: 532_517_120,
    sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
  {
    id: "qwen3.5-2b",
    family: "qwen3.5",
    fileName: "Qwen3.5-2B-Q4_K_M.gguf",
    vramGb: 1.55,
    maxTargetParamsB: 32,
    expectedSpeedup: 2.15,
    specType: "draft-simple",
    upstreamRevision: "f6d5376be1edb4d416d56da11e5397a961aca8ae",
    url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
    sizeBytes: 1_280_835_840,
    sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
  {
    id: "qwen3.5-4b",
    family: "qwen3.5",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    vramGb: 2.9,
    maxTargetParamsB: 120,
    expectedSpeedup: 2.4,
    specType: "draft-simple",
    upstreamRevision: "e87f176479d0855a907a41277aca2f8ee7a09523",
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
    sizeBytes: 2_740_937_888,
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
];

export const BRAIN_MODELS: Record<BrainModel["id"], BrainModel> = {
  small: {
    id: "small",
    label: "Small (Qwen3.5 4B)",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
    sizeBytes: 2_740_937_888,
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    vramGb: 4,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 32_768,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 32,
      fullAttentionLayers: 8,
      linearAttentionLayers: 24,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 50_331_648, // ~48 MiB fixed DeltaNet recurrent state
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 4,
    activeParamsB: 4,
    mmproj: {
      fileName: "Qwen3.5-4B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/mmproj-F16.gguf",
      sizeBytes: 672_423_616,
      sha256: "cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864",
    },
  },
  standard: {
    id: "standard",
    label: "Standard (Qwen3.5 9B)",
    fileName: "Qwen3.5-9B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
    sizeBytes: 5_680_522_464,
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    vramGb: 7,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 32_768,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 32,
      fullAttentionLayers: 8,
      linearAttentionLayers: 24,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 67_108_864, // ~64 MiB fixed DeltaNet recurrent state
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 9,
    activeParamsB: 9,
    mmproj: {
      fileName: "Qwen3.5-9B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/mmproj-F16.gguf",
      sizeBytes: 918_166_080,
      sha256: "f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f",
    },
  },
  large: {
    id: "large",
    label: "Large (Qwen3.8 27B)",
    fileName: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/Qwen3.8-27B-UD-Q4_K_M.gguf",
    sizeBytes: 16_564_259_744,
    sha256: "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529",
    vramGb: 19,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 65_536,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 64,
      fullAttentionLayers: 16,
      linearAttentionLayers: 48,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 134_217_728, // ~128 MiB fixed recurrent state across 48 linear layers
    },
    supportsMtp: true,
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 27,
    activeParamsB: 27,
    mmproj: {
      fileName: "Qwen3.8-27B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/mmproj-F16.gguf",
      sizeBytes: 927_607_488,
      sha256: "cbb841a9ee0636b2ec172f5bb8df2ea8dfeb01e90fe7c6126581d662a0b4e43e",
    },
  },
  xl: {
    id: "xl",
    label: "Extra Large (Qwen3.5 122B-A10B MoE)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
    sha256: "5e810f890244ce3e3699f1e9a3611fa6567a8f50123523a9fcf9bf4175d89947",
    vramGb: 48,
    architecture: "moe",
    quantization: "IQ3_S",
    kvBytesPerToken: 24_576,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 48,
      fullAttentionLayers: 12,
      linearAttentionLayers: 36,
      kvHeads: 2,
      headDim: 256,
      recurrentStateBytes: 100_663_296, // ~96 MiB fixed recurrent state across 36 linear layers
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 122,
    activeParamsB: 10,
    minCpuMoeHostRamGb: 64,
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
      sha256: "691af71bd41d437ce4a1d989f589c4b492237d702b33819ed8f897f9fae6e725",
    },
  },
};

/** Optional Mixture-of-Experts catalog entries (fast active-parameter inference on 24–48 GB GPUs). */
export const MOE_WORKSTATION_MODELS: Record<"largeMoe" | "xlMoe", BrainModel> = {
  largeMoe: {
    id: "large",
    label: "Large MoE (Qwen3.5 35B-A3B)",
    fileName: "Qwen3.5-35B-A3B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a17be43adabd7066b7a86075ff935c6a4e2/Qwen3.5-35B-A3B-Q4_K_M.gguf",
    sizeBytes: 22_016_023_168,
    sha256: "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
    vramGb: 24,
    architecture: "moe",
    quantization: "Q4_K_M",
    kvBytesPerToken: 20_480,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 40,
      fullAttentionLayers: 10,
      linearAttentionLayers: 30,
      kvHeads: 2,
      headDim: 256,
      recurrentStateBytes: 83_886_080, // ~80 MiB fixed recurrent state across 30 linear layers
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 35,
    activeParamsB: 3,
    minCpuMoeHostRamGb: 32,
    mmproj: {
      fileName: "Qwen3.5-35B-A3B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a17be43adabd7066b7a86075ff935c6a4e2/mmproj-F16.gguf",
      sizeBytes: 899_283_648,
      sha256: "a516ab92e8240da4734d68352bdfba84c16e830ee40010b8fac80d69c77272ff",
    },
  },
  xlMoe: {
    id: "xl",
    label: "Extra Large MoE (Qwen3.5 122B-A10B)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
    sha256: "5e810f890244ce3e3699f1e9a3611fa6567a8f50123523a9fcf9bf4175d89947",
    vramGb: 48,
    architecture: "moe",
    quantization: "IQ3_S",
    kvBytesPerToken: 24_576,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 48,
      fullAttentionLayers: 12,
      linearAttentionLayers: 36,
      kvHeads: 2,
      headDim: 256,
      recurrentStateBytes: 100_663_296,
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 122,
    activeParamsB: 10,
    minCpuMoeHostRamGb: 64,
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
      sha256: "691af71bd41d437ce4a1d989f589c4b492237d702b33819ed8f897f9fae6e725",
    },
  },
};

/**
 * Small dedicated vision models for the `llama-server` sidecar (~1.1–1.9 GB on disk) so
 * mid-chat `look_at_screen` runs quickly on GPU while the main 9B/27B brain stays loaded,
 * instead of loading a second full copy of the brain.
 */
export const VISION_SIDECAR_MODELS: Record<"compact" | "standard", DedicatedVisionModel> = {
  compact: {
    id: "qwen3.5-0.8b-vl",
    label: "Qwen3.5 0.8B Vision",
    modelFileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    modelUrl:
      "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf",
    modelSizeBytes: 532_517_120,
    modelSha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    mmproj: {
      fileName: "Qwen3.5-0.8B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/mmproj-F16.gguf",
      sizeBytes: 204_987_232,
      sha256: "56e4c6cfe73b0c82e3e82bc518d7591997e61d81f723fc41a586f4fa69ea2453",
    },
    vramGb: 1.5,
  },
  standard: {
    id: "qwen3.5-2b-vl",
    label: "Qwen3.5 2B Vision",
    modelFileName: "Qwen3.5-2B-Q4_K_M.gguf",
    modelUrl:
      "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
    modelSizeBytes: 1_280_835_840,
    modelSha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    mmproj: {
      fileName: "Qwen3.5-2B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/mmproj-F16.gguf",
      sizeBytes: 668_227_264,
      sha256: "7035e9cb8d7c6a9681d07eef9a364783e86ea4cd73faab2eabb4f43a101830c7",
    },
    vramGb: 2.3,
  },
};

/** Per-family reasoning-history retention policies for multi-turn chat and tool-calling loops. */
export const FAMILY_REASONING_HISTORY_RULES: Record<
  ReasoningHistoryPolicyId,
  ReasoningHistoryRule
> = {
  "preserve-across-tools": {
    policy: "preserve-across-tools",
    family: "Qwen3.5/3.6/3.8 & GLM-4.7-Flash",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: true,
    notes:
      "Preserves thinking blocks across interleaved tool-calling turns and subsequent turns per Qwen3.8 / GLM-4.7 reasoning templates.",
  },
  "strip-before-user-turn": {
    policy: "strip-before-user-turn",
    family: "Gemma 4",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: false,
    notes:
      "Strips prior completed turns' thought segments before the next user turn while preserving thoughts during an active tool-call turn per Gemma 4 spec.",
  },
  default: {
    policy: "default",
    family: "Generic",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: false,
    notes:
      "Conservative default: preserves thoughts inside active tool loops and strips completed prior thoughts before the next user turn.",
  },
};
