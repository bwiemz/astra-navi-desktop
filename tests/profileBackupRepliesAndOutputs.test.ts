import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
} from "../src/core/profileBackup.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import { boot, cleanUpRigs, makeRig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * A profile backup (`.anprof`) holds the names she writes today, never an older version's plain
 * ones, and it holds her reply records (`traces.enc` and its closed segments) and what her
 * mission steps printed (`mission-artifact.<mission>.<file>.enc`): a restore puts them back, and
 * they open on the machine restored to, under its own key.
 */

afterEach(cleanUpRigs);

const PASSPHRASE = "replies-and-outputs-backup";
const OLDER_PLAIN_NAMES = [
  "config.json",
  "memory.json",
  "exclusions.json",
  "standing-orders.json",
  "agenda.json",
  "reminders.json",
  "missions.json",
  "routines.json",
  "play-log.json",
];
const ARTIFACT = "mission-artifact.m-abc123.step-1-try-1.txt.enc";

describe("a profile backup", () => {
  it("holds her reply records and step outputs and no plain names, and a restore puts them back", async () => {
    const from = await makeRig("astra-backup-replies-from-");
    const daemon = await boot(from);
    const enc = daemon.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not open her store.");
    // Reply records, through her own record of replies: an older closed segment, and the open one.
    await enc.writeEncrypted("traces-0000000001.enc", `${JSON.stringify({ n: 1 })}\n`);
    for (const n of [2, 3]) daemon.getTraceFile().append({ n } as unknown as TurnTrace);
    await daemon.getTraceFile().whenWritten();
    await enc.writeEncrypted(ARTIFACT, "What the step printed.");
    await daemon.stop();
    // Plain files at an older version's names lie in the folder: not hers, never backed up.
    for (const name of OLDER_PLAIN_NAMES) {
      await writeFile(join(from.dataDir, name), `{"planted":"${name}"}`, { mode: 0o600 });
    }

    const archive = join(from.root, "profile.anprof");
    const summary = await exportProfileBackup(from.dataDir, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: storeOf(from),
    });
    const names = (await inspectProfileBackup(archive, { passphrase: PASSPHRASE })).files.map(
      (file) => file.name,
    );
    expect(summary.files.map((file) => file.name)).toEqual(names);
    expect(names).toEqual(
      expect.arrayContaining(["traces.enc", "traces-0000000001.enc", ARTIFACT, "config.enc"]),
    );
    for (const name of OLDER_PLAIN_NAMES) expect(names).not.toContain(name);

    // Another machine, another key: restored, they open there and she reads them.
    const to = await makeRig("astra-backup-replies-to-");
    await (await boot(to)).stop();
    const restored = await importProfileBackup(archive, to.dataDir, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: storeOf(to),
    });
    expect(restored.restoredFiles).toEqual(
      expect.arrayContaining(["traces.enc", "traces-0000000001.enc", ARTIFACT]),
    );
    expect(storeOf(to).readEncryptedSync(ARTIFACT).toString("utf8")).toBe("What the step printed.");
    const after = await boot(to);
    expect(await after.getTraceFile().readAll()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    await after.stop();
    for (const name of OLDER_PLAIN_NAMES) expect(existsSync(join(to.dataDir, name))).toBe(false);
    expect(readFileSync(join(to.dataDir, ARTIFACT)).includes("What the step printed.")).toBe(false);
  });
});
