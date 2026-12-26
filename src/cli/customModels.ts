import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { brainFileForServer } from "../core/brainFile.ts";
import type { ConfigStore } from "../core/config.ts";
import {
  createConfigStoreCustomBrainAdapter,
  CustomBrainModelManager,
  safeHuggingFaceFetch,
  type DnsLookupFn,
} from "../core/customBrainModel.ts";
import { deleteDraftFile, draftLeftBy, draftUses } from "../core/fasterReplies.ts";
import type { HardwareProfile } from "../core/hardwareTuner.ts";
import { dataDir as defaultDataDir } from "../core/paths.ts";
import { GIB, ResourceGovernor } from "../core/resourceGovernor.ts";
import { hardwareProfileFile } from "../core/transientDirs.ts";
import type { DaemonIpcClient } from "../daemon/ipcServer.ts";
import type { AstraDaemon } from "../daemon/runtime.ts";
import {
  buildHuggingFaceSourceInput,
  classifyEndpointLocality,
  CUSTOM_BRAIN_RPC_METHODS,
  extractQuantizationTag,
  formatByteSize,
  formatHardwareFitLabel,
  isSafeEnvVarName,
  isValidSha256Hex,
  isVramBudgetProfileSetting,
  selectGgufFromHfTree,
  VRAM_BUDGET_PROFILE_SETTINGS,
  type CustomBrainBindEndpointRequest,
  type CustomBrainBindEndpointResponse,
  type CustomBrainBindLocalRequest,
  type CustomBrainBindLocalResponse,
  type CustomBrainImportHfRequest,
  type CustomBrainImportHfResponse,
  type CustomBrainInspectHfRequest,
  type CustomBrainInspectHfResponse,
  type CustomBrainListItemView,
  type CustomBrainListResponse,
  type CustomBrainModelEntryView,
  type CustomBrainRemoveRequest,
  type CustomBrainRemoveResponse,
  type CustomBrainRpcMap,
  type CustomBrainRpcMethod,
  type CustomBrainSetActiveRequest,
  type CustomBrainSetActiveResponse,
  type HardwareRecommendProfileRequest,
  type HardwareRecommendProfileResponse,
} from "../shared/customBrainIpc.ts";

export interface CustomModelsCliStream {
  write(chunk: string): void;
  isTTY?: boolean;
}

export interface CustomModelsCliOverrides {
  /** Injectable hardware profile provider for standalone CLI & deterministic tests. */
  hardwareProfile?: () => HardwareProfile | null;
  /** Injectable `ResourceGovernor` instance for standalone CLI & tests. */
  resourceGovernor?: ResourceGovernor;
  /** Injectable `fetch` for offline loopback/mock Hugging Face tests. */
  fetchImpl?: typeof fetch;
  /** Injectable DNS lookup for offline SSRF/mock Hugging Face tests. */
  dnsLookup?: DnsLookupFn;
  /** Override models directory (defaults to `<dataDir>/models`). */
  modelsDir?: string;
  /** Explicit TTY override for interactive confirmation prompt tests. */
  stdinIsTty?: boolean;
}

export interface CustomModelsCliContext {
  positional: readonly string[];
  flags: Readonly<Record<string, string | boolean>>;
  asJson: boolean;
  standalone: boolean;
  out: CustomModelsCliStream;
  err: CustomModelsCliStream;
  stdin: NodeJS.ReadableStream;
  dataDir?: string;
  overrides?: CustomModelsCliOverrides;
  withClientOrStandalone: <T>(
    onClient: (client: DaemonIpcClient) => Promise<T>,
    onDaemon: (daemon: AstraDaemon) => Promise<T>,
  ) => Promise<{ via: "daemon" | "standalone"; result: T }>;
}

export const CUSTOM_MODELS_SUBCOMMANDS = new Set([
  "custom",
  "import-hf",
  "bind-local",
  "bind-endpoint",
  "vram",
  "recommend",
]);

export function isCustomModelsSubcommand(sub: string | undefined): boolean {
  return sub !== undefined && CUSTOM_MODELS_SUBCOMMANDS.has(sub);
}

export const CUSTOM_MODELS_HELP_LINES: readonly string[] = [
  "  astra models custom list | use <id|off> | remove <id> [--delete-files] [--json]",
  "  astra models import-hf <repoId|url> [--file <gguf>] [--quant <q>] [--sha256 <hex>] [--name <label>] [--revision <rev>] [--activate] [--yes] [--json]",
  "  astra models bind-local <ggufPath> [--name <label>] [--sha256 <hex>] [--activate] [--json]",
  "  astra models bind-endpoint <baseUrl> --model <modelName> [--name <label>] [--api-key-env <var>] [--activate] [--json]",
  "  astra models recommend [--verbose] [--json]   (plain-English local brain recommendation for this computer)",
  "  astra models vram [--set <auto|8gb|12gb|16gb|24gb|32gb|enterprise>] [--ram-cap-mb <mb>] [--verbose] [--json]",
];

// --- Hugging Face Repo Tree GGUF Resolver (SSRF-Hardened) ----------------

const HF_TREE_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const HF_TREE_REV_RE = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * Queries Hugging Face's public repo tree endpoint through `safeHuggingFaceFetch` (strictly
 * HTTPS `huggingface.co`, public DNS IPs only, zero Auth/Cookie headers) to pick a `.gguf`
 * file when a caller supplies `<org>/<repo>` + `--quant` without an explicit `--file`.
 */
export async function resolveHfSourceFromRepoTree(opts: {
  repoId: string;
  revision?: string;
  quant?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  signal?: AbortSignal;
}): Promise<string> {
  const repoId = opts.repoId.trim();
  const revision = (opts.revision?.trim() || "main").trim();
  if (!HF_TREE_REPO_RE.test(repoId)) {
    throw new Error(`Invalid Hugging Face repository "${repoId}".`);
  }
  if (!HF_TREE_REV_RE.test(revision) || revision === "." || revision === ".." || revision.includes("..")) {
    throw new Error(`Invalid Hugging Face revision "${revision}".`);
  }

  const treeUrl = `https://huggingface.co/api/models/${repoId}/tree/${revision}?recursive=1`;
  const fetched = await safeHuggingFaceFetch(treeUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
    dnsLookup: opts.dnsLookup,
  });
  if (!fetched.response.ok) {
    await fetched.response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Failed to list Hugging Face repository "${repoId}"@${revision} (HTTP ${fetched.response.status}). Supply --file <model.gguf> explicitly.`,
    );
  }
  const body = (await fetched.response.json()) as unknown;
  if (!Array.isArray(body)) {
    throw new Error(`Unexpected Hugging Face tree response for "${repoId}".`);
  }
  const paths: string[] = [];
  for (const item of body) {
    if (
      item &&
      typeof item === "object" &&
      "path" in item &&
      typeof (item as { path?: unknown }).path === "string"
    ) {
      const type = (item as { type?: unknown }).type;
      if (type === undefined || type === "file") {
        paths.push((item as { path: string }).path);
      }
    }
  }
  const selected = selectGgufFromHfTree(paths, opts.quant);
  if (!selected) {
    const quantHint = opts.quant ? ` matching quant "${opts.quant}"` : "";
    throw new Error(
      `No .gguf file${quantHint} found in huggingface.co/${repoId}@${revision}. Specify --file <path.gguf> explicitly.`,
    );
  }
  return `hf://${repoId}@${revision}/${selected}`;
}

// --- Local Standalone / In-Process RPC Dispatcher ------------------------

export function parseCachedHardwareProfile(raw: unknown): HardwareProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const unwrapped =
    "profile" in raw &&
    (raw as { profile?: unknown }).profile &&
    typeof (raw as { profile?: unknown }).profile === "object"
      ? ((raw as { profile: unknown }).profile as Partial<HardwareProfile>)
      : (raw as Partial<HardwareProfile>);
  if (
    typeof unwrapped.systemRamBytes !== "number" ||
    typeof unwrapped.totalVramBytes !== "number"
  ) {
    return null;
  }
  return unwrapped as HardwareProfile;
}

function loadCachedHardwareProfile(): HardwareProfile | null {
  try {
    const file = hardwareProfileFile();
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parseCachedHardwareProfile(raw);
  } catch {
    return null;
  }
}

export interface StandaloneCustomBrainDispatcher {
  call<M extends CustomBrainRpcMethod>(
    method: M,
    params: CustomBrainRpcMap[M]["request"],
  ): Promise<CustomBrainRpcMap[M]["response"]>;
}

/** Deletes the helper model of a brain whose files are gone, unless something else still uses it. */
async function removeHelperOf(
  brainPath: string,
  { config, modelsDir }: { config: ConfigStore; modelsDir: string },
): Promise<void> {
  const cfg = config.value;
  const chosen = brainFileForServer({
    choice: cfg.brain,
    modelsDir,
    // "auto" is only ever a brain that is on the disk, and `draftLeftBy` counts all of those.
    hardware: null,
    vramBudget: cfg.hardware.vramBudgetProfile,
    gameRunning: false,
  });
  const helper = draftLeftBy(brainPath, modelsDir, draftUses(cfg, chosen));
  if (!helper) return;
  try {
    await deleteDraftFile(join(modelsDir, helper.fileName));
  } catch (error) {
    console.warn(`[models] kept ${helper.fileName}:`, error instanceof Error ? error.message : error);
  }
}

/**
 * In-process implementation of all 8 custom-brain & ResourceGovernor RPCs backed directly by
 * REAL `CustomBrainModelManager`, `ResourceGovernor`, and `ConfigStore`. Used both by standalone
 * CLI execution and as the reference contract for daemon RPC wiring.
 */
export function createStandaloneCustomBrainDispatcher(opts: {
  config: ConfigStore;
  modelsDir: string;
  hardwareProfile?: () => HardwareProfile | null;
  resourceGovernor?: ResourceGovernor;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
}): StandaloneCustomBrainDispatcher {
  const hwProvider = opts.hardwareProfile ?? loadCachedHardwareProfile;
  const governor =
    opts.resourceGovernor ??
    new ResourceGovernor({
      hardwareProfile: hwProvider,
      vramBudgetProfile: () => opts.config.value.hardware.vramBudgetProfile,
      cpuRamCapMb: () => opts.config.value.hardware.cpuRamCapMb,
    });
  const manager = new CustomBrainModelManager({
    modelsDir: opts.modelsDir,
    config: createConfigStoreCustomBrainAdapter(opts.config),
    hardwareProfile: hwProvider,
    resourceGovernor: governor,
    fetchImpl: opts.fetchImpl,
    dnsLookup: opts.dnsLookup,
  });

  const resolveInspectOrImportSource = async (req: {
    source: string;
    repoId?: string;
    revision?: string;
    file?: string;
    quant?: string;
  }): Promise<string> => {
    const raw = req.source.trim();
    if (raw && (raw.toLowerCase().endsWith(".gguf") || raw.includes(".gguf?"))) {
      return raw;
    }
    const spec = buildHuggingFaceSourceInput({
      sourceOrRepo: raw || req.repoId || "",
      file: req.file,
      quant: req.quant,
      revision: req.revision,
    });
    if (spec.source) return spec.source;
    if (!spec.repoId) {
      throw new Error("Hugging Face repository ID or full GGUF URL is required.");
    }
    return resolveHfSourceFromRepoTree({
      repoId: spec.repoId,
      revision: spec.revision,
      quant: spec.quant,
      fetchImpl: opts.fetchImpl,
      dnsLookup: opts.dnsLookup,
    });
  };

  return {
    async call<M extends CustomBrainRpcMethod>(
      method: M,
      params: CustomBrainRpcMap[M]["request"],
    ): Promise<CustomBrainRpcMap[M]["response"]> {
      switch (method) {
        case CUSTOM_BRAIN_RPC_METHODS.list: {
          return manager.list() as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.inspectHf: {
          const req = params as CustomBrainInspectHfRequest;
          const source = await resolveInspectOrImportSource(req);
          const report = await manager.inspectHf({
            source,
            expectedSha256: req.expectedSha256,
          });
          return report as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.importHf: {
          const req = params as CustomBrainImportHfRequest;
          if (req.userConsented !== true) {
            throw new Error(
              "Explicit user consent is required before downloading a custom Hugging Face model (inspectHf first, then pass userConsented: true).",
            );
          }
          const source = await resolveInspectOrImportSource(req);
          const entry = await manager.importHf({
            source,
            userConsented: true,
            id: req.id,
            label: req.label,
            expectedSha256: req.expectedSha256,
            expectedShardSha256s: req.expectedShardSha256s,
            verifyLfsEtag: req.verifyLfsEtag,
            activate: req.activate,
            cleanupPartialOnAbort: req.cleanupPartialOnAbort,
            notes: req.notes,
          });
          return { entry } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.remove: {
          const req = params as CustomBrainRemoveRequest;
          const { models } = opts.config.value.customBrain;
          const brainPath = models.find((model) => model.id === req.id)?.localPath;
          const res = await manager.remove(req.id, { deleteFiles: req.deleteFiles });
          if (res.deletedFiles && brainPath) await removeHelperOf(brainPath, opts);
          return res as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.bindLocal: {
          const req = params as CustomBrainBindLocalRequest;
          const entry = await manager.bindLocalGguf({
            filePath: req.filePath,
            id: req.id,
            label: req.label,
            expectedSha256: req.expectedSha256,
            activate: req.activate,
            notes: req.notes,
          });
          return { entry } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.bindEndpoint: {
          const req = params as CustomBrainBindEndpointRequest;
          let notes = req.notes?.trim() || "";
          if (req.apiKeyEnv !== undefined && req.apiKeyEnv.trim() !== "") {
            const envVar = req.apiKeyEnv.trim();
            if (!isSafeEnvVarName(envVar)) {
              throw new Error(
                `Invalid --api-key-env "${envVar}": must be an environment variable name (A-Z, 0-9, _), never a raw secret key.`,
              );
            }
            const tag = `API key env: ${envVar}`;
            notes = notes ? `${notes} | ${tag}` : tag;
          }
          const entry = await manager.bindEnterpriseEndpoint({
            baseUrl: req.baseUrl,
            modelId: req.modelId,
            id: req.id,
            label: req.label,
            recommendedMinVramGb: req.recommendedMinVramGb,
            activate: req.activate,
            ...(notes ? { notes } : {}),
          });
          const locality = classifyEndpointLocality(entry.baseUrl ?? req.baseUrl);
          return { entry, locality } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.setActive: {
          const req = params as CustomBrainSetActiveRequest;
          const entry = await manager.setActive(req.id);
          return {
            activeCustomBrainId: entry?.id ?? null,
            entry,
          } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.recommendProfile: {
          const req = (params ?? {}) as HardwareRecommendProfileRequest;
          if (req.apply === true) {
            const nextProfile =
              req.vramBudgetProfile ?? opts.config.value.hardware.vramBudgetProfile;
            const nextCpuCap =
              req.cpuRamCapMb !== undefined
                ? req.cpuRamCapMb
                : opts.config.value.hardware.cpuRamCapMb;
            await opts.config.update({
              hardware: {
                vramBudgetProfile: nextProfile,
                cpuRamCapMb: nextCpuCap,
              },
            });
            governor.setVramBudgetProfile(nextProfile);
          }
          const configuredProfile = opts.config.value.hardware.vramBudgetProfile;
          const configuredCpuRamCapMb = opts.config.value.hardware.cpuRamCapMb;
          const recommendation = governor.recommendProfile(req.vramBudgetProfile);
          const snapshot = governor.getSnapshot();
          return {
            configuredProfile,
            configuredCpuRamCapMb,
            recommendation,
            snapshot,
          } as CustomBrainRpcMap[M]["response"];
        }
        default: {
          const exhaustive: never = method;
          throw new Error(`Unsupported custom brain RPC method: ${String(exhaustive)}`);
        }
      }
    },
  };
}

// --- Formatting Helpers --------------------------------------------------

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string,
): string | undefined {
  const val = flags[name];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function formatShaStatus(entry: CustomBrainModelEntryView): string {
  if (entry.kind === "enterprise-openai") return "n/a (remote endpoint)";
  const shortHex = entry.sha256 ? ` (${entry.sha256.slice(0, 12)}…)` : "";
  if (entry.userVerifiedSha256) return `SHA-256 verified${shortHex}`;
  if (entry.sha256) return `SHA-256 recorded${shortHex}`;
  return "unverified";
}

function formatCustomModelLine(item: CustomBrainListItemView): string {
  const { entry } = item;
  const activeTag = item.active ? "* [ACTIVE]" : " ";
  const shards =
    entry.kind === "enterprise-openai"
      ? "endpoint"
      : entry.shardCount > 1
        ? `${entry.shardCount} shards`
        : "1 file";
  const size = entry.kind === "enterprise-openai" ? "remote" : formatByteSize(entry.sizeBytes);
  const sha = formatShaStatus(entry);
  const details: string[] = [entry.kind, shards, size, sha];
  if (entry.kind === "enterprise-openai" && entry.baseUrl) {
    const loc = classifyEndpointLocality(entry.baseUrl);
    details.push(`url=${entry.baseUrl}`, `model=${entry.modelId ?? ""}`, loc.label);
  } else if (!item.onDisk) {
    details.push(
      item.missingShards.length > 0
        ? `MISSING: ${item.missingShards.join(", ")}`
        : "MISSING ON DISK",
    );
  } else {
    details.push("on disk");
  }
  const quant = entry.fileName ? extractQuantizationTag(entry.fileName) : null;
  if (quant) details.push(`quant=${quant}`);
  return `${activeTag} ${entry.id} — ${entry.label}\n    ${details.join(" | ")}`;
}

function formatPreflightReport(
  report: CustomBrainInspectHfResponse,
  requestedQuant?: string,
): string {
  const quant = extractQuantizationTag(report.source.primaryFileName) ?? requestedQuant ?? "unknown";
  const lines: string[] = [
    `Hugging Face GGUF Preflight (NO files downloaded yet):`,
    `  Repository:   huggingface.co/${report.source.repoId} (rev: ${report.source.revision})`,
    `  Primary file: ${report.source.primaryRepoPath}`,
    `  Quantization: ${quant}`,
    `  Split GGUF:   ${
      report.source.split.isSplit
        ? `yes — ${report.shardCount} shards (${report.source.primaryFileName} .. ${report.source.shards[report.source.shards.length - 1]?.fileName ?? ""})`
        : "no (single file)"
    }`,
    `  Total size:   ${formatByteSize(report.totalSizeBytes)} (disk free: ${formatByteSize(report.disk.availableBytes)}, ${report.disk.enough ? "OK" : "INSUFFICIENT"})`,
    `  SHA-256 pins: ${report.hasExpectedDigests ? "available (HF LFS or user-supplied)" : "none provided (will record computed SHA-256)"}`,
    `  VRAM fit:     ${formatHardwareFitLabel(report.hardwareFit.status)}`,
    `                detected tier=${report.hardwareFit.detectedTier}${report.hardwareFit.detectedTier === "16gb" ? " (primary target)" : ""} | est. VRAM=${report.hardwareFit.estimatedVramGb.toFixed(2)} GiB | GPU VRAM=${report.hardwareFit.availableVramGb.toFixed(2)} GiB | RAM=${report.hardwareFit.systemRamGb.toFixed(1)} GiB | min recommended=${report.hardwareFit.recommendedMinVramGb} GiB`,
  ];
  if (report.shards.length > 1) {
    lines.push(`  Shards:`);
    for (const shard of report.shards) {
      const digest = shard.lfsSha256 ? `lfs:${shard.lfsSha256.slice(0, 12)}…` : "no-lfs-pin";
      lines.push(
        `    [${shard.shardIndex}/${shard.shardCount}] ${shard.fileName} (${formatByteSize(shard.sizeBytes)}, ${digest})`,
      );
    }
  }
  if (report.warnings.length > 0) {
    lines.push(`  Warnings:`);
    for (const warn of report.warnings) {
      lines.push(`    ! ${warn}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const PLAIN_TIER_HEADLINES: Record<string, string> = {
  small: "Small — fast, lightweight local responses",
  standard: "Standard — balanced speed and everyday capability",
  large: "Large — high-accuracy reasoning and longer memory",
  xl: "Workstation — maximum local reasoning capacity",
};

function formatVramProfileOutput(
  data: HardwareRecommendProfileResponse,
  options?: { verbose?: boolean },
): string {
  const { recommendation: rec, snapshot: snap } = data;
  const primaryMark = rec.profile.primaryTarget ? " [PRIMARY TARGET]" : "";
  const headline = PLAIN_TIER_HEADLINES[rec.recommendedBrainTier] ?? rec.recommendedBrainTier;
  const lines: string[] = [
    `Recommended brain: ${headline} (${rec.recommendedBrainPresetId})`,
    `  Memory profile:     ${data.configuredProfile} (resolved tier: ${rec.tier}${primaryMark}, source: ${rec.source})`,
    `  GPU memory:         total ${(snap.totalVramBytes / GIB).toFixed(2)} GiB | free ${(rec.freeVramBytes / GIB).toFixed(2)} GiB | allocated ${(snap.allocatedVramBytes / GIB).toFixed(2)} GiB`,
    `  System RAM:         total ${(snap.systemRamBytes / GIB).toFixed(2)} GiB | RSS cap ${(snap.cpuRamCapBytes / GIB).toFixed(2)} GiB | current RSS ${(snap.currentRssBytes / GIB).toFixed(2)} GiB`,
    `  Details:            tier=${rec.recommendedBrainTier}, context=${rec.profile.recommendedContextSize.toLocaleString()} tokens, memory=${rec.profile.recommendedLeanKv ? "lean" : "standard"}, vision=${rec.recommendedVisionModelId} (GPU if >= ${rec.profile.visionMinFreeGpuVramGb.toFixed(1)} GiB free, else CPU), voice=${rec.allowGpuTts ? `GPU allowed (${rec.profile.gpuTtsHeadroomGb.toFixed(1)} GiB headroom)` : "CPU-only"}`,
  ];
  if (options?.verbose) {
    lines.push(
      `  Technical profile:  ${rec.profile.label}`,
      `  Budget summary:     ${rec.profile.summary}`,
      `  KV / runtime:       Q8_0 lean KV=${rec.profile.recommendedLeanKv ? "on" : "off"} | stage yield=${snap.stageYieldMode} (recommended=${rec.stageYieldRecommended ? "yes" : "no"}) | slots=${snap.slots.length} | ONNX sessions=${snap.onnxSessions.length}`,
    );
  }
  if (rec.warnings.length > 0) {
    lines.push(`  Warnings:`);
    for (const w of rec.warnings) {
      lines.push(`    ! ${w}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function isInteractiveTty(
  stdin: NodeJS.ReadableStream,
  out: CustomModelsCliStream,
  override?: boolean,
): boolean {
  if (override !== undefined) return override;
  const inTty = (stdin as { isTTY?: boolean }).isTTY === true;
  return inTty && out.isTTY === true;
}

async function promptDownloadConfirmation(
  stdin: NodeJS.ReadableStream,
  out: CustomModelsCliStream,
  question: string,
): Promise<boolean> {
  const promptOut = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      out.write(chunk.toString());
      done();
    },
  });
  const rl = createInterface({ input: stdin, output: promptOut });
  try {
    const answer = await rl.question(question);
    const norm = answer.trim().toLowerCase();
    return norm === "y" || norm === "yes";
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

// --- Command Entrypoint --------------------------------------------------

export async function runCustomModelsCommand(ctx: CustomModelsCliContext): Promise<number> {
  const { positional, flags, asJson, out, err, stdin, overrides } = ctx;
  const sub = positional[1];

  const standaloneFor = (daemon: AstraDaemon): StandaloneCustomBrainDispatcher =>
    createStandaloneCustomBrainDispatcher({
      config: daemon.getConfigStore(),
      modelsDir: overrides?.modelsDir ?? join(ctx.dataDir ?? defaultDataDir(), "models"),
      hardwareProfile: overrides?.hardwareProfile,
      resourceGovernor: overrides?.resourceGovernor,
      fetchImpl: overrides?.fetchImpl,
      dnsLookup: overrides?.dnsLookup,
    });

  // 1. `astra models recommend|vram [--set <profile>] [--ram-cap-mb <mb>] [--verbose] [--json]`
  if (sub === "vram" || sub === "recommend") {
    const verbose = flags["verbose"] === true;
    const setRaw = stringFlag(flags, "set") ?? stringFlag(flags, "profile");
    let vramBudgetProfile: HardwareRecommendProfileRequest["vramBudgetProfile"];
    if (setRaw !== undefined) {
      if (!isVramBudgetProfileSetting(setRaw)) {
        throw new Error(
          `Invalid VRAM profile "${setRaw}" (expected one of: ${VRAM_BUDGET_PROFILE_SETTINGS.join(", ")}).`,
        );
      }
      vramBudgetProfile = setRaw;
    }
    const ramCapRaw = stringFlag(flags, "ram-cap-mb");
    let cpuRamCapMb: number | undefined;
    if (ramCapRaw !== undefined) {
      const parsed = Number(ramCapRaw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 262_144) {
        throw new Error(`Invalid --ram-cap-mb "${ramCapRaw}" (expected integer 0..262144).`);
      }
      cpuRamCapMb = parsed;
    }
    const req: HardwareRecommendProfileRequest = {
      ...(vramBudgetProfile !== undefined ? { vramBudgetProfile } : {}),
      ...(cpuRamCapMb !== undefined ? { cpuRamCapMb } : {}),
      apply: vramBudgetProfile !== undefined || cpuRamCapMb !== undefined,
    };

    const { via, result } = await ctx.withClientOrStandalone(
      (c) =>
        c.call(
          CUSTOM_BRAIN_RPC_METHODS.recommendProfile,
          req as unknown as Record<string, unknown>,
        ) as Promise<HardwareRecommendProfileResponse>,
      (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.recommendProfile, req),
    );
    if (asJson) {
      out.write(`${JSON.stringify({ via, ...result }, null, 2)}\n`);
    } else {
      out.write(formatVramProfileOutput(result, { verbose }));
    }
    return 0;
  }

  // 2. `astra models custom <list | use <id|off> | remove <id>>`
  if (sub === "custom") {
    const action = positional[2] ?? "list";

    if (action === "list") {
      const { via, result } = await ctx.withClientOrStandalone(
        async (c) => {
          const [custom, vram] = await Promise.all([
            c.call(CUSTOM_BRAIN_RPC_METHODS.list) as Promise<CustomBrainListResponse>,
            c.call(CUSTOM_BRAIN_RPC_METHODS.recommendProfile, {}) as Promise<HardwareRecommendProfileResponse>,
          ]);
          return { custom, vram };
        },
        async (d) => {
          const disp = standaloneFor(d);
          const custom = await disp.call(CUSTOM_BRAIN_RPC_METHODS.list, {});
          const vram = await disp.call(CUSTOM_BRAIN_RPC_METHODS.recommendProfile, {});
          return { custom, vram };
        },
      );

      if (asJson) {
        out.write(`${JSON.stringify({ via, ...result.custom, vram: result.vram }, null, 2)}\n`);
      } else {
        out.write(
          `Custom brain models (${result.custom.models.length} registered, active: ${result.custom.activeCustomBrainId ?? "none"}):\n`,
        );
        if (result.custom.models.length === 0) {
          out.write(
            `  (none — use "astra models import-hf <repoId>", "bind-local <gguf>", or "bind-endpoint <url> --model <name>")\n`,
          );
        } else {
          for (const item of result.custom.models) {
            out.write(`${formatCustomModelLine(item)}\n`);
          }
        }
        const rec = result.vram.recommendation;
        out.write(
          `\nRecommended VRAM tier: ${rec.tier}${rec.profile.primaryTarget ? " (Primary Target)" : ""} — ${rec.profile.label}\n` +
            `  CPU RAM cap: ${(rec.cpuRamCapBytes / GIB).toFixed(1)} GiB | Brain preset: ${rec.recommendedBrainPresetId} | Vision: ${rec.recommendedVisionModelId} | GPU TTS: ${rec.allowGpuTts ? "allowed" : "CPU-only"}\n`,
        );
      }
      return 0;
    }

    if (action === "use") {
      const target = positional[3]?.trim() ?? "";
      if (!target) {
        throw new Error("Usage: astra models custom use <id|off>");
      }
      const id =
        target.toLowerCase() === "off" ||
        target.toLowerCase() === "none" ||
        target.toLowerCase() === "default"
          ? null
          : target;
      const req: CustomBrainSetActiveRequest = { id };
      const { via, result } = await ctx.withClientOrStandalone(
        (c) =>
          c.call(
            CUSTOM_BRAIN_RPC_METHODS.setActive,
            req as unknown as Record<string, unknown>,
          ) as Promise<CustomBrainSetActiveResponse>,
        (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.setActive, req),
      );
      if (asJson) {
        out.write(`${JSON.stringify({ via, ...result }, null, 2)}\n`);
      } else if (result.entry) {
        out.write(`Active custom brain set to "${result.entry.id}" (${result.entry.label}).\n`);
      } else {
        out.write(`Custom brain deactivated; reverted to standard brain selection.\n`);
      }
      return 0;
    }

    if (action === "remove") {
      const id = positional[3]?.trim() ?? "";
      if (!id) {
        throw new Error("Usage: astra models custom remove <id> [--delete-files]");
      }
      const deleteFiles = flags["delete-files"] === true;
      const req: CustomBrainRemoveRequest = { id, deleteFiles };
      const { via, result } = await ctx.withClientOrStandalone(
        (c) =>
          c.call(
            CUSTOM_BRAIN_RPC_METHODS.remove,
            req as unknown as Record<string, unknown>,
          ) as Promise<CustomBrainRemoveResponse>,
        (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.remove, req),
      );
      if (asJson) {
        out.write(`${JSON.stringify({ via, id, ...result }, null, 2)}\n`);
      } else if (!result.removed) {
        out.write(`Custom brain "${id}" was not registered.\n`);
      } else {
        out.write(
          `Removed custom brain "${id}"${result.deletedFiles ? " and deleted its managed model files" : ""}.\n`,
        );
      }
      return 0;
    }

    throw new Error(
      `Unknown "models custom" subcommand: ${action}. Expected: list, use <id|off>, or remove <id>.`,
    );
  }

  // 3. `astra models import-hf <repoId> [--file <gguf>] [--quant <q>] [--sha256 <hex>] [--name <label>] [--yes]`
  if (sub === "import-hf") {
    const repoOrUrl = positional[2]?.trim() ?? "";
    if (!repoOrUrl) {
      throw new Error(
        "Usage: astra models import-hf <repoId|url> [--file <gguf>] [--quant <q>] [--sha256 <hex>] [--name <label>] [--revision <rev>] [--activate] [--yes]",
      );
    }
    const file = stringFlag(flags, "file");
    const quant = stringFlag(flags, "quant");
    const revision = stringFlag(flags, "revision");
    const expectedSha256 = stringFlag(flags, "sha256");
    const label = stringFlag(flags, "name") ?? stringFlag(flags, "label");
    const id = stringFlag(flags, "id");
    const activate = flags["activate"] === true;
    const yesFlag = flags["yes"] === true;

    if (expectedSha256 !== undefined && !isValidSha256Hex(expectedSha256)) {
      throw new Error("Invalid --sha256: must be a 64-character hexadecimal SHA-256 digest.");
    }

    const spec = buildHuggingFaceSourceInput({
      sourceOrRepo: repoOrUrl,
      file,
      quant,
      revision,
    });
    const inspectReq: CustomBrainInspectHfRequest = {
      source: spec.source ?? repoOrUrl,
      ...(spec.repoId ? { repoId: spec.repoId } : {}),
      ...(spec.revision ? { revision: spec.revision } : {}),
      ...(spec.file ? { file: spec.file } : {}),
      ...(spec.quant ? { quant: spec.quant } : {}),
      ...(expectedSha256 ? { expectedSha256 } : {}),
    };

    // Always run preflight FIRST — zero model weight bytes are downloaded here!
    const { via, result: preflight } = await ctx.withClientOrStandalone(
      (c) =>
        c.call(
          CUSTOM_BRAIN_RPC_METHODS.inspectHf,
          inspectReq as unknown as Record<string, unknown>,
        ) as Promise<CustomBrainInspectHfResponse>,
      (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.inspectHf, inspectReq),
    );

    if (!asJson) {
      out.write(formatPreflightReport(preflight, quant));
    }

    // Consent gate: refuse download unless --yes was passed OR user explicitly confirms in a TTY.
    let consented = yesFlag;
    if (!consented && !asJson && isInteractiveTty(stdin, out, overrides?.stdinIsTty)) {
      consented = await promptDownloadConfirmation(
        stdin,
        out,
        `Download ${formatByteSize(preflight.totalSizeBytes)} (${preflight.shardCount} file${preflight.shardCount === 1 ? "" : "s"}) from huggingface.co/${preflight.source.repoId}? [y/N] `,
      );
    }

    if (!consented) {
      const reason =
        "Explicit consent required before downloading model weights. Re-run with --yes after reviewing the preflight summary.";
      if (asJson) {
        out.write(
          `${JSON.stringify({ via, preflight, imported: null, refused: true, reason }, null, 2)}\n`,
        );
      } else {
        err.write(`Download not started: ${reason}\n`);
      }
      return 1;
    }

    const importReq: CustomBrainImportHfRequest = {
      source: preflight.source.primaryUrl,
      userConsented: true,
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(expectedSha256 ? { expectedSha256 } : {}),
      ...(activate ? { activate: true } : {}),
    };

    const { result: imported } = await ctx.withClientOrStandalone(
      (c) =>
        c.call(
          CUSTOM_BRAIN_RPC_METHODS.importHf,
          importReq as unknown as Record<string, unknown>,
        ) as Promise<CustomBrainImportHfResponse>,
      (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.importHf, importReq),
    );

    if (asJson) {
      out.write(
        `${JSON.stringify({ via, preflight, imported: imported.entry, refused: false }, null, 2)}\n`,
      );
    } else {
      const e = imported.entry;
      out.write(
        `Imported custom brain "${e.id}" (${e.label}): ${e.shardCount} file${e.shardCount === 1 ? "" : "s"}, ${formatByteSize(e.sizeBytes)}, ${formatShaStatus(e)}.\n` +
          `  Path: ${e.localPath ?? "(managed)"}\n` +
          (activate
            ? `  Status: Active custom brain.\n`
            : `  Run "astra models custom use ${e.id}" to activate it.\n`),
      );
    }
    return 0;
  }

  // 4. `astra models bind-local <ggufPath> [--name <label>] [--sha256 <hex>] [--activate]`
  if (sub === "bind-local") {
    const rawPath = positional[2]?.trim() ?? "";
    if (!rawPath) {
      throw new Error("Usage: astra models bind-local <ggufPath> [--name <label>] [--sha256 <hex>]");
    }
    const label = stringFlag(flags, "name") ?? stringFlag(flags, "label");
    const id = stringFlag(flags, "id");
    const expectedSha256 = stringFlag(flags, "sha256");
    const activate = flags["activate"] === true;
    if (expectedSha256 !== undefined && !isValidSha256Hex(expectedSha256)) {
      throw new Error("Invalid --sha256: must be a 64-character hexadecimal SHA-256 digest.");
    }
    const req: CustomBrainBindLocalRequest = {
      filePath: resolve(rawPath),
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(expectedSha256 ? { expectedSha256 } : {}),
      ...(activate ? { activate: true } : {}),
    };
    const { via, result } = await ctx.withClientOrStandalone(
      (c) =>
        c.call(
          CUSTOM_BRAIN_RPC_METHODS.bindLocal,
          req as unknown as Record<string, unknown>,
        ) as Promise<CustomBrainBindLocalResponse>,
      (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.bindLocal, req),
    );
    if (asJson) {
      out.write(`${JSON.stringify({ via, entry: result.entry }, null, 2)}\n`);
    } else {
      const e = result.entry;
      out.write(
        `Bound local GGUF "${e.id}" (${e.label}): ${e.shardCount} file${e.shardCount === 1 ? "" : "s"}, ${formatByteSize(e.sizeBytes)}, ${formatShaStatus(e)}.\n` +
          `  Path: ${e.localPath ?? req.filePath}\n`,
      );
    }
    return 0;
  }

  // 5. `astra models bind-endpoint <baseUrl> --model <modelName> [--name <label>] [--api-key-env <var>]`
  if (sub === "bind-endpoint") {
    const baseUrl = positional[2]?.trim() ?? "";
    const modelId = stringFlag(flags, "model") ?? "";
    if (!baseUrl || !modelId) {
      throw new Error(
        "Usage: astra models bind-endpoint <baseUrl> --model <modelName> [--name <label>] [--api-key-env <var>]",
      );
    }
    const label = stringFlag(flags, "name") ?? stringFlag(flags, "label");
    const id = stringFlag(flags, "id");
    const apiKeyEnv = stringFlag(flags, "api-key-env");
    const activate = flags["activate"] === true;
    if (apiKeyEnv !== undefined && !isSafeEnvVarName(apiKeyEnv)) {
      throw new Error(
        `Invalid --api-key-env "${apiKeyEnv}": pass an environment variable name (e.g. VLLM_API_KEY), never a secret value.`,
      );
    }

    const req: CustomBrainBindEndpointRequest = {
      baseUrl,
      modelId,
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(activate ? { activate: true } : {}),
    };
    const { via, result } = await ctx.withClientOrStandalone(
      (c) =>
        c.call(
          CUSTOM_BRAIN_RPC_METHODS.bindEndpoint,
          req as unknown as Record<string, unknown>,
        ) as Promise<CustomBrainBindEndpointResponse>,
      (d) => standaloneFor(d).call(CUSTOM_BRAIN_RPC_METHODS.bindEndpoint, req),
    );
    const locality = result.locality ?? classifyEndpointLocality(result.entry.baseUrl ?? baseUrl);
    if (asJson) {
      out.write(
        `${JSON.stringify({ via, entry: result.entry, locality, apiKeyEnv: apiKeyEnv ?? null }, null, 2)}\n`,
      );
    } else {
      const e = result.entry;
      out.write(
        `Bound enterprise endpoint "${e.id}" (${e.label}): ${e.baseUrl ?? baseUrl} [model=${e.modelId ?? modelId}]\n` +
          `  Locality: ${locality.label} — ${locality.notice}\n` +
          (apiKeyEnv
            ? `  Auth:     env var ${apiKeyEnv} (secret value is never stored in config or echoed)\n`
            : `  Auth:     none configured\n`),
      );
    }
    return 0;
  }

  throw new Error(`Unknown models subcommand: ${String(sub)}`);
}
