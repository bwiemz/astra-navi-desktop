import v8 from "node:v8";

/**
 * Keeps a large built-in model from making V8 collect garbage without end.
 *
 * node-llama-cpp reports a model's whole size to V8 as external memory (AddonModel.cpp, and its
 * context in AddonContext.cpp). Since V8 14 or so that counts towards a limit of twice the largest
 * heap, about 8.6 GB in an Electron process, which cannot be raised there (pointer compression).
 * Above it the limit after a full collection is only 8 MB away, and V8 begins the next one as soon
 * as less than the size of its new space, 16 MB, is left: at once. Measured in Electron 45's main
 * process: nothing up to 8 GB, and from 8.5 GB on 50 % of a core while idle (over three cores with
 * the app's own heap).
 *
 * The hard trigger makes V8 begin when that share of the way to the limit is used up instead, so
 * after 8 MB of new memory, in its heap or in Buffers: none while idle or while a reply is
 * streamed, and what is dropped is still freed. Switching incremental marking off, or a trigger of
 * 100, is not the same: Buffers then never start a collection and pile up, and new old-space pages
 * each cost a full pause. V8 reads the switch each time marking could begin, and Electron does
 * not freeze V8's flags, so it may be changed while running.
 */
const CALM = "--incremental-marking-hard-trigger=99";
/** V8's default: begin by the memory left, not by the share used. */
const AS_BEFORE = "--incremental-marking-hard-trigger=0";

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
  if (loaded.size === 1) gc.setFlag(CALM);
  return () => {
    if (loaded.delete(model) && loaded.size === 0) gc.setFlag(AS_BEFORE);
  };
}
