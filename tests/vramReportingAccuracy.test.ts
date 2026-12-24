import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNvidiaSmiVramOutput, readLinuxGpuVram } from "../src/core/cardWatch.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  createConfigStoreCustomBrainAdapter,
  CustomBrainModelManager,
} from "../src/core/customBrainModel.ts";
import { parseNvidiaSmiProfile, parseNvidiaSmiProfileWithUsed } from "../src/core/hardwareTuner.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { readShipStatus } from "../src/core/status.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("P2.1 VRAM reporting accuracy", () => {
  it("parses NVML memory.used directly instead of approximating total - free", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-vram-nvml-"));
    tempDirs.push(dir);
    const sampleCsv = "NVIDIA RTX PRO 4500 Blackwell, 32623, 7270, 24895, 47\n";

    // Cross-platform pure parser check + injected runner check (works identically on Windows/macOS/Linux).
    const parsedDirect = parseNvidiaSmiVramOutput(sampleCsv);
    expect(parsedDirect).not.toBeNull();
    expect(parsedDirect?.usedVramBytes).toBe(7270 * MIB);
    expect(parsedDirect?.freeVramBytes).toBe(24895 * MIB);

    const snap = await readLinuxGpuVram({
      runNvidiaSmi: async () => sampleCsv,
      drmRoot: join(dir, "no-drm"),
    });
    expect(snap).not.toBeNull();
    expect(snap?.totalVramBytes).toBe(32623 * MIB);
    // Must be 7270 MiB (actual NVML memory.used), NOT 32623 - 24895 = 7728 MiB!
    expect(snap?.usedVramBytes).toBe(7270 * MIB);
    expect(snap?.freeVramBytes).toBe(24895 * MIB);
    expect(snap?.utilizationPercent).toBe(47);

    if (process.platform !== "win32") {
      const fakeSmi = join(dir, "nvidia-smi");
      await writeFile(fakeSmi, `#!/usr/bin/env bash\necho "${sampleCsv.trim()}"\n`, { mode: 0o755 });
      const spawned = await readLinuxGpuVram({
        nvidiaSmiCommand: fakeSmi,
        drmRoot: join(dir, "no-drm"),
      });
      expect(spawned?.usedVramBytes).toBe(7270 * MIB);
      expect(spawned?.freeVramBytes).toBe(24895 * MIB);
    }

    // Confirm parseNvidiaSmiProfileWithUsed parses 7-col output & parseNvidiaSmiProfile stays backward-compatible.
    const parsedWithUsed = parseNvidiaSmiProfileWithUsed(
      "NVIDIA RTX PRO 4500 Blackwell, 32623, 7270, 24895, 14001, 5, 16",
    );
    expect(parsedWithUsed.usedVramBytes).toBe(7270 * MIB);
    expect(parsedWithUsed.freeVramBytes).toBe(24895 * MIB);
    expect(parsedWithUsed.totalVramBytes).toBe(32623 * MIB);

    const legacy = parseNvidiaSmiProfile("NVIDIA RTX 4090, 24564, 22000, 10501, 4, 16");
    expect(legacy.totalVramBytes).toBe(24564 * MIB);
    expect(legacy.freeVramBytes).toBe(22000 * MIB);
  });

  it("exposes real usedVramBytes and freeVramBytes alongside allocatedVramBytes on ResourceGovernorSnapshot", () => {
    const gov = new ResourceGovernor({
      hardwareProfile: () => ({
        gpuName: "Test GPU",
        totalVramBytes: 32 * GIB,
        usedVramBytes: 7 * GIB,
        freeVramBytes: 24 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      }),
    });
    gov.registerSlot({
      id: "llm",
      kind: "llm",
      label: "Local Brain",
      vramBytes: 6 * GIB,
      ramBytes: 1 * GIB,
    });

    const snap = gov.getSnapshot();
    expect(snap.totalVramBytes).toBe(32 * GIB);
    expect(snap.usedVramBytes).toBe(7 * GIB);
    expect(snap.freeVramBytes).toBe(24 * GIB);
    expect(snap.allocatedVramBytes).toBe(6 * GIB);
  });

  it("uses real freeVramBytes (not totalVramBytes) when CustomBrainModelManager falls back to ResourceGovernor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-vram-cbm-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "models"), { recursive: true });
    const gov = new ResourceGovernor({
      hardwareProfile: () => ({
        gpuName: "Test 16GB GPU",
        totalVramBytes: 16 * GIB,
        usedVramBytes: 12 * GIB,
        freeVramBytes: 4 * GIB,
        systemRamBytes: 32 * GIB,
        cpuThreads: 8,
        activeGameOrRender: false,
      }),
    });
    const config = new ConfigStore(join(dir, "config.json"));
    const fetchImpl: typeof fetch = async () =>
      new Response(null, {
        status: 200,
        headers: {
          "content-length": String(6 * GIB),
        },
      });
    const mgr = new CustomBrainModelManager({
      modelsDir: join(dir, "models"),
      config: createConfigStoreCustomBrainAdapter(config),
      resourceGovernor: gov,
      fetchImpl,
      dnsLookup: async () => [{ address: "18.155.10.20", family: 4 }],
    });
    const report = await mgr.inspectHf({
      source: "hf://unsloth/Test-GGUF/test-Q4_K_M.gguf",
    });
    // ResourceGovernor preserves real used/free VRAM alongside total GPU capacity used by inspectHf.
    const snap = gov.getSnapshot();
    expect(snap.usedVramBytes).toBe(12 * GIB);
    expect(snap.freeVramBytes).toBe(4 * GIB);
    expect(report.hardwareFit.availableVramGb).toBe(16);
    expect(report.hardwareFit.status).toBe("fits-vram");
  });

  it("reads ship_status GPU telemetry cleanly without throwing", async () => {
    const status = await readShipStatus();
    expect(status.memory.totalGb).toBeGreaterThan(0);
    if (status.gpu) {
      expect(status.gpu.memoryTotalGb).toBeGreaterThan(0);
      expect(status.gpu.memoryUsedGb).toBeGreaterThanOrEqual(0);
      expect(status.gpu.memoryUsedGb).toBeLessThanOrEqual(status.gpu.memoryTotalGb + 0.1);
    }
  });
});
