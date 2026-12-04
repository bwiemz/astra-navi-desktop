import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntiCheatBoundaryError } from "../src/core/antiCheatGuard.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function boot(): Promise<AstraDaemon> {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-game-yield-"));
  tempDirs.push(dataDir);
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "game-yield-test",
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

describe("a game taking the screen, as the daemon watches for it", () => {
  it("gives the vision model's graphics memory back and locks virtual input when its GameWatch sees a game start, and keeps the memory when told not to", async () => {
    const daemon = await boot();
    const adapter = daemon.getPlatformAdapter();
    const watch = daemon.getGameWatch();
    const sidecar = daemon.getVisionSidecar();
    const reach = daemon.getReach();
    if (!adapter || !watch || !sidecar || !reach) {
      throw new Error(
        "Expected the daemon's platform adapter, GameWatch, vision sidecar and Reach",
      );
    }
    expect(daemon.getConfigStore().value.yieldToGames).toBe(true);

    // What the card shows is asked of the daemon's own platform adapter; replaced here, so
    // no real process list is read. The timer is off (skipBackgroundTimers): each look is
    // driven by hand, as the timer would.
    let onCard: string | null = "HonkaiImpact3rd";
    vi.spyOn(adapter.gameDetector, "activeFullscreenGame").mockImplementation(async () => onCard);
    const dispose = vi.spyOn(sidecar, "dispose").mockResolvedValue(undefined);

    // Seen once: not yet believed, so nothing is given back.
    await watch.look();
    expect(dispose).not.toHaveBeenCalled();
    // Seen again: the game has started.
    await watch.look();
    expect(watch.current()?.game).toBe("HonkaiImpact3rd");
    expect(dispose).toHaveBeenCalledTimes(1);
    // The same shared guard locks the virtual mouse and keyboard Reach would use.
    expect(reach.hands.isVirtualHidLocked()).toBe(true);
    await expect(reach.hands.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(reach.hands.keys(["w"])).rejects.toThrow(AntiCheatBoundaryError);

    // The game closes: after two looks without it, the lock is lifted.
    onCard = null;
    await watch.look();
    await watch.look();
    expect(watch.current()).toBeNull();
    expect(reach.hands.isVirtualHidLocked()).toBe(false);

    // With "give the graphics card back" switched off, a game start leaves the model alone.
    await daemon.getConfigStore().update({ yieldToGames: false });
    onCard = "Factorio";
    await watch.look();
    await watch.look();
    expect(watch.current()?.game).toBe("Factorio");
    expect(dispose).toHaveBeenCalledTimes(1);
    // The lock does not depend on that setting.
    expect(reach.hands.isVirtualHidLocked()).toBe(true);
  }, 60_000);
});
