import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import {
  asAnOlderVersionLeftIt,
  boot,
  cleanUpRigs,
  contentsOf,
  makeRig,
  rpc,
  snapshotsOf,
} from "./helpers/keysAndCopiesRig.ts";
import { CHMOD_CAN_DENY_READ } from "./helpers/posixModes.ts";

/**
 * An older version kept its undo copies plain, each in a folder named by its id with a
 * readable `manifest.json`. Her daemon seals them once at start. A folder is removed unsealed
 * only when there is plainly nothing an undo could go by (no record at all, or one that is
 * not JSON). When the record is there but cannot be read now (no permission, a disk error,
 * too many open files), the folder may be the user's only copy: it is kept, and asking for
 * that snapshot says it is waiting to be sealed instead of "not found".
 */

const OLD_TEXT = "The draft as it was before.\n";

afterEach(cleanUpRigs);

async function legacySnapshot(
  snapshotRoot: string,
  file: string,
  workspace: string,
  home: string,
  rewrite: string,
): Promise<string> {
  const legacy = new SnapshotUndoManager({
    snapshotRoot,
    home,
    enableNativeSnapshots: false,
    unsealedForTestsOnly: true,
  });
  const snap = await legacy.capturePreChange({
    tool: "write_file",
    paths: [file],
    reason: "write_file",
    workspace,
  });
  await writeFile(file, rewrite);
  await legacy.recordPostChange(snap.snapshotId);
  return snap.snapshotId;
}

describe("an older version's plain undo copies", () => {
  it("are kept when their record cannot be read now, and say they wait to be sealed", async (ctx) => {
    // A record that cannot be read for now is made with chmod 0, which Windows does not
    // honour: there the file stays readable and is sealed at once.
    if (!CHMOD_CAN_DENY_READ) ctx.skip("chmod 0 leaves a file readable on Windows");
    const rig = await makeRig("astra-zp-legacy-snap-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, OLD_TEXT);
    const snapshotId = await legacySnapshot(
      snapshotRoot,
      file,
      rig.workspace,
      rig.root,
      "Her rewrite.\n",
    );
    const legacyDir = join(snapshotRoot, snapshotId);
    const before = contentsOf(legacyDir);
    expect(before.length).toBeGreaterThan(1);

    // Its record cannot be read for now (EACCES, as an EIO or EMFILE would also do).
    const manifest = join(legacyDir, "manifest.json");
    await chmod(manifest, 0o000);
    try {
      const daemon = await boot(rig);
      expect(existsSync(manifest)).toBe(true);

      await expect(snapshotsOf(daemon).getSnapshot(snapshotId)).rejects.toThrow(
        /waiting to be sealed/i,
      );
      const refused = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatch(/waiting to be sealed/i);
      expect(refused.error).not.toMatch(/not found/i);
      expect(await readFile(file, "utf8")).toBe("Her rewrite.\n");

      // Once it can be read again it is sealed when asked for, and undo works.
      await chmod(manifest, 0o600);
      expect((await snapshotsOf(daemon).getSnapshot(snapshotId))?.snapshotId).toBe(snapshotId);
      expect(existsSync(legacyDir)).toBe(false);
      const undone = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
      expect(undone.error).toBeUndefined();
      expect(undone.ok).toBe(true);
      expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    } finally {
      await chmod(manifest, 0o600).catch(() => undefined);
    }
  }, 120_000);

  it("are removed when there is plainly nothing to undo by: no record, or one that is not JSON", async () => {
    const rig = await makeRig("astra-zp-legacy-snap-gone-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const noRecord = join(snapshotRoot, "snap-2026-01-02T03-04-05-678Z-0a1b2c3d");
    const notJson = join(snapshotRoot, "snap-2026-01-02T03-04-06-678Z-0a1b2c3e");
    for (const dir of [noRecord, notJson]) {
      await mkdir(join(dir, "files"), { recursive: true });
      await writeFile(join(dir, "files", "t0"), "half a copy");
    }
    await writeFile(join(notJson, "manifest.json"), '{"snapshotId": "snap-2026-01-0');

    await boot(rig);
    expect(readdirSync(snapshotRoot)).toEqual([]);
  }, 120_000);
});
