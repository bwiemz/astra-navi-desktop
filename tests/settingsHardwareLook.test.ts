import { afterEach, describe, expect, it, vi } from "vitest";
import type * as HardwareTuner from "../src/core/hardwareTuner.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import type { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { openSettingsPage, TEST_HARDWARE, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
const looks = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/core/hardwareTuner.ts", async (importOriginal) => {
  const real = await importOriginal<typeof HardwareTuner>();
  return {
    ...real,
    benchmarkFirstLaunchHardware: (...args: Parameters<typeof real.benchmarkFirstLaunchHardware>) => {
      looks.count++;
      return real.benchmarkFirstLaunchHardware(...args);
    },
  };
});

const GIB = 1024 ** 3;
let page: SettingsPage | null = null;
afterEach(async () => {
  await page?.close();
  page = null;
});

/** The page over a PC of which `known` was measured in this run of the app. */
async function openOver(known: HardwareProfile | null): Promise<{ governor: ResourceGovernor; toStage: unknown[] }> {
  looks.count = 0;
  const { ResourceGovernor } = await import("../src/core/resourceGovernor.ts");
  const governor = new ResourceGovernor({ hardwareProfile: known });
  const toStage: unknown[] = [];
  page = await openSettingsPage({
    deps: () => ({
      resourceGovernor: () => governor,
      getStageEmbodimentConfig: () => ({
        oculesicsGaze: true,
        neuralFaceGesture: false,
        gpuVramGb: (governor.currentHardware()?.totalVramBytes ?? 0) / GIB,
        gpuFreeVramGb: (governor.currentHardware()?.freeVramBytes ?? 0) / GIB,
        gpuName: null,
        audio2FaceEndpointUrl: "",
        gestureEndpointUrl: "",
      }),
      sendToWindow: (channel, payload) => {
        if (channel === "stage:embodiment-config") toStage.push(payload);
      },
    }),
  });
  await vi.waitFor(() => expect(looks.count).toBeGreaterThan(0));
  await page.settle();
  return { governor, toStage };
}

describe("the look at the PC as Settings opens", () => {
  it("keeps what was just measured, and sends the stage nothing it has", async () => {
    const now = { ...TEST_HARDWARE, freeVramBytes: 1 * GIB };
    const { governor, toStage } = await openOver(now);
    expect(governor.currentHardware()?.freeVramBytes).toBe(1 * GIB);
    expect(toStage).toEqual([]);
  });

  it("takes the kept measurement when there is none yet, and tells the stage once", async () => {
    const { governor, toStage } = await openOver(null);
    expect(governor.currentHardware()?.totalVramBytes).toBe(TEST_HARDWARE.totalVramBytes);
    expect(toStage).toEqual([expect.objectContaining({ gpuVramGb: 8, gpuFreeVramGb: 7 })]);
  });
});
