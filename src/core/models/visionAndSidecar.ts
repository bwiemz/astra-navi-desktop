import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { BRAIN_MODELS, VISION_SIDECAR_MODELS } from "./catalogData.ts";
import type {
  BrainChoice,
  BrainModel,
  CustomBrainLookupEntry,
  DedicatedVisionModel,
  GroundingSidecarTierId,
  GroundingSidecarTierSpec,
  ResolvedGroundingSidecarPair,
  ResolvedModel,
  ResolvedVisionMmproj,
  ResolvedVisionSidecarPair,
  RollingModelEntry,
} from "./types.ts";

/**
 * "auto" picks the tier that runs comfortably beside the OS compositor, 3D WebGL stage,
 * and dedicated vision sidecar without hitting VRAM OOM cliffs or unprompted 22 GB downloads:
 * - < 10 GiB (including 8 GB GPUs): `small` (4B Q4_K_M, ~3.8 GiB — fixes the 9B 8.1+ GiB OOM cliff)
 * - 10–21.9 GiB (12 GB and 16 GB primary target): `standard` (9B Q4_K_M, ~6.0 GiB)
 * - 22–55.9 GiB (24–32 GB workstation cards): `large` (27B Q4_K_M, ~18.0 GiB w/ hybrid Q8_0 KV;
 *   `qwen3.5-35b-a3b-moe` remains available as an explicit opt-in preset)
 * - >= 56 GiB (64–192 GB+ enterprise): `xl` (122B-A10B MoE)
 */
export function pickAutomatically(totalVramBytes: number | null): BrainModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  if (vramGb >= 56) return BRAIN_MODELS.xl;
  if (vramGb >= 22) return BRAIN_MODELS.large;
  if (vramGb >= 10) return BRAIN_MODELS.standard;
  return BRAIN_MODELS.small;
}

/** Works out which model file to use from the setting: "auto", a tier, a catalog preset id, `custom:<id>`, or a path to any GGUF file. */
export function resolveBrainImpl(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
  customBrains?: readonly CustomBrainLookupEntry[],
): ResolvedModel {
  if (choice !== "auto" && !(choice in BRAIN_MODELS)) {
    if (choice.startsWith("custom:") && customBrains) {
      const customId = choice.slice("custom:".length);
      const customHit = customBrains.find(
        (entry) =>
          entry.id === customId &&
          (entry.kind === "huggingface-gguf" || entry.kind === "local-gguf") &&
          typeof entry.localPath === "string" &&
          entry.localPath.length > 0,
      );
      if (customHit?.localPath) {
        return {
          label: customHit.label,
          path: customHit.localPath,
          download: null,
        };
      }
    }
    const catalogHit = findCatalogEntry(choice);
    if (catalogHit) {
      return {
        label: catalogHit.model.label,
        path: join(modelsDir, catalogHit.model.fileName),
        download: catalogHit.model,
      };
    }
    if (!isAbsolute(choice) || !choice.toLowerCase().endsWith(".gguf")) {
      throw new Error(
        `The "brain" setting "${choice}" is not one of auto, small, standard, large, xl, a catalog preset, custom:<id>, or a full path to a .gguf file.`,
      );
    }
    return { label: choice.split("/").pop() ?? choice, path: choice, download: null };
  }
  const model =
    choice === "auto"
      ? pickAutomatically(totalVramBytes)
      : BRAIN_MODELS[choice as BrainModel["id"]];
  return { label: model.label, path: join(modelsDir, model.fileName), download: model };
}

export async function isDownloaded(model: ResolvedModel): Promise<boolean> {
  try {
    const info = await stat(model.path);
    // A file much smaller than expected is a download that was cut off.
    return info.isFile() && (!model.download || info.size >= model.download.sizeBytes * 0.98);
  } catch {
    return false;
  }
}

/** `isDownloaded`, answered at once: for a check that must not wait, such as routing a turn. */
export function isDownloadedSync(model: ResolvedModel): boolean {
  try {
    const info = statSync(model.path);
    return info.isFile() && (!model.download || info.size >= model.download.sizeBytes * 0.98);
  } catch {
    return false;
  }
}

export function pickDedicatedVisionModel(totalVramBytes: number | null): DedicatedVisionModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  // On 10+ GB cards, Qwen3.5-2B sits comfortably beside a loaded 9B brain; on 8 GB or unknown, use 0.8B.
  return vramGb >= 10 ? VISION_SIDECAR_MODELS.standard : VISION_SIDECAR_MODELS.compact;
}

/**
 * Extracts a normalized model-family + parameter-size identity stem from a `.gguf` filename
 * so sibling `mmproj` pairing matches the exact model (e.g. `Qwen3.5-4B-Q4_K_M.gguf` <->
 * `Qwen3.5-4B-mmproj-F16.gguf`, `custom-vl.gguf` <-> `custom-mmproj-f16.gguf`) without falsely
 * pairing `Qwen3-14B.gguf` with `Qwen3.5-4B-mmproj-F16.gguf`.
 */
export function extractModelIdentityStem(fileName: string): string {
  let stem = basename(fileName).replace(/\.gguf$/i, "").toLowerCase();
  // Strip multi-part split GGUF shard suffixes (e.g. `-00001-of-00004`).
  stem = stem.replace(/-\d{2,5}-of-\d{2,5}$/, "");
  // Support projector-first naming such as `mmproj-my-model-f16.gguf`.
  stem = stem.replace(/^mmproj[-_]/, "");
  // Iteratively strip trailing mmproj, quantization, precision, and chat/vl suffixes.
  const trailingRe =
    /(?:[-_.]mmproj(?:[-_.][a-z0-9_]+)?|[-_.](?:ud[-_.])?(?:i?q[0-9](?:_[a-z0-9]+)*|bf16|fp16|f16|f32|fp8|mxfp4|instruct|chat|base|vl|vision|gguf))$/;
  let prev = "";
  while (stem !== prev) {
    prev = stem;
    stem = stem.replace(trailingRe, "");
  }
  return stem;
}

/**
 * Resolves the matching multimodal projector (`mmproj`) GGUF for the selected brain:
 * checks the model-scoped filename in `modelsDir` first, or a matching sibling `*mmproj*.gguf`
 * next to a custom local GGUF file (never blindly pairing an unrelated projector).
 */
export function resolveVisionMmprojImpl(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
): ResolvedVisionMmproj {
  const resolved = resolveBrainImpl(choice, modelsDir, totalVramBytes, findCatalogEntry);
  const mmprojAsset = resolved.download?.mmproj ?? null;
  if (mmprojAsset) {
    const scopedPath = join(modelsDir, mmprojAsset.fileName);
    if (existsSync(scopedPath)) {
      return {
        modelLabel: resolved.label,
        modelPath: resolved.path,
        modelSha256: resolved.download?.sha256 ?? null,
        mmprojPath: scopedPath,
        download: mmprojAsset,
        downloaded: true,
      };
    }
    return {
      modelLabel: resolved.label,
      modelPath: resolved.path,
      modelSha256: resolved.download?.sha256 ?? null,
      mmprojPath: scopedPath,
      download: mmprojAsset,
      downloaded: false,
    };
  }
  // Custom GGUF path: only pair a sibling `*mmproj*.gguf` whose normalized model identity stem
  // matches the custom GGUF exactly, OR a lone generic `mmproj*.gguf` inside a dedicated
  // single-model directory. Never pair across different model versions or sizes (e.g. Qwen3-14B
  // next to Qwen3.5-4B-mmproj-F16.gguf).
  const folder = dirname(resolved.path);
  try {
    if (existsSync(folder)) {
      const allGguf = readdirSync(folder).filter((name) => name.toLowerCase().endsWith(".gguf"));
      const entries = allGguf.filter((name) => /mmproj/i.test(name));
      const nonMmproj = allGguf.filter((name) => !/mmproj/i.test(name));
      const baseIdentity = extractModelIdentityStem(resolved.path);
      const exactIdentityMatch =
        baseIdentity.length >= 3
          ? entries.find((name) => extractModelIdentityStem(name) === baseIdentity)
          : undefined;
      const dedicatedGenericMatch =
        !exactIdentityMatch &&
        nonMmproj.length === 1 &&
        entries.length === 1 &&
        /^mmproj/i.test(entries[0] ?? "")
          ? entries[0]
          : undefined;
      const sibling = exactIdentityMatch ?? dedicatedGenericMatch;
      if (sibling) {
        return {
          modelLabel: resolved.label,
          modelPath: resolved.path,
          modelSha256: null,
          mmprojPath: join(folder, sibling),
          download: null,
          downloaded: true,
        };
      }
    }
  } catch {
    // Unreadable directory: treat mmproj as unavailable.
  }
  return {
    modelLabel: resolved.label,
    modelPath: resolved.path,
    modelSha256: null,
    mmprojPath: null,
    download: null,
    downloaded: false,
  };
}

/**
 * Resolves the model + `mmproj` pair for the local `llama-server` vision sidecar:
 * 1) Prefers an installed dedicated small vision model (`Qwen3.5-2B` / `0.8B`) so mid-turn
 *    `look_at_screen` stays fast on GPU while the main brain remains loaded.
 * 2) Falls back to the active brain + its matching `mmproj` if both are already on disk,
 *    while exposing `recommendedUpgrade` so Settings offers one-click migration to the compact pair.
 * 3) Otherwise recommends downloading the dedicated small vision model pair for this GPU.
 */
export function resolveVisionSidecarPairImpl(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
): ResolvedVisionSidecarPair {
  const rec = pickDedicatedVisionModel(totalVramBytes);
  const dedicatedOrder: readonly DedicatedVisionModel[] = [
    rec,
    VISION_SIDECAR_MODELS.standard,
    VISION_SIDECAR_MODELS.compact,
  ];
  const seen = new Set<string>();
  for (const cand of dedicatedOrder) {
    if (seen.has(cand.id)) continue;
    seen.add(cand.id);
    const modelPath = join(modelsDir, cand.modelFileName);
    const mmprojPath = join(modelsDir, cand.mmproj.fileName);
    if (existsSync(modelPath) && existsSync(mmprojPath)) {
      return {
        source: "dedicated",
        modelLabel: cand.label,
        modelPath,
        modelDownload: {
          fileName: cand.modelFileName,
          url: cand.modelUrl,
          sizeBytes: cand.modelSizeBytes,
          sha256: cand.modelSha256,
        },
        modelSha256: cand.modelSha256,
        modelReady: true,
        mmprojPath,
        mmprojDownload: cand.mmproj,
        mmprojReady: true,
        ready: true,
        recommendedUpgrade: null,
      };
    }
  }

  const recModelPath = join(modelsDir, rec.modelFileName);
  const recMmprojPath = join(modelsDir, rec.mmproj.fileName);
  const recModelReady = existsSync(recModelPath);
  const recMmprojReady = existsSync(recMmprojPath);

  // Backwards compatibility: if the active brain GGUF and its matching mmproj are both already on disk,
  // keep working immediately while offering a one-click upgrade to the dedicated compact vision model.
  const brainMm = resolveVisionMmprojImpl(choice, modelsDir, totalVramBytes, findCatalogEntry);
  if (brainMm.downloaded && brainMm.mmprojPath && existsSync(brainMm.modelPath)) {
    const missingBytes =
      (recModelReady ? 0 : rec.modelSizeBytes) + (recMmprojReady ? 0 : rec.mmproj.sizeBytes);
    return {
      source: "brain",
      modelLabel: brainMm.modelLabel,
      modelPath: brainMm.modelPath,
      modelDownload: null,
      modelSha256: brainMm.modelSha256,
      modelReady: true,
      mmprojPath: brainMm.mmprojPath,
      mmprojDownload: brainMm.download,
      mmprojReady: true,
      ready: true,
      recommendedUpgrade: {
        label: rec.label,
        modelPath: recModelPath,
        modelDownload: {
          fileName: rec.modelFileName,
          url: rec.modelUrl,
          sizeBytes: rec.modelSizeBytes,
          sha256: rec.modelSha256,
        },
        modelReady: recModelReady,
        mmprojPath: recMmprojPath,
        mmprojDownload: rec.mmproj,
        mmprojReady: recMmprojReady,
        missingBytes,
      },
    };
  }

  // Otherwise recommend the dedicated lightweight vision model pair for download.
  return {
    source: "dedicated",
    modelLabel: rec.label,
    modelPath: recModelPath,
    modelDownload: {
      fileName: rec.modelFileName,
      url: rec.modelUrl,
      sizeBytes: rec.modelSizeBytes,
      sha256: rec.modelSha256,
    },
    modelSha256: rec.modelSha256,
    modelReady: recModelReady,
    mmprojPath: recMmprojPath,
    mmprojDownload: rec.mmproj,
    mmprojReady: recMmprojReady,
    ready: recModelReady && recMmprojReady,
    recommendedUpgrade: null,
  };
}

/**
 * Resolves the active Phase v7.2 visual grounding tier (`brain-mmproj-2pass` default, or opt-in
 * `gta1-7b` / `ui-tars-1.5-7b` under `<modelsDir>/grounding/`), cleanly falling back to the
 * Brain `mmproj` pair if opt-in 7B GGUF weights are not yet downloaded on disk.
 */
export function resolveGroundingSidecarPairImpl(
  tier: GroundingSidecarTierId,
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  tiers: Readonly<Record<GroundingSidecarTierId, GroundingSidecarTierSpec>>,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
): ResolvedGroundingSidecarPair {
  if (tier === "gta1-7b" || tier === "ui-tars-1.5-7b") {
    const spec = tiers[tier];
    const pin = spec.pin;
    if (pin && pin.ggufModel) {
      const groundingDir = join(modelsDir, "grounding");
      const modelPath = join(groundingDir, pin.ggufModel.fileName);
      const preferredMmproj =
        pin.mmprojFiles.find((m) => existsSync(join(groundingDir, m.fileName))) ??
        pin.mmprojFiles[0] ??
        null;
      const mmprojPath = preferredMmproj ? join(groundingDir, preferredMmproj.fileName) : null;
      const ready = existsSync(modelPath) && Boolean(mmprojPath && existsSync(mmprojPath));
      if (ready) {
        return {
          tier,
          label: spec.label,
          spdxLicense: spec.spdxLicense,
          modelPath,
          mmprojPath,
          ready: true,
          modelSha256: pin.ggufModel.sha256,
          mmprojSha256: preferredMmproj?.sha256 ?? null,
          extraVramGb: spec.extraVramGb,
          fallbackToBrainMmproj: false,
        };
      }
    }
  }
  const base = resolveVisionSidecarPairImpl(choice, modelsDir, totalVramBytes, findCatalogEntry);
  return {
    tier: "brain-mmproj-2pass",
    label: tiers["brain-mmproj-2pass"].label,
    spdxLicense: "Apache-2.0",
    modelPath: base.modelPath,
    mmprojPath: base.mmprojPath,
    ready: base.ready,
    modelSha256: base.modelSha256,
    mmprojSha256: base.mmprojDownload?.sha256 ?? null,
    extraVramGb: 0,
    fallbackToBrainMmproj: tier !== "brain-mmproj-2pass",
  };
}

/** Streams a local model file and verifies its SHA-256 digest in constant time. */
export async function verifyModelSha256(
  filePath: string,
  expectedHex: string,
): Promise<{ ok: boolean; actual: string }> {
  const normalized = expectedHex.trim().toLowerCase();
  const actual = await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return { ok: false, actual };
  }
  const expectedBuf = Buffer.from(normalized, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  const ok =
    expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  return { ok, actual };
}
