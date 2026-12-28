import type { VisionServerFlags } from "../visionSidecar/types.ts";
import { probeLlamaServerCapabilities } from "./capabilitiesAndArgs.ts";

/**
 * What the picture reader's server may be told about its memory. Null when the binary did not
 * answer `--help`: the fallback capabilities are guesses, and a server refuses to start over a
 * flag it does not know.
 */
export async function probeVisionServerFlags(
  binaryPath: string,
  options?: Parameters<typeof probeLlamaServerCapabilities>[1],
): Promise<VisionServerFlags | null> {
  const caps = await probeLlamaServerCapabilities(binaryPath, options);
  if (caps.probed !== true) return null;
  return {
    parallel: caps.supportsParallelSlots === true,
    cacheRam: caps.supportsCacheRam === true,
    ctxCheckpoints: caps.supportsCtxCheckpoints === true,
  };
}
