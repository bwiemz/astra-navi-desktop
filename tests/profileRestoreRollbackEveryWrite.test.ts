import type * as NodeFsPromises from "node:fs/promises";
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A profile restore writes the backup's files into the data folder one after another. One that
 * fails at any of those writes (a full disk, a lost permission) must leave every file of the
 * folder exactly as it was before the restore began: the same names, byte for byte, the
 * files named after what they hold (her reply records, a mission step's output) included.
 * (Only the key of the copies the restore sealed first may be new: those copies are kept.)
 */
const { writes } = vi.hoisted(() => ({
  writes: {
    /** The data folder restored into; null: nothing is watched. */
    target: null as string | null,
    /** The write into it that fails (1 is the first); 0: none. */
    failAt: 0,
    /** The names written into it, in order. */
    seen: [] as string[],
    failed: false,
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const rename: typeof actual.rename = (from, to) => {
    // A file written whole into the data folder: its temporary file renamed into place.
    if (
      writes.target !== null &&
      dirname(String(to)) === writes.target &&
      String(from).endsWith(".tmp")
    ) {
      writes.seen.push(basename(String(to)));
      if (!writes.failed && writes.seen.length === writes.failAt) {
        writes.failed = true;
        return Promise.reject(new Error(`Simulated failure writing "${basename(String(to))}".`));
      }
    }
    return actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, rename }, rename };
});

import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { SNAPSHOT_KEY_FILE } from "../src/core/snapshotVault.ts";
import { boot, cleanUpRigs, makeRig, storeOf, type Rig } from "./helpers/keysAndCopiesRig.ts";

const PASSPHRASE = "rollback-every-write-pass";
/** Her files named after what they hold, in both profiles. */
const PER_THING = [
  "traces.enc",
  "traces-0000000001.enc",
  "training-sft.enc",
  "mission-artifact.m-abc123.step-1-try-1.txt.enc",
];

const dirs: string[] = [];

afterEach(async () => {
  writes.target = null;
  writes.failAt = 0;
  writes.seen = [];
  writes.failed = false;
  await cleanUpRigs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function filesOf(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile()) files.set(entry.name, await readFile(join(dir, entry.name)));
  }
  return files;
}

/** A profile with her notes and her files named per thing, each holding `whose`. */
async function profile(prefix: string, whose: string): Promise<Rig> {
  const rig = await makeRig(prefix);
  const daemon = await boot(rig);
  await daemon.getMemoryStore()?.save({ kind: "fact", text: `A note of ${whose}` });
  await daemon.stop();
  const enc = storeOf(rig);
  for (const name of PER_THING) await enc.writeEncrypted(name, `${whose}: ${name}`);
  return rig;
}

describe("a profile restore that fails at any one of the files it writes", () => {
  it("leaves every file of the data folder as it was, those named after what they hold too", async () => {
    const from = await profile("astra-rollback-from-", "the backup");
    const archive = join(from.root, "profile.anprof");
    await exportProfileBackup(from.dataDir, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: storeOf(from),
    });
    const here = await profile("astra-rollback-here-", "the profile here");

    // Each case restores over its own copy of the same folder, with the same key.
    const root = await mkdtemp(join(tmpdir(), "astra-rollback-cases-"));
    dirs.push(root);
    const copyOfHere = async (label: string): Promise<string> => {
      const dir = join(root, label, "data");
      await mkdir(dirname(dir), { recursive: true });
      await cp(here.dataDir, dir, { recursive: true });
      return dir;
    };
    const restoreInto = (dir: string): Promise<unknown> => {
      writes.target = dir;
      return importProfileBackup(archive, dir, {
        passphrase: PASSPHRASE,
        targetEncryptedStore: new EncryptedStore({
          dataDir: dir,
          keyring: here.keyring,
          secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
        }),
      });
    };

    // How many files it writes, and in what order: a restore that goes through.
    await restoreInto(await copyOfHere("whole"));
    const order = [...writes.seen];
    expect(order).toEqual(expect.arrayContaining(PER_THING));

    const notAsBefore: string[] = [];
    for (let n = 1; n <= order.length; n += 1) {
      const dir = await copyOfHere(`fail-at-${n}`);
      const before = await filesOf(dir);
      writes.seen = [];
      writes.failed = false;
      writes.failAt = n;
      await expect(restoreInto(dir), `failing at ${order[n - 1]}`).rejects.toThrow(
        /Simulated failure writing/,
      );
      const after = await filesOf(dir);
      after.delete(SNAPSHOT_KEY_FILE);
      if (!before.has(SNAPSHOT_KEY_FILE)) before.delete(SNAPSHOT_KEY_FILE);
      const names = new Set([...before.keys(), ...after.keys()]);
      for (const name of names) {
        const was = before.get(name);
        const is = after.get(name);
        if (!was || !is || !was.equals(is)) {
          notAsBefore.push(
            `failing at ${order[n - 1]}: ${name} ${was ? "" : "added"}${is ? "" : "gone"}`,
          );
        }
      }
    }
    expect(notAsBefore).toEqual([]);
  }, 300_000);
});
