import { HELPER_MODELS, type HelperModelKey } from "./helperModels.ts";
import { HELPER_HUB_PINS, type HubPinnedRepo } from "./hubModelPins.ts";
import { downloadPinnedFiles } from "./verifiedHub.ts";

/**
 * Carries out the user's yes to one helper model: downloads the files its loader reads from
 * the pinned commit into the cache folder, each kept only when it matches its digest. Nothing
 * is loaded, so a model used in another process (her voice and ears, in the desktop app) can
 * be fetched from here too. Files already here that match are left alone.
 *
 * The optional Python voice is the exception: its speech server downloads its own model the
 * first time it speaks, once allowed, so there is nothing to fetch from here.
 */
export async function downloadHelperModel(
  key: HelperModelKey,
  cacheDir: string,
  options: { fetchImpl?: typeof fetch; pins?: Readonly<Record<string, HubPinnedRepo>> } = {},
): Promise<void> {
  const spec = HELPER_MODELS[key];
  if (spec.files === null) return;
  const { env } = await import("@huggingface/transformers");
  await downloadPinnedFiles(env, {
    repo: spec.repo,
    files: spec.files,
    cacheDir,
    pins: options.pins ?? HELPER_HUB_PINS,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}
