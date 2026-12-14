import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Her hands are let go first when she stops. Nothing acts on the desktop while the rest of her
 * closes, and the hands' worker (win_hands.ps1 -Serve on Windows, a PowerShell) does not outlive
 * a stop whose closing runs past its time: on a Windows PC busy with the whole suite, a stop
 * returned after its 5 s with that worker still running, last in the closing as it was, and a
 * test's home cleanup had to stop it.
 */

const dirs: string[] = [];

/**
 * How long her stop may take to reach the slow part. The steps before it include a file write
 * (that her boot was healthy), and on a Windows runner busy with the whole suite they took longer
 * than vitest's default 1 s wait (run 49239980011). The wait stays inside the test's own limit.
 */
const REACHES_THE_SLOW_PART_MS = 20_000;

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("stopping her", { timeout: testLimit(30_000) }, () => {
  it("lets her hands go before anything else closes, however long the rest takes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-hands-first-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "hands-first-local-only",
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closingTheSlowPart = false;
    // A part of her that is slow to close, as an MCP server that will not exit is.
    daemon.registerSubsystem("slow-to-close", {
      start: () => undefined,
      stop: async () => {
        closingTheSlowPart = true;
        await held;
      },
    });
    await daemon.start();
    const hands = daemon.getPlatformAdapter();
    if (!hands?.dispose) throw new Error("Expected her hands, which can be let go");
    const letGo = vi.spyOn(hands, "dispose");

    const stopped = daemon.stop();
    try {
      await vi.waitFor(() => expect(closingTheSlowPart).toBe(true), {
        timeout: REACHES_THE_SLOW_PART_MS,
      });

      // The slow part is still closing, and her hands are already let go.
      expect(letGo).toHaveBeenCalledTimes(1);
      expect(daemon.getPlatformAdapter()).toBeNull();
    } finally {
      // Whatever failed above, the slow part lets go: the rest of her closes, so her.db is not
      // left open and her folder can be removed.
      release();
      await stopped;
    }
    expect(letGo).toHaveBeenCalledTimes(1);
  });

  it("still closes the rest of her when her hands cannot be let go, and says so", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-hands-held-"));
    dirs.push(dir);
    const errors: string[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "hands-held-local-only",
      uiBridge: { onError: (where) => void errors.push(where) },
    });
    await daemon.start();
    const hands = daemon.getPlatformAdapter();
    if (!hands?.dispose) throw new Error("Expected her hands, which can be let go");
    vi.spyOn(hands, "dispose").mockImplementation(() => {
      throw new Error("Simulated failure letting go of the desktop.");
    });
    expect(daemon.getStore()).not.toBeNull();

    await daemon.stop();

    // Said, and the rest closed all the same: her database is not left open.
    expect(errors).toContain("daemon:stop:hands");
    expect(daemon.getStore()).toBeNull();
    expect(daemon.getPlatformAdapter()).toBeNull();
  });
});
