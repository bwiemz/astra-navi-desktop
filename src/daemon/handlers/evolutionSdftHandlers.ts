import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { SdftRunAbortedError, spawnTrainerWithAbort, startSdftActivityWatcher, terminateTrainerChild } from "./sdftTrainerProcess.ts";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { capturePersonaVoiceSnapshot } from "../../core/autobiographicalMemory.ts";
import type { CalmProactivityFabricHandle } from "../../core/calmProactivityFabric.ts";
import type { ConfigStore } from "../../core/config.ts";
import { writeFileDurably } from "../../core/durableFile.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryDreamer } from "../../core/memoryDreamer.ts";
import { exportMemoryBundle } from "../../core/memoryExport.ts";
import type { MissionInboxStore } from "../../core/missionInbox.ts";
import type { DurableMission, MissionStep, StepVerdict } from "../../core/missionPlan.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import { modelsDir, storeFile, voiceEnvPython } from "../../core/paths.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import { GIB, type ResourceGovernor } from "../../core/resourceGovernor.ts";
import { HerStore } from "../../core/store.ts";
import { BRAIN_MODELS } from "../../core/models.ts";
import {
  buildSdftTrainArgs,
  canRunOvernightSdft,
  computeVerifiedBaseModelSha256,
  DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS,
  evaluateSdftCandidateLive,
  hashAdapterFile,
  resolveConfiguredSdftBaseModel,
  resolveSdftConvertGgufScript,
  resolveSdftEvalBaseGgufModelPath,
  resolveSdftTrainingBaseModelDir,
  splitSdftTrainHeldOut,
  type SdftCanaryScores,
  type SdftEpochManager,
  type SdftGateDecision,
  type SdftLiveEvaluationResult,
  type SignedNeuralEpochManifest,
} from "../../core/sdftEpochManager.ts";
import type { CompiledSkillStore } from "../../core/skillCompiler.ts";
import {
  PostMissionSkillDistiller,
  SkillEvolutionAdmissionController,
  SkillEvolutionKeyUnreadableError,
} from "../../core/skillEvolution.ts";
import type {
  SleepTimeDistillerFn,
  SleepTimeDistillerRawOutput,
} from "../../core/sleepTimeDreaming.ts";
import type { TraceKeeper } from "../../core/trace.ts";
import { extractSdftData, type SdftExample } from "../../core/trainingExport.ts";
import { createSkillEvolutionTurnHook, type TurnHook } from "../../core/turnHooks.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

const SLEEP_TIME_DISTILL_SYSTEM_PROMPT =
  "You distill strictly grounded user facts, preferences, and verified troubleshooting lessons from the owner's own local turns (English, Japanese, or Chinese). " +
  'Return ONLY strict JSON matching {"triples":[{"field":"...","value":"...","kind":"fact|preference|profile","confidence":0.85}],"lessons":[{"topic":"...","problemSummary":"...","resolutionSteps":"...","confidence":0.85}]}. ' +
  "Never invent information not explicitly present in the provided turns. If nothing clear is present, return {\"triples\":[],\"lessons\":[]}.";

export interface SdftOvernightWindowProbe {
  userIdleMinutes?: number;
  onAcPower?: boolean;
  gameActive?: boolean;
  conversationActive?: boolean;
  gpuTempC?: number | null;
  gpuBusyPercent?: number | null;
  totalVramGb?: number;
}

export interface SdftOvernightEvaluationSummary {
  evaluationId: string;
  measuredExternally: boolean;
  baselineScores: SdftCanaryScores;
  candidateScores: SdftCanaryScores;
  heldOutDeltaPt: number;
  gateEligible: boolean;
  failedGates: string[];
  measurementDigestSha256: string;
}

export interface SdftOvernightRunResult {
  attempted: boolean;
  ranTrainer: boolean;
  evaluated?: boolean;
  promoted?: boolean;
  promotionStatus?: "promoted" | "rejected" | "skipped";
  epochId?: string | null;
  gate: SdftGateDecision;
  cleanSampleCount: number;
  trainSampleCount?: number;
  heldOutSampleCount?: number;
  skippedTaintedCount: number;
  activeEpochId: string | null;
  activeAdapterPath: string | null;
  evaluationSummary?: SdftOvernightEvaluationSummary | null;
  detail: string;
  checkedAt: string;
}

export interface SdftOvernightStatusSnapshot {
  enabled: boolean;
  running: boolean;
  minSamples: number;
  minIdleMinutes: number;
  maxGpuTempC: number;
  activeEpoch: SignedNeuralEpochManifest | null;
  activeAdapterPath: string | null;
  activeAdapterVerified: boolean;
  adapterIncompatibleReason?: string | null;
  epochCount: number;
  epochs: readonly SignedNeuralEpochManifest[];
  lastCheck: SdftOvernightRunResult | null;
}

export interface SdftOvernightTrainerExec {
  (input: {
    pythonPath: string;
    args: string[];
    datasetPath: string;
    outDir: string;
    samples: readonly SdftExample[];
    heldOutSamples?: readonly SdftExample[];
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; detail: string }>;
}

export interface SdftOvernightCandidateEvaluator {
  (input: {
    adapterPath: string;
    modelPath: string;
    trainExamples: readonly SdftExample[];
    heldOutExamples: readonly SdftExample[];
    trainIds: readonly string[];
    heldOutIds: readonly string[];
    signal?: AbortSignal;
  }): Promise<SdftLiveEvaluationResult>;
}

export interface EvolutionSdftHandlerDeps {
  dataPath: string;
  appRoot: string;
  config: ConfigStore;
  getEncryptedStore: () => EncryptedStore | null;
  getCompiledSkills: () => CompiledSkillStore | null;
  getSdftEpochManager: () => SdftEpochManager;
  getEngine: () => LocalEngine | null;
  getGameWatch: () => GameWatch | null;
  getOsEventBus: () => OsContextEventBus | null;
  getPlatformAdapter: () => PlatformAdapter | null;
  getResourceGovernor: () => ResourceGovernor | null;
  getTraces: () => TraceKeeper;
  getMemoryDreamer: () => MemoryDreamer | null;
  getCalmFabric?: () => CalmProactivityFabricHandle | null;
  getMemoryStore?: () => MemoryStore | null;
  getScratchDir: () => string | null;
  getSystemPrompt: () => string;
  isLocked: () => boolean;
  isConversationActive: () => boolean;
  probeOvernightWindow?: () => Promise<SdftOvernightWindowProbe>;
  trainerExec?: SdftOvernightTrainerExec;
  candidateEvaluator?: SdftOvernightCandidateEvaluator;
  yieldManagedLlamaServer?: () => Promise<void>;
  activityCheckIntervalMs?: number;
  now?: () => Date;
}

/**
 * Options for the overnight job. The paths are for in-process callers only (tests and the
 * lifecycle demo, which point it at a throwaway training folder); `sdft.runOvernight` never takes
 * them, see `readSdftOvernightRpcParams`. The Python it runs is always her configured one.
 */
export interface SdftOvernightRunOptions {
  forceCheck?: boolean;
  baseModelDir?: string;
  convertGgufScript?: string;
  evalModelPath?: string;
  trainRootDir?: string;
  maxSteps?: number;
  accumulate?: number;
  maxTokens?: number;
}

/** What a caller of `sdft.runOvernight` may set. */
export type SdftOvernightRpcOptions = Pick<
  SdftOvernightRunOptions,
  "forceCheck" | "maxSteps" | "accumulate" | "maxTokens"
>;

/**
 * Every path the overnight job could be pointed at. The trainer is a Python program with a script
 * on its command line and the training folder's `lib` on PYTHONPATH, so a caller who chose these
 * would choose what runs. `sdft.runOvernight` never takes them: the job reads them from her
 * settings or the environment. This does not guard her settings themselves, which `config.set`
 * writes over the same daemon token.
 */
export const SDFT_OVERNIGHT_PATH_PARAMS = [
  "pythonPath",
  "trainRootDir",
  "baseModelDir",
  "convertGgufScript",
  "evalModelPath",
] as const;

/**
 * Reads `sdft.runOvernight`'s params. A call that names any path is refused rather than run
 * without it: a caller that sent one expected it to be used, and running on her own paths instead
 * could start a real training pass the caller meant only to check.
 */
export function readSdftOvernightRpcParams(
  params: Record<string, unknown>,
): { ok: true; options: SdftOvernightRpcOptions } | { ok: false; refused: string[] } {
  const refused = SDFT_OVERNIGHT_PATH_PARAMS.filter((name) => Object.hasOwn(params, name));
  if (refused.length > 0) return { ok: false, refused };
  const wholeNumber = (name: "maxSteps" | "accumulate" | "maxTokens"): number | undefined => {
    const value = params[name];
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
  };
  const maxSteps = wholeNumber("maxSteps");
  const accumulate = wholeNumber("accumulate");
  const maxTokens = wholeNumber("maxTokens");
  return {
    ok: true,
    options: {
      forceCheck: params["forceCheck"] === true,
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(accumulate !== undefined ? { accumulate } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    },
  };
}

export interface EvolutionSdftController {
  /** Initializes/loads the shared sealed SkillEvolution controller & distiller (zero boot writes). */
  initSkillEvolution(): Promise<{
    controller: SkillEvolutionAdmissionController | null;
    distiller: PostMissionSkillDistiller | null;
  }>;
  getSkillEvolutionController(): SkillEvolutionAdmissionController | null;
  getSkillDistiller(): PostMissionSkillDistiller | null;
  getSdftEpochManager(): SdftEpochManager;
  /** Creates the `TurnHookPipeline` hook feeding clean owner tool turns into `PostMissionSkillDistiller`. */
  createSkillTurnHook(): TurnHook;
  /** Creates a strictly local-only `SleepTimeDistillerFn` backed by `engine.sideQuestion`. */
  createLocalSleepTimeDistiller(): SleepTimeDistillerFn;
  /** Evaluates overnight SDFT gates, trains on train split only, runs live baseline-vs-LoRA eval, and promotes only on pass. */
  maybeRunOvernightSdft(options?: SdftOvernightRunOptions): Promise<SdftOvernightRunResult>;
  /** Alias for `maybeRunOvernightSdft` running the full measured overnight SDFT job. */
  runOvernightSdftJob(options?: SdftOvernightRunOptions): Promise<SdftOvernightRunResult>;
  /** Returns the verified, Ed25519-signed, SHA-256-checked active LoRA path (or null fail-closed). */
  getActiveVerifiedLoraPath(): Promise<string | null>;
  /** Returns combined opt-in SDFT overnight configuration, gate status, and signed epoch history. */
  getSdftOvernightStatus(): Promise<SdftOvernightStatusSnapshot>;
  /** Immediately aborts any running overnight SDFT training or evaluation pass. */
  cancelActiveOvernightRun(reason?: string): boolean;
  /** True while an overnight SDFT training or evaluation pass is active. */
  isOvernightRunActive(): boolean;
  /** Clears cached references cleanly on daemon stop / vault lock. */
  reset(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function parseJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed model JSON fails closed.
  }
  return null;
}

function isNonEmptyRegularFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function findCandidateGgufAdapter(outDir: string, preferredPath?: string): string | null {
  if (preferredPath && isNonEmptyRegularFile(preferredPath)) {
    return preferredPath;
  }
  for (const preferred of ["small-lora.gguf", "candidate.gguf"]) {
    const p = join(outDir, preferred);
    if (isNonEmptyRegularFile(p)) return p;
  }
  try {
    const ggufs = readdirSync(outDir)
      .filter((name) => name.toLowerCase().endsWith(".gguf"))
      .sort();
    for (const name of ggufs) {
      const p = join(outDir, name);
      if (isNonEmptyRegularFile(p)) return p;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveSdftTrainerPythonPath(input: {
  configuredPythonPath?: string;
  dataPath: string;
}): string {
  const direct =
    input.configuredPythonPath?.trim() ||
    process.env["ASTRA_NAVI_TRAIN_PYTHON"]?.trim() ||
    process.env["AI_CHAN_TRAIN_PYTHON"]?.trim() ||
    "";
  if (direct) return direct;
  const home = homedir();
  const candidates = [
    voiceEnvPython(process.platform, input.dataPath),
    process.platform === "win32"
      ? join(home, ".local", "share", "astra-navi", "voice-env", "Scripts", "python.exe")
      : join(home, ".local", "share", "astra-navi", "voice-env", "bin", "python"),
    process.platform === "win32"
      ? join(home, ".local", "share", "ai-chan", "voice-env", "Scripts", "python.exe")
      : join(home, ".local", "share", "ai-chan", "voice-env", "bin", "python"),
  ];
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function buildTrainerEnv(trainRootDir?: string, baseModelDir?: string, convertScript?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const libCandidates = new Set<string>();
  const home = homedir();
  const roots = [
    trainRootDir,
    process.env["AI_CHAN_TRAIN_DIR"],
    process.env["ASTRA_NAVI_TRAIN_DIR"],
    baseModelDir ? dirname(resolve(baseModelDir)) : undefined,
    convertScript ? dirname(dirname(resolve(convertScript))) : undefined,
    join(home, ".local", "share", "ai-chan-train"),
    join(home, ".local", "share", "astra-navi-train"),
  ];
  for (const root of roots) {
    if (!root?.trim()) continue;
    const libDir = join(resolve(root.trim()), "lib");
    if (existsSync(libDir)) libCandidates.add(libDir);
  }
  if (libCandidates.size > 0) {
    const existing = env["PYTHONPATH"]?.trim();
    env["PYTHONPATH"] = [...libCandidates, ...(existing ? [existing] : [])].join(delimiter);
  }
  return env;
}

async function computeBaseModelContentSha256(modelPathOrId: string): Promise<string> {
  if (modelPathOrId && existsSync(modelPathOrId)) {
    try {
      return await computeVerifiedBaseModelSha256(modelPathOrId);
    } catch {
      // fallback to identifier hash when target is a directory/non-file stub
    }
  }
  return createHash("sha256").update(modelPathOrId || "local-llama", "utf8").digest("hex");
}

export function createEvolutionSdftController(
  deps: EvolutionSdftHandlerDeps,
): EvolutionSdftController {
  const now = deps.now ?? (() => new Date());
  let skillController: SkillEvolutionAdmissionController | null = null;
  let skillDistiller: PostMissionSkillDistiller | null = null;
  let skillStoreRef: CompiledSkillStore | null = null;
  let skillEncRef: EncryptedStore | null = null;
  let sdftRunning = false;
  let lastSdftCheck: SdftOvernightRunResult | null = null;
  let activeRunAbort: AbortController | null = null;
  let activeAbortReason: string | null = null;
  let activeTrainerChild: ChildProcess | null = null;

  function cancelActiveOvernightRun(reason = "user activity resumed"): boolean {
    if (!sdftRunning && !activeRunAbort && !activeTrainerChild) return false;
    if (activeAbortReason === null) activeAbortReason = reason;
    if (activeRunAbort && !activeRunAbort.signal.aborted) {
      activeRunAbort.abort(reason);
    }
    if (activeTrainerChild) {
      terminateTrainerChild(activeTrainerChild);
    }
    return true;
  }

  function ensureSkillEvolutionInstances(): {
    controller: SkillEvolutionAdmissionController | null;
    distiller: PostMissionSkillDistiller | null;
  } {
    const store = deps.getCompiledSkills();
    if (!store) return { controller: null, distiller: null };
    const enc = deps.getEncryptedStore();
    if (!skillController || skillStoreRef !== store || skillEncRef !== enc) {
      skillStoreRef = store;
      skillEncRef = enc;
      skillController = new SkillEvolutionAdmissionController({
        store,
        ledgerPath: join(deps.dataPath, "skill-evolution-ledger.json"),
        signingKeyPath: join(deps.dataPath, "skill-evolution-signing-key.json"),
        ...(enc ? { encryptedStore: enc } : {}),
        now,
      });
      skillDistiller = new PostMissionSkillDistiller({
        store,
        controller: skillController,
        now,
      });
    }
    return { controller: skillController, distiller: skillDistiller };
  }

  async function initSkillEvolution(): Promise<{
    controller: SkillEvolutionAdmissionController | null;
    distiller: PostMissionSkillDistiller | null;
  }> {
    const instances = ensureSkillEvolutionInstances();
    if (instances.controller) {
      try {
        await instances.controller.load();
      } catch (error) {
        // Her signing key is there but holds no key. The controller now refuses every save
        // and signature, so skill evolution stays off and the rest of her start goes on.
        if (!(error instanceof SkillEvolutionKeyUnreadableError)) throw error;
        console.warn(`[skillEvolution] ${error.message}`);
      }
    }
    return instances;
  }

  function createSkillTurnHook(): TurnHook {
    const lazyDistillerProxy = {
      observeTrajectory: (...args: Parameters<PostMissionSkillDistiller["observeTrajectory"]>) => {
        const distiller = ensureSkillEvolutionInstances().distiller;
        if (!distiller) {
          return Promise.resolve({
            recorded: false,
            synthesized: false,
            admitted: false,
            reason: "CompiledSkillStore is unavailable.",
          });
        }
        return distiller.observeTrajectory(...args);
      },
    } as PostMissionSkillDistiller;

    return createSkillEvolutionTurnHook(lazyDistillerProxy, {
      isEnabled: () =>
        !deps.config.value.handsOff &&
        !deps.isLocked() &&
        deps.getCompiledSkills() !== null,
      now,
    });
  }

  function createLocalSleepTimeDistiller(): SleepTimeDistillerFn {
    return async (cleanTurns, signal): Promise<SleepTimeDistillerRawOutput | null> => {
      if (cleanTurns.length === 0) return null;
      if (deps.config.value.handsOff || deps.isLocked()) return null;
      const engine = deps.getEngine();
      if (!engine || !engine.isLoaded()) return null;
      const locality = engine.effectiveLocality();
      if (locality.leavesMachine || !engine.isLocalModelLoaded()) return null;

      const body = cleanTurns
        .slice(-6)
        .map(
          (t, i) =>
            `[Turn ${i + 1} | ${t.language} | ${t.at}]\nUser: ${t.said.slice(0, 320)}\nAssistant: ${t.reply.slice(0, 320)}`,
        )
        .join("\n\n");

      try {
        const raw = await engine.sideQuestion(SLEEP_TIME_DISTILL_SYSTEM_PROMPT, body, signal);
        if (!raw) return null;
        const parsed = parseJsonObjectFromText(raw);
        if (!parsed) return null;
        const triplesRaw = Array.isArray(parsed["triples"]) ? parsed["triples"] : [];
        const lessonsRaw = Array.isArray(parsed["lessons"]) ? parsed["lessons"] : [];
        const triples: NonNullable<SleepTimeDistillerRawOutput["triples"]> = [];
        for (const item of triplesRaw.slice(0, 8)) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec["field"] !== "string" || typeof rec["value"] !== "string") continue;
          const kind =
            rec["kind"] === "fact" || rec["kind"] === "preference" || rec["kind"] === "profile"
              ? rec["kind"]
              : undefined;
          const confidence =
            typeof rec["confidence"] === "number" && Number.isFinite(rec["confidence"])
              ? rec["confidence"]
              : undefined;
          triples.push({
            field: rec["field"],
            value: rec["value"],
            ...(kind ? { kind } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
          });
        }
        const lessons: NonNullable<SleepTimeDistillerRawOutput["lessons"]> = [];
        for (const item of lessonsRaw.slice(0, 6)) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          if (
            typeof rec["topic"] !== "string" ||
            typeof rec["problemSummary"] !== "string" ||
            typeof rec["resolutionSteps"] !== "string"
          ) {
            continue;
          }
          const confidence =
            typeof rec["confidence"] === "number" && Number.isFinite(rec["confidence"])
              ? rec["confidence"]
              : undefined;
          lessons.push({
            topic: rec["topic"],
            problemSummary: rec["problemSummary"],
            resolutionSteps: rec["resolutionSteps"],
            ...(confidence !== undefined ? { confidence } : {}),
          });
        }
        return { triples, lessons };
      } catch {
        return null;
      }
    };
  }

  function resolveConfiguredBaseModel() {
    const cfg = deps.config.value;
    const managed = cfg.inference.managedLlamaServer;
    const brainMeta = BRAIN_MODELS[cfg.brain as keyof typeof BRAIN_MODELS];
    return resolveConfiguredSdftBaseModel({
      managedModelPath: managed?.modelPath,
      managedModelId: managed?.modelId,
      brain: cfg.brain,
      brainModelFileName: brainMeta?.fileName ?? null,
      modelsDirPath: modelsDir(deps.dataPath),
      customBrainModels: cfg.customBrain.models,
    });
  }

  async function getActiveVerifiedLoraPath(): Promise<string | null> {
    if (deps.isLocked() || deps.config.value.handsOff) return null;
    try {
      const mgr = deps.getSdftEpochManager();
      const base = resolveConfiguredBaseModel();
      const active = base.configured
        ? await mgr.getActiveEpochForBaseModel({
            ...(base.modelPath ? { baseModelPath: base.modelPath } : {}),
            ...(base.modelId ? { expectedBaseModelId: base.modelId } : {}),
          })
        : await mgr.getActiveEpoch();
      if (!active || !active.adapterPath || !existsSync(active.adapterPath)) return null;
      const digest = await hashAdapterFile(active.adapterPath);
      if (digest !== active.adapterSha256) return null;
      return active.adapterPath;
    } catch {
      return null;
    }
  }

  async function collectOvernightWindowState(): Promise<{
    userIdleMinutes: number;
    onAcPower: boolean;
    gameActive: boolean;
    conversationActive: boolean;
    gpuTempC: number | null;
    gpuBusyPercent: number | null;
    totalVramGb: number;
  }> {
    const probe = deps.probeOvernightWindow ? await deps.probeOvernightWindow() : {};
    const busSnap = deps.getOsEventBus()?.current();
    const idleMinutes =
      probe.userIdleMinutes ?? (busSnap ? Math.floor((busSnap.idleSeconds ?? 0) / 60) : 0);
    const gameActive =
      probe.gameActive ?? (deps.getGameWatch()?.current()?.game ?? null) !== null;
    const conversationActive = probe.conversationActive ?? deps.isConversationActive();
    let totalVramGb = probe.totalVramGb ?? 0;
    let gpuBusyPercent: number | null = probe.gpuBusyPercent ?? null;
    const gpuTempC: number | null = probe.gpuTempC ?? null;

    if (totalVramGb <= 0) {
      const govSnap = deps.getResourceGovernor()?.getSnapshot();
      if (govSnap && govSnap.totalVramBytes > 0) {
        totalVramGb = govSnap.totalVramBytes / GIB;
      } else {
        const known = deps.getEngine()?.knownTotalVramBytes() ?? null;
        if (known && known > 0) totalVramGb = known / GIB;
      }
    }
    if (gpuBusyPercent === null) {
      const vramStatus = await deps
        .getPlatformAdapter()
        ?.gameDetector.gpuVramStatus?.()
        .catch(() => null);
      if (vramStatus && typeof vramStatus.utilizationPercent === "number") {
        gpuBusyPercent = vramStatus.utilizationPercent;
      }
      if (totalVramGb <= 0 && vramStatus && vramStatus.totalBytes > 0) {
        totalVramGb = vramStatus.totalBytes / GIB;
      }
    }

    return {
      userIdleMinutes: idleMinutes,
      onAcPower: probe.onAcPower ?? true,
      gameActive,
      conversationActive,
      gpuTempC,
      gpuBusyPercent,
      totalVramGb,
    };
  }

  async function maybeRunOvernightSdft(
    options: SdftOvernightRunOptions = {},
  ): Promise<SdftOvernightRunResult> {
    const checkedAt = now().toISOString();
    const cfg = deps.config.value.sdft;
    if (deps.isLocked()) {
      const gate = canRunOvernightSdft({
        enabled: cfg.enabled === true,
        handsOff: true,
        userAway: false,
        gameActive: false,
        onAcPower: true,
        totalVramGb: 0,
        taintCleanSampleCount: 0,
        minSamples: cfg.minSamples,
      });
      return {
        attempted: false,
        ranTrainer: false,
        gate,
        cleanSampleCount: 0,
        skippedTaintedCount: 0,
        activeEpochId: null,
        activeAdapterPath: null,
        detail: "Refused overnight SDFT: encrypted storage or screen is locked.",
        checkedAt,
      };
    }

    if (!cfg.enabled && !options.forceCheck) {
      const gate = canRunOvernightSdft({
        enabled: false,
        userAway: false,
        gameActive: false,
        onAcPower: true,
        totalVramGb: 0,
        taintCleanSampleCount: 0,
        minSamples: cfg.minSamples,
      });
      return {
        attempted: false,
        ranTrainer: false,
        gate,
        cleanSampleCount: 0,
        skippedTaintedCount: 0,
        activeEpochId: null,
        activeAdapterPath: null,
        detail: gate.reason,
        checkedAt,
      };
    }

    if (sdftRunning) {
      return (
        lastSdftCheck ?? {
          attempted: false,
          ranTrainer: false,
          gate: {
            allowed: false,
            reason: "An overnight SDFT check is already running.",
            failedChecks: ["already running"],
          },
          cleanSampleCount: 0,
          skippedTaintedCount: 0,
          activeEpochId: null,
          activeAdapterPath: null,
          detail: "An overnight SDFT check is already running.",
          checkedAt,
        }
      );
    }

    sdftRunning = true;
    const runAbort = new AbortController();
    activeRunAbort = runAbort;
    activeAbortReason = null;
    const abortRun = (reason: string): void => {
      if (activeAbortReason === null) activeAbortReason = reason;
      if (!runAbort.signal.aborted) runAbort.abort(reason);
      if (activeTrainerChild) terminateTrainerChild(activeTrainerChild);
    };
    const stopWatcher = startSdftActivityWatcher({
      minIdleMinutes: cfg.minIdleMinutes,
      checkIntervalMs: deps.activityCheckIntervalMs ?? 5_000,
      signal: runAbort.signal,
      getOsEventBus: deps.getOsEventBus,
      getGameWatch: deps.getGameWatch,
      isLocked: deps.isLocked,
      isHandsOff: () => deps.config.value.handsOff === true,
      isConversationActive: deps.isConversationActive,
      probeOvernightWindow: deps.probeOvernightWindow,
      onAbort: abortRun,
    });
    try {
      const engine = deps.getEngine();
      const leavesMachine = engine ? engine.effectiveLocality().leavesMachine : false;
      const win = await collectOvernightWindowState();
      const traces = deps.getTraces().list();
      const extracted = extractSdftData(traces, {
        from: "daemon-overnight-sdft",
        systemPrompt: deps.getSystemPrompt(),
        strictExternalToolBan: true,
      });

      const gate = canRunOvernightSdft({
        enabled: cfg.enabled === true,
        localOnly: !leavesMachine,
        inferenceLocalityLeavesMachine: leavesMachine,
        handsOff: deps.config.value.handsOff === true || deps.isLocked(),
        userAway: win.userIdleMinutes >= cfg.minIdleMinutes,
        gameActive: win.gameActive,
        conversationActive: win.conversationActive,
        onAcPower: win.onAcPower,
        totalVramGb: win.totalVramGb,
        gpuTempC: win.gpuTempC,
        gpuBusyPercent: win.gpuBusyPercent,
        taintCleanSampleCount: extracted.examples.length,
        minSamples: cfg.minSamples,
      });
      if (
        typeof win.gpuTempC === "number" &&
        Number.isFinite(win.gpuTempC) &&
        win.gpuTempC > cfg.maxGpuTempC
      ) {
        const msg = `GPU temperature ${win.gpuTempC}°C exceeds configured ${cfg.maxGpuTempC}°C cap`;
        if (!gate.failedChecks.some((c) => c.includes("GPU temperature"))) {
          gate.failedChecks.push(msg);
          gate.allowed = false;
          gate.reason = `Refused overnight SDFT: ${gate.failedChecks.join("; ")}.`;
        }
      }

      const activeAdapterPath = await getActiveVerifiedLoraPath();
      let activeEpochId: string | null = null;
      try {
        activeEpochId = (await deps.getSdftEpochManager().getActiveEpoch())?.epochId ?? null;
      } catch {
        activeEpochId = null;
      }

      if (!gate.allowed) {
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: false,
          gate,
          cleanSampleCount: extracted.examples.length,
          skippedTaintedCount: extracted.skippedTaintedCount,
          activeEpochId,
          activeAdapterPath,
          detail: gate.reason,
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      }

      // Write ephemeral SDFT dataset strictly inside scratch (NEVER dataDir -> zero-plaintext invariant).
      const scratchRoot = deps.getScratchDir();
      if (!scratchRoot) {
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: false,
          gate,
          cleanSampleCount: extracted.examples.length,
          skippedTaintedCount: extracted.skippedTaintedCount,
          activeEpochId,
          activeAdapterPath,
          detail: "Scratch directory unavailable for ephemeral SDFT dataset export.",
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      }

      const scriptPath = cfg.trainerScriptPath.trim() || join(deps.appRoot, "train", "lora.py");
      const pythonPath = resolveSdftTrainerPythonPath({
        configuredPythonPath: cfg.pythonPath,
        dataPath: deps.dataPath,
      });
      const cfgRecord = cfg as Record<string, unknown>;
      const configuredBaseDir =
        options.baseModelDir?.trim() ||
        (typeof cfgRecord["baseModelDir"] === "string" ? cfgRecord["baseModelDir"].trim() : "");
      const configuredConvertScript =
        options.convertGgufScript?.trim() ||
        (typeof cfgRecord["convertGgufScript"] === "string"
          ? cfgRecord["convertGgufScript"].trim()
          : "");
      const managedCfg = deps.config.value.inference.managedLlamaServer;
      const preferredModelHint = managedCfg?.modelPath?.trim() || managedCfg?.modelId?.trim() || "";
      const isSafeExecPath = (value: string): boolean =>
        value.length > 0 && !value.includes("\0") && !value.startsWith("-");

      if (!isSafeExecPath(pythonPath) || !isSafeExecPath(scriptPath)) {
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: false,
          gate,
          cleanSampleCount: extracted.examples.length,
          skippedTaintedCount: extracted.skippedTaintedCount,
          activeEpochId,
          activeAdapterPath,
          detail: "Refused overnight SDFT: invalid trainer or Python executable path.",
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      }

      const failPrecheck = (detail: string): SdftOvernightRunResult => {
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: false,
          evaluated: false,
          promoted: false,
          promotionStatus: "rejected",
          gate,
          cleanSampleCount: extracted.examples.length,
          skippedTaintedCount: extracted.skippedTaintedCount,
          activeEpochId,
          activeAdapterPath,
          detail,
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      };

      const hasExplicitBaseOverride = Boolean(
        configuredBaseDir ||
          process.env["AI_CHAN_TRAIN_BASE_DIR"]?.trim() ||
          process.env["ASTRA_NAVI_TRAIN_BASE_DIR"]?.trim(),
      );
      const hasExplicitConvertOverride = Boolean(
        configuredConvertScript ||
          process.env["AI_CHAN_CONVERT_LORA_GGUF"]?.trim() ||
          process.env["ASTRA_NAVI_CONVERT_LORA_GGUF"]?.trim() ||
          process.env["AI_CHAN_CONVERT_GGUF_SCRIPT"]?.trim(),
      );

      const resolvedBase = resolveSdftTrainingBaseModelDir({
        configuredBaseModelDir: configuredBaseDir,
        trainRootDir: options.trainRootDir,
        preferredModelHint,
      });
      const resolvedConvert = resolveSdftConvertGgufScript({
        configuredScriptPath: configuredConvertScript,
        trainRootDir: options.trainRootDir,
      });

      // Fail closed on any invalid explicit override (e.g. a `.gguf` file passed as `--base`)
      // AND always fail closed when invoking the real production trainer without real HF weights
      // or `convert_lora_to_gguf.py`.
      if (!resolvedBase.ok && (!deps.trainerExec || hasExplicitBaseOverride)) {
        return failPrecheck(`Refused overnight SDFT: ${resolvedBase.reason}`);
      }
      if (!resolvedConvert.ok && (!deps.trainerExec || hasExplicitConvertOverride)) {
        return failPrecheck(`Refused overnight SDFT: ${resolvedConvert.reason}`);
      }
      if (!deps.trainerExec && !existsSync(scriptPath)) {
        return failPrecheck(
          `Refused overnight SDFT: trainer script train/lora.py not found at "${scriptPath}".`,
        );
      }

      const home = homedir();
      const evalModelsDirs = options.trainRootDir?.trim()
        ? [modelsDir(deps.dataPath)]
        : [
            modelsDir(deps.dataPath),
            join(home, ".local", "share", "astra-navi", "models"),
            join(home, ".local", "share", "ai-chan", "models"),
          ];
      const hasExplicitEvalOverride = Boolean(options.evalModelPath?.trim());
      const resolvedEvalModel =
        resolvedBase.ok || hasExplicitEvalOverride
          ? resolveSdftEvalBaseGgufModelPath({
              explicitEvalModelPath: options.evalModelPath,
              managedModelPath: managedCfg?.modelPath?.trim(),
              baseModelDir: resolvedBase.ok ? resolvedBase.baseModelDir : "",
              modelsDirs: evalModelsDirs,
            })
          : null;
      if (
        resolvedEvalModel &&
        !resolvedEvalModel.ok &&
        (hasExplicitEvalOverride || (!deps.candidateEvaluator && !deps.trainerExec))
      ) {
        return failPrecheck(`Refused overnight SDFT: ${resolvedEvalModel.reason}`);
      }

      const split = splitSdftTrainHeldOut(extracted.examples, {
        heldOutFraction: 0.2,
        minHeldOut: 4,
      });
      if (
        split.trainExamples.length === 0 ||
        split.heldOutExamples.length === 0 ||
        split.overlapCount > 0
      ) {
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: false,
          evaluated: false,
          promoted: false,
          promotionStatus: "rejected",
          gate,
          cleanSampleCount: extracted.examples.length,
          trainSampleCount: split.trainExamples.length,
          heldOutSampleCount: split.heldOutExamples.length,
          skippedTaintedCount: extracted.skippedTaintedCount + split.skippedTaintedCount,
          activeEpochId,
          activeAdapterPath,
          detail:
            "Refused overnight SDFT: could not form strictly disjoint SA-4 clean train and held-out validation splits.",
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      }

      const runDir = join(scratchRoot, `sdft-run-${randomBytes(8).toString("hex")}`);
      const datasetPath = join(runDir, "sdft-clean.jsonl");
      const outDir = join(runDir, "adapter-out");
      const expectedGgufOut = join(outDir, "small-lora.gguf");
      await mkdir(outDir, { recursive: true, mode: 0o700 });
      try {
        // Strictly export ONLY `split.trainExamples` — held-out examples NEVER enter training data!
        const jsonl = split.trainExamples.map((ex) => JSON.stringify(ex)).join("\n") + "\n";
        await writeFileDurably(datasetPath, jsonl);
        const effectiveBaseModelDir = resolvedBase.ok
          ? resolvedBase.baseModelDir
          : join(runDir, "hf-base");
        const args = buildSdftTrainArgs({
          scriptPath,
          baseModelDir: effectiveBaseModelDir,
          datasetPath,
          outDir,
          totalVramGb: win.totalVramGb,
          ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          ...(options.accumulate !== undefined ? { accumulate: options.accumulate } : {}),
          ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
          ...(resolvedConvert.ok
            ? { convertGgufScript: resolvedConvert.scriptPath, ggufOutPath: expectedGgufOut }
            : {}),
        });
        let execResult: { ok: boolean; detail: string };
        let runAborted = false;
        if (deps.trainerExec) {
          try {
            execResult = await deps.trainerExec({
              pythonPath,
              args,
              datasetPath,
              outDir,
              samples: split.trainExamples,
              heldOutSamples: split.heldOutExamples,
              signal: runAbort.signal,
            });
            if (runAbort.signal.aborted) runAborted = true;
          } catch (err) {
            if (runAbort.signal.aborted || err instanceof SdftRunAbortedError) {
              runAborted = true;
              execResult = {
                ok: false,
                detail: `Overnight SDFT stopped because ${activeAbortReason ?? "user activity resumed"}.`,
              };
            } else {
              const detail = err instanceof Error ? err.message : String(err);
              execResult = {
                ok: false,
                detail: `Overnight SDFT trainer failed closed: ${detail.slice(0, 320)}`,
              };
            }
          }
        } else {
          await deps.yieldManagedLlamaServer?.().catch(() => undefined);
          try {
            await spawnTrainerWithAbort(pythonPath, args, {
              cwd: deps.appRoot,
              env: buildTrainerEnv(
                options.trainRootDir,
                effectiveBaseModelDir,
                resolvedConvert.ok ? resolvedConvert.scriptPath : undefined,
              ),
              timeoutMs: 60 * 60_000,
              maxBufferBytes: 10 * 1024 * 1024,
              signal: runAbort.signal,
              onChild: (child) => {
                activeTrainerChild = child;
              },
            });
            if (runAbort.signal.aborted) runAborted = true;
            execResult = { ok: true, detail: "Completed overnight SDFT QLoRA training pass." };
          } catch (err) {
            if (runAbort.signal.aborted || err instanceof SdftRunAbortedError) {
              runAborted = true;
              execResult = {
                ok: false,
                detail: `Overnight SDFT stopped because ${activeAbortReason ?? "user activity resumed"}.`,
              };
            } else {
              const detail = err instanceof Error ? err.message : String(err);
              execResult = {
                ok: false,
                detail: `Overnight SDFT trainer failed closed: ${detail.slice(0, 320)}`,
              };
            }
          }
        }
        const makeAbortedResult = async (): Promise<SdftOvernightRunResult> => {
          const res: SdftOvernightRunResult = {
            attempted: true, ranTrainer: true, evaluated: false, promoted: false,
            promotionStatus: "skipped", gate, cleanSampleCount: extracted.examples.length,
            trainSampleCount: split.trainExamples.length, heldOutSampleCount: split.heldOutExamples.length,
            skippedTaintedCount: extracted.skippedTaintedCount, activeEpochId,
            activeAdapterPath: await getActiveVerifiedLoraPath(),
            detail: `Overnight SDFT stopped because ${activeAbortReason ?? "user activity resumed"}.`,
            checkedAt,
          };
          lastSdftCheck = res;
          return res;
        };
        if (runAborted || runAbort.signal.aborted) {
          return await makeAbortedResult();
        }
        if (!execResult.ok) {
          const res: SdftOvernightRunResult = {
            attempted: true,
            ranTrainer: false,
            evaluated: false,
            promoted: false,
            promotionStatus: "rejected",
            gate,
            cleanSampleCount: extracted.examples.length,
            trainSampleCount: split.trainExamples.length,
            heldOutSampleCount: split.heldOutExamples.length,
            skippedTaintedCount: extracted.skippedTaintedCount,
            activeEpochId,
            activeAdapterPath: await getActiveVerifiedLoraPath(),
            detail: execResult.detail,
            checkedAt,
          };
          lastSdftCheck = res;
          return res;
        }

        // Locate & verify non-empty candidate `.gguf` adapter produced inside outDir.
        const candidateAdapterPath = findCandidateGgufAdapter(outDir, expectedGgufOut);
        const evalModelPath = resolvedEvalModel?.ok
          ? resolvedEvalModel.modelPath
          : options.evalModelPath?.trim() || managedCfg?.modelPath?.trim() || "";
        const baseModelId =
          (evalModelPath ? basename(evalModelPath).replace(/\.gguf$/i, "") : "") ||
          managedCfg?.modelId?.trim() ||
          (resolvedBase.ok ? basename(resolvedBase.baseModelDir) : "local-llama");
        // Random 16-hex epoch ID avoids embedding wall-clock timestamps into dataDir filenames.
        const epochId = `sdft-overnight-${randomBytes(8).toString("hex")}`;
        const baseModelSha256 = await computeBaseModelContentSha256(evalModelPath || baseModelId);
        const baseModelFilename = evalModelPath ? basename(evalModelPath) : undefined;
        const sdftMgr = deps.getSdftEpochManager();

        if (!candidateAdapterPath) {
          const res: SdftOvernightRunResult = {
            attempted: true,
            ranTrainer: true,
            evaluated: false,
            promoted: false,
            promotionStatus: "rejected",
            epochId,
            gate,
            cleanSampleCount: extracted.examples.length,
            trainSampleCount: split.trainExamples.length,
            heldOutSampleCount: split.heldOutExamples.length,
            skippedTaintedCount: extracted.skippedTaintedCount,
            activeEpochId,
            activeAdapterPath: await getActiveVerifiedLoraPath(),
            detail:
              "Overnight SDFT candidate rejected fail-closed: trainer did not produce a non-empty candidate .gguf adapter.",
            checkedAt,
          };
          lastSdftCheck = res;
          return res;
        }

        // Mandatory independent baseline (no --lora) vs candidate (--lora) evaluation (fail-closed!).
        let liveEval: SdftLiveEvaluationResult | null = null;
        let evalFailureReason: string | null = null;
        try {
          if (deps.candidateEvaluator) {
            liveEval = await deps.candidateEvaluator({
              adapterPath: candidateAdapterPath,
              modelPath: evalModelPath,
              trainExamples: split.trainExamples,
              heldOutExamples: split.heldOutExamples,
              trainIds: split.trainIds,
              heldOutIds: split.heldOutIds,
              signal: runAbort.signal,
            });
          } else {
            if (
              !evalModelPath ||
              !existsSync(evalModelPath) ||
              !evalModelPath.toLowerCase().endsWith(".gguf")
            ) {
              throw new Error(
                resolvedEvalModel && !resolvedEvalModel.ok
                  ? resolvedEvalModel.reason
                  : "local base GGUF modelPath is not configured for live baseline-vs-LoRA evaluation",
              );
            }
            await deps.yieldManagedLlamaServer?.().catch(() => undefined);
            liveEval = await evaluateSdftCandidateLive({
              adapterPath: candidateAdapterPath,
              modelPath: evalModelPath,
              heldOutExamples: split.heldOutExamples,
              trainIds: split.trainIds,
              managedLlama: {
                modelPath: evalModelPath,
                modelId: baseModelId,
                ...(managedCfg?.binaryPath ? { binaryPath: managedCfg.binaryPath } : {}),
                extraBinDirs: [join(deps.dataPath, "bin"), ...DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS],
              },
              signal: runAbort.signal,
              now,
            });
          }
        } catch (err) {
          evalFailureReason = err instanceof Error ? err.message : String(err);
        }

        if (runAbort.signal.aborted) {
          return await makeAbortedResult();
        }

        if (!liveEval || !liveEval.ok) {
          // Record fail-closed rejected epoch without signing or activating.
          await sdftMgr
            .evaluateAndPromoteCandidate({
              epochId,
              baseModelId,
              baseModelSha256,
              ...(baseModelFilename ? { baseModelFilename } : {}),
              adapterPath: candidateAdapterPath,
              samples: split.trainExamples,
              liveEvaluation: liveEval,
              measuredExternally: false,
              ephemeralDirs: [scratchRoot, runDir],
            })
            .catch(() => undefined);
          const res: SdftOvernightRunResult = {
            attempted: true,
            ranTrainer: true,
            evaluated: false,
            promoted: false,
            promotionStatus: "rejected",
            epochId,
            gate,
            cleanSampleCount: extracted.examples.length,
            trainSampleCount: split.trainExamples.length,
            heldOutSampleCount: split.heldOutExamples.length,
            skippedTaintedCount: extracted.skippedTaintedCount,
            activeEpochId,
            activeAdapterPath: await getActiveVerifiedLoraPath(),
            evaluationSummary: null,
            detail: `Overnight SDFT candidate rejected fail-closed: live baseline-vs-LoRA evaluation could not complete (${evalFailureReason ?? liveEval?.error ?? "unknown error"}).`,
            checkedAt,
          };
          lastSdftCheck = res;
          return res;
        }

        const promo = await sdftMgr.evaluateAndPromoteCandidate({
          epochId,
          baseModelId,
          baseModelSha256,
          ...(baseModelFilename ? { baseModelFilename } : {}),
          adapterPath: candidateAdapterPath,
          samples: split.trainExamples,
          baselineScores: liveEval.baseline.scores,
          candidateScores: liveEval.candidate.scores,
          liveEvaluation: liveEval,
          measuredExternally: liveEval.measuredExternally,
          ephemeralDirs: [scratchRoot, runDir],
        });

        const nextActiveEpochId = promo.promoted ? promo.manifest.epochId : activeEpochId;
        const nextActiveAdapterPath = await getActiveVerifiedLoraPath();
        const evaluationSummary: SdftOvernightEvaluationSummary = {
          evaluationId: liveEval.evaluationId,
          measuredExternally: promo.gate.measuredExternally,
          baselineScores: liveEval.baseline.scores,
          candidateScores: liveEval.candidate.scores,
          heldOutDeltaPt: promo.gate.heldOutDeltaPt,
          gateEligible: promo.gate.eligible,
          failedGates: promo.gate.failedGates,
          measurementDigestSha256: liveEval.measurementDigestSha256,
        };
        const res: SdftOvernightRunResult = {
          attempted: true,
          ranTrainer: true,
          evaluated: true,
          promoted: promo.promoted,
          promotionStatus: promo.promoted ? "promoted" : "rejected",
          epochId: promo.manifest.epochId,
          gate,
          cleanSampleCount: extracted.examples.length,
          trainSampleCount: split.trainExamples.length,
          heldOutSampleCount: split.heldOutExamples.length,
          skippedTaintedCount: extracted.skippedTaintedCount,
          activeEpochId: nextActiveEpochId,
          activeAdapterPath: nextActiveAdapterPath,
          evaluationSummary,
          detail: promo.promoted
            ? `Promoted measured overnight SDFT epoch "${promo.manifest.epochId}": ${promo.gate.summary}`
            : `Rejected overnight SDFT epoch "${promo.manifest.epochId}" (status=rejected): ${promo.gate.summary}`,
          checkedAt,
        };
        lastSdftCheck = res;
        return res;
      } finally {
        // Always delete both the ephemeral plaintext dataset JSONL AND the entire temporary scratch
        // runDir: promoted adapters are already durably persisted inside permanent managed storage.
        await rm(datasetPath, { force: true }).catch(() => undefined);
        await rm(runDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }).catch(() => undefined);
      }
    } finally {
      stopWatcher();
      activeRunAbort = null;
      activeAbortReason = null;
      activeTrainerChild = null;
      sdftRunning = false;
    }
  }

  async function getSdftOvernightStatus(): Promise<SdftOvernightStatusSnapshot> {
    const cfg = deps.config.value.sdft;
    if (deps.isLocked()) {
      return {
        enabled: cfg.enabled === true,
        running: sdftRunning,
        minSamples: cfg.minSamples,
        minIdleMinutes: cfg.minIdleMinutes,
        maxGpuTempC: cfg.maxGpuTempC,
        activeEpoch: null,
        activeAdapterPath: null,
        activeAdapterVerified: false,
        epochCount: 0,
        epochs: [],
        lastCheck: lastSdftCheck,
      };
    }
    try {
      const mgr = deps.getSdftEpochManager();
      const base = resolveConfiguredBaseModel();
      const [epochs, verifiedPath] = await Promise.all([
        mgr.listEpochs(),
        getActiveVerifiedLoraPath(),
      ]);
      let activeEpoch: SignedNeuralEpochManifest | null = null;
      let adapterIncompatibleReason: string | null = null;
      if (base.configured) {
        const check = await mgr.checkActiveEpochForBaseModel({
          ...(base.modelPath ? { baseModelPath: base.modelPath } : {}),
          ...(base.modelId ? { expectedBaseModelId: base.modelId } : {}),
        });
        activeEpoch = check.epoch;
        adapterIncompatibleReason = check.incompatibleReason;
      } else {
        activeEpoch = await mgr.getActiveEpoch();
      }
      return {
        enabled: cfg.enabled === true,
        running: sdftRunning,
        minSamples: cfg.minSamples,
        minIdleMinutes: cfg.minIdleMinutes,
        maxGpuTempC: cfg.maxGpuTempC,
        activeEpoch,
        activeAdapterPath: verifiedPath,
        activeAdapterVerified: verifiedPath !== null,
        adapterIncompatibleReason,
        epochCount: epochs.length,
        epochs,
        lastCheck: lastSdftCheck,
      };
    } catch {
      return {
        enabled: cfg.enabled === true,
        running: sdftRunning,
        minSamples: cfg.minSamples,
        minIdleMinutes: cfg.minIdleMinutes,
        maxGpuTempC: cfg.maxGpuTempC,
        activeEpoch: null,
        activeAdapterPath: null,
        activeAdapterVerified: false,
        epochCount: 0,
        epochs: [],
        lastCheck: lastSdftCheck,
      };
    }
  }

  function reset(): void {
    cancelActiveOvernightRun("daemon reset");
    skillController = null;
    skillDistiller = null;
    skillStoreRef = null;
    skillEncRef = null;
    sdftRunning = false;
  }

  /** A refusal before any work: nothing read, nothing run, and the last check left as it was. */
  function refuseOvernightCall(detail: string, failedCheck: string): SdftOvernightRunResult {
    return {
      attempted: false,
      ranTrainer: false,
      gate: { allowed: false, reason: detail, failedChecks: [failedCheck] },
      cleanSampleCount: 0,
      skippedTaintedCount: 0,
      activeEpochId: null,
      activeAdapterPath: null,
      detail,
      checkedAt: now().toISOString(),
    };
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "sdft.overnightStatus": async () => await getSdftOvernightStatus(),
      "sdft.runOvernight": async (params) => {
        // The same guard `sdft.evaluateCandidate` has, answered in the result Settings shows.
        if (deps.isLocked()) {
          return refuseOvernightCall(
            "Refused overnight SDFT: encrypted storage or screen is locked.",
            "locked",
          );
        }
        if (deps.config.value.handsOff) {
          return refuseOvernightCall("Refused overnight SDFT: Hands-Off is active.", "hands-off");
        }
        const read = readSdftOvernightRpcParams(params);
        if (!read.ok) {
          return refuseOvernightCall(
            `Refused overnight SDFT: sdft.runOvernight takes no paths (${read.refused.join(", ")}); ` +
              "they come from her settings or the environment.",
            "caller-supplied path",
          );
        }
        return await maybeRunOvernightSdft(read.options);
      },
      "sdft.evaluateCandidate": async (params) => {
        if (deps.isLocked() || deps.config.value.handsOff) {
          throw new Error("Encrypted storage is locked or Hands-Off is active; cannot evaluate SDFT candidate.");
        }
        const adapterPath = typeof params["adapterPath"] === "string" ? params["adapterPath"].trim() : "";
        if (!adapterPath) {
          throw new Error('sdft.evaluateCandidate requires "adapterPath".');
        }
        if (sdftRunning) {
          throw new Error("An overnight SDFT training or evaluation job is already running.");
        }
        sdftRunning = true;
        try {
          const traces = deps.getTraces().list();
          const extracted = extractSdftData(traces, {
            from: "daemon-sdft-eval",
            systemPrompt: deps.getSystemPrompt(),
            strictExternalToolBan: true,
          });
          const split = splitSdftTrainHeldOut(extracted.examples, { heldOutFraction: 0.2, minHeldOut: 4 });
          if (split.heldOutExamples.length === 0) {
            throw new Error("Insufficient SA-4 clean traces to form a held-out SDFT validation split.");
          }
          const managedCfg = deps.config.value.inference.managedLlamaServer;
          const modelPath =
            (typeof params["modelPath"] === "string" && params["modelPath"].trim()) ||
            managedCfg?.modelPath?.trim() ||
            "";
          if (deps.candidateEvaluator) {
            return await deps.candidateEvaluator({
              adapterPath,
              modelPath,
              trainExamples: split.trainExamples,
              heldOutExamples: split.heldOutExamples,
              trainIds: split.trainIds,
              heldOutIds: split.heldOutIds,
            });
          }
          const baselineUrl =
            typeof params["baselineUrl"] === "string" ? params["baselineUrl"].trim() : "";
          const candidateUrl =
            typeof params["candidateUrl"] === "string" ? params["candidateUrl"].trim() : "";
          if (baselineUrl && candidateUrl) {
            return await evaluateSdftCandidateLive({
              adapterPath,
              modelPath: modelPath || "loopback-endpoint",
              heldOutExamples: split.heldOutExamples,
              trainIds: split.trainIds,
              baselineEndpoint: { baseUrl: baselineUrl },
              candidateEndpoint: { baseUrl: candidateUrl },
              now,
            });
          }
          if (!modelPath) {
            throw new Error('sdft.evaluateCandidate requires "modelPath" or loopback baselineUrl/candidateUrl.');
          }
          await deps.yieldManagedLlamaServer?.().catch(() => undefined);
          return await evaluateSdftCandidateLive({
            adapterPath,
            modelPath,
            heldOutExamples: split.heldOutExamples,
            trainIds: split.trainIds,
            managedLlama: {
              modelPath,
              ...(managedCfg?.modelId ? { modelId: managedCfg.modelId } : {}),
              ...(managedCfg?.binaryPath ? { binaryPath: managedCfg.binaryPath } : {}),
              extraBinDirs: [join(deps.dataPath, "bin"), ...DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS],
            },
            now,
          });
        } finally {
          sdftRunning = false;
        }
      },
      "sdft.activeLoraPath": async () => ({
        adapterPath: await getActiveVerifiedLoraPath(),
      }),
      "skill.evolution.resume": () => {
        if (deps.isLocked()) {
          throw new Error("Encrypted storage is locked; cannot resume skill auto-synthesis.");
        }
        const ctrl = ensureSkillEvolutionInstances().controller;
        if (!ctrl) {
          throw new Error("Skill evolution admission controller is not initialized.");
        }
        ctrl.resumeAutoSynthesis();
        return { ok: true, controller: ctrl.status() };
      },
      "proactivity.innerThoughts.status": (params) => {
        if (deps.isLocked()) {
          return { available: false, thoughts: [] };
        }
        const fabric = deps.getCalmFabric?.() ?? null;
        if (!fabric) {
          return { available: false, thoughts: [] };
        }
        const rawLimit = params["limit"];
        const limit =
          typeof rawLimit === "number" && Number.isFinite(rawLimit)
            ? Math.max(1, Math.min(50, Math.trunc(rawLimit)))
            : 15;
        const thoughts = fabric.listInnerThoughts(limit).map((t) => ({
          id: t.id,
          category: t.category,
          level: t.level,
          channel: t.channel,
          status: t.status,
          rationale: t.rationale,
          createdAtMs: t.createdAtMs,
        }));
        return { available: true, thoughts };
      },
      "memory.personaSnapshot.capture": () => {
        if (deps.isLocked()) {
          throw new Error("Encrypted storage is locked; cannot capture persona snapshot.");
        }
        const cfg = deps.config.value;
        const snapshot = capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          pinned: true,
        });
        return { snapshot };
      },
      "memory.autobiographical.export": async () => {
        if (deps.isLocked()) {
          throw new Error("Encrypted storage is locked; cannot export autobiographical memory.");
        }
        const memStore = deps.getMemoryStore?.() ?? null;
        if (!memStore) {
          throw new Error("Memory store is not initialized in this daemon.");
        }
        const cfg = deps.config.value;
        const persona = capturePersonaVoiceSnapshot({
          character: cfg.character,
          voice: {
            engine: cfg.voice.engine,
            voiceDesign: cfg.voice.design,
            speed: cfg.voice.speed,
          },
          language: cfg.language,
          pinned: true,
        });
        return await exportMemoryBundle({
          dataDir: deps.dataPath,
          format: "jsonld",
          memoryStore: memStore,
          encryptedStore: deps.getEncryptedStore() ?? undefined,
          includeAutobiographicalLayers: true,
          personaVoiceSnapshot: persona,
        });
      },
    };
  }

  return {
    initSkillEvolution,
    getSkillEvolutionController: () => ensureSkillEvolutionInstances().controller,
    getSkillDistiller: () => ensureSkillEvolutionInstances().distiller,
    getSdftEpochManager: () => deps.getSdftEpochManager(),
    createSkillTurnHook,
    createLocalSleepTimeDistiller,
    maybeRunOvernightSdft,
    runOvernightSdftJob: maybeRunOvernightSdft,
    getActiveVerifiedLoraPath,
    getSdftOvernightStatus,
    cancelActiveOvernightRun,
    isOvernightRunActive: () => sdftRunning,
    reset,
    buildRpcHandlers,
  };
}

/** Mirrors pending bounded (<= 2) hybrid recovery proposals into `MissionInboxStore` with fail-closed `pcOnly` gating. */
export function mirrorPendingMissionRecoveryToInbox(
  mission: DurableMission,
  inbox: MissionInboxStore | null,
  judgeStep: (step: MissionStep) => Promise<StepVerdict>,
): void {
  if (mission.state !== "blocked" || !inbox) return;
  for (const step of mission.steps) {
    const pending = step.pendingRecovery;
    if (!pending || pending.status !== "pending") continue;
    const proposedKind = pending.proposed.kind;
    const proposedToolName = pending.proposed.toolCall?.tool ?? proposedKind;
    const candidate: MissionStep = {
      ...structuredClone(step),
      kind: pending.proposed.kind,
      command: pending.proposed.command,
      ...(pending.proposed.toolCall ? { toolCall: structuredClone(pending.proposed.toolCall) } : {}),
      state: "waiting",
      tried: 0,
      approved: null,
      finishedAt: null,
    };
    if (!pending.proposed.toolCall) {
      delete candidate.toolCall;
    }
    const rawSummary = (pending.rationale || pending.diff || "").trim();
    const proposedStepTitle =
      rawSummary && rawSummary.toLowerCase() !== step.title.trim().toLowerCase()
        ? rawSummary.slice(0, 120)
        : `Revised: ${step.title}`.slice(0, 120);
    void (async () => {
      let verdictSensitive: boolean;
      try {
        const verdict = await judgeStep(candidate);
        verdictSensitive =
          verdict.decision === "refuse" ||
          (verdict.decision === "ask" && verdict.sensitive === true);
      } catch {
        verdictSensitive = true;
      }
      const isSensitiveStep =
        verdictSensitive ||
        proposedKind === "operate" ||
        proposedKind === "mcp" ||
        (proposedKind === "browser" && proposedToolName.toLowerCase() !== "read");
      const isPcOnly = !mission.pinnedToDevices || isSensitiveStep;
      await inbox.proposeHybridRecovery({
        proposalId: pending.id,
        missionId: mission.id,
        missionTitle: mission.title,
        stepNumber: pending.stepIndex + 1,
        totalSteps: mission.steps.length,
        failedStepTitle: step.title,
        failureReason: pending.failureReason,
        proposedStepTitle,
        proposedToolName,
        proposedCommandPreview: pending.proposed.command,
        recoveryAttempt: pending.attempt,
        maxAttempts: 2,
        sensitive: isSensitiveStep,
        pcOnly: isPcOnly,
        createdAt: pending.createdAt,
      });
    })().catch(() => undefined);
  }
}

/** Opens `her.db` with cooperative waiting and abort-safe cleanup when daemon stop races startup. */
export async function openHerStoreWithAbort(input: {
  dataPath: string;
  encryptedStore: EncryptedStore;
  stopped: AbortSignal;
  herStoreOpen?: { yielding?: boolean; waitMs?: number };
  waitNotice: string;
  onNotice: (text: string) => void;
}): Promise<HerStore> {
  const notOpened = (): Error => {
    const error = new Error(
      "She was stopped while she was starting; her records were not opened.",
    );
    error.name = "AbortError";
    return error;
  };
  if (input.stopped.aborted) throw notOpened();
  const options = {
    encryptedStore: input.encryptedStore,
    ...(input.herStoreOpen?.waitMs !== undefined ? { openWaitMs: input.herStoreOpen.waitMs } : {}),
  };
  const store =
    input.herStoreOpen?.yielding === true
      ? await HerStore.open(storeFile(input.dataPath), options, {
          signal: input.stopped,
          onWaiting: () => {
            console.info(`[daemon] ${input.waitNotice}`);
            input.onNotice(input.waitNotice);
          },
        })
      : new HerStore(storeFile(input.dataPath), options);
  if (input.stopped.aborted) {
    store.close();
    throw notOpened();
  }
  return store;
}

/** Collects per-subsystem health status without letting one failing probe break daemon health(). */
export async function collectDaemonSubsystemHealth(
  subsystems: ReadonlyMap<
    string,
    {
      started: boolean;
      lastError?: string | null;
      hooks: { health?: () => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string } };
    }
  >,
): Promise<Record<string, { ok: boolean; detail?: string }>> {
  const subs: Record<string, { ok: boolean; detail?: string }> = {};
  for (const [name, entry] of subsystems.entries()) {
    if (entry.lastError) {
      subs[name] = { ok: false, detail: entry.lastError };
      continue;
    }
    if (entry.hooks.health) {
      try {
        subs[name] = await entry.hooks.health();
      } catch (err) {
        subs[name] = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
    } else {
      subs[name] = { ok: entry.started };
    }
  }
  return subs;
}

/** Schedules the daemon's background memory-dreaming, retention-pruning, and opt-in SDFT timer. */
export function createDreamingAndSdftInterval(input: {
  dreamingEnabled: boolean;
  sdftEnabled: boolean;
  purgeExpiredSetAside: () => void;
  pruneRetention: () => void;
  runDreaming: () => void;
  runOvernightSdft: () => void;
}): NodeJS.Timeout {
  input.purgeExpiredSetAside();
  input.pruneRetention();
  const active = input.dreamingEnabled || input.sdftEnabled;
  const timer = setInterval(
    () => {
      if (!active) {
        input.purgeExpiredSetAside();
        input.pruneRetention();
        return;
      }
      input.pruneRetention();
      if (input.dreamingEnabled) input.runDreaming();
      if (input.sdftEnabled) input.runOvernightSdft();
    },
    active ? 10 * 60_000 : 60 * 60_000,
  );
  timer.unref();
  return timer;
}
