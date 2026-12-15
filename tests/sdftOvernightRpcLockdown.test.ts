import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readSdftOvernightRpcParams,
  SDFT_OVERNIGHT_PATH_PARAMS,
  type SdftOvernightRunResult,
  type SdftOvernightTrainerExec,
} from "../src/daemon/handlers/evolutionSdftHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { makeRig, PROBE, rpc } from "./helpers/zpDataDir.ts";

/**
 * `sdft.runOvernight` is reachable by anything that can call her daemon. The trainer it starts
 * runs a Python program with a script on its command line and a folder on PYTHONPATH, so none of
 * those comes from this call's params: they come from her settings or the environment. (Her
 * settings can be written over the same daemon token by `config.set`; that wider boundary is a
 * separate question and not tested here.)
 */

const CONFIGURED_PYTHON = "/configured/sdft/python3";

interface TrainerCall {
  pythonPath: string;
  args: string[];
}

const idleProbe = async () => ({
  userIdleMinutes: 60,
  onAcPower: true,
  gameActive: false,
  conversationActive: false,
  gpuTempC: 52,
  gpuBusyPercent: 5,
  totalVramGb: 32,
});

function seedCleanTraces(daemon: AstraDaemon): void {
  for (let i = 0; i < 12; i += 1) {
    const at1 = new Date(Date.now() - (24 - i * 2) * 1000).toISOString();
    const at2 = new Date(Date.now() - (23 - i * 2) * 1000).toISOString();
    daemon.traces.add({
      at: at1,
      said: `Check local module ${i} health metric ${100 + i}`,
      kind: "user",
      spoken: false,
      withheld: false,
      brain: "Qwen3.5-4B",
      offered: ["read_file"],
      calls: [],
      reply: `Wrong attempt ${i}`,
      ms: { whole: 40, firstWord: 15 },
      tokens: { read: 80, written: 20, held: 100 },
      checks: [],
    });
    daemon.traces.add({
      at: at2,
      said: `No, verify module ${i} local loopback health with metric ${100 + i}`,
      kind: "user",
      spoken: false,
      withheld: false,
      brain: "Qwen3.5-4B",
      offered: ["read_file"],
      calls: [
        {
          tool: "read_file",
          input: JSON.stringify({ path: `mod_${i}.txt` }),
          outcome: "done",
          result: "clean status",
          ms: 5,
          asked: false,
        },
      ],
      reply: `Module ${i} local loopback health verified cleanly with metric ${100 + i} and zero errors.`,
      ms: { whole: 50, firstWord: 20 },
      tokens: { read: 90, written: 30, held: 120 },
      checks: [],
    });
  }
}

describe("readSdftOvernightRpcParams", () => {
  it("keeps forceCheck and the whole-number knobs", () => {
    expect(
      readSdftOvernightRpcParams({ forceCheck: true, maxSteps: 2, accumulate: 1, maxTokens: 512 }),
    ).toEqual({
      ok: true,
      options: { forceCheck: true, maxSteps: 2, accumulate: 1, maxTokens: 512 },
    });
  });

  it("drops knobs that are not whole numbers, as before", () => {
    expect(readSdftOvernightRpcParams({ maxSteps: 2.5, accumulate: "1", maxTokens: null })).toEqual(
      {
        ok: true,
        options: { forceCheck: false },
      },
    );
  });

  it.each(SDFT_OVERNIGHT_PATH_PARAMS.map((name) => ({ name })))(
    "refuses $name, whatever its value",
    ({ name }) => {
      for (const value of ["/usr/bin/python3", "", "  ", 7, null]) {
        expect(readSdftOvernightRpcParams({ forceCheck: true, [name]: value })).toEqual({
          ok: false,
          refused: [name],
        });
      }
    },
  );

  it("names every path it was sent", () => {
    expect(
      readSdftOvernightRpcParams({ pythonPath: "/bin/sh", trainRootDir: "/tmp/evil" }),
    ).toEqual({ ok: false, refused: ["pythonPath", "trainRootDir"] });
  });

  it("covers every path the in-process job takes and pythonPath", () => {
    expect([...SDFT_OVERNIGHT_PATH_PARAMS].sort()).toEqual(
      ["baseModelDir", "convertGgufScript", "evalModelPath", "pythonPath", "trainRootDir"].sort(),
    );
  });
});

describe("sdft.runOvernight over RPC", () => {
  const tempDirs: string[] = [];
  const trainerCalls: TrainerCall[] = [];
  let daemon: AstraDaemon;
  let rigRoot = "";

  const trainerExec: SdftOvernightTrainerExec = async ({ pythonPath, args }) => {
    trainerCalls.push({ pythonPath, args: [...args] });
    return { ok: false, detail: "stub trainer stopped here" };
  };

  const runOvernight = async (params: Record<string, unknown>): Promise<SdftOvernightRunResult> =>
    (await rpc(daemon, "sdft.runOvernight", params)) as SdftOvernightRunResult;

  beforeAll(async () => {
    const rig = await makeRig("astra-sdft-rpc-lockdown-", tempDirs);
    rigRoot = rig.root;
    daemon = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: rig.keyring,
      secretBackend: PROBE,
      stationOptions: { mdns: false, localAddresses: () => ["127.0.0.1"], passwordCost: 1 << 14 },
      sdftOvernightProbe: idleProbe,
      sdftTrainerExec: trainerExec,
    });
    await daemon.start();
    seedCleanTraces(daemon);
  }, testLimit(60_000));

  afterAll(async () => {
    await daemon?.stop();
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, testLimit(30_000));

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    trainerCalls.length = 0;
    daemon.setP6Locked(false);
    await daemon.setHandsOff(false);
    await daemon.getConfigStore().update({
      sdft: {
        ...daemon.getConfigStore().value.sdft,
        enabled: true,
        minSamples: 10,
        pythonPath: CONFIGURED_PYTHON,
      },
    });
  });

  it("runs the configured Python", async () => {
    const res = await runOvernight({ forceCheck: true });
    expect(res.detail).toBe("stub trainer stopped here");
    expect(trainerCalls.map((call) => call.pythonPath)).toEqual([CONFIGURED_PYTHON]);
  });

  it.each(SDFT_OVERNIGHT_PATH_PARAMS.map((name) => ({ name })))(
    "refuses a call that names $name, before any work",
    async ({ name }) => {
      const res = await runOvernight({ forceCheck: true, [name]: "/tmp/not-from-her-settings" });
      expect(res.attempted).toBe(false);
      expect(res.ranTrainer).toBe(false);
      expect(res.gate.allowed).toBe(false);
      expect(res.detail).toContain(name);
      expect(res.detail).toMatch(/settings|environment/i);
      expect(trainerCalls).toEqual([]);
    },
  );

  it("keeps the last check as it was when it refuses a path", async () => {
    await runOvernight({ forceCheck: true });
    const before = (await daemon.getEvolutionSdft().getSdftOvernightStatus()).lastCheck;
    await runOvernight({ forceCheck: true, pythonPath: "/bin/sh" });
    expect((await daemon.getEvolutionSdft().getSdftOvernightStatus()).lastCheck).toEqual(before);
  });

  it("refuses while the screen is locked", async () => {
    daemon.setP6Locked(true);
    const res = await runOvernight({ forceCheck: true });
    expect(res.attempted).toBe(false);
    expect(res.gate.allowed).toBe(false);
    expect(res.detail).toMatch(/locked/i);
    expect(trainerCalls).toEqual([]);
  });

  it("refuses under Hands-Off, before reading anything", async () => {
    await daemon.setHandsOff(true);
    const res = await runOvernight({ forceCheck: true });
    expect(res.attempted).toBe(false);
    expect(res.ranTrainer).toBe(false);
    expect(res.gate.allowed).toBe(false);
    expect(res.cleanSampleCount).toBe(0);
    expect(res.detail).toMatch(/hands-off/i);
    expect(trainerCalls).toEqual([]);
  });

  it("still takes Settings' { forceCheck } when overnight training is off", async () => {
    await daemon.getConfigStore().update({
      sdft: { ...daemon.getConfigStore().value.sdft, enabled: false },
    });
    const idle = await runOvernight({});
    expect(idle.attempted).toBe(false);
    const forced = await runOvernight({ forceCheck: true });
    expect(forced.attempted).toBe(true);
    expect(forced.gate.allowed).toBe(false);
    expect(trainerCalls).toEqual([]);
  });

  it("still fails closed on a bad base given through the environment", async () => {
    const gguf = join(rigRoot, "Qwen3.5-4B-Q4_K_M.gguf");
    await writeFile(gguf, "GGUF_NOT_A_HF_DIR");
    vi.stubEnv("AI_CHAN_TRAIN_BASE_DIR", gguf);
    const res = await runOvernight({ forceCheck: true });
    expect(res.attempted).toBe(true);
    expect(res.ranTrainer).toBe(false);
    expect(res.promotionStatus).toBe("rejected");
    expect(res.detail).toMatch(/GGUF|safetensors/i);
    expect(trainerCalls).toEqual([]);
  });

  it("passes the whole-number knobs on to the trainer", async () => {
    await runOvernight({ forceCheck: true, maxSteps: 2, accumulate: 1, maxTokens: 512 });
    expect(trainerCalls).toHaveLength(1);
    const args = trainerCalls[0]?.args ?? [];
    expect(args[args.indexOf("--steps") + 1]).toBe("2");
    expect(args[args.indexOf("--accumulate") + 1]).toBe("1");
    expect(args[args.indexOf("--max-tokens") + 1]).toBe("512");
  });
});
