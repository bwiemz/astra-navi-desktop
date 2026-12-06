import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import type * as NoFollowOpen from "../src/core/noFollowOpen.ts";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * An older version kept its undo copies plain; her daemon seals them once, at start. The
 * background service, the app and the `astra` command each start a daemon, and on the first
 * start after an update two of them can do that sealing at the same moment. Neither may ever
 * remove the only copy of a file as it was before a change: here the second program runs its
 * whole start in the very moment the first has put one sealed piece of a large copy in place
 * and is putting the next (and not yet its record), which is where a folder with no record
 * looks abandoned.
 */

const race = vi.hoisted(() => ({
  /** Runs once, just before the second sealed piece of a copy is put at its name. */
  beforePiece: null as null | (() => Promise<void>),
  /** Called when a program finds the sealing lock held by another. */
  lockBusy: null as null | (() => void),
  /** When set, a working folder a sealing left cannot be removed (as on a read-only disk). */
  leftoverStays: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      const hook = race.beforePiece;
      if (hook && /[\\/]files[\\/]t0\.p1$/.test(String(to))) {
        race.beforePiece = null;
        await hook();
      }
      return actual.rename(from, to);
    },
    rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
      const target = String(args[0]);
      if (race.leftoverStays && /[\\/]\.seal-[0-9a-f]{32}$/.test(target)) {
        throw Object.assign(new Error(`EACCES: permission denied, rmdir '${target}'`), {
          code: "EACCES",
        });
      }
      return actual.rm(...args);
    },
  };
});

// The lock is taken with openNoFollow, which says EEXIST for a lock that is held: from the
// system's own open where it has O_NOFOLLOW, from its look at the name on Windows, before any
// open. Watched there, so a held lock is seen on every system.
vi.mock("../src/core/noFollowOpen.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof NoFollowOpen>();
  return {
    ...actual,
    openNoFollow: async (...args: Parameters<typeof actual.openNoFollow>) => {
      try {
        return await actual.openNoFollow(...args);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "EEXIST" &&
          String(args[0]).endsWith(".sealing.lock")
        ) {
          race.lockBusy?.();
        }
        throw error;
      }
    },
  };
});

import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import { SnapshotVault } from "../src/core/snapshotVault.ts";
import {
  asAnOlderVersionLeftIt,
  boot,
  cleanUpRigs,
  makeRig,
  newDaemon,
  rpc,
  storeOf,
  type Rig,
} from "./helpers/keysAndCopiesRig.ts";

afterEach(async () => {
  race.beforePiece = null;
  race.lockBusy = null;
  race.leftoverStays = false;
  vi.restoreAllMocks();
  await cleanUpRigs();
});

/** A plain undo copy as an older version kept it: a folder named by its id. */
async function legacySnapshot(rig: Rig, name: string, before: Buffer): Promise<string> {
  const file = join(rig.workspace, name);
  await writeFile(file, before);
  const legacy = new SnapshotUndoManager({
    snapshotRoot: join(rig.dataDir, "snapshots"),
    home: rig.root,
    enableNativeSnapshots: false,
    unsealedForTestsOnly: true,
  });
  const snap = await legacy.capturePreChange({
    tool: "write_file",
    paths: [file],
    reason: "write_file",
    workspace: rig.workspace,
  });
  await writeFile(file, `Her rewrite of ${name}.\n`);
  await legacy.recordPostChange(snap.snapshotId);
  return snap.snapshotId;
}

/** Bytes no text encoding would keep as they are, so a copy is checked byte for byte. */
function oddBytes(seed: number, length: number): Buffer {
  return Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed * 17) % 256));
}

const SEALED_NAME = /^s-[0-9a-f]{32}$/;

describe("sealing an older version's undo copies with two of her programs starting", () => {
  it("loses no copy when the second program starts while the first is sealing one", async () => {
    const rig = await makeRig("astra-legacy-seal-race-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    // A copy is sealed in pieces of 4 MiB: the first file is kept in two.
    const originals = new Map<string, Buffer>([
      ["large.bin", oddBytes(1, 4 * 1024 * 1024 + 4_321)],
      ["small.bin", oddBytes(2, 1_234)],
    ]);
    const ids = new Map<string, string>();
    for (const [name, bytes] of originals) ids.set(name, await legacySnapshot(rig, name, bytes));
    const snapshotRoot = join(rig.dataDir, "snapshots");
    expect(readdirSync(snapshotRoot).sort()).toEqual([...ids.values()].sort());

    const second = newDaemon(rig);
    let secondStarted: Promise<void> | null = null;
    race.beforePiece = async () => {
      // The other program's whole start, up to where it would have to wait for this one.
      const waiting = new Promise<void>((resolve) => {
        race.lockBusy = resolve;
      });
      secondStarted = second.start();
      await Promise.race([secondStarted, waiting]);
    };
    const first = newDaemon(rig);
    await first.start();
    expect(race.beforePiece).toBeNull();
    expect(secondStarted).not.toBeNull();
    await secondStarted;
    await first.stop();
    await second.stop();

    // Only sealed folders are left: no plain copy, no half-made folder, no lock.
    const left = readdirSync(snapshotRoot);
    expect(left).toHaveLength(originals.size);
    for (const name of left) expect(name).toMatch(SEALED_NAME);

    // Every file comes back exactly as it was before the change.
    const third = await boot(rig);
    for (const [name, bytes] of originals) {
      const undone = (await rpc(third, "safety.undo", {
        snapshotId: ids.get(name),
      })) as UndoResult;
      expect(undone.error, name).toBeUndefined();
      expect(undone.ok, name).toBe(true);
      expect((await readFile(join(rig.workspace, name))).equals(bytes), name).toBe(true);
    }
  }, 120_000);

  it("clears what a sealing cut short left, and still seals the copy it was making", async () => {
    const rig = await makeRig("astra-legacy-seal-crash-");
    const { before, snapshotId, dirName, working, lock } = await cutShortSealing(rig);
    const snapshotRoot = join(rig.dataDir, "snapshots");

    const daemon = await boot(rig);
    expect(readdirSync(snapshotRoot)).toEqual([dirName]);
    expect(existsSync(working)).toBe(false);
    expect(existsSync(lock)).toBe(false);
    const undone = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect((await readFile(join(rig.workspace, "draft.bin"))).equals(before)).toBe(true);
  }, 120_000);

  it("seals the copy though what a sealing cut short left cannot be removed, and names no path", async () => {
    const rig = await makeRig("astra-legacy-seal-stuck-");
    const { before, snapshotId, dirName, working } = await cutShortSealing(rig);
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const warn = vi.spyOn(console, "warn");
    race.leftoverStays = true;

    const daemon = await boot(rig);
    // The copy is sealed under its own name; the folder that could not go is still there.
    expect(readdirSync(snapshotRoot).sort()).toEqual([dirName, basename(working)].sort());
    const undone = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect((await readFile(join(rig.workspace, "draft.bin"))).equals(before)).toBe(true);

    // What is said names the error, never where the data folder is.
    const said = warn.mock.calls.map((call) => call.map(String).join(" "));
    expect(said.filter((line) => line.includes("EACCES"))).not.toEqual([]);
    expect(said.filter((line) => line.includes(rig.root))).toEqual([]);

    // Once it can be removed, the next start does (the undo above made a copy of its own).
    race.leftoverStays = false;
    await daemon.stop();
    await (await boot(rig)).stop();
    const left = readdirSync(snapshotRoot);
    expect(left).toContain(dirName);
    expect(left.filter((name) => !SEALED_NAME.test(name))).toEqual([]);
  }, 120_000);
});

/**
 * A sealing that stopped (the machine lost power) after it had sealed the copy and its
 * record into its working folder, before that folder was put in place: the working folder
 * and the lock of a program that is gone are what is left, beside the plain copy.
 */
async function cutShortSealing(rig: Rig): Promise<{
  before: Buffer;
  snapshotId: string;
  dirName: string;
  working: string;
  lock: string;
}> {
  await (await boot(rig)).stop();
  await asAnOlderVersionLeftIt(rig);
  const before = oddBytes(3, 5_000);
  const snapshotId = await legacySnapshot(rig, "draft.bin", before);
  const snapshotRoot = join(rig.dataDir, "snapshots");
  // Making the snapshot key notes the plain copy first, as the start that was cut short did.
  const vault = new SnapshotVault(storeOf(rig), snapshotRoot);
  const dirName = vault.dirName(snapshotId);
  const working = join(snapshotRoot, `.seal-${"0f".repeat(16)}`);
  await mkdir(working, { recursive: true, mode: 0o700 });
  const draft = join(rig.workspace, "draft.bin");
  const sealed = await vault.sealFile(draft, working, dirName, "files/t0");
  await vault.writeManifest(working, dirName, {
    snapshotId,
    createdAt: new Date(0).toISOString(),
    tool: "write_file",
    reason: "write_file",
    backend: "cow-journal",
    targets: [
      {
        path: draft,
        existedBefore: true,
        kind: "file",
        sha256Before: createHash("sha256").update(before).digest("hex"),
        sizeBytes: before.length,
        mode: 0o644,
        backupRelPath: "files/t0",
        backupPieces: sealed.pieces,
      },
    ],
  });
  const lock = join(snapshotRoot, ".sealing.lock");
  // No process has this id (it is above the largest a Linux system hands out).
  await writeFile(lock, JSON.stringify({ pid: 2 ** 30, token: "0".repeat(32) }), {
    mode: 0o600,
  });
  const longAgo = new Date(Date.now() - 10 * 60_000);
  await utimes(lock, longAgo, longAgo);

  return { before, snapshotId, dirName, working, lock };
}
