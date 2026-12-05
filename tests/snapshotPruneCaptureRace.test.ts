import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Every program of hers keeps its undo copies in the same `snapshots/` folder, and after each
 * copy it makes it lets the oldest go when there are too many. A copy being made has no record
 * yet, so it once looked like a folder left by a crash, and another program letting old copies
 * go took it away while it was being made: the change then went ahead with no copy to undo it
 * by. Here one program makes its copy in the very moment the other has put one sealed piece of
 * a large file in place and is putting the next.
 */

const race = vi.hoisted(() => ({
  /** Runs once, just before the second sealed piece of a copy is put at its name. */
  beforePiece: null as null | (() => Promise<void>),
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
  };
});

import {
  type SnapshotRecord,
  SnapshotUndoManager,
  type SnapshotUndoManagerOptions,
} from "../src/core/snapshotUndo.ts";
import { boot, cleanUpRigs, makeRig, type Rig, storeOf } from "./helpers/keysAndCopiesRig.ts";

afterEach(async () => {
  race.beforePiece = null;
  await cleanUpRigs();
});

/** One program's snapshot manager over the rig's data folder, with its own store. */
function manager(rig: Rig, extra: Partial<SnapshotUndoManagerOptions> = {}): SnapshotUndoManager {
  return new SnapshotUndoManager({
    snapshotRoot: join(rig.dataDir, "snapshots"),
    encryptedStore: storeOf(rig),
    home: rig.root,
    enableNativeSnapshots: false,
    ...extra,
  });
}

function capture(snapshots: SnapshotUndoManager, rig: Rig, file: string): Promise<SnapshotRecord> {
  return snapshots.capturePreChange({
    tool: "write_file",
    paths: [file],
    reason: "write_file",
    workspace: rig.workspace,
  });
}

/** Bytes no text encoding would keep as they are, so a copy is checked byte for byte. */
function oddBytes(seed: number, length: number): Buffer {
  return Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed * 17) % 256));
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A folder named like a sealed copy, with a piece and no record, every part of it `ageMs` old. */
async function recordless(rig: Rig, name: string, ageMs: number, owner?: number): Promise<string> {
  const dir = join(rig.dataDir, "snapshots", name);
  await mkdir(join(dir, "files"), { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "files", "t0.p0"), "not a real sealed piece\n", { mode: 0o600 });
  if (owner !== undefined) {
    await writeFile(join(dir, ".capturing"), JSON.stringify({ pid: owner }), { mode: 0o600 });
  }
  const then = new Date(Date.now() - ageMs);
  for (const part of [
    join(dir, "files", "t0.p0"),
    ...(owner !== undefined ? [join(dir, ".capturing")] : []),
    join(dir, "files"),
    dir,
  ]) {
    await utimes(part, then, then);
  }
  return dir;
}

const HOUR = 60 * 60_000;
// No process has this id (it is above the largest a Linux system hands out).
const GONE_PID = 2 ** 30;

describe("letting old undo copies go while another program of hers is making one", () => {
  it("never takes away a copy still being made, and its undo brings the file back", async () => {
    const rig = await makeRig("astra-prune-capture-race-");
    await (await boot(rig)).stop();
    // A copy is sealed in pieces of 4 MiB: this one is kept in two.
    const large = join(rig.workspace, "large.bin");
    const before = oddBytes(1, 4 * 1024 * 1024 + 777);
    await writeFile(large, before);
    const small = join(rig.workspace, "small.txt");
    await writeFile(small, "small\n");

    const first = manager(rig);
    // The other program keeps one copy: each one it makes lets every other it may go.
    const second = manager(rig, { maxSnapshotCount: 1 });
    let made: SnapshotRecord | null = null;
    race.beforePiece = async () => {
      made = await capture(second, rig, small);
    };
    const captured = await capture(first, rig, large);
    expect(race.beforePiece).toBeNull();
    expect(made).not.toBeNull();

    expect(captured.partial).toBeUndefined();
    expect(captured.targets[0]?.sha256Before).toBe(sha256(before));
    await writeFile(large, "her change\n");
    await first.recordPostChange(captured.snapshotId);
    const undone = await first.undo(captured.snapshotId);
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect((await readFile(large)).equals(before)).toBe(true);
  }, 120_000);

  it("keeps a copy with no record while it may still be being made, and clears one left by a crash", async () => {
    const rig = await makeRig("astra-prune-abandoned-");
    await (await boot(rig)).stop();
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const small = join(rig.workspace, "small.txt");
    await writeFile(small, "small\n");
    // A first copy, so that the key the copies are sealed with is there.
    await capture(manager(rig), rig, small);
    const hex = (c: string): string => `s-${c.repeat(32)}`;
    // Being made by a program that is running (this one), though nothing changed for hours.
    const ownerAlive = await recordless(rig, hex("a"), 3 * HOUR, process.pid);
    // Just begun, before it could say whose it is.
    const justBegun = await recordless(rig, hex("b"), 0);
    // Left by a program that is gone, long ago.
    const ownerGone = await recordless(rig, hex("c"), 3 * HOUR, GONE_PID);
    // Left by a crash before this version wrote owners, long ago.
    const noOwner = await recordless(rig, hex("d"), 3 * HOUR);
    // A program that is gone, but only a moment ago: it may be one in another sandbox.
    const recentlyGone = await recordless(rig, hex("e"), 60_000, GONE_PID);

    // A program that keeps one copy: each one it makes lets every other it may go.
    const keepsOne = manager(rig, { maxSnapshotCount: 1 });
    const made = await capture(keepsOne, rig, small);

    for (const dir of [ownerAlive, justBegun, recentlyGone]) {
      expect(existsSync(dir), `${dir} is kept`).toBe(true);
    }
    for (const dir of [ownerGone, noOwner]) {
      expect(existsSync(dir), `${dir} is cleared`).toBe(false);
    }
    // The copy made here, with its record, is untouched.
    expect((await manager(rig).getSnapshot(made.snapshotId))?.snapshotId).toBe(made.snapshotId);

    // And a copy that never got a record is let go once nothing changed in it for a week,
    // whoever's it says it is (a process number can be given to another program).
    const stale = new Date(Date.now() - 8 * 24 * HOUR);
    for (const part of [
      join(ownerAlive, "files", "t0.p0"),
      join(ownerAlive, ".capturing"),
      join(ownerAlive, "files"),
      ownerAlive,
    ]) {
      await utimes(part, stale, stale);
    }
    // With room for every copy: it goes because nothing can ever be undone to it.
    await capture(manager(rig), rig, small);
    expect(existsSync(ownerAlive)).toBe(false);
    expect(readdirSync(snapshotRoot)).toEqual(expect.arrayContaining([hex("b"), hex("e")]));
  }, 120_000);
});
