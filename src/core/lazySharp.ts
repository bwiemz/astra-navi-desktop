import type SharpModule from "sharp";

let sharpCache: Promise<typeof SharpModule> | null = null;

/**
 * Lazily imports `sharp` (libvips native binding) strictly on first image operation
 * so cold boot never loads native image-processing binaries into RSS.
 */
export async function loadSharp(): Promise<typeof SharpModule> {
  if (!sharpCache) {
    sharpCache = import("sharp")
      .then((mod) => mod.default)
      .catch((err) => {
        sharpCache = null;
        throw err;
      });
  }
  return sharpCache;
}
