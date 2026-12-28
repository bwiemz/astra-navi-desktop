import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
  BRAIN_MODELS,
  MODELS_GIB,
  MOE_WORKSTATION_MODELS,
  SPECULATIVE_DRAFT_VRAM_RESERVE_GB,
  VISION_SIDECAR_MODELS,
} from "./catalogData.ts";
import type {
  BrainModel,
  CatalogDownloadAsset,
  PinnedSpeculativeDraftAsset,
  ResolvedSpeculativeDraftMatch,
  RollingModelEntry,
  SpeculativeDraftSpecType,
} from "./types.ts";

/** How a launch would run a draft, as far as it decides what the draft takes on the card. */
export interface SpeculativeDraftLaunchShape {
  /** `--spec-draft-n-ubatch` of the launch, or null when the draft inherits the main `-ub`. */
  readonly draftUbatchSize: number | null;
  readonly parallelSlots: number;
}

/**
 * What a pinned draft adds to the card, in GiB. The smaller measured value counts only for a
 * launch shaped like the measured one (micro-batch of 128 at most, two slots at most).
 */
export function speculativeDraftVramGb(
  asset: Pick<PinnedSpeculativeDraftAsset, "vramGb" | "smallUbatchVramGb">,
  launch: SpeculativeDraftLaunchShape | null | undefined,
): number {
  if (!launch || launch.draftUbatchSize === null) return asset.vramGb;
  const measuredShape = launch.draftUbatchSize <= 128 && launch.parallelSlots <= 2;
  return measuredShape ? (asset.smallUbatchVramGb ?? asset.vramGb) : asset.vramGb;
}

/**
 * Resolves the highest-priority compatible pinned lossless draft model (`dFlash` / `dFlash2` /
 * standalone `MTP` / same-family `Qwen3.5-0.8B`) for `targetModel`, checking on-disk availability
 * in `modelsDir` and enforcing strict VRAM headroom guards (`<= 8 GB` cards never load GPU drafts).
 */
export function resolveSpeculativeDraftForModelImpl(
  targetModel:
    | string
    | Partial<Pick<BrainModel, "id" | "fileName" | "label" | "vramGb" | "totalParamsB">>
    | null
    | undefined,
  modelsDir: string,
  freeVramBytes: number | null,
  draftAssets: readonly PinnedSpeculativeDraftAsset[],
  catalog: readonly RollingModelEntry[],
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
  options?: {
    totalVramBytes?: number | null;
    requireOnDisk?: boolean;
    allowedSpecTypes?: readonly SpeculativeDraftSpecType[];
    fileExists?: (path: string) => boolean;
    /** How the launch would run a given draft; without it a draft counts at its larger size. */
    launchShape?: (asset: PinnedSpeculativeDraftAsset) => SpeculativeDraftLaunchShape;
  },
): ResolvedSpeculativeDraftMatch | null {
  if (!targetModel) return null;
  const exists = options?.fileExists ?? existsSync;
  const requireOnDisk = options?.requireOnDisk !== false;
  const allowedSet = options?.allowedSpecTypes ? new Set(options.allowedSpecTypes) : null;

  let presetId = "";
  let fileName: string;
  let label: string;
  let targetVramGb = 0;

  if (typeof targetModel === "string") {
    const hit = findCatalogEntry(targetModel) ?? findCatalogEntry(basename(targetModel));
    if (hit) {
      presetId = hit.presetId;
      fileName = hit.model.fileName;
      label = hit.model.label;
      targetVramGb = hit.model.vramGb;
    } else {
      fileName = basename(targetModel);
      label = targetModel;
    }
  } else {
    fileName = targetModel.fileName ? basename(targetModel.fileName) : "";
    label = targetModel.label ?? "";
    targetVramGb = targetModel.vramGb ?? 0;
    const hit =
      (fileName ? findCatalogEntry(fileName) : null) ??
      (fileName
        ? catalog.find((e) => e.model.fileName.toLowerCase() === fileName.toLowerCase()) ?? null
        : null);
    if (hit) {
      presetId = hit.presetId;
      if (!targetVramGb) targetVramGb = hit.model.vramGb;
    }
  }

  const haystack = `${presetId} ${fileName} ${label}`.trim();
  if (!haystack) return null;

  const totalVramGb =
    typeof options?.totalVramBytes === "number" &&
    Number.isFinite(options.totalVramBytes) &&
    options.totalVramBytes > 0
      ? options.totalVramBytes / MODELS_GIB
      : null;

  // Hard VRAM guard: <= 8 GB cards (<= 8.5 GiB) must NEVER load a GPU draft model (fall back to zero-VRAM ngram-mod).
  const tightEightGbCard = totalVramGb !== null && totalVramGb <= 8.5;

  const matching = draftAssets
    .filter((asset) => {
      if (allowedSet && !allowedSet.has(asset.specType)) return false;
      // Never pair a model with itself as its own draft!
      if (fileName && asset.fileName.toLowerCase() === fileName.toLowerCase()) return false;
      if (presetId && asset.targetPresetIds.includes(presetId)) return true;
      return asset.targetFilePatterns.some((re) => re.test(haystack));
    })
    .sort((a, b) => b.priority - a.priority || a.vramGb - b.vramGb);

  let bestUnavailable: ResolvedSpeculativeDraftMatch | null = null;

  for (const asset of matching) {
    const draftPath = join(modelsDir, asset.fileName);
    const onDisk = Boolean(modelsDir) && exists(draftPath);
    const draftVramGb = speculativeDraftVramGb(asset, options?.launchShape?.(asset));
    const requiredFreeVramBytes = Math.round(
      (draftVramGb + SPECULATIVE_DRAFT_VRAM_RESERVE_GB) * MODELS_GIB,
    );
    const meetsTotalFloor =
      !tightEightGbCard &&
      (totalVramGb === null || totalVramGb >= asset.minTotalVramGb - 0.5) &&
      (freeVramBytes !== null ||
        totalVramGb === null ||
        targetVramGb <= 0 ||
        totalVramGb >= targetVramGb + draftVramGb + 1.0);
    const meetsFreeBudget =
      freeVramBytes === null
        ? !tightEightGbCard && meetsTotalFloor
        : Number.isFinite(freeVramBytes) && freeVramBytes >= requiredFreeVramBytes;
    const fitsVram = meetsTotalFloor && meetsFreeBudget;

    const match: ResolvedSpeculativeDraftMatch = {
      asset,
      draftPath,
      onDisk,
      fitsVram,
      draftVramBytes: Math.round(draftVramGb * MODELS_GIB),
      requiredFreeVramBytes,
      specType: asset.specType,
      recommendedDraftMax: asset.recommendedDraftMax,
      ...(asset.recommendedDraftPMin !== undefined
        ? { recommendedDraftPMin: asset.recommendedDraftPMin }
        : {}),
      expectedSha256: asset.sha256,
      reason: !fitsVram
        ? tightEightGbCard
          ? `Blocked GPU draft "${asset.id}": <= 8 GB VRAM card uses zero-VRAM ngram-mod fallback.`
          : `Insufficient free VRAM for "${asset.id}" (needs ${(requiredFreeVramBytes / MODELS_GIB).toFixed(2)} GiB free including ${SPECULATIVE_DRAFT_VRAM_RESERVE_GB.toFixed(1)} GiB reserve).`
        : onDisk
          ? `Matched verified on-disk ${asset.specType} draft "${asset.fileName}" (+${draftVramGb.toFixed(2)} GiB VRAM).`
          : `Compatible ${asset.specType} draft "${asset.fileName}" not downloaded in modelsDir.`,
    };

    if (onDisk && fitsVram) {
      return match;
    }
    if (!bestUnavailable) {
      bestUnavailable = match;
    }
  }

  return requireOnDisk ? null : bestUnavailable;
}

/** Enumerates every unique downloadable GGUF & mmproj asset declared in the model catalog. */
export function listCatalogDownloadAssetsImpl(
  catalog: readonly RollingModelEntry[],
  draftAssets: readonly PinnedSpeculativeDraftAsset[],
): CatalogDownloadAsset[] {
  const byUrl = new Map<string, CatalogDownloadAsset>();
  const add = (
    label: string,
    fileName: string,
    url: string,
    sizeBytes: number,
    sha256: string,
  ): void => {
    if (!byUrl.has(url)) {
      byUrl.set(url, { label, fileName, url, sizeBytes, sha256 });
    }
  };
  for (const model of [
    ...Object.values(BRAIN_MODELS),
    ...Object.values(MOE_WORKSTATION_MODELS),
    ...catalog.map((entry) => entry.model),
  ]) {
    add(model.label, model.fileName, model.url, model.sizeBytes, model.sha256);
    if (model.mmproj) {
      const { fileName, url, sizeBytes, sha256 } = model.mmproj;
      add(`${model.label} mmproj`, fileName, url, sizeBytes, sha256);
    }
  }
  for (const vis of Object.values(VISION_SIDECAR_MODELS)) {
    add(vis.label, vis.modelFileName, vis.modelUrl, vis.modelSizeBytes, vis.modelSha256);
    const { fileName, url, sizeBytes, sha256 } = vis.mmproj;
    add(`${vis.label} mmproj`, fileName, url, sizeBytes, sha256);
  }
  for (const draft of draftAssets) {
    add(draft.label, draft.fileName, draft.url, draft.sizeBytes, draft.sha256);
  }
  return [...byUrl.values()];
}
