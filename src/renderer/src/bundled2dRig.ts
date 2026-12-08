import sampleRigJson from "../../../assets/models/sample-2d-rig/rig.json";
import {
  LayeredSpriteRigManifestSchema,
  type LayeredSpriteRigManifest,
} from "../../shared/avatar2d.ts";
import {
  createBrowserImageAssetLoader,
  type BrowserImageLike,
} from "./canvas2dStage.ts";

/**
 * Bundled MIT 2D layered-sprite rig (`assets/models/sample-2d-rig/rig.json`) loader shared
 * between `main.ts` and `stage.ts` so `yieldGpuTo2D()` never drops Astra into a flat procedural
 * circle in either dev or packaged Electron builds.
 */
export const BUNDLED_SAMPLE_2D_RIG_PATH = "assets/models/sample-2d-rig/rig.json";

const SAMPLE_RIG_SVG_MODULES = import.meta.glob(
  "../../../assets/models/sample-2d-rig/layers/*.svg",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

export interface BundledSample2DRig {
  manifest: LayeredSpriteRigManifest;
  svgByRelPath: ReadonlyMap<string, string>;
}

let cachedBundledRig: BundledSample2DRig | null = null;

/**
 * Returns the validated bundled MIT 2D layered-sprite rig manifest and its inlined SVG layers.
 * Bundling via static JSON import + Vite `import.meta.glob` guarantees clean resolution in dev,
 * packaged Electron (`asar`), and Vitest without runtime 404 probes or filesystem path drift.
 */
export function getBundledSample2DRig(): BundledSample2DRig {
  if (cachedBundledRig) return cachedBundledRig;
  const manifest = LayeredSpriteRigManifestSchema.parse(sampleRigJson);
  const svgByRelPath = new Map<string, string>();
  const marker = "/sample-2d-rig/";
  for (const [fullPath, svgRaw] of Object.entries(SAMPLE_RIG_SVG_MODULES)) {
    const normalizedPath = fullPath.replace(/\\/g, "/");
    const idx = normalizedPath.lastIndexOf(marker);
    if (idx !== -1 && typeof svgRaw === "string" && svgRaw.length > 0) {
      svgByRelPath.set(normalizedPath.slice(idx + marker.length), svgRaw);
    }
  }
  cachedBundledRig = { manifest, svgByRelPath };
  return cachedBundledRig;
}

/**
 * Builds an asset loader that decodes bundled inline SVG layers as CSP-safe `data:image/svg+xml`
 * `HTMLImageElement`s (falling back cleanly to metadata stubs in headless Node tests lacking `Image`).
 */
export function createInlineSvg2DAssetLoader(
  svgByRelPath: ReadonlyMap<string, string>,
  options: {
    baseUrl?: string;
    timeoutMs?: number;
    ImageCtor?: new () => BrowserImageLike;
  } = {},
): (assetPath: string) => Promise<unknown> {
  const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 8000));
  const fallbackLoader = createBrowserImageAssetLoader(options);
  const globalImage = (globalThis as unknown as { Image?: new () => BrowserImageLike }).Image;
  const ImageCtor =
    options.ImageCtor ?? (typeof globalImage === "function" ? globalImage : undefined);

  return async (assetPath: string): Promise<unknown> => {
    const normalized = assetPath.trim().replace(/\\/g, "/");
    const inlineSvg = svgByRelPath.get(normalized);
    if (!inlineSvg) {
      return fallbackLoader(assetPath);
    }
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(inlineSvg)}`;
    if (!ImageCtor) {
      return { src: dataUrl, assetPath: normalized };
    }
    return new Promise<BrowserImageLike | null>((resolve) => {
      const img = new ImageCtor();
      let settled = false;
      const finish = (value: BrowserImageLike | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(value);
      };
      const timer =
        typeof setTimeout === "function" ? setTimeout(() => finish(null), timeoutMs) : null;
      img.decoding = "async";
      img.onload = () => finish(img);
      img.onerror = () => finish(null);
      img.src = dataUrl;
      if (img.complete && (img.naturalWidth ?? 0) > 0) {
        finish(img);
      }
    });
  };
}

/**
 * Convenience options payload for `stage.yieldGpuTo2D(...)` wired with the bundled MIT 2D rig.
 */
export function getBundledYield2DOptions(): {
  manifest: LayeredSpriteRigManifest;
  loadAsset: (assetPath: string) => Promise<unknown>;
} {
  const { manifest, svgByRelPath } = getBundledSample2DRig();
  return {
    manifest,
    loadAsset: createInlineSvg2DAssetLoader(svgByRelPath),
  };
}
