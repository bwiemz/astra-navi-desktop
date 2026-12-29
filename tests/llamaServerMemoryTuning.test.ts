import { describe, expect, it } from "vitest";
import {
  resolveDflashDraftUbatchSize,
  resolveSpeculativeDecodingArgs,
} from "../src/core/kvCompression.ts";
import { recommendModelRunPlan, type HardwareProfile } from "../src/core/hardwareTuner.ts";
import {
  buildManagedLlamaServerArgs,
  parseLlamaServerHelpOutput,
} from "../src/core/llamaServerBackend/capabilitiesAndArgs.ts";
import {
  estimateManagedLlamaResourceFootprint,
  resolveDefaultCheckpointMinStep,
  resolveDefaultCtxCheckpoints,
} from "../src/core/llamaServerBackend/resourceFootprint.ts";
import { resolveGpuUbatchSize } from "../src/core/llamaServerBackend/speculativeAndBatch.ts";
import type {
  LlamaServerCapabilities,
  ManagedLlamaResourceFootprintInput,
  ManagedLlamaServerArgsInput,
  ManagedLlamaServerConfig,
} from "../src/core/llamaServerBackend/types.ts";
import {
  findCatalogEntry,
  PINNED_SPECULATIVE_DRAFT_ASSETS,
  resolveSpeculativeDraftForModel,
  ROLLING_MODEL_CATALOG,
  speculativeDraftVramGb,
} from "../src/core/models.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";

/**
 * The model server's memory: the draft's own micro-batch, the recurrent-state checkpoints, the
 * main micro-batch, and what the app's estimates say of each. The figures compared with are the
 * ones measured on a real card (9B with its draft 7,140 MiB, 4B with its draft 4,220 MiB).
 */

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const HELP_WITHOUT_DRAFT_UBATCH = `
usage: llama-server [options]
-b,    --batch-size N                   logical maximum batch size (default: 2048)
-ub,   --ubatch-size N                  physical maximum batch size (default: 512)
-ctk,  --cache-type-k TYPE              KV cache data type for K
-ctv,  --cache-type-v TYPE              KV cache data type for V
-fa,   --flash-attn [on|off|auto]       set Flash Attention use
-np,   --parallel N                     number of server slots
-kvu,  --kv-unified, -no-kvu            use single unified KV buffer
-cram, --cache-ram N                    set the maximum cache size in MiB
-ctxcp, --ctx-checkpoints, --swa-checkpoints N   max number of context checkpoints
-md,   --spec-draft-model FNAME         draft model for speculative decoding
-ngld, --spec-draft-ngl N               number of layers to store in VRAM for the draft
--spec-draft-n-max N                    number of tokens to draft
--spec-draft-sampling TYPE              greedy or probabilistic
--spec-type none,draft-simple,draft-mtp,draft-dflash,draft-dflash2,ngram-mod
--jinja                                 use jinja template
`;
const HELP_WITH_DRAFT_UBATCH = `${HELP_WITHOUT_DRAFT_UBATCH}
--spec-draft-n-ubatch N                 physical maximum batch size of the draft context
`;

const caps = (help: string): LlamaServerCapabilities =>
  parseLlamaServerHelpOutput(help, "/bin/llama-server", 1);
const WITH = caps(HELP_WITH_DRAFT_UBATCH);
const WITHOUT = caps(HELP_WITHOUT_DRAFT_UBATCH);

const PAIRS = {
  "4b": {
    modelPath: "/models/Qwen3.5-4B-Q4_K_M.gguf",
    modelId: "qwen3.5-4b",
    draft: "/models/qwen35-4b-dflash-Q4_K_M.gguf",
    specType: "draft-dflash" as const,
  },
  "9b": {
    modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
    modelId: "qwen3.5-9b",
    draft: "/models/qwen3.5-9b-dflash-Q4_K_M.gguf",
    specType: "draft-dflash" as const,
  },
  "27b": {
    modelPath: "/models/Qwen3.8-27B-UD-Q4_K_M.gguf",
    modelId: "qwen3.8-27b",
    draft: "/models/Qwen3.8-27B-DFlash2-Q4_K_M.gguf",
    specType: "draft-dflash2" as const,
  },
};

const PROFILE: HardwareProfile = {
  gpuName: "Test card",
  gpuVendor: "nvidia",
  totalVramBytes: 32 * GIB,
  freeVramBytes: 31 * GIB,
  systemRamBytes: 64 * GIB,
  cpuThreads: 16,
  activeGameOrRender: false,
};

function launch(
  pair: keyof typeof PAIRS,
  overrides: Partial<ManagedLlamaServerArgsInput> = {},
  config: Partial<ManagedLlamaServerConfig> = {},
): ReturnType<typeof buildManagedLlamaServerArgs> {
  const p = PAIRS[pair];
  return buildManagedLlamaServerArgs({
    config: {
      enabled: true,
      modelPath: p.modelPath,
      modelId: p.modelId,
      contextSize: 16_384,
      speculativeMode: "auto",
      ...config,
    },
    port: 18_080,
    apiKey: "k",
    capabilities: WITH,
    hostRamBytes: 64 * GIB,
    totalVramBytes: 32 * GIB,
    freeVramBytes: 31 * GIB,
    verifiedDraftModelPath: p.draft,
    draftVerificationCompleted: true,
    verifiedDraftSpecType: p.specType,
    ...overrides,
  });
}

const flag = (args: readonly string[], name: string): string | null =>
  args.includes(name) ? (args[args.indexOf(name) + 1] ?? null) : null;

function footprint(
  pair: keyof typeof PAIRS,
  extra: Partial<ManagedLlamaResourceFootprintInput> = {},
): ReturnType<typeof estimateManagedLlamaResourceFootprint> {
  const p = PAIRS[pair];
  return estimateManagedLlamaResourceFootprint({
    modelPath: p.modelPath,
    modelId: p.modelId,
    gpuLayers: "99",
    contextSize: 16_384,
    kvKeyPrecision: "q8_0",
    kvValuePrecision: "q8_0",
    parallelSlots: 2,
    kvUnified: true,
    mtpEnabled: false,
    cpuMoeLayers: null,
    cacheRamMb: 4096,
    ...extra,
  });
}

function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

const NINE_B = present(findCatalogEntry("qwen3.5-9b")).model;

describe("the draft's own micro-batch", () => {
  it("is passed at 128 for both DFlash kinds when the server lists the flag", () => {
    expect(flag(launch("9b").args, "--spec-draft-n-ubatch")).toBe("128");
    expect(launch("9b").draftUbatchSize).toBe(128);
    const big = launch("27b");
    expect(big.activeSpecType).toBe("draft-dflash2");
    expect(flag(big.args, "--spec-draft-n-ubatch")).toBe("128");
  });

  it("is never passed to a server whose help does not list it, or that was not asked", () => {
    const old = launch("9b", { capabilities: WITHOUT });
    expect(old.activeSpecType).toBe("draft-dflash");
    expect(old.args).not.toContain("--spec-draft-n-ubatch");
    expect(old.draftUbatchSize).toBeNull();
    for (const capabilities of [null, undefined, {}, { supportsSpecDraftNMax: true }]) {
      const { cliArgs } = resolveSpeculativeDecodingArgs({
        mode: "draft-dflash",
        draftModelPath: PAIRS["9b"].draft,
        draftTokens: 6,
        parallelSlots: 2,
        capabilities: capabilities ? { supportsDflash: true, ...capabilities } : capabilities,
      });
      expect(cliArgs).not.toContain("--spec-draft-n-ubatch");
    }
  });

  it("is only for DFlash drafts", () => {
    const simple = resolveSpeculativeDecodingArgs({
      mode: "draft-simple",
      draftModelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      parallelSlots: 2,
      capabilities: WITH,
    });
    expect(simple.activeMode).toBe("draft-simple");
    expect(simple.cliArgs).not.toContain("--spec-draft-n-ubatch");
    expect(
      resolveSpeculativeDecodingArgs({ mode: "mtp", capabilities: WITH }).cliArgs,
    ).not.toContain("--spec-draft-n-ubatch");
  });

  it("always holds one draft step of every slot, which the server insists on", () => {
    for (let slots = 1; slots <= 8; slots += 1) {
      for (const draftTokens of [1, 6, 15, 16, 40]) {
        const size = resolveDflashDraftUbatchSize({
          specType: "draft-dflash2",
          draftTokens,
          parallelSlots: slots,
          capabilities: WITH,
        });
        const length = Math.min(16, draftTokens);
        expect(size).toBe(Math.max(128, slots * (length + 1)));
      }
    }
    // Eight slots with the longest draft are the one case that needs more than 128.
    const eight = launch("9b", {}, { parallelSlots: 8, mtpDraftTokens: 16 });
    expect(flag(eight.args, "-np")).toBe("8");
    expect(flag(eight.args, "--spec-draft-n-ubatch")).toBe("136");
  });

  it("follows an explicitly chosen DFlash mode too", () => {
    const explicit = launch("9b", {}, { speculativeMode: "draft-dflash" });
    expect(explicit.activeSpecType).toBe("draft-dflash");
    expect(flag(explicit.args, "--spec-draft-n-ubatch")).toBe("128");
  });
});

describe("what a draft is estimated to take on the card", () => {
  it("covers the measured use of the 4B and 9B pairs with a margin", () => {
    const withDraft = (pair: "4b" | "9b"): number =>
      footprint(pair, { draftModelPath: PAIRS[pair].draft, draftUbatchSize: 128 }).vramBytes / MIB;
    expect(withDraft("9b")).toBeGreaterThan(7140 + 100);
    expect(withDraft("9b")).toBeLessThan(8790);
    expect(withDraft("4b")).toBeGreaterThan(4220 + 100);
  });

  it("stays at the larger value for every launch that was not measured", () => {
    const pin = present(PINNED_SPECULATIVE_DRAFT_ASSETS.find((a) => a.id === "dflash-qwen3.5-9b"));
    expect(speculativeDraftVramGb(pin, { draftUbatchSize: 128, parallelSlots: 2 })).toBe(1.7);
    expect(speculativeDraftVramGb(pin, { draftUbatchSize: 128, parallelSlots: 1 })).toBe(1.7);
    for (const shape of [
      null,
      undefined,
      { draftUbatchSize: null, parallelSlots: 2 },
      { draftUbatchSize: 256, parallelSlots: 2 },
      { draftUbatchSize: 128, parallelSlots: 3 },
    ]) {
      expect(speculativeDraftVramGb(pin, shape)).toBe(pin.vramGb);
    }
  });

  it("has a smaller value only for the pairs whose use was measured", () => {
    const measured = PINNED_SPECULATIVE_DRAFT_ASSETS.filter((a) => a.smallUbatchVramGb !== undefined);
    expect(measured.map((a) => a.id)).toEqual(["dflash-qwen3.5-4b", "dflash-qwen3.5-9b"]);
    const plain = footprint("27b", { draftModelPath: PAIRS["27b"].draft });
    const small = footprint("27b", { draftModelPath: PAIRS["27b"].draft, draftUbatchSize: 128 });
    expect(small.vramBytes).toBe(plain.vramBytes);
  });

  it("admits the 9B draft where only the smaller micro-batch makes it fit", () => {
    // A 12 GB card whose picture reader already took its part.
    const card = { totalVramBytes: 12 * GIB, freeVramBytes: Math.round(9.4 * GIB) };
    expect(launch("9b", card).activeSpecType).toBe("draft-dflash");
    expect(launch("9b", { ...card, capabilities: WITHOUT }).activeSpecType).toBe("none");
    const less = { ...card, freeVramBytes: Math.round(9.1 * GIB) };
    expect(launch("9b", less).activeSpecType).toBe("none");
  });

  it("admits no 27B plan that was refused before", () => {
    const need = footprint("27b", { draftModelPath: PAIRS["27b"].draft }).vramBytes + 1.5 * GIB;
    const card = { totalVramBytes: 24 * GIB, freeVramBytes: need - 64 * MIB };
    expect(launch("27b", card).activeSpecType).not.toBe("draft-dflash2");
    expect(launch("27b", { ...card, freeVramBytes: need + 64 * MIB }).activeSpecType).toBe(
      "draft-dflash2",
    );
  });

  it("still refuses every draft on an 8 GB card, however small it became", () => {
    const card = { totalVramBytes: 8 * GIB, freeVramBytes: 8 * GIB };
    for (const pair of ["4b", "9b"] as const) {
      const built = launch(pair, card);
      expect(built.activeDraftModelPath).toBeNull();
      expect(built.args).not.toContain("-md");
      const match = resolveSpeculativeDraftForModel(PAIRS[pair].modelId, "/models", 8 * GIB, {
        totalVramBytes: 8 * GIB,
        fileExists: () => true,
        requireOnDisk: false,
        launchShape: () => ({ draftUbatchSize: 128, parallelSlots: 2 }),
      });
      expect(match?.fitsVram).toBe(false);
    }
  });
});

describe("the draft's own store", () => {
  const capabilities = caps(
    `${HELP_WITH_DRAFT_UBATCH}\n--cache-type-k-draft TYPE\n--cache-type-v-draft TYPE\n`,
  );
  const types = (built: ReturnType<typeof launch>): (string | null)[] =>
    ["--cache-type-k-draft", "--cache-type-v-draft"].map((name) => flag(built.args, name));

  it("is compressed like the brain's, and makes every restore point smaller", () => {
    const small = launch("9b", { capabilities });
    expect(types(small)).toEqual(["q8_0", "q8_0"]);
    expect(small.draftKvPrecision).toBe("q8_0");
    const full = launch("9b");
    expect(types(full)).toEqual([null, null]);
    expect(small.cacheRamMb).toBeLessThan(full.cacheRamMb);
    const points = (draftKvPrecision: "f16" | "q8_0"): number =>
      footprint("9b", { ctxCheckpoints: 1, draftModelPath: PAIRS["9b"].draft, draftKvPrecision })
        .breakdown.ctxCheckpointRamBytes / 2 / MIB;
    // Measured: 139.6 and 102.1 MiB.
    expect(points("f16")).toBeGreaterThanOrEqual(139.6);
    expect(points("q8_0")).toBeGreaterThanOrEqual(102.1);
    expect(points("q8_0")).toBeLessThan(points("f16"));
  });

  it("stays full-size where the brain's is, and there is none without a draft", () => {
    expect(types(launch("9b", { capabilities }, { flashAttention: false }))).toEqual([null, null]);
    const alone = { capabilities, verifiedDraftModelPath: null, verifiedDraftSpecType: null };
    expect(types(launch("9b", alone))).toEqual([null, null]);
  });
});

describe("the prompt cache", () => {
  /** What the server stores of a prompt of the 9B, in MiB: figures of the real files. */
  const stored = (tokens: number, checkpoints: number, draft: boolean): number => {
    const state = draft ? 139.6 : 50.25;
    return (tokens * 17_408) / MIB + state * (1 + checkpoints);
  };
  const plain = { verifiedDraftModelPath: null, verifiedDraftSpecType: null };

  it("holds his conversation and the prompt that took its slot, and little beside", () => {
    for (const draft of [false, true]) {
      const built = launch("9b", draft ? {} : plain);
      expect(built.activeDraftModelPath !== null).toBe(draft);
      const conversation = stored(16_384, built.ctxCheckpoints ?? 0, draft);
      const both = conversation + stored(16_384, 3, draft);
      expect(built.cacheRamMb).toBeGreaterThanOrEqual(both);
      expect(built.cacheRamMb).toBeLessThan(both * 1.25);
      expect(built.cacheRamMb).toBeLessThan(4096);
      expect(flag(built.args, "--cache-ram")).toBe(String(built.cacheRamMb));
    }
  });

  it("grows with the context and the checkpoints, never past the limit for this PC's RAM", () => {
    const size = (config: Partial<ManagedLlamaServerConfig>, ramGib = 64): number =>
      launch("9b", { ...plain, hostRamBytes: ramGib * GIB }, config).cacheRamMb;
    expect(size({ contextSize: 32_768 })).toBeGreaterThan(size({}));
    expect(size({ ctxCheckpoints: 32 })).toBeGreaterThan(size({}));
    // A server that is not told how many checkpoints to keep makes up to 32.
    expect(size({ ctxCheckpoints: null })).toBe(size({ ctxCheckpoints: 32 }));
    expect(size({}, 16)).toBe(1024);
    expect(launch("9b", { hostRamBytes: 32 * GIB }).cacheRamMb).toBe(2048);
    expect(launch("27b").cacheRamMb).toBe(4096);
  });

  it("leaves a chosen size alone, and models whose prompts it cannot size", () => {
    expect(launch("9b", {}, { cacheRamMb: 4096 }).cacheRamMb).toBe(4096);
    expect(launch("9b", {}, { cacheRamMb: 0 }).cacheRamMb).toBe(0);
    for (const file of ["gemma-4-12b-it-Q4_K_M.gguf", "mine.gguf"]) {
      const other = launch("9b", plain, { modelPath: `/models/${file}`, modelId: undefined });
      expect(other.cacheRamMb, file).toBe(4096);
    }
  });
});

describe("room for a one-off call beside the conversation", () => {
  const capabilities = caps(`${HELP_WITH_DRAFT_UBATCH}\n--kv-unified-per-slot N\n`);
  const room = (
    overrides: Partial<ManagedLlamaServerArgsInput> = {},
    config: Partial<ManagedLlamaServerConfig> = {},
  ): ReturnType<typeof launch> => launch("9b", { capabilities, ...overrides }, config);
  /** What a server without that room is started with. */
  const expectAsBefore = (built: ReturnType<typeof launch>, cacheRamMb: number): void => {
    expect(built.sharedCells).toBeNull();
    expect(built.args).not.toContain("--kv-unified-per-slot");
    expect(flag(built.args, "-c")).toBe("16384");
    expect(built.cacheRamMb).toBe(cacheRamMb);
    expect(cacheRamMb).toBeGreaterThan(0);
  };

  it("replaces the prompt cache in RAM, and one slot may use no more than before", () => {
    const built = room();
    expect(flag(built.args, "-c")).toBe(String(16_384 + 6_144));
    expect(flag(built.args, "--kv-unified-per-slot")).toBe("16384");
    expect(flag(built.args, "--cache-ram")).toBe("0");
    expect(built).toMatchObject({ sharedCells: 22_528, cacheRamMb: 0, parallelSlots: 2 });
    const large = room({}, { contextSize: 32_768 });
    expect(flag(large.args, "-c")).toBe(String(32_768 + 6_144));
    expect(flag(large.args, "--kv-unified-per-slot")).toBe("32768");
  });

  it("costs little on the card", () => {
    const more = footprint("9b", { contextSize: 22_528 }).vramBytes - footprint("9b").vramBytes;
    expect(more / MIB).toBeGreaterThan(90);
    expect(more / MIB).toBeLessThan(130);
  });

  it("is made only where the card has it to spare", () => {
    const draft = PAIRS["9b"].draft;
    const need =
      footprint("9b", { contextSize: 22_528, draftModelPath: draft, draftUbatchSize: 128 })
        .vramBytes +
      1.5 * GIB;
    const card = { totalVramBytes: 16 * GIB };
    expect(room({ ...card, freeVramBytes: need + MIB }).sharedCells).toBe(22_528);
    const before = launch("9b").cacheRamMb;
    expectAsBefore(room({ ...card, freeVramBytes: need - MIB }), before);
    expectAsBefore(room({ totalVramBytes: null, freeVramBytes: null }), room({ totalVramBytes: null, freeVramBytes: null, capabilities: WITH }).cacheRamMb);
  });

  it("changes nothing where it does not help or was not asked for", () => {
    const before = launch("9b").cacheRamMb;
    expectAsBefore(launch("9b"), before);
    // Reading the conversation again on the processor would take minutes.
    for (const config of [{ gpuLayers: 0 }, { gpuLayers: 20 }]) {
      expectAsBefore(room({}, config), launch("9b", {}, config).cacheRamMb);
    }
    // One slot has nothing to share.
    expectAsBefore(room({}, { parallelSlots: 1 }), launch("9b", {}, { parallelSlots: 1 }).cacheRamMb);
    expectAsBefore(room({}, { cacheRamMb: 2048 }), 2048);
    expect(room({}, { cacheRamMb: 0 }).sharedCells).toBeNull();
  });
});

describe("recurrent-state checkpoints", () => {
  it("keeps 12 per slot, and fewer on machines with little RAM", () => {
    expect(resolveDefaultCtxCheckpoints(64 * GIB)).toBe(12);
    expect(resolveDefaultCtxCheckpoints(Math.round(15.5 * GIB))).toBe(12);
    expect(resolveDefaultCtxCheckpoints(8 * GIB)).toBe(8);
    expect(resolveDefaultCtxCheckpoints(Number.NaN)).toBe(12);
    expect(launch("9b").ctxCheckpoints).toBe(12);
    expect(flag(launch("9b").args, "--ctx-checkpoints")).toBe("12");
    expect(launch("9b", { hostRamBytes: 8 * GIB }).ctxCheckpoints).toBe(8);
  });

  it("leaves a configured number, and models without such a state, alone", () => {
    expect(launch("9b", {}, { ctxCheckpoints: 40 }).ctxCheckpoints).toBe(40);
    expect(launch("9b", { hostRamBytes: 8 * GIB }, { ctxCheckpoints: 32 }).ctxCheckpoints).toBe(32);
    expect(launch("9b", {}, { ctxCheckpoints: null }).args).not.toContain("--ctx-checkpoints");
    const gemma = launch(
      "9b",
      { verifiedDraftModelPath: null, verifiedDraftSpecType: null },
      { modelPath: "/models/gemma-4-12b-it-Q4_K_M.gguf", modelId: "gemma-4-12b" },
    );
    expect(gemma.args).not.toContain("--ctx-checkpoints");
  });

  it("spreads them over what a conversation may fill, when the server lists the flag", () => {
    const capabilities = caps(`${HELP_WITH_DRAFT_UBATCH}\n-cms, --checkpoint-min-step N\n`);
    const step = (
      overrides: Partial<ManagedLlamaServerArgsInput> = {},
      config: Partial<ManagedLlamaServerConfig> = {},
    ): string | null =>
      flag(launch("9b", { capabilities, ...overrides }, config).args, "--checkpoint-min-step");
    // Below 950: the replayed chats needed a second checkpoint that close behind the first.
    expect(step()).toBe("599");
    expect(step({ hostRamBytes: 8 * GIB })).toBe("1077");
    expect(step({}, { contextSize: 32_768 })).toBe("2419");
    expect(step({}, { checkpointMinStep: 300 })).toBe("300");
    expect(step({}, { ctxCheckpoints: 32, checkpointMinStep: 300 })).toBe("300");
    // Without a word on it, a number chosen by hand keeps the server's own spacing.
    expect(step({}, { ctxCheckpoints: 32 })).toBeNull();
    expect(step({}, { checkpointMinStep: null })).toBeNull();
    expect(step({}, { ctxCheckpoints: null })).toBeNull();
    expect(launch("9b").args).not.toContain("--checkpoint-min-step");
  });

  it("leaves a full slot something to drop before the first one", () => {
    for (const checkpoints of [8, 12, 16]) {
      for (const contextSize of [4_096, 8_192, 16_384, 32_768, 131_072]) {
        const minStep = resolveDefaultCheckpointMinStep(contextSize, checkpoints);
        const conversation = contextSize - (contextSize < 16_384 ? contextSize / 3 : 11_000);
        // What the server cannot thin out: the first, and each more than `minStep` after another.
        const spread = 1 + Math.floor(conversation / (minStep + 1));
        // Of the 3 that the newest request makes at its end, 2 are there when the last is made.
        expect(spread + 2, `${checkpoints} in ${contextSize}`).toBeLessThan(checkpoints);
      }
    }
  });

  it("is counted in the host RAM estimate: slots x checkpoints x state", () => {
    const none = footprint("9b");
    expect(none.breakdown.ctxCheckpointRamBytes).toBe(0);
    const state = present(NINE_B.attentionLayout?.recurrentStateBytes);
    const plain = footprint("9b", { ctxCheckpoints: 16 });
    expect(plain.breakdown.ctxCheckpointRamBytes).toBe(2 * 16 * state);
    expect(plain.ramBytes - none.ramBytes).toBe(2 * 16 * state);
    expect(plain.vramBytes).toBe(none.vramBytes);
    // With its draft each measured 139.6 MiB.
    const drafted = footprint("9b", { ctxCheckpoints: 16, draftModelPath: PAIRS["9b"].draft });
    expect(drafted.breakdown.ctxCheckpointRamBytes / 32 / MIB).toBeGreaterThanOrEqual(139.6);
    expect(drafted.breakdown.ctxCheckpointRamBytes / 32 / MIB).toBeLessThan(180);
  });

  it("counts a brain that comes as a path alone by its own state, not the 9B's", () => {
    // The app names no `modelId` for a brain chosen by name.
    const byPath = (
      file: string,
      extra: Partial<ManagedLlamaResourceFootprintInput> = {},
    ): ReturnType<typeof footprint> =>
      footprint("9b", {
        modelPath: `/models/${file}`,
        modelId: undefined,
        modelBytesOverride: 5 * GIB,
        ctxCheckpoints: 16,
        ...extra,
      });
    for (const { model } of ROLLING_MODEL_CATALOG) {
      const state = model.attentionLayout?.recurrentStateBytes ?? 0;
      expect(byPath(model.fileName).breakdown.ctxCheckpointRamBytes, model.fileName).toBe(
        2 * 16 * state,
      );
    }
    const big = present(findCatalogEntry("qwen3.8-27b")).model;
    expect(byPath(big.fileName).breakdown.ctxCheckpointRamBytes).toBe(4096 * MIB);
    // MTP forces one slot only on a server that cannot keep two.
    expect(byPath(big.fileName, { mtpEnabled: true }).breakdown.ctxCheckpointRamBytes).toBe(
      4096 * MIB,
    );
    expect(
      byPath(big.fileName, { mtpEnabled: true, parallelSlots: 1 }).breakdown.ctxCheckpointRamBytes,
    ).toBe(2048 * MIB);
    // A file that is in no catalog counts like the catalog brain of its size.
    const own = (bytes: number): number =>
      byPath("mine.gguf", { modelBytesOverride: bytes }).breakdown.ctxCheckpointRamBytes / MIB;
    expect(own(6 * GIB)).toBe(2048);
    expect(own(19 * GIB)).toBe(4096);
    // What it takes on the card stays at the larger guess, which decides about drafts.
    const sized = { modelBytesOverride: big.sizeBytes };
    expect(byPath(big.fileName, sized).vramBytes).toBeGreaterThan(footprint("27b", sized).vramBytes);
  });

  it("leaves WASM plugins their memory on small machines", async () => {
    for (const [pair, ramGib] of [
      ["9b", 16],
      ["27b", 32],
    ] as const) {
      const governor = new ResourceGovernor({
        hardwareProfile: { ...PROFILE, totalVramBytes: 24 * GIB, systemRamBytes: ramGib * GIB },
        rssBytes: () => 600 * MIB,
      });
      const before = governor.getWasmMemoryBudgetBytes();
      const built = launch(pair, { hostRamBytes: ramGib * GIB, totalVramBytes: 24 * GIB });
      const { ramBytes, vramBytes } = footprint(pair, {
        cacheRamMb: built.cacheRamMb,
        ctxCheckpoints: built.ctxCheckpoints,
        draftModelPath: built.activeDraftModelPath,
        draftUbatchSize: built.draftUbatchSize,
      });
      governor.registerSlot({
        id: "llm",
        kind: "llm",
        label: "server",
        vramBytes,
        ramBytes,
        priority: 100,
        evictable: false,
      });
      expect(governor.getWasmMemoryBudgetBytes()).toBe(before);
    }
  });
});

describe("the main micro-batch", () => {
  it("is 512 where memory is tight and 1024 where there is plenty", () => {
    const size = (total: number, brain: number | null, free?: number): number =>
      resolveGpuUbatchSize({
        totalVramBytes: total * GIB,
        ...(free !== undefined ? { freeVramBytes: free * GIB } : {}),
        brainVramBytes: brain === null ? null : brain * GIB,
      });
    expect(size(8, 3.3)).toBe(512);
    expect(size(32, 19.4)).toBe(1024);
    expect(size(16, 7.7)).toBe(1024);
    expect(size(24, 19)).toBe(512);
    // Plenty on the card, but something else holds most of it.
    expect(size(32, 7.7, 10)).toBe(512);
    // Without an estimate only the card's size decides, as before.
    expect(size(12, null)).toBe(1024);
    expect(resolveGpuUbatchSize({ totalVramBytes: null, brainVramBytes: 9 * GIB })).toBe(1024);
  });

  it("is what the launcher passes, with the whole launch counted", () => {
    const roomy = launch("9b");
    expect([flag(roomy.args, "-b"), flag(roomy.args, "-ub")]).toEqual(["2048", "1024"]);
    const tight = launch("9b", { totalVramBytes: 12 * GIB, freeVramBytes: 12 * GIB });
    expect(tight.activeSpecType).toBe("draft-dflash");
    expect([flag(tight.args, "-b"), flag(tight.args, "-ub")]).toEqual(["2048", "512"]);
    const chosen = launch("9b", { totalVramBytes: 12 * GIB }, { ubatchSize: 1024 });
    expect(flag(chosen.args, "-ub")).toBe("1024");
  });

  it("stays at 1024 when the brain reads pictures itself, whose detail the server ties to it", () => {
    const card = { totalVramBytes: 12 * GIB, freeVramBytes: 12 * GIB };
    const seeing = launch("9b", card, { mmprojPath: "/models/mmproj-9b.gguf" });
    expect(seeing.unifiedVision).toBe(true);
    expect(flag(seeing.args, "-ub")).toBe("1024");
  });
});

describe("the hardware tuner's plan", () => {
  it("agrees with the launcher on the draft's and the main micro-batch", () => {
    const plan = (totalGib: number, capabilities: LlamaServerCapabilities): string[] =>
      recommendModelRunPlan(
        { ...PROFILE, totalVramBytes: totalGib * GIB, freeVramBytes: (totalGib - 0.5) * GIB },
        NINE_B,
        { capabilities, requestedContextSize: 16_384 },
      ).cliArgs;
    expect(flag(plan(32, WITH), "-ub")).toBe("1024");
    expect(flag(plan(12, WITH), "-ub")).toBe("512");
    expect(flag(plan(8, WITH), "-ub")).toBe("512");
  });
});
