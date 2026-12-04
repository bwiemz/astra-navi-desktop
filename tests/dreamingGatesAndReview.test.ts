import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DreamingReport, DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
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

/** Every machine gate open except the ones a test closes. */
const OPEN_WINDOW: Partial<DreamingWindowState> = {
  userAway: true,
  gameActive: false,
  onAcPower: true,
  gpuTempC: 40,
  vramYielded: false,
  vramFreeBytes: 12_000_000_000,
  vramTotalBytes: 16_000_000_000,
  gpuBusyPercent: 5,
  idleMinutes: 30,
  conversationActive: false,
};

async function startDaemon(
  probe: () => Partial<DreamingWindowState>,
): Promise<{
  daemon: AstraDaemon;
  run: (params: Record<string, unknown>) => Promise<DreamingReport>;
}> {
  const dir = await makeTempDir("astra-dream-gates-");
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    dreamingProbe: () => Promise.resolve(probe()),
    fetchImpl: () => Promise.reject(new Error("dreaming must not use the network")),
  });
  await daemon.start();
  const setEnabled = daemon.getRegisteredRpcHandler("dreaming.setEnabled");
  const rpcRun = daemon.getRegisteredRpcHandler("dreaming.run");
  if (!setEnabled || !rpcRun) throw new Error("dreaming RPCs are not registered");
  await setEnabled({ enabled: true }, { emitEvent: () => undefined });
  return {
    daemon,
    run: async (params) => (await rpcRun(params, { emitEvent: () => undefined })) as DreamingReport,
  };
}

describe("dreaming.run cannot override the idle gates", () => {
  it("refuses a manual run while the user is present, whatever window the caller sends", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW, userAway: false }));
    try {
      const plain = await run({});
      expect(plain.ran).toBe(false);
      expect(plain.reason).toContain("not away");

      const forced = await run({ window: { userAway: true } });
      expect(forced.ran).toBe(false);
      expect(forced.reason).toContain("not away");
    } finally {
      await daemon.stop();
    }
  });

  it("refuses to lower the idle threshold or claim more idle time than was probed", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW, idleMinutes: 3 }));
    try {
      expect((await run({})).ran).toBe(false);
      const lowered = await run({ window: { minIdleMinutes: 0 } });
      expect(lowered.ran).toBe(false);
      expect(lowered.reason).toContain("idle time");
      const claimed = await run({ window: { idleMinutes: 999 } });
      expect(claimed.ran).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("still runs when the probe itself says every gate is open", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    try {
      const report = await run({});
      expect(report.ran).toBe(true);
      expect(report.localOnly).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});
