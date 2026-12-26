import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UndoResult } from "../src/core/snapshotUndo.ts";
import { undoTold } from "./helpers/undoTold.ts";
import { boot, cleanUpRigs, makeRig, snapshotsOf } from "./helpers/keysAndCopiesRig.ts";

afterEach(cleanUpRigs);

describe("the app closed while an undo is at work", () => {
  it("lets it come to a stop, and the next start can finish it", async () => {
    const rig = await makeRig("astra-undo-closing-");
    const folder = join(rig.workspace, "texts");
    await mkdir(folder);
    const names = Array.from({ length: 300 }, (_, n) => `${n}.txt`);
    for (const name of names) await writeFile(join(folder, name), `text ${name}`);
    const texts = async (): Promise<Record<string, string>> => {
      const found: Record<string, string> = {};
      for (const name of await readdir(folder)) {
        found[name] = await readFile(join(folder, name), "utf8");
      }
      return found;
    };
    const before = await texts();

    const daemon = await boot(rig);
    const undo = snapshotsOf(daemon);
    const { snapshotId } = await undo.capturePreChange({
      tool: "run_command",
      paths: [folder],
      reason: "test",
      workspace: rig.workspace,
    });
    for (const name of names) await writeFile(join(folder, name), "HERS");
    await undo.recordPostChange(snapshotId);

    let closed: Promise<void> | undefined;
    let result: UndoResult | undefined;
    const undone = undo
      .undo(snapshotId, { onProgress: () => (closed ??= daemon.stop()) })
      .then((said) => (result = said));
    await expect.poll(() => closed !== undefined, { timeout: 30_000 }).toBe(true);
    await closed;
    // It has said how far it came by the time the app is closed, and does nothing after that.
    expect(result).toMatchObject({ ok: false, stopped: "cutOff" });
    await undone;
    const half = await texts();
    expect(half).not.toEqual(before);

    const next = snapshotsOf(await boot(rig));
    expect((await next.getSnapshot(snapshotId))?.undoing).toBeDefined();
    const finished = await next.undo(snapshotId);
    expect(finished.ok, undoTold(finished)).toBe(true);
    expect(finished.restoredPaths).toHaveLength(names.length);
    expect(await texts()).toEqual(before);
  }, 120_000);
});
