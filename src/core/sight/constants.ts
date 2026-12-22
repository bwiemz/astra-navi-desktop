import { HELPER_MODELS } from "../helperModels.ts";
import { DEFAULT_ONNX_IDLE_EVICT_MS, MIB } from "../resourceGovernor.ts";

export const MODEL = HELPER_MODELS.florence2.repo;
export const DESCRIBE = "<MORE_DETAILED_CAPTION>";
/** Kept in memory this long after last use, then let go (5 min = 300_000 ms). */
export const REST_AFTER_MS = DEFAULT_ONNX_IDLE_EVICT_MS;
export const MAX_TEXT_CHARS = 5000;
export const ONNX_POOL_FLORENCE2_ID = "sight:florence2";
/** Conservative CPU RAM footprint estimate for Florence-2 q4/fp16 ONNX vision pipeline. */
export const ESTIMATED_FLORENCE2_RAM_BYTES = 420 * MIB;

/** A picture narrower than this is doubled before words are looked for in it. */
export const LARGE_ENOUGH_WIDTH = 1700;
/** Windows narrower than this are doubled in size before being read. */
export const SMALL_PICTURE_WIDTH = 1100;

export const DEFAULT_COWORK_INTERVAL_MS = 1500;
export const MIN_COWORK_INTERVAL_MS = 250;
export const MAX_COWORK_RING_FRAMES = 60;
export const COWORK_CAPTURE_WIDTH = 320;
export const COWORK_CAPTURE_HEIGHT = 180;
export const MAX_TELEMETRY_LATENCY_SAMPLES = 1000;

/**
 * Astra's own window/process names so passive co-working ignores its own floating avatar/overlay.
 */
export const DEFAULT_OWN_APPS: readonly string[] = [
  "astra navi",
  "astra-navi",
  "astranavi",
  "ai-chan",
  "aichan",
];
