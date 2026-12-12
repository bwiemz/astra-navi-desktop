import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AutoUpdaterController, type BootHealthState } from "../src/main/signedUpdater.ts";

// The updater writes boot-health.json in the background after each boot event. These pin the
// order of those writes and that a caller can wait for them, which is what lets a test (or a
// shutdown) delete the staging folder without a late write making it again.

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "updater-boot-saves-"));
  dirs.push(dir);
  return dir;
}

async function readSaved(stagingDir: string): Promise<BootHealthState> {
  return JSON.parse(
    await readFile(join(stagingDir, "boot-health.json"), "utf8"),
  ) as BootHealthState;
}

describe("AutoUpdaterController boot-health saves", () => {
  it("keeps the last state when two saves start back to back", async () => {
    const stagingDir = join(await makeTempDir(), "updates");
    const controller = new AutoUpdaterController({ currentVersion: "1.0.1", stagingDir });

    controller.recordBootAttempt("1.0.0");
    controller.markBootHealthy();
    await controller.whenSaved();

    const saved = await readSaved(stagingDir);
    expect(saved.activeBoot?.version).toBe("1.0.1");
    expect(saved.activeBoot?.healthy).toBe(true);
    controller.dispose();
  });

  it("starts a save only after the one before it has ended", async () => {
    const stagingDir = join(await makeTempDir(), "updates");
    const controller = new AutoUpdaterController({ currentVersion: "1.0.1", stagingDir });
    const started: number[] = [];
    const finishers: Array<() => void> = [];
    controller.bootTracker.flush = () => {
      started.push(started.length + 1);
      return new Promise<void>((resolve) => finishers.push(resolve));
    };

    controller.recordBootAttempt("1.0.0");
    controller.markBootHealthy();
    let settled = false;
    void controller.whenSaved().then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual([1]);
    finishers[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual([1, 2]);
    expect(settled).toBe(false);
    finishers[1]?.();
    await controller.whenSaved();
    expect(settled).toBe(true);
    controller.dispose();
  });

  it("leaves the staging folder gone once whenSaved has settled and it is removed", async () => {
    const root = await makeTempDir();
    const stagingDir = join(root, "updates");
    const controller = new AutoUpdaterController({ currentVersion: "1.0.1", stagingDir });

    controller.recordBootAttempt("1.0.0");
    controller.markBootHealthy();
    controller.dispose();
    await controller.whenSaved();
    await rm(stagingDir, { recursive: true, force: true });

    // Let any stray write that was not waited for land before looking.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(stagingDir)).toBe(false);
  });

  it("reports a failed save to flushBootHealth but still runs the saves after it", async () => {
    const root = await makeTempDir();
    const stagingDir = join(root, "updates");
    // A plain file where the folder should be makes the save refuse.
    await writeFile(stagingDir, "not a folder");
    const controller = new AutoUpdaterController({ currentVersion: "1.0.1", stagingDir });

    controller.recordBootAttempt("1.0.0");
    await expect(controller.flushBootHealth()).rejects.toThrow(/not a directory/);
    await expect(controller.whenSaved()).resolves.toBeUndefined();

    await rm(stagingDir, { force: true });
    controller.markBootHealthy();
    await controller.whenSaved();

    expect((await readSaved(stagingDir)).activeBoot?.healthy).toBe(true);
    controller.dispose();
  });
});
