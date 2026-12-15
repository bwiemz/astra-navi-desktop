import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { isOnAcPower } from "../src/core/dreamingProbe.ts";
import { canRunHygieneWindow } from "../src/core/hygiene.ts";
import { canRunMemoryDreaming } from "../src/core/memoryDreamer.ts";
import { markCodeFixWorking } from "../src/core/selfRepair/codeFix/busy.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { sealedConfigOnDisk } from "./helpers/sealedConfig.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-idle-dreaming-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Idle Dreaming Wiring & Guards (F19a)", () => {
  it("enforces local-only, VRAM yield, GPU busy, and thermal gates in MemoryDreamer and hygiene", () => {
    expect(
      canRunMemoryDreaming({
        enabled: true,
        localOnly: false,
        userAway: true,
        gameActive: false,
      }),
    ).toMatchObject({ allowed: false });

    expect(
      canRunMemoryDreaming({
        enabled: true,
        inferenceLocalityLeavesMachine: true,
        userAway: true,
        gameActive: false,
      }),
    ).toMatchObject({ allowed: false });

    expect(
      canRunMemoryDreaming({
        enabled: true,
        userAway: true,
        gameActive: false,
        vramYielded: true,
      }),
    ).toMatchObject({ allowed: false });

    expect(
      canRunMemoryDreaming({
        enabled: true,
        userAway: true,
        gameActive: false,
        vramFreeBytes: 1_000_000_000,
        vramTotalBytes: 16_000_000_000,
      }),
    ).toMatchObject({ allowed: false });

    expect(
      canRunMemoryDreaming({
        enabled: true,
        userAway: true,
        gameActive: false,
        gpuBusyPercent: 85,
      }),
    ).toMatchObject({ allowed: false });

    expect(
      canRunMemoryDreaming({
        enabled: true,
        localOnly: true,
        inferenceLocalityLeavesMachine: false,
        userAway: true,
        gameActive: false,
        vramYielded: false,
        vramFreeBytes: 10_000_000_000,
        vramTotalBytes: 16_000_000_000,
        gpuBusyPercent: 10,
        gpuTempC: 45,
        onAcPower: true,
        idleMinutes: 25,
      }),
    ).toMatchObject({ allowed: true });

    expect(
      canRunHygieneWindow({
        enabled: true,
        onAcPower: true,
        gameActive: false,
        vramYielded: true,
        idleMinutes: 30,
        hour: 2,
      }).allowed,
    ).toBe(false);

    expect(
      canRunHygieneWindow({
        enabled: true,
        onAcPower: true,
        gameActive: false,
        inferenceLocalityLeavesMachine: true,
        idleMinutes: 30,
        hour: 2,
      }).allowed,
    ).toBe(false);
  });

  it("probes Linux AC power accurately across desktop, AC-online, and discharging battery states", async () => {
    const emptySysfs = await makeTempDir("astra-ac-empty-");
    expect(await isOnAcPower({ platform: "linux", powerSupplyDir: emptySysfs })).toBe(true);

    const batDischarging = await makeTempDir("astra-ac-bat-");
    await mkdir(join(batDischarging, "BAT0"), { recursive: true });
    await writeFile(join(batDischarging, "BAT0", "status"), "Discharging\n");
    expect(await isOnAcPower({ platform: "linux", powerSupplyDir: batDischarging })).toBe(false);

    await mkdir(join(batDischarging, "AC"), { recursive: true });
    await writeFile(join(batDischarging, "AC", "online"), "1\n");
    expect(await isOnAcPower({ platform: "linux", powerSupplyDir: batDischarging })).toBe(true);
  });

  it("wires MemoryDreamer into AstraDaemon default-off, strictly local-only, gating on game/VRAM/AC/temp, and encrypting episodes", async () => {
    const dir = await makeTempDir("astra-daemon-dream-");
    let fetchCalls = 0;
    let probeWindow: Record<string, unknown> = {
      userAway: true,
      gameActive: false,
      onAcPower: true,
      gpuTempC: 42,
      vramYielded: false,
      vramFreeBytes: 12_000_000_000,
      vramTotalBytes: 16_000_000_000,
      gpuBusyPercent: 5,
      idleMinutes: 30,
    };

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      dreamingProbe: async () => probeWindow,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("Dreaming must never make outbound cloud requests");
      },
    });
    await daemon.start();
    try {
      // 1. Default-off on boot — including refusing dreaming.run RPC window.enabled bypass.
      expect(daemon.getDreamingStatus().enabled).toBe(false);
      const disabledRun = await daemon.runDreamingNow();
      expect(disabledRun.ran).toBe(false);
      expect(disabledRun.localOnly).toBe(true);
      expect(disabledRun.reason).toContain("disabled");

      const rpcStatus = daemon.getRegisteredRpcHandler("dreaming.setEnabled");
      const rpcRun = daemon.getRegisteredRpcHandler("dreaming.run");
      expect(rpcStatus).toBeTypeOf("function");
      expect(rpcRun).toBeTypeOf("function");

      const bypassAttempt = (await rpcRun?.(
        { window: { enabled: true, localOnly: false, inferenceLocalityLeavesMachine: true } },
        { emitEvent: () => undefined },
      )) as { ran: boolean; localOnly: boolean; reason: string };
      expect(bypassAttempt.ran).toBe(false);
      expect(bypassAttempt.localOnly).toBe(true);
      expect(bypassAttempt.reason).toContain("disabled");

      // 2. Enable via RPC and verify gating on Game Mode, VRAM yield, battery, thermal, and user presence.

      await rpcStatus?.({ enabled: true }, { emitEvent: () => undefined });
      expect(daemon.getDreamingStatus().enabled).toBe(true);

      probeWindow = { ...probeWindow, gameActive: true };
      expect(((await rpcRun?.({}, { emitEvent: () => undefined })) as { ran: boolean }).ran).toBe(false);
      expect(
        ((await rpcRun?.(
          {
            window: {
              gameActive: false,
              vramYielded: false,
              freeVramRatio: 1,
              gpuBusyPct: 0,
              gpuBusyPercent: 0,
              gpuTempC: 35,
              onAcPower: true,
              conversationActive: false,
              userAway: true,
            },
          },
          { emitEvent: () => undefined },
        )) as { ran: boolean }).ran,
      ).toBe(false);
      // @ts-expect-error runDreamingNow takes no window: a caller cannot supply the gates.
      expect((await daemon.runDreamingNow({ gameActive: false, onAcPower: true })).ran).toBe(false);

      probeWindow = { ...probeWindow, gameActive: false, vramYielded: true };
      expect(((await rpcRun?.({}, { emitEvent: () => undefined })) as { ran: boolean }).ran).toBe(false);

      probeWindow = { ...probeWindow, vramYielded: false, onAcPower: false };
      expect(((await rpcRun?.({}, { emitEvent: () => undefined })) as { ran: boolean }).ran).toBe(false);
      expect(
        ((await rpcRun?.(
          { window: { onAcPower: true, userAway: true } },
          { emitEvent: () => undefined },
        )) as { ran: boolean }).ran,
      ).toBe(false);
      // @ts-expect-error runDreamingNow takes no window: a caller cannot supply the gates.
      expect((await daemon.runDreamingNow({ onAcPower: true })).ran).toBe(false);

      probeWindow = { ...probeWindow, onAcPower: true, gpuTempC: 76 };
      expect(((await rpcRun?.({}, { emitEvent: () => undefined })) as { ran: boolean }).ran).toBe(false);

      probeWindow = { ...probeWindow, gpuTempC: 42, userAway: false };
      expect(((await rpcRun?.({}, { emitEvent: () => undefined })) as { ran: boolean }).ran).toBe(false);

      // 3. Even if a cloud provider is configured, dreaming remains strictly local-only (0 fetch calls).
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-test-dream-0000",
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();

      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("Expected MemoryStore");
      const canaryUntrusted = "untrusted-dream-canary-981";
      await memory.save({
        kind: "fact",
        text: "Owner prefers dark mode IDE.",
        provenanceClass: "owner_direct",
        subject: "owner",
        field: "ide_theme",
        value: "dark",
      });
      await memory.save({
        kind: "fact",
        text: "Owner always uses dark mode inside the IDE.",
        provenanceClass: "agent_inferred",
        source: "learned",
        tags: ["learned"],
        subject: "owner",
        field: "ide_theme",
        value: "dark",
      });
      await memory.save({
        kind: "fact",
        text: `Connector email snippet ${canaryUntrusted}`,
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
        connectorKind: "email",
        tags: ["connector"],
      });

      probeWindow = {
        userAway: true,
        gameActive: false,
        onAcPower: true,
        gpuTempC: 42,
        vramYielded: false,
        vramFreeBytes: 12_000_000_000,
        vramTotalBytes: 16_000_000_000,
        gpuBusyPercent: 5,
        idleMinutes: 30,
      };
      const ran = (await rpcRun?.({}, { emitEvent: () => undefined })) as {
        ran: boolean;
        localOnly: boolean;
        mergedGroups: unknown[];
        skippedOutsideTaintedIds: string[];
        edgesConsolidated: number;
      };
      expect(ran.ran).toBe(true);
      expect(ran.localOnly).toBe(true);
      expect(ran.mergedGroups).toHaveLength(1);
      expect(ran.skippedOutsideTaintedIds.length).toBeGreaterThanOrEqual(1);
      expect(ran.edgesConsolidated).toBeGreaterThanOrEqual(1);
      expect(fetchCalls).toBe(0);

      // Verify EncryptedStore sealed memory & episode data (canary not in plaintext on disk).
      const files = await readdir(dir);
      for (const f of files) {
        if (f.endsWith(".enc") || f.endsWith(".db")) {
          const bytes = await readFile(join(dir, f));
          expect(bytes.includes(canaryUntrusted)).toBe(false);
        }
      }
    } finally {
      await daemon.stop();
    }
  });

  it("dreaming skips while a code fix is working", async () => {
    const dir = await makeTempDir("astra-daemon-dream-codefix-");
    const otherDir = await makeTempDir("astra-daemon-dream-codefix-other-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      dreamingProbe: async () => ({
        userAway: true,
        gameActive: false,
        onAcPower: true,
        gpuTempC: 42,
        vramYielded: false,
        vramFreeBytes: 12_000_000_000,
        vramTotalBytes: 16_000_000_000,
        gpuBusyPercent: 5,
        idleMinutes: 30,
      }),
      fetchImpl: async () => {
        throw new Error("Dreaming must never make outbound cloud requests");
      },
    });
    await daemon.start();
    try {
      await daemon.getRegisteredRpcHandler("dreaming.setEnabled")?.(
        { enabled: true },
        { emitEvent: () => undefined },
      );
      markCodeFixWorking(dir, true);
      const skipped = await daemon.runDreamingNow();
      expect(skipped.ran).toBe(false);
      expect(skipped.localOnly).toBe(true);
      expect(skipped.reason).toBe("Deferred: she is fixing her own code.");
      expect(daemon.getDreamingStatus().running).toBe(false);

      // Her fix is over, and another data folder's fix does not hold this one back.
      markCodeFixWorking(dir, false);
      markCodeFixWorking(otherDir, true);
      const ran = await daemon.runDreamingNow();
      expect(ran.reason).not.toBe("Deferred: she is fixing her own code.");
      expect(ran.ran).toBe(true);
    } finally {
      markCodeFixWorking(dir, false);
      markCodeFixWorking(otherDir, false);
      await daemon.stop();
    }
  });

  it("supports `astra dream status | enable | disable | run` via CLI", async () => {
    const dir = await makeTempDir("astra-cli-dream-");
    const makeDaemon = () =>
      new AstraDaemon({
        dataDirOverride: dir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });

    const capture = async (args: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(args, {
        stdout: { write: (s) => { stdout += s; } },
        stderr: { write: (s) => { stderr += s; } },
        createDaemon: makeDaemon,
      });
      return { code, stdout, stderr };
    };

    const st0 = await capture(["dream", "status", "--standalone", "--json"]);
    expect(st0.code).toBe(0);
    expect(JSON.parse(st0.stdout)).toMatchObject({ enabled: false, localOnly: true });

    const en = await capture(["dream", "enable", "--standalone", "--json"]);
    expect(en.code).toBe(0);
    expect(JSON.parse(en.stdout)).toMatchObject({ enabled: true, localOnly: true });

    const runRes = await capture(["dream", "run", "--standalone", "--json"]);
    expect(runRes.code).toBe(0);
    expect(JSON.parse(runRes.stdout)).toMatchObject({ localOnly: true });

    const dis = await capture(["dream", "disable", "--standalone", "--json"]);
    expect(dis.code).toBe(0);
    expect(JSON.parse(dis.stdout)).toMatchObject({ enabled: false, localOnly: true });

    // Each command was a daemon of its own; the last one's setting is what is sealed.
    expect((await sealedConfigOnDisk(dir)).tier10.nightlyHygiene).toBe(false);
    void vi;
  });
});
