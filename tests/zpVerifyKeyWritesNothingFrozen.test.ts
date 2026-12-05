import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { boot, cleanUpRigs, makeRig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * `verifyKeyAccess()` checks that her key opens her data. When it does, key slots an older
 * version wrote with a clock time in them are written again without it: a tidy-up. A profile
 * restore checks the key after her data folder has been frozen (nothing more may be written
 * to it, `dataDirFreeze.ts`), and a check must not fail there because the tidy-up could not
 * run: it is left for the next start.
 */

const BACKUP_PASSPHRASE = "zp-frozen-slots-backup-pass";

afterEach(cleanUpRigs);

/** Puts a clock time back into each key slot, as an older version wrote them. */
async function giveSlotsAClockTime(dataDir: string): Promise<string> {
  const file = join(dataDir, "key-slots.json");
  const slots = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  for (const kind of ["passphrase", "recovery"]) {
    const slot = slots[kind];
    if (typeof slot === "object" && slot !== null) {
      (slot as Record<string, unknown>)["createdAt"] = "2026-01-02T03:04:05.678Z";
    }
  }
  const text = `${JSON.stringify(slots, null, 2)}\n`;
  await writeFile(file, text, { mode: 0o600 });
  return text;
}

describe("checking her key in a frozen data folder", () => {
  it("a restore after she is stopped for it succeeds, and the key slots wait for the next start", async () => {
    const rig = await makeRig("astra-zp-frozen-slots-");
    await (await boot(rig)).stop();
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(rig),
    });

    const daemon = await boot(rig);
    // An older version of the CLI ran beside her and wrote the slots with a time in them.
    const timed = await giveSlotsAClockTime(rig.dataDir);
    // The settings window takes her store, stops her and freezes the folder, then restores.
    const target = daemon.getEncryptedStore();
    if (!target) throw new Error("The daemon has no store.");
    await daemon.quiesceForProfileReplace();

    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: target,
    });
    expect(result.restoredFiles).toContain("config.enc");
    // Nothing was written to the frozen folder by the check: the slots are as they were.
    expect(readFileSync(join(rig.dataDir, "key-slots.json"), "utf8")).toBe(timed);
  }, 120_000);
});
