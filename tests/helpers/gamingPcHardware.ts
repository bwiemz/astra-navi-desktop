import type { HardwareProfile } from "../../src/core/hardwareTuner.ts";

const GIB = 1024 ** 3;

/** A PC whose graphics card suits the middle brain; the page's own default suits the small one. */
export const GAMING_PC: HardwareProfile = {
  gpuName: "NVIDIA GeForce RTX 4080",
  totalVramBytes: 16 * GIB,
  freeVramBytes: 15 * GIB,
  systemRamBytes: 32 * GIB,
  cpuThreads: 16,
  activeGameOrRender: false,
  gpuVendor: "nvidia",
  platform: "linux",
};
