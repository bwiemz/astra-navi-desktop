import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SAFE_MODE_REASONS } from "../src/core/safeMode.ts";
import { makeRig, newDaemon } from "./helpers/zpDataDir.ts";

/**
 * `startup-state.json` is read before her key is, so it cannot be sealed. It holds a count,
 * a yes or no, and a code from a fixed set; the sentence the user reads is made from the code
 * when it is shown. Nothing typed, no error message and no path is written into it, and free
 * text an older version left there is replaced by a code at the next start.
 */

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0)
    await closers
      .pop()?.()
      .catch(() => undefined);
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/** The file, checked against its closed shape: every key, and what each may hold. */
function readStartupState(dataDir: string): Record<string, unknown> {
  const state = JSON.parse(readFileSync(join(dataDir, "startup-state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  expect(Object.keys(state).sort()).toEqual(["consecutiveCrashes", "manualReason", "safeMode"]);
  expect(Number.isSafeInteger(state["consecutiveCrashes"])).toBe(true);
  expect(state["consecutiveCrashes"] as number).toBeGreaterThanOrEqual(0);
  expect(typeof state["safeMode"]).toBe("boolean");
  expect([null, ...SAFE_MODE_REASONS]).toContain(state["manualReason"]);
  return state;
}

describe("startup-state.json holds codes, not sentences", () => {
  it("keeps a Safe Mode asked for from the tray as a code, and still tells the user why at the next start", async () => {
    const rig = await makeRig("astra-zp-startup-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    await first.getStartupGuard()?.requestSafeModeNextBoot();
    await first.stop();
    expect(readStartupState(rig.dataDir)).toMatchObject({ safeMode: true, manualReason: "tray" });

    const second = newDaemon(rig);
    closers.push(() => second.stop());
    await second.start();
    const status = second.getSafeModeStatus();
    expect(status.safeMode).toBe(true);
    expect(status.reason).toMatch(/Restarted in Safe Mode from the system tray/);
    expect(readStartupState(rig.dataDir)).toMatchObject({ safeMode: true, manualReason: "tray" });

    await second.getStartupGuard()?.exitSafeMode();
    expect(readStartupState(rig.dataDir)).toMatchObject({ safeMode: false, manualReason: null });
  }, 60_000);

  it("replaces free text an older version left in the file with a code, and never shows it", async () => {
    const rig = await makeRig("astra-zp-startup-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    await first.stop();

    await mkdir(rig.dataDir, { recursive: true });
    await writeFile(
      join(rig.dataDir, "startup-state.json"),
      JSON.stringify({
        consecutiveCrashes: 0,
        safeMode: true,
        manualReason: "CanaryStartupReasonQuoll in /home/someone/Private/plans.txt",
        lastBootAt: "2026-11-02T10:11:12.123Z",
      }),
      { mode: 0o600 },
    );
    const second = newDaemon(rig);
    closers.push(() => second.stop());
    await second.start();
    const status = second.getSafeModeStatus();
    expect(status.safeMode).toBe(true);
    expect(status.reason ?? "").not.toContain("CanaryStartupReasonQuoll");
    const text = readFileSync(join(rig.dataDir, "startup-state.json"), "utf8");
    expect(text).not.toContain("CanaryStartupReasonQuoll");
    expect(text).not.toContain("/home/");
    expect(readStartupState(rig.dataDir)).toMatchObject({ safeMode: true, manualReason: "tray" });
  }, 60_000);

  it("writes a code the program does not know as none at all", async () => {
    const rig = await makeRig("astra-zp-startup-", dirs);
    const daemon = newDaemon(rig);
    closers.push(() => daemon.stop());
    await daemon.start();
    const guard = daemon.getStartupGuard();
    if (!guard) throw new Error("Expected the daemon's start-up guard");
    // A caller that slips past the type with free text gets the default code, not its text.
    await guard.requestSafeModeNextBoot("CanaryTypedReasonDugong" as never);
    const text = readFileSync(join(rig.dataDir, "startup-state.json"), "utf8");
    expect(text).not.toContain("CanaryTypedReasonDugong");
    expect(readStartupState(rig.dataDir)).toMatchObject({ safeMode: true, manualReason: "tray" });
  }, 60_000);
});
