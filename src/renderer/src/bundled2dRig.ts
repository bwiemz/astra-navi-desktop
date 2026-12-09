import sampleRigJson from "../../../assets/models/sample-2d-rig/rig.json";
import {
  LayeredSpriteRigManifestSchema,
  type LayeredSpriteRigManifest,
} from "../../shared/avatar2d.ts";
import {
  BUNDLED_SAMPLE_2D_RIG_ID,
  fromLayeredSpriteRigManifest,
  toLayeredSpriteRigManifest,
  validateRig2dManifest,
  type Rig2dManifest,
} from "../../shared/rig2dSchema.ts";
import {
  createBrowserImageAssetLoader,
  type BrowserImageLike,
} from "./canvas2dStage.ts";

/**
 * Bundled MIT 2D layered-sprite rig (`assets/models/sample-2d-rig/rig.json`) loader shared
 * between `main.ts` and `stage.ts` so `yieldGpuTo2D()` never drops Astra into a flat procedural
 * circle in either dev or packaged Electron builds.
 *
 * Conforms to the canonical shared MIT 2D schema (`src/shared/rig2dSchema.ts`, `EM-7B`) while
 * keeping bundled internal `.svg` sprites strictly internal-only (third-party `.anpack` 2D rigs
 * remain raster `.png`/`.webp` ONLY).
 */
export const BUNDLED_SAMPLE_2D_RIG_PATH = "assets/models/sample-2d-rig/rig.json";
export { BUNDLED_SAMPLE_2D_RIG_ID };

const SAMPLE_RIG_SVG_MODULES = import.meta.glob(
  "../../../assets/models/sample-2d-rig/layers/*.svg",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

export interface BundledSample2DRig {
  /** Legacy Desktop `Canvas2DAvatarRenderer` view derived from the canonical schema. */
  manifest: LayeredSpriteRigManifest;
  /** Canonical versioned MIT 2D rig manifest (`schemaVersion: 1`, shared with PWA & Mobile). */
  canonicalManifest: Rig2dManifest;
  svgByRelPath: ReadonlyMap<string, string>;
}

let cachedBundledRig: BundledSample2DRig | null = null;

/**
 * Returns the validated bundled MIT 2D layered-sprite rig manifest (both canonical `Rig2dManifest`
 * and `LayeredSpriteRigManifest`) along with its inlined internal-only SVG layers.
 * Bundling via static JSON import + Vite `import.meta.glob` guarantees clean resolution in dev,
 * packaged Electron (`asar`), and Vitest without runtime 404 probes or filesystem path drift.
 */
export function getBundledSample2DRig(): BundledSample2DRig {
  if (cachedBundledRig) return cachedBundledRig;
  const legacyParsed = LayeredSpriteRigManifestSchema.parse(sampleRigJson);
  const canonicalManifest = fromLayeredSpriteRigManifest(legacyParsed, {
    rigId: BUNDLED_SAMPLE_2D_RIG_ID,
    license: "MIT",
    source: "bundled-internal",
    idleBob: {
      amplitudePx: 3.5,
      periodSec: 3.6,
      swayDeg: 1.8,
    },
  });
  const check = validateRig2dManifest(canonicalManifest, { source: "bundled-internal" });
  if (!check.ok) {
    throw new Error(`Bundled sample-2d-rig failed canonical schema validation: ${check.errors.join("; ")}`);
  }
  const manifest = toLayeredSpriteRigManifest(check.value);
  const svgByRelPath = new Map<string, string>();
  const marker = "/sample-2d-rig/";
  for (const [fullPath, svgRaw] of Object.entries(SAMPLE_RIG_SVG_MODULES)) {
    const normalizedPath = fullPath.replace(/\\/g, "/");
    const idx = normalizedPath.lastIndexOf(marker);
    if (idx !== -1 && typeof svgRaw === "string" && svgRaw.length > 0) {
      svgByRelPath.set(normalizedPath.slice(idx + marker.length), svgRaw);
    }
  }
  cachedBundledRig = { manifest, canonicalManifest: check.value, svgByRelPath };
  return cachedBundledRig;
}

/** Exposes the bundled MIT `sample-2d-rig` directly in the canonical shared `Rig2dManifest` schema. */
export function getBundledCanonical2DRig(): Rig2dManifest {
  return getBundledSample2DRig().canonicalManifest;
}

/**
 * Builds an asset loader that decodes bundled inline SVG layers via same-origin `blob:` object
 * URLs (`img-src 'self' blob:`, revoking each URL in `onload`/`onerror` so zero blob URLs leak),
 * falling back cleanly to `data:image/svg+xml` only when `URL.createObjectURL` is unavailable or
 * to metadata stubs in headless Node tests lacking `Image`.
 */
export function createInlineSvg2DAssetLoader(
  svgByRelPath: ReadonlyMap<string, string>,
  options: {
    baseUrl?: string;
    timeoutMs?: number;
    ImageCtor?: new () => BrowserImageLike;
    urlApi?: {
      createObjectURL?: (obj: Blob) => string;
      revokeObjectURL?: (url: string) => void;
    };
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
    const urlApi =
      options.urlApi ??
      (globalThis.URL as
        | { createObjectURL?: (obj: Blob) => string; revokeObjectURL?: (url: string) => void }
        | undefined);
    const canBlobUrl =
      typeof Blob === "function" &&
      typeof urlApi?.createObjectURL === "function" &&
      typeof urlApi?.revokeObjectURL === "function";
    if (!ImageCtor) {
      const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(inlineSvg)}`;
      return { src: dataUrl, assetPath: normalized };
    }
    return new Promise<BrowserImageLike | null>((resolve) => {
      const img = new ImageCtor();
      let settled = false;
      let objectUrl: string | null = null;
      const srcUrl =
        canBlobUrl && urlApi?.createObjectURL
          ? (objectUrl = urlApi.createObjectURL(
              new Blob([inlineSvg], { type: "image/svg+xml" }),
            ))
          : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(inlineSvg)}`;
      const revokeIfNeeded = (): void => {
        if (objectUrl === null) return;
        const urlToRevoke = objectUrl;
        objectUrl = null;
        try {
          urlApi?.revokeObjectURL?.(urlToRevoke);
        } catch {
          // ignore revocation errors in mocked environments
        }
      };
      const finish = (value: BrowserImageLike | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        revokeIfNeeded();
        resolve(value);
      };
      const timer =
        typeof setTimeout === "function" ? setTimeout(() => finish(null), timeoutMs) : null;
      img.decoding = "async";
      img.onload = () => finish(img);
      img.onerror = () => finish(null);
      img.src = srcUrl;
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
