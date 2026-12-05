import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportProfileBackup,
  importProfileBackup,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import { boot, cleanUpRigs, makeRig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * A segment of her reply records that does not open (damaged, or set aside by a key change,
 * which leaves a note in its place) does not stop her start or a key change. Nor may it stop
 * a profile restore: the backup's profile goes in, and the segment, which the backup does not
 * hold, is taken out like every file of the old profile, kept byte for byte in the restore's
 * copies, never opened, never lost.
 */

afterEach(cleanUpRigs);

const PASSPHRASE = "restore-unopened-segments";

function damage(path: string): void {
  const envelope = JSON.parse(readFileSync(path, "utf8")) as { ciphertext: string };
  const bytes = Buffer.from(envelope.ciphertext, "base64");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  writeFileSync(path, JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }));
}

describe("a profile restore over segments of her reply records that do not open", () => {
  it("goes through, and keeps each of them as it was, unopened", async () => {
    const from = await makeRig("astra-restore-unopened-from-");
    const a = await boot(from);
    for (const n of [1, 2]) a.getTraceFile().append({ n } as unknown as TurnTrace);
    await a.getTraceFile().whenWritten();
    await a.stop();
    const archive = join(from.root, "profile.anprof");
    await exportProfileBackup(from.dataDir, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: storeOf(from),
    });

    const to = await makeRig("astra-restore-unopened-to-");
    await (await boot(to)).stop();
    const encTo = storeOf(to);
    await encTo.writeEncrypted("traces-0000000005.enc", '{"n":"old five"}\n');
    await encTo.writeEncrypted("traces-0000000006.enc", '{"n":"old six"}\n');
    // Five is damaged, and then her key is changed: it is set aside, a note in its place.
    damage(join(to.dataDir, "traces-0000000005.enc"));
    await storeOf(to).rotateKey(randomBytes(32));
    const aside = readdirSync(to.dataDir).find((name) =>
      name.startsWith("traces-0000000005.enc.unopened-"),
    );
    expect(aside).toBeDefined();
    // Six is damaged afterwards.
    damage(join(to.dataDir, "traces-0000000006.enc"));
    const unopened = ["traces-0000000005.enc", "traces-0000000006.enc"];
    const before = new Map(unopened.map((name) => [name, readFileSync(join(to.dataDir, name))]));
    const asideBytes = readFileSync(join(to.dataDir, aside ?? ""));

    const result = await importProfileBackup(archive, to.dataDir, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: storeOf(to),
    });

    // Taken out with the rest of the old profile, and kept as they were.
    expect(result.removedFiles).toEqual(expect.arrayContaining(unopened));
    const snapshot = result.backupSnapshotDir ?? "";
    for (const name of unopened) {
      expect(readdirSync(to.dataDir)).not.toContain(name);
      const kept = await readPreRestoreBackupFile(storeOf(to), snapshot, `${name}.unopened`);
      expect(kept.equals(before.get(name) ?? Buffer.alloc(0)), name).toBe(true);
      expect(result.notes.join("\n")).toContain(name);
    }
    // What the key change set aside stays where it is.
    expect(readFileSync(join(to.dataDir, aside ?? "")).equals(asideBytes)).toBe(true);

    // She starts on the restored profile, its records whole.
    const after = await boot(to);
    expect(await after.getTraceFile().readAll()).toEqual([{ n: 1 }, { n: 2 }]);
    await after.stop();
  }, 120_000);
});
