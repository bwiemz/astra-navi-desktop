import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { SEALED_SINCE_FILE } from "../src/core/sealedSince.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import { boot, cleanUpRigs, makeRig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * A change of her data key re-seals the note of which plain files are hers and every segment
 * of her reply records with the rest: after it, the note still opens (nothing that was noted
 * is lost, nothing is taken for planted) and every record is read, each once.
 */

afterEach(cleanUpRigs);

describe("a change of her data key", () => {
  it("re-seals the note of which plain files are hers and her reply-record segments", async () => {
    const rig = await makeRig("astra-sealed-since-key-change-");
    const first = await boot(rig);
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not open her store.");
    await enc.writeEncrypted("traces-0000000001.enc", '{"n":1}\n');
    for (const n of [2, 3]) first.getTraceFile().append({ n } as unknown as TurnTrace);
    await first.getTraceFile().whenWritten();
    await first.stop();
    const noteBefore = storeOf(rig).readEncryptedSync(SEALED_SINCE_FILE).toString("utf8");

    await storeOf(rig).rotateKey(randomBytes(32));

    const after = await boot(rig);
    expect(await after.getTraceFile().readAll()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(after.getLegacyLeftBehind().map((entry) => entry.path)).not.toContain(SEALED_SINCE_FILE);
    await after.stop();
    expect(storeOf(rig).readEncryptedSync(SEALED_SINCE_FILE).toString("utf8")).toBe(noteBefore);
  }, 120_000);
});
