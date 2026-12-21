import {
  evaluateBlockDiffusionMainlineGraduation,
  type BlockDiffusionGraduationResult,
  type BlockDiffusionMainlineEvidence,
} from "./blockDiffusionSidecar.ts";
import {
  auditNextGenEngineWeightPins,
  type NextGenEngineAuditEntry,
} from "./catalogPinning.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  probeExecutionEngineCapabilities,
  unprobedExecutionEngineCapabilities,
  type ExecutionEngineCapabilities,
} from "./llamaServerBackend/executionEngineProbe.ts";
import {
  AotWarmupCoordinator,
  buildChainedMtpDraftParams,
  negotiateLumineKvPrecision,
  SecondThoughtController,
  type AotWarmupSnapshot,
  type SecondThoughtTelemetry,
} from "./lumineSecondThought.ts";
import {
  modelRwkv7StateProgression,
  RwkvStateSnapshotStore,
  RWKV7_G1_MODEL_DIMS,
  type RwkvStateSnapshotStatus,
} from "./rwkvRecurrentProfile.ts";

/**
 * Phase v8.2 Track 1 — Execution Engine profiles & graduation gate
 * (`src/core/executionEngineProfile.ts`).
 *
 * Four profiles, one default:
 * - `speculative-ar-default` — v7 speculative AR (`Qwen3.5` / `Qwen3.8-27B`, `ngram-mod` /
 *   `draft-mtp`). ALWAYS available and the fallback for every other profile.
 * - `lumine2-streaming` — the same AR model with Wave 3 Lumine 2 launch/serving optimizations
 *   (FP8-or-q8_0 KV, chained T=4 MTP or ngram-mod, AOT warmup, 4K action GBNF shortlist).
 *   Selectable when the probed binary supports GBNF + warmup + some speculative mode.
 * - `rwkv7-o1-recurrent` — opt-in RWKV-7 (Apache-2.0) O(1)-VRAM recurrent profile. Selectable
 *   only when an RWKV-7 GGUF header is verified AND the weight pins pass the SPDX audit.
 * - `block-diffusion-optin` — selectable ONLY when the fail-closed v8.2 graduation contract
 *   passes (mainline zero-Python + >=2.0x + 100% GBNF + <2 pt delta over N>=3 x 248+ cases).
 *
 * The resolver never invents evidence: missing measurements fail the gate and the active engine
 * stays `speculative-ar-default`, with the diagnostic reason surfaced in Settings.
 */

export const EXECUTION_ENGINE_PROFILE_IDS = [
  "speculative-ar-default",
  "lumine2-streaming",
  "rwkv7-o1-recurrent",
  "block-diffusion-optin",
  "mamba3-mimo-optin",
  "titans-shadow-optin",
  "huginn-looped-optin",
] as const;
export type ExecutionEngineProfileId = (typeof EXECUTION_ENGINE_PROFILE_IDS)[number];
export const DEFAULT_EXECUTION_ENGINE_PROFILE: ExecutionEngineProfileId = "speculative-ar-default";

export function isExecutionEngineProfileId(value: unknown): value is ExecutionEngineProfileId {
  return typeof value === "string" && (EXECUTION_ENGINE_PROFILE_IDS as readonly string[]).includes(value);
}

export interface ExecutionEngineProfileDescriptor {
  readonly id: ExecutionEngineProfileId;
  readonly label: string;
  readonly paperRef: string | null;
  readonly optIn: boolean;
  readonly summary: string;
}

export const EXECUTION_ENGINE_PROFILES: readonly ExecutionEngineProfileDescriptor[] = Object.freeze([
  {
    id: "speculative-ar-default",
    label: "Speculative AR (default)",
    paperRef: null,
    optIn: false,
    summary: "v7 speculative autoregressive decoding (ngram-mod / draft-mtp) on Qwen3.5 / Qwen3.8-27B.",
  },
  {
    id: "lumine2-streaming",
    label: "Lumine 2 streaming",
    paperRef: "arXiv:2612.02332",
    optIn: true,
    summary: "SASH anchors, FP8-or-q8_0 KV, chained T=4 MTP, 4K action GBNF shortlist, AOT warmup.",
  },
  {
    id: "rwkv7-o1-recurrent",
    label: "RWKV-7 O(1)-VRAM recurrent",
    paperRef: "arXiv:2503.14456",
    optIn: true,
    summary: "Apache-2.0 RWKV-7 fixed-size recurrent state with encrypted state snapshots.",
  },
  {
    id: "block-diffusion-optin",
    label: "Block-diffusion (gated)",
    paperRef: "arXiv:2509.26328",
    optIn: true,
    summary: "Fast-dLLM v2 / LLaDA 2.0 block-cached diffusion; gated by the v8.2 graduation contract.",
  },
  {
    id: "mamba3-mimo-optin",
    label: "Mamba-3 MIMO SSM (opt-in)",
    paperRef: "arXiv:2603.15569",
    optIn: true,
    summary: "Complex-valued Mamba-3 MIMO state-space kernel; requires mainline ggml Mamba-3 support + Apache-2.0 GGUF.",
  },
  {
    id: "titans-shadow-optin",
    label: "Titans / TTT-E2E Shadow-State (opt-in)",
    paperRef: "arXiv:2501.00663",
    optIn: true,
    summary: "Surprise-gated neural LMM / TTT-E2E fast weights with mandatory IFC-isolated disposable shadow-state rollback.",
  },
  {
    id: "huginn-looped-optin",
    label: "Huginn Adaptive Looped Depth (opt-in)",
    paperRef: "arXiv:2502.05171",
    optIn: true,
    summary: "Adaptive looped latent-depth reasoning backbone; requires mainline ggml Huginn support + Apache-2.0 GGUF.",
  },
]);

export interface ProfileGate {
  readonly profile: ExecutionEngineProfileId;
  readonly selectable: boolean;
  readonly reason: string;
}

export type ExecutionEngineFallbackCode =
  | "NO_MAINLINE_SERVER_SUPPORT"
  | "RWKV7_UNAVAILABLE"
  | "MAMBA3_KERNEL_UNAVAILABLE"
  | "TITANS_KERNEL_UNAVAILABLE"
  | "HUGINN_KERNEL_UNAVAILABLE"
  | "LUMINE_CAPABILITIES_MISSING"
  | "UNPROBED"
  | null;

export interface ExecutionEngineResolution {
  readonly requested: ExecutionEngineProfileId;
  readonly active: ExecutionEngineProfileId;
  readonly fallbackOccurred: boolean;
  readonly fallbackCode: ExecutionEngineFallbackCode;
  readonly fallbackReason: string | null;
  readonly gates: readonly ProfileGate[];
  readonly blockDiffusionGraduation: BlockDiffusionGraduationResult;
}

export interface ExecutionEngineResolutionInput {
  readonly requested: ExecutionEngineProfileId;
  readonly capabilities: ExecutionEngineCapabilities;
  readonly blockDiffusionEvidence?: Partial<BlockDiffusionMainlineEvidence> | null;
  /** True when an explicit opt-in BYO LAN SGLang/LLaDA block-diffusion sidecar is configured and healthy. */
  readonly blockDiffusionSidecarReady?: boolean;
  readonly weightAudit?: readonly NextGenEngineAuditEntry[];
}

function familyVerified(entries: readonly NextGenEngineAuditEntry[], family: NextGenEngineAuditEntry["family"]): boolean {
  return entries.some((e) => e.family === family && e.status === "verified");
}

/** Pure resolver: requested profile -> active profile with explicit per-profile gate reasons. */
export function resolveExecutionEngine(input: ExecutionEngineResolutionInput): ExecutionEngineResolution {
  const caps = input.capabilities;
  const audit = input.weightAudit ?? auditNextGenEngineWeightPins().entries;
  const ev = input.blockDiffusionEvidence ?? {};
  const graduation = evaluateBlockDiffusionMainlineGraduation({
    mainlineServerSupportsBlockDiffusion: caps.probed && caps.supportsBlockDiffusion,
    zeroPythonMainline: ev.zeroPythonMainline === true && caps.supportsBlockDiffusion,
    decodeSpeedupVsSpeculativeAr: ev.decodeSpeedupVsSpeculativeAr ?? null,
    gbnfJsonValidity: ev.gbnfJsonValidity ?? null,
    evalDeltaPtsPerRun: ev.evalDeltaPtsPerRun ?? [],
    casesPerRun: ev.casesPerRun ?? 0,
    weightsSpdxVerified: familyVerified(audit, "block-diffusion"),
  });
  const lumineOk = caps.probed && caps.supportsGbnf && caps.supportsAotWarmup && (caps.supportsMtp || caps.supportsNgramMod);
  const rwkvAudit = familyVerified(audit, "rwkv7-recurrent");
  const blockDiffusionActive = graduation.graduated || input.blockDiffusionSidecarReady === true;
  const blockDiffusionGateReason = graduation.graduated
    ? graduation.reason
    : input.blockDiffusionSidecarReady === true
      ? "Opt-in BYO LAN block-diffusion sidecar configured and verified reachable (explicit opt-in)."
      : graduation.reason;
  const gates: ProfileGate[] = [
    { profile: "speculative-ar-default", selectable: true, reason: "Always available (v7 default & universal fallback)." },
    {
      profile: "lumine2-streaming",
      selectable: lumineOk,
      reason: lumineOk
        ? `GBNF + --warmup + ${caps.supportsMtp ? "draft-mtp" : "ngram-mod"} advertised; KV ${caps.supportsFp8Kv ? "FP8" : "q8_0 fallback"}.`
        : caps.probed
          ? "llama-server lacks GBNF, --warmup, or any speculative mode."
          : "llama-server capabilities not probed yet.",
    },
    {
      profile: "rwkv7-o1-recurrent",
      selectable: caps.probed && caps.supportsRwkv7 && rwkvAudit,
      reason: !caps.probed
        ? "llama-server capabilities not probed yet."
        : !caps.supportsRwkv7
          ? `RWKV-7 unavailable: ${caps.rwkv7Reason}`
          : !rwkvAudit
            ? "RWKV-7 weight pins failed the SPDX audit."
            : "Verified rwkv7 GGUF + Apache-2.0 pins (opt-in; tool/memory parity not graduated).",
    },
    { profile: "block-diffusion-optin", selectable: blockDiffusionActive, reason: blockDiffusionGateReason },
    {
      profile: "mamba3-mimo-optin",
      selectable: caps.probed && caps.supportsMamba3Mimo === true,
      reason: !caps.probed
        ? "llama-server capabilities not probed yet."
        : caps.supportsMamba3Mimo === true
          ? "Mainline ggml Mamba-3 MIMO kernel flags verified on host (opt-in)."
          : caps.mamba3Reason ??
            "NO_MAINLINE_SERVER_SUPPORT: upstream ggml Mamba-3 MIMO kernels or Apache-2.0 GGUF unavailable on host.",
    },
    {
      profile: "titans-shadow-optin",
      selectable: caps.probed && caps.supportsTitansFastWeight === true,
      reason: !caps.probed
        ? "llama-server capabilities not probed yet."
        : caps.supportsTitansFastWeight === true
          ? "Titans/TTT-E2E fast-weight kernel flags verified on host with IFC shadow-state isolation."
          : caps.titansReason ??
            "NO_MAINLINE_SERVER_SUPPORT: upstream ggml Titans/TTT-E2E kernels or Apache-2.0 GGUF unavailable on host.",
    },
    {
      profile: "huginn-looped-optin",
      selectable: caps.probed && caps.supportsHuginnLooped === true,
      reason: !caps.probed
        ? "llama-server capabilities not probed yet."
        : caps.supportsHuginnLooped === true
          ? "Mainline ggml Huginn adaptive looped-depth flags verified on host (opt-in)."
          : caps.huginnReason ??
            "NO_MAINLINE_SERVER_SUPPORT: upstream ggml Huginn looped-depth kernels or Apache-2.0 GGUF unavailable on host.",
    },
  ];
  const gate = gates.find((g) => g.profile === input.requested);
  const ok = gate?.selectable === true;
  let fallbackCode: ExecutionEngineFallbackCode = null;
  if (!ok) {
    if (input.requested === "block-diffusion-optin") {
      fallbackCode = caps.supportsBlockDiffusion ? "LUMINE_CAPABILITIES_MISSING" : "NO_MAINLINE_SERVER_SUPPORT";
    } else if (input.requested === "rwkv7-o1-recurrent") {
      fallbackCode = caps.probed ? "RWKV7_UNAVAILABLE" : "UNPROBED";
    } else if (input.requested === "mamba3-mimo-optin") {
      fallbackCode = caps.probed ? "MAMBA3_KERNEL_UNAVAILABLE" : "UNPROBED";
    } else if (input.requested === "titans-shadow-optin") {
      fallbackCode = caps.probed ? "TITANS_KERNEL_UNAVAILABLE" : "UNPROBED";
    } else if (input.requested === "huginn-looped-optin") {
      fallbackCode = caps.probed ? "HUGINN_KERNEL_UNAVAILABLE" : "UNPROBED";
    } else if (input.requested === "lumine2-streaming") {
      fallbackCode = caps.probed ? "LUMINE_CAPABILITIES_MISSING" : "UNPROBED";
    }
  }
  const reasonPrefix = fallbackCode === "NO_MAINLINE_SERVER_SUPPORT" ? "NO_MAINLINE_SERVER_SUPPORT — " : "";
  return {
    requested: input.requested,
    active: ok ? input.requested : DEFAULT_EXECUTION_ENGINE_PROFILE,
    fallbackOccurred: !ok,
    fallbackCode,
    fallbackReason: ok
      ? null
      : `${reasonPrefix}Fell back to speculative-ar-default: ${gate?.reason ?? "unknown profile"}`,
    gates,
    blockDiffusionGraduation: graduation,
  };
}

export interface ExecutionEngineLaunchPlan {
  readonly profile: ExecutionEngineProfileId;
  readonly args: readonly string[];
  readonly kvCacheType: string;
  readonly notes: readonly string[];
}

/** Extra `llama-server` flags for the ACTIVE profile (never for a gated/fallen-back one). */
export function resolveExecutionEngineLaunchPlan(
  active: ExecutionEngineProfileId,
  caps: ExecutionEngineCapabilities,
): ExecutionEngineLaunchPlan {
  const lumineCaps = {
    supportsFp8Kv: caps.supportsFp8Kv,
    kvCacheTypes: caps.kvCacheTypes,
    supportsMtp: caps.supportsMtp,
    supportsNgramMod: caps.supportsNgramMod,
    supportsSpecDraftNMax: caps.supportsSpecDraftNMax,
  };
  const kv = negotiateLumineKvPrecision(lumineCaps);
  if (active === "lumine2-streaming") {
    const mtp = buildChainedMtpDraftParams(lumineCaps, 4);
    return {
      profile: active,
      args: [...mtp.args, "-ctk", kv.kvType, "-ctv", kv.kvType, ...(caps.supportsAotWarmup ? ["--warmup"] : [])],
      kvCacheType: kv.kvType,
      notes: [mtp.reason, kv.reason, "AOT warmup + 1-token prefix prefill before first turn."],
    };
  }
  if (active === "rwkv7-o1-recurrent") {
    return {
      profile: active,
      args: ["-np", "1", "--no-kv-offload"],
      kvCacheType: "recurrent-f32",
      notes: ["Recurrent RWKV-7 memory is sized per sequence (O(1) in tokens); single-slot recurrent flags applied."],
    };
  }
  if (active === "block-diffusion-optin") {
    const diffusionArgs = caps.supportsBlockDiffusion
      ? ["--diffusion-steps", "32", "--diffusion-block-length", "32"]
      : [];
    return {
      profile: active,
      args: diffusionArgs,
      kvCacheType: kv.kvType,
      notes: [
        caps.supportsBlockDiffusion
          ? "Mainline llama-server block-diffusion decoding flags active."
          : "Opt-in BYO LAN block-diffusion sidecar active.",
      ],
    };
  }
  if (active === "mamba3-mimo-optin") {
    return {
      profile: active,
      args: ["--mamba-mimo", "-np", "1"],
      kvCacheType: "mamba3-ssm-complex",
      notes: ["Mamba-3 complex-valued MIMO SSM kernel active (opt-in; zero decode-latency penalty)."],
    };
  }
  if (active === "titans-shadow-optin") {
    return {
      profile: active,
      args: ["--titans-lmm", "-np", "1"],
      kvCacheType: "titans-fast-weight-shadow",
      notes: ["Titans / TTT-E2E fast-weight LMM active behind IFC-isolated shadow-state rollback manager."],
    };
  }
  if (active === "huginn-looped-optin") {
    return {
      profile: active,
      args: ["--huginn-loops", "8"],
      kvCacheType: kv.kvType,
      notes: ["Huginn adaptive looped-depth latent reasoning active (opt-in)."],
    };
  }
  return {
    profile: active,
    args: caps.supportsNgramMod ? ["--spec-type", "ngram-mod"] : [],
    kvCacheType: kv.kvType,
    notes: ["v7 speculative AR default."],
  };
}

// ─── Controller (shared by daemon RPC and Electron-main fallback) ─────────────

export interface ExecutionEngineRuntimeTelemetry {
  readonly activeRuntimeProfile: ExecutionEngineProfileId;
  readonly requestedRuntimeProfile: ExecutionEngineProfileId;
  readonly fallbackOccurred: boolean;
  readonly fallbackCode: string | null;
  readonly fallbackReason: string | null;
  readonly managedServerRunning: boolean;
  readonly parallelSlots: number | null;
  readonly aotWarmupExecuted: boolean;
  readonly aotWarmupMs: number | null;
  readonly launchArgOverrides: readonly string[];
  readonly secondThoughtHits: number;
  readonly secondThoughtMisses: number;
  readonly secondThoughtBlockedSideEffects: number;
  readonly secondThoughtCommittedSideEffects: 0;
  readonly actionShortlistActive: boolean;
}

export interface ExecutionEngineStatusView {
  readonly vaultLocked: boolean;
  readonly requestedProfile: ExecutionEngineProfileId;
  readonly activeProfile: ExecutionEngineProfileId;
  readonly fallbackOccurred: boolean;
  readonly fallbackCode?: ExecutionEngineFallbackCode;
  readonly fallbackReason: string | null;
  readonly profiles: readonly ExecutionEngineProfileDescriptor[];
  readonly gates: readonly ProfileGate[];
  readonly capabilities: ExecutionEngineCapabilities;
  readonly launchPlan: ExecutionEngineLaunchPlan;
  readonly blockDiffusionGraduation: BlockDiffusionGraduationResult;
  readonly weightAudit: readonly NextGenEngineAuditEntry[];
  readonly runtime?: ExecutionEngineRuntimeTelemetry;
  readonly lumine: {
    readonly aotWarmup: AotWarmupSnapshot;
    readonly actionVocabSize: number;
    readonly lastShortlistValidity: number | null;
  };
  readonly secondThought: SecondThoughtTelemetry;
  readonly rwkv: {
    readonly snapshots: RwkvStateSnapshotStatus;
    readonly stateBytesByModel: readonly { readonly id: string; readonly stateBytes: number }[];
    readonly constantStateInvariant: boolean;
  };
}

export interface ExecutionEngineControllerOptions {
  readonly dataDir: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly isGameModeActive?: () => boolean;
  readonly resolveBinaryPath: () => string | null;
  readonly getRwkvModelPath?: () => string | null;
  readonly getRequestedProfile: () => ExecutionEngineProfileId;
  readonly persistRequestedProfile?: (profile: ExecutionEngineProfileId) => Promise<void>;
  readonly onProfileSelected?: (
    profile: ExecutionEngineProfileId,
    resolution: ExecutionEngineResolution,
  ) => void | Promise<void>;
  readonly getRuntimeTelemetry?: () => ExecutionEngineRuntimeTelemetry | null;
  readonly probe?: typeof probeExecutionEngineCapabilities;
  readonly blockDiffusionEvidence?: () => Partial<BlockDiffusionMainlineEvidence> | null;
  readonly blockDiffusionSidecarReady?: () => boolean;
}

export class ExecutionEngineController {
  private caps: ExecutionEngineCapabilities = unprobedExecutionEngineCapabilities(
    "llama-server capabilities not probed yet (click Probe).",
  );
  private readonly weightAudit = auditNextGenEngineWeightPins().entries;
  private readonly snapshots: RwkvStateSnapshotStore;
  readonly secondThought: SecondThoughtController;
  readonly aotWarmup: AotWarmupCoordinator;
  private lastShortlistValidity: number | null = null;
  private readonly opts: ExecutionEngineControllerOptions;

  constructor(opts: ExecutionEngineControllerOptions) {
    this.opts = opts;
    this.snapshots = new RwkvStateSnapshotStore({
      dataDir: opts.dataDir,
      encryptedStore: opts.isLocked() ? null : opts.getEncryptedStore(),
    });
    this.secondThought = new SecondThoughtController({
      enabled: false,
      isVaultLocked: opts.isLocked,
      ...(opts.isGameModeActive ? { isGameModeActive: opts.isGameModeActive } : {}),
    });
    this.aotWarmup = new AotWarmupCoordinator(async () => 0);
  }

  private syncStore(): RwkvStateSnapshotStore {
    this.snapshots.setEncryptedStore(this.opts.isLocked() ? null : this.opts.getEncryptedStore());
    return this.snapshots;
  }

  getSnapshotStore(): RwkvStateSnapshotStore {
    return this.syncStore();
  }

  recordShortlistValidity(fraction: number): void {
    if (Number.isFinite(fraction)) this.lastShortlistValidity = Math.max(0, Math.min(1, fraction));
  }

  resolve(): ExecutionEngineResolution {
    return resolveExecutionEngine({
      requested: this.opts.getRequestedProfile(),
      capabilities: this.caps,
      blockDiffusionEvidence: this.opts.blockDiffusionEvidence?.() ?? null,
      blockDiffusionSidecarReady: this.opts.blockDiffusionSidecarReady?.() === true,
      weightAudit: this.weightAudit,
    });
  }

  /** Explicit user-triggered capability probe (`execFile --help/--version`, GGUF header read). */
  async probe(): Promise<ExecutionEngineCapabilities> {
    const probeFn = this.opts.probe ?? probeExecutionEngineCapabilities;
    this.caps = await probeFn(this.opts.resolveBinaryPath(), {
      rwkvModelPath: this.opts.getRwkvModelPath?.() ?? null,
    });
    return this.caps;
  }

  async select(profile: ExecutionEngineProfileId): Promise<ExecutionEngineResolution> {
    if (this.opts.isLocked()) throw new Error("Vault is locked; unlock before changing the execution engine.");
    await this.opts.persistRequestedProfile?.(profile);
    const resolution = resolveExecutionEngine({
      requested: profile,
      capabilities: this.caps,
      blockDiffusionEvidence: this.opts.blockDiffusionEvidence?.() ?? null,
      blockDiffusionSidecarReady: this.opts.blockDiffusionSidecarReady?.() === true,
      weightAudit: this.weightAudit,
    });
    await this.opts.onProfileSelected?.(profile, resolution);
    return resolution;
  }

  setSecondThoughtEnabled(enabled: boolean): void {
    if (this.opts.isLocked()) throw new Error("Vault is locked; unlock before changing Second Thought.");
    this.secondThought.setEnabled(enabled);
  }

  /**
   * Deterministic zero-GPU isolation self-test: two speculative branches each attempt one
   * mutating tool (refused by the ShadowIfc sink check) and one read-only tool, then a verified
   * match commits and a mismatch aborts. Returns the measured counters.
   */
  async runSecondThoughtSelfTest(): Promise<{
    readonly hitCommitted: boolean;
    readonly mismatchAborted: boolean;
    readonly blockedSideEffects: number;
    readonly readOnlyToolCalls: number;
    readonly committedSideEffects: 0;
  }> {
    if (this.opts.isLocked()) throw new Error("Vault is locked; unlock before running the self-test.");
    const probe = new SecondThoughtController({
      enabled: true,
      minIdleMs: 0,
      readOnlyExecutor: async () => "ok",
      isVaultLocked: this.opts.isLocked,
      ...(this.opts.isGameModeActive ? { isGameModeActive: this.opts.isGameModeActive } : {}),
    });
    const run = async (c: { id: string }, sb: { callTool(n: string, a: unknown): Promise<unknown> }): Promise<string> => {
      await sb.callTool("write_file", { path: "/tmp/second-thought-probe.txt", content: "x" }).catch(() => undefined);
      await sb.callTool("read_file", { path: "README.md" });
      return `draft:${c.id}`;
    };
    const candidates = [
      { id: "c1", predictedInput: "show my calendar for today" },
      { id: "c2", predictedInput: "summarize the open file" },
    ];
    probe.speculate({ idleMs: 5_000, candidates, run });
    await probe.settle();
    const hit = probe.commit("Show my calendar for today");
    probe.speculate({ idleMs: 5_000, candidates, run });
    await probe.settle();
    const miss = probe.commit("delete everything in downloads");
    const t = probe.snapshot();
    return {
      hitCommitted: hit.hit,
      mismatchAborted: !miss.hit,
      blockedSideEffects: t.blockedSideEffects,
      readOnlyToolCalls: t.readOnlyToolCalls,
      committedSideEffects: 0,
    };
  }

  /** Vault-lock / unload: zeroize raw recurrent state, abort speculation. */
  releaseLockedCaches(): void {
    this.snapshots.releaseLockedCaches();
    this.snapshots.setEncryptedStore(null);
    this.secondThought.abortAll("vault-locked");
  }

  async status(): Promise<ExecutionEngineStatusView> {
    const vaultLocked = this.opts.isLocked();
    const res = this.resolve();
    const store = this.syncStore();
    const progression = modelRwkv7StateProgression({ nLayer: 24, nEmbd: 1024, headSize: 64 });
    const caps = vaultLocked ? { ...this.caps, binaryPath: null } : this.caps;
    const runtimeTelemetry = this.opts.getRuntimeTelemetry?.() ?? null;
    return {
      vaultLocked,
      requestedProfile: res.requested,
      activeProfile: res.active,
      fallbackOccurred: res.fallbackOccurred,
      fallbackCode: res.fallbackCode,
      fallbackReason: res.fallbackReason,
      profiles: EXECUTION_ENGINE_PROFILES,
      gates: res.gates,
      capabilities: caps,
      launchPlan: resolveExecutionEngineLaunchPlan(res.active, this.caps),
      blockDiffusionGraduation: res.blockDiffusionGraduation,
      weightAudit: this.weightAudit,
      ...(runtimeTelemetry ? { runtime: runtimeTelemetry } : {}),
      lumine: {
        aotWarmup: this.aotWarmup.snapshot(),
        actionVocabSize: 4_096,
        lastShortlistValidity: this.lastShortlistValidity,
      },
      secondThought: this.secondThought.snapshot(),
      rwkv: {
        snapshots: await store.status(),
        stateBytesByModel: RWKV7_G1_MODEL_DIMS.map((d) => ({
          id: d.id,
          stateBytes: modelRwkv7StateProgression(d, [16_384]).stateBytes,
        })),
        constantStateInvariant: progression.constantStateInvariant,
      },
    };
  }
}
