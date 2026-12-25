/**
 * Brain "auto" on the managed llama-server: it stands for a model like the named sizes do, and
 * the server answers for it whenever that model and a server binary are on this PC.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brainFileForServer, checkBrainFile } from "../src/core/brainFile.ts";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { BRAIN_MODELS, resolveBrain, type BrainModel } from "../src/core/models.ts";
import { modelsDir } from "../src/core/paths.ts";
import type * as PinnedDigest from "../src/core/pinnedDigest.ts";
import { ensureFileMatchesPin, PinnedDigestMismatchError } from "../src/core/pinnedDigest.ts";
import {
  createCloudCascadeHandlers,
  type CloudCascadeController,
} from "../src/daemon/handlers/cloudCascadeHandlers.ts";

// The real one, but for the tests that would have to hash gigabytes.
vi.mock("../src/core/pinnedDigest.ts", async (actual) => {
  const real = await actual<typeof PinnedDigest>();
  return { ...real, ensureFileMatchesPin: vi.fn(real.ensureFileMatchesPin) };
});

type HandlerDeps = Parameters<typeof createCloudCascadeHandlers>[0];
type Tier = BrainModel["id"];

const GIB = 1024 ** 3;

function pc(vramGb: number): HardwareProfile {
  return {
    gpuName: "Test card",
    totalVramBytes: vramGb * GIB,
    freeVramBytes: vramGb * GIB,
    systemRamBytes: 64 * GIB,
    cpuThreads: 16,
    activeGameOrRender: false,
  };
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Files of the right size that take no room on the disk. */
async function putOnDisk(dir: string, tiers: readonly Tier[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const tier of tiers) {
    const file = await open(join(dir, BRAIN_MODELS[tier].fileName), "w");
    await file.truncate(BRAIN_MODELS[tier].sizeBytes);
    await file.close();
  }
}

describe("the brain file for the managed server", () => {
  const named = (
    choice: string,
    here: readonly Tier[],
    more: Partial<Parameters<typeof brainFileForServer>[0]> = {},
  ): string | null =>
    brainFileForServer({
      choice,
      modelsDir: "/models",
      hardware: pc(32),
      vramBudget: "auto",
      gameRunning: false,
      onDisk: (brain) => here.some((tier) => brain.path === fileOf(tier)),
      ...more,
    });
  const fileOf = (tier: Tier): string => resolveBrain(tier, "/models", null).path;

  it("names the one the graphics card calls for", () => {
    const all: Tier[] = ["small", "standard", "large"];
    expect(named("auto", all)).toBe(fileOf("large"));
    expect(named("auto", all, { hardware: pc(16) })).toBe(fileOf("standard"));
    expect(named("auto", all, { hardware: pc(8) })).toBe(fileOf("small"));
    expect(named("auto", all, { hardware: pc(0) })).toBe(fileOf("small"));
  });

  it("takes another that is here and fits, and none when none is", () => {
    expect(named("auto", ["small"])).toBe(fileOf("small"));
    expect(named("auto", ["small", "standard"])).toBe(fileOf("standard"));
    expect(named("auto", ["large"], { hardware: pc(8) })).toBeNull();
    expect(named("auto", [])).toBeNull();
  });

  it("takes the small one while a game has the card, when it is here", () => {
    expect(named("auto", ["small", "large"], { gameRunning: true })).toBe(fileOf("small"));
    expect(named("auto", ["large"], { gameRunning: true })).toBe(fileOf("large"));
    expect(named("large", ["small", "large"], { gameRunning: true })).toBe(fileOf("large"));
  });

  it("names none for auto until this PC has been measured", () => {
    expect(named("auto", ["small", "large"], { hardware: null })).toBeNull();
  });

  it("names a chosen size or preset whether it is here or not, and no file of the user's own", () => {
    expect(named("small", [], { hardware: null })).toBe(fileOf("small"));
    expect(named("qwen3.5-9b", [], { hardware: null })).toBe(fileOf("standard"));
    expect(named("custom:mine", [])).toBeNull();
    expect(named("/home/me/other.gguf", [])).toBeNull();
  });
});

describe("one of the app's own brains before it is used", () => {
  it("is removed when it is not the file pinned for it, and one of his own is left alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-brain-check-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const [own, his] = [join(dir, BRAIN_MODELS.small.fileName), join(dir, "mine.gguf")];
    for (const file of [own, his]) await writeFile(file, "something else");
    await expect(checkBrainFile(own, dir)).rejects.toThrow(PinnedDigestMismatchError);
    expect(existsSync(own)).toBe(false);
    await checkBrainFile(his, dir);
    expect(existsSync(his)).toBe(true);
  });
});

describe("brain auto and the engine that answers", () => {
  async function wired(options: {
    here: readonly Tier[];
    binary?: boolean;
    modelPath?: string;
    localEngine?: "auto" | "llama-server" | "node-llama-cpp";
    hardware?: HardwareProfile | null;
  }): Promise<{
    cascade: CloudCascadeController;
    answering: () => string | undefined;
    measured: (hardware: HardwareProfile) => void;
  }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-auto-server-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await putOnDisk(modelsDir(dir), options.here);
    const binary = join(dir, "llama-server");
    if (options.binary !== false) await writeFile(binary, "");
    const config = new ConfigStore(join(dir, "config.json"));
    const { inference } = ConfigSchema.parse({
      inference: {
        localEngine: options.localEngine ?? "auto",
        managedLlamaServer:
          options.binary === false
            ? {}
            : {
                binaryPath: binary,
                ...(options.modelPath ? { modelPath: options.modelPath } : {}),
              },
      },
    });
    await config.update({ inference });
    expect(config.value.brain).toBe("auto");
    let hardware = options.hardware === undefined ? pc(32) : options.hardware;
    const router = new ModelRouter({ userAddress: () => "Commander", home: dir, userName: "test" });
    const none = (): null => null;
    const cascade = createCloudCascadeHandlers({
      config,
      dataPath: dir,
      getModelRouter: () => router,
      getEngine: () => ({ createLocalLlamaBridge: () => ({}) }),
      getBrain: none,
      getRecall: none,
      getResourceGovernor: () => ({
        currentHardware: () => hardware,
        admitDefaultSentinels: () => undefined,
        getSnapshot: () => ({ systemRamBytes: 64 * GIB }),
      }),
      getGameWatch: none,
      getCustomBrainManager: none,
      getCloudProfileCard: none,
      getOfflineCoordinator: none,
      getMcpHub: none,
      getDataRoutingPolicy: none,
      getCostAudit: none,
      getIpcServer: none,
      getHybridPipeline: none,
      activeMcpServers: () => [],
      offMachineConsentedTargets: new Set<string>(),
    } as unknown as HandlerDeps);
    cleanups.push(() => cascade.disposeManagedLlamaServer());
    cascade.registerProvidersFromConfig(config.value);
    return {
      cascade,
      answering: () => router.getProvider("local-llama")?.locality,
      measured: (found) => {
        hardware = found;
        cascade.registerProvidersFromConfig(config.value);
      },
    };
  }

  it("is the managed server when its model and a server binary are here", async () => {
    const s = await wired({ here: ["large"] });
    expect(s.answering()).toBe("local-loopback");
    expect(s.cascade.getManagedLlamaServer()?.status().modelPath).toMatch(
      BRAIN_MODELS.large.fileName,
    );
    // So self-repair can hold her replies on the built-in engine, as for a named size.
    expect(s.cascade.managedServerBinary()).not.toBeNull();
  });

  it("is the built-in engine, which asks before it downloads, when no model is here", async () => {
    const s = await wired({ here: [] });
    expect(s.answering()).toBe("local-gguf");
    expect(s.cascade.managedServerBinary()).toBeNull();
  });

  it("is the built-in engine when the settings pin it", async () => {
    const s = await wired({ here: ["large"], localEngine: "node-llama-cpp" });
    expect(s.answering()).toBe("local-gguf");
  });

  it("moves to the server once the PC has been measured", async () => {
    const s = await wired({ here: ["small", "large"], hardware: null });
    expect(s.answering()).toBe("local-gguf");
    s.measured(pc(16));
    expect(s.answering()).toBe("local-loopback");
  });

  it("is never the server with a file that is not the pinned one: that one is gone, and the built-in engine takes over", async () => {
    const s = await wired({ here: ["large"] });
    vi.mocked(ensureFileMatchesPin).mockImplementationOnce(async (path, digest, label) => {
      await rm(path);
      throw new PinnedDigestMismatchError(label, digest, "0".repeat(64), true);
    });
    await expect(s.cascade.getManagedLlamaServer()?.ensureStarted()).rejects.toThrow(
      /does not match the SHA-256/,
    );
    expect(vi.mocked(ensureFileMatchesPin)).toHaveBeenLastCalledWith(
      expect.stringContaining(BRAIN_MODELS.large.fileName),
      { sha256: BRAIN_MODELS.large.sha256 },
      BRAIN_MODELS.large.label,
    );
    expect(s.answering()).toBe("local-gguf");
  });

  it("stays the server with the pinned file, and with a file he chose himself, which has no pin", async () => {
    vi.mocked(ensureFileMatchesPin).mockClear().mockResolvedValue(undefined);
    cleanups.push(async () => void vi.mocked(ensureFileMatchesPin).mockReset());
    const pinned = await wired({ here: ["large"] });
    // The stand-in binary cannot be run, so it is only not started for that reason.
    await expect(pinned.cascade.getManagedLlamaServer()?.ensureStarted()).rejects.toThrow();
    expect(ensureFileMatchesPin).toHaveBeenCalledTimes(1);
    expect(pinned.answering()).toBe("local-loopback");

    const dir = await mkdtemp(join(tmpdir(), "astra-own-brain-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const modelPath = join(dir, BRAIN_MODELS.large.fileName);
    await writeFile(modelPath, "GGUF");
    const his = await wired({ here: [], modelPath });
    await expect(his.cascade.getManagedLlamaServer()?.ensureStarted()).rejects.toThrow();
    expect(ensureFileMatchesPin).toHaveBeenCalledTimes(1);
    expect(existsSync(modelPath)).toBe(true);
  });
});
