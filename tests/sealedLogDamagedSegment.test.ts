import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TurnTrace } from "../src/core/trace.ts";
import { boot, cleanUpRigs, makeRig, newDaemon } from "./helpers/keysAndCopiesRig.ts";

/**
 * Her reply records are kept in sealed segments. One closed segment that does not open (a bad
 * sector, a copy cut short, a byte changed) must not cost the rest: the other segments are read,
 * the damaged one is left where it is, byte for byte, and named among what was left behind,
 * by its path in the data folder and an error code only.
 */

afterEach(cleanUpRigs);

describe("a damaged segment of her reply records", () => {
  it("is left in place and named, and the other segments are still read", async () => {
    const rig = await makeRig("astra-damaged-segment-");
    const daemon = await boot(rig);
    const enc = daemon.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not open her store.");
    await enc.writeEncrypted("traces-0000000001.enc", '{"n":1}\n');
    await enc.writeEncrypted("traces-0000000002.enc", '{"n":2}\n');
    await enc.writeEncrypted("traces-0000000003.enc", '{"n":3}\n');
    await enc.writeEncrypted("traces.enc", '{"n":4}\n');
    // One byte of the second segment's ciphertext changed: it no longer opens.
    const damagedPath = join(rig.dataDir, "traces-0000000002.enc");
    const envelope = JSON.parse(readFileSync(damagedPath, "utf8")) as { ciphertext: string };
    const bytes = Buffer.from(envelope.ciphertext, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    writeFileSync(
      damagedPath,
      JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }),
    );
    const damagedBytes = readFileSync(damagedPath);

    const records = (await daemon.getTraceFile().readAll()) as unknown as { n: number }[];
    expect(records).toEqual([{ n: 1 }, { n: 3 }, { n: 4 }]);
    expect(daemon.getLegacyLeftBehind()).toContainEqual({
      path: "traces-0000000002.enc",
      why: "unreadable",
      code: "EBADMSG",
    });
    // Nothing that names where the data folder is.
    expect(JSON.stringify(daemon.getLegacyLeftBehind())).not.toContain(rig.dataDir);
    expect(readFileSync(damagedPath).equals(damagedBytes)).toBe(true);

    // New records go on being kept, and the damaged segment is still left as it is.
    daemon.getTraceFile().append({ n: 5 } as unknown as TurnTrace);
    await daemon.getTraceFile().whenWritten();
    expect((await daemon.getTraceFile().readAll()).at(-1)).toEqual({ n: 5 });
    expect(readFileSync(damagedPath).equals(damagedBytes)).toBe(true);
    await daemon.stop();

    // She starts again with it there (it does not stop her start), reads around it, names it.
    const again = newDaemon(rig);
    await again.start();
    expect(await again.getTraceFile().readAll()).toEqual([{ n: 1 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    expect(again.getLegacyLeftBehind()).toContainEqual({
      path: "traces-0000000002.enc",
      why: "unreadable",
      code: "EBADMSG",
    });
    await again.stop();
    expect(readFileSync(damagedPath).equals(damagedBytes)).toBe(true);
  });
});
