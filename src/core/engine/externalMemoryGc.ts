import v8 from "node:v8";

/**
 * Keeps a large built-in model from making V8 collect garbage without end.
 *
 * node-llama-cpp reports a model's whole size to V8 as external memory (AddonModel.cpp, and its
 * context in AddonContext.cpp). Since V8 14 or so that counts towards a limit of twice the largest
 * heap, about 8.6 GB in an Electron process, which cannot be raised there (pointer compression).
 * Above it the limit is always reached, so each full collection is followed at once by the next.
 * Measured in Electron 45's main process: nothing up to 8 GB, and from 8.5 GB on 50 % of a core
 * while idle (over three cores with the app's own heap).
 *
 * Those collections all begin as incremental marking. Without it V8 collects the old space only
 * when the heap itself has grown, in one pause, which is what is wanted here: 3.2 % in the same
 * measurement, the same as with no model, and the heap stays as small as before. The switch is
 * the only one that Electron 45's V8 offers against this, and it may be changed while running
 * (Electron does not freeze V8's flags, and V8 reads this one each time marking could begin).
 */
const FIRST_V8_COUNTING_IT = 14;

const loaded = new Set<symbol>();

export interface GcSettings {
  v8Version: string;
  heapLimitBytes: number;
  setFlag(flag: string): void;
}

function runningGc(): GcSettings {
  return {
    v8Version: process.versions.v8,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    setFlag: (flag) => v8.setFlagsFromString(flag),
  };
}

/**
 * Call before a model of this size is loaded, and the returned function once it is out of memory
 * again. Asked for from half the limit on: the working space and its saved states come on top.
 */
export function calmGcForModel(modelBytes: number, gc: GcSettings = runningGc()): () => void {
  if (Number.parseInt(gc.v8Version, 10) < FIRST_V8_COUNTING_IT) return () => undefined;
  if (modelBytes < gc.heapLimitBytes) return () => undefined;
  const model = Symbol("model");
  loaded.add(model);
  if (loaded.size === 1) gc.setFlag("--no-incremental-marking");
  return () => {
    if (loaded.delete(model) && loaded.size === 0) gc.setFlag("--incremental-marking");
  };
}
