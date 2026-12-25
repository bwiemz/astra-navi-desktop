import { HELPER_MODELS } from "../helperModels.ts";
import type { HubPinnedRepo } from "../hubModelPins.ts";
import { loadFromVerifiedHub } from "../verifiedHub.ts";

/** Kokoro-82M as her voices use it, and how it is loaded into the process that asks. */

export const KOKORO_REPO = HELPER_MODELS.kokoro.repo;

export type KokoroQuantization = "q8" | "q4" | "fp32";

export interface KokoroLikeEngine {
  model?: { dispose?: () => Promise<void> | void };
  /** Safe while a clause is being made: that clause then fails, or is finished first. */
  dispose?: () => Promise<void> | void;
  /**
   * False while the model is not in memory although the engine is there: its process ended and
   * nothing has been asked of it since. The next request loads it again.
   */
  isLoaded?: () => boolean;
  /**
   * Makes one clause. When `signal` ends, one that has not been begun is not made any more; one
   * being made cannot be stopped and is finished.
   */
  generate(
    text: string,
    options: { voice: string; speed?: number; signal?: AbortSignal },
  ): Promise<{ audio: Float32Array; sampling_rate: number }>;
}

export interface KokoroLoad {
  cacheDir: string;
  quantization: KokoroQuantization;
  /** The user's yes to fetching what is missing. Files already here are read without it. */
  mayDownload: boolean;
  /** The files the model may be loaded from; the pinned ones (hubModelPins.ts) when left out. */
  pin?: HubPinnedRepo;
}

/** The files the Kokoro loader reads at this quantization (the app itself only uses q8). */
export function kokoroFiles(quantization: KokoroQuantization): readonly string[] {
  if (quantization === "q8") return HELPER_MODELS.kokoro.files ?? [];
  const weights = quantization === "q4" ? "onnx/model_q4.onnx" : "onnx/model.onnx";
  return (HELPER_MODELS.kokoro.files ?? []).map((file) =>
    file.startsWith("onnx/") ? weights : file,
  );
}

/**
 * Loads the model into this process. Only its pinned files are read, each checked against its
 * digest (verifiedHub.ts); one that is missing or does not match is fetched only with
 * `mayDownload`. The voices ship inside the kokoro-js package and are read from disk.
 */
export async function loadKokoroHere(load: KokoroLoad): Promise<KokoroLikeEngine> {
  const [{ env }, { KokoroTTS }] = await Promise.all([
    import("@huggingface/transformers"),
    import("kokoro-js"),
  ]);
  const tts = await loadFromVerifiedHub(
    env,
    {
      repos: [KOKORO_REPO],
      cacheDir: load.cacheDir,
      mayDownload: load.mayDownload,
      ...(load.pin ? { pins: { [KOKORO_REPO]: load.pin } } : {}),
    },
    () => KokoroTTS.from_pretrained(KOKORO_REPO, { dtype: load.quantization, device: "cpu" }),
  );
  return tts as unknown as KokoroLikeEngine;
}

export async function disposeKokoro(engine: KokoroLikeEngine): Promise<void> {
  await engine.dispose?.();
  await engine.model?.dispose?.();
}
