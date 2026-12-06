import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as DreamingProbe from "../src/core/dreamingProbe.ts";

/**
 * What her idle-time check starts (the battery's PowerShell on Windows, nvidia-smi) ends when
 * she stops: the check is handed a signal that her stop aborts, and a start after it hands a
 * fresh one. On a busy Windows PC that PowerShell went on for seconds after she had stopped.
 */

const probe = vi.hoisted(() => ({
  signals: [] as (AbortSignal | undefined)[],
  /** When set, the window is probed slowly, as a busy PC's battery query is: until the stop. */
  slow: false,
}));

vi.mock("../src/core/dreamingProbe.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof DreamingProbe>();
  return {
    ...actual,
    probeDreamingWindow: async (deps: DreamingProbe.DreamingProbeDeps) => {
      probe.signals.push(deps.signal);
      if (probe.slow) {
        await new Promise<void>((resolve) =>
          deps.signal?.addEventListener("abort", () => resolve()),
        );
      }
      // Nothing is asked of this machine here: only the signal she hands over is looked at.
      return actual.probeDreamingWindow({
        ...deps,
        isOnAcPowerFn: async () => true,
        desktopIdleFn: async () => ({ idleMs: null, signal: "none" }),
        readGpuTempFn: async () => null,
        readGpuVramFn: async () => null,
      });
    },
  };
});

const { AstraDaemon } = await import("../src/daemon/runtime.ts");

const dirs: string[] = [];
afterEach(async () => {
  probe.signals.length = 0;
  probe.slow = false;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("her stop", () => {
  it("ends what her idle-time check started, and a start after it begins afresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-stop-ends-checks-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "stop-ends-checks-local-only",
    });
    await daemon.start();
    try {
      const setEnabled = daemon.getRegisteredRpcHandler("dreaming.setEnabled");
      await setEnabled?.({ enabled: true }, { emitEvent: () => undefined });

      await daemon.runDreamingNow();
      const first = probe.signals[0];
      expect(first).toBeInstanceOf(AbortSignal);
      expect(first?.aborted).toBe(false);

      await daemon.stop();
      expect(first?.aborted).toBe(true);

      await daemon.start();
      await daemon.getRegisteredRpcHandler("dreaming.setEnabled")?.(
        { enabled: true },
        { emitEvent: () => undefined },
      );
      await daemon.runDreamingNow();
      const second = probe.signals.at(-1);
      expect(second).not.toBe(first);
      expect(second?.aborted).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("is not met by a dreaming pass whose window was still being probed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-stop-no-dream-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "stop-no-dream-local-only",
    });
    await daemon.start();
    await daemon.getRegisteredRpcHandler("dreaming.setEnabled")?.(
      { enabled: true },
      { emitEvent: () => undefined },
    );
    probe.slow = true;

    const dreaming = daemon.runDreamingNow();
    await vi.waitFor(() => expect(probe.signals).toHaveLength(1));
    await daemon.stop();

    // The ended check answered "on AC", as one that cannot tell does: not acted on.
    const report = await dreaming;
    expect(report.ran).toBe(false);
    expect(report.reason).toMatch(/stopping/);
  });
});
