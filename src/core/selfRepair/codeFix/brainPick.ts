/**
 * Which local model writes her code fixes: the biggest downloaded text brain that fits in the
 * graphics memory free right now. Sizes come from `stat`, never from reading or hashing a file.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { CustomBrainListResult } from "../../customBrainModel.ts";
import { BRAIN_MODELS, isDownloadedSync } from "../../models.ts";

export type FixBrainCandidate = { label: string; path: string; sizeBytes: number };

/** Weights need this much more than their file size once loaded. */
export const FIT_OVERHEAD = 1.1;
/** Room for the 16,384-token context on top of the weights. */
export const CONTEXT_RESERVE_BYTES = 1.5 * 1024 ** 3;
/** The share of free VRAM a fix brain may plan to use; the rest is left to the driver and the screen. */
export const FREE_VRAM_SHARE = 0.9;

/** The biggest candidate that fits; the first of equals; null when VRAM is unknown or nothing fits. */
export function pickFixBrain(
  candidates: readonly FixBrainCandidate[],
  freeVramBytes: number | null,
): FixBrainCandidate | null {
  if (freeVramBytes === null) return null;
  let best: FixBrainCandidate | null = null;
  for (const c of candidates) {
    const fits =
      c.sizeBytes * FIT_OVERHEAD + CONTEXT_RESERVE_BYTES <= freeVramBytes * FREE_VRAM_SHARE;
    if (fits && (best === null || c.sizeBytes > best.sizeBytes)) best = c;
  }
  return best;
}

function isProjector(path: string): boolean {
  return path.toLowerCase().includes("mmproj");
}

function fileSize(path: string): number | null {
  try {
    const info = statSync(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

/**
 * Every text brain on disk. Catalog brains: `BRAIN_MODELS[*]` joined to `modelsDirPath`, kept when
 * `isDownloadedSync` says the file is whole, sized by `stat`. Custom brains: `list().models[*]` with
 * `onDisk` and no missing shards, a local GGUF at `entry.localPath`, sized by `entry.sizeBytes`
 * (all shards together) or, when that is 0, by `stat` of the first shard.
 */
export function listFixBrainCandidates(
  modelsDirPath: string,
  customBrains?: { list(): CustomBrainListResult },
): FixBrainCandidate[] {
  const out: FixBrainCandidate[] = [];
  for (const model of Object.values(BRAIN_MODELS)) {
    const path = join(modelsDirPath, model.fileName);
    if (!isDownloadedSync({ label: model.label, path, download: model })) continue;
    const sizeBytes = fileSize(path);
    if (sizeBytes !== null) out.push({ label: model.label, path, sizeBytes });
  }
  for (const item of customBrains?.list().models ?? []) {
    const { entry } = item;
    if (!item.onDisk || item.missingShards.length > 0) continue;
    if (entry.kind !== "huggingface-gguf" && entry.kind !== "local-gguf") continue;
    if (!entry.localPath || isProjector(entry.localPath)) continue;
    const sizeBytes = entry.sizeBytes > 0 ? entry.sizeBytes : fileSize(entry.localPath);
    if (sizeBytes === null || sizeBytes <= 0) continue;
    out.push({ label: entry.label, path: entry.localPath, sizeBytes });
  }
  return out;
}
